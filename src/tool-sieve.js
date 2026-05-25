'use strict';

const {
  findToolMarkupTagOutsideIgnored,
  findMatchingToolMarkupClose,
  findXMLElementBlocks,
  parseXMLTagAttributes,
  parseInvokeParameterValue,
  repairMissingXMLToolCallsWrapper,
  normalizeFullwidthASCII,
  extractStandaloneCDATA,
  parseJSONLiteralValue,
  isPartialToolMarkupTagPrefix,
  sanitizeLooseCDATA,
  trimWrappingJSONFence,
  repairAndParseJSON,
  FULLWIDTH_LT_VARIANTS,
  FULLWIDTH_GT_VARIANTS,
  FULLWIDTH_SLASH_VARIANTS,
  parseFenceOpen,
  isFenceClose,
  markdownCodeSpanEnd,
  cdataEndLooksStructural,
  cdataOffsetIsInsideMarkdownFence
} = require('./utils/tool-calls');

const TOOL_CALL_BLOCK_TYPE = {
  1: 'xml',
  2: 'json',
  3: 'function',
  4: 'dsml'
};

const XML_WRAPPER_START = '<tool_calls';
const XML_WRAPPER_END = '</tool_calls>';
const DSML_WRAPPER_START = '<|DSML|tool_calls>';
const DSML_WRAPPER_END = '</|DSML|tool_calls>';

function createToolSieveState(toolCallMode) {
  return {
    mode: toolCallMode,
    blockType: TOOL_CALL_BLOCK_TYPE[toolCallMode] || null,
    pending: '',
    capturing: false,
    capture: '',
    depth: 0,
    inString: false,
    escape: false,
    toolCalls: [],
    accumulatedText: '',
    markdownCodeSpanTicks: 0,
    inCodeFence: false,
    codeFenceMarker: '',
    codeFenceStack: [],
    codeFencePendingTicks: 0,
    codeFencePendingTildes: 0,
    codeFenceNotLineStart: false,
    toolNameSent: false,
    toolName: '',
    toolArgsStart: 0,
    toolArgsSent: 0,
    toolArgsString: false,
    toolArgsDone: false,
    currentToolIndex: 0
  };
}

function createToolCallDelta(index, name, args) {
  return {
    index,
    name,
    arguments: args
  };
}

function countBacktickRun(text, start) {
  let count = 0;
  const ch = text[start];
  for (let i = start; i < text.length && text[i] === ch; i++) {
    count++;
  }
  return count;
}

function atMarkdownFenceLineStart(text, idx) {
  for (let i = idx - 1; i >= 0; i--) {
    const ch = text[i];
    if (ch === '\n') return true;
    if (ch !== ' ' && ch !== '\t') return false;
  }
  return true;
}

function insideCodeFenceWithState(state, text) {
  let inFence = state.inCodeFence;
  let fenceMarker = state.codeFenceMarker;
  let fenceStack = [...state.codeFenceStack];
  
  const lines = text.split('\n');
  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i];
    if (!inFence) {
      const marker = parseFenceOpen(line);
      if (marker) {
        inFence = true;
        fenceMarker = marker;
        fenceStack.push(marker.length);
      }
    } else if (isFenceClose(line, fenceMarker)) {
      if (fenceStack.length > 0) {
        fenceStack.pop();
      }
      if (fenceStack.length === 0) {
        inFence = false;
        fenceMarker = '';
      } else {
        fenceMarker = '`'.repeat(fenceStack[fenceStack.length - 1]);
      }
    }
  }
  
  state.codeFenceStack = fenceStack;
  return inFence;
}

function simulateCodeFenceState(text, startInFence, startFenceStack, startFenceMarker) {
  let inFence = startInFence;
  let fenceStack = startFenceStack ? [...startFenceStack] : [];
  let fenceMarker = startFenceMarker || '';
  
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!inFence) {
      const marker = parseFenceOpen(line);
      if (marker) {
        inFence = true;
        fenceMarker = marker;
        fenceStack.push(marker.length);
      }
    } else if (isFenceClose(line, fenceMarker)) {
      if (fenceStack.length > 0) {
        fenceStack.pop();
      }
      if (fenceStack.length === 0) {
        inFence = false;
        fenceMarker = '';
      } else {
        fenceMarker = '`'.repeat(fenceStack[fenceStack.length - 1]);
      }
    }
  }
  
  return { inFence, fenceStack, fenceMarker };
}

function countFenceMarkers(text, marker) {
  let count = 0;
  const lines = text.split('\n');
  for (const line of lines) {
    const trimmed = line.replace(/^[\t ]+/, '');
    if (trimmed.startsWith(marker[0])) {
      let run = 0;
      for (const ch of trimmed) {
        if (ch === marker[0]) run++;
        else break;
      }
      if (run >= marker.length) {
        const rest = trimmed.slice(run).trim();
        if (rest === '' || run >= 4) {
          count++;
        }
      }
    }
  }
  return count;
}

function enhancedTrimWrappingJSONFence(prefix, suffix) {
  let trimmedPrefix = prefix;
  let trimmedSuffix = suffix;
  
  const prefixFenceMatch = prefix.match(/\n*(`{3,}|~{3,})(?:json)?\s*\n*$/i);
  if (prefixFenceMatch) {
    const fenceMarker = prefixFenceMatch[1];
    const fenceCount = countFenceMarkers(prefix.slice(0, prefixFenceMatch.index), fenceMarker);
    
    if (fenceCount % 2 === 0) {
      trimmedPrefix = prefix.slice(0, prefixFenceMatch.index);
    }
  }
  
  const suffixFenceMatch = suffix.match(/^\n*(`{3,}|~{3,})\s*\n*/);
  if (suffixFenceMatch) {
    const fenceMarker = suffixFenceMatch[1];
    trimmedSuffix = suffix.slice(suffixFenceMatch[0].length);
  }
  
  return { prefix: trimmedPrefix, suffix: trimmedSuffix };
}

function markdownCodeSpanStateAt(state, text) {
  let ticks = state.markdownCodeSpanTicks;
  let fromPrior = ticks > 0;
  
  for (let i = 0; i < text.length; ) {
    if (text[i] !== '`') {
      i++;
      continue;
    }
    const run = countBacktickRun(text, i);
    
    if (ticks === 0) {
      if (run >= 3 && atMarkdownFenceLineStart(text, i)) {
        i += run;
        continue;
      }
      ticks = run;
      fromPrior = false;
    } else if (run === ticks) {
      ticks = 0;
      fromPrior = false;
    }
    i += run;
  }
  
  return { ticks, fromPrior };
}

function markdownCodeSpanCloses(text, ticks) {
  if (ticks <= 0) return false;
  for (let i = 0; i < text.length; ) {
    if (text[i] !== '`') {
      i++;
      continue;
    }
    const run = countBacktickRun(text, i);
    if (run === ticks) return true;
    i += run;
  }
  return false;
}

function findPartialXMLToolTagStart(s) {
  let lastLT = -1;
  
  for (let i = s.length - 1; i >= 0; i--) {
    if (FULLWIDTH_LT_VARIANTS.includes(s[i])) {
      lastLT = i;
      break;
    }
  }
  
  if (lastLT < 0) return -1;
  
  let start = lastLT;
  while (start > 0 && FULLWIDTH_LT_VARIANTS.includes(s[start - 1])) {
    start--;
  }
  
  const tail = s.slice(start);
  
  for (const gt of FULLWIDTH_GT_VARIANTS) {
    if (tail.includes(gt)) return -1;
  }
  
  if (isPartialToolMarkupTagPrefix(tail)) {
    return start;
  }
  
  return -1;
}

function includeDuplicateLeadingLessThan(s, idx) {
  while (idx > 0 && FULLWIDTH_LT_VARIANTS.includes(s[idx - 1])) {
    idx--;
  }
  return idx;
}

function processToolSieveChunk(state, chunk, customTools) {
  if (!state || !state.blockType) {
    return [{ type: 'text', text: chunk }];
  }
  
  if (chunk) {
    if (state.capturing) {
      state.capture += chunk;
    } else {
      state.pending += chunk;
    }
  }
  
  const events = [];
  
  while (true) {
    if (state.capturing) {
      const result = tryCompleteCapture(state, customTools);
      
      if (result.ready) {
        if (result.prefix) {
          state.accumulatedText += result.prefix;
          events.push({ type: 'text', text: result.prefix });
        }
        
        if (result.calls && result.calls.length > 0) {
          state.toolCalls = state.toolCalls.concat(result.calls);
          events.push({ type: 'tool_calls', calls: result.calls });
        }
        
        if (result.suffix) {
          state.pending = result.suffix + state.pending;
        }
        
        state.capture = '';
        state.capturing = false;
        resetCaptureState(state);
        continue;
      }
      
      break;
    }
    
    const pending = state.pending;
    if (!pending) {
      break;
    }
    
    const startResult = findToolBlockStart(state, pending);
    
    if (startResult.hold) {
      break;
    }
    
    if (startResult.found) {
      const prefix = pending.slice(0, startResult.index);
      if (prefix) {
        state.accumulatedText += prefix;
        events.push({ type: 'text', text: prefix });
      }
      
      state.pending = pending.slice(startResult.index);
      state.capture = state.pending;
      state.pending = '';
      state.capturing = true;
      resetCaptureState(state);
      continue;
    }
    
    const safeContent = findSafeContent(state, pending);
    if (safeContent.safe) {
      state.accumulatedText += safeContent.safe;
      events.push({ type: 'text', text: safeContent.safe });
      state.pending = safeContent.hold || '';
      continue;
    }
    
    break;
  }
  
  return events;
}

function flushToolSieve(state, customTools) {
  const events = [];
  
  if (state.pending) {
    state.capture += state.pending;
    state.pending = '';
  }
  
  if (state.capture) {
    const result = tryCompleteCapture(state, customTools, true);
    
    if (result.ready) {
      if (result.prefix) {
        state.accumulatedText += result.prefix;
        events.push({ type: 'text', text: result.prefix });
      }
      
      if (result.calls && result.calls.length > 0) {
        state.toolCalls = state.toolCalls.concat(result.calls);
        events.push({ type: 'tool_calls', calls: result.calls });
      }
      
      if (result.suffix) {
        state.accumulatedText += result.suffix;
        events.push({ type: 'text', text: result.suffix });
      }
    } else {
      state.accumulatedText += state.capture;
      events.push({ type: 'text', text: state.capture });
    }
    
    state.capture = '';
    state.capturing = false;
  }
  
  return events;
}

function resetCaptureState(state) {
  state.depth = 0;
  state.inString = false;
  state.escape = false;
}

function findToolBlockStart(state, text) {
  const blockType = state.blockType;
  
  if (blockType === 'xml') {
    const tag = findToolMarkupTagOutsideIgnored(text, 0);
    if (tag && tag.name === 'tool_calls' && !tag.closing) {
      const start = includeDuplicateLeadingLessThan(text, tag.start);
      
      if (insideCodeFenceWithState(state, text.slice(0, start))) {
        return { found: false, index: -1, hold: false };
      }
      
      const markdown = markdownCodeSpanStateAt(state, text.slice(0, start));
      if (markdown.ticks > 0 && !markdown.fromPrior && !markdownCodeSpanCloses(text.slice(start), markdown.ticks)) {
        return { found: false, index: -1, hold: true };
      }
      
      return { found: true, index: start, hold: false };
    }
    
    const partialIdx = findPartialXMLToolTagStart(text);
    if (partialIdx >= 0) {
      return { found: false, index: -1, hold: true };
    }
  } else if (blockType === 'json') {
    const idx = text.indexOf('{"tool_calls"');
    if (idx >= 0) {
      return { found: true, index: idx, hold: false };
    }
    const partialIdx = findPartialTagStart(text, '{"tool_calls"');
    if (partialIdx >= 0) {
      return { found: false, index: -1, hold: true };
    }
  } else if (blockType === 'function') {
    const idx = text.indexOf('@TOOL_CALL');
    if (idx >= 0) {
      return { found: true, index: idx, hold: false };
    }
    const partialIdx = findPartialTagStart(text, '@TOOL_CALL');
    if (partialIdx >= 0) {
      return { found: false, index: -1, hold: true };
    }
  } else if (blockType === 'dsml') {
    const idx = text.indexOf(DSML_WRAPPER_START);
    if (idx >= 0) {
      return { found: true, index: idx, hold: false };
    }
    const partialIdx = findPartialTagStart(text, DSML_WRAPPER_START);
    if (partialIdx >= 0) {
      return { found: false, index: -1, hold: true };
    }
  }
  
  return { found: false, index: -1, hold: false };
}

function findPartialTagStart(text, tag) {
  for (let i = text.length - 1; i >= 0; i--) {
    const suffix = text.slice(i);
    if (tag.startsWith(suffix)) {
      return i;
    }
  }
  return -1;
}

function findSafeContent(state, text) {
  const blockType = state.blockType;
  let holdIdx = -1;
  
  if (blockType === 'xml') {
    holdIdx = findPartialXMLToolTagStart(text);
  } else if (blockType === 'json') {
    holdIdx = findPartialTagStart(text, '{"tool_calls"');
  } else if (blockType === 'function') {
    holdIdx = findPartialTagStart(text, '@TOOL_CALL');
  } else if (blockType === 'dsml') {
    holdIdx = findPartialTagStart(text, DSML_WRAPPER_START);
  }
  
  if (holdIdx >= 0) {
    return {
      safe: text.slice(0, holdIdx),
      hold: text.slice(holdIdx)
    };
  }
  
  return { safe: text, hold: '' };
}

function tryCompleteCapture(state, customTools, force = false) {
  const captured = state.capture;
  const blockType = state.blockType;
  
  if (blockType === 'xml') {
    return tryCompleteXMLCapture(state, captured, customTools, force);
  } else if (blockType === 'json') {
    return tryCompleteJSONCapture(state, captured, customTools, force);
  } else if (blockType === 'function') {
    return tryCompleteFunctionCapture(state, captured, customTools, force);
  } else if (blockType === 'dsml') {
    return tryCompleteDSMLCapture(state, captured, customTools, force);
  }
  
  return { ready: true, prefix: captured, calls: [], suffix: '' };
}

function hasOpenXMLToolTag(captured) {
  const tag = findToolMarkupTagOutsideIgnored(captured, 0);
  if (!tag || tag.closing || tag.name !== 'tool_calls') {
    return false;
  }
  
  const closeTag = findMatchingToolMarkupClose(captured, tag);
  return !closeTag;
}

function shouldKeepBareInvokeCapture(captured) {
  const tag = findToolMarkupTagOutsideIgnored(captured, 0);
  if (!tag || tag.name !== 'invoke') {
    return false;
  }
  
  const wrapperTag = findToolMarkupTagOutsideIgnored(captured, 0);
  if (wrapperTag && wrapperTag.name === 'tool_calls' && !wrapperTag.closing) {
    return false;
  }
  
  return true;
}

function consumeXMLToolCapture(captured, toolNames) {
  let anyOpenFound = false;
  let bestResult = null;
  let rejectedResult = null;
  
  for (let searchFrom = 0; searchFrom < captured.length; ) {
    const tag = findToolMarkupTagOutsideIgnored(captured, searchFrom);
    if (!tag) break;
    
    if (tag.closing || tag.name !== 'tool_calls') {
      searchFrom = tag.end + 1;
      continue;
    }
    
    const closeTag = findMatchingToolMarkupClose(captured, tag);
    if (!closeTag) {
      anyOpenFound = true;
      searchFrom = tag.end + 1;
      continue;
    }
    
    const xmlBlock = captured.slice(tag.start, closeTag.end + 1);
    const prefixPart = captured.slice(0, tag.start);
    const suffixPart = captured.slice(closeTag.end + 1);
    
    const parsed = parseXMLToolCallsFromBlock(xmlBlock, toolNames);
    
    if (parsed.length > 0) {
      if (!bestResult || tag.start < bestResult.start) {
        bestResult = {
          start: tag.start,
          prefix: prefixPart,
          calls: parsed,
          suffix: suffixPart
        };
      }
      break;
    }
    
    if (!rejectedResult || tag.start < rejectedResult.start) {
      rejectedResult = {
        start: tag.start,
        prefix: prefixPart + xmlBlock,
        suffix: suffixPart
      };
    }
    
    searchFrom = tag.end + 1;
  }
  
  if (bestResult) {
    return {
      prefix: bestResult.prefix,
      calls: bestResult.calls,
      suffix: bestResult.suffix,
      ready: true
    };
  }
  
  if (anyOpenFound) {
    return { prefix: '', calls: [], suffix: '', ready: false };
  }
  
  if (rejectedResult) {
    return {
      prefix: rejectedResult.prefix,
      calls: [],
      suffix: rejectedResult.suffix,
      ready: true
    };
  }
  
  const repaired = repairMissingXMLToolCallsWrapper(captured);
  if (repaired !== captured) {
    const repairedResult = consumeXMLToolCapture(repaired, toolNames);
    if (repairedResult.ready && repairedResult.calls.length > 0) {
      return repairedResult;
    }
  }
  
  return { prefix: '', calls: [], suffix: '', ready: false };
}

function parseXMLToolCallsFromBlock(xmlBlock, toolNames) {
  const toolCalls = [];
  
  const invokeBlocks = findXMLElementBlocks(xmlBlock, 'invoke');
  
  for (const block of invokeBlocks) {
    const attrs = parseXMLTagAttributes(block.attrs);
    const name = (attrs['name'] || '').trim();
    if (!name) continue;
    
    const inner = block.body.trim();
    
    if (inner.startsWith('{')) {
      try {
        const payload = JSON.parse(inner);
        const input = payload.input || payload.parameters || {};
        toolCalls.push({ name, arguments: input });
        continue;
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
      if (input[paramName] !== undefined) {
        if (Array.isArray(input[paramName])) {
          input[paramName].push(value);
        } else {
          input[paramName] = [input[paramName], value];
        }
      } else {
        input[paramName] = value;
      }
    }
    
    toolCalls.push({ name, arguments: input });
  }
  
  return toolCalls;
}

function tryCompleteXMLCapture(state, captured, customTools, force) {
  const result = consumeXMLToolCapture(captured, customTools);
  
  if (result.ready) {
    return result;
  }
  
  if (hasOpenXMLToolTag(captured)) {
    if (force) {
      const sanitized = sanitizeLooseCDATA(captured);
      const sanitizedResult = consumeXMLToolCapture(sanitized, customTools);
      if (sanitizedResult.ready && sanitizedResult.calls.length > 0) {
        return sanitizedResult;
      }
      return { ready: true, prefix: captured, calls: [], suffix: '' };
    }
    return { ready: false, prefix: '', calls: [], suffix: '' };
  }
  
  if (shouldKeepBareInvokeCapture(captured)) {
    if (force) {
      const sanitized = sanitizeLooseCDATA(captured);
      const sanitizedResult = consumeXMLToolCapture(sanitized, customTools);
      if (sanitizedResult.ready && sanitizedResult.calls.length > 0) {
        return sanitizedResult;
      }
      return { ready: true, prefix: captured, calls: [], suffix: '' };
    }
    return { ready: false, prefix: '', calls: [], suffix: '' };
  }
  
  return { ready: true, prefix: captured, calls: [], suffix: '' };
}

function tryCompleteJSONCapture(state, captured, customTools, force) {
  const startIdx = captured.indexOf('{"tool_calls"');
  if (startIdx < 0) {
    return { ready: true, prefix: captured, calls: [], suffix: '' };
  }
  
  let depth = 0;
  let inString = false;
  let escape = false;
  let endIdx = -1;
  
  for (let i = startIdx; i < captured.length; i++) {
    const char = captured[i];
    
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
  
  if (endIdx < 0) {
    if (force || captured.length > 10000) {
      return { ready: true, prefix: captured, calls: [], suffix: '' };
    }
    return { ready: false, prefix: '', calls: [], suffix: '' };
  }
  
  let prefix = captured.slice(0, startIdx);
  const blockContent = captured.slice(startIdx, endIdx + 1);
  let suffix = captured.slice(endIdx + 1);
  
  const trimmed = enhancedTrimWrappingJSONFence(prefix, suffix);
  prefix = trimmed.prefix;
  suffix = trimmed.suffix;
  
  const parsed = parseToolCallsFromBlock(blockContent, state.mode, customTools);
  
  return {
    ready: true,
    prefix: prefix,
    calls: parsed,
    suffix: suffix
  };
}

function tryCompleteFunctionCapture(state, captured, customTools, force) {
  const startIdx = captured.indexOf('@TOOL_CALL');
  if (startIdx < 0) {
    return { ready: true, prefix: captured, calls: [], suffix: '' };
  }
  
  const pattern = /@TOOL_CALL\s+\[([^\]]+)\]\s*\{/g;
  pattern.lastIndex = startIdx;
  
  const match = pattern.exec(captured);
  if (!match) {
    if (force) {
      return { ready: true, prefix: captured, calls: [], suffix: '' };
    }
    return { ready: false, prefix: '', calls: [], suffix: '' };
  }
  
  const braceStart = match.index + match[0].length - 1;
  
  let depth = 0;
  let inString = false;
  let escape = false;
  let endIdx = -1;
  
  for (let i = braceStart; i < captured.length; i++) {
    const char = captured[i];
    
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
  
  if (endIdx < 0) {
    if (force || captured.length > 10000) {
      return { ready: true, prefix: captured, calls: [], suffix: '' };
    }
    return { ready: false, prefix: '', calls: [], suffix: '' };
  }
  
  const prefix = captured.slice(0, startIdx);
  const blockContent = captured.slice(startIdx, endIdx + 1);
  const suffix = captured.slice(endIdx + 1);
  
  const parsed = parseToolCallsFromBlock(blockContent, state.mode, customTools);
  
  return {
    ready: true,
    prefix: prefix,
    calls: parsed,
    suffix: suffix
  };
}

function tryCompleteDSMLCapture(state, captured, customTools, force) {
  const startIdx = captured.indexOf(DSML_WRAPPER_START);
  if (startIdx < 0) {
    return { ready: true, prefix: captured, calls: [], suffix: '' };
  }
  
  const endIdx = captured.indexOf(DSML_WRAPPER_END, startIdx);
  if (endIdx < 0) {
    if (force) {
      return { ready: true, prefix: captured, calls: [], suffix: '' };
    }
    return { ready: false, prefix: '', calls: [], suffix: '' };
  }
  
  const prefix = captured.slice(0, startIdx);
  const blockContent = captured.slice(startIdx, endIdx + DSML_WRAPPER_END.length);
  const suffix = captured.slice(endIdx + DSML_WRAPPER_END.length);
  
  const parsed = parseToolCallsFromBlock(blockContent, state.mode, customTools);
  
  return {
    ready: true,
    prefix: prefix,
    calls: parsed,
    suffix: suffix
  };
}

function parseToolCallsFromBlock(blockContent, mode, customTools) {
  if (mode === 1) {
    return parseXMLToolCallsFromBlock(blockContent, customTools);
  } else if (mode === 2) {
    return parseJSONToolCalls(blockContent);
  } else if (mode === 3) {
    return parseFunctionToolCalls(blockContent);
  } else if (mode === 4) {
    return parseDSMLToolCalls(blockContent);
  }
  return [];
}

function parseJSONToolCalls(text) {
  try {
    const parsed = JSON.parse(text);
    if (parsed.tool_calls && Array.isArray(parsed.tool_calls)) {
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
  } catch {
    // Ignore parse errors
  }
  return [];
}

function parseFunctionToolCalls(text) {
  const toolCalls = [];
  const pattern = /@TOOL_CALL\s+\[([^\]]+)\]\s*\{/g;
  
  let match;
  while ((match = pattern.exec(text)) !== null) {
    const name = match[1].trim();
    const braceStart = match.index + match[0].length - 1;
    
    let depth = 0;
    let inString = false;
    let escape = false;
    let endIdx = -1;
    
    for (let i = braceStart; i < text.length; i++) {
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
    
    if (endIdx === -1) continue;
    
    const paramsStr = text.substring(braceStart, endIdx + 1);
    
    let params = {};
    if (paramsStr.trim()) {
      try {
        params = JSON.parse(paramsStr);
      } catch {
        // Ignore parse errors
      }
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

function processToolSieveChunkWithDeltas(state, chunk, customTools) {
  const events = processToolSieveChunk(state, chunk, customTools);
  
  const deltaEvents = [];
  for (const event of events) {
    if (event.type === 'tool_calls') {
      for (let i = 0; i < event.calls.length; i++) {
        const call = event.calls[i];
        const delta = createToolCallDelta(
          state.currentToolIndex + i,
          call.name,
          JSON.stringify(call.arguments || {})
        );
        deltaEvents.push({ type: 'tool_call_delta', delta });
      }
      state.currentToolIndex += event.calls.length;
    } else {
      deltaEvents.push(event);
    }
  }
  
  return deltaEvents;
}

function extractIncrementalToolCallDelta(state, chunk, customTools) {
  if (!state || !state.blockType) {
    return null;
  }
  
  if (state.capturing && state.blockType === 'json') {
    return extractIncrementalJSONDelta(state, chunk, customTools);
  }
  
  return null;
}

function extractIncrementalJSONDelta(state, chunk, customTools) {
  if (!state.capture) return null;
  
  const startIdx = state.capture.indexOf('{"tool_calls"');
  if (startIdx < 0) return null;
  
  let depth = 0;
  let inString = false;
  let escape = false;
  let toolCallsArray = null;
  let toolCallsStart = -1;
  let toolCallsEnd = -1;
  
  for (let i = startIdx; i < state.capture.length; i++) {
    const char = state.capture[i];
    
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
    } else if (char === '[' && depth === 1) {
      const toolCallsKey = '"tool_calls"';
      const beforeArray = state.capture.slice(startIdx, i);
      if (beforeArray.endsWith(toolCallsKey + ':')) {
        toolCallsStart = i;
      }
    } else if (char === ']' && toolCallsStart >= 0) {
      toolCallsEnd = i;
    }
  }
  
  if (toolCallsStart >= 0 && toolCallsEnd >= 0) {
    const arrayContent = state.capture.slice(toolCallsStart + 1, toolCallsEnd);
    return parseIncrementalToolCallsArray(arrayContent, state, customTools);
  }
  
  return null;
}

function parseIncrementalToolCallsArray(arrayContent, state, customTools) {
  const deltas = [];
  let currentPos = 0;
  let currentIndex = 0;
  
  while (currentPos < arrayContent.length) {
    const objStart = arrayContent.indexOf('{', currentPos);
    if (objStart < 0) break;
    
    let depth = 0;
    let inString = false;
    let escape = false;
    let objEnd = -1;
    
    for (let i = objStart; i < arrayContent.length; i++) {
      const char = arrayContent[i];
      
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
          objEnd = i;
          break;
        }
      }
    }
    
    if (objEnd < 0) break;
    
    const objStr = arrayContent.slice(objStart, objEnd + 1);
    
    try {
      const parsed = JSON.parse(objStr);
      if (parsed.name || parsed.function?.name) {
        const name = parsed.name || parsed.function?.name || '';
        const args = parsed.arguments || parsed.function?.arguments || '';
        
        if (typeof args === 'string') {
          try {
            JSON.parse(args);
          } catch {
            const repaired = repairAndParseJSON(args);
            if (repaired.found) {
              deltas.push(createToolCallDelta(currentIndex, name, JSON.stringify(repaired.parsed)));
            } else {
              deltas.push(createToolCallDelta(currentIndex, name, args));
            }
          }
        } else {
          deltas.push(createToolCallDelta(currentIndex, name, JSON.stringify(args)));
        }
        currentIndex++;
      }
    } catch {
      // Skip invalid JSON
    }
    
    currentPos = objEnd + 1;
    
    if (arrayContent[currentPos] === ',') {
      currentPos++;
    }
  }
  
  return deltas.length > 0 ? deltas : null;
}

function resetIncrementalState(state) {
  state.toolNameSent = false;
  state.toolName = '';
  state.toolArgsStart = 0;
  state.toolArgsSent = 0;
  state.toolArgsString = false;
  state.toolArgsDone = false;
  state.currentToolIndex = 0;
}

module.exports = {
  createToolSieveState,
  createToolCallDelta,
  processToolSieveChunk,
  processToolSieveChunkWithDeltas,
  flushToolSieve,
  TOOL_CALL_BLOCK_TYPE,
  findPartialXMLToolTagStart,
  hasOpenXMLToolTag,
  shouldKeepBareInvokeCapture,
  consumeXMLToolCapture,
  parseXMLToolCallsFromBlock,
  simulateCodeFenceState,
  countFenceMarkers,
  enhancedTrimWrappingJSONFence,
  extractIncrementalToolCallDelta,
  resetIncrementalState
};
