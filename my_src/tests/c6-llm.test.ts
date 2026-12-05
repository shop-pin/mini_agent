// 聚合器（assembleStream）、路由表、sideCall 兜底聚合、llm/stream 瀑布的单测。
// anthropic 适配器的全链路由 mock 场景背书（side call 线格式锚在 7/15/26）。
// 运行：npm run cordis（tsc && node --test "dist/cordis-tests/*.test.js"）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '../src/core/context.js'
import { LlmRuntime, assembleStream, type LlmAdapter, type StreamChunk } from '../src/llm/llm.js'

async function* chunks(list: StreamChunk[]): AsyncIterable<StreamChunk> {
  for (const c of list) yield c
}

test('assembleStream：text/tool 聚合、usage/finish、空 json 视作 {}', async () => {
  const s = await assembleStream(chunks([
    { t: 'block-start', kind: 'text' },
    { t: 'text-delta', text: 'He' }, { t: 'text-delta', text: 'llo' },
    { t: 'block-end' },
    { t: 'block-start', kind: 'tool', id: 't1', name: 'read_file' },
    { t: 'tool-call-delta', partialJson: '{"file_pa' }, { t: 'tool-call-delta', partialJson: 'th":"x"}' },
    { t: 'block-end' },
    { t: 'block-start', kind: 'tool', id: 't2', name: 'list_files' },
    { t: 'block-end' },
    { t: 'usage', usage: { input: 10, output: 5, cacheRead: 100, cacheCreation: 0 } },
    { t: 'finish', reason: 'tool_use' },
  ]))
  const [text, t1, t2] = s.content as any[]
  assert.equal(text.text, 'Hello')
  assert.deepEqual(t1.input, { file_path: 'x' })
  assert.deepEqual(t2.input, {})
  assert.deepEqual(s.usage, { input: 10, output: 5, cacheRead: 100, cacheCreation: 0 })
  assert.equal(s.finishReason, 'tool_use')
})

test('assembleStream：onText 收到逐段 delta（流式打印口）', async () => {
  const seen: string[] = []
  await assembleStream(chunks([
    { t: 'block-start', kind: 'text' },
    { t: 'text-delta', text: 'a' }, { t: 'text-delta', text: 'b' },
    { t: 'block-end' },
  ]), (t) => seen.push(t))
  assert.deepEqual(seen, ['a', 'b'])
})

test('assembleStream：残缺 tool json 跳块不炸流（max_tokens 截断降级）', async () => {
  const s = await assembleStream(chunks([
    { t: 'block-start', kind: 'text' },
    { t: 'text-delta', text: '复盘结论…' },
    { t: 'block-end' },
    { t: 'block-start', kind: 'tool', id: 't1', name: 'save_memory' },
    { t: 'tool-call-delta', partialJson: '{"type":"project","name":"x","content":"这段中文长文写到一半撞了步输出上限' },
    { t: 'block-end' },
    { t: 'usage', usage: { input: 0, output: 4096, cacheRead: 0, cacheCreation: 0 } },
    { t: 'finish', reason: 'max_tokens' },
  ]))
  assert.equal(s.content.length, 1)
  assert.equal((s.content[0] as any).type, 'text')
  assert.deepEqual(s.droppedToolUses?.map((d) => d.name), ['save_memory'])
  assert.match(s.droppedToolUses?.[0]?.reason ?? '', /Unterminated string/)
  assert.equal(s.finishReason, 'max_tokens')
})

test('LlmRuntime：未知路由抛错；同名冲突抛错；disposer 摘除后回到未知', () => {
  const ctx = new Context()
  const rt = new LlmRuntime(ctx, 'llm')
  assert.throws(() => rt.stream({ model: 'm', maxTokens: 1, system: 's', messages: [] }))
  const adapter: LlmAdapter = {
    async *stream() { yield { t: 'finish', reason: 'x' } },
  }
  const dispose = rt.registerAdapter('echo', adapter)
  assert.equal(rt.hasRoute('echo'), true)
  assert.throws(() => rt.registerAdapter('echo', adapter))
  dispose()
  assert.equal(rt.hasRoute('echo'), false)
})

test('sideCall 兜底：无 sideCall 的适配器经流聚合出文本（接缝可推导）', async () => {
  const ctx = new Context()
  const rt = new LlmRuntime(ctx, 'llm')
  rt.registerAdapter('fake', {
    async *stream(req) {
      yield { t: 'block-start', kind: 'text' }
      yield { t: 'text-delta', text: 'answer: ' + String((req.messages[0] as any)?.content ?? '') }
      yield { t: 'block-end' }
      yield { t: 'usage', usage: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 } }
      yield { t: 'finish', reason: 'end_turn' }
    },
  })
  const r = await rt.sideCall({
    route: 'fake', model: 'm', maxTokens: 8, system: 's',
    messages: [{ role: 'user', content: 'q' }],
    purpose: 'test-probe',
  })
  assert.equal(r.text, 'answer: q')
  assert.deepEqual(r.usage, { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 })
})

// purpose 注册（声明合并）：本测试文件的探针用途。
declare module '../src/llm/llm.js' {
  interface LlmRequestPurposeMap {
    'test-probe': never
  }
}

test('llm/stream 瀑布：监听器不调 next = 换实现', async () => {
  const ctx = new Context()
  const rt = new LlmRuntime(ctx, 'llm')
  rt.registerAdapter('a', {
    async *stream() { yield { t: 'finish', reason: 'orig' } },
  })
  ctx.on('llm/stream', () => {
    // 否决原实现，返回自己的流（around 中间件：不调 next = inner 不执行）
    return (async function* (): AsyncIterable<StreamChunk> {
      yield { t: 'finish', reason: 'replaced' }
    })()
  })
  const s = await assembleStream(rt.stream({ route: 'a', model: 'm', maxTokens: 1, system: 's', messages: [] }))
  assert.equal(s.finishReason, 'replaced')
})
