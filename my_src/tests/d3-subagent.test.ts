// childModeOf 防洗白映射、preset 排除表（agent/schedule_wakeup 不外流）、
// 插件注册 agent 工具（真 execute）、enabled=false 不注册、registry 生命周期、
// 子 agent 工具隔离（子树注册表无 agent——插件不加载）。
// 全链路由场景 12/23/23b（agent 工具与 skill fork）背书。
// 运行：npm run cordis（tsc && node --test "dist/cordis-tests/*.test.js"）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '../src/core/context.js'
import { ToolsService } from '../src/tools/tools-service.js'
import { AgentRegistry } from '../src/subagent/agents.js'
import { UiService } from '../src/interaction/ui-service.js'
import {
  subagentPlugin, buildPresetFromType, buildPresetFromSkill,
  childModeOf, DEFAULT_EXCLUDES, type SubagentBridge,
} from '../src/subagent/subagent-plugin.js'
import { toolDefinitions } from '../src/tools/tools.js'

const bridge: SubagentBridge = { parentMode: () => 'default', addTokens: () => {} }

test('childModeOf：plan/auto 穿透（防洗白），其余 bypass', () => {
  assert.equal(childModeOf('plan'), 'plan')
  assert.equal(childModeOf('auto'), 'auto')
  assert.equal(childModeOf('default'), 'bypassPermissions')
  assert.equal(childModeOf('acceptEdits'), 'bypassPermissions')
})

test('preset 排除表：general 剥 agent（广告字节等价的锚）；explore 只读', () => {
  const general = buildPresetFromType('general', 'plan')
  assert.equal(general.permissionMode, 'plan') // 防洗白穿透
  assert.equal(general.tools.some((t) => t.name === 'agent'), false)
  assert.deepEqual(general.excludes, [...DEFAULT_EXCLUDES])

  // 与旧硬过滤逐项一致（基线 = 静态数组减插件属工具：agent 防递归 + send_message 父侧寻址）
  const pluginOwned = new Set(['agent', 'send_message'])
  const oldGeneral = toolDefinitions.filter((t) => !pluginOwned.has(t.name))
  assert.deepEqual(general.tools, oldGeneral)

  const explore = buildPresetFromType('explore', 'default')
  assert.deepEqual(explore.tools.map((t) => t.name).sort(), ['grep_search', 'list_files', 'read_file'])
  assert.equal(explore.permissionMode, 'bypassPermissions')
})

test('buildPresetFromSkill：白名单在父工具集上解析 + 排除表兜底', () => {
  const preset = buildPresetFromSkill({ allowedTools: ['read_file', 'agent', 'grep_search'] }, 'auto')
  assert.deepEqual(preset.tools.map((t) => t.name), ['read_file', 'grep_search'])
  assert.equal(preset.permissionMode, 'auto')
  const all = buildPresetFromSkill({}, 'default')
  assert.equal(all.tools.some((t) => t.name === 'agent'), false)
})

test('插件注册 agent 工具（真 execute）；enabled=false 不注册', () => {
  const ctx = new Context()
  new ToolsService(ctx, 'tools')
  new UiService(ctx, 'ui') // subagent 插件 apply 时 require（树的保底公民）
  new AgentRegistry(ctx, 'agents')
  ctx.plugin(subagentPlugin, { bridge })
  const def = ctx.require<ToolsService>('tools').get('agent')
  assert.ok(def && typeof def.execute === 'function')

  const childCtx = new Context()
  new ToolsService(childCtx, 'tools')
  new AgentRegistry(childCtx, 'agents')
  ctx.plugin
  childCtx.plugin(subagentPlugin, { bridge, enabled: false })
  assert.equal(childCtx.require<ToolsService>('tools').get('agent'), undefined)
})

test('registry：create 登记、disposeAll 清空；子 agent 树内无 agent 工具（隔离）', async () => {
  const ctx = new Context()
  new ToolsService(ctx, 'tools')
  const reg = new AgentRegistry(ctx, 'agents')
  const preset = buildPresetFromType('general', 'default')
  const child = reg.create({
    customSystemPrompt: preset.systemPrompt,
    customTools: preset.tools,
    isSubAgent: true,
    permissionMode: preset.permissionMode,
  })
  assert.equal(reg.get(child.id), child)
  assert.equal(reg.list().length, 1)

  // 隔离第一层：广告集（customTools）无 agent
  const advertised = (child as unknown as { tools: Array<{ name: string }> }).tools
  assert.equal(advertised.some((t) => t.name === 'agent'), false)
  // 隔离第二层：子树自己的注册表也没有（插件 enabled=false，不加载）
  const childCtx = (child as unknown as { cordis: Context }).cordis
  assert.equal(childCtx.require<ToolsService>('tools').get('agent'), undefined)

  await reg.disposeAll()
  assert.equal(reg.list().length, 0)
})

// ── 树内命名寻址 ──────────────────────────────────────────────────────

import { validateAgentName } from '../src/subagent/agents.js'
import { getActiveToolDefinitions } from '../src/tools/tools-service.js'
import type { ToolDef } from '../src/tools/tools.js'

test('命名：显式名登记与回查；缺省自动 agent-N 单调防撞', () => {
  const ctx = new Context()
  const reg = new AgentRegistry(ctx, 'agents')
  const a = reg.create({ name: 'auditor' })
  assert.equal(reg.getName(a), 'auditor')
  const b = reg.create({}) // 缺省 → agent-1
  const c = reg.create({}) // 缺省 → agent-2
  assert.equal(reg.getName(b), 'agent-1')
  assert.equal(reg.getName(c), 'agent-2')
})

test('命名校验：非法名与保留名 fail-loud；重名 fail-loud（dsh 契约同款）', () => {
  const ctx = new Context()
  const reg = new AgentRegistry(ctx, 'agents')
  for (const bad of ['Lead', '1front', 'has slash/a', 'x'.repeat(33), 'has_underscore']) {
    assert.throws(() => validateAgentName(bad), /invalid agent name/)
    assert.throws(() => reg.create({ name: bad }), /invalid agent name|reserved/)
  }
  assert.throws(() => reg.create({ name: 'lead' }), /reserved/)
  reg.create({ name: 'auditor' })
  assert.throws(() => reg.create({ name: 'auditor' }), /already taken/)
})

test('resolve：名字/id 双模、未知 undefined；disposeAll 清名表（树亡名亡）', async () => {
  const ctx = new Context()
  const reg = new AgentRegistry(ctx, 'agents')
  const a = reg.create({ name: 'auditor' })
  assert.equal(reg.resolve('auditor'), a)
  assert.equal(reg.resolve(a.id), a)
  assert.equal(reg.resolve('missing'), undefined)
  assert.equal(reg.resolve('lead'), undefined) // 保留字不可寻址
  await reg.disposeAll()
  assert.equal(reg.resolve('auditor'), undefined)
})

test('send_message 装配：插件注册 + when 门——无子不广告、有子才广告', async () => {
  const ctx = new Context()
  new ToolsService(ctx, 'tools')
  new UiService(ctx, 'ui')
  const reg = new AgentRegistry(ctx, 'agents')
  ctx.plugin(subagentPlugin, { bridge })
  const tools = ctx.require<ToolsService>('tools')
  assert.ok(tools.get('send_message'))

  // agent.ts 投影同款白名单 → getActiveToolDefinitions → resolve 准入
  const wire = async (): Promise<string[]> => {
    const set = await tools.resolve({})
    const view: ToolDef[] = tools.list().map((d) => ({
      name: d.name,
      description: d.description,
      input_schema: d.parameters as ToolDef['input_schema'],
      ...(d.deferred ? { deferred: true } : {}),
    }))
    return getActiveToolDefinitions(view).map((t) => t.name).filter((n) => set.admits(n))
  }
  // 无子：when=false → send_message 不进广告线（现有广告线零扰动的根据）
  assert.ok(!(await wire()).includes('send_message'))
  // 有子：when=true → 进广告线
  reg.create({ name: 'auditor' })
  assert.ok((await wire()).includes('send_message'))
})
