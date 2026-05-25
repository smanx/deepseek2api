'use strict';

const { logger } = require('./logger');

const FULLWIDTH_LT_VARIANTS = ['<', '＜', '﹤', '〈'];
const FULLWIDTH_GT_VARIANTS = ['>', '＞', '﹥', '〉'];
const FULLWIDTH_QUOTE_VARIANTS = ['"', '＂', '“', '”', '„', '‟'];
const FULLWIDTH_SQUOTE_VARIANTS = ["'", '\uFF07', '\u2018', '\u2019'];
const FULLWIDTH_DASH_VARIANTS = ['-', '‐', '‑', '‒', '–', '—', '―', '−', '﹣', '－'];
const FULLWIDTH_UNDERSCORE_VARIANTS = ['_', '＿', '﹍', '﹎', '﹏'];
const FULLWIDTH_SLASH_VARIANTS = ['/', '／', '∕', '⁄', '⧸'];
const FULLWIDTH_EQUALS_VARIANTS = ['=', '＝', '﹦', '꞊'];
const FULLWIDTH_PIPE_VARIANTS = ['|', '│', '∣', '❘', 'ǀ', '￨'];

const UNICODE_FOLD_MAP = new Map([
  ['а', 'a'], ['А', 'a'], ['Α', 'a'], ['α', 'a'],
  ['с', 'c'], ['С', 'c'], ['ϲ', 'c'], ['Ϲ', 'c'],
  ['ԁ', 'd'], ['ⅾ', 'd'],
  ['е', 'e'], ['Е', 'e'], ['Ε', 'e'], ['ε', 'e'],
  ['і', 'i'], ['І', 'i'], ['Ι', 'i'], ['ι', 'i'], ['ı', 'i'],
  ['к', 'k'], ['К', 'k'], ['Κ', 'k'], ['κ', 'k'],
  ['ⅼ', 'l'],
  ['м', 'm'], ['М', 'm'], ['Μ', 'm'], ['μ', 'm'],
  ['ո', 'n'],
  ['о', 'o'], ['О', 'o'], ['Ο', 'o'], ['ο', 'o'],
  ['р', 'p'], ['Р', 'p'], ['Ρ', 'p'], ['ρ', 'p'],
  ['ѕ', 's'], ['Ѕ', 's'],
  ['т', 't'], ['Т', 't'], ['Τ', 't'], ['τ', 't'],
  ['ν', 'v'], ['Ν', 'v'], ['ѵ', 'v'], ['ⅴ', 'v'],
]);

const TOOL_MARKUP_NAMES = [
  { raw: 'tool_calls', canonical: 'tool_calls', dsmlOnly: false },
  { raw: 'tool-calls', canonical: 'tool_calls', dsmlOnly: true },
  { raw: 'toolcalls', canonical: 'tool_calls', dsmlOnly: true },
  { raw: 'invoke', canonical: 'invoke', dsmlOnly: false },
  { raw: 'parameter', canonical: 'parameter', dsmlOnly: false },
  { raw: 'param', canonical: 'parameter', dsmlOnly: false }
];

const CDATA_CLOSE_VARIANTS = [']]>', ']]＞', ']]〉'];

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
  if (FULLWIDTH_LT_VARIANTS.includes(r)) return '<';
  if (FULLWIDTH_GT_VARIANTS.includes(r)) return '>';
  if (FULLWIDTH_QUOTE_VARIANTS.includes(r)) return '"';
  if (FULLWIDTH_SQUOTE_VARIANTS.includes(r)) return "'";
  if (FULLWIDTH_DASH_VARIANTS.includes(r)) return '-';
  if (FULLWIDTH_UNDERSCORE_VARIANTS.includes(r)) return '_';
  if (FULLWIDTH_SLASH_VARIANTS.includes(r)) return '/';
  if (FULLWIDTH_EQUALS_VARIANTS.includes(r)) return '=';
  if (FULLWIDTH_PIPE_VARIANTS.includes(r)) return '|';
  
  const code = r.charCodeAt(0);
  if (code >= 0xFF01 && code <= 0xFF5E) {
    return String.fromCharCode(code - 0xFEE0);
  }
  return r;
}

function foldUnicodeRune(r) {
  const folded = UNICODE_FOLD_MAP.get(r);
  if (folded) return folded;
  
  const normalized = normalizeFullwidthASCII(r);
  if (normalized >= 'A' && normalized <= 'Z') {
    return String.fromCharCode(normalized.charCodeAt(0) + 32);
  }
  if (normalized >= 'a' && normalized <= 'z') {
    return normalized;
  }
  return null;
}

function isIgnorableRune(r) {
  const category = getUnicodeCategory(r);
  if (category === 'Cf') return true;
  if (category === 'Cc' && !isSpaceRune(r)) return true;
  return false;
}

function getUnicodeCategory(r) {
  const code = r.charCodeAt(0);
  if (code >= 0x200B && code <= 0x200F) return 'Cf';
  if (code >= 0x202A && code <= 0x202E) return 'Cf';
  if (code >= 0x2060 && code <= 0x206F) return 'Cf';
  if (code >= 0xFE00 && code <= 0xFE0F) return 'Cf';
  if (code >= 0xE0100 && code <= 0xE01EF) return 'Cf';
  if (code >= 0x00 && code <= 0x1F && code !== 0x09 && code !== 0x0A && code !== 0x0D) return 'Cc';
  if (code >= 0x7F && code <= 0x9F) return 'Cc';
  return '';
}

function isSpaceRune(r) {
  const code = r.charCodeAt(0);
  if (code === 0x09 || code === 0x0A || code === 0x0D || code === 0x20) return true;
  if (code === 0x0B || code === 0x0C || code === 0x85) return true;
  if (code >= 0x2000 && code <= 0x200A) return true;
  if (code === 0x2028 || code === 0x2029 || code === 0x202F) return true;
  if (code === 0x205F || code === 0x3000) return true;
  return false;
}

function skipIgnorables(text, idx) {
  while (idx < text.length) {
    const r = text[idx];
    if (!isIgnorableRune(r)) break;
    idx++;
  }
  return idx;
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
    idx = skipIgnorables(text, idx);
    if (idx >= text.length) return { matched: false, end: start };
    
    const target = asciiLower(prefix[j]);
    let ch = normalizeFullwidthASCII(text[idx]);
    
    if (target === '_' || target === '-' || target === '|' || target === '/') {
      if (ch !== target) {
        const folded = foldUnicodeRune(text[idx]);
        if (folded !== target) {
          return { matched: false, end: start };
        }
      }
      idx++;
      continue;
    }
    
    const folded = foldUnicodeRune(text[idx]);
    if (folded && folded === target) {
      idx++;
      continue;
    }
    
    if (asciiLower(ch) !== target) {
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
  if (!ch || ['<', '>', '/', '=', '"', "'", '['].includes(ch)) return false;
  if ([' ', '\t', '\n', '\r'].includes(ch)) return false;
  if (['▁'].includes(r)) return false;
  if (isSpaceRune(r)) return false;
  if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9')) return false;
  return true;
}

function consumeToolMarkupSeparator(text, idx) {
  idx = skipIgnorables(text, idx);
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
    next = skipIgnorables(text, next);
    if (next >= text.length) return { found: false, next: idx };
    
    const target = asciiLower(keyword[i]);
    
    if (target === '_') {
      if (FULLWIDTH_UNDERSCORE_VARIANTS.includes(text[next])) {
        next++;
        continue;
      }
      return { found: false, next: idx };
    }
    
    if (target === '-') {
      if (FULLWIDTH_DASH_VARIANTS.includes(text[next])) {
        next++;
        continue;
      }
      return { found: false, next: idx };
    }
    
    const folded = foldUnicodeRune(text[next]);
    if (folded && folded === target) {
      next++;
      continue;
    }
    
    const ch = normalizeFullwidthASCII(text[next]);
    if (asciiLower(ch) !== target) {
      return { found: false, next: idx };
    }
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
    idx = skipIgnorables(text, idx);
    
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
      
      if (FULLWIDTH_DASH_VARIANTS.includes(text[idx])) {
        idx++;
      } else if (FULLWIDTH_UNDERSCORE_VARIANTS.includes(text[idx])) {
        idx++;
      }
      continue;
    }
    
    const arbitraryResult = consumeArbitraryToolMarkupNamePrefix(text, idx);
    if (arbitraryResult.found) {
      idx = arbitraryResult.next;
      dsmlLike = true;
      continue;
    }
    
    break;
  }
  return { next: idx, dsmlLike };
}

function consumeArbitraryToolMarkupNamePrefix(text, idx) {
  let j = idx;
  let segmentCount = 0;
  
  while (j < text.length) {
    const ch = normalizeFullwidthASCII(text[j]);
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9')) {
      j++;
      segmentCount++;
    } else {
      break;
    }
  }
  
  if (segmentCount === 0) {
    return { found: false, next: idx };
  }
  
  while (j < text.length && [' ', '\t', '\n', '\r'].includes(text[j])) {
    j++;
  }
  
  const sepResult = consumeToolMarkupSeparator(text, j);
  if (!sepResult.found) {
    const ch = normalizeFullwidthASCII(text[j]);
    if (ch !== '_' && ch !== '-') {
      return { found: false, next: idx };
    }
    j++;
  } else {
    j = sepResult.next;
  }
  
  while (j < text.length && [' ', '\t', '\n', '\r'].includes(text[j])) {
    j++;
  }
  
  if (!hasToolMarkupNamePrefix(text, j)) {
    return { found: false, next: idx };
  }
  
  return { found: true, next: j };
}

function hasToolMarkupNamePrefix(text, start) {
  for (const name of TOOL_MARKUP_NAMES) {
    if (hasASCIIPrefixFold(text, start, name.raw)) {
      return true;
    }
    if (hasASCIIPartialPrefixFold(text, start, name.raw)) {
      return true;
    }
  }
  return false;
}

function hasASCIIPartialPrefixFold(text, start, prefix) {
  if (start < 0 || start >= text.length) return false;
  
  let idx = start;
  let matched = 0;
  
  while (matched < prefix.length && idx < text.length) {
    const ch = normalizeFullwidthASCII(text[idx]);
    if (asciiLower(ch) !== asciiLower(prefix[matched])) {
      return false;
    }
    idx++;
    matched++;
  }
  
  return matched > 0 && matched < prefix.length && idx === text.length;
}

function scanToolMarkupTagAt(text, start) {
  let i = start;
  
  while (i < text.length && FULLWIDTH_LT_VARIANTS.includes(text[i])) {
    i++;
  }
  
  if (i === start) return null;
  
  let closing = false;
  if (i < text.length && FULLWIDTH_SLASH_VARIANTS.includes(text[i])) {
    closing = true;
    i++;
  }
  
  const prefixStart = i;
  const prefixResult = consumeToolMarkupNamePrefix(text, i);
  i = prefixResult.next;
  const dsmlLike = prefixResult.dsmlLike;
  
  const nameResult = matchToolMarkupName(text, i, dsmlLike);
  if (!nameResult.name) {
    const fallbackResult = matchToolMarkupNameAfterArbitraryPrefix(text, prefixStart);
    if (fallbackResult.found) {
      if (!closing && toolMarkupPrefixContainsSlash(text.slice(prefixStart, fallbackResult.start))) {
        closing = true;
      }
      return {
        start,
        end: fallbackResult.end,
        nameStart: fallbackResult.start,
        nameEnd: fallbackResult.start + fallbackResult.length,
        name: fallbackResult.name,
        closing,
        selfClosing: false,
        dsmlLike: true
      };
    }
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

function matchToolMarkupNameAfterArbitraryPrefix(text, start) {
  for (let idx = start; idx < text.length; ) {
    if (isToolMarkupTagTerminator(text, idx)) {
      return { found: false };
    }
    
    for (const name of TOOL_MARKUP_NAMES) {
      const result = consumeToolKeyword(text, idx, name.raw);
      if (result.found) {
        if (!toolMarkupPrefixAllowsLocalNameAt(text, start, idx)) {
          continue;
        }
        const end = findXMLTagEnd(text, result.next);
        return {
          found: true,
          name: name.canonical,
          start: idx,
          length: result.next - idx,
          end: end >= 0 ? end : text.length - 1
        };
      }
    }
    
    idx++;
  }
  return { found: false };
}

function toolMarkupPrefixContainsSlash(prefix) {
  for (const ch of prefix) {
    if (FULLWIDTH_SLASH_VARIANTS.includes(ch)) return true;
  }
  return false;
}

function toolMarkupPrefixAllowsLocalNameAt(text, start, localStart) {
  if (start < 0 || localStart <= start || localStart > text.length) return false;
  
  const prefix = text.slice(start, localStart);
  if (toolMarkupPrefixAllowsLocalName(prefix)) return true;
  
  if (['=', '"', "'"].some(c => prefix.includes(c))) return false;
  
  return true;
}

function toolMarkupPrefixAllowsLocalName(prefix) {
  if (!prefix) return false;
  
  const normalized = prefix.split('').map(c => {
    const n = normalizeFullwidthASCII(c);
    return n >= 'A' && n <= 'Z' ? String.fromCharCode(n.charCodeAt(0) + 32) : n;
  }).join('');
  
  if (normalized.includes('dsml')) return true;
  if (['=', '"', "'"].some(c => prefix.includes(c))) return false;
  
  const lastChar = prefix[prefix.length - 1];
  const normalizedLast = normalizeFullwidthASCII(lastChar);
  return !((normalizedLast >= 'a' && normalizedLast <= 'z') || 
           (normalizedLast >= 'A' && normalizedLast <= 'Z') || 
           (normalizedLast >= '0' && normalizedLast <= '9'));
}

function isToolMarkupTagTerminator(text, idx) {
  if (idx >= text.length) return false;
  if (text[idx] === '>') return true;
  return normalizeFullwidthASCII(text[idx]) === '>';
}

function findToolMarkupTagOutsideIgnored(text, start) {
  for (let i = start; i < text.length; ) {
    const next = skipXMLIgnoredSection(text, i);
    if (next.blocked) return null;
    if (next.advanced) {
      i = next.next;
      continue;
    }
    
    const codeSpanEnd = markdownCodeSpanEnd(text, i);
    if (codeSpanEnd >= 0) {
      i = codeSpanEnd;
      continue;
    }
    
    const tag = scanToolMarkupTagAt(text, i);
    if (tag) return tag;
    i++;
  }
  return null;
}

function skipXMLIgnoredSection(text, i) {
  if (i < 0 || i >= text.length) {
    return { next: i, advanced: false, blocked: false };
  }
  
  const cdataResult = matchToolCDATAOpenAt(text, i);
  if (cdataResult.found) {
    const end = findToolCDATAEnd(text, cdataResult.bodyStart);
    if (end < 0) {
      return { next: 0, advanced: false, blocked: true };
    }
    const closeLen = toolCDATACloseLenAt(text, end);
    return { next: end + closeLen, advanced: true, blocked: false };
  }
  
  if (text.slice(i, i + 4) === '<!--') {
    const end = text.indexOf('-->', i + 4);
    if (end < 0) {
      return { next: 0, advanced: false, blocked: true };
    }
    return { next: end + 3, advanced: true, blocked: false };
  }
  
  return { next: i, advanced: false, blocked: false };
}

function matchToolCDATAOpenAt(text, start) {
  const openLen = toolCDATAOpenLenAt(text, start);
  if (openLen > 0) {
    return { found: true, bodyStart: start + openLen };
  }
  return { found: false, bodyStart: start };
}

function toolCDATAOpenLenAt(text, idx) {
  const start = skipIgnorables(text, idx);
  if (!FULLWIDTH_LT_VARIANTS.includes(text[start])) return 0;
  
  let pos = start + 1;
  for (let skipped = 0; skipped <= 4 && pos < text.length; skipped++) {
    pos = skipIgnorables(text, pos);
    if (pos >= text.length) return 0;
    
    if (text[pos] === '[') {
      pos++;
      const result = consumeToolKeyword(text, pos, 'cdata');
      if (!result.found) return 0;
      
      pos = skipIgnorables(text, result.next);
      if (pos >= text.length || text[pos] !== '[') return 0;
      
      pos++;
      return pos - idx;
    }
    
    if (!isToolMarkupSeparator(text[pos])) return 0;
    pos++;
  }
  return 0;
}

function findToolCDATAEnd(text, from) {
  if (from < 0 || from >= text.length) return -1;
  
  let firstNonFenceEnd = -1;
  
  for (let searchFrom = from; searchFrom < text.length; ) {
    const end = indexToolCDATAClose(text, searchFrom);
    if (end < 0) break;
    
    const closeLen = toolCDATACloseLenAt(text, end);
    searchFrom = end + closeLen;
    
    if (cdataOffsetIsInsideMarkdownFence(text.slice(from, end))) {
      continue;
    }
    
    if (cdataEndLooksStructural(text, searchFrom)) {
      return end;
    }
    
    if (firstNonFenceEnd < 0) {
      firstNonFenceEnd = end;
    }
  }
  
  return firstNonFenceEnd;
}

function indexToolCDATAClose(text, from) {
  if (from < 0) from = 0;
  
  const indices = [];
  
  let idx = text.indexOf(']]>', from);
  if (idx >= 0) indices.push(idx);
  
  idx = text.indexOf(']]＞', from);
  if (idx >= 0) indices.push(idx);
  
  idx = text.indexOf(']]〉', from);
  if (idx >= 0) indices.push(idx);
  
  if (indices.length === 0) return -1;
  return Math.min(...indices);
}

function toolCDATACloseLenAt(text, idx) {
  if (idx < 0 || idx >= text.length) return 0;
  
  if (text.slice(idx, idx + 3) === ']]〉') return 3;
  if (text.slice(idx, idx + 3) === ']]＞') return 3;
  if (text.slice(idx, idx + 3) === ']]>') return 3;
  
  return 0;
}

function cdataEndLooksStructural(text, after) {
  while (after < text.length) {
    const ch = text[after];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      after++;
      continue;
    }
    if (after + 1 < text.length && text[after] === '<' && text[after + 1] === '/') {
      return true;
    }
    return false;
  }
  return false;
}

function cdataOffsetIsInsideMarkdownFence(fragment) {
  if (!fragment) return false;
  
  const lines = fragment.split('\n');
  let inFence = false;
  let fenceMarker = '';
  
  for (const line of lines) {
    const trimmed = line.replace(/^[\t ]+/, '');
    if (!inFence) {
      const marker = parseFenceOpen(trimmed);
      if (marker) {
        inFence = true;
        fenceMarker = marker;
      }
      continue;
    }
    if (isFenceClose(trimmed, fenceMarker)) {
      inFence = false;
      fenceMarker = '';
    }
  }
  
  return inFence;
}

function parseFenceOpen(line) {
  if (line.length < 3) return null;
  const ch = line[0];
  if (ch !== '`' && ch !== '~') return null;
  
  let count = 0;
  while (count < line.length && line[count] === ch) {
    count++;
  }
  
  if (count < 3) return null;
  return line.slice(0, count);
}

function isFenceClose(line, marker) {
  if (!marker) return false;
  const trimmed = line.replace(/^[\t ]+/, '');
  if (!trimmed.startsWith(marker[0])) return false;
  
  const ch = marker[0];
  let count = 0;
  while (count < trimmed.length && trimmed[count] === ch) {
    count++;
  }
  
  if (count < marker.length) return false;
  const rest = trimmed.slice(count).trim();
  return rest === '';
}

function markdownCodeSpanEnd(text, start) {
  if (start < 0 || start >= text.length || text[start] !== '`') {
    return -1;
  }
  
  let count = 0;
  while (start + count < text.length && text[start + count] === '`') {
    count++;
  }
  
  if (count === 0) return -1;
  
  let search = start + count;
  while (search < text.length) {
    if (text[search] !== '`') {
      search++;
      continue;
    }
    
    let run = 0;
    while (search + run < text.length && text[search + run] === '`') {
      run++;
    }
    
    if (run === count) {
      return search + run;
    }
    search += run;
  }
  
  return -1;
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
    const result = findXMLStartTagOutsideCDATA(text, tag, pos);
    if (!result.found) break;
    
    const closeResult = findMatchingXMLEndTagOutsideCDATA(text, tag, result.bodyStart);
    if (!closeResult.found) {
      pos = result.bodyStart;
      continue;
    }
    
    blocks.push({
      attrs: result.attrs,
      body: text.slice(result.bodyStart, closeResult.closeStart),
      start: result.start,
      end: closeResult.closeEnd
    });
    pos = closeResult.closeEnd;
  }
  
  return blocks;
}

function findXMLStartTagOutsideCDATA(text, tag, from) {
  const target = '<' + tag.toLowerCase();
  
  for (let i = Math.max(from, 0); i < text.length; ) {
    const next = skipXMLIgnoredSection(text, i);
    if (next.blocked) return { found: false };
    if (next.advanced) {
      i = next.next;
      continue;
    }
    
    if (hasASCIIPrefixFold(text, i, target) && hasXMLTagBoundary(text, i + target.length)) {
      const end = findXMLTagEnd(text, i + target.length);
      if (end < 0) return { found: false };
      return {
        found: true,
        start: i,
        bodyStart: end + 1,
        attrs: text.slice(i + target.length, end)
      };
    }
    i++;
  }
  
  return { found: false };
}

function findMatchingXMLEndTagOutsideCDATA(text, tag, from) {
  const openTarget = '<' + tag.toLowerCase();
  const closeTarget = '</' + tag.toLowerCase();
  let depth = 1;
  
  for (let i = Math.max(from, 0); i < text.length; ) {
    const next = skipXMLIgnoredSection(text, i);
    if (next.blocked) return { found: false };
    if (next.advanced) {
      i = next.next;
      continue;
    }
    
    if (hasASCIIPrefixFold(text, i, closeTarget) && hasXMLTagBoundary(text, i + closeTarget.length)) {
      const end = findXMLTagEnd(text, i + closeTarget.length);
      if (end < 0) return { found: false };
      
      depth--;
      if (depth === 0) {
        return { found: true, closeStart: i, closeEnd: end + 1 };
      }
      i = end + 1;
      continue;
    }
    
    if (hasASCIIPrefixFold(text, i, openTarget) && hasXMLTagBoundary(text, i + openTarget.length)) {
      const end = findXMLTagEnd(text, i + openTarget.length);
      if (end < 0) return { found: false };
      
      if (!isSelfClosingXMLTag(text.slice(0, end))) {
        depth++;
      }
      i = end + 1;
      continue;
    }
    
    i++;
  }
  
  return { found: false };
}

function isSelfClosingXMLTag(startTag) {
  return startTag.trim().endsWith('/');
}

function parseXMLTagAttributes(raw) {
  const attrs = {};
  const pattern = /\b([a-z0-9_:-]+)\s*=\s*("([^"]*)"|'([^']*)')/gi;
  let match;
  
  while ((match = pattern.exec(raw)) !== null) {
    const key = match[1].toLowerCase();
    const value = match[3] || match[4] || '';
    attrs[key] = htmlUnescape(value);
  }
  
  return attrs;
}

function htmlUnescape(text) {
  if (!text) return text;
  
  return text
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&apos;/gi, "'")
    .replace(/&#(\d+);/g, (match, num) => String.fromCharCode(parseInt(num, 10)))
    .replace(/&#x([0-9a-fA-F]+);/g, (match, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function extractStandaloneCDATA(text) {
  const trimmed = text.trim();
  
  for (const open of ['<![CDATA[', '<！CDATA[']) {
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
    const repaired = repairAndParseJSON(trimmed);
    if (repaired.found) {
      return repaired;
    }
    return { parsed: null, found: false };
  }
}

function repairAndParseJSON(text) {
  let repaired = text;
  
  const backslashRepaired = repairInvalidJSONBackslashes(repaired);
  if (backslashRepaired !== repaired) {
    try {
      return { parsed: JSON.parse(backslashRepaired), found: true };
    } catch {
      repaired = backslashRepaired;
    }
  }
  
  const looseRepaired = repairLooseJSON(repaired);
  if (looseRepaired !== repaired) {
    try {
      return { parsed: JSON.parse(looseRepaired), found: true };
    } catch {
      // Continue
    }
  }
  
  return { parsed: null, found: false };
}

function repairInvalidJSONBackslashes(s) {
  if (!s.includes('\\')) return s;
  
  let result = '';
  const chars = [...s];
  
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] === '\\') {
      if (i + 1 < chars.length) {
        const next = chars[i + 1];
        if (['"', '\\', '/', 'b', 'f', 'n', 'r', 't'].includes(next)) {
          result += '\\' + next;
          i++;
          continue;
        }
        if (next === 'u' && i + 5 < chars.length) {
          let isHex = true;
          for (let j = 1; j <= 4; j++) {
            const r = chars[i + 1 + j];
            if (!/[0-9a-fA-F]/.test(r)) {
              isHex = false;
              break;
            }
          }
          if (isHex) {
            result += '\\u';
            for (let j = 1; j <= 4; j++) {
              result += chars[i + 1 + j];
            }
            i += 5;
            continue;
          }
        }
      }
      result += '\\\\';
    } else {
      result += chars[i];
    }
  }
  
  return result;
}

function repairLooseJSON(s) {
  let result = s.trim();
  if (!result) return result;
  
  const unquotedKeyPattern = /([{,]\s*)([a-zA-Z_][a-zA-Z0-9_]*)\s*:/g;
  result = result.replace(unquotedKeyPattern, '$1"$2":');
  
  const missingArrayBracketsPattern = /(:\s*)(\{(?:[^{}]|\{[^{}]*\})*\}(?:\s*,\s*\{(?:[^{}]|\{[^{}]*\})*\})+)/g;
  result = result.replace(missingArrayBracketsPattern, '$1[$2]');
  
  return result;
}

function splitTopLevelJSONValues(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return { values: [], found: false };
  
  const values = [];
  let start = 0;
  let depth = 0;
  let inString = false;
  let escaped = false;
  
  for (let i = 0; i < trimmed.length; i++) {
    const char = trimmed[i];
    
    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === '\\') {
        escaped = true;
        continue;
      }
      if (char === '"') {
        inString = false;
      }
      continue;
    }
    
    if (char === '"') {
      inString = true;
      continue;
    }
    
    if (char === '{' || char === '[') {
      depth++;
    } else if (char === '}' || char === ']') {
      if (depth > 0) depth--;
    } else if (char === ',' && depth === 0) {
      const segment = trimmed.slice(start, i).trim();
      if (segment) {
        values.push(segment);
      }
      start = i + 1;
    }
  }
  
  const last = trimmed.slice(start).trim();
  if (last) {
    values.push(last);
  }
  
  if (values.length < 2) {
    return { values: [], found: false };
  }
  
  return { values, found: true };
}

function parseLooseJSONArrayValue(text, paramName) {
  if (PRESERVE_STRING_PARAMS.has(paramName?.toLowerCase())) {
    return { parsed: null, found: false };
  }
  
  let trimmed = text.trim();
  if (!trimmed) return { parsed: null, found: false };
  
  trimmed = htmlUnescape(trimmed);
  
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return { parsed, found: true };
      }
    } catch {
      const repaired = repairAndParseJSON(trimmed);
      if (repaired.found && Array.isArray(repaired.parsed)) {
        return { parsed: repaired.parsed, found: true };
      }
    }
  }
  
  const splitResult = splitTopLevelJSONValues(trimmed);
  if (splitResult.found) {
    const parsed = [];
    for (const segment of splitResult.values) {
      const elementResult = parseLooseArrayElementValue(segment);
      if (!elementResult.found) {
        return { parsed: null, found: false };
      }
      parsed.push(elementResult.parsed);
    }
    return { parsed, found: true };
  }
  
  return { parsed: null, found: false };
}

function parseLooseArrayElementValue(raw) {
  let trimmed = raw.trim();
  if (!trimmed) return { parsed: null, found: false };
  
  trimmed = htmlUnescape(trimmed);
  
  try {
    return { parsed: JSON.parse(trimmed), found: true };
  } catch {
    // Continue to repair attempts
  }
  
  const backslashRepaired = repairInvalidJSONBackslashes(trimmed);
  if (backslashRepaired !== trimmed) {
    try {
      return { parsed: JSON.parse(backslashRepaired), found: true };
    } catch {
      // Continue
    }
  }
  
  const looseRepaired = repairLooseJSON(trimmed);
  if (looseRepaired !== trimmed) {
    try {
      return { parsed: JSON.parse(looseRepaired), found: true };
    } catch {
      // Continue
    }
  }
  
  if (trimmed.includes('<') && trimmed.includes('>')) {
    const xmlResult = parseXMLFragmentValue(trimmed);
    if (xmlResult.found) {
      return { parsed: xmlResult.parsed, found: true };
    }
  }
  
  return { parsed: null, found: false };
}

function repairPathLikeControlChars(obj) {
  if (!obj || typeof obj !== 'object') return;
  
  for (const key of Object.keys(obj)) {
    const value = obj[key];
    
    if (value && typeof value === 'object') {
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item && typeof item === 'object') {
            repairPathLikeControlChars(item);
          }
        }
      } else {
        repairPathLikeControlChars(value);
      }
    } else if (typeof value === 'string' && isPathLikeKey(key)) {
      obj[key] = escapeControlRunes(value);
    }
  }
}

function isPathLikeKey(key) {
  const k = key.toLowerCase().trim();
  return k.includes('path') || k.includes('file');
}

function escapeControlRunes(s) {
  let result = '';
  for (const char of s) {
    switch (char) {
      case '\b': result += '\\b'; break;
      case '\f': result += '\\f'; break;
      case '\n': result += '\\n'; break;
      case '\r': result += '\\r'; break;
      case '\t': result += '\\t'; break;
      default: result += char;
    }
  }
  return result;
}

function parseToolCallInput(v) {
  if (v === null || v === undefined) {
    return {};
  }
  
  if (typeof v === 'object' && !Array.isArray(v)) {
    repairPathLikeControlChars(v);
    return v;
  }
  
  if (typeof v === 'string') {
    let raw = v.trim();
    raw = htmlUnescape(raw);
    if (!raw) return {};
    
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        repairPathLikeControlChars(parsed);
        return parsed;
      }
    } catch {
      // Continue to repair attempts
    }
    
    const backslashRepaired = repairInvalidJSONBackslashes(raw);
    if (backslashRepaired !== raw) {
      try {
        const parsed = JSON.parse(backslashRepaired);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          repairPathLikeControlChars(parsed);
          return parsed;
        }
      } catch {
        // Continue
      }
    }
    
    const looseRepaired = repairLooseJSON(raw);
    if (looseRepaired !== raw) {
      try {
        const parsed = JSON.parse(looseRepaired);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          repairPathLikeControlChars(parsed);
          return parsed;
        }
      } catch {
        // Continue
      }
    }
    
    return { _raw: raw };
  }
  
  try {
    const str = JSON.stringify(v);
    const parsed = JSON.parse(str);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // Ignore
  }
  
  return {};
}

function normalizeParsedToolCallsForSchemas(calls, toolsRaw) {
  if (!calls || calls.length === 0) return calls;
  
  const schemas = buildToolSchemaIndex(toolsRaw);
  if (!schemas || Object.keys(schemas).length === 0) return calls;
  
  let changedAny = false;
  const result = calls.map(call => {
    const schema = schemas[call.name?.toLowerCase()?.trim()];
    if (!schema || !call.arguments) return call;
    
    const normalized = normalizeToolValueWithSchema(call.arguments, schema);
    if (!normalized.changed) return call;
    
    changedAny = true;
    return { ...call, arguments: normalized.value };
  });
  
  return changedAny ? result : calls;
}

function buildToolSchemaIndex(toolsRaw) {
  if (!toolsRaw || !Array.isArray(toolsRaw) || toolsRaw.length === 0) {
    return null;
  }
  
  const schemas = {};
  
  for (const tool of toolsRaw) {
    if (!tool || typeof tool !== 'object') continue;
    
    const meta = extractToolMeta(tool);
    if (!meta.name || !meta.schema) continue;
    
    schemas[meta.name.toLowerCase()] = meta.schema;
  }
  
  return Object.keys(schemas).length > 0 ? schemas : null;
}

function extractToolMeta(tool) {
  let name = '';
  let desc = '';
  let schema = null;
  
  if (tool.name && typeof tool.name === 'string') {
    name = tool.name.trim();
  }
  if (tool.description && typeof tool.description === 'string') {
    desc = tool.description.trim();
  }
  schema = tool.parameters || tool.input_schema || tool.inputSchema || tool.schema || null;
  
  if (tool.function && typeof tool.function === 'object') {
    if (!name && tool.function.name) {
      name = tool.function.name.trim();
    }
    if (!desc && tool.function.description) {
      desc = tool.function.description.trim();
    }
    schema = schema || tool.function.parameters || tool.function.input_schema || 
             tool.function.inputSchema || tool.function.schema || null;
  }
  
  return { name, desc, schema };
}

function normalizeToolValueWithSchema(value, schema) {
  if (value === null || value === undefined || !schema) {
    return { value, changed: false };
  }
  
  if (typeof schema !== 'object') {
    return { value, changed: false };
  }
  
  if (shouldCoerceSchemaToString(schema)) {
    return stringifySchemaValue(value);
  }
  
  if (looksLikeObjectSchema(schema)) {
    if (typeof value !== 'object' || Array.isArray(value) || !value) {
      return { value, changed: false };
    }
    
    const properties = schema.properties || {};
    const additional = schema.additionalProperties;
    let changed = false;
    const result = {};
    
    for (const [key, current] of Object.entries(value)) {
      let next = current;
      let fieldChanged = false;
      
      if (properties[key]) {
        const normalized = normalizeToolValueWithSchema(current, properties[key]);
        next = normalized.value;
        fieldChanged = normalized.changed;
      } else if (additional !== undefined && additional !== null) {
        const normalized = normalizeToolValueWithSchema(current, additional);
        next = normalized.value;
        fieldChanged = normalized.changed;
      }
      
      result[key] = next;
      changed = changed || fieldChanged;
    }
    
    return { value: result, changed };
  }
  
  if (looksLikeArraySchema(schema)) {
    if (!Array.isArray(value) || value.length === 0) {
      return { value, changed: false };
    }
    
    const itemsSchema = schema.items;
    if (!itemsSchema) {
      return { value, changed: false };
    }
    
    let changed = false;
    const result = value.map((item, i) => {
      const itemSchema = Array.isArray(itemsSchema) ? itemsSchema[i] : itemsSchema;
      if (!itemSchema) return item;
      
      const normalized = normalizeToolValueWithSchema(item, itemSchema);
      changed = changed || normalized.changed;
      return normalized.value;
    });
    
    return { value: result, changed };
  }
  
  return { value, changed: false };
}

function shouldCoerceSchemaToString(schema) {
  if (!schema) return false;
  
  if (typeof schema.const === 'string') return true;
  if (Array.isArray(schema.enum) && schema.enum.every(v => typeof v === 'string')) return true;
  
  const typ = schema.type;
  if (typeof typ === 'string') {
    return typ.toLowerCase().trim() === 'string';
  }
  if (Array.isArray(typ)) {
    return isOnlyStringLikeTypes(typ);
  }
  
  return false;
}

function looksLikeObjectSchema(schema) {
  if (!schema) return false;
  
  if (typeof schema.type === 'string' && schema.type.toLowerCase().trim() === 'object') {
    return true;
  }
  if (schema.properties && typeof schema.properties === 'object') {
    return true;
  }
  if ('additionalProperties' in schema) {
    return true;
  }
  return false;
}

function looksLikeArraySchema(schema) {
  if (!schema) return false;
  
  if (typeof schema.type === 'string' && schema.type.toLowerCase().trim() === 'array') {
    return true;
  }
  if ('items' in schema) {
    return true;
  }
  return false;
}

function isOnlyStringLikeTypes(types) {
  if (!types || types.length === 0) return false;
  
  let hasString = false;
  for (const t of types) {
    if (typeof t !== 'string') return false;
    const lower = t.toLowerCase().trim();
    if (lower === 'string') {
      hasString = true;
    } else if (lower !== 'null') {
      return false;
    }
  }
  return hasString;
}

function stringifySchemaValue(value) {
  if (value === null || value === undefined) {
    return { value, changed: false };
  }
  
  if (typeof value === 'string') {
    return { value, changed: false };
  }
  
  try {
    return { value: JSON.stringify(value), changed: true };
  } catch {
    return { value, changed: false };
  }
}

function formatOpenAIToolCalls(calls, toolsRaw) {
  const normalized = normalizeParsedToolCallsForSchemas(calls, toolsRaw);
  
  return normalized.map((call, index) => {
    const args = JSON.stringify(call.arguments || {});
    return {
      id: `call_${generateUUID()}`,
      type: 'function',
      function: {
        name: call.name,
        arguments: args
      }
    };
  });
}

function formatOpenAIStreamToolCalls(calls, toolsRaw) {
  const normalized = normalizeParsedToolCallsForSchemas(calls, toolsRaw);
  
  return normalized.map((call, index) => {
    const args = JSON.stringify(call.arguments || {});
    return {
      index,
      id: `call_${generateUUID()}`,
      type: 'function',
      function: {
        name: call.name,
        arguments: args
      }
    };
  });
}

function generateUUID() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0;
    const v = c === 'x' ? r : (r & 0x3 | 0x8);
    return v.toString(16);
  }).replace(/-/g, '');
}

function parseInvokeParameterValue(paramName, raw) {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  
  const cdataResult = extractStandaloneCDATA(trimmed);
  if (cdataResult.found) {
    const value = cdataResult.value;
    
    if (!PRESERVE_STRING_PARAMS.has(paramName.toLowerCase())) {
      const jsonResult = parseJSONLiteralValue(value);
      if (jsonResult.found) {
        const coerced = coerceArrayValue(jsonResult.parsed, paramName);
        return coerced.found ? coerced.value : jsonResult.parsed;
      }
      
      const structuredResult = parseStructuredCDATAParameterValue(paramName, value);
      if (structuredResult.found) return structuredResult.parsed;
      
      const arrayResult = parseLooseJSONArrayValue(value, paramName);
      if (arrayResult.found) return arrayResult.parsed;
    }
    
    return value;
  }
  
  const decoded = htmlUnescape(extractRawTagValue(trimmed));
  
  if (decoded.includes('<') && decoded.includes('>')) {
    const xmlResult = parseXMLFragmentValue(decoded);
    if (xmlResult.found) {
      if (typeof xmlResult.parsed === 'object' && xmlResult.parsed !== null) {
        const coerced = coerceArrayValue(xmlResult.parsed, paramName);
        return coerced.found ? coerced.value : xmlResult.parsed;
      }
      return xmlResult.parsed;
    }
    
    const structuredInput = parseStructuredToolCallInput(decoded);
    if (Object.keys(structuredInput).length > 0) {
      const coerced = coerceArrayValue(structuredInput, paramName);
      return coerced.found ? coerced.value : structuredInput;
    }
  }
  
  const jsonResult = parseJSONLiteralValue(decoded);
  if (jsonResult.found) {
    const coerced = coerceArrayValue(jsonResult.parsed, paramName);
    return coerced.found ? coerced.value : jsonResult.parsed;
  }
  
  const arrayResult = parseLooseJSONArrayValue(decoded, paramName);
  if (arrayResult.found) return arrayResult.parsed;
  
  return decoded;
}

function coerceArrayValue(value, paramName) {
  if (Array.isArray(value)) {
    return { found: true, value };
  }
  
  if (typeof value !== 'object' || value === null) {
    return { found: false, value: null };
  }
  
  const keys = Object.keys(value);
  if (keys.length === 1 && keys[0] === 'item') {
    const item = value.item;
    if (Array.isArray(item)) {
      return { found: true, value: item };
    }
    return { found: true, value: [item] };
  }
  
  return { found: false, value: null };
}

function parseStructuredCDATAParameterValue(paramName, raw) {
  if (PRESERVE_STRING_PARAMS.has(paramName.toLowerCase())) {
    return { found: false, parsed: null };
  }
  
  const normalized = normalizeCDATAForStructuredParse(raw);
  if (!normalized.includes('<') || !normalized.includes('>')) {
    return { found: false, parsed: null };
  }
  
  if (!cdataFragmentLooksExplicitlyStructured(normalized)) {
    return { found: false, parsed: null };
  }
  
  const result = parseXMLFragmentValue(normalized);
  if (!result.found) {
    return { found: false, parsed: null };
  }
  
  if (Array.isArray(result.parsed)) {
    return { found: true, parsed: result.parsed };
  }
  
  if (typeof result.parsed === 'object' && result.parsed !== null && Object.keys(result.parsed).length > 0) {
    return { found: true, parsed: result.parsed };
  }
  
  return { found: false, parsed: null };
}

function normalizeCDATAForStructuredParse(raw) {
  if (!raw) return '';
  const normalized = raw.replace(/<br\s*\/?>/gi, '\n');
  return htmlUnescape(normalized.trim());
}

function cdataFragmentLooksExplicitlyStructured(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  
  try {
    const wrapped = '<root>' + trimmed + '</root>';
    let depth = 0;
    let directChildren = 0;
    let firstChildName = '';
    let firstChildHasNested = false;
    
    const tagPattern = /<\/?([a-z0-9_:-]+)[^>]*>/gi;
    let match;
    
    while ((match = tagPattern.exec(wrapped)) !== null) {
      const tagName = match[1].toLowerCase();
      const isClosing = match[0].startsWith('</');
      
      if (tagName === 'root') {
        if (isClosing) {
          if (directChildren !== 1) return false;
          if (firstChildName === 'item') return true;
          return firstChildHasNested;
        }
        continue;
      }
      
      if (isClosing) {
        if (depth > 0) depth--;
      } else {
        if (depth === 0) {
          directChildren++;
          if (directChildren === 1) {
            firstChildName = tagName;
          } else {
            return true;
          }
        } else if (directChildren === 1 && depth === 1) {
          firstChildHasNested = true;
        }
        depth++;
      }
    }
    
    return false;
  } catch {
    return false;
  }
}

function extractRawTagValue(text) {
  return text;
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

function parseStructuredToolCallInput(decoded) {
  const result = {};
  
  const tagPattern = /<([a-z0-9_:-]+)([^>]*)>([\s\S]*?)<\/\1>/gi;
  let match;
  
  while ((match = tagPattern.exec(decoded)) !== null) {
    const tagName = match[1];
    const tagBody = match[3].trim();
    
    if (tagName === '_raw') {
      result['_raw'] = tagBody;
    }
  }
  
  return result;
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

function hasRepairableXMLToolCallsWrapper(text) {
  if (!text.trim()) return false;
  
  const openPattern = /<tool_calls[\s>]/i;
  if (openPattern.test(text)) return false;
  
  const invokePattern = /<invoke[\s>]/i;
  if (!invokePattern.test(text)) return false;
  
  const closePattern = /<\/tool_calls>/i;
  if (!closePattern.test(text)) return false;
  
  const invokeMatch = text.match(invokePattern);
  const closeMatch = text.match(closePattern);
  
  return invokeMatch && closeMatch && invokeMatch.index < closeMatch.index;
}

function stripFencedCodeBlocks(text) {
  if (!text) return '';
  
  const lines = text.split('\n');
  const result = [];
  let inFence = false;
  let fenceMarker = '';
  let inCDATA = false;
  let cdataFenceMarker = '';
  let beforeFenceContent = [];
  
  for (const line of lines) {
    const cdataStartsFirst = cdataStartsBeforeFence(line);
    
    if (inCDATA || cdataStartsFirst) {
      result.push(line);
      const cdataState = updateCDATAStateForStrip(inCDATA, cdataFenceMarker, line);
      inCDATA = cdataState.inCDATA;
      cdataFenceMarker = cdataState.fenceMarker;
      continue;
    }
    
    const trimmed = line.replace(/^[\t ]+/, '');
    
    if (!inFence) {
      const marker = parseFenceOpen(trimmed);
      if (marker) {
        inFence = true;
        fenceMarker = marker;
        beforeFenceContent = [...result];
        continue;
      }
      result.push(line);
      continue;
    }
    
    if (isFenceClose(trimmed, fenceMarker)) {
      inFence = false;
      fenceMarker = '';
    }
  }
  
  if (inFence) {
    return beforeFenceContent.join('\n');
  }
  
  return result.join('\n');
}

function cdataStartsBeforeFence(line) {
  const cdataIdx = line.indexOf('<![CDATA[');
  if (cdataIdx < 0) return false;
  
  const backtickIdx = line.indexOf('```');
  const tildeIdx = line.indexOf('~~~');
  
  if (backtickIdx < 0 && tildeIdx < 0) return true;
  
  const fenceIdx = backtickIdx >= 0 && tildeIdx >= 0 
    ? Math.min(backtickIdx, tildeIdx) 
    : Math.max(backtickIdx, tildeIdx);
  
  return cdataIdx < fenceIdx;
}

function updateCDATAStateForStrip(inCDATA, cdataFenceMarker, line) {
  let state = inCDATA;
  let fenceMarker = cdataFenceMarker;
  let pos = 0;
  
  if (!state) {
    const start = line.indexOf('<![CDATA[');
    if (start < 0) {
      return { inCDATA: false, fenceMarker: '' };
    }
    pos = start + 9;
    state = true;
  }
  
  const lineForFence = line.slice(pos);
  const trimmed = lineForFence.replace(/^[\t ]+/, '');
  
  if (!fenceMarker) {
    const marker = parseFenceOpen(trimmed);
    if (marker) {
      fenceMarker = marker;
    }
  } else if (isFenceClose(trimmed, fenceMarker)) {
    fenceMarker = '';
  }
  
  while (pos < line.length) {
    const endPos = line.indexOf(']]>', pos);
    if (endPos < 0) {
      return { inCDATA: true, fenceMarker };
    }
    
    pos = endPos + 3;
    
    if (fenceMarker) continue;
    
    const afterEnd = line.slice(pos);
    if (cdataEndLooksStructural(line, pos) || !afterEnd.trim()) {
      state = false;
      
      const nextCdata = line.indexOf('<![CDATA[', pos);
      if (nextCdata >= 0) {
        pos = nextCdata + 9;
        state = true;
        const nextTrimmed = line.slice(pos).replace(/^[\t ]+/, '');
        const marker = parseFenceOpen(nextTrimmed);
        fenceMarker = marker || '';
      }
      break;
    }
  }
  
  return { inCDATA: state, fenceMarker };
}

function parseXMLToolCalls(text) {
  const toolCalls = [];
  
  let normalized = text.trim();
  if (!normalized) return toolCalls;
  
  normalized = stripFencedCodeBlocks(normalized);
  normalized = normalized.trim();
  if (!normalized) return toolCalls;
  
  const wrappers = findToolCallElementBlocksOutsideIgnored(normalized);
  
  if (wrappers.length === 0) {
    const repaired = repairMissingXMLToolCallsWrapper(normalized);
    if (repaired !== normalized) {
      const repairedWrappers = findToolCallElementBlocksOutsideIgnored(repaired);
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

function findToolCallElementBlocksOutsideIgnored(text) {
  if (!text) return [];
  
  const blocks = [];
  
  for (let searchFrom = 0; searchFrom < text.length; ) {
    const tag = findToolMarkupTagOutsideIgnored(text, searchFrom);
    if (!tag) break;
    
    if (tag.closing || tag.name !== 'tool_calls') {
      searchFrom = tag.end + 1;
      continue;
    }
    
    const closeTag = findMatchingToolMarkupClose(text, tag);
    if (!closeTag) {
      searchFrom = tag.end + 1;
      continue;
    }
    
    blocks.push({
      attrs: text.slice(tag.nameEnd, tag.end),
      body: text.slice(tag.end + 1, closeTag.start),
      start: tag.start,
      end: closeTag.end + 1
    });
    
    searchFrom = closeTag.end + 1;
  }
  
  return blocks;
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
  
  const examples = buildCorrectToolExamples(toolNames);
  if (examples) {
    instruction += '\n\n' + examples;
  }
  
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

function buildCorrectToolExamples(toolNames) {
  if (!toolNames || toolNames.length === 0) return '';
  
  const examples = [];
  
  const basic = firstBasicExample(toolNames);
  if (basic) {
    examples.push(`Example A — Single tool:\n${basic}`);
  }
  
  if (toolNames.length >= 2) {
    const parallel = buildParallelExample(toolNames);
    if (parallel) {
      examples.push(`Example B — Parallel tool calls:\n${parallel}`);
    }
  }
  
  const nested = firstNestedExample(toolNames);
  if (nested) {
    examples.push(`Example C — Tool with nested XML parameters:\n${nested}`);
  }
  
  const script = firstScriptExample(toolNames);
  if (script) {
    examples.push(`Example D — Tool with long script using CDATA:\n${script}`);
  }
  
  if (examples.length === 0) return '';
  return examples.join('\n\n');
}

function firstBasicExample(toolNames) {
  const name = toolNames[0];
  if (!name) return '';
  
  if (toolCallMode === 1) {
    return `<tool_calls>
  <invoke name="${name}">
    <parameter name="arg1"><![CDATA[value]]></parameter>
  </invoke>
</tool_calls>`;
  } else if (toolCallMode === 2) {
    return `{"tool_calls":[{"name":"${name}","arguments":{"arg1":"value"}}]}`;
  } else if (toolCallMode === 3) {
    return `@TOOL_CALL [${name}] {"arg1": "value"}`;
  } else if (toolCallMode === 4) {
    return `<|DSML|tool_calls>
  <|DSML|invoke name="${name}">
    <|DSML|parameter name="arg1"><![CDATA[value]]></|DSML|parameter>
  </|DSML|invoke>
</|DSML|tool_calls>`;
  }
  return '';
}

function buildParallelExample(toolNames) {
  if (toolNames.length < 2) return '';
  
  const name1 = toolNames[0];
  const name2 = toolNames[1];
  
  if (toolCallMode === 1) {
    return `<tool_calls>
  <invoke name="${name1}">
    <parameter name="arg1"><![CDATA[value1]]></parameter>
  </invoke>
  <invoke name="${name2}">
    <parameter name="arg2"><![CDATA[value2]]></parameter>
  </invoke>
</tool_calls>`;
  } else if (toolCallMode === 2) {
    return `{"tool_calls":[{"name":"${name1}","arguments":{"arg1":"value1"}},{"name":"${name2}","arguments":{"arg2":"value2"}}]}`;
  } else if (toolCallMode === 3) {
    return `@TOOL_CALL [${name1}] {"arg1": "value1"}
@TOOL_CALL [${name2}] {"arg2": "value2"}`;
  } else if (toolCallMode === 4) {
    return `<|DSML|tool_calls>
  <|DSML|invoke name="${name1}">
    <|DSML|parameter name="arg1"><![CDATA[value1]]></|DSML|parameter>
  </|DSML|invoke>
  <|DSML|invoke name="${name2}">
    <|DSML|parameter name="arg2"><![CDATA[value2]]></|DSML|parameter>
  </|DSML|invoke>
</|DSML|tool_calls>`;
  }
  return '';
}

function firstNestedExample(toolNames) {
  const name = toolNames[0];
  if (!name) return '';
  
  if (toolCallMode === 1) {
    return `<tool_calls>
  <invoke name="${name}">
    <parameter name="config">
      <item>
        <key><![CDATA[timeout]]></key>
        <value><![CDATA[30]]></value>
      </item>
    </parameter>
  </invoke>
</tool_calls>`;
  } else if (toolCallMode === 4) {
    return `<|DSML|tool_calls>
  <|DSML|invoke name="${name}">
    <|DSML|parameter name="config">
      <item>
        <key><![CDATA[timeout]]></key>
        <value><![CDATA[30]]></value>
      </item>
    </|DSML|parameter>
  </|DSML|invoke>
</|DSML|tool_calls>`;
  }
  return '';
}

function firstScriptExample(toolNames) {
  const name = toolNames[0];
  if (!name) return '';
  
  if (toolCallMode === 1) {
    return `<tool_calls>
  <invoke name="${name}">
    <parameter name="code"><![CDATA[
function hello() {
  console.log("Hello, World!");
}
hello();
    ]]></parameter>
  </invoke>
</tool_calls>`;
  } else if (toolCallMode === 4) {
    return `<|DSML|tool_calls>
  <|DSML|invoke name="${name}">
    <|DSML|parameter name="code"><![CDATA[
function hello() {
  console.log("Hello, World!");
}
hello();
    ]]></|DSML|parameter>
  </|DSML|invoke>
</|DSML|tool_calls>`;
  }
  return '';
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
  let sawSyntax = false;
  
  if (toolCallMode === 1) {
    sawSyntax = containsToolMarkupSyntaxOutsideIgnored(trimmed).hasCanonical;
    parsed = parseXMLToolCalls(trimmed);
  } else if (toolCallMode === 2) {
    sawSyntax = trimmed.includes('{"tool_calls"');
    parsed = parseJSONToolCalls(trimmed);
  } else if (toolCallMode === 3) {
    sawSyntax = trimmed.includes('@TOOL_CALL');
    parsed = parseFunctionCallToolCalls(trimmed);
  } else if (toolCallMode === 4) {
    sawSyntax = containsToolMarkupSyntaxOutsideIgnored(trimmed).hasDSML;
    parsed = parseDSMLToolCalls(trimmed);
  }
  
  if (parsed && parsed.length > 0) {
    const filtered = filterToolCallsDetailed(parsed, availableTools);
    logger.debug(`解析到 ${filtered.calls.length} 个工具调用, 看到语法: ${sawSyntax}`);
    return {
      calls: filtered.calls,
      sawSyntax: true,
      rejectedByPolicy: filtered.rejected.length > 0,
      rejectedToolNames: filtered.rejected
    };
  }
  
  if (sawSyntax) {
    return {
      calls: [],
      sawSyntax: true,
      rejectedByPolicy: false,
      rejectedToolNames: []
    };
  }
  
  return null;
}

function filterToolCallsDetailed(parsed, availableTools) {
  if (!availableTools || !Array.isArray(availableTools) || availableTools.length === 0) {
    return { calls: parsed, rejected: [] };
  }
  
  const allowedNames = new Set(availableTools.map(t => {
    if (typeof t === 'string') return t;
    return t.function?.name || t.name || '';
  }).filter(Boolean));
  
  const calls = [];
  const rejected = [];
  
  for (const call of parsed) {
    if (allowedNames.has(call.name)) {
      calls.push(call);
    } else {
      rejected.push(call.name);
      logger.debug(`工具调用被拒绝: ${call.name} (不在允许列表中)`);
    }
  }
  
  return { calls, rejected };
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

function sanitizeLooseCDATA(text) {
  if (!text) return '';
  
  let result = '';
  let changed = false;
  let pos = 0;
  
  while (pos < text.length) {
    const start = indexToolCDATAOpen(text, pos);
    if (start < 0) {
      result += text.slice(pos);
      break;
    }
    
    const openLen = toolCDATAOpenLenAt(text, start);
    const contentStart = start + openLen;
    result += text.slice(pos, start);
    
    const endRel = findToolCDATAEnd(text, contentStart);
    if (endRel >= 0) {
      const end = endRel + toolCDATACloseLenAt(text, endRel);
      result += text.slice(start, end);
      pos = end;
      continue;
    }
    
    changed = true;
    result += text.slice(contentStart);
    pos = text.length;
  }
  
  return changed ? result : text;
}

function indexToolCDATAOpen(text, from) {
  if (from < 0) from = 0;
  
  const patterns = ['<![CDATA[', '<！CDATA['];
  let minIdx = -1;
  
  for (const pattern of patterns) {
    const idx = text.indexOf(pattern, from);
    if (idx >= 0 && (minIdx < 0 || idx < minIdx)) {
      minIdx = idx;
    }
  }
  
  return minIdx;
}

function normalizeDSMLToolCallMarkup(text) {
  if (!text) return { text: '', changed: false };
  
  let result = text;
  let changed = false;
  
  const fullwidthPipe = ['｜', '｜', '│', '∣', '❘', 'ǀ', '￨'];
  const fullwidthLT = ['＜', '﹤', '〈'];
  const fullwidthGT = ['＞', '﹥', '〉'];
  
  for (const pipe of fullwidthPipe) {
    if (result.includes(pipe)) {
      result = result.split(pipe).join('|');
      changed = true;
    }
  }
  
  for (const lt of fullwidthLT) {
    const pattern = new RegExp(lt + '\\|DSML\\|', 'g');
    if (pattern.test(result)) {
      result = result.replace(pattern, '<|DSML|');
      changed = true;
    }
  }
  
  for (const gt of fullwidthGT) {
    const pattern = new RegExp('\\|DSML\\|' + gt, 'g');
    if (pattern.test(result)) {
      result = result.replace(pattern, '|DSML|>');
      changed = true;
    }
  }
  
  return { text: result, changed };
}

function formatToolCallsForPrompt(toolCalls) {
  if (!toolCalls || !Array.isArray(toolCalls) || toolCalls.length === 0) {
    return '';
  }
  
  if (toolCallMode === 1) {
    return formatToolCallsXML(toolCalls);
  } else if (toolCallMode === 2) {
    return formatToolCallsJSON(toolCalls);
  } else if (toolCallMode === 3) {
    return formatToolCallsFunction(toolCalls);
  } else if (toolCallMode === 4) {
    return formatToolCallsDSML(toolCalls);
  }
  
  return JSON.stringify(toolCalls);
}

function formatToolCallsXML(toolCalls) {
  const invokes = toolCalls.map(call => {
    const params = Object.entries(call.arguments || {}).map(([key, value]) => {
      const formatted = renderPromptXMLValue(value);
      return `    <parameter name="${key}">${formatted}</parameter>`;
    }).join('\n');
    
    return `  <invoke name="${call.name}">\n${params}\n  </invoke>`;
  }).join('\n');
  
  return `<tool_calls>\n${invokes}\n</tool_calls>`;
}

function formatToolCallsJSON(toolCalls) {
  const calls = toolCalls.map(call => ({
    name: call.name,
    arguments: call.arguments || {}
  }));
  
  return JSON.stringify({ tool_calls: calls });
}

function formatToolCallsFunction(toolCalls) {
  return toolCalls.map(call => {
    const args = JSON.stringify(call.arguments || {});
    return `@TOOL_CALL [${call.name}] ${args}`;
  }).join('\n');
}

function formatToolCallsDSML(toolCalls) {
  const invokes = toolCalls.map(call => {
    const params = Object.entries(call.arguments || {}).map(([key, value]) => {
      const formatted = renderPromptXMLValue(value);
      return `    <|DSML|parameter name="${key}">${formatted}</|DSML|parameter>`;
    }).join('\n');
    
    return `  <|DSML|invoke name="${call.name}">\n${params}\n  </|DSML|invoke>`;
  }).join('\n');
  
  return `<|DSML|tool_calls>\n${invokes}\n</|DSML|tool_calls>`;
}

function renderPromptXMLValue(value) {
  if (value === null || value === undefined) {
    return '<![CDATA[]]>';
  }
  
  if (typeof value === 'string') {
    return `<![CDATA[${escapeForCDATA(value)}]]>`;
  }
  
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  
  if (Array.isArray(value)) {
    const items = value.map(item => {
      if (typeof item === 'object' && item !== null) {
        return `<item>${renderPromptXMLValue(item)}</item>`;
      }
      return `<item><![CDATA[${escapeForCDATA(String(item))}]]></item>`;
    }).join('\n      ');
    return `\n      ${items}\n    `;
  }
  
  if (typeof value === 'object') {
    const entries = Object.entries(value).map(([k, v]) => {
      return `<${k}>${renderPromptXMLValue(v)}</${k}>`;
    }).join('\n      ');
    return `\n      ${entries}\n    `;
  }
  
  return `<![CDATA[${escapeForCDATA(String(value))}]]>`;
}

function trimWrappingJSONFence(prefix, suffix) {
  let trimmedPrefix = prefix;
  let trimmedSuffix = suffix;
  
  const prefixMatch = prefix.match(/\n*```(?:json)?\s*\n*$/i);
  if (prefixMatch) {
    trimmedPrefix = prefix.slice(0, prefixMatch.index);
  }
  
  const suffixMatch = suffix.match(/^\n*```\s*\n*/);
  if (suffixMatch) {
    trimmedSuffix = suffix.slice(suffixMatch[0].length);
  }
  
  return { prefix: trimmedPrefix, suffix: trimmedSuffix };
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

function containsToolMarkupSyntaxOutsideIgnored(text) {
  let hasDSML = false;
  let hasCanonical = false;
  
  for (let i = 0; i < text.length; ) {
    const next = skipXMLIgnoredSection(text, i);
    if (next.blocked) return { hasDSML, hasCanonical };
    if (next.advanced) {
      i = next.next;
      continue;
    }
    
    const codeSpanEnd = markdownCodeSpanEnd(text, i);
    if (codeSpanEnd >= 0) {
      i = codeSpanEnd;
      continue;
    }
    
    const tag = scanToolMarkupTagAt(text, i);
    if (tag) {
      if (tag.dsmlLike) {
        hasDSML = true;
      } else {
        hasCanonical = true;
      }
      if (hasDSML && hasCanonical) {
        return { hasDSML: true, hasCanonical: true };
      }
      i = tag.end + 1;
      continue;
    }
    i++;
  }
  
  return { hasDSML, hasCanonical };
}

function isPartialToolMarkupTagPrefix(text) {
  if (!text || !FULLWIDTH_LT_VARIANTS.includes(text[0])) return false;
  if (text.includes('>') || text.includes('＞')) return false;
  
  let i = 1;
  while (i < text.length && FULLWIDTH_LT_VARIANTS.includes(text[i])) {
    i++;
  }
  
  if (i >= text.length) return true;
  
  if (FULLWIDTH_SLASH_VARIANTS.includes(text[i])) {
    i++;
  }
  
  while (i <= text.length) {
    if (i === text.length) return true;
    
    if (hasToolMarkupNamePrefix(text, i)) return true;
    if (hasASCIIPartialPrefixFold(text, i, 'dsml')) return true;
    
    const prefixResult = consumeToolMarkupNamePrefixOnce(text, i);
    if (!prefixResult.found) return false;
    i = prefixResult.next;
  }
  
  return false;
}

function consumeToolMarkupNamePrefixOnce(text, idx) {
  idx = skipIgnorables(text, idx);
  
  const sepResult = consumeToolMarkupSeparator(text, idx);
  if (sepResult.found) {
    return { found: true, next: sepResult.next };
  }
  
  if ([' ', '\t', '\n', '\r'].includes(text[idx])) {
    return { found: true, next: idx + 1 };
  }
  
  const dsmlResult = consumeToolKeyword(text, idx, 'dsml');
  if (dsmlResult.found) {
    let next = dsmlResult.next;
    if (FULLWIDTH_DASH_VARIANTS.includes(text[next])) {
      next++;
    } else if (FULLWIDTH_UNDERSCORE_VARIANTS.includes(text[next])) {
      next++;
    }
    return { found: true, next };
  }
  
  const arbitraryResult = consumeArbitraryToolMarkupNamePrefix(text, idx);
  if (arbitraryResult.found) {
    return { found: true, next: arbitraryResult.next };
  }
  
  return { found: false, next: idx };
}

module.exports = {
  TOOL_CALL_PRESETS,
  initToolCallMode,
  isToolCallEnabled,
  getToolCallMode,
  getToolCallConfig,
  buildToolCallInstruction,
  buildCorrectToolExamples,
  parseToolCallsFromResponse,
  formatToolResultForPrompt,
  formatToolCallsForPrompt,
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
  parseInvokeParameterValue,
  hasRepairableXMLToolCallsWrapper,
  stripFencedCodeBlocks,
  findToolCallElementBlocksOutsideIgnored,
  containsToolMarkupSyntaxOutsideIgnored,
  isPartialToolMarkupTagPrefix,
  skipXMLIgnoredSection,
  findToolCDATAEnd,
  toolCDATACloseLenAt,
  cdataEndLooksStructural,
  cdataOffsetIsInsideMarkdownFence,
  parseFenceOpen,
  isFenceClose,
  markdownCodeSpanEnd,
  htmlUnescape,
  foldUnicodeRune,
  isIgnorableRune,
  skipIgnorables,
  sanitizeLooseCDATA,
  normalizeDSMLToolCallMarkup,
  trimWrappingJSONFence,
  filterToolCallsDetailed,
  renderPromptXMLValue,
  repairAndParseJSON,
  repairInvalidJSONBackslashes,
  repairLooseJSON,
  splitTopLevelJSONValues,
  parseLooseJSONArrayValue,
  parseLooseArrayElementValue,
  repairPathLikeControlChars,
  parseToolCallInput,
  normalizeParsedToolCallsForSchemas,
  buildToolSchemaIndex,
  extractToolMeta,
  normalizeToolValueWithSchema,
  formatOpenAIToolCalls,
  formatOpenAIStreamToolCalls,
  generateUUID,
  FULLWIDTH_LT_VARIANTS,
  FULLWIDTH_GT_VARIANTS,
  FULLWIDTH_QUOTE_VARIANTS,
  FULLWIDTH_DASH_VARIANTS,
  FULLWIDTH_UNDERSCORE_VARIANTS,
  FULLWIDTH_SLASH_VARIANTS,
  FULLWIDTH_EQUALS_VARIANTS,
  FULLWIDTH_PIPE_VARIANTS
};
