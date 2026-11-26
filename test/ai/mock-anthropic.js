// Scriptable stand-in for the Anthropic client (same surface Bizmerk IA uses: messages.stream(params, opts)
// -> async iterable of stream events + finalMessage()). Lets the AI tests run without an API key or network.
function createMock() {
  const calls = [];
  const queue = []; // scripted responses (objects or fn(params) -> response), consumed in order
  let fallback = () => ({ text: 'Respuesta de prueba.' });

  function toMessage(r) {
    const content = [];
    if (r.text) content.push({ type: 'text', text: r.text });
    for (const t of r.tools || []) content.push({ type: 'tool_use', id: `toolu_${Math.random().toString(36).slice(2, 10)}`, name: t.name, input: t.input || {} });
    return {
      id: `msg_mock_${calls.length}`,
      type: 'message',
      role: 'assistant',
      content,
      stop_reason: r.stop_reason || (r.tools && r.tools.length ? 'tool_use' : 'end_turn'),
      usage: { input_tokens: r.inputTokens ?? 100, output_tokens: r.outputTokens ?? 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    };
  }

  const client = {
    messages: {
      stream(params, opts = {}) {
        calls.push({ params: JSON.parse(JSON.stringify(params)), opts });
        const next = queue.length ? queue.shift() : fallback;
        const spec = typeof next === 'function' ? next(params) : next;
        if (spec && spec.error) {
          const err = spec.error;
          return {
            async* [Symbol.asyncIterator]() { throw err; },
            finalMessage: async () => { throw err; },
          };
        }
        const msg = toMessage(spec || {});
        const chunks = spec && spec.text ? spec.text.match(/.{1,12}/gs) : [];
        const delay = (spec && spec.delayMs) || 0;
        return {
          async* [Symbol.asyncIterator]() {
            yield { type: 'message_start', message: { ...msg, content: [] } };
            for (const c of chunks) {
              if (opts.signal && opts.signal.aborted) { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }
              if (delay) await new Promise((r) => setTimeout(r, delay));
              yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: c } };
            }
            yield { type: 'message_delta', delta: { stop_reason: msg.stop_reason }, usage: msg.usage };
            yield { type: 'message_stop' };
          },
          finalMessage: async () => msg,
        };
      },
    },
  };

  return {
    client,
    calls,
    push(...responses) { queue.push(...responses); },
    setFallback(fn) { fallback = fn; },
    reset() { calls.length = 0; queue.length = 0; fallback = () => ({ text: 'Respuesta de prueba.' }); },
    // every tool_result text sent back to the model across all calls
    toolResults() {
      return calls.flatMap((c) => c.params.messages).filter((m) => m.role === 'user' && Array.isArray(m.content))
        .flatMap((m) => m.content).filter((b) => b.type === 'tool_result').map((b) => String(b.content));
    },
    allPromptText() { return calls.map((c) => JSON.stringify(c.params.messages)).join('\n'); },
  };
}

module.exports = { createMock };
