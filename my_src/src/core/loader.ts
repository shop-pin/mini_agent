// mini-cordis 配置组装 loader。
// 参照物：deepseek-harness-master 的 cordis loader（行模型 + 分层 patch；
// 真框架的动态 import 与包清单校验，mini 有意不做）。
//
// 行模型：{ id, name, config?, disabled?, isolate? }
//   id   —— 配置身份：分层叠加的去重键，同 id 后写胜（整行替换，不做字段合并）
//   name —— 实现入口：经 resolve 表找到 Plugin；同 name 多 id 合法
//   （两实例若往同一 isolate 槽 provide 同名服务会 fail-loud——配置身份与运行时
//    身份的交界；多实例走 isolate 行声明，见下）
//   isolate —— entry 级隔离声明（对齐 dsh loader 的 Realm：cordis.yml 里
//    `isolate: { 服务名: true | 共享组名 }`）：声明的服务在本行解析到独立槽，
//    插件可在行内 provide 自己的那份实现（同一插件多实例的模式）。
//    true = 本行独占（Symbol(name#id)）；同组名字符串 = 多行共享一份实现
//    （Symbol(name#组名)）。
//
// 激活走 ctx.plugin() + inject 依赖等待——书写顺序无关，
// 依赖晚到由 provide 通知唤醒。loader 只负责"哪些行、什么配置、什么顺序表达"。

import type { Context } from './context.js'
import type { Fiber, Plugin } from './fiber.js'

/** 一行配置：分层叠加的最小单元。 */
export interface Row {
  /** 配置身份：patch 层用它整行替换 base 层的同 id 行。 */
  id: string
  /** 实现入口：resolve(name) 的键。 */
  name: string
  /** 透传给插件 apply 的 config（mini 不做 schema 校验）。 */
  config?: unknown
  /** 置 true 时该行不挂载（同 id 被后层替换成 disabled 行 = "注释掉"）。 */
  disabled?: boolean
  /** entry 级 isolate 声明：服务名 → true（行独占）| 组名（同组共享一份实现）。 */
  isolate?: Record<string, string | true>
}

interface RowRecord {
  id: string
  name: string
  /** 持 fiber 引用而非状态快照：dumpTree 永远读当前状态（pending 可转 active）。 */
  fiber: Fiber
}

// 行记录挂在树根上：loadRows 与 dumpTree 用树内任意 ctx 都能对上同一份清单
const loadedRows = new WeakMap<Context, RowRecord[]>()

function rootOf(ctx: Context): Context {
  let current: Context = ctx
  while (current.parent) current = current.parent
  return current
}

/**
 * 按行清单挂载插件。rows 由调用方分层铺平（[...base, ...app, ...cliPatch]）；
 * 本函数做：同 id 后写胜（整行替换）→ disabled 过滤 → resolve → ctx.plugin。
 * 插件 apply 抛错照常从挂载点 fail-loud；依赖未齐的行扣 pending，
 * 后续行的 provide 会自动唤醒——书写顺序不影响最终激活。
 */
export function loadRows(ctx: Context, rows: Row[], resolve: (name: string) => Plugin): void {
  const byId = new Map<string, Row>()
  for (const row of rows) byId.set(row.id, row) // 后写覆盖 = 整行替换（危险点：不是字段合并）

  const root = rootOf(ctx)
  let records = loadedRows.get(root)
  if (!records) {
    records = []
    loadedRows.set(root, records)
  }
  // 本次装载的 realm 槽位缓存：Symbol 不驻留，同组名必须复用同一个 symbol
  // 才能让多行合流同一槽（dsh Realm 的 Symbol(name#entryId | name#组名) 同款）
  const realmSymbols = new Map<string, symbol>()
  for (const row of byId.values()) {
    if (row.disabled) continue
    const plugin = resolve(row.name)
    // entry 级 isolate：逐个把声明的服务 shadow 到本行的槽
    let entryCtx = ctx
    if (row.isolate) {
      for (const [serviceName, tag] of Object.entries(row.isolate)) {
        const key = `${serviceName}#${tag === true ? row.id : tag}`
        let label = realmSymbols.get(key)
        if (!label) {
          label = Symbol(key)
          realmSymbols.set(key, label)
        }
        entryCtx = entryCtx.isolate(serviceName, label)
      }
    }
    const fiber = entryCtx.plugin(plugin, row.config)
    records.push({ id: row.id, name: row.name, fiber })
  }
}

/** 输出已激活树：id / name / 当前状态 / inject 依赖。 */
export function dumpTree(ctx: Context): string {
  const records = loadedRows.get(rootOf(ctx)) ?? []
  const lines = ['<mini-cordis>']
  records.forEach((record, index) => {
    const branch = index === records.length - 1 ? '└─' : '├─'
    const inject = record.fiber.inject.length > 0
      ? ` (inject: ${record.fiber.inject.join(', ')})`
      : ''
    lines.push(`${branch} [${record.id}] ${record.name} → ${record.fiber.state}${inject}`)
  })
  return lines.join('\n')
}
