const healthText = document.querySelector("#healthText");
const modeText = document.querySelector("#modeText");
const docCount = document.querySelector("#docCount");
const chunkCount = document.querySelector("#chunkCount");
const documentList = document.querySelector("#documentList");
const documentForm = document.querySelector("#documentForm");
const documentStatus = document.querySelector("#documentStatus");
const askForm = document.querySelector("#askForm");
const questionInput = document.querySelector("#questionInput");
const answerArea = document.querySelector("#answerArea");
const askButton = document.querySelector("#askButton");
const clearButton = document.querySelector("#clearButton");

async function requestJson(url, options = {}) {
  const response = await fetch(url, {
    headers: {
      "content-type": "application/json",
      ...(options.headers || {})
    },
    ...options
  });

  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload.error || payload.detail || "请求失败");
  }
  return payload;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function renderDocuments(payload) {
  docCount.textContent = payload.documents.length;
  chunkCount.textContent = payload.chunks;

  documentList.innerHTML = payload.documents
    .map(
      (document) => `
        <article class="document-item">
          <div class="document-title">${escapeHtml(document.title)}</div>
          <div class="document-meta">${escapeHtml(document.source)} · ${document.characters} 字符</div>
        </article>
      `
    )
    .join("");
}

function getModeLabel(mode) {
  const labels = {
    deepseek: "DeepSeek 生成回答",
    "human-handoff": "人工交接模式",
    "local-extractive": "本地抽取式回答"
  };
  return labels[mode] || mode;
}

async function refreshDocuments() {
  const [health, documentPayload] = await Promise.all([
    requestJson("/api/health"),
    requestJson("/api/documents")
  ]);

  healthText.textContent = health.modelEnabled ? `DeepSeek 已启用：${health.model}` : "未配置 DeepSeek API key，使用本地回答";
  modeText.textContent = health.modelEnabled ? `DeepSeek：${health.model}` : "本地抽取式回答";
  renderDocuments(documentPayload);
}

function renderAnswer(result) {
  const citations = result.citations
    .map(
      (citation, index) => `
        <article class="citation-item">
          <div class="citation-head">
            <span>[${index + 1}] ${escapeHtml(citation.title)}</span>
            <span class="citation-score">score ${citation.score}</span>
          </div>
          <p class="citation-preview">${escapeHtml(citation.preview)}...</p>
        </article>
      `
    )
    .join("");

  const trace = result.trace
    .map(
      (item, index) => `
        <article class="trace-item">
          <div class="trace-head">
            <span>${index + 1}. ${escapeHtml(item.step)}</span>
          </div>
          <div class="trace-detail">${escapeHtml(item.detail)}</div>
        </article>
      `
    )
    .join("");

  answerArea.innerHTML = `
    <section class="answer-block">
      <h3>回答</h3>
      <div class="answer-text">${escapeHtml(result.answer)}</div>
    </section>

    <section class="citation-block">
      <h3>引用片段</h3>
      <div class="citation-list">${citations || '<p class="error-text">没有检索到相关片段。</p>'}</div>
    </section>

    <section class="trace-block">
      <h3>Agent 执行轨迹</h3>
      <div class="trace-list">${trace}</div>
    </section>
  `;

  modeText.textContent = getModeLabel(result.mode);
}

documentForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const formData = new FormData(documentForm);
  const title = String(formData.get("title") || "").trim();
  const content = String(formData.get("content") || "").trim();

  documentStatus.textContent = "正在添加...";

  try {
    await requestJson("/api/documents", {
      method: "POST",
      body: JSON.stringify({ title, content })
    });
    documentForm.reset();
    documentStatus.textContent = "已添加，索引已重建。";
    await refreshDocuments();
  } catch (error) {
    documentStatus.textContent = error.message;
  }
});

askForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const question = questionInput.value.trim();
  if (!question) return;

  askButton.disabled = true;
  askButton.textContent = "思考中...";
  answerArea.innerHTML = '<p class="error-text">Agent 正在检索知识库并生成回答...</p>';

  try {
    const result = await requestJson("/api/ask", {
      method: "POST",
      body: JSON.stringify({ question })
    });
    renderAnswer(result);
  } catch (error) {
    answerArea.innerHTML = `<p class="error-text">${escapeHtml(error.message)}</p>`;
  } finally {
    askButton.disabled = false;
    askButton.textContent = "提问";
  }
});

clearButton.addEventListener("click", () => {
  questionInput.value = "";
  answerArea.innerHTML = `
    <div class="empty-state">
      <span class="empty-icon">?</span>
      <p>输入一个客户问题，Agent 会先检索知识库，再基于证据回答。</p>
    </div>
  `;
});

document.querySelectorAll(".sample-question").forEach((button) => {
  button.addEventListener("click", () => {
    questionInput.value = button.textContent.trim();
    questionInput.focus();
  });
});

refreshDocuments().catch((error) => {
  healthText.textContent = error.message;
});
