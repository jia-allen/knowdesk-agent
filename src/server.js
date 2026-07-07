import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");
const publicDir = path.join(rootDir, "public");
const knowledgeDir = path.join(rootDir, "knowledge-base");

function loadDotEnv() {
  const envPath = path.join(rootDir, ".env");

  try {
    const content = readFileSync(envPath, "utf8");
    for (const rawLine of content.split("\n")) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;

      const equalsIndex = line.indexOf("=");
      if (equalsIndex === -1) continue;

      const key = line.slice(0, equalsIndex).trim();
      let value = line.slice(equalsIndex + 1).trim();
      value = value.replace(/^['"]|['"]$/g, "");

      if (key && !process.env[key]) {
        process.env[key] = value;
      }
    }
  } catch {
    // .env is optional; command-line environment variables still work.
  }
}

loadDotEnv();

const port = Number(process.env.PORT || 3001);
const host = process.env.HOST || "127.0.0.1";
const deepseekModel = process.env.DEEPSEEK_MODEL || "deepseek-v4-flash";
const deepseekBaseUrl = (process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com").replace(/\/$/, "");

let documents = [];
let chunks = [];
let documentFrequency = new Map();

function jsonResponse(res, statusCode, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body)
  });
  res.end(body);
}

function textResponse(res, statusCode, body, contentType = "text/plain; charset=utf-8") {
  res.writeHead(statusCode, {
    "content-type": contentType,
    "content-length": Buffer.byteLength(body)
  });
  res.end(body);
}

function normalizeText(value) {
  return String(value || "")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function tokenize(text) {
  const normalized = String(text || "").toLowerCase();
  const groups = normalized.match(/[\u4e00-\u9fff]+|[a-z0-9]+/g) || [];
  const tokens = [];

  for (const group of groups) {
    if (/^[\u4e00-\u9fff]+$/.test(group)) {
      tokens.push(group);
      for (const char of group) tokens.push(char);
      for (let index = 0; index < group.length - 1; index += 1) {
        tokens.push(group.slice(index, index + 2));
      }
    } else if (group.length > 1) {
      tokens.push(group);
    }
  }

  return tokens.filter((token) => token.length > 0);
}

function buildTermFrequency(tokens) {
  const tf = new Map();
  for (const token of tokens) {
    tf.set(token, (tf.get(token) || 0) + 1);
  }
  return tf;
}

function splitIntoChunks(document) {
  const sections = [];
  let currentSection = [];

  for (const line of normalizeText(document.content).split("\n")) {
    if (/^#{1,3}\s+/.test(line) && currentSection.length > 0) {
      sections.push(currentSection.join("\n").trim());
      currentSection = [line];
    } else {
      currentSection.push(line);
    }
  }

  if (currentSection.length > 0) {
    sections.push(currentSection.join("\n").trim());
  }

  const output = [];
  const maxLength = 760;

  for (const section of sections.filter(Boolean)) {
    if (section.length <= maxLength) {
      output.push(section);
    } else {
      const paragraphs = section
        .split(/\n{2,}/)
        .map((paragraph) => paragraph.trim())
        .filter(Boolean);

      let buffer = "";
      for (const paragraph of paragraphs) {
        const next = buffer ? `${buffer}\n\n${paragraph}` : paragraph;
        if (next.length <= maxLength) {
          buffer = next;
          continue;
        }

        if (buffer) output.push(buffer);

        if (paragraph.length <= maxLength) {
          buffer = paragraph;
        } else {
          for (let start = 0; start < paragraph.length; start += maxLength) {
            output.push(paragraph.slice(start, start + maxLength));
          }
          buffer = "";
        }
      }

      if (buffer) output.push(buffer);
    }
  }

  return output.map((text, index) => ({
    id: `${document.id}#${index + 1}`,
    documentId: document.id,
    title: document.title,
    text,
    index
  }));
}

function rebuildIndex() {
  chunks = documents.flatMap(splitIntoChunks).map((chunk) => {
    const tokens = tokenize(chunk.text);
    return {
      ...chunk,
      tokens,
      tf: buildTermFrequency(tokens)
    };
  });

  documentFrequency = new Map();
  for (const chunk of chunks) {
    const uniqueTokens = new Set(chunk.tokens);
    for (const token of uniqueTokens) {
      documentFrequency.set(token, (documentFrequency.get(token) || 0) + 1);
    }
  }
}

async function loadKnowledgeBase() {
  const entries = await readdir(knowledgeDir, { withFileTypes: true }).catch(() => []);
  const loadedDocuments = [];

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!/\.(md|txt)$/i.test(entry.name)) continue;

    const absolutePath = path.join(knowledgeDir, entry.name);
    const content = await readFile(absolutePath, "utf8");
    loadedDocuments.push({
      id: entry.name.replace(/\.(md|txt)$/i, ""),
      title: entry.name,
      content: normalizeText(content),
      source: "file"
    });
  }

  documents = loadedDocuments;
  rebuildIndex();
}

function scoreChunk(questionTokens, questionText, chunk) {
  if (questionTokens.length === 0) return 0;

  let score = 0;
  const uniqueQuestionTokens = [...new Set(questionTokens)];
  const chunkTextLower = chunk.text.toLowerCase();
  const totalChunks = Math.max(chunks.length, 1);

  for (const token of uniqueQuestionTokens) {
    const frequency = chunk.tf.get(token) || 0;
    if (!frequency) continue;

    const df = documentFrequency.get(token) || 1;
    const idf = Math.log((totalChunks + 1) / (df + 0.5)) + 1;
    score += (1 + Math.log(frequency)) * idf;
  }

  const compactQuestion = questionText.replace(/\s/g, "").toLowerCase();
  const compactChunk = chunkTextLower.replace(/\s/g, "");
  if (compactQuestion.length >= 4 && compactChunk.includes(compactQuestion)) {
    score += 4;
  }

  return score / Math.sqrt(chunk.tokens.length + 1);
}

function searchDocuments(question, limit = 4) {
  const normalizedQuestion = normalizeText(question);
  const questionTokens = tokenize(normalizedQuestion);
  const minimumScore = 0.5;

  return chunks
    .map((chunk) => ({
      ...chunk,
      score: scoreChunk(questionTokens, normalizedQuestion, chunk)
    }))
    .filter((chunk) => chunk.score >= minimumScore)
    .sort((left, right) => right.score - left.score)
    .slice(0, limit)
    .map(({ tf, tokens, ...chunk }) => chunk);
}

function splitSentences(text) {
  return normalizeText(text)
    .split(/(?<=[。！？!?；;.\n])/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length >= 8);
}

function cleanAnswerSentence(sentence) {
  return sentence
    .split("\n")
    .map((line) => line.replace(/^#{1,6}\s+/, "").trim())
    .filter(Boolean)
    .join(" ")
    .replace(/^[-*]\s*/, "")
    .trim();
}

function buildExtractiveAnswer(question, hits) {
  if (hits.length === 0) {
    return "我在知识库里没有找到足够相关的依据。建议补充更明确的产品政策、订单规则或人工客服处理流程后再回答这个问题。";
  }

  const primaryHit = hits[0];
  const questionTokens = new Set(tokenize(question));
  const sentences = splitSentences(primaryHit.text).map((sentence, index) => ({
    sentence: cleanAnswerSentence(sentence),
    index,
    score: tokenize(sentence).filter((token) => questionTokens.has(token)).length
  }));

  const rankedSentences = sentences.sort((left, right) => right.score - left.score);
  const bestSentences = rankedSentences
    .filter((item) => item.sentence.length > 0)
    .slice(0, 3)
    .sort((left, right) => left.index - right.index);

  if (bestSentences.length === 0) {
    return "我在知识库里没有找到足够相关的依据。建议补充更明确的产品政策、订单规则或人工客服处理流程后再回答这个问题。";
  }

  const answerLines = bestSentences.map((item) => item.sentence);
  return `根据「${primaryHit.title}」里的相关片段，可以这样回答：\n\n${answerLines.map((line) => `- ${line}`).join("\n")}\n\n如果你需要，我可以继续按这些依据整理成更正式的客服话术。`;
}

function shouldEscalate(question, hits) {
  const text = question.toLowerCase();
  const escalationKeywords = ["投诉", "赔偿", "律师", "起诉", "人工", "主管", "退款失败", "敏感信息", "银行卡", "身份证"];

  return hits.length === 0 || escalationKeywords.some((keyword) => text.includes(keyword));
}

function getHumanHandoffReason(question) {
  const text = question.toLowerCase();
  const rules = [
    { keyword: "投诉", reason: "投诉处理需要人工客服记录事实、核实订单并跟进处理结果。" },
    { keyword: "赔偿", reason: "赔偿诉求涉及责任认定和审批，不能由自动客服直接承诺。" },
    { keyword: "律师", reason: "法律相关问题需要人工客服或法务流程介入。" },
    { keyword: "起诉", reason: "法律争议需要进入人工处理流程。" },
    { keyword: "人工", reason: "用户明确要求人工客服，应优先转人工。" }
  ];

  return rules.find((rule) => text.includes(rule.keyword))?.reason || "";
}

function buildContext(hits) {
  return hits
    .map((hit, index) => `[${index + 1}] ${hit.title} / chunk ${hit.index + 1}\n${hit.text}`)
    .join("\n\n---\n\n");
}

async function generateWithDeepSeek(question, hits) {
  if (!process.env.DEEPSEEK_API_KEY || hits.length === 0) return null;

  const context = buildContext(hits);
  const response = await fetch(`${deepseekBaseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${process.env.DEEPSEEK_API_KEY}`
    },
    body: JSON.stringify({
      model: deepseekModel,
      temperature: 0.2,
      messages: [
        {
          role: "system",
          content:
            "你是一个谨慎的中文客服知识库问答 Agent。只能依据给定知识库回答；没有依据就说明无法确认，并建议转人工。回答要简洁、友好，并在结尾列出引用来源编号。"
        },
        {
          role: "user",
          content: `用户问题：${question}\n\n知识库片段：\n${context}`
        }
      ]
    })
  });

  if (!response.ok) {
    const errorBody = await response.text();
    throw new Error(`DeepSeek API ${response.status}: ${errorBody}`);
  }

  const data = await response.json();
  return data.choices?.[0]?.message?.content || null;
}

async function runAgent(question) {
  const trace = [];
  const cleanedQuestion = normalizeText(question);

  trace.push({
    step: "receive_question",
    detail: "清理用户输入，准备检索知识库。"
  });

  const hits = searchDocuments(cleanedQuestion, 4);
  trace.push({
    step: "search_documents",
    detail: `检索到 ${hits.length} 个相关片段。`
  });

  const escalationNeeded = shouldEscalate(cleanedQuestion, hits);
  if (escalationNeeded) {
    trace.push({
      step: "escalation_check",
      detail: "命中高风险或低置信度场景，回答中会提示转人工。"
    });
  }

  const handoffReason = getHumanHandoffReason(cleanedQuestion);
  if (handoffReason) {
    trace.push({
      step: "human_handoff",
      detail: handoffReason
    });

    return {
      answer: `这个问题建议转人工处理。\n\n原因：${handoffReason}\n\n你可以先记录用户账号、订单号、问题描述、期望处理方式和相关截图，再提交给人工客服或主管审批。自动客服不应直接承诺赔偿、法律结论或特殊退款结果。`,
      citations: hits.map((hit) => ({
        id: hit.id,
        title: hit.title,
        score: Number(hit.score.toFixed(3)),
        preview: hit.text.slice(0, 220)
      })),
      trace,
      mode: "human-handoff"
    };
  }

  let mode = "local-extractive";
  let answer;

  try {
    const generated = await generateWithDeepSeek(cleanedQuestion, hits);
    if (generated) {
      mode = "deepseek";
      answer = generated;
      trace.push({
        step: "generate_answer",
        detail: `使用 ${deepseekModel} 基于检索片段生成回答。`
      });
    }
  } catch (error) {
    trace.push({
      step: "model_fallback",
      detail: `模型调用失败，改用本地抽取式回答：${error.message.slice(0, 120)}`
    });
  }

  if (!answer) {
    answer = buildExtractiveAnswer(cleanedQuestion, hits);
    trace.push({
      step: "generate_answer",
      detail: "未配置模型 API key，使用本地抽取式回答。"
    });
  }

  if (escalationNeeded) {
    answer += hits.length === 0
      ? "\n\n提示：当前知识库没有足够依据，建议补充文档或转人工确认。"
      : "\n\n提示：这个问题可能需要人工客服确认，尤其涉及退款、投诉、隐私或法律风险时，不建议完全自动处理。";
  }

  return {
    answer,
    citations: hits.map((hit) => ({
      id: hit.id,
      title: hit.title,
      score: Number(hit.score.toFixed(3)),
      preview: hit.text.slice(0, 220)
    })),
    trace,
    mode
  };
}

async function parseJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const rawBody = Buffer.concat(chunks).toString("utf8");
  if (!rawBody) return {};
  return JSON.parse(rawBody);
}

function getContentType(filePath) {
  const extension = path.extname(filePath).toLowerCase();
  const types = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml"
  };
  return types[extension] || "application/octet-stream";
}

async function serveStatic(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname);
  const absolutePath = path.normalize(path.join(publicDir, pathname));

  if (!absolutePath.startsWith(publicDir)) {
    textResponse(res, 403, "Forbidden");
    return;
  }

  try {
    const content = await readFile(absolutePath);
    res.writeHead(200, { "content-type": getContentType(absolutePath) });
    res.end(content);
  } catch {
    textResponse(res, 404, "Not found");
  }
}

async function handleApi(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === "GET" && url.pathname === "/api/health") {
    jsonResponse(res, 200, {
      ok: true,
      documents: documents.length,
      chunks: chunks.length,
      modelEnabled: Boolean(process.env.DEEPSEEK_API_KEY),
      provider: "deepseek",
      model: deepseekModel
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/documents") {
    jsonResponse(res, 200, {
      documents: documents.map((document) => ({
        id: document.id,
        title: document.title,
        source: document.source,
        characters: document.content.length
      })),
      chunks: chunks.length
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/documents") {
    const body = await parseJsonBody(req);
    const title = normalizeText(body.title || `临时文档 ${documents.length + 1}`);
    const content = normalizeText(body.content);

    if (!content || content.length < 20) {
      jsonResponse(res, 400, { error: "文档内容太短，请至少输入 20 个字符。" });
      return;
    }

    const id = `manual-${Date.now()}`;
    documents.push({ id, title, content, source: "manual" });
    rebuildIndex();

    jsonResponse(res, 201, {
      document: { id, title, source: "manual", characters: content.length },
      chunks: chunks.length
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/ask") {
    const body = await parseJsonBody(req);
    const question = normalizeText(body.question);

    if (!question) {
      jsonResponse(res, 400, { error: "请输入问题。" });
      return;
    }

    const result = await runAgent(question);
    jsonResponse(res, 200, result);
    return;
  }

  jsonResponse(res, 404, { error: "API not found" });
}

const server = createServer(async (req, res) => {
  try {
    if (req.url?.startsWith("/api/")) {
      await handleApi(req, res);
      return;
    }

    await serveStatic(req, res);
  } catch (error) {
    jsonResponse(res, 500, {
      error: "Internal server error",
      detail: error.message
    });
  }
});

await loadKnowledgeBase();

server.listen(port, host, () => {
  console.log(`Customer doc agent running at http://${host}:${port}`);
  console.log(`Loaded ${documents.length} documents and ${chunks.length} chunks.`);
  if (!process.env.DEEPSEEK_API_KEY) {
    console.log("DEEPSEEK_API_KEY is not set, using local extractive answers.");
  }
});
