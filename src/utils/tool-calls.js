'use strict';

const { logger } = require('./logger');

const FULLWIDTH_LT = '\u3008';
const FULLWIDTH_GT = '\u3009';
const FULLWIDTH_DASH = '\uFF0D';
const FULLWIDTH_UNDERSCORE = '\uFF3F';
const FULLWIDTH_QUOTE = '\u201C';
const FULLWIDTH_QUOTE_ALT = '\u201D';
const FULLWIDTH_SQUOTE = '\u2018';
const FULLWIDTH_SQUOTE_ALT = '\u2019';

const TOOL_MARKUP_NAMES = [
  { raw: 'tool_calls', canonical: 'tool_calls', dsmlOnly: false },
  { raw: 'tool-calls', canonical: 'tool_calls', dsmlOnly: true },
  { raw: 'toolcalls', canonical: 'tool_calls', dsmlOnly: true },
  { raw: 'invoke', canonical: 'invoke', dsmlOnly: false },
  { raw: 'parameter', canonical: 'parameter', dsmlOnly: false },
  { raw: 'param', canonical: 'parameter', dsmlOnly: false }
];

const CDATA_CLOSE_VARIANTS = [']]>', ']]\uFF1E', ']]\u3009'];

const PRESERVE_STRING_PARAMS = new Set([
  'content', 'file_content', 'text', 'prompt', 'query', 
  'command', 'cmd', 'script', 'code', 'old_string', 
  'new_string', 'pattern', 'path', 'file_path'
]);

const TOOL_CALL_PRESETS = [
  null,
  {
    name: '简化XML格式',
    description: '使用简化的XML标记，格式更简洁',
    riskLevel: 'medium',
    instruction: `TOOL CALL FORMAT — FOLLOW EXACTLY:

<tool_calls>
  <invoke name="TOOL_NAME">
    <parameter name="PARAM_NAME">VALUE</parameter>
  </invoke>
</tool_calls>

RULES:
1) Use the <tool_calls> XML wrapper format.
2) Put one or more <invoke> entries under <tool_calls>.
3) Put the tool name in the invoke name attribute.
4) Use <parameter name="..."> for each argument.
5) All string values should use CDATA when they may contain special characters.
6) Do NOT wrap XML in markdown fences.
7) Do NOT output explanations or internal monologue.
8) The ONLY valid way to use tools is the <tool_calls>...</tool_calls> block at the end of your response.

Example:
<tool_calls>
  <invoke name="search_web">
    <parameter name="query"><![CDATA[最新新闻]]></parameter>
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

function normalizeFullwidthASCII(r) {
  if (r === FULLWIDTH_LT) return '<';
  if (r === FULLWIDTH_GT) return '>';
  if (r === FULLWIDTH_QUOTE || r === FULLWIDTH_QUOTE_ALT) return '"';
  if (r === FULLWIDTH_SQUOTE || r === FULLWIDTH_SQUOTE_ALT) return "'";
  
  const code = r.charCodeAt(0);
  if (code >= 0xFF01 && code <= 0xFF5E) {
    return String.fromCharCode(code - 0xFEE0);
  }
  return r;
}

function asciiLower(c) {
  if (c >= 'A' && c <= 'Z') {
    return String.fromCharCode(c.charCodeAt(0) + 32);
  }
  return c;
}

function matchASCIIPrefixFold(text, start, prefix) {
  let idx = start;
  for (let j = 0; j < prefix.length; j++) {
    if (idx >= text.length) return { matched: false, end: start };
    const ch = normalizeFullwidthASCII(text[idx]);
    if (asciiLower(ch) !== asciiLower(prefix[j])) {
      return { matched: false, end: start };
    }
    idx++;
  }
  return { matched: true, end: idx };
}

function hasASCIIPrefixFold(text, start, prefix) {
  return matchASCIIPrefixFold(text, start, prefix).matched;
}

function findXMLTagEnd(text, from) {
  let quote = null;
  for (let i = from; i < text.length; i++) {
    const ch = normalizeFullwidthASCII(text[i]);
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function hasXMLTagBoundary(text, idx) {
  if (idx >= text.length) return true;
  const ch = text[idx];
  if ([' ', '\t', '\n', '\r', '>', '/'].includes(ch)) return true;
  return normalizeFullwidthASCII(ch) === '>';
}

function isToolMarkupSeparator(r) {
  const ch = normalizeFullwidthASCII(r);
  if (!ch || ['<', '>', '/', '=', '"', "'"].includes(ch)) return false;
  if ([' ', '\t', '\n', '\r'].includes(ch)) return false;
  if (['▁'].includes(r)) return false;
  if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9')) return false;
  return true;
}

function consumeToolMarkupSeparator(text, idx) {
  while (idx < text.length) {
    const r = text[idx];
    if (isToolMarkupSeparator(r)) {
      return { found: true, next: idx + 1 };
    }
    break;
  }
  return { found: false, next: idx };
}

function consumeToolKeyword(text, idx, keyword) {
  let next = idx;
  for (let i = 0; i < keyword.length; i++) {
    if (next >= text.length) return { found: false, next: idx };
    const target = asciiLower(keyword[i]);
    const ch = normalizeFullwidthASCII(text[next]);
    if (asciiLower(ch) !== target) return { found: false, next: idx };
    next++;
  }
  return { found: true, next };
}

function matchToolMarkupName(text, start, dsmlLike) {
  for (const name of TOOL_MARKUP_NAMES) {
    if (name.dsmlOnly && !dsmlLike) continue;
    const result = consumeToolKeyword(text, start, name.raw);
    if (result.found) {
      return { name: name.canonical, length: result.next - start };
    }
  }
  return { name: '', length: 0 };
}

function consumeToolMarkupNamePrefix(text, idx) {
  let dsmlLike = false;
  while (true) {
    const beforeIdx = idx;
    const sepResult = consumeToolMarkupSeparator(text, idx);
    if (sepResult.found) {
      idx = sepResult.next;
      dsmlLike = true;
      continue;
    }
    const dsmlResult = consumeToolKeyword(text, idx, 'dsml');
    if (dsmlResult.found) {
      idx = dsmlResult.next;
      dsmlLike = true;
      const nextSep = consumeToolMarkupSeparator(text, idx);
      if (nextSep.found) {
        idx = nextSep.next;
      }
      continue;
    }
    break;
  }
  return { next: idx, dsmlLike };
}

function scanToolMarkupTagAt(text, start) {
  let i = start;
  
  while (i < text.length && text[i] === '<') {
    i++;
  }
  
  if (i === start) return null;
  
  let closing = false;
  if (i < text.length && (text[i] === '/' || normalizeFullwidthASCII(text[i]) === '/')) {
    closing = true;
    i++;
  }
  
  const prefixStart = i;
  const prefixResult = consumeToolMarkupNamePrefix(text, i);
  i = prefixResult.next;
  const dsmlLike = prefixResult.dsmlLike;
  
  const nameResult = matchToolMarkupName(text, i, dsmlLike);
  if (!nameResult.name) {
    return null;
  }
  
  const nameEnd = i + nameResult.length;
  
  if (!hasXMLTagBoundary(text, nameEnd)) {
    return null;
  }
  
  const end = findXMLTagEnd(text, nameEnd);
  if (end < 0) return null;
  
  const tagContent = text.slice(start, end + 1);
  const selfClosing = tagContent.trim().endsWith('/');
  
  return {
    start,
    end,
    nameStart: i,
    nameEnd,
    name: nameResult.name,
    closing,
    selfClosing,
    dsmlLike
  };
}

function findToolMarkupTagOutsideIgnored(text, start) {
  for (let i = start; i < text.length; i++) {
    const tag = scanToolMarkupTagAt(text, i);
    if (tag) return tag;
  }
  return null;
}

function findMatchingToolMarkupClose(text, openTag) {
  let depth = 1;
  for (let pos = openTag.end + 1; pos < text.length; ) {
    const tag = findToolMarkupTagOutsideIgnored(text, pos);
    if (!tag) return null;
    
    if (tag.name !== openTag.name) {
      pos = tag.end + 1;
      continue;
    }
    
    if (tag.closing) {
      depth--;
      if (depth === 0) return tag;
    } else if (!tag.selfClosing) {
      depth++;
    }
    pos = tag.end + 1;
  }
  return null;
}

function findXMLElementBlocks(text, tag) {
  const blocks = [];
  let pos = 0;
  
  while (pos < text.length) {
    const start = text.toLowerCase().indexOf('<' + tag, pos);
    if (start < 0) break;
    
    const tagEnd = findXMLTagEnd(text, start + tag.length + 1);
    if (tagEnd < 0) break;
    
    const bodyStart = tagEnd + 1;
    const closeTag = '</' + tag;
    let depth = 1;
    let closeStart = -1;
    let closeEnd = -1;
    
    for (let i = bodyStart; i < text.length; ) {
      const nextOpen = text.toLowerCase().indexOf('<' + tag, i);
      const nextClose = text.toLowerCase().indexOf(closeTag, i);
      
      if (nextClose < 0) break;
      
      if (nextOpen >= 0 && nextOpen < nextClose) {
        depth++;
        i = nextOpen + 1;
      } else {
        depth--;
        if (depth === 0) {
          closeStart = nextClose;
          const gtIdx = text.indexOf('>', nextClose + closeTag.length);
          if (gtIdx >= 0) {
            closeEnd = gtIdx;
          }
          break;
        }
        i = nextClose + 1;
      }
    }
    
    if (closeEnd >= 0) {
      const attrsStart = start + 1 + tag.length;
      const attrs = text.slice(attrsStart, tagEnd);
      blocks.push({
        attrs,
        body: text.slice(bodyStart, closeStart),
        start,
        end: closeEnd
      });
      pos = closeEnd + 1;
    } else {
      pos = tagEnd + 1;
    }
  }
  
  return blocks;
}

function parseXMLTagAttributes(raw) {
  const attrs = {};
  const pattern = /\b([a-z0-9_:-]+)\s*=\s*("([^"]*)"|'([^']*)')/gi;
  let match;
  
  while ((match = pattern.exec(raw)) !== null) {
    const key = match[1].toLowerCase();
    const value = match[3] || match[4] || '';
    attrs[key] = value;
  }
  
  return attrs;
}

function extractStandaloneCDATA(text) {
  const trimmed = text.trim();
  for (const open of ['<![CDATA[', '<\uFF01CDATA[']) {
    if (trimmed.startsWith(open)) {
      for (const close of CDATA_CLOSE_VARIANTS) {
        if (trimmed.endsWith(close)) {
          return {
            value: trimmed.slice(open.length, -close.length),
            found: true
          };
        }
      }
    }
  }
  return { value: text, found: false };
}

function parseJSONLiteralValue(text) {
  const trimmed = text.trim();
  if (!trimmed) return { parsed: null, found: false };
  
  try {
    return { parsed: JSON.parse(trimmed), found: true };
  } catch {
    return { parsed: null, found: false };
  }
}

function parseLooseJSONArrayValue(text, paramName) {
  const trimmed = text.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) {
    return { parsed: null, found: false };
  }
  
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return { parsed, found: true };
    }
  } catch {
    // Try to fix common issues
  }
  return { parsed: null, found: false };
}

function parseInvokeParameterValue(paramName, raw) {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  
  const cdataResult = extractStandaloneCDATA(trimmed);
  if (cdataResult.found) {
    const value = cdataResult.value;
    
    if (!PRESERVE_STRING_PARAMS.has(paramName.toLowerCase())) {
      const jsonResult = parseJSONLiteralValue(value);
      if (jsonResult.found) return jsonResult.parsed;
      
      const arrayResult = parseLooseJSONArrayValue(value, paramName);
      if (arrayResult.found) return arrayResult.parsed;
    }
    
    return value;
  }
  
  const decoded = trimmed
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
  
  if (decoded.includes('<') && decoded.includes('>')) {
    const xmlResult = parseXMLFragmentValue(decoded);
    if (xmlResult.found) {
      return xmlResult.parsed;
    }
  }
  
  const jsonResult = parseJSONLiteralValue(decoded);
  if (jsonResult.found) return jsonResult.parsed;
  
  return decoded;
}

function parseXMLFragmentValue(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return { parsed: '', found: true };
  
  try {
    const wrapped = '<root>' + trimmed + '</root>';
    const result = parseXMLToValue(wrapped);
    if (result.found) {
      return { parsed: result.parsed, found: true };
    }
  } catch {
    // Ignore parse errors
  }
  
  return { parsed: null, found: false };
}

function parseXMLToValue(xml) {
  const children = {};
  let text = '';
  let hasChild = false;
  
  const tagPattern = /<([a-z0-9_:-]+)([^>]*)>([\s\S]*?)<\/\1>/gi;
  let match;
  let lastIndex = 0;
  
  while ((match = tagPattern.exec(xml)) !== null) {
    const beforeText = xml.slice(lastIndex, match.index);
    if (beforeText.trim()) {
      text += beforeText;
    }
    
    hasChild = true;
    const tagName = match[1];
    const tagBody = match[3];
    
    const childResult = parseXMLToValue(tagBody);
    const childValue = childResult.found ? childResult.parsed : tagBody;
    
    if (children[tagName]) {
      if (Array.isArray(children[tagName])) {
        children[tagName].push(childValue);
      } else {
        children[tagName] = [children[tagName], childValue];
      }
    } else {
      children[tagName] = childValue;
    }
    
    lastIndex = match.index + match[0].length;
  }
  
  const remainingText = xml.slice(lastIndex);
  if (remainingText.trim()) {
    text += remainingText;
  }
  
  if (!hasChild) {
    const jsonResult = parseJSONLiteralValue(text);
    if (jsonResult.found) return { parsed: jsonResult.parsed, found: true };
    return { parsed: text, found: true };
  }
  
  if (text.trim()) {
    children['_text'] = text;
  }
  
  if (Object.keys(children).length === 1 && children['item']) {
    if (Array.isArray(children['item'])) {
      return { parsed: children['item'], found: true };
    }
    return { parsed: [children['item']], found: true };
  }
  
  return { parsed: children, found: true };
}

function appendMarkupValue(input, name, value) {
  if (input[name] !== undefined) {
    if (Array.isArray(input[name])) {
      input[name].push(value);
    } else {
      input[name] = [input[name], value];
    }
  } else {
    input[name] = value;
  }
}

function parseSingleXMLToolCall(block) {
  const attrs = parseXMLTagAttributes(block.attrs);
  const name = (attrs['name'] || '').trim();
  if (!name) return null;
  
  const inner = block.body.trim();
  
  if (inner.startsWith('{')) {
    try {
      const payload = JSON.parse(inner);
      const input = payload.input || payload.parameters || {};
      return { name, input };
    } catch {
      // Fall through to XML parsing
    }
  }
  
  const input = {};
  const paramBlocks = findXMLElementBlocks(inner, 'parameter');
  
  for (const paramBlock of paramBlocks) {
    const paramAttrs = parseXMLTagAttributes(paramBlock.attrs);
    const paramName = (paramAttrs['name'] || '').trim();
    if (!paramName) continue;
    
    const value = parseInvokeParameterValue(paramName, paramBlock.body);
    appendMarkupValue(input, paramName, value);
  }
  
  return { name, input };
}

function repairMissingXMLToolCallsWrapper(text) {
  const openPattern = /<tool_calls[\s>]/i;
  if (openPattern.test(text)) return text;
  
  const invokePattern = /<invoke[\s>]/i;
  const invokeMatch = text.match(invokePattern);
  if (!invokeMatch) return text;
  
  const closePattern = /<\/tool_calls>/i;
  const closeMatch = text.match(closePattern);
  if (!closeMatch) return text;
  
  const invokeIdx = invokeMatch.index;
  const closeIdx = closeMatch.index;
  
  if (invokeIdx >= closeIdx) return text;
  
  return text.slice(0, invokeIdx) + 
         '<tool_calls>' + 
         text.slice(invokeIdx, closeIdx) + 
         '</tool_calls>' + 
         text.slice(closeIdx + '</tool_calls>'.length);
}

function parseXMLToolCalls(text) {
  const toolCalls = [];
  
  let normalized = text;
  
  const wrappers = findXMLElementBlocks(normalized, 'tool_calls');
  
  if (wrappers.length === 0) {
    const repaired = repairMissingXMLToolCallsWrapper(normalized);
    if (repaired !== normalized) {
      const repairedWrappers = findXMLElementBlocks(repaired, 'tool_calls');
      if (repairedWrappers.length > 0) {
        for (const wrapper of repairedWrappers) {
          const invokeBlocks = findXMLElementBlocks(wrapper.body, 'invoke');
          for (const block of invokeBlocks) {
            const call = parseSingleXMLToolCall(block);
            if (call) {
              toolCalls.push({ name: call.name, arguments: call.input });
            }
          }
        }
        return toolCalls;
      }
    }
  }
  
  for (const wrapper of wrappers) {
    const invokeBlocks = findXMLElementBlocks(wrapper.body, 'invoke');
    for (const block of invokeBlocks) {
      const call = parseSingleXMLToolCall(block);
      if (call) {
        toolCalls.push({ name: call.name, arguments: call.input });
      }
    }
  }
  
  if (toolCalls.length === 0) {
    const invokeBlocks = findXMLElementBlocks(normalized, 'invoke');
    for (const block of invokeBlocks) {
      const call = parseSingleXMLToolCall(block);
      if (call) {
        toolCalls.push({ name: call.name, arguments: call.input });
      }
    }
  }
  
  return toolCalls;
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
    const paramPattern = /<\|DSML\|parameter\s+name=["']([^"']+)["']\s*>([\s\S]*?)<\/\|DSML\|parameter\>/gi;
    let paramMatch;
    
    while ((paramMatch = paramPattern.exec(paramsText)) !== null) {
      const paramName = paramMatch[1];
      let value = paramMatch[2].trim();
      
      const cdataResult = extractStandaloneCDATA(value);
      if (cdataResult.found) {
        value = cdataResult.value;
      }
      
      const jsonResult = parseJSONLiteralValue(value);
      if (jsonResult.found) {
        value = jsonResult.parsed;
      }
      
      params[paramName] = value;
    }
    
    toolCalls.push({ name, arguments: params });
  }
  
  return toolCalls;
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
    return `<tool_results>
<tool_result tool_call_id="${toolCallId}" tool_name="${toolName}">
<content><![CDATA[${cdataContent}]]></content>
</tool_result>
</tool_results>`;
  } else if (toolCallMode === 2) {
    return `{"tool_result":{"tool_call_id":"${toolCallId}","tool_name":"${toolName}","content":${JSON.stringify(formattedResult)}}}`;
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
  parseJSONObject,
  parseXMLToolCalls,
  parseJSONToolCalls,
  parseFunctionCallToolCalls,
  parseDSMLToolCalls,
  findToolMarkupTagOutsideIgnored,
  findMatchingToolMarkupClose,
  findXMLElementBlocks,
  parseXMLTagAttributes,
  repairMissingXMLToolCallsWrapper,
  normalizeFullwidthASCII,
  extractStandaloneCDATA,
  parseJSONLiteralValue,
  parseInvokeParameterValue
};
