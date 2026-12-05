// 两件单测——①repeat-guard（dsh repeat-tool-reminder 极简版：
// 同名同参连续重复调用 → tool_result 尾部追加建议性提醒，不否决；换键重置）；
// ②AGENTS.md 指令文件装载（dsh agent-instructions 语义：AGENTS.md 优先，
// CLAUDE.md 兜底，同目录双在只取前者）。
// 运行：npm run cordis
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Context } from '../src/core/context.js'
import { ToolsService, type ToolDefinition } from '../src/tools/tools-service.js'
import { repeatGuardPlugin } from '../src/guard/repeat-reminder.js'
import { loadAgentsMd } from '../src/core/prompt.js'

const def: ToolDefinition = {
  name: 'probe',
  description: 'probe tool',
  parameters: { type: 'object', properties: { q: { type: 'string' } } },
  execute: () => 'probe result',
}

async function call(tools: ToolsService, input: Record<string, unknown>): Promise<string> {
  const outcome = await tools.executeCall({ name: 'probe', input, mode: 'bypassPermissions' }, {})
  assert.equal(outcome.kind, 'result')
  return outcome.kind === 'result' ? outcome.output : ''
}

test('repeat-guard：连续同参第 N 次追加提醒（不否决，输出保留）', async () => {
  const ctx = new Context()
  const tools = new ToolsService(ctx, 'tools')
  tools.register(def)
  ctx.plugin(repeatGuardPlugin) // 缺省阈值 3

  const first = await call(tools, { q: 'x' })
  assert.ok(!first.includes('repeat-guard'))
  const second = await call(tools, { q: 'x' })
  assert.ok(!second.includes('repeat-guard'))
  const third = await call(tools, { q: 'x' })
  assert.ok(third.startsWith('probe result'))
  assert.ok(third.includes('<repeat-guard>'), '第三次同参应追加提醒')
  assert.ok(third.includes('3 times in a row'))
})

test('repeat-guard：换键（换参/换工具输出）重置计数；提醒是追加不替换', async () => {
  const ctx = new Context()
  const tools = new ToolsService(ctx, 'tools')
  tools.register(def)
  ctx.plugin(repeatGuardPlugin)

  await call(tools, { q: 'x' })
  await call(tools, { q: 'x' })
  const flipped = await call(tools, { q: 'y' }) // 换参 → 计数重置为 1
  assert.ok(!flipped.includes('repeat-guard'))
  const back1 = await call(tools, { q: 'x' })
  const back2 = await call(tools, { q: 'x' })
  assert.ok(!back2.includes('repeat-guard')) // 连续只到 2，不触发
  const back3 = await call(tools, { q: 'x' })
  assert.ok(back3.includes('<repeat-guard>'))
})

test('repeat-guard：阈值可配（threshold=2 → 第二次即提醒）', async () => {
  const ctx = new Context()
  const tools = new ToolsService(ctx, 'tools')
  tools.register(def)
  ctx.plugin(repeatGuardPlugin, { threshold: 2 })
  await call(tools, { q: 'x' })
  const second = await call(tools, { q: 'x' })
  assert.ok(second.includes('<repeat-guard>'))
})

test('AGENTS.md 优先：缺席时 CLAUDE.md 兜底装载；同目录双在只取 AGENTS.md', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'my-c14-'))
  const prevCwd = process.cwd()
  process.chdir(sandbox)
  try {
    writeFileSync(join(sandbox, 'CLAUDE.md'), 'claude-marker-content\n')
    const loaded = loadAgentsMd()
    assert.ok(loaded.includes('claude-marker-content'))

    writeFileSync(join(sandbox, 'AGENTS.md'), 'agents-marker-content\n')
    const both = loadAgentsMd()
    assert.ok(both.includes('agents-marker-content'))
    assert.ok(!both.includes('claude-marker-content'))
    assert.ok(existsSync(join(sandbox, 'CLAUDE.md'))) // 文件不被消费性删除
  } finally {
    process.chdir(prevCwd)
  }
})
