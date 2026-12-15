import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'chat-tools-'));
const requests = [], queue = [], logs = [];
const server = http.createServer(async (req, res) => {
  let raw = '';
  for await (const b of req) raw += b;
  requests.push(JSON.parse(raw));
  const response = queue.shift() || { status: 403 };
  if (response.chunks) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const delta of response.chunks) {
      res.write('data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  } else {
    res.writeHead(response.status || 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(response));
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port;
const originalFetch = globalThis.fetch;
const originalLog = console.log;
const compat = 'openai-compatible';
Object.assign(process.env, {
  DB_PATH: join(root, 'test.db'), LOG_DIR: root, CHAT_PROVIDER: compat, CHAT_MODEL: 'test-model',
  OPENAI_COMPATIBLE_BASE_URL: base + '/v1', OPENAI_COMPATIBLE_API_KEY: 'secret-key',
  GEMINI_API_KEY: 'secret-key', ANTHROPIC_API_KEY: 'secret-key', CHAT_STREAM: 'false',
  CHAT_TOOL_CALLING_ENABLED: 'auto', PROVIDER_RETRY_MAX: '1', PROVIDER_RETRY_BASE_DELAY_MS: '0',
});
const name = 'resend_photo';
const tools = [{ name, description: 'send', parameters: {
  type: 'object', additionalProperties: false, properties: { photo_id: { type: 'string', default: '' } },
} }];
const toolResult = { status: 'delivered' };
const outcome = { toolResult, fallbackReply: '已发啦' };
const args = { photo_id: 'abc' };
const call = { id: 'call-id', type: 'function', function: { name, arguments: JSON.stringify(args) } };
const completion = (message, finish_reason = 'stop') => ({
  choices: [{ message, finish_reason }], usage: { prompt_tokens: 9, completion_tokens: 3 },
});
const first = completion({ content: null, tool_calls: [call] }, 'tool_calls');
const last = completion({ content: '[北京时间 2026-12-15 09:10]（微笑）看看吧' });
const invoked = [];
const executeTool = async action => { invoked.push(action); return outcome; };
let db;
try {
  globalThis.fetch = (url, options) => originalFetch(base + new URL(url).pathname, options);
  console.log = (...line) => logs.push(line.join(' '));
  const { chatComplete, resetToolCapabilityCache, isToolCallingSupported } = await import('../src/providers/chat.mjs');
  const { normalizeChatResponse, chatFailureMetadata } = await import('../src/chat_response.mjs');
  const { generateReplyWithTools } = await import('../src/ai.mjs');
  db = (await import('../src/db.mjs')).getDb();
  const request = { system: 'secret-prompt', messages: [{ role: 'user', content: '照片呢' }], tools };
  const reply = (options = {}) => generateReplyWithTools('secret-prompt', [], '照片呢', { safetyLevel: 'medium' },
    { tools, executeTool, accountId: 1, searchContext: '', ...options });

  for (const finishReason of ['tool_calls', 'tool_use', 'function_call']) {
    assert.throws(() => normalizeChatResponse({ text: 'text', finishReason }), { code: 'unsupported_tool_call', retryable: false });
  }
  for (const bad of ['{', '[]', 'null', 2]) {
    const r = normalizeChatResponse({ allowTools: true, toolCalls: [{ name, arguments: bad }] });
    assert.equal(r.tool_calls[0].arguments._parseError, true);
  }

  db.pragma('foreign_keys = OFF');
  queue.push(first, last);
  const result = await reply();
  assert.equal(result.reply, '看看吧');
  assert.deepEqual(result.toolOutcomes, [outcome]);
  assert.deepEqual(invoked, [{ id: call.id, name, arguments: args }]);
  assert.deepEqual(requests[0].tools, [{ type: 'function', function: tools[0] }]);
  assert.equal(requests[0].tool_choice, 'auto');
  assert.equal(requests[0].temperature, 0.6);
  assert.deepEqual(requests[1].messages.slice(-2), [
    { role: 'assistant', content: null, tool_calls: [call] },
    { role: 'tool', tool_call_id: call.id, content: JSON.stringify(toolResult) },
  ]);
  assert.deepEqual(db.prepare('SELECT prompt_tokens, completion_tokens, message_count FROM ai_usage_daily').get(),
    { prompt_tokens: 18, completion_tokens: 6, message_count: 1 });

  process.env.CHAT_STREAM = 'true';
  queue.push({ chunks: [
    { tool_calls: [{ index: 1, id: 'b', function: { name: 'other', arguments: '{"z":' } }] },
    { tool_calls: [{ index: 0, id: 'a', function: { name, arguments: '{"photo' } }] },
    { tool_calls: [{ index: 0, function: { arguments: '_id":"abc"}' } }, { index: 1, function: { arguments: '1}' } }] },
  ] });
  assert.deepEqual((await chatComplete(request)).tool_calls, [
    { id: 'a', name, arguments: args }, { id: 'b', name: 'other', arguments: { z: 1 } },
  ]);
  process.env.CHAT_STREAM = 'false';
  queue.push(completion({ tool_calls: [
    { ...call, function: { name: 'not_allowed', arguments: '{}' } },
    { ...call, function: { name, arguments: '{' } }, call, { ...call, id: 'extra' },
  ] }, 'tool_calls'), first);
  assert.equal((await reply({ maxToolRounds: 99 })).reply, outcome.fallbackReply);
  assert.equal(invoked.length, 2);
  assert.equal(requests.at(-1).messages.at(-2).tool_calls.length, 1);

  process.env.CHAT_PROVIDER = 'anthropic';
  const block = { type: 'tool_use', id: 'id-a', name, input: args };
  queue.push({ content: [block], stop_reason: 'tool_use' }, { content: [{ type: 'text', text: 'done' }] });
  assert.equal((await reply()).reply, 'done');
  assert.deepEqual(requests.at(-2).tools[0].input_schema, tools[0].parameters);
  assert.deepEqual(requests.at(-1).messages.slice(-2), [
    { role: 'assistant', content: [block] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: block.id, content: JSON.stringify(toolResult) }] },
  ]);
  process.env.CHAT_PROVIDER = 'gemini';
  const part = { functionCall: { name, args }, thoughtSignature: 'secret-signature' };
  const gemini = value => ({ candidates: [{ content: { parts: [value] } }] });
  queue.push(gemini(part), gemini({ text: 'done' }));
  assert.equal((await reply()).reply, 'done');
  assert.deepEqual(requests.at(-2).tools[0].functionDeclarations[0].parameters, {
    type: 'object', properties: { photo_id: { type: 'string' } },
  });
  assert.deepEqual(requests.at(-1).contents.slice(-2), [
    { role: 'model', parts: [part] },
    { role: 'user', parts: [{ functionResponse: { name, response: toolResult } }] },
  ]);
  for (const sent of requests.filter(r => r.messages?.at(-1)?.role === 'tool' || r.messages?.at(-1)?.content?.[0]?.type === 'tool_result'
    || r.contents?.at(-1)?.parts[0].functionResponse)) {
    assert.ok(!sent.tools && !sent.tool_choice && !sent.toolConfig);
  }

  for (const [provider, status] of [[compat, 400], ['anthropic', 422], ['gemini', 501], [compat, 501]]) {
    resetToolCapabilityCache();
    process.env.CHAT_PROVIDER = provider;
    const before = requests.length;
    queue.push({ status, error: { message: 'Unsupported tool_choice secret-body' } });
    assert.equal((await reply()).toolsUnsupported, true);
    assert.equal(isToolCallingSupported(), false);
    await assert.rejects(chatComplete(request), { code: 'tools_unsupported', retryable: false });
    assert.equal(requests.length, before + 1);
  }
  process.env.CHAT_TOOL_CALLING_ENABLED = 'true';
  queue.push(last);
  assert.equal((await reply()).reply, '看看吧');
  queue.push({ status: 400, error: { message: 'invalid model secret-body' } });
  await assert.rejects(chatComplete(request), err => chatFailureMetadata(err).code === 'http_error'
    && !err.message.includes('secret-body') && err.status === 400);
  resetToolCapabilityCache();
  process.env.CHAT_TOOL_CALLING_ENABLED = 'false';
  const before = requests.length;
  assert.deepEqual(await reply(), { reply: null, toolsUnsupported: true, toolCalls: [], toolOutcomes: [] });
  assert.equal(requests.length, before);
  assert.equal(queue.length, 0);
  assert.doesNotMatch(logs.join('\n'), /secret-(key|prompt|body|signature)/);
  originalLog('chat tools: OpenAI, streaming, Anthropic, Gemini, one execution, usage, fallback and redaction passed');
} finally {
  console.log = originalLog;
  globalThis.fetch = originalFetch;
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  db?.close();
  rmSync(root, { recursive: true, force: true });
}
