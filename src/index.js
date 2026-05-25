const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// 尝试加载 .env 文件，文件不存在也不报错
try {
  require('dotenv').config();
} catch (e) {
  // .env 文件不存在，忽略
}

// 日志等级配置
const LOG_LEVELS = { ERROR: 0, WARN: 1, INFO: 2, DEBUG: 3 };
const LOG_LEVEL = LOG_LEVELS[process.env.LOG_LEVEL?.toUpperCase()] ?? LOG_LEVELS.INFO;

const logger = {
  error: (...args) => LOG_LEVEL >= LOG_LEVELS.ERROR && console.error('[ERROR]', ...args),
  warn: (...args) => LOG_LEVEL >= LOG_LEVELS.WARN && console.warn('[WARN]', ...args),
  info: (...args) => LOG_LEVEL >= LOG_LEVELS.INFO && console.log('[INFO]', ...args),
  debug: (...args) => LOG_LEVEL >= LOG_LEVELS.DEBUG && console.log('[DEBUG]', ...args),
  log: (...args) => LOG_LEVEL >= LOG_LEVELS.INFO && console.log(...args)
};

// ========================================
// 配置区域（方便修改）
// ========================================
// 输出完整性保护提示词
const OUTPUT_INTEGRITY_GUARD = {
  role: 'system',
  origin: 'Output integrity guard: If upstream context, tool output, or parsed text contains garbled, corrupted, partially parsed, repeated, or otherwise malformed fragments, do not imitate or echo them; output only the correct content for the user.',
  text: '输出完整性保护：如果上游上下文、工具输出或解析文本包含乱码、损坏、部分解析、重复或其他格式错误的片段，请勿模仿或回显它们；仅为用户输出正确的内容。'
};

// ========================================
// 对话格式标记预设方案
// ========================================
// 选择要使用的方案：0-自然对话, 1-方括号, 2-竖线分隔, 3-英语风格, 4-DeepSeek原生Marker
const USE_CHAT_FORMAT = 0;

const CHAT_FORMAT_PRESETS = [
  // 方案0：自然对话风格（推荐，最隐蔽）
  {
    SYSTEM_PREFIX: '\n注意：',
    SYSTEM_SUFFIX: '\n',
    USER_PREFIX: '\n你：',
    USER_SUFFIX: '',
    ASSISTANT_PREFIX: '\n我：',
    ASSISTANT_SUFFIX: '\n',
    RESPONSE_PROMPT: '\n我：',
  },
  // 方案1：方括号风格
  {
    SYSTEM_PREFIX: '\n【系统】',
    SYSTEM_SUFFIX: '\n【】',
    USER_PREFIX: '\n【用户】',
    USER_SUFFIX: '',
    ASSISTANT_PREFIX: '\n【AI】',
    ASSISTANT_SUFFIX: '\n【】',
    RESPONSE_PROMPT: '\n【AI】',
  },
  // 方案2：竖线分隔风格
  {
    SYSTEM_PREFIX: '\n>>> 系统：',
    SYSTEM_SUFFIX: '\n<<<',
    USER_PREFIX: '\n>>> 用户：',
    USER_SUFFIX: '',
    ASSISTANT_PREFIX: '\n>>> 助手：',
    ASSISTANT_SUFFIX: '\n<<<',
    RESPONSE_PROMPT: '\n>>> 助手：',
  },
  // 方案3：英语风格
  {
    SYSTEM_PREFIX: '\nSystem: ',
    SYSTEM_SUFFIX: '\n---',
    USER_PREFIX: '\nUser: ',
    USER_SUFFIX: '',
    ASSISTANT_PREFIX: '\nAssistant: ',
    ASSISTANT_SUFFIX: '\n---',
    RESPONSE_PROMPT: '\nAssistant: ',
  },
  // 方案4：DeepSeek原生Marker风格（来自ds2api，封号切勿使用）
  {
    SYSTEM_PREFIX: '\n<|System|>',
    SYSTEM_SUFFIX: '<|end▁of▁instructions|>',
    USER_PREFIX: '\n<|User|>',
    USER_SUFFIX: '',
    ASSISTANT_PREFIX: '\n<|Assistant|>',
    ASSISTANT_SUFFIX: '<|end▁of▁sentence|>',
    RESPONSE_PROMPT: '\n<|Assistant|>',
  },
];

// 应用选中的格式
const CHAT_FORMAT = CHAT_FORMAT_PRESETS[USE_CHAT_FORMAT];

// ========================================
// 工具调用功能配置
// ========================================
// 工具调用格式方案：
// 0 - 关闭（默认）
// 1 - 简化XML格式（推荐，较隐蔽）
// 2 - JSON格式（兼容性好）
// 3 - 函数声明格式（最隐蔽，看起来像代码）
// 4 - DSML格式（ds2api原生方案，封号风险高）
const TOOL_CALL_PRESETS = [
  null,
  {
    name: '简化XML格式',
    description: '使用简化的XML标记，格式更简洁',
    riskLevel: 'medium',
    instruction: `TOOL CALL FORMAT — FOLLOW EXACTLY:

<tool_calls>
  <invoke name="TOOL_NAME">
    <param name="PARAM_NAME">VALUE</param>
  </invoke>
</tool_calls>

RULES:
1) Use the <tool_calls> XML wrapper format.
2) Put one or more <invoke> entries under <tool_calls>.
3) Put the tool name in the invoke name attribute.
4) Use <param name="..."> for each argument.
5) All string values should use CDATA when they may contain special characters.
6) Do NOT wrap XML in markdown fences.
7) Do NOT output explanations or internal monologue.
8) The ONLY valid way to use tools is the <tool_calls>...</tool_calls> block at the end of your response.

Example:
<tool_calls>
  <invoke name="search_web">
    <param name="query"><![CDATA[最新新闻]]></param>
  </invoke>
</tool_calls>`
  },
  {
    name: 'JSON格式',
    description: '使用JSON格式描述工具调用',
    riskLevel: 'low',
    instruction: `TOOL CALL FORMAT — FOLLOW EXACTLY:

When you need to use a tool, output ONLY the following JSON block at the end of your response:

{"tool_calls":[{"name":"TOOL_NAME","arguments":{"PARAM_NAME":"VALUE"}}]}

RULES:
1) Output the JSON block ONLY when you need to use a tool.
2) The JSON must be valid and parseable.
3) Do NOT include any other text after the JSON block.
4) Do NOT output explanations or internal monologue before the JSON.
5) Use the exact parameter names defined in the tool schema.

Example:
{"tool_calls":[{"name":"search_web","arguments":{"query":"最新AI新闻"}}]}`
  },
  {
    name: '函数声明格式',
    description: '使用函数声明语法，看起来像代码',
    riskLevel: 'low',
    instruction: `TOOL CALL FORMAT — FOLLOW EXACTLY:

When you need to use a tool, output ONLY the function call declaration at the end of your response:

@TOOL_CALL [TOOL_NAME] {PARAM_NAME: "VALUE", PARAM_NAME: VALUE}

RULES:
1) Output the @TOOL_CALL line ONLY when you need to use a tool.
2) The format must be exactly: @TOOL_CALL [tool_name] {params}
3) Use double quotes for string values.
4) Do NOT include any other text after the @TOOL_CALL line.
5) Do NOT output explanations or internal monologue before the function call.
6) Use the exact parameter names defined in the tool schema.
7) Put the tool name inside square brackets [].
8) Put all arguments inside curly braces {} as a JSON-like object.

Example:
@TOOL_CALL [search_web] {"query": "最新AI新闻"}

Multiple arguments example:
@TOOL_CALL [get_weather] {"location": "北京", "unit": "celsius"}`
  },
  {
    name: 'DSML格式',
    description: 'ds2api原生方案，使用<|DSML|tool_calls>标记',
    riskLevel: 'high',
    instruction: `TOOL CALL FORMAT — FOLLOW EXACTLY:

<|DSML|tool_calls>
  <|DSML|invoke name="TOOL_NAME">
    <|DSML|parameter name="PARAM_NAME"><![CDATA[VALUE]]></|DSML|parameter>
  </|DSML|invoke>
</|DSML|tool_calls>

RULES:
1) Use the <|DSML|tool_calls> wrapper format.
2) All string values must use <![CDATA[...]]>.
3) Do NOT wrap XML in markdown fences.
4) Do NOT output explanations or internal monologue.
5) The ONLY valid way to use tools is the <|DSML|tool_calls> block at the end of your response.`
  }
];

const USE_TOOL_CALL = parseInt(process.env.TOOL_CALL_MODE || '0', 10);
const TOOL_CALL_CONFIG = TOOL_CALL_PRESETS[USE_TOOL_CALL];

const hasToolCallEnabled = TOOL_CALL_CONFIG !== null && USE_TOOL_CALL > 0;

if (hasToolCallEnabled) {
  logger.info(`工具调用已启用: ${TOOL_CALL_CONFIG.name} (风险等级: ${TOOL_CALL_CONFIG.riskLevel})`);
  if (TOOL_CALL_CONFIG.riskLevel === 'high') {
    logger.warn('⚠️ 警告: DSML格式可能导致账号被封禁，请谨慎使用！');
  }
}

function buildToolCallInstruction(tools) {
  if (!hasToolCallEnabled || !tools || !Array.isArray(tools) || tools.length === 0) {
    return '';
  }
  
  const toolNames = tools.map(t => {
    if (typeof t === 'string') return t;
    return t.function?.name || t.name || '';
  }).filter(Boolean);
  
  if (toolNames.length === 0) {
    return '';
  }
  
  let instruction = TOOL_CALL_CONFIG.instruction;
  
  instruction += '\n\nAVAILABLE TOOLS:\n\n';
  for (const tool of tools) {
    if (typeof tool === 'string') {
      instruction += `- ${tool}\n`;
    } else {
      const name = tool.function?.name || tool.name || 'unknown';
      const desc = tool.function?.description || tool.description || '';
      const params = tool.function?.parameters || tool.parameters || {};
      
      instruction += `Tool: ${name}\n`;
      if (desc) {
        instruction += `Description: ${desc}\n`;
      }
      if (params.properties) {
        instruction += `Parameters: ${JSON.stringify(params)}\n`;
      } else if (params.type === 'object' || typeof params === 'object') {
        instruction += `Parameters: ${JSON.stringify(params)}\n`;
      }
      instruction += '\n';
    }
  }
  
  return instruction;
}

function parseToolCallsFromResponse(text, availableTools) {
  if (!hasToolCallEnabled) {
    return null;
  }
  
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }
  
  let parsed = null;
  
  if (USE_TOOL_CALL === 1) {
    parsed = parseXMLToolCalls(trimmed);
  } else if (USE_TOOL_CALL === 2) {
    parsed = parseJSONToolCalls(trimmed);
  } else if (USE_TOOL_CALL === 3) {
    parsed = parseFunctionCallToolCalls(trimmed);
  } else if (USE_TOOL_CALL === 4) {
    parsed = parseDSMLToolCalls(trimmed);
  }
  
  if (parsed && parsed.length > 0) {
    logger.debug(`解析到 ${parsed.length} 个工具调用`);
    return parsed;
  }
  
  return null;
}

function parseDSMLToolCalls(text) {
  const toolCalls = [];
  const dsmlPattern = /<\|DSML\|tool_calls\>([\s\S]*?)<\/\|DSML\|tool_calls\>/gi;
  const invokePattern = /<\|DSML\|invoke\s+name=["']([^"']+)["']\s*>([\s\S]*?)<\/\|DSML\|invoke\>/gi;
  
  let match;
  while ((match = invokePattern.exec(text)) !== null) {
    const name = match[1];
    const paramsText = match[2];
    
    const params = {};
    const paramPattern = /<\|DSML\|parameter\s+name=["']([^"']+)["']\]([\s\S]*?)(?:<\/|<\|\s*DSML\|\s*parameter)>/gi;
    let paramMatch;
    
    while ((paramMatch = paramPattern.exec(paramsText)) !== null) {
      let value = paramMatch[2].trim();
      if (value.startsWith('<![CDATA[') && value.endsWith(']]>')) {
        value = value.slice(9, -3);
      }
      params[paramMatch[1]] = value;
    }
    
    toolCalls.push({ name, arguments: params });
  }
  
  return toolCalls;
}

function parseXMLToolCalls(text) {
  const toolCalls = [];
  const invokePattern = /<invoke\s+name=["']([^"']+)["']\s*>([\s\S]*?)<\/invoke>/gi;
  
  let match;
  while ((match = invokePattern.exec(text)) !== null) {
    const name = match[1];
    const paramsText = match[2];
    
    const params = {};
    const paramPattern = /<param\s+name=["']([^"']+)["']\s*>([\s\S]*?)<\/param>/gi;
    let paramMatch;
    
    while ((paramMatch = paramPattern.exec(paramsText)) !== null) {
      let value = paramMatch[2].trim();
      if (value.startsWith('<![CDATA[') && value.endsWith(']]>')) {
        value = value.slice(9, -3);
      }
      params[paramMatch[1]] = value;
    }
    
    toolCalls.push({ name, arguments: params });
  }
  
  return toolCalls;
}

function parseJSONToolCalls(text) {
  const startIdx = text.indexOf('{"tool_calls"');
  if (startIdx === -1) {
    return [];
  }
  
  const jsonText = text.substring(startIdx);
  let depth = 0;
  let inString = false;
  let escape = false;
  let endIdx = -1;
  
  for (let i = 0; i < jsonText.length; i++) {
    const char = jsonText[i];
    
    if (escape) {
      escape = false;
      continue;
    }
    
    if (char === '\\' && inString) {
      escape = true;
      continue;
    }
    
    if (char === '"') {
      inString = !inString;
      continue;
    }
    
    if (inString) {
      continue;
    }
    
    if (char === '{') {
      depth++;
    } else if (char === '}') {
      depth--;
      if (depth === 0) {
        endIdx = i;
        break;
      }
    }
  }
  
  if (endIdx === -1) {
    logger.debug('JSON工具调用解析失败：未找到匹配的结束括号');
    return [];
  }
  
  const jsonStr = jsonText.substring(0, endIdx + 1);
  
  try {
    const parsed = JSON.parse(jsonStr);
    if (parsed.tool_calls && Array.isArray(parsed.tool_calls)) {
      logger.debug(`成功解析JSON工具调用，共 ${parsed.tool_calls.length} 个`);
      return parsed.tool_calls.map(call => {
        if (typeof call === 'string') {
          return { name: call, arguments: {} };
        }
        return {
          name: call.name || call.function?.name || '',
          arguments: call.arguments || call.function?.arguments || {}
        };
      }).filter(call => call.name);
    }
  } catch (e) {
    logger.debug(`JSON工具调用解析失败: ${e.message}`);
    logger.debug(`尝试解析的JSON: ${jsonStr.substring(0, 200)}...`);
  }
  
  return [];
}

function parseFunctionCallToolCalls(text) {
  const toolCalls = [];
  const pattern = /@TOOL_CALL\s+\[([^\]]+)\]\s*\{/g;
  
  let match;
  while ((match = pattern.exec(text)) !== null) {
    const name = match[1].trim();
    const startIndex = match.index + match[0].length - 1;
    
    let depth = 0;
    let inString = false;
    let escape = false;
    let endIndex = -1;
    
    for (let i = startIndex; i < text.length; i++) {
      const char = text[i];
      
      if (escape) {
        escape = false;
        continue;
      }
      
      if (char === '\\' && inString) {
        escape = true;
        continue;
      }
      
      if (char === '"') {
        inString = !inString;
        continue;
      }
      
      if (inString) {
        continue;
      }
      
      if (char === '{') {
        depth++;
      } else if (char === '}') {
        depth--;
        if (depth === 0) {
          endIndex = i;
          break;
        }
      }
    }
    
    if (endIndex === -1) {
      logger.debug(`函数声明工具调用解析失败：未找到匹配的结束括号`);
      continue;
    }
    
    const paramsStr = text.substring(startIndex, endIndex + 1);
    
    let params = {};
    if (paramsStr.trim()) {
      try {
        params = JSON.parse(paramsStr);
      } catch (e) {
        logger.debug(`函数声明工具调用参数JSON解析失败: ${e.message}`);
        logger.debug(`尝试解析的JSON: ${paramsStr}`);
      }
    }
    
    toolCalls.push({ name, arguments: params });
  }
  
  return toolCalls;
}

function formatToolResultForPrompt(toolCallId, toolName, result) {
  let formattedResult;
  if (typeof result === 'string') {
    formattedResult = result;
  } else if (result === null || result === undefined) {
    formattedResult = 'null';
  } else {
    try {
      formattedResult = JSON.stringify(result);
    } catch (e) {
      formattedResult = String(result);
    }
  }
  
  const cdataContent = escapeForCDATA(formattedResult);
  
  if (USE_TOOL_CALL === 1) {
    return `<|tool_results|>
<|tool_result| tool_call_id="${toolCallId}" tool_name="${toolName}">
<|content|><![CDATA[${cdataContent}]]><|end|>
</|tool_result|>
</|tool_results|>`;
  } else if (USE_TOOL_CALL === 2) {
    return `<tool_results>
<tool_result tool_call_id="${toolCallId}" tool_name="${toolName}">
<content><![CDATA[${cdataContent}]]></content>
</tool_result>
</tool_results>`;
  } else if (USE_TOOL_CALL === 3) {
    return `Tool Result for ${toolName}:\n${formattedResult}`;
  }
  
  return `Tool ${toolName} returned: ${formattedResult}`;
}

function escapeForCDATA(text) {
  if (typeof text !== 'string') {
    text = String(text);
  }
  return text.replace(/]]>/g, ']]]]><![CDATA[>');
}

function processMessagesWithToolCalls(messages, customTools) {
  if (!hasToolCallEnabled || !customTools || customTools.length === 0) {
    return messages;
  }
  
  let toolCallInstruction = buildToolCallInstruction(customTools);
  const result = [];
  
  for (const msg of messages) {
    if (msg.role === 'system') {
      result.push({
        ...msg,
        content: msg.content + '\n\n' + toolCallInstruction
      });
    } else if (msg.role === 'tool') {
      const toolCallId = msg.tool_call_id || msg.id || '';
      const toolName = msg.name || customTools.find(t => {
        const name = t.function?.name || t.name || '';
        return t.function?.name === msg.tool_call_id || name === toolCallId;
      })?.function?.name || 'unknown';
      const formattedResult = formatToolResultForPrompt(toolCallId, toolName, msg.content);
      result.push({
        role: 'tool',
        content: formattedResult,
        tool_call_id: toolCallId,
        name: toolName
      });
    } else {
      result.push(msg);
    }
  }
  
  if (!result.some(m => m.role === 'system')) {
    return [
      { role: 'system', content: toolCallInstruction },
      ...result
    ];
  }
  
  return result;
}

function injectToolCallInstruction(messages, instruction) {
  if (!instruction) {
    return messages;
  }
  
  const result = messages.map(msg => {
    if (msg.role === 'system') {
      return {
        ...msg,
        content: msg.content + '\n\n' + instruction
      };
    }
    return msg;
  });
  
  if (!result.some(msg => msg.role === 'system')) {
    return [
      { role: 'system', content: instruction },
      ...result
    ];
  }
  
  return result;
}

// ========================================

// 导入正确的POW WASM实现
const { getPowResponse, loadPowWasm } = require('./pow_wasm.js');

let wasmModule = null;

// 加载WASM模块
async function loadWasmModule() {
  try {
    await loadPowWasm();
    wasmModule = true;
    logger.info('WASM模块加载成功');
  } catch (error) {
    logger.error('WASM模块加载失败:', error);
    wasmModule = null;
  }
}

const app = express();
app.use(cors());
app.use(express.json({ limit: '100mb' }));

const PORT = process.env.PORT || 3002;
const DEEPSEEK_API_URL = 'https://chat.deepseek.com/api/v0/chat/completion';
const LOGIN_URL = 'https://chat.deepseek.com/api/v0/users/login';
const POW_CHALLENGE_URL = 'https://chat.deepseek.com/api/v0/chat/create_pow_challenge';
const CACHE_FILE = './.auth-cache.json';

// API Key 配置
let apiKeys = [];

function loadApiKeys() {
  const keysStr = process.env.API_KEYS;
  if (keysStr) {
    try {
      apiKeys = JSON.parse(keysStr);
      if (!Array.isArray(apiKeys)) {
        apiKeys = [apiKeys];
      }
      // 过滤空值并标准化
      apiKeys = apiKeys.filter(k => k && typeof k === 'string').map(k => k.trim());
    } catch (e) {
      // 尝试逗号分隔格式
      apiKeys = keysStr.split(',').map(k => k.trim()).filter(k => k);
    }
  }
  
  if (apiKeys.length > 0) {
    logger.info(`已配置 ${apiKeys.length} 个 API Key`);
  } else {
    logger.info('未配置 API Key，跳过验证');
  }
}

// API Key 验证中间件
function authenticateApiKey(req, res, next) {
  // 没有配置 API Key 时跳过验证
  if (apiKeys.length === 0) {
    return next();
  }

  const authHeader = req.headers['authorization'] || '';
  const apiKey = authHeader.startsWith('Bearer ') 
    ? authHeader.slice(7).trim() 
    : req.headers['x-api-key']?.trim();

  if (!apiKey) {
    return res.status(401).json({
      error: {
        message: 'Missing API key. Please provide Authorization: Bearer <key> or X-API-Key header.',
        type: 'invalid_request_error',
        code: 'missing_api_key'
      }
    });
  }

  if (!apiKeys.includes(apiKey)) {
    logger.warn(`无效的 API Key 尝试: ${apiKey.slice(0, 8)}...`);
    return res.status(401).json({
      error: {
        message: 'Invalid API key',
        type: 'invalid_request_error',
        code: 'invalid_api_key'
      }
    });
  }

  next();
}

// 模型后缀配置
const MODEL_SUFFIX_NONE = '';
const MODEL_SUFFIX_SEARCH = '-search';
const MODEL_SUFFIX_THINKING = '-thinking';
const MODEL_SUFFIX_THINKING_SEARCH = '-thinking-search';

// 默认的基础模型到 DeepSeek 模型 ID 的映射
const DEFAULT_BASE_MODEL_TO_DEEPSEEK_ID = {
  'default': ['deepseek-v4-flash'],
  'expert': ['deepseek-v4-pro']
};

// 运行时配置
let modelMapping = {};

// 加载模型映射配置
function loadModelConfig() {
  const modelMappingStr = process.env.DEEPSEEK_MODEL_MAPPING;
  if (modelMappingStr) {
    try {
      const parsed = JSON.parse(modelMappingStr);
      modelMapping = {};
      
      for (const [baseType, mappingValue] of Object.entries(parsed)) {
        if (Array.isArray(mappingValue)) {
          // 数组格式
          modelMapping[baseType] = mappingValue.filter(v => v && typeof v === 'string');
        } else if (typeof mappingValue === 'string') {
          if (mappingValue.includes(',')) {
            // 逗号分隔格式
            modelMapping[baseType] = mappingValue.split(',').map(v => v.trim()).filter(v => v);
          } else {
            // 单个映射
            modelMapping[baseType] = [mappingValue.trim()];
          }
        } else {
          modelMapping[baseType] = [];
        }
      }
      
      logger.info('模型映射配置已加载:', JSON.stringify(modelMapping));
    } catch (e) {
      logger.error('DEEPSEEK_MODEL_MAPPING 解析失败:', e.message);
      modelMapping = DEFAULT_BASE_MODEL_TO_DEEPSEEK_ID;
    }
  } else {
    modelMapping = DEFAULT_BASE_MODEL_TO_DEEPSEEK_ID;
    logger.info('使用默认模型映射:', JSON.stringify(modelMapping));
  }
}

// 生成单个模型的所有后缀变体
function generateModelVariants(baseModelId) {
  return [
    baseModelId,                                              // 无后缀
    baseModelId + MODEL_SUFFIX_SEARCH,                        // -search
    baseModelId + MODEL_SUFFIX_THINKING,                      // -thinking
    baseModelId + MODEL_SUFFIX_THINKING_SEARCH                // -thinking-search
  ];
}

// 获取所有可用的模型列表（包括所有后缀变体）
function getAvailableModels() {
  const models = [];
  
  for (const [baseType, baseModelIds] of Object.entries(modelMapping)) {
    for (const baseModelId of baseModelIds) {
      // 为每个基础模型生成四个变体
      const variants = generateModelVariants(baseModelId);
      models.push(...variants);
    }
  }
  
  return models;
}

// 解析模型参数，返回基础模型和后缀
function parseModelWithSuffix(model) {
  if (!model) {
    // 返回第一个可用的基础模型
    const firstType = Object.keys(modelMapping)[0];
    const firstModel = modelMapping[firstType]?.[0];
    return { 
      baseType: firstType, 
      baseModelId: firstModel || 'deepseek-v4-flash',
      suffix: MODEL_SUFFIX_NONE, 
      thinking: false, 
      search: false 
    };
  }
  
  model = model.trim().toLowerCase();
  
  // 检查后缀顺序（从长到短，避免部分匹配）
  const suffixes = [
    { suffix: MODEL_SUFFIX_THINKING_SEARCH, thinking: true, search: true },
    { suffix: MODEL_SUFFIX_SEARCH, thinking: false, search: true },
    { suffix: MODEL_SUFFIX_THINKING, thinking: true, search: false }
  ];
  
  for (const { suffix, thinking, search } of suffixes) {
    if (model.endsWith(suffix)) {
      const candidateBaseModel = model.slice(0, model.length - suffix.length);
      
      // 在映射中查找这个基础模型
      for (const [baseType, baseModelIds] of Object.entries(modelMapping)) {
        if (baseModelIds.includes(candidateBaseModel)) {
          return { 
            baseType, 
            baseModelId: candidateBaseModel,
            suffix, 
            thinking, 
            search 
          };
        }
      }
    }
  }
  
  // 无后缀的情况，检查是否是有效的基础模型
  for (const [baseType, baseModelIds] of Object.entries(modelMapping)) {
    if (baseModelIds.includes(model)) {
      return { 
        baseType, 
        baseModelId: model,
        suffix: MODEL_SUFFIX_NONE, 
        thinking: false, 
        search: false 
      };
    }
  }
  
  // 默认返回第一个可用的基础模型
  const firstType = Object.keys(modelMapping)[0];
  const firstModel = modelMapping[firstType]?.[0];
  return { 
    baseType: firstType, 
    baseModelId: firstModel || 'deepseek-v4-flash',
    suffix: MODEL_SUFFIX_NONE, 
    thinking: false, 
    search: false 
  };
}

// 获取 DeepSeek 模型 ID（带后缀）
function getDeepSeekModelId(baseModelId, thinking, search) {
  if (!baseModelId) {
    baseModelId = 'deepseek-v4-flash';
  }
  
  let suffix = MODEL_SUFFIX_NONE;
  if (thinking && search) {
    suffix = MODEL_SUFFIX_THINKING_SEARCH;
  } else if (thinking) {
    suffix = MODEL_SUFFIX_THINKING;
  } else if (search) {
    suffix = MODEL_SUFFIX_SEARCH;
  }
  
  return baseModelId + suffix;
}

// 获取用于显示的模型 ID
function getDisplayModelId(model) {
  const { baseModelId, thinking, search } = parseModelWithSuffix(model);
  return getDeepSeekModelId(baseModelId, thinking, search);
}

// 获取用于 API 请求的 model_type
function getModelType(model) {
  const { baseType } = parseModelWithSuffix(model);
  return baseType;
}

// 验证模型是否有效
function validateModel(model) {
  if (!model || typeof model !== 'string') {
    return { valid: false, error: 'Model parameter is required' };
  }
  
  const modelLower = model.trim().toLowerCase();
  const availableModels = getAvailableModels();
  const availableModelsLower = availableModels.map(m => m.toLowerCase());
  
  if (!availableModelsLower.includes(modelLower)) {
    return { 
      valid: false, 
      error: `Invalid model '${model}'. Available models: ${availableModels.join(', ')}` 
    };
  }
  
  return { valid: true };
}

// 多轮对话：将消息历史格式化为 prompt
function messagesPrepare(messages) {
  const processed = (messages || []).map((m) => {
    const role = m?.role || '';
    const content = m?.content ?? '';
    let text = '';
    if (Array.isArray(content)) {
      text = content.filter(x => x && x.type === 'text').map(x => x.text || '').join('\n');
    } else {
      text = String(content);
    }
    return { role, text };
  });

  if (!processed.length) return '';

  // 检查是否已经有输出完整性保护提示词
  const hasOutputIntegrityGuard = processed.some(m => 
    m.role === OUTPUT_INTEGRITY_GUARD.role && m.text === OUTPUT_INTEGRITY_GUARD.text
  );

  // 如果没有，添加到最前面
  let fullMessages = processed;
  if (!hasOutputIntegrityGuard) {
    fullMessages = [OUTPUT_INTEGRITY_GUARD, ...processed];
  }

  // 合并相邻的同角色消息
  const merged = [fullMessages[0]];
  for (let i = 1; i < fullMessages.length; i++) {
    if (fullMessages[i].role === merged[merged.length - 1].role) {
      merged[merged.length - 1].text += '\n\n' + fullMessages[i].text;
    } else {
      merged.push(fullMessages[i]);
    }
  }

  // 格式化为自然对话格式（更隐蔽）
  const parts = [];
  parts.push('');
  
  let lastRole = '';
  for (const { role, text } of merged) {
    lastRole = role;
    if (role === 'assistant') {
      parts.push(`${CHAT_FORMAT.ASSISTANT_PREFIX}${text}${CHAT_FORMAT.ASSISTANT_SUFFIX}`);
    } else if (role === 'system') {
      const trimmedText = text.trim();
      if (trimmedText) {
        parts.push(`${CHAT_FORMAT.SYSTEM_PREFIX}${trimmedText}${CHAT_FORMAT.SYSTEM_SUFFIX}`);
      }
    } else if (role === 'user') {
      parts.push(`${CHAT_FORMAT.USER_PREFIX}${text}${CHAT_FORMAT.USER_SUFFIX}`);
    } else {
      const trimmedText = text.trim();
      if (trimmedText) {
        parts.push(trimmedText);
      }
    }
  }

  if (lastRole !== 'assistant') {
    parts.push(CHAT_FORMAT.RESPONSE_PROMPT);
  }

  return parts.join('').trim().replace(/!\[(.*?)\]\((.*?)\)/g, '[$1]($2)');
}

let accounts = [];
let authCache = [];

async function loadAccounts() {
  let accountsStr = process.env.DEEPSEEK_ACCOUNTS;
  
  // 优先使用本地配置，如果没有本地配置则使用远程 URL
  if (!accountsStr) {
    const accountsUrl = process.env.DEEPSEEK_ACCOUNTS_URL;
    if (accountsUrl) {
      try {
        logger.info(`从远程获取账号配置: ${accountsUrl}`);
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 10000);
        const response = await fetch(accountsUrl, { signal: controller.signal });
        clearTimeout(timeoutId);
        if (response.ok) {
          const data = await response.json();
          if (data) {
            accountsStr = typeof data === 'string' ? data : JSON.stringify(data);
            logger.info('远程账号配置获取成功');
          }
        }
      } catch (error) {
        logger.error(`远程获取账号配置失败: ${error.message}`);
      }
    }
  }
  
  if (accountsStr) {
    try {
      accounts = JSON.parse(accountsStr);
    } catch (e) {
      // 支持逗号或换行符分隔，账号密码用 | 分隔
      const pairs = accountsStr.split(/[,\n]/);
      accounts = pairs.map(p => {
        const [email, password] = p.split('|');
        const trimmedEmail = email?.trim();
        // 密码为空时，使用账号作为密码
        const trimmedPassword = password?.trim() || trimmedEmail;
        return { email: trimmedEmail, password: trimmedPassword };
      }).filter(acc => acc.email);
    }
  }

  // 处理密码为空的情况
  accounts = accounts.map(acc => ({
    email: acc.email,
    password: acc.password || acc.email
  }));

  logger.info(`加载了 ${accounts.length} 个账号`);
  return accounts.length > 0;
}

function loadAuthCache() {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      authCache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
      if (!Array.isArray(authCache)) {
        authCache = [];
      }
    }
  } catch (e) {
    authCache = [];
  }
}

function saveAuthCache() {
  fs.writeFileSync(CACHE_FILE, JSON.stringify(authCache, null, 2));
}

function generateDeviceId() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let result = '';
  for (let i = 0; i < 32; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result + '==';
}

async function checkAccountBanned(authorization, email) {
  try {
    const response = await fetch('https://chat.deepseek.com/api/v0/users/current', {
      method: 'GET',
      headers: {
        'Host': 'chat.deepseek.com',
        'User-Agent': 'DeepSeek/1.0.13 Android/35',
        'Accept': 'application/json',
        'Accept-Encoding': 'gzip',
        'x-client-platform': 'android',
        'x-client-version': '2.0.13',
        'x-client-locale': 'zh_CN',
        'accept-charset': 'UTF-8',
        'authorization': `Bearer ${authorization}`
      }
    });

    const data = await response.json();
    const isMuted = data?.data?.biz_data?.chat?.is_muted === 1;
    const muteUntil = data?.data?.biz_data?.chat?.mute_until;
    
    if (isMuted) {
      logger.warn(`账号 ${maskEmail(email)} 已被封禁 (is_muted: 1, mute_until: ${muteUntil})`);
      return { banned: true, muteUntil };
    }
    
    return { banned: false };
  } catch (error) {
    logger.error(`检查账号 ${maskEmail(email)} 状态失败:`, error.message);
    return { banned: false, error: error.message };
  }
}

async function login(email, password) {
  try {
    const deviceId = generateDeviceId();

    logger.info(`正在登录 ${maskEmail(email)}...`);

    const response = await fetch(LOGIN_URL, {
      method: 'POST',
      headers: {
        'Host': 'chat.deepseek.com',
        'User-Agent': 'DeepSeek/1.0.13 Android/35',
        'Accept': 'application/json',
        'Accept-Encoding': 'gzip',
        'Content-Type': 'application/json',
        'x-client-platform': 'android',
        'x-client-version': '2.0.13',
        'x-client-locale': 'zh_CN',
        'accept-charset': 'UTF-8'
      },
      body: JSON.stringify({
        email: email,
        mobile: '',
        password: password,
        area_code: '',
        device_id: deviceId,
        os: 'android'
      })
    });

    const data = await response.json();

    let token = null;
    if (data?.data?.biz_data?.user?.token) {
      token = data.data.biz_data.user.token;
    } else if (data?.data?.biz_data?.token) {
      token = data.data.biz_data.token;
    }

    if (token) {
      const bannedCheck = await checkAccountBanned(token, email);
      if (bannedCheck.banned) {
        return {
          success: false,
          email: email,
          error: '账号已被封禁',
          isBanned: true,
          mute_until: bannedCheck.muteUntil,
          authorization: token,
          device_id: deviceId
        };
      }

      return {
        success: true,
        authorization: token,
        device_id: deviceId,
        email: email
      };
    }
    
    const errorMsg = data?.msg || data?.data?.biz_msg  || data?.message || '未知错误';
    return {
      success: false,
      email: email,
      error: errorMsg,
      isBanned: false,
      mute_until: null
    };
  } catch (error) {
    const errorMsg = error.message;
    logger.error(`登录 ${maskEmail(email)} 失败:`, errorMsg);
    return {
      success: false,
      email: email,
      error: errorMsg,
      isBanned: false,
      mute_until: null
    };
  }
}

async function createPowChallenge(authToken) {
  try {
    const headers = {
      'Host': 'chat.deepseek.com',
      'User-Agent': 'DeepSeek/1.0.13 Android/35',
      'Accept': 'application/json',
      'Accept-Encoding': 'gzip',
      'Content-Type': 'application/json',
      'x-client-platform': 'android',
      'x-client-version': '2.0.13',
      'x-client-locale': 'zh_CN',
      'accept-charset': 'UTF-8',
      'authorization': `Bearer ${authToken}`
    };

    const response = await fetch(POW_CHALLENGE_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        target_path: '/api/v0/chat/completion'
      })
    });

    const data = await response.json();
    if (data?.data?.biz_data?.challenge) {
      return data.data.biz_data.challenge;
    }
    return null;
  } catch (error) {
    logger.error('POW Challenge Error:', error.message);
    return null;
  }
}

function computePowHash(challenge, salt, answer) {
  const data = challenge + salt + answer.toString();
  
  // 直接使用Node.js内置哈希
  return crypto.createHash('sha3-256').update(data).digest('hex');
}

async function solvePowChallenge(challengeData, salt, difficulty, targetPath) {
  logger.debug(`POW难度: ${difficulty}, 解决中...`);

  const startTime = Date.now();
  const challenge = typeof challengeData === 'string' ? challengeData : challengeData.challenge;
  
  // 计算目标阈值：difficulty决定需要多少个前导零
  // 难度144000意味着哈希值需要小于 2^256 / 144000
  let answer = 0;
  let hash = '';
  let found = false;
  
  // 计算目标值
  const maxHash = BigInt('0x' + 'f'.repeat(64)); // 2^256 - 1
  const target = maxHash / BigInt(difficulty);
  logger.debug(`目标阈值: ${target.toString(16).slice(0, 10)}...`);
  
  while (answer < 10000000) { // 最多尝试1000万次
    hash = computePowHash(challenge, salt, answer);
    
    // 检查哈希是否满足难度要求
    const hashNum = BigInt('0x' + hash);
    
    if (hashNum < target) {
      found = true;
      break;
    }
    
    answer++;
    
    if (answer % 100000 === 0) {
      logger.debug(`尝试 answer=${answer}, hash=${hash.slice(0, 20)}...`);
    }
  }

  const elapsed = Date.now() - startTime;
  logger.info(`POW解决: answer=${answer}, 耗时=${elapsed}ms`);
  logger.debug(`是否找到有效哈希: ${found}, hash=${hash}`);

  const powResponse = Buffer.from(JSON.stringify({
    algorithm: 'DeepSeekHashV1',
    challenge: challenge, // 只使用challenge字符串
    salt: salt,
    answer: answer,
    signature: hash,
    target_path: targetPath
  })).toString('base64');

  return powResponse;
}

let activeType = null;
let reasoningContent = '';
let responseContent = '';

function extractContentFromSSE(sseData) {
  const lines = sseData.split('\n');

  for (const line of lines) {
    if (line.startsWith('data: ')) {
      const dataStr = line.slice(6).trim();
      if (dataStr === '' || dataStr === '[DONE]') continue;

      try {
        const data = JSON.parse(dataStr);
        handleOpObjForContent(data);
      } catch (e) {
        // 忽略解析错误
      }
    }
  }
}

function handleOpObjForContent(obj) {
  if (!obj || typeof obj !== "object") return;
  
  // 格式1: {"v":"text"} - 纯文本增量
  if (obj.v && typeof obj.v === "string" && !obj.p) {
    if (activeType === 'THINK') {
      reasoningContent += obj.v;
    } else if (activeType === 'RESPONSE') {
      responseContent += obj.v;
    }
    return;
  }
  
  // 格式2: {"v":{"response":{"fragments":[...]}}}
  if (obj.v && typeof obj.v === "object" && !obj.p) {
    const resp = obj.v.response;
    if (resp && Array.isArray(resp.fragments)) {
      for (const frag of resp.fragments) {
        const fragType = frag?.type;
        if (fragType) activeType = fragType;
        if (typeof frag?.content === "string") {
          if (fragType === 'THINK') {
            reasoningContent += frag.content;
          } else {
            responseContent += frag.content;
          }
        }
      }
    }
    return;
  }
  
  const p = obj.p;
  const o = obj.o;
  const v = obj.v;
  
  // 格式3: {"p":"response","o":"BATCH","v":[...]}
  if (p === "response" && o === "BATCH" && Array.isArray(v)) {
    for (const item of v) {
      handleOpObjForContent(item);
    }
    return;
  }
  
  // 格式4: {"p":"fragments","o":"APPEND","v":[...]}
  if ((p === "fragments" || p === "response/fragments") && o === "APPEND" && Array.isArray(v)) {
    for (const frag of v) {
      const fragType = frag?.type;
      if (fragType) activeType = fragType;
      if (typeof frag?.content === "string") {
        if (fragType === 'THINK') {
          reasoningContent += frag.content;
        } else {
          responseContent += frag.content;
        }
      }
    }
    return;
  }
  
  // 格式5: {"p":"response/fragments/-1/content","o":"APPEND","v":"text"}
  if (p === "response/fragments/-1/content" && typeof v === "string") {
    if (!activeType) activeType = "RESPONSE";
    if (activeType === 'THINK') {
      reasoningContent += v;
    } else {
      responseContent += v;
    }
    return;
  }
}

function parseStreamTokens(obj) {
  const tokens = [];
  if (!obj || typeof obj !== "object") return tokens;
  
  // 格式1: {"v":"text"} - 纯文本增量
  if (obj.v && typeof obj.v === "string" && !obj.p) {
    if (activeType) {
      tokens.push({ content: obj.v, type: activeType });
    }
    return tokens;
  }
  
  // 格式2: {"v":{"response":{"fragments":[...]}}}
  if (obj.v && typeof obj.v === "object" && !obj.p) {
    const resp = obj.v.response;
    if (resp && Array.isArray(resp.fragments)) {
      for (const frag of resp.fragments) {
        const fragType = frag?.type;
        if (fragType) activeType = fragType;
        if (typeof frag?.content === "string") {
          tokens.push({ content: frag.content, type: fragType || activeType });
        }
      }
    }
    return tokens;
  }
  
  const p = obj.p;
  const o = obj.o;
  const v = obj.v;
  
  // 格式3: {"p":"response","o":"BATCH","v":[...]}
  if (p === "response" && o === "BATCH" && Array.isArray(v)) {
    for (const item of v) {
      tokens.push(...parseStreamTokens(item));
    }
    return tokens;
  }
  
  // 格式4: {"p":"fragments","o":"APPEND","v":[...]}
  if ((p === "fragments" || p === "response/fragments") && o === "APPEND" && Array.isArray(v)) {
    for (const frag of v) {
      const fragType = frag?.type;
      if (fragType) activeType = fragType;
      if (typeof frag?.content === "string") {
        tokens.push({ content: frag.content, type: fragType || activeType });
      }
    }
    return tokens;
  }
  
  // 格式5: {"p":"response/fragments/-1/content","o":"APPEND","v":"text"}
  if (p === "response/fragments/-1/content" && typeof v === "string") {
    if (!activeType) activeType = "RESPONSE";
    tokens.push({ content: v, type: activeType });
    return tokens;
  }
  
  return tokens;
}

async function makeDeepSeekRequest(requestBody, headers) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 120000);
  
  logger.debug('========== 发送请求到 DeepSeek ==========');
  logger.debug('URL:', DEEPSEEK_API_URL);
  logger.debug('请求体:', JSON.stringify(requestBody, null, 2));
  logger.debug('=========================================');
  
  const response = await fetch(DEEPSEEK_API_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify(requestBody),
    signal: controller.signal
  });
  
  clearTimeout(timeoutId);

  activeType = null;
  reasoningContent = '';
  responseContent = '';
  const startTime = Date.now();
  let rawData = '';

  const reader = response.body.getReader();
  const decoder = new TextDecoder();

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      
      const chunkStr = decoder.decode(value, { stream: true });
      rawData += chunkStr;
      
      extractContentFromSSE(chunkStr);
    }
  } catch (error) {
    logger.error('Stream reading error:', error.message);
  }

  return { reasoningContent, responseContent, startTime, rawData };
}

async function makeDeepSeekStreamRequest(requestBody, headers, res, model, includeReasoning, customTools) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 120000);
  
  logger.debug('========== [流式] 发送请求到 DeepSeek ==========');
  logger.debug('URL:', DEEPSEEK_API_URL);
  logger.debug('请求体:', JSON.stringify(requestBody, null, 2));
  logger.debug('================================================');
  
  const response = await fetch(DEEPSEEK_API_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify(requestBody),
    signal: controller.signal
  });
  
  clearTimeout(timeoutId);

  activeType = null;
  const startTime = Date.now();
  let firstChunk = true;
  let rawData = '';
  let accumulatedText = '';
  let headersSent = false;
  let hasContent = false;
  
  let inToolCallBlock = false;
  let toolCallBuffer = '';
  let toolCallsDetected = [];
  let toolCallStartPattern = '';
  
  const toolCallBlockType = {
    1: 'xml',  // 简化XML格式
    2: 'json',  // JSON格式
    3: 'function',  // 函数声明格式
    4: 'dsml'  // DSML格式
  };
  
  const xmlPatterns = {
    1: { start: '<tool_calls>', end: '</tool_calls>' }
  };

  const reader = response.body.getReader();
  const decoder = new TextDecoder();

  return new Promise((resolve, reject) => {
    const processChunk = async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            if (headersSent) {
              if (hasToolCallEnabled && customTools && customTools.length > 0) {
                logger.debug('========== [流式] 流结束，解析工具调用 ==========');
                logger.debug('检测到的工具调用块数量:', toolCallsDetected.length);
                logger.debug('检测到的工具调用块:', toolCallsDetected);
                logger.debug('缓冲文本长度:', toolCallBuffer.length);
                logger.debug('缓冲文本:', toolCallBuffer);
                logger.debug('累积文本长度:', accumulatedText.length);
                logger.debug('累积文本:', accumulatedText);
                
                let parsedToolCalls = [];
                
                if (toolCallsDetected.length > 0) {
                  for (const block of toolCallsDetected) {
                    const parsed = parseToolCallsFromResponse(block, customTools);
                    if (parsed && parsed.length > 0) {
                      parsedToolCalls = parsedToolCalls.concat(parsed);
                      logger.debug(`从检测到的块中解析到 ${parsed.length} 个工具调用`);
                    }
                  }
                }
                
                if (parsedToolCalls.length === 0) {
                  logger.debug('尝试从缓冲文本中解析工具调用...');
                  logger.debug('缓冲文本:', toolCallBuffer);
                  if (toolCallBuffer) {
                    parsedToolCalls = parseToolCallsFromResponse(toolCallBuffer, customTools);
                    if (parsedToolCalls && parsedToolCalls.length > 0) {
                      logger.debug(`从缓冲中解析到 ${parsedToolCalls.length} 个工具调用`);
                    }
                  }
                }
                
                if (parsedToolCalls.length === 0) {
                  logger.debug('尝试从累积文本中解析工具调用...');
                  parsedToolCalls = parseToolCallsFromResponse(accumulatedText, customTools);
                  if (parsedToolCalls && parsedToolCalls.length > 0) {
                    logger.debug(`从累积文本中解析到 ${parsedToolCalls.length} 个工具调用`);
                  }
                }
                
                if (parsedToolCalls.length === 0) {
                  logger.debug('尝试从原始数据中解析工具调用...');
                  const rawToolCalls = parseToolCallsFromResponse(rawData, customTools);
                  if (rawToolCalls && rawToolCalls.length > 0) {
                    parsedToolCalls = rawToolCalls;
                    logger.debug(`从原始数据中解析到 ${parsedToolCalls.length} 个工具调用`);
                  }
                }
                
                if (parsedToolCalls.length === 0 && (inToolCallBlock || toolCallBuffer)) {
                  logger.debug('仍在工具调用块中或缓冲不为空，尝试从组合文本中解析...');
                  const combinedText = toolCallBuffer + accumulatedText;
                  logger.debug('组合文本:', combinedText);
                  parsedToolCalls = parseToolCallsFromResponse(combinedText, customTools);
                  if (parsedToolCalls && parsedToolCalls.length > 0) {
                    logger.debug(`从组合文本中解析到 ${parsedToolCalls.length} 个工具调用`);
                  }
                }
                
                logger.debug('解析结果:', parsedToolCalls);
                logger.debug('================================================');
                
                logger.debug('========== [流式] DeepSeek 原始响应 ==========');
                logger.debug('响应长度:', rawData?.length || 0);
                // logger.debug('原始数据:', rawData);
                logger.debug('思考内容:', accumulatedText);
                logger.debug('================================================');
                
                if (parsedToolCalls && parsedToolCalls.length > 0) {
                  logger.debug(`流式响应中解析到 ${parsedToolCalls.length} 个工具调用`);
                  
                  for (const tc of parsedToolCalls) {
                    const toolCallChunk = {
                      id: `chatcmpl-${generateUUID()}`,
                      object: 'chat.completion.chunk',
                      created: Math.floor(startTime / 1000),
                      model: model || 'deepseek-chat',
                      choices: [{
                        index: 0,
                        delta: {
                          content: '',
                          tool_calls: [{
                            index: 0,
                            id: `call_${generateUUID().replace(/-/g, '')}`,
                            type: 'function',
                            function: {
                              name: tc.name,
                              arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments)
                            }
                          }]
                        },
                        finish_reason: null
                      }]
                    };
                    res.write(`data: ${JSON.stringify(toolCallChunk)}\n\n`);
                  }
                  
                  const finishData = {
                    id: `chatcmpl-${generateUUID()}`,
                    object: 'chat.completion.chunk',
                    created: Math.floor(startTime / 1000),
                    model: model || 'deepseek-chat',
                    choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }]
                  };
                  res.write(`data: ${JSON.stringify(finishData)}\n\n`);
                  res.write('data: [DONE]\n\n');
                  res.end();
                  logger.debug('========== [流式-工具调用] 发送给客户端的最终数据 ==========');
                  logger.debug('累积内容:', accumulatedText);
                  logger.debug('解析到的工具调用:', parsedToolCalls);
                  logger.debug('==============================================================');
                  resolve({ rawData, accumulatedText, hasError: false, headersSent, toolCalls: parsedToolCalls });
                  return;
                }
              }
              
              const finishData = {
                id: `chatcmpl-${generateUUID()}`,
                object: 'chat.completion.chunk',
                created: Math.floor(startTime / 1000),
                model: model || 'deepseek-chat',
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
              };
              res.write(`data: ${JSON.stringify(finishData)}\n\n`);
              res.write('data: [DONE]\n\n');
              res.end();
              logger.debug('========== [流式] 发送给客户端的最终数据 ==========');
              logger.debug('累积内容:', accumulatedText);
              logger.debug('==================================================');
              resolve({ rawData, accumulatedText, hasError: false, headersSent });
            } else if (!hasContent) {
              resolve({ rawData, accumulatedText, hasError: true, headersSent: false });
            } else {
              resolve({ rawData, accumulatedText, hasError: false, headersSent });
            }
            return;
          }
          
          const chunkStr = decoder.decode(value, { stream: true });
          rawData += chunkStr;

          if (rawData.includes('INVALID_POW_RESPONSE') || rawData.includes('"code":40301')) {
            resolve({ rawData, accumulatedText, hasError: true, headersSent: false });
            return;
          }

          if (!headersSent) {
            res.writeHead(200, {
              'Content-Type': 'text/event-stream',
              'Cache-Control': 'no-cache',
              'Connection': 'keep-alive',
              'Access-Control-Allow-Origin': '*'
            });
            headersSent = true;
          }

          const lines = chunkStr.split('\n');
          for (const line of lines) {
            if (line.startsWith('data: ')) {
              const dataStr = line.slice(6).trim();
              if (dataStr === '' || dataStr === '[DONE]') continue;

              try {
                const data = JSON.parse(dataStr);
                const tokens = parseStreamTokens(data);
                
                for (const token of tokens) {
                  if (token.content && token.content.trim() !== '') {
                    hasContent = true;
                    const content = token.content;
                    
                    if (hasToolCallEnabled && customTools && customTools.length > 0) {
                      const blockType = toolCallBlockType[USE_TOOL_CALL];
                      
                      if (blockType === 'xml') {
                        toolCallBuffer += content;
                        
                        const pattern = xmlPatterns[USE_TOOL_CALL];
                        if (pattern) {
                          if (!inToolCallBlock && toolCallBuffer.includes(pattern.start)) {
                            inToolCallBlock = true;
                            toolCallStartPattern = pattern.start;
                            const idx = toolCallBuffer.indexOf(pattern.start);
                            accumulatedText += toolCallBuffer.substring(0, idx);
                            toolCallBuffer = toolCallBuffer.substring(idx);
                            logger.debug('[工具调用检测] 检测到工具调用块开始:', pattern.start);
                          }
                          
                          if (inToolCallBlock && toolCallBuffer.includes(pattern.end)) {
                            inToolCallBlock = false;
                            const idx = toolCallBuffer.indexOf(pattern.end) + pattern.end.length;
                            const blockContent = toolCallBuffer.substring(0, idx);
                            toolCallBuffer = toolCallBuffer.substring(idx);
                            if (toolCallBuffer) {
                              accumulatedText += toolCallBuffer;
                              toolCallBuffer = '';
                            }
                            toolCallsDetected.push(blockContent);
                            logger.debug('[工具调用检测] 检测到工具调用块结束:', pattern.end);
                            logger.debug('[工具调用检测] 工具调用块内容:', blockContent);
                            continue;
                          }
                          
                          if (inToolCallBlock) {
                            continue;
                          }
                        }
                      } else if (blockType === 'json') {
                        toolCallBuffer += content;
                        
                        if (!inToolCallBlock) {
                          const startIdx = toolCallBuffer.indexOf('{"tool_calls"');
                          if (startIdx !== -1) {
                            inToolCallBlock = true;
                            toolCallStartPattern = '{"tool_calls"';
                            if (startIdx > 0) {
                              accumulatedText += toolCallBuffer.substring(0, startIdx);
                            }
                            toolCallBuffer = toolCallBuffer.substring(startIdx);
                            logger.debug('[工具调用检测] 检测到JSON工具调用块开始，缓冲:', toolCallBuffer.substring(0, Math.min(100, toolCallBuffer.length)));
                          }
                        }
                        
                        if (inToolCallBlock) {
                          let depth = 0;
                          let inString = false;
                          let escape = false;
                          let endIdx = -1;
                          
                          for (let i = 0; i < toolCallBuffer.length; i++) {
                            const char = toolCallBuffer[i];
                            
                            if (escape) {
                              escape = false;
                              continue;
                            }
                            
                            if (char === '\\' && inString) {
                              escape = true;
                              continue;
                            }
                            
                            if (char === '"') {
                              inString = !inString;
                              continue;
                            }
                            
                            if (inString) {
                              continue;
                            }
                            
                            if (char === '{') {
                              depth++;
                            } else if (char === '}') {
                              depth--;
                              if (depth === 0) {
                                endIdx = i;
                                break;
                              }
                            }
                          }
                          
                          if (endIdx !== -1) {
                            inToolCallBlock = false;
                            const blockContent = toolCallBuffer.substring(0, endIdx + 1);
                            toolCallBuffer = toolCallBuffer.substring(endIdx + 1);
                            if (toolCallBuffer) {
                              accumulatedText += toolCallBuffer;
                              toolCallBuffer = '';
                            }
                            toolCallsDetected.push(blockContent);
                            logger.debug('[工具调用检测] 检测到完整JSON工具调用块');
                            logger.debug('[工具调用检测] JSON工具调用块内容:', blockContent);
                            continue;
                          }
                          
                          if (toolCallBuffer.length > 5000) {
                            logger.debug('[工具调用检测] JSON工具调用块过长，强制尝试解析...');
                            let depth = 0;
                            let inString = false;
                            let escape = false;
                            let endIdx = -1;
                            
                            for (let i = 0; i < toolCallBuffer.length; i++) {
                              const char = toolCallBuffer[i];
                              
                              if (escape) {
                                escape = false;
                                continue;
                              }
                              
                              if (char === '\\' && inString) {
                                escape = true;
                                continue;
                              }
                              
                              if (char === '"') {
                                inString = !inString;
                                continue;
                              }
                              
                              if (inString) {
                                continue;
                              }
                              
                              if (char === '{') {
                                depth++;
                              } else if (char === '}') {
                                depth--;
                                if (depth === 0) {
                                  endIdx = i;
                                  break;
                                }
                              }
                            }
                            
                            if (endIdx !== -1) {
                              inToolCallBlock = false;
                              const blockContent = toolCallBuffer.substring(0, endIdx + 1);
                              toolCallBuffer = toolCallBuffer.substring(endIdx + 1);
                              if (toolCallBuffer) {
                                accumulatedText += toolCallBuffer;
                                toolCallBuffer = '';
                              }
                              toolCallsDetected.push(blockContent);
                              logger.debug('[工具调用检测] 强制解析JSON工具调用块');
                              continue;
                            }
                          }
                          continue;
                        }
                      } else if (blockType === 'function') {
                        toolCallBuffer += content;
                        
                        if (!inToolCallBlock) {
                          const startIdx = toolCallBuffer.indexOf('@TOOL_CALL');
                          if (startIdx !== -1) {
                            inToolCallBlock = true;
                            toolCallStartPattern = '@TOOL_CALL';
                            if (startIdx > 0) {
                              accumulatedText += toolCallBuffer.substring(0, startIdx);
                            }
                            toolCallBuffer = toolCallBuffer.substring(startIdx);
                            logger.debug('[工具调用检测] 检测到函数声明工具调用块开始，缓冲:', toolCallBuffer.substring(0, Math.min(100, toolCallBuffer.length)));
                          }
                        }
                        
                        if (inToolCallBlock) {
                          const endMatch = toolCallBuffer.match(/@TOOL_CALL\s+\[([^\]]+)\]\s*\{([^}]*)\}/);
                          if (endMatch) {
                            inToolCallBlock = false;
                            const blockContent = endMatch[0];
                            const endIndex = toolCallBuffer.indexOf(blockContent) + blockContent.length;
                            toolCallBuffer = toolCallBuffer.substring(endIndex);
                            if (toolCallBuffer) {
                              accumulatedText += toolCallBuffer;
                              toolCallBuffer = '';
                            }
                            toolCallsDetected.push(blockContent);
                            logger.debug('[工具调用检测] 检测到完整函数声明工具调用块');
                            logger.debug('[工具调用检测] 函数声明工具调用块内容:', blockContent);
                            continue;
                          }
                          
                          if (toolCallBuffer.length > 5000) {
                            logger.debug('[工具调用检测] 函数声明工具调用块过长，尝试强制解析...');
                            const endMatch = toolCallBuffer.match(/@TOOL_CALL\s+\[([^\]]+)\]\s*\{([^}]*)\}/);
                            if (endMatch) {
                              inToolCallBlock = false;
                              const blockContent = endMatch[0];
                              const endIndex = toolCallBuffer.indexOf(blockContent) + blockContent.length;
                              toolCallBuffer = toolCallBuffer.substring(endIndex);
                              if (toolCallBuffer) {
                                accumulatedText += toolCallBuffer;
                                toolCallBuffer = '';
                              }
                              toolCallsDetected.push(blockContent);
                              logger.debug('[工具调用检测] 强制解析函数声明工具调用块');
                              continue;
                            }
                          }
                          continue;
                        }
                      } else if (blockType === 'dsml') {
                        toolCallBuffer += content;
                        
                        const dsmlStartPattern = '<|DSML|tool_calls>';
                        const dsmlEndPattern = '</|DSML|tool_calls>';
                        
                        if (!inToolCallBlock) {
                          const startIdx = toolCallBuffer.indexOf(dsmlStartPattern);
                          if (startIdx !== -1) {
                            inToolCallBlock = true;
                            toolCallStartPattern = dsmlStartPattern;
                            if (startIdx > 0) {
                              accumulatedText += toolCallBuffer.substring(0, startIdx);
                            }
                            toolCallBuffer = toolCallBuffer.substring(startIdx);
                            logger.debug('[工具调用检测] 检测到DSML工具调用块开始');
                          }
                        }
                        
                        if (inToolCallBlock && toolCallBuffer.includes(dsmlEndPattern)) {
                          inToolCallBlock = false;
                          const idx = toolCallBuffer.indexOf(dsmlEndPattern) + dsmlEndPattern.length;
                          const blockContent = toolCallBuffer.substring(0, idx);
                          toolCallBuffer = toolCallBuffer.substring(idx);
                          if (toolCallBuffer) {
                            accumulatedText += toolCallBuffer;
                            toolCallBuffer = '';
                          }
                          toolCallsDetected.push(blockContent);
                          logger.debug('[工具调用检测] 检测到DSML工具调用块结束');
                          logger.debug('[工具调用检测] DSML工具调用块内容:', blockContent);
                          continue;
                        }
                        
                        if (inToolCallBlock) {
                          continue;
                        }
                      }
                    }
                    
                    accumulatedText += content;
                  }
                }

                for (const token of tokens) {
                  const isReasoning = token.type === 'THINK';
                  const delta = firstChunk 
                    ? { role: 'assistant', content: token.content }
                    : { content: token.content };
                  
                  if (includeReasoning && isReasoning) {
                    delta.reasoning_content = token.content;
                    delta.content = '';
                  }
                  
                  const chunkData = {
                    id: `chatcmpl-${generateUUID()}`,
                    object: 'chat.completion.chunk',
                    created: Math.floor(startTime / 1000),
                    model: model || 'deepseek-chat',
                    choices: [{
                      index: 0,
                      delta: delta,
                      finish_reason: null
                    }]
                  };
                  firstChunk = false;
                  res.write(`data: ${JSON.stringify(chunkData)}\n\n`);
                }
              } catch (e) {
                // 忽略解析错误
              }
            }
          }
        }
      } catch (err) {
        logger.debug('========== [流式] 客户端终止或发生错误 ==========');
        logger.debug('错误类型:', err.name || 'Unknown');
        logger.debug('错误信息:', err.message);
        logger.debug('已发送响应头:', headersSent);
        logger.debug('累积内容长度:', accumulatedText.length);
        logger.debug('累积内容:', accumulatedText);
        logger.debug('================================================');
        
        if (headersSent) {
          res.end();
        }
        reject(err);
      }
    };
    
    processChunk();
  });
}

function getAuthByEmail(email) {
  return authCache.find(a => a.email === email);
}

function updateAuthCache(authData) {
  const index = authCache.findIndex(a => a.email === authData.email);
  if (index >= 0) {
    authCache[index] = { ...authCache[index], ...authData };
  } else {
    authCache.push(authData);
  }
  saveAuthCache();
}

function getAvailableAccounts() {
  // 获取可用账号（排除失败的账号和被封禁的账号）
  const available = accounts.filter(acc => {
    const cached = getAuthByEmail(acc.email);
    // 排除已标记为失败的账号
    // 如果没有缓存，或者缓存中 failed 不是 true，并且 isBanned 不是 true，则认为可用
    const isAvailable = !cached || (cached.failed !== true && cached.isBanned !== true);
    if (!isAvailable) {
      logger.debug(`账号 ${maskEmail(acc.email)} 已被排除 (failed: ${cached?.failed}, isBanned: ${cached?.isBanned})`);
    }
    return isAvailable;
  });
  logger.debug(`可用账号数量: ${available.length}/${accounts.length}`);
  return available;
}

function getAccountStats() {
  const total = accounts.length;
  const successCount = accounts.filter(acc => {
    const cached = getAuthByEmail(acc.email);
    return cached?.authorization && !cached?.failed && !cached?.isBanned;
  }).length;
  return { total, successCount };
}

function getAccountIndex(email) {
  return accounts.findIndex(a => a.email === email);
}

async function ensureAuth(email = null) {
  // 没有配置账号时返回错误信息
  if (accounts.length === 0) {
    logger.warn('没有配置账号');
    return { authData: null, error: '未配置 DeepSeek 账号，请设置环境变量 DEEPSEEK_ACCOUNTS' };
  }

  // 如果指定了邮箱，使用指定账号
  if (email) {
    const account = accounts.find(a => a.email === email);
    if (account) {
      const cached = getAuthByEmail(email);
      if (cached?.authorization && cached.failed !== true && cached.isBanned !== true) {
        logger.debug(`使用指定账号缓存认证: ${maskEmail(email)}`);
        return { authData: cached, error: null };
      }
      // 需要重新登录
      return await loginAndCache(account);
    }
  }

  // 获取所有已有有效 authorization 的账号
  const validCachedAccounts = accounts.filter(acc => {
    const cached = getAuthByEmail(acc.email);
    const isValid = cached?.authorization && cached.failed !== true && cached.isBanned !== true;
    logger.debug(`账号 ${maskEmail(acc.email)}: authorization=${!!cached?.authorization}, failed=${cached?.failed}, isBanned=${cached?.isBanned}, isValid=${isValid}`);
    return isValid;
  });

  logger.debug(`有效缓存账号数量: ${validCachedAccounts.length}`);

  // 如果有有效缓存的账号，随机选择一个
  if (validCachedAccounts.length > 0) {
    const randomAccount = validCachedAccounts[Math.floor(Math.random() * validCachedAccounts.length)];
    const cached = getAuthByEmail(randomAccount.email);
    logger.info(`随机使用缓存认证: ${maskEmail(cached.email)}`);
    return { authData: cached, error: null };
  }

  // 没有有效缓存，从可用账号中随机选择并登录
  const availableAccounts = getAvailableAccounts();
  if (availableAccounts.length === 0) {
    // 所有账号都已失效，收集错误信息
    const failedAccounts = authCache.filter(a => a.failed);
    const errorDetails = failedAccounts.map(a => `${maskEmail(a.email)}: ${a.error}`).join('; ');
    logger.warn('所有账号都已失效，请检查账号配置');
    return { 
      authData: null, 
      error: `所有 DeepSeek 账号都已失效 (${errorDetails})` 
    };
  }
  
  const account = availableAccounts[Math.floor(Math.random() * availableAccounts.length)];
  logger.info(`选择账号尝试登录: ${maskEmail(account.email)}`);
  return await loginAndCache(account);
}

async function loginAndCache(account) {
  logger.info(`使用账号: ${maskEmail(account.email)}`);

  const result = await login(account.email, account.password);
  
  if (result.success) {
    const authData = {
      email: account.email,
      authorization: result.authorization,
      device_id: result.device_id,
      timestamp: Date.now(),
      failed: false,
      error: null,
      failure_type: null,
      isBanned: false,
      mute_until: null
    };
    updateAuthCache(authData);
    logger.info(`账号 ${maskEmail(account.email)} 登录成功!`);
    return { authData, error: null };
  } else {
    // 保存失败状态
    const authData = {
      email: account.email,
      authorization: result.authorization || null,
      device_id: result.device_id || null,
      timestamp: Date.now(),
      failed: true,
      error: result.error,
      failure_type: result.isBanned ? 'banned' : 'login_failed',
      isBanned: result.isBanned || false,
      mute_until: result.mute_until || null
    };
    updateAuthCache(authData);
    logger.warn(`账号 ${maskEmail(account.email)} 登录失败: ${result.error}`);
    
    // 尝试其他可用账号
    const otherAvailable = getAvailableAccounts();
    if (otherAvailable.length > 0) {
      logger.info(`尝试使用其他账号...`);
      return ensureAuth();
    }
    
    return { 
      authData: null, 
      error: `账号 ${account.email} 登录失败: ${result.error}` 
    };
  }
}

async function createChatSession(authorization, email) {
  try {
    logger.debug(`创建会话请求... (账号: ${maskEmail(email)})`);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 30000);
    
    const response = await fetch('https://chat.deepseek.com/api/v0/chat_session/create', {
      method: 'POST',
      headers: {
        'Host': 'chat.deepseek.com',
        'User-Agent': 'DeepSeek/1.0.13 Android/35',
        'Accept': 'application/json',
        'Accept-Encoding': 'gzip',
        'Content-Type': 'application/json',
        'x-client-platform': 'android',
        'x-client-version': '2.0.13',
        'x-client-locale': 'zh_CN',
        'accept-charset': 'UTF-8',
        'authorization': `Bearer ${authorization}`
      },
      body: JSON.stringify({ agent: 'chat' }),
      signal: controller.signal
    });
    
    clearTimeout(timeoutId);
    
    const data = await response.json();
    logger.debug('创建会话响应:', JSON.stringify(data, null, 2));
    
    let sessionId = null;
    if (data?.code === 0) {
      sessionId = data?.data?.biz_data?.chat_session?.id;
      if (!sessionId) {
        sessionId = data?.data?.biz_data?.id;
      }
    }
    
    if (sessionId) {
      logger.info(`会话创建成功: ${sessionId} (账号: ${maskEmail(email)})`);
      return sessionId;
    }
    logger.warn(`会话创建失败: 响应格式不正确 (账号: ${maskEmail(email)})`);
    return null;
  } catch (error) {
    logger.error(`创建会话失败 (账号: ${maskEmail(email)}):`, error.message);
    return null;
  }
}

async function refreshAuthWithPow(authData) {
  if (!authData?.authorization) {
    return null;
  }

  logger.debug('创建POW挑战...');
  const challenge = await createPowChallenge(authData.authorization);

  if (!challenge) {
    logger.warn('POW挑战创建失败');
    return null;
  }

  logger.debug('开始解决POW...');
  logger.debug('Challenge:', JSON.stringify(challenge));
  
  // 使用正确的WASM POW实现
  const powResponse = await getPowResponse(challenge);

  if (powResponse) {
    // Debug: decode and log the generated POW
    const decodedPow = JSON.parse(Buffer.from(powResponse, 'base64').toString());
    logger.debug('生成的POW:', JSON.stringify(decodedPow));
    logger.debug(`签名匹配: ${decodedPow.signature === challenge.signature}`);
    authData['x-ds-pow-response'] = powResponse;
    authData.timestamp = Date.now();
    updateAuthCache(authData);
    logger.debug('POW已刷新');
    return authData;
  }

  return null;
}

async function getPowChallengeAndSolve(authorization) {
  const challenge = await createPowChallenge(authorization);

  if (!challenge) {
    logger.warn('POW挑战创建失败');
    return null;
  }

  logger.debug('Challenge:', JSON.stringify(challenge));
  
  const powResponse = await getPowResponse(challenge);

  if (powResponse) {
    logger.debug('POW获取成功');
    return powResponse;
  }

  return null;
}

app.post('/v1/chat/completions', authenticateApiKey, async (req, res) => {
  const { messages, model, stream, temperature, max_tokens, reasoning_effort, thinking, web_search_options, tools, ...extraParams } = req.body;

  if (!messages || !Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({
      error: {
        message: 'Missing messages',
        type: 'invalid_request_error',
        param: 'messages',
        code: 'missing_messages'
      }
    });
  }

  // 验证模型是否有效
  const modelValidation = validateModel(model);
  if (!modelValidation.valid) {
    return res.status(400).json({
      error: {
        message: modelValidation.error,
        type: 'invalid_request_error',
        param: 'model',
        code: 'invalid_model'
      }
    });
  }

  // 优先从模型后缀解析 thinking 和 search 设置
  const { baseModelId, baseType, thinking: thinkingFromSuffix, search: searchFromSuffix } = parseModelWithSuffix(model);
  
  // 解析请求参数中的思考模式参数
  // thinking 参数格式: {"type": "enabled"} 或 {"type": "disabled"}
  // reasoning_effort 参数: low/medium/high/max
  let thinkingEnabled = thinkingFromSuffix;
  
  // 请求参数可以覆盖后缀设置
  if (extraParams.thinking_enabled !== undefined) {
    thinkingEnabled = !!extraParams.thinking_enabled;
  }
  // 支持 thinking.type 参数
  if (thinking && typeof thinking === 'object') {
    thinkingEnabled = thinking.type === 'enabled';
  }
  // 支持 reasoning_effort 参数（如果有设置，则启用思考模式）
  if (reasoning_effort) {
    thinkingEnabled = true;
  }
  
  const includeReasoning = thinkingEnabled;

  // 解析搜索模式参数（优先使用后缀设置）
  // web_search_options: OpenAI Chat Completions API 的搜索选项
  // tools: [{"type": "web_search"}] - OpenAI Responses API 的搜索工具
  let searchEnabled = searchFromSuffix;
  
  // 请求参数可以覆盖后缀设置
  if (extraParams.search_enabled !== undefined) {
    searchEnabled = !!extraParams.search_enabled;
  }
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
  
  // 提取自定义工具（非 web_search 类型的工具）
  let customTools = [];
  if (tools && Array.isArray(tools)) {
    customTools = tools.filter(tool => 
      tool && tool.type !== 'web_search' && tool.type !== 'web_search_preview'
    );
  }
  
  // 构建工具调用指令
  const toolCallInstruction = buildToolCallInstruction(customTools);
  
  // 获取 model_type（基础模型类型）
  const modelType = baseType;
  // 获取显示用的 DeepSeek 模型 ID（带后缀）
  const displayModelId = getDeepSeekModelId(baseModelId, thinkingEnabled, searchEnabled);

  // 获取认证
  const { authData, error } = await ensureAuth();
  if (!authData?.authorization) {
    return res.status(401).json({
      error: {
        message: error || 'Authentication failed',
        type: 'authentication_error',
        code: 'auth_failed'
      }
    });
  }

  // 设置账号信息响应头
    const stats = getAccountStats();
    const accountIndex = getAccountIndex(authData.email);
    res.setHeader('X-Account-Total', stats.total);
    res.setHeader('X-Account-Success', stats.successCount);
    res.setHeader('X-Account-Index', accountIndex >= 0 ? accountIndex : -1);
    res.setHeader('X-Account-Id', maskEmail(authData.email));

  // 创建新的聊天会话
  const chatSessionId = await createChatSession(authData.authorization, authData.email);
  if (!chatSessionId) {
    return res.status(500).json({
      error: {
        message: 'Failed to create chat session',
        type: 'server_error',
        code: 'session_creation_failed'
      }
    });
  }
  logger.debug(`创建新会话: ${chatSessionId}`);

  // 处理消息中的工具调用相关逻辑
  let processedMessages = messages;
  if (hasToolCallEnabled && customTools.length > 0) {
    processedMessages = processMessagesWithToolCalls(messages, customTools);
  } else if (toolCallInstruction) {
    processedMessages = injectToolCallInstruction(messages, toolCallInstruction);
  }

  // 使用 messagesPrepare 格式化所有消息（支持多轮对话）
  const prompt = messagesPrepare(processedMessages);

  // 构建请求体
  const requestBody = {
    chat_session_id: chatSessionId,
    parent_message_id: null,
    model_type: modelType,
    prompt: prompt,
    ref_file_ids: [],
    thinking_enabled: thinkingEnabled,
    search_enabled: searchEnabled,
    preempt: false,
    temperature: temperature || 0.6,
    max_tokens: max_tokens || 1024,
    top_p: extraParams.top_p || 1.0,
    presence_penalty: extraParams.presence_penalty || 0,
    frequency_penalty: extraParams.frequency_penalty || 0,
    stop: extraParams.stop || null
  };

  logger.debug('DeepSeek请求参数:', JSON.stringify(requestBody, null, 2));

  // 每次请求都重新获取 POW
  logger.debug('获取POW...');
  const powResponse = await getPowChallengeAndSolve(authData.authorization);

  // 使用Android客户端请求头
  const headers = {
    'Host': 'chat.deepseek.com',
    'User-Agent': 'DeepSeek/1.0.13 Android/35',
    'Accept': 'application/json',
    'Accept-Encoding': 'gzip',
    'Content-Type': 'application/json',
    'x-client-platform': 'android',
    'x-client-version': '2.0.13',
    'x-client-locale': 'zh_CN',
    'accept-charset': 'UTF-8',
    'authorization': `Bearer ${authData.authorization}`,
    'x-ds-pow-response': powResponse || ''
  };

  try {
    // 流式请求使用专门的流式处理函数
    if (stream) {
      let result;
      try {
        result = await makeDeepSeekStreamRequest(requestBody, headers, res, displayModelId, includeReasoning, customTools);
      } catch (streamError) {
        logger.debug('========== [流式] 请求被拒绝或发生错误 ==========');
        logger.debug('错误类型:', streamError.name || 'Unknown');
        logger.debug('错误信息:', streamError.message);
        logger.debug('如果错误为 AbortError，通常是客户端主动终止了请求');
        logger.debug('==============================================');
        return;
      }
      
      // 如果有错误但尚未发送响应头
      if (result.hasError && !result.headersSent) {
        // 检查是否是内容为空导致的，可能是账号被封
        if (result.rawData && !result.rawData.includes('INVALID_POW_RESPONSE') && !result.rawData.includes('error')) {
          // 检查账号是否被封
          logger.warn(`流式请求响应异常，检查账号 ${maskEmail(authData.email)} 是否被封...`);
          const bannedCheck = await checkAccountBanned(authData.authorization, authData.email);
          if (bannedCheck.banned) {
            // 标记账号为失败
            const authDataToUpdate = getAuthByEmail(authData.email);
            if (authDataToUpdate) {
              authDataToUpdate.failed = true;
              authDataToUpdate.error = '账号已被封禁';
              authDataToUpdate.failure_type = 'banned';
              authDataToUpdate.isBanned = true;
              authDataToUpdate.mute_until = bannedCheck.muteUntil;
              updateAuthCache(authDataToUpdate);
            }
            
            // 尝试其他账号重试
            logger.warn(`账号 ${maskEmail(authData.email)} 已被封禁，尝试使用其他账号重试流式请求...`);
            const { authData: newAuthData, error: newError } = await ensureAuth();
            if (newAuthData?.authorization && newAuthData.email !== authData.email) {
              // 创建新会话
              const newChatSessionId = await createChatSession(newAuthData.authorization, newAuthData.email);
              if (newChatSessionId) {
                // 更新请求体
                requestBody.chat_session_id = newChatSessionId;
                
                // 获取新的POW
                const newPowResponse = await getPowChallengeAndSolve(newAuthData.authorization);
                
                // 更新请求头
                const newHeaders = {
                  ...headers,
                  'authorization': `Bearer ${newAuthData.authorization}`,
                  'x-ds-pow-response': newPowResponse || ''
                };
                
                // 更新响应头
            const newStats = getAccountStats();
            const newAccountIndex = getAccountIndex(newAuthData.email);
            res.setHeader('X-Account-Total', newStats.total);
            res.setHeader('X-Account-Success', newStats.successCount);
            res.setHeader('X-Account-Index', newAccountIndex >= 0 ? newAccountIndex : -1);
            res.setHeader('X-Account-Id', maskEmail(newAuthData.email));
                
                // 重试
                const retryResult = await makeDeepSeekStreamRequest(requestBody, newHeaders, res, displayModelId, includeReasoning, customTools);
                if (!retryResult.hasError || retryResult.headersSent) {
                  return;
                }
              }
            }
          }
        }
        
        // POW错误，重新获取 POW 重试
        logger.warn('流式请求POW无效，重新获取...');
        const newPowResponse = await getPowChallengeAndSolve(authData.authorization);
        if (newPowResponse) {
          headers['x-ds-pow-response'] = newPowResponse;
          const retryResult = await makeDeepSeekStreamRequest(requestBody, headers, res, displayModelId, includeReasoning, customTools);
          if (retryResult.hasError && !retryResult.headersSent) {
            // 重试失败，返回错误
            res.writeHead(400, {
              'Content-Type': 'text/event-stream',
              'Cache-Control': 'no-cache',
              'Connection': 'keep-alive',
              'Access-Control-Allow-Origin': '*'
            });
            res.write(`data: ${JSON.stringify({ error: { message: 'POW验证失败' } })}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
          }
        }
      }
      return;
    }

    // 非流式请求
    let { reasoningContent: rc, responseContent: cc, startTime, rawData } = await makeDeepSeekRequest(requestBody, headers);
    logger.debug('========== DeepSeek 原始响应 ==========');
    logger.debug('响应长度:', rawData?.length || 0);
    logger.debug('原始数据:', rawData);
    logger.debug('思考内容:', rc);
    logger.debug('回答内容:', cc);
    logger.debug('======================================');

    if (rawData?.includes('INVALID_POW_RESPONSE')) {
      logger.warn('POW无效，重新获取...');
      const newPowResponse = await getPowChallengeAndSolve(authData.authorization);
      if (newPowResponse) {
        headers['x-ds-pow-response'] = newPowResponse;
        try {
          const retry = await makeDeepSeekRequest(requestBody, headers);
          logger.debug('========== 重试响应 ==========');
          logger.debug('响应长度:', retry.rawData?.length || 0);
          logger.debug('原始数据:', retry.rawData);
          logger.debug('===========================');
          if (!retry.rawData?.includes('INVALID_POW_RESPONSE')) {
            rc = retry.reasoningContent;
            cc = retry.responseContent;
            rawData = retry.rawData;
          } else {
            logger.warn('重试后POW仍然无效');
          }
        } catch (retryError) {
          logger.error('重试请求失败:', retryError.message);
        }
      }
    }

    const fullContent = cc || rc;
    if (rawData?.includes('INVALID_POW_RESPONSE') || rawData?.includes('error') || fullContent === '') {
      // 如果内容为空，检查账号是否被封
    if (fullContent === '' && !rawData?.includes('INVALID_POW_RESPONSE') && !rawData?.includes('error')) {
      logger.warn(`API返回内容为空，检查账号 ${maskEmail(authData.email)} 是否被封...`);
      const bannedCheck = await checkAccountBanned(authData.authorization, authData.email);
      if (bannedCheck.banned) {
          // 标记账号为失败
          const authDataToUpdate = getAuthByEmail(authData.email);
          if (authDataToUpdate) {
            authDataToUpdate.failed = true;
            authDataToUpdate.error = '账号已被封禁';
            authDataToUpdate.failure_type = 'banned';
            authDataToUpdate.isBanned = true;
            authDataToUpdate.mute_until = bannedCheck.muteUntil;
            updateAuthCache(authDataToUpdate);
          }
        
        // 尝试其他可用账号重试
        logger.warn(`账号 ${maskEmail(authData.email)} 已被封禁，尝试使用其他账号重试...`);
          const { authData: newAuthData, error: newError } = await ensureAuth();
          if (newAuthData?.authorization && newAuthData.email !== authData.email) {
            // 创建新会话
            const newChatSessionId = await createChatSession(newAuthData.authorization, newAuthData.email);
            if (newChatSessionId) {
              // 更新请求体中的会话ID
              requestBody.chat_session_id = newChatSessionId;
              
              // 获取新的POW
              const newPowResponse = await getPowChallengeAndSolve(newAuthData.authorization);
              
              // 更新请求头
              const newHeaders = {
                ...headers,
                'authorization': `Bearer ${newAuthData.authorization}`,
                'x-ds-pow-response': newPowResponse || ''
              };
              
              // 更新响应头中的账号信息
            const newStats = getAccountStats();
            const newAccountIndex = getAccountIndex(newAuthData.email);
            res.setHeader('X-Account-Total', newStats.total);
            res.setHeader('X-Account-Success', newStats.successCount);
            res.setHeader('X-Account-Index', newAccountIndex >= 0 ? newAccountIndex : -1);
            res.setHeader('X-Account-Id', maskEmail(newAuthData.email));
              
              // 重新发送请求
              const retry = await makeDeepSeekRequest(requestBody, newHeaders);
              const newFullContent = retry.responseContent || retry.reasoningContent;
              if (newFullContent) {
                let retryContent = retry.responseContent || '';
                let retryToolCalls = null;
                
                if (hasToolCallEnabled && customTools.length > 0) {
                  const parsed = parseToolCallsFromResponse(retryContent, customTools);
                  if (parsed && parsed.length > 0) {
                    retryToolCalls = parsed;
                  }
                }
                
                const newMessage = { role: 'assistant', content: retryContent };
                if (includeReasoning && retry.reasoningContent) {
                  newMessage.reasoning_content = retry.reasoningContent;
                }
                
                const retryChoices = [{
                  index: 0,
                  message: newMessage,
                  finish_reason: retryToolCalls ? 'tool_calls' : 'stop'
                }];
                
                if (retryToolCalls) {
                  retryChoices[0].message.content = '';
                  const toolCallId = `call_${generateUUID().replace(/-/g, '')}`;
                  retryChoices[0].tool_calls = retryToolCalls.map((tc, idx) => ({
                    index: idx,
                    id: toolCallId.slice(0, -4) + String(idx).padStart(4, '0'),
                    type: 'function',
                    function: {
                      name: tc.name,
                      arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments)
                    }
                  }));
                }
                
                const openAIResponse = {
                  id: `chatcmpl-${generateUUID()}`,
                  object: 'chat.completion',
                  created: Math.floor(retry.startTime / 1000),
                  model: displayModelId,
                  choices: retryChoices,
                  usage: {
                    prompt_tokens: Math.ceil(prompt.length / 4),
                    completion_tokens: Math.ceil(newFullContent.length / 4),
                    total_tokens: Math.ceil(prompt.length / 4) + Math.ceil(newFullContent.length / 4)
                  }
                };
                return res.json(openAIResponse);
              }
            }
          }
        }
      }
      
      logger.warn('API返回错误或内容为空，返回错误信息');
      const errorMessage = rawData?.includes('INVALID_POW_RESPONSE') ? 'POW验证失败' : 'DeepSeek API返回错误';
      res.status(400).json({
        error: { message: errorMessage, type: 'invalid_request_error', param: null, code: 'api_error' }
      });
      return;
    }

    let finalContent = cc || '';
    let toolCalls = null;
    
    if (hasToolCallEnabled && customTools.length > 0) {
      const parsed = parseToolCallsFromResponse(finalContent, customTools);
      if (parsed && parsed.length > 0) {
        toolCalls = parsed;
        for (const tc of toolCalls) {
          logger.debug(`解析到工具调用: ${tc.name}`);
        }
      }
    }
    
    const message = { role: 'assistant', content: finalContent };
    if (includeReasoning && rc) {
      message.reasoning_content = rc;
    }
    
    const choices = [{
      index: 0,
      message: message,
      finish_reason: toolCalls ? 'tool_calls' : 'stop'
    }];
    
    if (toolCalls) {
      choices[0].message.content = '';
      const toolCallId = `call_${generateUUID().replace(/-/g, '')}`;
      choices[0].tool_calls = toolCalls.map((tc, idx) => ({
        index: idx,
        id: toolCallId.slice(0, -4) + String(idx).padStart(4, '0'),
        type: 'function',
        function: {
          name: tc.name,
          arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments)
        }
      }));
    }
    
    const openAIResponse = {
      id: `chatcmpl-${generateUUID()}`,
      object: 'chat.completion',
      created: Math.floor(startTime / 1000),
      model: displayModelId,
      choices: choices,
      usage: {
        prompt_tokens: Math.ceil(prompt.length / 4),
        completion_tokens: Math.ceil(fullContent.length / 4),
        total_tokens: Math.ceil(prompt.length / 4) + Math.ceil(fullContent.length / 4)
      }
    };
    
    logger.debug('========== [非流式] 发送给客户端的最终数据 ==========');
    logger.debug('响应数据:', JSON.stringify(openAIResponse, null, 2));
    logger.debug('====================================================');
    
    res.json(openAIResponse);
  } catch (error) {
    let errorMessage = error.message || 'Internal server error';
    let statusCode = 500;
    let errorCode = 'server_error';
    let errorType = 'server_error';

    if (typeof error.response?.data === 'string' && error.response.data.includes('INVALID_POW_RESPONSE')) {
      errorMessage = 'POW验证失败';
      errorType = 'invalid_request_error';
      errorCode = 'invalid_pow_response';
      statusCode = 400;
    } else if (errorMessage.includes('Rate Limit')) {
      errorMessage = 'Rate limit reached.';
      errorType = 'rate_limit_error';
      errorCode = 'rate_limit_exceeded';
      statusCode = 429;
    }

    res.status(statusCode).json({
      error: { message: errorMessage, type: errorType, param: null, code: errorCode }
    });
  }
});

app.get('/v1/models', authenticateApiKey, (req, res) => {
  const models = [];
  const availableModels = getAvailableModels();
  
  // 为每个模型添加详细信息
  for (const modelId of availableModels) {
    const { baseModelId, baseType, thinking, search } = parseModelWithSuffix(modelId);
    
    // 生成友好的模型名称
    const baseName = baseModelId.replace(/^deepseek-v4-/, '').replace(/-/g, ' ');
    let features = [];
    if (thinking && search) {
      features = ['thinking', 'search'];
    } else if (thinking) {
      features = ['thinking'];
    } else if (search) {
      features = ['search'];
    }
    
    let description = `DeepSeek ${baseName}`;
    if (features.length > 0) {
      description += ` (${features.join(' + ')})`;
    }
    
    models.push({
      id: modelId,
      object: 'model',
      created: 1677610602,
      owned_by: 'deepseek',
      description: description,
      base_type: baseType,
      base_model_id: baseModelId,
      thinking: thinking,
      search: search
    });
  }
  
  res.json({
    object: 'list',
    data: models
  });
});

function getAccountHealthData(includeDetails = false) {
  const validAuths = authCache.filter(a => a.authorization && !a.failed);
  const failedAuths = authCache.filter(a => a.failed);
  
  const loginFailedAccounts = failedAuths.filter(a => a.failure_type === 'login_failed');
  const bannedAccounts = failedAuths.filter(a => a.isBanned === true);
  
  const result = {
    status: 'ok',
    accounts: {
      total: accounts.length,
      available: validAuths.length,
      login_failed: loginFailedAccounts.length,
      banned: bannedAccounts.length
    }
  };
  
  if (includeDetails) {
    const accountDetails = accounts.map(acc => {
      const cached = getAuthByEmail(acc.email);
      let status;
      if (!cached) {
        status = 'unknown';
      } else if (cached.failed) {
        if (cached.isBanned) {
          status = 'banned';
        } else {
          status = 'login_failed';
        }
      } else {
        status = 'available';
      }
      
      let mute_until_beijing = null;
      if (cached?.mute_until) {
        const muteUntilMs = Number(cached.mute_until) * 1000;
        if (!isNaN(muteUntilMs) && muteUntilMs > 0) {
          // 转换为北京时间 (UTC+8)
          const date = new Date(muteUntilMs);
          mute_until_beijing = date.toLocaleString('zh-CN', {
            timeZone: 'Asia/Shanghai',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false
          }).replace(/\//g, '-');
        }
      }
      
      return {
        email: maskEmail(acc.email),
        status: status,
        isBanned: cached?.isBanned || false,
        mute_until: cached?.mute_until || null,
        mute_until_beijing: mute_until_beijing,
        error: cached?.error || null
      };
    });
    
    result.accounts.details = accountDetails;
  }
  
  return result;
}

app.get('/health', (req, res) => {
  res.json(getAccountHealthData(false));
});

app.get('/health/detail', (req, res) => {
  res.json(getAccountHealthData(true));
});

function generateUUID() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
    const r = Math.random() * 16 | 0;
    const v = c === 'x' ? r : (r & 0x3 | 0x8);
    return v.toString(16);
  });
}

function maskEmail(email) {
  if (!email || typeof email !== 'string') {
    return email;
  }
  
  const atIndex = email.indexOf('@');
  if (atIndex === -1) {
    // 不是email格式，原样返回
    return email;
  }
  
  let localPart = email.substring(0, atIndex);
  const domainPart = email.substring(atIndex + 1); // 去掉@符号
  
  // 处理本地部分
  let maskedLocal;
  if (localPart.length <= 2) {
    // 本地部分太短，只显示第一个字符
    maskedLocal = localPart.charAt(0) + '***';
  } else {
    // 显示前2个字符，中间用***
    maskedLocal = localPart.substring(0, 2) + '***';
  }
  
  // 处理域名部分
  let maskedDomain;
  const dotIndex = domainPart.indexOf('.');
  if (dotIndex === -1) {
    // 没有点，只显示第一个字符
    maskedDomain = domainPart.charAt(0) + '***';
  } else {
    const domainName = domainPart.substring(0, dotIndex);
    const tld = domainPart.substring(dotIndex);
    
    if (domainName.length <= 2) {
      // 域名太短，只显示第一个字符
      maskedDomain = domainName.charAt(0) + '***' + tld;
    } else {
      // 显示前2个字符，中间用***
      maskedDomain = domainName.substring(0, 2) + '***' + tld;
    }
  }
  
  return maskedLocal + '@' + maskedDomain;
}

async function checkUnbanAccounts() {
  logger.info('开始检查账号状态...');
  
  for (const acc of accounts) {
    const cached = getAuthByEmail(acc.email);
    
    if (cached?.isBanned) {
      // 处理已封禁的账号
      if (cached.mute_until) {
        const now = Date.now();
        const muteUntilMs = Number(cached.mute_until) * 1000; // 安全转换
        
        // 验证时间戳有效性
        if (!isNaN(muteUntilMs) && muteUntilMs > 0) {
          if (now > muteUntilMs) {
            logger.info(`账号 ${maskEmail(acc.email)} 可能已解封，尝试重新验证...`);
            
            // 尝试重新登录
            const result = await login(acc.email, acc.password);
            
            if (result.success) {
              // 登录成功，更新状态
              const authData = {
                email: acc.email,
                authorization: result.authorization,
                device_id: result.device_id,
                timestamp: Date.now(),
                failed: false,
                error: null,
                failure_type: null,
                isBanned: false,
                mute_until: null
              };
              updateAuthCache(authData);
              logger.info(`账号 ${maskEmail(acc.email)} 已成功解封并重新登录！`);
            } else {
              logger.warn(`账号 ${maskEmail(acc.email)} 尝试重新登录失败: ${result.error}`);
              // 保留失败状态
              const authData = {
                ...cached,
                timestamp: Date.now()
              };
              updateAuthCache(authData);
            }
          } else {
            // 还没到解封时间
            const remaining = Math.ceil((muteUntilMs - now) / 1000 / 60 / 60);
            logger.info(`账号 ${maskEmail(acc.email)} 还需 ${remaining} 小时解封`);
          }
        } else {
          logger.warn(`账号 ${maskEmail(acc.email)} 解封时间无效，视为永久封禁`);
        }
      } else {
        logger.warn(`账号 ${maskEmail(acc.email)} 无解封时间，视为永久封禁`);
      }
    } else if (cached?.failed && cached?.error === 'TOO_MANY_REQUESTS') {
      // 处理 TOO_MANY_REQUESTS 错误的账号
      logger.info(`账号 ${maskEmail(acc.email)} 之前请求过多，尝试重新登录...`);
      
      const result = await login(acc.email, acc.password);
      
      if (result.success) {
        // 登录成功，更新状态
        const authData = {
          email: acc.email,
          authorization: result.authorization,
          device_id: result.device_id,
          timestamp: Date.now(),
          failed: false,
          error: null,
          failure_type: null,
          isBanned: false,
          mute_until: null
        };
        updateAuthCache(authData);
        logger.info(`账号 ${maskEmail(acc.email)} 已成功重新登录！`);
      } else {
        logger.warn(`账号 ${maskEmail(acc.email)} 尝试重新登录失败: ${result.error}`);
        // 保留失败状态
        const authData = {
          ...cached,
          timestamp: Date.now(),
          error: result.error,
          failure_type: result.isBanned ? 'banned' : 'login_failed',
          isBanned: result.isBanned || false,
          mute_until: result.mute_until || null
        };
        updateAuthCache(authData);
      }
    } else if (cached?.authorization && !cached?.failed) {
      // 主动检查正常账号是否被封禁
      logger.debug(`检查正常账号 ${maskEmail(acc.email)} 状态...`);
      const bannedCheck = await checkAccountBanned(cached.authorization, acc.email);
      if (bannedCheck.banned) {
        const authData = {
          ...cached,
          timestamp: Date.now(),
          failed: true,
          error: '账号已被封禁',
          failure_type: 'banned',
          isBanned: true,
          mute_until: bannedCheck.muteUntil
        };
        updateAuthCache(authData);
        logger.warn(`检测到账号 ${maskEmail(acc.email)} 新被封禁！`);
      }
    }
  }
  
  logger.info('账号检查完成');
}

function startUnbanCheckTimer() {
  // 立即执行一次
  checkUnbanAccounts();
  
  // 每小时检查一次
  const ONE_HOUR = 60 * 60 * 1000;
  setInterval(() => {
    checkUnbanAccounts();
  }, ONE_HOUR);
  
  logger.info('定时任务已启动：每小时检查一次账号解封状态');
}

async function startServer() {
  loadModelConfig();
  loadApiKeys();
  await loadAccounts();
  
  logger.info('可用模型:', getAvailableModels());
  
  // 加载认证缓存，但不删除整个缓存文件
  loadAuthCache();
  
  // 删除配置中不存在的账号缓存
  const configuredEmails = new Set(accounts.map(a => a.email));
  const originalCacheSize = authCache.length;
  authCache = authCache.filter(cached => {
    if (configuredEmails.has(cached.email)) {
      return true;
    }
    logger.info(`删除不存在的账号缓存: ${maskEmail(cached.email)}`);
    return false;
  });
  
  if (authCache.length < originalCacheSize) {
    saveAuthCache();
    logger.info(`清理了 ${originalCacheSize - authCache.length} 个不存在的账号缓存`);
  }

  // 加载WASM模块
  await loadWasmModule();

  if (accounts.length === 0) {
    logger.warn('未配置账号，请设置环境变量 DEEPSEEK_ACCOUNTS');
    logger.warn('服务将启动，但请求会返回认证错误');
  } else {
    logger.info(`配置了 ${accounts.length} 个账号，正在检查缓存...`);

    // 尝试登录所有账号，更新状态
    for (const acc of accounts) {
      const cached = getAuthByEmail(acc.email);
      
      // 如果缓存中没有有效认证或已失败，尝试登录
      if (!cached?.authorization || cached?.failed) {
        logger.info(`验证账号: ${maskEmail(acc.email)}`);
        const result = await login(acc.email, acc.password);
        
        if (result.success) {
          const authData = {
            email: acc.email,
            authorization: result.authorization,
            device_id: result.device_id,
            timestamp: Date.now(),
            failed: false,
            error: null,
            failure_type: null,
            isBanned: false,
            mute_until: null
          };
          updateAuthCache(authData);
          logger.info(`账号 ${maskEmail(acc.email)} 验证成功!`);
        } else {
          const authData = {
            email: acc.email,
            authorization: result.authorization || null,
            device_id: result.device_id || null,
            timestamp: Date.now(),
            failed: true,
            error: result.error,
            failure_type: result.isBanned ? 'banned' : 'login_failed',
            isBanned: result.isBanned || false,
            mute_until: result.mute_until || null
          };
          updateAuthCache(authData);
          logger.warn(`账号 ${maskEmail(acc.email)} 验证失败: ${result.error}`);
        }
      } else if (cached?.authorization && !cached?.isBanned) {
        // 已有有效认证且未被封禁，跳过验证
        logger.info(`账号 ${maskEmail(acc.email)} 使用缓存，无需重新验证`);
      } else if (cached?.authorization && cached?.isBanned) {
        // 已有缓存但被封禁，检查是否已解封
        logger.info(`检查封禁账号 ${maskEmail(acc.email)} 是否已解封...`);
        const bannedCheck = await checkAccountBanned(cached.authorization, acc.email);
        if (!bannedCheck.banned) {
          // 已解封，更新状态
          const authData = {
            email: acc.email,
            authorization: cached.authorization,
            device_id: cached.device_id,
            timestamp: Date.now(),
            failed: false,
            error: null,
            failure_type: null,
            isBanned: false,
            mute_until: null
          };
          updateAuthCache(authData);
          logger.info(`账号 ${maskEmail(acc.email)} 已解封，标记为正常`);
        } else {
          // 仍然被封禁
          logger.warn(`账号 ${maskEmail(acc.email)} 仍然被封禁`);
        }
      }
    }

    // 显示所有账号状态
    logger.info('账号状态:');
    let successCount = 0;
    accounts.forEach((a, i) => {
      const cached = getAuthByEmail(a.email);
      if (cached?.failed) {
        logger.info(`  ${i + 1}. ${maskEmail(a.email)} - ❌ 失败: ${cached.error}`);
      } else if (cached?.authorization) {
        logger.info(`  ${i + 1}. ${maskEmail(a.email)} - ✓ 正常`);
        successCount++;
      } else {
        logger.info(`  ${i + 1}. ${maskEmail(a.email)} - ? 未验证`);
      }
    });

    if (successCount === 0) {
      logger.warn('所有账号认证失败，请求时将尝试重新认证');
    } else {
      logger.info(`共 ${successCount}/${accounts.length} 个账号可用`);
    }
  }

  app.listen(PORT, () => {
    logger.info(`DeepSeek to OpenAI API server running on port ${PORT}`);
    logger.info(`Chat: http://localhost:${PORT}/v1/chat/completions`);
    logger.info(`Models: http://localhost:${PORT}/v1/models`);
    logger.info(`Health: http://localhost:${PORT}/health`);
    
    // 启动定时任务检查账号解封
    startUnbanCheckTimer();
  });
}

startServer();
