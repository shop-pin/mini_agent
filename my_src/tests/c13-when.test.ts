// 条件工具 when 的单测（dsh tools 契约 when/ToolActivationError 移植）。
// 覆盖：resolve 准入（同步/异步谓词、零 when 快路径）、谓词抛错 =
// ToolActivationError fail-closed、在途取消优先于谓词结果、disposer 摘门、
// 广告线组合（when × deferred 激活）、llm 层空 tools 数组 → DeferredToolPlaceholder
// 锚定（非空/缺省零扰动；llm/stream 监听器与适配器同份线格式）。
// 全链行为锚在 mock 场景 47（门翻转+分发门）/ 场景 48（全排除 → 占位上线）。
// 运行：npm run cordis
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '../src/core/context.js'
import {
  ToolsService, getActiveToolDefinitions, ToolActivationError,
  type ToolDefinition,
} from '../src/tools/tools-service.js'
import type { ToolDef } from '../src/tools/tools.js'
import { LlmRuntime, ANTHROPIC_TOOL_PLACEHOLDER, type LlmAdapter, type NormalizedRequest, type StreamChunk } from '../src/llm/llm.js'

const def = (name: string): ToolDefinition => ({
  name,
  description: `${name} def`,
  parameters: { type: 'object', properties: {} },
  execute: () => 'ok',
})

function buildTools(): { ctx: Context; tools: ToolsService } {
  const ctx = new Context()
  return { ctx, tools: new ToolsService(ctx, 'tools') }
}

/** 注册表 → 广告视图（agent.ts 投影同款白名单）→ getActiveToolDefinitions
 *  输入的糖；组合 resolve 准入即 agent.resolveStepTools 的最小复刻。 */
function wireOf(tools: ToolsService, set: { admits(name: string): boolean }): string[] {
  const view: ToolDef[] = tools.list().map((d) => ({
    name: d.name,
    description: d.description,
    input_schema: d.parameters as ToolDef["input_schema"],
    ...(d.deferred ? { deferred: true } : {}),
  }))
  return getActiveToolDefinitions(view).map((t) => t.name).filter((n) => set.admits(n))
}

// ── resolve：准入语义 ────────────────────────────────────────────────────────

test('resolve：when=false 排除、true 准入；未带 when 的名字恒准入', async () => {
  const { tools } = buildTools()
  let open = false
  tools.register(def('gate_opener'), { when: () => !open })
  tools.register(def('gated'), { when: () => open })
  tools.register(def('always'))
  const closed = await tools.resolve({})
  assert.equal(closed.admits('gate_opener'), true)
  assert.equal(closed.admits('gated'), false)
  assert.equal(closed.admits('always'), true)
  assert.equal(closed.admits('never_registered'), true)
  open = true
  const opened = await tools.resolve({})
  assert.equal(opened.admits('gate_opener'), false)
  assert.equal(opened.admits('gated'), true)
})

test('resolve：异步谓词串行 await；零 when 注册表走恒真快路径', async () => {
  const { tools } = buildTools()
  const order: string[] = []
  tools.register(def('a'), { when: async () => { order.push('a-start'); await new Promise((r) => setTimeout(r, 5)); order.push('a-end'); return true } })
  tools.register(def('b'), { when: async () => { order.push('b-start'); return false } })
  const set = await tools.resolve({})
  assert.deepEqual(order, ['a-start', 'a-end', 'b-start']) // 串行：a 完才 b
  assert.equal(set.admits('a'), true)
  assert.equal(set.admits('b'), false)

  const bare = buildTools().tools
  bare.register(def('plain'))
  const fast = await bare.resolve({})
  assert.equal(fast.admits('anything'), true)
})

test('resolve：谓词抛错 = ToolActivationError（fail-closed，不是静默隐藏）', async () => {
  const { tools } = buildTools()
  tools.register(def('good'), { when: () => true })
  tools.register(def('bad'), { when: () => { throw new Error('predicate blew up') } })
  await assert.rejects(
    () => tools.resolve({}),
    (e: unknown) => e instanceof ToolActivationError && e.tool === 'bad' && String(e.message).includes('predicate blew up'),
  )
})

test('resolve：在途取消优先于谓词结果（signal.aborted 即停，不包装）', async () => {
  const { tools } = buildTools()
  const ac = new AbortController()
  tools.register(def('slow'), { when: async () => { await new Promise((r) => setTimeout(r, 20)); return true } })
  tools.register(def('boom'), { when: () => { throw new Error('late failure') } })
  const pending = tools.resolve({ signal: ac.signal })
  setTimeout(() => ac.abort(), 5)
  // 取消打在 slow 谓词挂起期间：resolve 在谓词后查信号 → 原样抛取消
  // （不落 ToolActivationError 包装——取消不是谓词失败）
  await assert.rejects(() => pending, (e: any) => e?.name === 'AbortError' || String(e?.message ?? '').includes('abort'))
})

test('disposer 摘除注册时一并摘门（同名重注册合法，旧谓词不残留）', async () => {
  const { tools } = buildTools()
  const dispose = tools.register(def('temp'), { when: () => false })
  dispose()
  const dispose2 = tools.register(def('temp'))
  const set = await tools.resolve({})
  assert.equal(set.admits('temp'), true)
  dispose2()
})

// ── 广告线组合：when × deferred 激活 ────────────────────────────────────────

test('广告线：when 准入 × deferred 激活双过滤（resolveStepTools 最小复刻）', async () => {
  const { tools } = buildTools()
  let gate = false
  tools.register({ ...def('cond_visible'), permissionHint: 'read' }, { when: () => gate })
  tools.register({ ...def('deferred_gated'), deferred: true }, { when: () => true })
  tools.register(def('plain'))

  // 关门：cond_visible 被 when 排除；deferred_gated 未激活被 deferred 过滤
  const closedWire = wireOf(tools, await tools.resolve({}))
  assert.ok(!closedWire.includes('cond_visible'))
  assert.ok(!closedWire.includes('deferred_gated'))
  assert.ok(closedWire.includes('plain'))

  gate = true
  const openWire = wireOf(tools, await tools.resolve({}))
  assert.ok(openWire.includes('cond_visible')) // when=true 且非 deferred → 广告
  assert.ok(!openWire.includes('deferred_gated')) // 仍需 tool_search 激活
})

// ── llm 层：空 tools 数组 → placeholder 锚定 ────────────────────────────────

function captureAdapter(captured: NormalizedRequest[]): LlmAdapter {
  return {
    async *stream(req): AsyncIterable<StreamChunk> {
      captured.push(req)
      yield { t: 'finish', reason: 'end_turn' }
    },
  }
}

const baseReq: NormalizedRequest = { model: 'm', maxTokens: 1, system: 's', messages: [] }

async function drain(iterable: AsyncIterable<StreamChunk>): Promise<void> {
  for await (const _ of iterable) void _
}

test('placeholder：空 tools 数组锚定 DeferredToolPlaceholder（llm/stream 与适配器同份线格式）', async () => {
  const ctx = new Context()
  const rt = new LlmRuntime(ctx, 'llm')
  const captured: NormalizedRequest[] = []
  const waterfallSeen: NormalizedRequest[] = []
  ctx.on('llm/stream', (p, next) => { waterfallSeen.push(p.req); return next() })
  rt.registerAdapter('anthropic', captureAdapter(captured))

  await drain(rt.stream({ ...baseReq, tools: [] }))
  assert.equal(captured[0]?.tools?.length, 1)
  assert.equal(captured[0]?.tools?.[0]?.name, ANTHROPIC_TOOL_PLACEHOLDER.name)
  assert.deepEqual(waterfallSeen[0]?.tools, captured[0]?.tools)
})

test('placeholder：非空 tools 原样、缺省 tools 键保持缺省（字节零扰动）', async () => {
  const ctx = new Context()
  const rt = new LlmRuntime(ctx, 'llm')
  const captured: NormalizedRequest[] = []
  rt.registerAdapter('anthropic', captureAdapter(captured))

  const normal = [{ name: 'read_file', description: 'd', input_schema: { type: 'object' as const, properties: {} } }]
  await drain(rt.stream({ ...baseReq, tools: normal }))
  assert.deepEqual(captured[0]?.tools, normal)

  await drain(rt.stream({ ...baseReq }))
  assert.equal(captured[1]?.tools, undefined)
})
