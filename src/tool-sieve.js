'use strict';

const TOOL_CALL_BLOCK_TYPE = {
  1: 'xml',
  2: 'json',
  3: 'function',
  4: 'dsml'
};

const XML_PATTERNS = {
  1: { start: '<tool_calls>', end: '</tool_calls>' }
};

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
    accumulatedText: ''
  };
}

function processToolSieveChunk(state, chunk, customTools) {
  if (!state || !state.blockType) {
    return [{ type: 'text', text: chunk }];
  }
  
  if (chunk) {
    state.pending += chunk;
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
    const pattern = XML_PATTERNS[state.mode];
    if (pattern) {
      const idx = text.indexOf(pattern.start);
      if (idx >= 0) {
        return { found: true, index: idx, hold: false };
      }
      const partialIdx = findPartialTagStart(text, pattern.start);
      if (partialIdx >= 0) {
        return { found: false, index: -1, hold: true };
      }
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
    const pattern = '<|DSML|tool_calls>';
    const idx = text.indexOf(pattern);
    if (idx >= 0) {
      return { found: true, index: idx, hold: false };
    }
    const partialIdx = findPartialTagStart(text, pattern);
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
    const pattern = XML_PATTERNS[state.mode];
    if (pattern) {
      holdIdx = findPartialTagStart(text, pattern.start);
    }
  } else if (blockType === 'json') {
    holdIdx = findPartialTagStart(text, '{"tool_calls"');
  } else if (blockType === 'function') {
    holdIdx = findPartialTagStart(text, '@TOOL_CALL');
  } else if (blockType === 'dsml') {
    holdIdx = findPartialTagStart(text, '<|DSML|tool_calls>');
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

function tryCompleteXMLCapture(state, captured, customTools, force) {
  const pattern = XML_PATTERNS[state.mode];
  if (!pattern) {
    return { ready: true, prefix: captured, calls: [], suffix: '' };
  }
  
  const startIdx = captured.indexOf(pattern.start);
  if (startIdx < 0) {
    return { ready: true, prefix: captured, calls: [], suffix: '' };
  }
  
  const endIdx = captured.indexOf(pattern.end, startIdx);
  if (endIdx < 0) {
    if (force) {
      return { ready: true, prefix: captured, calls: [], suffix: '' };
    }
    return { ready: false, prefix: '', calls: [], suffix: '' };
  }
  
  const prefix = captured.slice(0, startIdx);
  const blockContent = captured.slice(startIdx, endIdx + pattern.end.length);
  const suffix = captured.slice(endIdx + pattern.end.length);
  
  const parsed = parseToolCallsFromBlock(blockContent, state.mode, customTools);
  
  return {
    ready: true,
    prefix: prefix,
    calls: parsed,
    suffix: suffix
  };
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
  const startPattern = '<|DSML|tool_calls>';
  const endPattern = '</|DSML|tool_calls>';
  
  const startIdx = captured.indexOf(startPattern);
  if (startIdx < 0) {
    return { ready: true, prefix: captured, calls: [], suffix: '' };
  }
  
  const endIdx = captured.indexOf(endPattern, startIdx);
  if (endIdx < 0) {
    if (force) {
      return { ready: true, prefix: captured, calls: [], suffix: '' };
    }
    return { ready: false, prefix: '', calls: [], suffix: '' };
  }
  
  const prefix = captured.slice(0, startIdx);
  const blockContent = captured.slice(startIdx, endIdx + endPattern.length);
  const suffix = captured.slice(endIdx + endPattern.length);
  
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
    return parseXMLToolCalls(blockContent);
  } else if (mode === 2) {
    return parseJSONToolCalls(blockContent);
  } else if (mode === 3) {
    return parseFunctionToolCalls(blockContent);
  } else if (mode === 4) {
    return parseDSMLToolCalls(blockContent);
  }
  return [];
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
  } catch (e) {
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
      } catch (e) {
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

module.exports = {
  createToolSieveState,
  processToolSieveChunk,
  flushToolSieve,
  TOOL_CALL_BLOCK_TYPE,
  XML_PATTERNS
};
