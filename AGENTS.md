# DeepSeek to OpenAI API 项目说明

## ⚠️ 重要提示

**请用户手动运行以下命令启动服务，Agent 不要自动运行：**

```bash
npm run dev
```

> 🔴 **禁止 Agent 自动执行**：Agent 不应该自己运行 `npm run dev` 或 `node src/index.js` 命令，必须由用户手动启动服务器。

---

## 环境变量配置

> `.env` 文件是**可选的**，程序在没有环境变量时也能正常启动。

在项目根目录创建 `.env` 文件（可选）：

### 服务配置

```
PORT=3002
LOG_LEVEL=INFO
API_KEYS=["sk-key1","sk-key2"]
```

> 默认端口: 3002
> 日志等级: ERROR, WARN, INFO, DEBUG (默认 INFO)
> API Key: 可选，支持 JSON 数组或逗号分隔格式，不配置则跳过验证

### 解封检测配置（可选）

```
# 解封复查失败后的重试退避（分钟，默认 60）
UNBAN_CHECK_INTERVAL_MINUTES=60
# 无 mute_until 封禁账号的重试间隔（小时，默认 24）
UNBAN_RETRY_NO_MUTE_HOURS=24
```

### 账号配置

```
DEEPSEEK_ACCOUNTS=[{"email":"your_email","password":"your_password"}]
# 或密码为空时，使用账号作为密码
DEEPSEEK_ACCOUNTS=[{"email":"your_email"}]
# 或使用逗号分隔格式（账号密码用 | 分隔）
DEEPSEEK_ACCOUNTS=user1|pass1,user2
# 或使用换行分隔格式
DEEPSEEK_ACCOUNTS=user1|pass1
user2
```

> 如果没有配置账号，服务会启动但请求会返回认证错误。

### 模型配置（可选）

```
# 配置可用的 model_type 列表（JSON数组或逗号分隔）
DEEPSEEK_MODEL_TYPES=["default","expert"]

# 配置 model_type 到 model id 的映射（只有配置了才生效）
# 单个映射
DEEPSEEK_MODEL_MAPPING={"default":"deepseek-v4-flash","expert":"deepseek-v4-pro"}
# 或多个映射（逗号分隔，随机选择）
DEEPSEEK_MODEL_MAPPING={"default":"deepseek-v4-flash,gpt-5.4","expert":"deepseek-v4-pro"}
```

**默认配置：**
- `model_types`: `["default", "expert"]`
- `model_mapping`: 无默认值，只有配置了环境变量才映射

**说明：**
- 当请求的 `model` 参数匹配映射中的 model id 时，会使用对应的 `model_type`
- 当请求的 `model` 参数没有映射时，直接作为 `model_type` 使用
- 响应中的 `model` 字段会显示映射后的 model id（如果配置了映射）
- 支持同一个 model_type 映射到多个 model id（逗号分隔），请求时随机选择一个

## API 端点

### OpenAI 兼容 API

- **Chat Completions**: `POST http://localhost:{PORT}/v1/chat/completions`
- **Models**: `GET http://localhost:{PORT}/v1/models`
- **Health**: `GET http://localhost:{PORT}/health`

### Anthropic 兼容 API

- **Messages**: `POST http://localhost:{PORT}/v1/messages`
- **Messages (Anthropic路径)**: `POST http://localhost:{PORT}/anthropic/v1/messages`
- **Models**: `GET http://localhost:{PORT}/anthropic/v1/models`
- **Count Tokens**: `POST http://localhost:{PORT}/v1/messages/count_tokens`

> Anthropic API 使用 `X-API-Key` 头进行认证，与 OpenAI 的 `Authorization: Bearer` 方式兼容。

## 默认支持的模型

- `default` - 默认模型
- `expert` - 专家模型
- 以及配置的模型映射中的所有模型变体

## 测试请求示例

### OpenAI 格式

```bash
curl -X POST http://localhost:3002/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"default","messages":[{"role":"user","content":"你好"}]}'
```

### Anthropic 格式

```bash
curl -X POST http://localhost:3002/v1/messages \
  -H "Content-Type: application/json" \
  -H "anthropic-version: 2023-06-01" \
  -d '{"model":"default","max_tokens":1024,"messages":[{"role":"user","content":"你好"}]}'
```

---

## 日志等级说明

| 等级 | 值 | 说明 |
|------|---|------|
| `ERROR` | 0 | 只输出错误信息 |
| `WARN` | 1 | 输出错误和警告 |
| `INFO` | 2 | 输出错误、警告和信息（默认） |
| `DEBUG` | 3 | 输出所有日志，包括调试信息 |

**使用方法：**
```bash
LOG_LEVEL=DEBUG npm run dev
```

---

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

### 思考模式支持

Anthropic API 的 `thinking` 参数会被转换为内部的思考模式：

```json
{
  "thinking": {
    "type": "enabled"
  }
}
```

响应中会包含 `thinking` block：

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

### 工具调用支持

Anthropic 工具调用格式会被转换为内部格式，响应中的工具调用以 `tool_use` block 返回：

```json
{
  "content": [
    {
      "type": "tool_use",
      "id": "toolu_xxx",
      "name": "get_weather",
      "input": {
        "location": "北京"
      }
    }
  ],
  "stop_reason": "tool_use"
}
```

### 工具结果格式

当发送工具结果时，使用 `tool_result` block：

```json
{
  "messages": [
    {"role": "user", "content": "北京天气怎么样？"},
    {"role": "assistant", "content": [{"type": "tool_use", "id": "toolu_xxx", "name": "get_weather", "input": {"location": "北京"}}]},
    {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "toolu_xxx", "content": "晴天，25℃"}]}
  ]
}
```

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

### 测试请求示例

**基础请求：**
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

**带思考模式：**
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

**带工具调用：**
```bash
curl -X POST http://localhost:3002/v1/messages \
  -H "Content-Type: application/json" \
  -H "anthropic-version: 2023-06-01" \
  -d '{
    "model": "default",
    "max_tokens": 1024,
    "tools": [
      {
        "name": "get_weather",
        "description": "获取天气信息",
        "input_schema": {
          "type": "object",
          "properties": {
            "location": {"type": "string", "description": "城市名称"}
          },
          "required": ["location"]
        }
      }
    ],
    "messages": [{"role": "user", "content": "北京天气怎么样？"}]
  }'
```

**流式请求：**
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

---

## 思考模式

服务支持 OpenAI 兼容的思考模式参数，启用后模型会先输出思考过程（`reasoning_content`），再输出最终回答（`content`）。

### 支持的参数

| 参数 | 格式 | 说明 |
|------|------|------|
| `reasoning_effort` | `"low"`, `"medium"`, `"high"`, `"max"` | 思考强度，设置后自动启用思考模式 |
| `thinking` | `{"type": "enabled"}` 或 `{"type": "disabled"}` | 思考模式开关 |

### 参数解析逻辑

```javascript
// 优先级：thinking.type > reasoning_effort > thinking_enabled

// 1. 检查 thinking.type 参数
if (thinking && thinking.type === 'enabled') {
  thinkingEnabled = true;
}

// 2. 检查 reasoning_effort 参数（设置后自动启用）
if (reasoning_effort) {
  thinkingEnabled = true;
}
```

### 响应格式

**非流式响应：**
```json
{
  "choices": [{
    "message": {
      "role": "assistant",
      "content": "最终回答",
      "reasoning_content": "思考过程"
    }
  }]
}
```

**流式响应：**
```json
{
  "choices": [{
    "delta": {
      "content": "",
      "reasoning_content": "思考内容片段"
    }
  }]
}
```

### 测试请求

```bash
# 使用 reasoning_effort 参数
curl -X POST http://localhost:3002/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"default","messages":[{"role":"user","content":"解释相对论"}],"reasoning_effort":"high"}'

# 使用 thinking 参数
curl -X POST http://localhost:3002/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"default","messages":[{"role":"user","content":"解释相对论"}],"thinking":{"type":"enabled"}}'
```

---

## 搜索模式

服务支持 OpenAI 兼容的网络搜索参数，启用后模型可以搜索网络获取最新信息。

### 支持的参数

| 参数 | 格式 | 说明 |
|------|------|------|
| `web_search_options` | `{}` 或详细配置 | OpenAI Chat Completions API 的搜索选项 |
| `tools` | `[{"type": "web_search"}]` | OpenAI Responses API 的搜索工具 |

### 参数解析逻辑

```javascript
// 默认启用搜索
let searchEnabled = true;

// 支持 web_search_options 参数
if (web_search_options !== undefined) {
  searchEnabled = true;
}

// 支持 tools 中的 web_search 类型
if (tools && Array.isArray(tools)) {
  const hasWebSearch = tools.some(tool => 
    tool && (tool.type === 'web_search' || tool.type === 'web_search_preview')
  );
  if (hasWebSearch) {
    searchEnabled = true;
  }
}
```

### 测试请求

```bash
# 使用 web_search_options 参数
curl -X POST http://localhost:3002/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"default","messages":[{"role":"user","content":"今天新闻"}],"web_search_options":{}}'

# 使用 tools 参数
curl -X POST http://localhost:3002/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"default","messages":[{"role":"user","content":"今天新闻"}],"tools":[{"type":"web_search"}]}'

# 组合使用思考和搜索
curl -X POST http://localhost:3002/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"default","messages":[{"role":"user","content":"分析AI发展趋势"}],"reasoning_effort":"high","web_search_options":{}}'
```

---

## 工具调用功能

> ⚠️ **重要提示**：工具调用功能可能导致账号被封禁，请谨慎使用！

### 环境变量配置

```bash
# 工具调用模式（默认 0 - 关闭）
# 0 - 关闭（默认）
# 1 - 简化XML格式（推荐，较隐蔽）
# 2 - JSON格式（兼容性好）
# 3 - 函数声明格式（最隐蔽，看起来像代码）
# 4 - DSML格式（ds2api原生方案，封号风险高）
TOOL_CALL_MODE=2
```

### 方案说明

| 方案 | 名称 | 风险等级 | 说明 |
|------|------|----------|------|
| 0 | 关闭 | - | 不启用工具调用（默认） |
| 1 | 简化XML格式 | 🟡 中 | 使用简化的 `<tool_calls>` 标记，较隐蔽 |
| 2 | JSON格式 | 🟢 低 | 使用 JSON 格式，兼容性最好 |
| 3 | 函数声明格式 | 🟢 低 | 使用函数声明语法 `@TOOL_CALL [name] {params}`，最隐蔽 |
| 4 | DSML格式 | 🔴 高 | ds2api原生方案，使用 `<|DSML|tool_calls>` 标记，封号风险高 |

### 工作原理

1. 用户在请求中传递 `tools` 参数（自定义工具，非 web_search 类型）
2. 服务将工具调用指令注入到 system prompt 中
3. DeepSeek 模型根据指令返回工具调用
4. 服务解析响应中的工具调用，以 OpenAI 兼容格式返回

### 多轮对话支持

当用户执行工具后，需要将工具结果以 `tool` role 的消息传回：

```json
{
  "messages": [
    {"role": "user", "content": "北京今天天气怎么样？"},
    {"role": "assistant", "content": "", "tool_calls": [...]},
    {"role": "tool", "tool_call_id": "call_xxx", "content": "{\"temperature\":\"25℃\",\"weather\":\"晴\"}"}
  ],
  "tools": [...]
}
```

工具结果会自动格式化并注入到 prompt 中，模型会根据结果继续对话。

### 支持的工具格式

**OpenAI 标准格式：**
```json
{
  "tools": [
    {
      "type": "function",
      "function": {
        "name": "get_weather",
        "description": "获取天气信息",
        "parameters": {
          "type": "object",
          "properties": {
            "location": {
              "type": "string",
              "description": "城市名称"
            }
          },
          "required": ["location"]
        }
      }
    }
  ]
}
```

### 响应格式

当检测到工具调用时，响应格式如下：

```json
{
  "choices": [{
    "index": 0,
    "message": {
      "role": "assistant",
      "content": ""
    },
    "finish_reason": "tool_calls",
    "tool_calls": [
      {
        "index": 0,
        "id": "call_xxx",
        "type": "function",
        "function": {
          "name": "get_weather",
          "arguments": "{\"location\":\"北京\"}"
        }
      }
    ]
  }]
}
```

### 使用示例

**简化XML格式（推荐）：**
```bash
curl -X POST http://localhost:3002/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "default",
    "messages": [{"role": "user", "content": "北京今天天气怎么样？"}],
    "tools": [
      {
        "type": "function",
        "function": {
          "name": "get_weather",
          "description": "获取指定城市的天气信息",
          "parameters": {
            "type": "object",
            "properties": {
              "location": {"type": "string", "description": "城市名称"}
            },
            "required": ["location"]
          }
        }
      }
    ]
  }'
```

**函数声明格式（最隐蔽）：**
```bash
# 先设置环境变量
export TOOL_CALL_MODE=4

# 然后发送请求
curl -X POST http://localhost:3002/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "default",
    "messages": [{"role": "user", "content": "北京今天天气怎么样？"}],
    "tools": [
      {
        "type": "function",
        "function": {
          "name": "get_weather",
          "description": "获取指定城市的天气信息",
          "parameters": {
            "type": "object",
            "properties": {
              "location": {"type": "string", "description": "城市名称"}
            },
            "required": ["location"]
          }
        }
      }
    ]
  }'
```

### 注意事项

1. **封号风险**：DSML格式（方案1）可能导致账号被封禁，ds2api 项目已经确认此问题
2. **默认关闭**：工具调用功能默认关闭，需要设置环境变量启用
3. **自定义工具**：目前只支持自定义工具（`web_search` 类型工具仍走原有搜索模式）
4. **日志调试**：启用 `LOG_LEVEL=DEBUG` 可以看到详细的工具调用检测日志

### 调试日志

启用 `LOG_LEVEL=DEBUG` 后，可以看到以下调试信息：

**非流式请求：**
```
========== 发送请求到 DeepSeek ==========
URL: https://api.deepseek.com/chat/completions
请求体: {...}
=========================================
========== 收到数据块 ==========
数据块长度: xxx
数据块内容: {...}
累积数据长度: xxx
================================
========== DeepSeek 原始响应 ==========
响应长度: xxx
原始数据: {...}
思考内容: xxx
回答内容: xxx
======================================
```

**流式请求：**
```
========== [流式] 发送请求到 DeepSeek ==========
URL: https://api.deepseek.com/chat/completions
请求体: {...}
================================================
========== [流式] 收到数据块 ==========
数据块长度: xxx
数据块内容: {...}
累积数据长度: xxx
======================================
[工具调用检测] 检测到工具调用块开始: <tool_calls>
[工具调用检测] 检测到工具调用块结束: </tool_calls>
[工具调用检测] 工具调用块内容: xxx
========== [流式] 流结束，解析工具调用 ==========
检测到的工具调用块数量: 1
检测到的工具调用块: [...]
累积文本长度: xxx
累积文本: xxx
解析结果: [...]
================================================
```

---

## POW 验证机制

### 工作流程

1. **每次请求都重新获取 POW**：不缓存 POW，确保每次请求都有有效的验证
2. **复用 authorization**：账号登录后保存 authorization，后续请求复用
3. **失败重试**：POW 验证失败时自动重新获取并重试

### 相关文件

- `src/pow_wasm.js` - POW 计算逻辑
- `src/sha3_wasm_bg.*.wasm` - WASM 二进制文件

---

## 响应头说明

每个 `/v1/chat/completions` 请求的响应都会包含以下自定义响应头：

| 响应头 | 说明 | 示例 |
|--------|------|------|
| `X-Account-Total` | 配置的账号总数 | `2` |
| `X-Account-Success` | 成功登录的账号数 | `1` |
| `X-Account-Index` | 当前使用的账号索引（0-based，从0开始） | `0` |
| `X-Account-Id` | 当前使用的账号ID（email） | `user@qq.com` |

**示例响应头：**
```
X-Account-Total: 2
X-Account-Success: 1
X-Account-Index: 0
X-Account-Id: 497704568@qq.com
```

---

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

### 封禁与解封检测

**封禁检测：**
- 请求过程中检测到异常时，调用 `/api/v0/users/current` 检查 `is_muted` 状态，当场标记封禁
- 本地启动时和定时任务中也会主动检查正常账号是否新被封禁

**解封恢复机制（本地与 Vercel 逻辑一致，均为被动触发）：**

- 触发条件：请求处理时发现缓存中存在"已到复查时间"的封禁账号（`mute_until` 已过期或 `next_unban_retry_at` 已到）→ 触发一轮解封检查（5 分钟防抖）；**部分账号被封时同样生效**，健康账号的存在不会阻碍封禁账号的恢复；无可用账号时兜底再触发一次
- 有缓存令牌的封禁账号：到期后用原令牌查询 `/users/current` 验证是否已解封（**免重新登录**），确认解封后原令牌直接恢复可用；仅无缓存令牌时才回退重新登录验证。验证失败按 `UNBAN_CHECK_INTERVAL_MINUTES` 分钟退避
- 无/无效 `mute_until` 的封禁账号：不再视为永久封禁，按 `UNBAN_RETRY_NO_MUTE_HOURS` 小时间隔重试（缓存字段 `next_unban_retry_at` 统一作为重试闸门）
- 解封复查失败（网络错误等）时保持封禁标记，不会误判为已解封

---

## Vercel 部署

### 前置要求

部署到 Vercel 前需要**创建 KV Store** 用于持久化账号认证缓存：

1. 进入 [Vercel Dashboard](https://vercel.com/dashboard)
2. 选择项目 → **Storage** → **Create Database** → 选择 **KV**
3. 创建后 Vercel 自动将 `KV_URL` 环境变量注入项目

> KV Store 是**必选项**。缺少 KV 时所有请求将返回：
> `"[cache-store] Vercel 环境检测到 KV 未配置。请在 Vercel Dashboard 创建并链接 KV Store"`

### 缓存存储机制

`src/services/cache-store.js` 根据运行环境自动切换：

| 环境 | 条件 | 读写目标 |
|------|------|----------|
| Vercel + KV | `KV_URL` 存在 | Vercel KV（Redis 协议，跨实例持久化） |
| 本地 / Docker | `KV_URL` 不存在 | `.auth-cache.json` 文件 |

使用 `@vercel/kv` SDK，通过 `KV_URL` 自动连接，无需额外配置。

### 与本地运行的区别

| 行为 | 本地 | Vercel |
|------|------|--------|
| 缓存加载 | 启动时从 `.auth-cache.json` 读取 | 启动时从 KV 读取 |
| 账号初始化 | 启动时批量登录所有账号 | 延迟登录（首次请求按需触发） |
| 缓存存储 | 写入 `.auth-cache.json` | 写入 KV |
| 文件系统 | 可读写 | 只读（除 `/tmp`） |

### 环境变量

Vercel 项目中需要手动配置以下环境变量：

```
DEEPSEEK_ACCOUNTS=[{"email":"your_email","password":"your_password"}]
```

可选配置：

```
API_KEYS=["sk-key1","sk-key2"]
LOG_LEVEL=INFO
TOOL_CALL_MODE=0
DEEPSEEK_MODEL_MAPPING=...
```

> `KV_URL` 由 Vercel 自动注入，无需手动设置。

---

## WASM 文件说明

### 文件用途

`src/sha3_wasm_bg.7b9ca65ddd.wasm` 用于 POW (Proof of Work) 验证计算，是 DeepSeek API 安全验证的核心组件。

### 文件来源

WASM 文件来自 `@ziuchen/deepseek-api` npm 包，位于：
```
node_modules/@ziuchen/deepseek-api/dist/sha3_wasm_bg.7b9ca65ddd.wasm
```

### 如何获取/更新

**方法一：通过 npm 临时安装**
```bash
# 临时安装获取 WASM 文件
npm install @ziuchen/deepseek-api
cp node_modules/@ziuchen/deepseek-api/dist/sha3_wasm_bg.*.wasm src/
# 然后可以卸载（WASM 文件已复制）
npm uninstall @ziuchen/deepseek-api
```

**方法二：从 DeepSeek 网站获取**
1. 打开 https://chat.deepseek.com/
2. 打开浏览器开发者工具 (F12) -> Network 标签
3. 刷新页面，搜索 `sha3_wasm` 相关的 wasm 文件
4. 下载并保存到 `src/` 目录

### 失效后的处理

如果 WASM 文件失效（如文件名哈希值变化），会出现以下症状：
- POW 验证失败
- 请求返回 `INVALID_POW_RESPONSE` 错误

**更新步骤：**
1. 检查 `@ziuchen/deepseek-api` 包是否有更新版本
2. 或从 DeepSeek 网站获取最新的 WASM 文件
3. 更新 `src/pow_wasm.js` 中的文件名（如果文件名变化）
4. 重启服务

**文件名格式：**
```
sha3_wasm_bg.{hash}.wasm
```
其中 `{hash}` 是版本哈希值，可能会随 DeepSeek 更新而变化。
