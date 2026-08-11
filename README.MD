# DeepSeek to OpenAI API

将 DeepSeek Chat API 转换为 OpenAI 兼容格式的代理服务。

## 功能特性

- ✅ 完全兼容 OpenAI Chat Completions API 格式
- ✅ 完全兼容 Anthropic Messages API 格式
- ✅ 支持流式响应 (SSE)
- ✅ 支持多轮对话（自动保持上下文）
- ✅ 支持多账号配置与随机负载均衡
- ✅ 支持 OpenAI 兼容的 API Key 验证
- ✅ 支持 OpenAI 兼容的思考模式（reasoning_effort / thinking）
- ✅ 支持 OpenAI 兼容的网络搜索（web_search_options / tools）
- ✅ 支持工具调用功能
- ✅ 自动 POW 验证
- ✅ 可配置模型映射
- ✅ 可配置日志等级

## 快速开始

### 安装依赖

```bash
npm install
```

### 配置环境变量

创建 `.env` 文件（可选）：

```env
# 服务端口（默认 3002）
PORT=3002

# 日志等级 (ERROR/WARN/INFO/DEBUG)
LOG_LEVEL=INFO

# API Key 验证（可选，不配置则跳过验证）
API_KEYS=["sk-key1","sk-key2"]
# 或逗号分隔
API_KEYS=sk-key1,sk-key2

# 账号配置
DEEPSEEK_ACCOUNTS=[{"email":"your_email","password":"your_password"}]
# 或密码为空时，使用账号作为密码
DEEPSEEK_ACCOUNTS=[{"email":"your_email"}]
# 或使用逗号分隔格式（账号密码用 | 分隔）
DEEPSEEK_ACCOUNTS=user1|pass1,user2
# 或使用换行分隔格式
DEEPSEEK_ACCOUNTS=user1|pass1
user2

# 模型类型配置（可选）
DEEPSEEK_MODEL_TYPES=["default","expert"]

# 模型映射配置（可选）
# 单个映射
DEEPSEEK_MODEL_MAPPING={"default":"deepseek-v4-flash","expert":"deepseek-v4-pro"}
# 或多个映射（逗号分隔，随机选择）
DEEPSEEK_MODEL_MAPPING={"default":"deepseek-v4-flash,gpt-5.4","expert":"deepseek-v4-pro"}

# 工具调用模式（可选，默认关闭）
TOOL_CALL_MODE=0
```

### 启动服务

```bash
npm run dev
```

或

```bash
npm start
```

## Docker 部署

### 构建镜像

```bash
docker build -t deepseek2api .
```

### 运行容器

```bash
docker run -d \
  --name deepseek2api \
  -p 3002:3002 \
  -e DEEPSEEK_ACCOUNTS='[{"email":"your_email","password":"your_password"}]' \
  deepseek2api
```

### 使用环境变量文件

```bash
docker run -d \
  --name deepseek2api \
  -p 3002:3002 \
  --env-file .env \
  deepseek2api
```

### Docker Compose

创建 `docker-compose.yml`：

```yaml
version: '3.8'
services:
  deepseek2api:
    build: .
    ports:
      - "3002:3002"
    environment:
      - PORT=3002
      - DEEPSEEK_ACCOUNTS=[{"email":"your_email","password":"your_password"}]
    restart: unless-stopped
```

运行：

```bash
docker-compose up -d
```

## Vercel 部署

### 前置要求

Vercel 部署**必须创建 KV Store** 用于持久化账号认证缓存（Serverless 函数无状态，文件系统只读）。

#### 1. 创建 KV Store

进入 [Vercel Dashboard](https://vercel.com/dashboard) → 选择项目 → **Storage** → **Create Database** → 选择 **KV**。

创建后 Vercel 自动将 `KV_URL` 注入项目环境变量，无需手动配置。

> 缺少 KV Store 时所有请求将返回错误提示。

#### 2. 配置环境变量

在 Vercel 项目 **Settings → Environment Variables** 中配置：

| 变量名 | 说明 | 必填 |
|--------|------|------|
| `DEEPSEEK_ACCOUNTS` | 账号列表 | 是 |
| `API_KEYS` | API Key 列表 | 否 |
| `LOG_LEVEL` | 日志等级 | 否（默认 INFO） |
| `TOOL_CALL_MODE` | 工具调用模式 | 否（默认关闭） |
| `DEEPSEEK_MODEL_MAPPING` | 模型映射 | 否 |

#### 3. 与本地/Docker 的区别

| 行为 | 本地/Docker | Vercel |
|------|------------|--------|
| 缓存存储 | `.auth-cache.json` 文件 | Vercel KV（跨实例持久化） |
| 账号初始化 | 启动时批量登录所有账号 | 首次请求时延迟登录 |
| 文件系统 | 可读写 | 只读（仅 `/tmp` 可写） |
| 定时任务 | 每小时检查账号解封 | 无（Serverless 按需执行） |

### 部署方式

**方式一：Vercel CLI**

```bash
npm install -g vercel
vercel
```

**方式二：Vercel Dashboard**

直接在 [vercel.com](https://vercel.com) 导入 Git 仓库即可，`vercel.json` 已包含配置。

---

### OpenAI 兼容 API

| 端点 | 方法 | 说明 |
|------|------|------|
| `/v1/chat/completions` | POST | 聊天补全接口 |
| `/v1/models` | GET | 获取可用模型列表 |
| `/health` | GET | 健康检查 |

### Anthropic 兼容 API

| 端点 | 方法 | 说明 |
|------|------|------|
| `/v1/messages` | POST | Anthropic Messages 接口 |
| `/anthropic/v1/messages` | POST | Anthropic Messages 接口（原生路径） |
| `/anthropic/v1/models` | GET | 获取可用模型列表 |
| `/v1/messages/count_tokens` | POST | 计算 token 数量 |

> Anthropic API 使用 `X-API-Key` 头进行认证，与 OpenAI 的 `Authorization: Bearer` 方式兼容。

## 使用示例

### OpenAI 格式 - 非流式请求

```bash
curl -X POST http://localhost:3002/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer sk-your-api-key" \
  -d '{
    "model": "default",
    "messages": [
      {"role": "user", "content": "你好"}
    ]
  }'
```

### OpenAI 格式 - 流式请求

```bash
curl -X POST http://localhost:3002/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer sk-your-api-key" \
  -d '{
    "model": "default",
    "messages": [
      {"role": "user", "content": "你好"}
    ],
    "stream": true
  }'
```

> 如果未配置 `API_KEYS`，则不需要 `Authorization` 头。

### Anthropic 格式 - 基础请求

```bash
curl -X POST http://localhost:3002/v1/messages \
  -H "Content-Type: application/json" \
  -H "anthropic-version: 2023-06-01" \
  -H "x-api-key: your-api-key" \
  -d '{
    "model": "default",
    "max_tokens": 1024,
    "messages": [{"role": "user", "content": "你好"}]
  }'
```

### Anthropic 格式 - 带思考模式

```bash
curl -X POST http://localhost:3002/v1/messages \
  -H "Content-Type: application/json" \
  -H "anthropic-version: 2023-06-01" \
  -d '{
    "model": "default",
    "max_tokens": 1024,
    "thinking": {"type": "enabled"},
    "messages": [{"role": "user", "content": "解释相对论"}]
  }'
```

### Anthropic 格式 - 流式请求

```bash
curl -X POST http://localhost:3002/v1/messages \
  -H "Content-Type: application/json" \
  -H "anthropic-version: 2023-06-01" \
  -d '{
    "model": "default",
    "max_tokens": 1024,
    "stream": true,
    "messages": [{"role": "user", "content": "你好"}]
  }'
```

### 使用 OpenAI SDK

```javascript
import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: 'http://localhost:3002/v1',
  apiKey: 'sk-your-api-key' // 如果未配置 API_KEYS，可设为任意值
});

const response = await client.chat.completions.create({
  model: 'default',
  messages: [{ role: 'user', content: '你好' }],
  stream: true
});

for await (const chunk of response) {
  process.stdout.write(chunk.choices[0]?.delta?.content || '');
}
```

## 默认模型

| Model ID | Model Type | 说明 |
|----------|------------|------|
| `default` | default | 默认模型 |
| `expert` | expert | 专家模型 |

## 环境变量说明

| 变量名 | 说明 | 默认值 |
|--------|------|--------|
| `PORT` | 服务端口 | `3002` |
| `LOG_LEVEL` | 日志等级 (ERROR/WARN/INFO/DEBUG) | `INFO` |
| `API_KEYS` | API Key 列表 (JSON 数组或逗号分隔) | 无（跳过验证） |
| `DEEPSEEK_ACCOUNTS` | 账号列表 (JSON数组/逗号分隔/换行分隔) | 无 |
| `DEEPSEEK_ACCOUNTS_URL` | 远程获取账号列表的 URL（优先级高于 DEEPSEEK_ACCOUNTS） | 无 |
| `DEEPSEEK_MODEL_TYPES` | 可用模型类型列表 | `["default", "expert"]` |
| `DEEPSEEK_MODEL_MAPPING` | 模型类型到模型 ID 的映射 | `{}` |
| `TOOL_CALL_MODE` | 工具调用模式 (0=关闭, 1=开启) | `0`（关闭） |

## 注意事项

1. 此服务需要 DeepSeek 账号才能正常工作
2. 启动时会验证所有账号并清除旧缓存
3. 多账号会随机负载均衡
4. 建议在生产环境中使用 HTTPS
5. 该项目可能导致账号被封禁，请谨慎使用

## 响应头说明

每个 `/v1/chat/completions` 请求的响应都会包含以下自定义响应头：

| 响应头 | 说明 | 示例 |
|--------|------|------|
| `X-Account-Total` | 配置的账号总数 | `2` |
| `X-Account-Success` | 成功登录的账号数 | `1` |
| `X-Account-Index` | 当前使用的账号索引（0-based） | `0` |
| `X-Account-Id` | 当前使用的账号ID（email） | `user@qq.com` |

## 多轮对话

服务自动支持多轮对话。当客户端发送包含历史消息的请求时，服务会将所有消息格式化后发送给 DeepSeek API。

**工作原理：**

1. 所有历史消息被格式化为特殊格式的 prompt
2. 每次请求都创建新的会话
3. DeepSeek API 会根据完整的上下文生成响应

**示例：**

```javascript
const messages = [
  { role: 'user', content: '你好' },
  { role: 'assistant', content: '你好！有什么可以帮助你的吗？' },
  { role: 'user', content: '今天天气怎么样？' }
];

// 服务会自动将所有消息格式化后发送
```

## 多账号负载均衡

当配置多个账号时，服务会自动进行负载均衡：

1. **随机选择**：每次请求随机选择一个可用账号
2. **故障转移**：账号登录失败时自动尝试其他账号
3. **状态追踪**：失败的账号会被标记，后续请求自动跳过

**配置示例：**
```env
DEEPSEEK_ACCOUNTS=[{"email":"user1@qq.com","password":"pass1"},{"email":"user2@qq.com","password":"pass2"}]
```

## 思考模式

服务支持 OpenAI 兼容的思考模式参数，启用后模型会先输出思考过程，再输出最终回答。

### 启用方式

**方式一：使用 `reasoning_effort` 参数**

```bash
curl -X POST http://localhost:3002/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer sk-your-api-key" \
  -d '{
    "model": "default",
    "messages": [{"role": "user", "content": "解释相对论"}],
    "reasoning_effort": "high"
  }'
```

**方式二：使用 `thinking` 参数**

```bash
curl -X POST http://localhost:3002/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer sk-your-api-key" \
  -d '{
    "model": "default",
    "messages": [{"role": "user", "content": "解释相对论"}],
    "thinking": {"type": "enabled"}
  }'
```

### 参数说明

| 参数 | 值 | 说明 |
|------|---|------|
| `reasoning_effort` | `low`, `medium`, `high`, `max` | 思考强度，设置后自动启用思考模式 |
| `thinking.type` | `enabled`, `disabled` | 思考模式开关 |

### OpenAI 响应格式

启用思考模式后，响应中会包含 `reasoning_content` 字段：

```json
{
  "id": "chatcmpl-xxx",
  "object": "chat.completion",
  "choices": [{
    "index": 0,
    "message": {
      "role": "assistant",
      "content": "最终回答内容",
      "reasoning_content": "思考过程内容"
    },
    "finish_reason": "stop"
  }]
}
```

### Anthropic 响应格式

Anthropic API 响应中会包含 `thinking` block：

```json
{
  "content": [
    {
      "type": "thinking",
      "thinking": "思考内容..."
    },
    {
      "type": "text",
      "text": "回答内容..."
    }
  ]
}
```

### 流式响应

流式模式下，思考内容通过 `delta.reasoning_content` 字段返回：

```json
{
  "id": "chatcmpl-xxx",
  "object": "chat.completion.chunk",
  "choices": [{
    "index": 0,
    "delta": {
      "content": "",
      "reasoning_content": "思考内容片段"
    }
  }]
}
```

## 搜索模式

服务支持 OpenAI 兼容的网络搜索参数，启用后模型可以搜索网络获取最新信息。

### 启用方式

**方式一：使用 `web_search_options` 参数**

```bash
curl -X POST http://localhost:3002/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer sk-your-api-key" \
  -d '{
    "model": "default",
    "messages": [{"role": "user", "content": "今天新闻"}],
    "web_search_options": {}
  }'
```

**方式二：使用 `tools` 参数**

```bash
curl -X POST http://localhost:3002/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer sk-your-api-key" \
  -d '{
    "model": "default",
    "messages": [{"role": "user", "content": "今天新闻"}],
    "tools": [{"type": "web_search"}]
  }'
```

### 参数说明

| 参数 | 格式 | 说明 |
|------|------|------|
| `web_search_options` | `{}` 或详细配置 | OpenAI Chat Completions API 的搜索选项 |
| `tools` | `[{"type": "web_search"}]` | OpenAI Responses API 的搜索工具 |

### 组合使用

思考模式和搜索模式可以同时启用：

```bash
curl -X POST http://localhost:3002/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer sk-your-api-key" \
  -d '{
    "model": "default",
    "messages": [{"role": "user", "content": "分析最新的AI发展趋势"}],
    "reasoning_effort": "high",
    "web_search_options": {}
  }'
```

## Anthropic API 支持

服务支持 Anthropic Messages API 格式，可以将 Anthropic 请求转换为 DeepSeek 格式处理。

### 请求格式转换

Anthropic 请求会自动转换为内部格式：

- `system` 参数转换为 system role message
- `messages` 中的 content blocks 转换为对应的 OpenAI 格式
- `tools` 参数转换为工具调用指令

### 支持的 Content Block 类型

| 类型 | 说明 |
|------|------|
| `text` | 文本内容 |
| `thinking` | 思考内容（assistant role） |
| `tool_use` | 工具调用（assistant role） |
| `tool_result` | 工具结果（user role） |

### 流式响应格式

Anthropic 流式响应使用 SSE 格式，包含以下事件类型：

| 事件类型 | 说明 |
|----------|------|
| `message_start` | 消息开始 |
| `content_block_start` | 内容块开始 |
| `content_block_delta` | 内容块增量 |
| `content_block_stop` | 内容块结束 |
| `message_delta` | 消息增量（包含 stop_reason） |
| `message_stop` | 消息结束 |
| `ping` | 心跳 |

## POW 验证机制

### 工作流程

1. **每次请求都重新获取 POW**：不缓存 POW，确保每次请求都有有效的验证
2. **复用 authorization**：账号登录后保存 authorization，后续请求复用
3. **失败重试**：POW 验证失败时自动重新获取并重试

### 相关文件

- `src/pow_wasm.js` - POW 计算逻辑
- `src/sha3_wasm_bg.*.wasm` - WASM 二进制文件

### WASM 文件获取

**方法一：通过 npm 临时安装**
```bash
npm install @ziuchen/deepseek-api
cp node_modules/@ziuchen/deepseek-api/dist/sha3_wasm_bg.*.wasm src/
npm uninstall @ziuchen/deepseek-api
```

**方法二：从 DeepSeek 网站获取**
1. 打开 https://chat.deepseek.com/
2. 打开浏览器开发者工具 (F12) -> Network 标签
3. 刷新页面，搜索 `sha3_wasm` 相关的 wasm 文件
4. 下载并保存到 `src/` 目录

## 账号状态管理

### 启动时验证

服务启动时会验证所有配置的账号，并保存状态到 `.auth-cache.json`：

```
配置了 2 个账号，正在验证...

验证账号: user1@qq.com
账号 user1@qq.com 验证成功!

验证账号: user2@qq.com
账号 user2@qq.com 验证失败: 密码错误

账号状态:
  1. user1@qq.com - ✓ 正常
  2. user2@qq.com - ❌ 失败: 密码错误

共 1/2 个账号可用
```

### 缓存文件格式

`.auth-cache.json` 保存每个账号的状态：

```json
[
  {
    "email": "user1@qq.com",
    "authorization": "xxx",
    "device_id": "xxx",
    "timestamp": 1234567890,
    "failed": false,
    "error": null
  },
  {
    "email": "user2@qq.com",
    "authorization": null,
    "device_id": null,
    "timestamp": 1234567890,
    "failed": true,
    "error": "密码错误"
  }
]
```

### 账号选择策略

- 随机选择账号时自动排除失败的账号
- 登录失败时自动尝试其他可用账号
- 所有账号都失败时返回认证错误

## License

MIT