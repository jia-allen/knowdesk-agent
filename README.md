# 智能客服 / 文档问答 Agent

这是一个面向学习的最小可运行 Agent 项目：它可以读取本地知识库文档，接收用户问题，检索相关片段，再生成客服式回答。项目默认不依赖第三方包，只需要 Node.js 18+。

## 运行

```bash
npm start
```

然后打开：

```text
http://localhost:3001
```

如果你有 DeepSeek API key，可以这样启动，让 Agent 用模型基于检索结果生成自然语言回答：

```bash
DEEPSEEK_API_KEY=你的_key npm start
```

也可以在项目根目录新建 `.env`：

```bash
DEEPSEEK_API_KEY=你的_key
DEEPSEEK_MODEL=deepseek-v4-flash
```

项目启动时会自动读取 `.env`。

可选指定模型：

```bash
DEEPSEEK_API_KEY=你的_key DEEPSEEK_MODEL=deepseek-v4-flash npm start
```

没有 API key 时，项目会使用本地抽取式回答，方便你先理解完整流程。

## 项目结构

```text
.
├── knowledge-base/        # 示例知识库文档
├── public/                # 浏览器界面
├── src/server.js          # Agent 后端
├── package.json
└── README.md
```

## 这个 Agent 是怎么做出来的

### 1. 先准备知识库

示例文档放在 `knowledge-base/`：

- `product-faq.md`：账号、上传、安全、退款规则
- `shipping-policy.md`：发票、售后、外链分享

服务启动时会读取 `.md` 和 `.txt` 文件，变成内存里的 `documents`。

对应代码在 `src/server.js`：

```js
async function loadKnowledgeBase() {
  const entries = await readdir(knowledgeDir, { withFileTypes: true }).catch(() => []);
  // 读取 Markdown / txt，放进 documents
}
```

### 2. 把长文档切成片段

LLM 或检索系统不适合每次把整篇文档都塞进去，所以要先 chunk。

这个项目优先按 Markdown 标题切片；如果某个标题下面内容太长，再按段落拆成大约 760 个字符的小片段：

```js
function splitIntoChunks(document) {
  // 优先按标题拆 section，再处理过长 section
}
```

真实项目里这一步会更讲究：

- FAQ 可以按问答对切
- 产品手册可以按标题层级切
- 合同/政策可以按条款切
- 代码文档可以按 symbol 或 section 切

### 3. 给片段建立轻量检索索引

为了做到零依赖，这里没有接向量数据库，而是做了一个简化版关键词检索：

```js
function tokenize(text) {
  // 同时支持英文词和中文字符 / 中文 bigram
}

function rebuildIndex() {
  // 为每个 chunk 计算词频，并统计 document frequency
}
```

用户提问后，后端会给每个片段打分：

```js
function scoreChunk(questionTokens, questionText, chunk) {
  // 类似 TF-IDF：问题里的词在片段中出现越多，分数越高
}
```

这就是 RAG 里的 Retrieval，只是现在用本地关键词实现。后面你可以把这一层换成：

- embedding 模型 + 向量库
- pgvector
- Milvus
- Qdrant
- Elasticsearch
- reranker

### 4. Agent 不是直接回答，而是按步骤执行

这个项目的 Agent 流程在 `runAgent(question)`：

```js
async function runAgent(question) {
  // 1. receive_question
  // 2. search_documents
  // 3. escalation_check
  // 4. human_handoff 或 generate_answer
}
```

它会返回 `trace`，前端会展示执行轨迹。这样你能看见 Agent 每一步做了什么，而不是只看到一个神秘答案。

### 5. 风险场景要转人工

客服 Agent 不能所有问题都自动答，尤其是这些场景：

- 投诉
- 赔偿
- 法律风险
- 隐私信息
- 退款异常
- 没有知识库依据

代码里用 `shouldEscalate()` 做了一个最小版判断：

```js
function shouldEscalate(question, hits) {
  // 没检索到证据，或命中高风险关键词，就提示人工确认
}
```

如果用户明确提到投诉、赔偿、起诉、律师或要求人工，`getHumanHandoffReason()` 会让 Agent 直接进入人工交接模式，不再硬凑知识库答案。

真实线上系统里，这一步应该升级成：

- 风险分类模型
- 人工审批队列
- 工单系统
- 敏感信息脱敏
- 操作权限控制

### 6. 有模型时生成自然语言回答

如果设置了 `DEEPSEEK_API_KEY`，后端会把检索片段作为上下文交给 DeepSeek：

```js
async function generateWithDeepSeek(question, hits) {
  // 调用 DeepSeek Chat Completions API，让模型只能依据知识库片段回答
}
```

提示词的关键约束是：

- 只能依据给定知识库回答
- 没有依据就说明无法确认
- 涉及风险建议转人工
- 结尾列出引用来源编号

如果没有 API key，系统会走本地抽取式回答：

```js
function buildExtractiveAnswer(question, hits) {
  // 从命中的知识库片段里挑出最相关的句子
}
```

### 7. 前端只是调试台，但要像真实产品

前端在 `public/`：

- `index.html`：页面结构
- `styles.css`：工作台样式
- `app.js`：调用后端 API

主要 API：

```text
GET  /api/health      # 查看服务状态
GET  /api/documents   # 查看已加载文档
POST /api/documents   # 临时添加文档
POST /api/ask         # 向 Agent 提问
```

## 你下一步可以怎么升级

1. 把关键词检索换成 embedding + 向量库。
2. 给每条回答加置信度，低置信度自动转人工。
3. 接入真实客服工单系统。
4. 给知识库加租户隔离，避免 A 客户查到 B 客户资料。
5. 加 eval 数据集，用固定问题集评估回答准确率。
6. 把工具封装成 MCP server，让其他 Agent 也能调用这个知识库。

## 推荐练习顺序

1. 先跑起来，问几个示例问题。
2. 打开 `src/server.js`，从 `runAgent()` 开始读。
3. 修改 `knowledge-base/` 的文档，观察回答变化。
4. 修改 `shouldEscalate()`，加入你自己的转人工规则。
5. 接入 API key，比较模型回答和本地抽取式回答的区别。
6. 再考虑向量库，不要一开始就把系统做复杂。
