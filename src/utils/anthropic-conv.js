'use strict';

const { logger } = require('./logger');
const { generateUUID } = require('../services/deepseek');
const { 
  buildToolCallInstruction,
  formatToolCallsForPrompt,
  formatToolResultForPrompt,
  getToolCallMode
} = require('./tool-calls');

function normalizeAnthropicMessages(messages, system) {
  const out = [];
  
  if (system && typeof system === 'string' && system.trim()) {
    out.push({
      role: 'system',
      content: system.trim()
    });
  } else if (system && Array.isArray(system)) {
    const systemText = system.filter(block => {
      if (!block || typeof block !== 'object') return false;
      const type = block.type?.toLowerCase?.() || '';
      if (type === 'text') return true;
      return false;
    }).map(block => block.text || '').join('\n');
    if (systemText.trim()) {
      out.push({
        role: 'system',
        content: systemText.trim()
      });
    }
  }
  
  const toolCallState = {
    nameByID: {},
    lastIDByName: {},
    callIDSequence: 0
  };
  
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    
    const role = (msg.role || '').toLowerCase().trim();
    
    if (!Array.isArray(msg.content)) {
      out.push({
        role: role,
        content: typeof msg.content === 'string' ? msg.content : String(msg.content || '')
      });
      continue;
    }
    
    const textParts = [];
    let pendingThinking = '';
    const pendingToolCalls = [];
    
    for (const block of msg.content) {
      if (!block || typeof block !== 'object') continue;
      
      const type = (block.type || '').toLowerCase().trim();
      
      switch (type) {
        case 'text':
          if (block.text) {
            textParts.push(block.text);
          }
          break;
          
        case 'thinking':
          if (role === 'assistant') {
            const thinkingText = block.thinking || block.text || '';
            if (thinkingText) {
              if (pendingThinking) {
                pendingThinking += '\n' + thinkingText;
              } else {
                pendingThinking = thinkingText;
              }
            }
          } else {
            const rawText = formatUnknownBlockForPrompt(block);
            if (rawText) textParts.push(rawText);
          }
          break;
          
        case 'tool_use':
          if (role === 'assistant') {
            const toolCall = normalizeToolUseBlock(block, toolCallState);
            if (toolCall) {
              pendingToolCalls.push(toolCall);
            }
          } else {
            const rawText = formatUnknownBlockForPrompt(block);
            if (rawText) textParts.push(rawText);
          }
          break;
          
        case 'tool_result':
          if (role === 'user') {
            const toolResult = normalizeToolResultBlock(block, toolCallState);
            if (toolResult) {
              out.push(toolResult);
            }
          } else {
            const rawText = formatUnknownBlockForPrompt(block);
            if (rawText) textParts.push(rawText);
          }
          break;
          
        default:
          const rawText = formatUnknownBlockForPrompt(block);
          if (rawText) textParts.push(rawText);
      }
    }
    
    if (pendingToolCalls.length > 0) {
      if (textParts.length > 0) {
        out.push({
          role: 'assistant',
          content: textParts.join('\n'),
          reasoning_content: pendingThinking || undefined
        });
      }
      
      const toolCallMessage = {
        role: 'assistant',
        content: '',
        tool_calls: pendingToolCalls.map(tc => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: typeof tc.input === 'string' ? tc.input : JSON.stringify(tc.input || {})
          }
        }))
      };
      
      if (pendingThinking) {
        toolCallMessage.reasoning_content = pendingThinking;
        toolCallMessage.content = formatReasoningForPrompt(pendingThinking);
      }
      
      out.push(toolCallMessage);
    } else if (textParts.length > 0 || pendingThinking) {
      const message = {
        role: 'assistant',
        content: textParts.join('\n') || '',
        reasoning_content: pendingThinking || undefined
      };
      
      if (pendingThinking && !message.content) {
        message.content = formatReasoningForPrompt(pendingThinking);
      }
      
      out.push(message);
    }
  }
  
  return out;
}

function normalizeToolUseBlock(block, state) {
  if (!block) return null;
  
  const name = (block.name || '').trim();
  if (!name) return null;
  
  let callID = block.id || block.tool_use_id || '';
  if (!callID) {
    state.callIDSequence++;
    callID = `call_claude_${state.callIDSequence}`;
  }
  
  state.nameByID[callID] = name;
  state.lastIDByName[name.toLowerCase()] = callID;
  
  const input = block.input || {};
  
  return {
    id: callID,
    name: name,
    input: input
  };
}

function normalizeToolResultBlock(block, state) {
  if (!block) return null;
  
  let toolCallID = block.tool_use_id || block.tool_call_id || '';
  const name = (block.name || '').trim();
  
  if (!toolCallID && name) {
    toolCallID = state.lastIDByName[name.toLowerCase()] || '';
  }
  
  if (!toolCallID) {
    state.callIDSequence++;
    toolCallID = `call_claude_${state.callIDSequence}`;
  }
  
  let content = block.content;
  if (content === null || content === undefined) {
    content = '';
  } else if (typeof content !== 'string') {
    if (Array.isArray(content)) {
      content = content.map(c => {
        if (typeof c === 'string') return c;
        if (c && c.type === 'text') return c.text || '';
        return formatUnknownBlockForPrompt(c);
      }).join('\n');
    } else {
      content = JSON.stringify(content);
    }
  }
  
  const result = {
    role: 'tool',
    tool_call_id: toolCallID,
    content: content
  };
  
  if (name) {
    result.name = name;
    state.nameByID[toolCallID] = name;
    state.lastIDByName[name.toLowerCase()] = toolCallID;
  } else if (state.nameByID[toolCallID]) {
    result.name = state.nameByID[toolCallID];
  }
  
  if (block.is_error === true) {
    result.is_error = true;
  }
  
  return result;
}

function formatUnknownBlockForPrompt(block) {
  if (!block) return '';
  try {
    return JSON.stringify(block);
  } catch {
    return String(block);
  }
}

function formatReasoningForPrompt(reasoning) {
  if (!reasoning || !reasoning.trim()) return '';
  return `[reasoning_content]\n${reasoning.trim()}\n[/reasoning_content]`;
}

function convertAnthropicToOpenAI(normalizedMessages, tools) {
  const result = [];
  
  for (const msg of normalizedMessages) {
    const converted = {
      role: msg.role,
      content: msg.content || ''
    };
    
    if (msg.reasoning_content) {
      converted.reasoning_content = msg.reasoning_content;
    }
    
    if (msg.tool_calls) {
      converted.tool_calls = msg.tool_calls;
      converted.content = msg.content || '';
    }
    
    if (msg.role === 'tool') {
      converted.tool_call_id = msg.tool_call_id;
      if (msg.name) converted.name = msg.name;
    }
    
    result.push(converted);
  }
  
  return result;
}

function buildAnthropicToolPrompt(tools) {
  if (!tools || !Array.isArray(tools) || tools.length === 0) {
    return '';
  }
  
  const toolSchemas = [];
  const names = [];
  
  for (const tool of tools) {
    const meta = extractAnthropicToolMeta(tool);
    if (!meta.name) continue;
    
    names.push(meta.name);
    toolSchemas.push(`Tool: ${meta.name}\nDescription: ${meta.description}\nParameters: ${JSON.stringify(meta.schema)}`);
  }
  
  if (toolSchemas.length === 0) return '';
  
  const instruction = buildToolCallInstruction(names.map(n => ({ name: n })));
  
  return 'You have access to these tools:\n\n' + 
    toolSchemas.join('\n\n') + '\n\n' +
    (instruction || '');
}

function extractAnthropicToolMeta(tool) {
  if (!tool || typeof tool !== 'object') {
    return { name: '', description: '', schema: {} };
  }
  
  let name = '';
  let description = '';
  let schema = {};
  
  if (tool.name && typeof tool.name === 'string') {
    name = tool.name.trim();
  }
  
  if (tool.description && typeof tool.description === 'string') {
    description = tool.description.trim();
  }
  
  schema = tool.input_schema || tool.parameters || tool.inputSchema || {};
  
  return { name, description, schema };
}

function buildAnthropicResponse(options) {
  const { model, content, reasoningContent, toolCalls, startTime, prompt, fullContent } = options;
  
  const messageID = `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  
  const contentBlocks = [];
  
  if (reasoningContent && reasoningContent.trim()) {
    contentBlocks.push({
      type: 'thinking',
      thinking: reasoningContent.trim()
    });
  }
  
  let stopReason = 'end_turn';
  
  if (toolCalls && toolCalls.length > 0) {
    stopReason = 'tool_use';
    for (let i = 0; i < toolCalls.length; i++) {
      const tc = toolCalls[i];
      contentBlocks.push({
        type: 'tool_use',
        id: `toolu_${Date.now()}_${i}`,
        name: tc.name,
        input: tc.arguments || {}
      });
    }
  } else if (content && content.trim()) {
    contentBlocks.push({
      type: 'text',
      text: content.trim()
    });
  } else {
    contentBlocks.push({
      type: 'text',
      text: '抱歉，没有生成有效的响应内容。'
    });
  }
  
  const inputTokens = Math.ceil((prompt || '').length / 4);
  const outputTokens = Math.ceil((fullContent || content || '').length / 4);
  
  return {
    id: messageID,
    type: 'message',
    role: 'assistant',
    model: model,
    content: contentBlocks,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens
    }
  };
}

function buildAnthropicStreamEvent(eventType, data) {
  return `event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`;
}

function buildAnthropicMessageStartEvent(messageID, model, inputTokens) {
  return buildAnthropicStreamEvent('message_start', {
    type: 'message_start',
    message: {
      id: messageID,
      type: 'message',
      role: 'assistant',
      model: model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: inputTokens,
        output_tokens: 0
      }
    }
  });
}

function buildAnthropicContentBlockStartEvent(index, blockType, blockData) {
  return buildAnthropicStreamEvent('content_block_start', {
    type: 'content_block_start',
    index: index,
    content_block: {
      type: blockType,
      ...blockData
    }
  });
}

function buildAnthropicContentBlockDeltaEvent(index, deltaType, deltaData) {
  return buildAnthropicStreamEvent('content_block_delta', {
    type: 'content_block_delta',
    index: index,
    delta: {
      type: deltaType,
      ...deltaData
    }
  });
}

function buildAnthropicContentBlockStopEvent(index) {
  return buildAnthropicStreamEvent('content_block_stop', {
    type: 'content_block_stop',
    index: index
  });
}

function buildAnthropicMessageDeltaEvent(outputTokens, stopReason) {
  return buildAnthropicStreamEvent('message_delta', {
    type: 'message_delta',
    delta: {
      stop_reason: stopReason,
      stop_sequence: null
    },
    usage: {
      output_tokens: outputTokens
    }
  });
}

function buildAnthropicMessageStopEvent() {
  return buildAnthropicStreamEvent('message_stop', {
    type: 'message_stop'
  });
}

function buildAnthropicPingEvent() {
  return buildAnthropicStreamEvent('ping', {
    type: 'ping'
  });
}

function buildAnthropicErrorEvent(errorType, message) {
  return buildAnthropicStreamEvent('error', {
    type: 'error',
    error: {
      type: errorType,
      message: message
    }
  });
}

module.exports = {
  normalizeAnthropicMessages,
  convertAnthropicToOpenAI,
  buildAnthropicToolPrompt,
  extractAnthropicToolMeta,
  buildAnthropicResponse,
  buildAnthropicStreamEvent,
  buildAnthropicMessageStartEvent,
  buildAnthropicContentBlockStartEvent,
  buildAnthropicContentBlockDeltaEvent,
  buildAnthropicContentBlockStopEvent,
  buildAnthropicMessageDeltaEvent,
  buildAnthropicMessageStopEvent,
  buildAnthropicPingEvent,
  buildAnthropicErrorEvent,
  formatReasoningForPrompt,
  normalizeToolUseBlock,
  normalizeToolResultBlock
};