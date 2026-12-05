// durable checkpoint 的单测（dsh session-checkpoint-policy 对齐）。
// ① flush 面：无持久化 = no-op；挂载后 fsync 门幂等；写失败登记 → 下一边界
//    PersistError（fail-closed）。②三个瀑布门（llm/stream / tools/pre-execute /
//    agent/pre-step）：健康放行 next()，故障抛 PersistError 且 next() 不到。
// ③ Agent 级 fail-stop：请求边界 checkpoint 失败 → 整 turn 收敛 reason
//    "persist-failed"，不进 crash recorder（进程不死）。
// 运行：npm run cordis
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Context } from '../src/core/context.js'
import { SessionLog, PersistError } from '../src/session/session-log.js'
import { sessionJsonlPlugin } from '../src/session/session-jsonl.js'
import { Agent } from '../src/core/agent.js'

function mount(dir: string, id: string): { ctx: Context; log: SessionLog } {
  const ctx = new Context()
  const log = new SessionLog(ctx, 'session-log')
  ctx.plugin(sessionJsonlPlugin, { sessionId: id, dir })
  return { ctx, log }
}

test('flush：无持久化插件 = no-op ok', () => {
  const log = new SessionLog(new Context(), 'session-log')
  log.append({ type: 'user/message', content: 'x' })
  log.flush() // 不抛
})

test('flush：挂载后 fsync 门幂等，文件内容完整', () => {
  const dir = mkdtempSync(join(tmpdir(), 'c9-flush-'))
  const { log } = mount(dir, 'flush-ok')
  log.append({ type: 'user/message', content: 'hello' })
  log.flush()
  log.append({ type: 'assistant/message', content: [{ type: 'text', text: 'hi' }] })
  log.flush() // 二次 fsync 不抛
  const raw = readFileSync(join(dir, 'flush-ok.jsonl'), 'utf-8')
  assert.match(raw, /"user\/message"/)
  assert.match(raw, /"assistant\/message"/)
  rmSync(dir, { recursive: true, force: true })
})

test('flush：写失败登记 → 下一边界抛 PersistError（一次结清）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'c9-err-'))
  const { log } = mount(dir, 'flush-err')
  log.noteWriteError(new Error('ENOSPC: disk full'))
  assert.throws(() => log.flush(), PersistError)
  // 结清后恢复健康（fsync 门本身没坏）
  log.append({ type: 'user/message', content: 'after' })
  log.flush()
  rmSync(dir, { recursive: true, force: true })
})

test('门 llm/stream：健康放行；故障 fail-closed（next 不到）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'c9-gate-'))
  const { ctx, log } = mount(dir, 'gate')
  let nextCalled = false
  const out = await ctx.waterfall('llm/stream', { req: {} } as any, (async () => {
    nextCalled = true
    return {} as any
  }) as any)
  assert.equal(nextCalled, true)
  assert.ok(out !== undefined)
  log.noteWriteError(new Error('boom'))
  await assert.rejects(
    async () => { await ctx.waterfall('llm/stream', { req: {} } as any, (async () => { nextCalled = true }) as any) },
    PersistError,
  )
  assert.equal(nextCalled, true) // 第二轮的 next 未被调（值残留自首轮）
  rmSync(dir, { recursive: true, force: true })
})

test('门 tools/pre-execute 与 agent/pre-step：故障同样 fail-closed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'c9-gate2-'))
  const { ctx, log } = mount(dir, 'gate2')
  // 写失败登记是一次性结清（健康 fsync 门不再翻旧账）——每个门各自注入
  log.noteWriteError(new Error('boom'))
  await assert.rejects(
    async () => { await ctx.waterfall('tools/pre-execute', { name: 'x' } as any, () => ({ type: 'allow' }) as any) },
    PersistError,
  )
  log.noteWriteError(new Error('boom'))
  await assert.rejects(
    async () => { await ctx.waterfall('agent/pre-step', { input: ['x'], historyEmpty: true, boundary: 'turn' } as any, () => ({ input: ['x'] }) as any) },
    PersistError,
  )
  rmSync(dir, { recursive: true, force: true })
})

test('Agent 级 fail-stop：请求边界 checkpoint 失败 → turn 收敛 persist-failed，进程不死', async () => {
  const home = mkdtempSync(join(tmpdir(), 'c9-agent-'))
  const oldHome = process.env.HOME
  const oldProfile = process.env.USERPROFILE
  const oldRoute = process.env.MINI_AGENT_LLM_ROUTE
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.MINI_AGENT_LLM_ROUTE = 'echo'
  try {
    const agent = new Agent({ customSystemPrompt: 'test-only' })
    await agent.followup('turn one') // 健康 turn：echo 路由零工具，单步收敛
    const log: SessionLog = (agent as any).sessionLog
    const before = log.events.length
    assert.equal((log.events[before - 1] as any).type, 'turn/end')
    // 注入写失败 → 下一 turn 的请求边界 flush 抛 PersistError → runOneTurn 收口
    log.noteWriteError(new Error('ENOSPC'))
    await agent.followup('turn two') // 收敛而非崩溃：drive promise resolve
    const last = log.events[log.events.length - 1] as any
    assert.equal(last.type, 'turn/end')
    assert.equal(last.reason, 'persist-failed')
    await agent.close()
  } finally {
    process.env.HOME = oldHome
    process.env.USERPROFILE = oldProfile
    if (oldRoute === undefined) delete process.env.MINI_AGENT_LLM_ROUTE
    else process.env.MINI_AGENT_LLM_ROUTE = oldRoute
    rmSync(home, { recursive: true, force: true })
  }
})
