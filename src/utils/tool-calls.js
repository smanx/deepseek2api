'use strict';

const { logger } = require('./logger');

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

let toolCallMode = 0;
let toolCallConfig = null;

function initToolCallMode(mode) {
  toolCallMode = parseInt(mode || '0', 10);
  toolCallConfig = TOOL_CALL_PRESETS[toolCallMode];
  
  if (toolCallConfig !== null && toolCallMode > 0) {
    logger.info(`工具调用已启用: ${toolCallConfig.name} (风险等级: ${toolCallConfig.riskLevel})`);
    if (toolCallConfig.riskLevel === 'high') {
      logger.warn('⚠️ 警告: DSML格式可能导致账号被封禁，请谨慎使用！');
    }
  }
  
  return { mode: toolCallMode, config: toolCallConfig };
}

function isToolCallEnabled() {
  return toolCallConfig !== null && toolCallMode > 0;
}

function getToolCallMode() {
  return toolCallMode;
}

function getToolCallConfig() {
  return toolCallConfig;
}

function buildToolCallInstruction(tools) {
  if (!isToolCallEnabled() || !tools || !Array.isArray(tools) || tools.length === 0) {
    return '';
  }
  
  const toolNames = tools.map(t => {
    if (typeof t === 'string') return t;
    return t.function?.name || t.name || '';
  }).filter(Boolean);
  
  if (toolNames.length === 0) {
    return '';
  }
  
  let instruction = toolCallConfig.instruction;
  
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
  if (!isToolCallEnabled()) {
    return null;
  }
  
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }
  
  let parsed = null;
  
  if (toolCallMode === 1) {
    parsed = parseXMLToolCalls(trimmed);
  } else if (toolCallMode === 2) {
    parsed = parseJSONToolCalls(trimmed);
  } else if (toolCallMode === 3) {
    parsed = parseFunctionCallToolCalls(trimmed);
  } else if (toolCallMode === 4) {
    parsed = parseDSMLToolCalls(trimmed);
  }
  
  if (parsed && parsed.length > 0) {
    logger.debug(`解析到 ${parsed.length} 个工具调用`);
    return parsed;
  }
  
  return null;
}

function parseJSONObject(text, startIdx) {
  let depth = 0;
  let inString = false;
  let escape = false;
  let endIdx = -1;
  
  for (let i = startIdx; i < text.length; i++) {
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
    
    if (inString) continue;
    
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
    return null;
  }
  
  return {
    json: text.substring(startIdx, endIdx + 1),
    endIdx
  };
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
  
  const result = parseJSONObject(text, startIdx);
  if (!result) {
    logger.debug('JSON工具调用解析失败：未找到匹配的结束括号');
    return [];
  }
  
  try {
    const parsed = JSON.parse(result.json);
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
    
    const result = parseJSONObject(text, startIndex);
    if (!result) {
      logger.debug(`函数声明工具调用解析失败：未找到匹配的结束括号`);
      continue;
    }
    
    let params = {};
    try {
      params = JSON.parse(result.json);
    } catch (e) {
      logger.debug(`函数声明工具调用参数JSON解析失败: ${e.message}`);
    }
    
    toolCalls.push({ name, arguments: params });
  }
  
  return toolCalls;
}

function parseDSMLToolCalls(text) {
  const toolCalls = [];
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
  
  if (toolCallMode === 1) {
    return `<|tool_results|>
<|tool_result| tool_call_id="${toolCallId}" tool_name="${toolName}">
<|content|><![CDATA[${cdataContent}]]><|end|>
</|tool_result|>
</|tool_results|>`;
  } else if (toolCallMode === 2) {
    return `<tool_results>
<tool_result tool_call_id="${toolCallId}" tool_name="${toolName}">
<content><![CDATA[${cdataContent}]]></content>
</tool_result>
</tool_results>`;
  } else if (toolCallMode === 3) {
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
  if (!isToolCallEnabled() || !customTools || customTools.length === 0) {
    return messages;
  }
  
  const toolCallInstruction = buildToolCallInstruction(customTools);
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

module.exports = {
  TOOL_CALL_PRESETS,
  initToolCallMode,
  isToolCallEnabled,
  getToolCallMode,
  getToolCallConfig,
  buildToolCallInstruction,
  parseToolCallsFromResponse,
  formatToolResultForPrompt,
  processMessagesWithToolCalls,
  injectToolCallInstruction,
  parseJSONObject
};
