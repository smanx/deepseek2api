'use strict';

const { logger } = require('../utils/logger');
const { CONFIG, getDeepSeekHeaders, CHAT_FORMAT, OUTPUT_INTEGRITY_GUARD } = require('../config');
const { maskEmail } = require('./auth');
const { ServerError } = require('../utils/errors');
const { 
  isToolCallEnabled, 
  getToolCallMode, 
  buildToolCallInstruction,
  parseToolCallsFromResponse,
  processMessagesWithToolCalls,
  injectToolCallInstruction
} = require('../utils/tool-calls');
const {
  createToolSieveState,
  processToolSieveChunk,
  flushToolSieve
} = require('../tool-sieve');

class DeepSeekService {
  constructor() {
  }
  
  resetState() {
  }
  
  messagesPrepare(messages) {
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

    const hasOutputIntegrityGuard = processed.some(m => 
      m.role === OUTPUT_INTEGRITY_GUARD.role && m.text === OUTPUT_INTEGRITY_GUARD.text
    );

    let fullMessages = processed;
    if (isToolCallEnabled() && !hasOutputIntegrityGuard) {
      fullMessages = [OUTPUT_INTEGRITY_GUARD, ...processed];
    }

    const merged = [fullMessages[0]];
    for (let i = 1; i < fullMessages.length; i++) {
      if (fullMessages[i].role === merged[merged.length - 1].role) {
        merged[merged.length - 1].text += '\n\n' + fullMessages[i].text;
      } else {
        merged.push(fullMessages[i]);
      }
    }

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
  
  extractContentFromSSE(sseData, state) {
    const lines = sseData.split('\n');

    for (const line of lines) {
      if (line.startsWith('data: ')) {
        const dataStr = line.slice(6).trim();
        if (dataStr === '' || dataStr === '[DONE]') continue;

        try {
          const data = JSON.parse(dataStr);
          this.handleOpObjForContent(data, state);
        } catch (e) {
          logger.debug(`SSE JSON 解析失败: ${dataStr.slice(0, 200)}`);
        }
      }
    }
  }
  
  handleOpObjForContent(obj, state) {
    if (!obj || typeof obj !== "object") return;
    
    if (obj.v && typeof obj.v === "string" && !obj.p) {
      if (state.activeType === 'THINK') {
        state.reasoningContent += obj.v;
      } else if (state.activeType === 'RESPONSE') {
        state.responseContent += obj.v;
      }
      return;
    }
    
    if (obj.v && typeof obj.v === "object" && !obj.p) {
      const resp = obj.v.response;
      if (resp && Array.isArray(resp.fragments)) {
        for (const frag of resp.fragments) {
          const fragType = frag?.type;
          if (fragType) state.activeType = fragType;
          if (typeof frag?.content === "string") {
            if (fragType === 'THINK') {
              state.reasoningContent += frag.content;
            } else {
              state.responseContent += frag.content;
            }
          }
        }
      }
      return;
    }
    
    const p = obj.p;
    const o = obj.o;
    const v = obj.v;
    
    if (p === "response" && o === "BATCH" && Array.isArray(v)) {
      for (const item of v) {
        this.handleOpObjForContent(item, state);
      }
      return;
    }
    
    if ((p === "fragments" || p === "response/fragments") && o === "APPEND" && Array.isArray(v)) {
      for (const frag of v) {
        const fragType = frag?.type;
        if (fragType) state.activeType = fragType;
        if (typeof frag?.content === "string") {
          if (fragType === 'THINK') {
            state.reasoningContent += frag.content;
          } else {
            state.responseContent += frag.content;
          }
        }
      }
      return;
    }
    
    if (p === "response/fragments/-1/content" && typeof v === "string") {
      if (!state.activeType) state.activeType = "RESPONSE";
      if (state.activeType === 'THINK') {
        state.reasoningContent += v;
      } else {
        state.responseContent += v;
      }
      return;
    }
  }
  
  parseStreamTokens(obj, state) {
    const tokens = [];
    if (!obj || typeof obj !== "object") return tokens;
    
    if (obj.v && typeof obj.v === "string" && !obj.p) {
      if (state.activeType) {
        tokens.push({ content: obj.v, type: state.activeType });
      }
      return tokens;
    }
    
    if (obj.v && typeof obj.v === "object" && !obj.p) {
      const resp = obj.v.response;
      if (resp && Array.isArray(resp.fragments)) {
        for (const frag of resp.fragments) {
          const fragType = frag?.type;
          if (fragType) state.activeType = fragType;
          if (typeof frag?.content === "string") {
            tokens.push({ content: frag.content, type: fragType || state.activeType });
          }
        }
      }
      return tokens;
    }
    
    const p = obj.p;
    const o = obj.o;
    const v = obj.v;
    
    if (p === "response" && o === "BATCH" && Array.isArray(v)) {
      for (const item of v) {
        tokens.push(...this.parseStreamTokens(item, state));
      }
      return tokens;
    }
    
    if ((p === "fragments" || p === "response/fragments") && o === "APPEND" && Array.isArray(v)) {
      for (const frag of v) {
        const fragType = frag?.type;
        if (fragType) state.activeType = fragType;
        if (typeof frag?.content === "string") {
          tokens.push({ content: frag.content, type: fragType || state.activeType });
        }
      }
      return tokens;
    }
    
    if (p === "response/fragments/-1/content" && typeof v === "string") {
      if (!state.activeType) state.activeType = "RESPONSE";
      tokens.push({ content: v, type: state.activeType });
      return tokens;
    }
    
    return tokens;
  }
  
  async makeRequest(requestBody, headers) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), CONFIG.chat.requestTimeout);
    
    logger.debug('========== 发送请求到 DeepSeek ==========');
    logger.debug('URL:', CONFIG.deepseek.apiUrl);
    logger.debug('请求体:', JSON.stringify(requestBody, null, 2));
    logger.debug('=========================================');
    
    const response = await fetch(CONFIG.deepseek.apiUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
      signal: controller.signal
    });
    
    clearTimeout(timeoutId);

    if (!response.ok) {
      const errorBody = await response.text();
      logger.error(`DeepSeek API HTTP ${response.status}: ${errorBody}`);
      throw new ServerError(
        `DeepSeek API 返回错误 (${response.status}): ${errorBody.slice(0, 500)}`,
        'deepseek_api_error'
      );
    }

    const state = { activeType: null, reasoningContent: '', responseContent: '' };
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
        
        this.extractContentFromSSE(chunkStr, state);
      }
    } catch (error) {
      logger.error('Stream reading error:', error.message);
    }

    return { 
      reasoningContent: state.reasoningContent, 
      responseContent: state.responseContent, 
      startTime, 
      rawData 
    };
  }
  
  async makeStreamRequest(requestBody, headers, res, model, includeReasoning, customTools) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), CONFIG.chat.requestTimeout);
    
    logger.debug('========== [流式] 发送请求到 DeepSeek ==========');
    logger.debug('URL:', CONFIG.deepseek.apiUrl);
    logger.debug('请求体:', JSON.stringify(requestBody, null, 2));
    logger.debug('================================================');
    
    const response = await fetch(CONFIG.deepseek.apiUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
      signal: controller.signal
    });
    
    clearTimeout(timeoutId);

    const streamState = { activeType: null };
    const startTime = Date.now();
    let firstChunk = true;
    let rawData = '';
    let headersSent = false;
    let hasContent = false;
    
    const toolCallMode = getToolCallMode();
    const toolSieveState = isToolCallEnabled() && customTools && customTools.length > 0
      ? createToolSieveState(toolCallMode)
      : null;
    
    let allToolCalls = [];
    let accumulatedText = '';

    const reader = response.body.getReader();
    const decoder = new TextDecoder();

    const self = this;

    function sendTextEvent(text, isReasoning = false) {
      const delta = firstChunk 
        ? { role: 'assistant', content: text }
        : { content: text };
      
      if (includeReasoning && isReasoning) {
        delta.reasoning_content = text;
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

    function sendToolCallEvent(calls) {
      for (let i = 0; i < calls.length; i++) {
        const tc = calls[i];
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
                index: allToolCalls.length + i,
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
    }

    return new Promise((resolve, reject) => {
      const processChunk = async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              if (headersSent) {
                if (toolSieveState) {
                  const flushEvents = flushToolSieve(toolSieveState, customTools);
                  for (const event of flushEvents) {
                    if (event.type === 'text' && event.text) {
                      accumulatedText += event.text;
                      sendTextEvent(event.text);
                    } else if (event.type === 'tool_calls' && event.calls) {
                      allToolCalls = allToolCalls.concat(event.calls);
                      sendToolCallEvent(event.calls);
                    }
                  }
                }
                
                logger.debug('========== [流式] 流结束 ==========');
                logger.debug('累积文本:', accumulatedText);
                logger.debug('工具调用数量:', allToolCalls.length);
                logger.debug('====================================');
                
                if (allToolCalls.length > 0) {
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
                  resolve({ rawData, accumulatedText, hasError: false, headersSent, toolCalls: allToolCalls });
                } else {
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
                  resolve({ rawData, accumulatedText, hasError: false, headersSent });
                }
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
                  const tokens = self.parseStreamTokens(data, streamState);
                   
                  for (const token of tokens) {
                    if (token.content && token.content.trim() !== '') {
                      hasContent = true;
                      const content = token.content;
                      const isReasoning = token.type === 'THINK';
                      
                      if (toolSieveState) {
                        const events = processToolSieveChunk(toolSieveState, content, customTools);
                        
                        for (const event of events) {
                          if (event.type === 'text' && event.text) {
                            accumulatedText += event.text;
                            sendTextEvent(event.text, isReasoning);
                          } else if (event.type === 'tool_calls' && event.calls) {
                            allToolCalls = allToolCalls.concat(event.calls);
                            sendToolCallEvent(event.calls);
                          }
                        }
                      } else {
                        accumulatedText += content;
                        sendTextEvent(content, isReasoning);
                      }
                    }
                  }
                } catch (e) {}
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
  
  processMessages(messages, customTools) {
    let processedMessages = messages;
    
    if (isToolCallEnabled() && customTools && customTools.length > 0) {
      processedMessages = processMessagesWithToolCalls(messages, customTools);
    } else {
      const toolCallInstruction = buildToolCallInstruction(customTools);
      if (toolCallInstruction) {
        processedMessages = injectToolCallInstruction(messages, toolCallInstruction);
      }
    }
    
    return this.messagesPrepare(processedMessages);
  }
  
  async makeAnthropicStreamRequest(requestBody, headers, res, model, thinkingEnabled, customTools, promptTokenText) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), CONFIG.chat.requestTimeout);
    
    logger.debug('========== [Anthropic流式] 发送请求到 DeepSeek ==========');
    logger.debug('URL:', CONFIG.deepseek.apiUrl);
    logger.debug('请求体:', JSON.stringify(requestBody, null, 2));
    logger.debug('=======================================================');
    
    const response = await fetch(CONFIG.deepseek.apiUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
      signal: controller.signal
    });
    
    clearTimeout(timeoutId);

    const streamState = { activeType: null };
    const startTime = Date.now();
    const messageID = `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    let rawData = '';
    let headersSent = false;
    let hasContent = false;
    
    const toolCallMode = getToolCallMode();
    const toolSieveState = isToolCallEnabled() && customTools && customTools.length > 0
      ? createToolSieveState(toolCallMode)
      : null;
    
    let allToolCalls = [];
    let accumulatedText = '';
    let accumulatedThinking = '';
    
    let nextBlockIndex = 0;
    let thinkingBlockOpen = false;
    let thinkingBlockIndex = -1;
    let textBlockOpen = false;
    let textBlockIndex = -1;
    
    const inputTokens = Math.ceil((promptTokenText || '').length / 4);

    const reader = response.body.getReader();
    const decoder = new TextDecoder();

    const self = this;

    function sendAnthropicEvent(eventType, data) {
      res.write(`event: ${eventType}\n`);
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    }

    function sendMessageStart() {
      sendAnthropicEvent('message_start', {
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

    function sendContentBlockStart(index, blockType, blockData) {
      sendAnthropicEvent('content_block_start', {
        type: 'content_block_start',
        index: index,
        content_block: {
          type: blockType,
          ...blockData
        }
      });
    }

    function sendContentBlockDelta(index, deltaType, deltaData) {
      sendAnthropicEvent('content_block_delta', {
        type: 'content_block_delta',
        index: index,
        delta: {
          type: deltaType,
          ...deltaData
        }
      });
    }

    function sendContentBlockStop(index) {
      sendAnthropicEvent('content_block_stop', {
        type: 'content_block_stop',
        index: index
      });
    }

    function sendToolUseBlock(index, toolCall) {
      sendContentBlockStart(index, 'tool_use', {
        id: `toolu_${Date.now()}_${index}`,
        name: toolCall.name,
        input: {}
      });
      sendContentBlockDelta(index, 'input_json_delta', {
        partial_json: JSON.stringify(toolCall.arguments || {})
      });
      sendContentBlockStop(index);
    }

    function closeThinkingBlock() {
      if (thinkingBlockOpen) {
        sendContentBlockStop(thinkingBlockIndex);
        thinkingBlockOpen = false;
      }
    }

    function closeTextBlock() {
      if (textBlockOpen) {
        sendContentBlockStop(textBlockIndex);
        textBlockOpen = false;
      }
    }

    function sendTextDelta(text) {
      closeThinkingBlock();
      if (!textBlockOpen) {
        textBlockIndex = nextBlockIndex;
        nextBlockIndex++;
        sendContentBlockStart(textBlockIndex, 'text', { text: '' });
        textBlockOpen = true;
      }
      sendContentBlockDelta(textBlockIndex, 'text_delta', { text: text });
    }

    function sendThinkingDelta(text) {
      if (!thinkingEnabled) return;
      closeTextBlock();
      if (!thinkingBlockOpen) {
        thinkingBlockIndex = nextBlockIndex;
        nextBlockIndex++;
        sendContentBlockStart(thinkingBlockIndex, 'thinking', { thinking: '' });
        thinkingBlockOpen = true;
      }
      sendContentBlockDelta(thinkingBlockIndex, 'thinking_delta', { thinking: text });
    }

    function sendPing() {
      sendAnthropicEvent('ping', { type: 'ping' });
    }

    function sendError(message) {
      sendAnthropicEvent('error', {
        type: 'error',
        error: {
          type: 'api_error',
          message: message
        }
      });
    }

    function finalize(stopReason, outputTokens) {
      closeThinkingBlock();
      closeTextBlock();
      
      if (allToolCalls.length > 0) {
        for (let i = 0; i < allToolCalls.length; i++) {
          const tc = allToolCalls[i];
          const idx = nextBlockIndex;
          nextBlockIndex++;
          sendToolUseBlock(idx, tc);
        }
        stopReason = 'tool_use';
      }
      
      sendAnthropicEvent('message_delta', {
        type: 'message_delta',
        delta: {
          stop_reason: stopReason,
          stop_sequence: null
        },
        usage: {
          output_tokens: outputTokens
        }
      });
      
      sendAnthropicEvent('message_stop', { type: 'message_stop' });
    }

    return new Promise((resolve, reject) => {
      const processChunk = async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              if (headersSent) {
                if (toolSieveState) {
                  const flushEvents = flushToolSieve(toolSieveState, customTools);
                  for (const event of flushEvents) {
                    if (event.type === 'text' && event.text) {
                      accumulatedText += event.text;
                      sendTextDelta(event.text);
                    } else if (event.type === 'tool_calls' && event.calls) {
                      allToolCalls = allToolCalls.concat(event.calls);
                    }
                  }
                }
                
                logger.debug('========== [Anthropic流式] 流结束 ==========');
                logger.debug('累积文本:', accumulatedText);
                logger.debug('累积思考:', accumulatedThinking);
                logger.debug('工具调用数量:', allToolCalls.length);
                logger.debug('============================================');
                
                const outputTokens = Math.ceil((accumulatedText.length + accumulatedThinking.length) / 4);
                const stopReason = allToolCalls.length > 0 ? 'tool_use' : 'end_turn';
                finalize(stopReason, outputTokens);
                res.end();
                resolve({ rawData, accumulatedText, accumulatedThinking, hasError: false, headersSent, toolCalls: allToolCalls });
              } else if (!hasContent) {
                resolve({ rawData, accumulatedText, accumulatedThinking, hasError: true, headersSent: false });
              } else {
                resolve({ rawData, accumulatedText, accumulatedThinking, hasError: false, headersSent });
              }
              return;
            }
            
            const chunkStr = decoder.decode(value, { stream: true });
            rawData += chunkStr;

            if (rawData.includes('INVALID_POW_RESPONSE') || rawData.includes('"code":40301')) {
              resolve({ rawData, accumulatedText, accumulatedThinking, hasError: true, headersSent: false });
              return;
            }

            if (!headersSent) {
              res.writeHead(200, {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                'Connection': 'keep-alive',
                'X-Accel-Buffering': 'no'
              });
              headersSent = true;
              sendMessageStart();
            }

            const lines = chunkStr.split('\n');
            for (const line of lines) {
              if (line.startsWith('data: ')) {
                const dataStr = line.slice(6).trim();
                if (dataStr === '' || dataStr === '[DONE]') continue;

                try {
                  const data = JSON.parse(dataStr);
                  const tokens = self.parseStreamTokens(data, streamState);
                   
                  for (const token of tokens) {
                    if (token.content && token.content.trim() !== '') {
                      hasContent = true;
                      const content = token.content;
                      const isReasoning = token.type === 'THINK';
                      
                      if (toolSieveState) {
                        const events = processToolSieveChunk(toolSieveState, content, customTools);
                        
                        for (const event of events) {
                          if (event.type === 'text' && event.text) {
                            if (isReasoning) {
                              accumulatedThinking += event.text;
                              sendThinkingDelta(event.text);
                            } else {
                              accumulatedText += event.text;
                              sendTextDelta(event.text);
                            }
                          } else if (event.type === 'tool_calls' && event.calls) {
                            allToolCalls = allToolCalls.concat(event.calls);
                          }
                        }
                      } else {
                        if (isReasoning) {
                          accumulatedThinking += content;
                          sendThinkingDelta(content);
                        } else {
                          accumulatedText += content;
                          sendTextDelta(content);
                        }
                      }
                    }
                  }
                } catch (e) {}
              }
            }
          }
        } catch (err) {
          logger.debug('========== [Anthropic流式] 客户端终止或发生错误 ==========');
          logger.debug('错误类型:', err.name || 'Unknown');
          logger.debug('错误信息:', err.message);
          logger.debug('已发送响应头:', headersSent);
          logger.debug('=============================================================');
          
          if (headersSent) {
            sendError(err.message);
            res.end();
          }
          reject(err);
        }
      };
      
      processChunk();
    });
  }
  
  buildRequestBody(options) {
    const {
      chatSessionId,
      prompt,
      modelType,
      thinkingEnabled,
      searchEnabled,
      temperature,
      maxTokens,
      extraParams
    } = options;
    
    return {
      chat_session_id: chatSessionId,
      parent_message_id: null,
      model_type: modelType,
      prompt: prompt,
      ref_file_ids: [],
      thinking_enabled: thinkingEnabled,
      search_enabled: searchEnabled,
      preempt: false,
      temperature: temperature || CONFIG.chat.defaultTemperature,
      max_tokens: maxTokens || CONFIG.chat.defaultMaxTokens,
      top_p: extraParams?.top_p || CONFIG.chat.defaultTopP,
      presence_penalty: extraParams?.presence_penalty || CONFIG.chat.defaultPresencePenalty,
      frequency_penalty: extraParams?.frequency_penalty || CONFIG.chat.defaultFrequencyPenalty,
      stop: extraParams?.stop || null
    };
  }
}

function generateUUID() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
    const r = Math.random() * 16 | 0;
    const v = c === 'x' ? r : (r & 0x3 | 0x8);
    return v.toString(16);
  });
}

const deepSeekService = new DeepSeekService();

module.exports = {
  DeepSeekService,
  deepSeekService,
  generateUUID
};
