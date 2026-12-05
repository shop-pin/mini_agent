// mini-cordis 插件与 Fiber——epoch 精确失效版。
// 参照物：deepseek-harness-master/vendor/cordis/src/fiber.ts（FiberState、effect 段、
// _checkImpl/_refresh/_setEpoch/_reload/_unload）与 registry.ts（Plugin.Runtime 段）。
//
// 对齐点：
//   - uid/runtime/committed/provisions/epoch 五件套：fiber 归树（Runtime.fibers，
//     同一插件定义的全部 fiber 共享一条 Runtime），依赖以"实现 uid"编码进 epoch
//     （`${revision}:${uid}:...` | INACTIVE）；provide 通知沿 registry 精确失效
//     （reflect.notify），依赖实例被替换 → 自动卸载重载（apply 重跑）
//   - effect 支持 generator（逐个 yield disposer 即时收集，中途抛错回滚已收集，
//     组合 effect 的事务语义）与 Promise<disposer>；async-iterable 依赖异步装载
//     模型（mini 的 apply 同步执行），不做
//   - 卸载顺序对齐 dsh _unload：先离开 ACTIVE（唤醒依赖者趁槽位在收尾）→
//     逆序撤自己的 effect（含 provide 撤销：出槽 + 槽内通知 + 等 dependents 清空）→
//     committed 结算（从依赖的 provider 的 dependents 自摘，最后一个走时唤醒 release）
//   - 状态机：pending → loading → active；依赖消失 → pending（可复活）；
//     显式 dispose / apply 抛错 → disposed（永久，uid 清空出册）
//   - internal/status（状态迁移）与 internal/plugin（挂载/卸载）事件
//
// 不做（mini 有意不做）：epoch 失效的异步排水（inertia/quiesce——mini 装载同步，无过渡态）、
// update()/restart() 配置热更通道（mini 无 config schema 层）。

import { dispatchEmit } from './events.js'
import { strictImpl, notify, bagOf, type Impl, type ServiceBag } from './reflect.js'
import type { Context } from './context.js'
import type { Runtime } from './registry.js'

/** 对象形态插件：name/inject/apply 三件套（todo 插件就是这个形状）。 */
export interface PluginObject {
  name?: string
  /** 依赖的服务名列表；全部就绪才执行 apply，否则扣在 pending。 */
  inject?: string[]
  apply(ctx: Context, config: unknown): void
}

export type Plugin =
  | PluginObject
  | ((ctx: Context, config: unknown) => void)
  | (new (ctx: Context, config: unknown) => void)

export type FiberState = 'pending' | 'loading' | 'active' | 'disposed'

/** 撤销函数：dispose 时执行，可异步。 */
export type Disposer = () => void | Promise<void>
/**
 * effect 主体返回：disposer | void | Promise<disposer> | 生成器（逐个 yield disposer）。
 * 生成器中途抛错：已收集部分逆序回滚后错误上抛（组合 effect 的事务语义）。
 */
export type EffectExecute = () => Disposer | void | Promise<Disposer | void> | Iterable<Disposer | void>

interface EffectRecord {
  run: Disposer
  label: string
}

/** epoch 的"未装载"哨兵（dsh 的 INACTIVE 同款）。 */
const INACTIVE = '__INACTIVE__'

/** 逆序启动、并发结算一组 disposer；单个抛错只记日志不阻断其他清理。 */
function drainRecords(records: EffectRecord[]): Promise<void> {
  const tasks: Promise<void>[] = []
  for (const { run, label } of [...records].reverse()) {
    const onError = (error: unknown) => {
      console.error(`[mini-cordis] disposer failed (${label})`, error)
    }
    try {
      const result = run()
      tasks.push(result && typeof (result as Promise<void>).then === 'function'
        ? (result as Promise<void>).catch(onError).then(() => {})
        : Promise.resolve())
    } catch (error) {
      onError(error)
      tasks.push(Promise.resolve())
    }
  }
  return Promise.all(tasks).then(() => {})
}

export class Fiber {
  /** 插件显示名（runtime 名；匿名插件为 '<anonymous>'）。 */
  readonly name: string
  readonly inject: readonly string[]
  /** 本 fiber 的专属 child Context（生命周期边界）。 */
  readonly ctx: Context
  state: FiberState = 'pending'
  /** 树内唯一 id；null = 已显式卸载（effect 注册 fail-loud、notify 跳过）。 */
  uid: number | null
  /** 同一插件定义共享的运行时记录（runtime.fibers = 本插件全部活 fiber）。 */
  readonly runtime: Runtime
  /**
   * 装载时提交的依赖快照（name → impl）：本 fiber 卸载时沿它自摘 dependents；
   * dsh 的解析走 committed + provisions，mini 的解析走 store 槽位（见 reflect.ts），
   * committed 在这里只承担"依赖归属"的记账。
   */
  committed: Record<string, Impl> | undefined
  /** 本 fiber 自己提供的实现（卸载时先唤醒其依赖者）。 */
  readonly provisions: Set<Impl> = new Set()
  /** 依赖编码：`${revision}:${implUid}:...`；INACTIVE = 有依赖缺失。 */
  epoch = INACTIVE

  private readonly bag: ServiceBag
  private readonly pluginDef: PluginObject
  private readonly config: unknown
  /** 依赖就绪表（name → impl）：checkImpl 进出，refresh 据此算 epoch。 */
  private _store: Record<string, Impl> = {}
  private _revision = 0
  private _error: unknown
  private readonly _effects: EffectRecord[] = []
  /** 显式 dispose 的幂等闸与异步尾巴。 */
  private disposeTask: Promise<void> | undefined
  private tail: Promise<void> | undefined

  constructor(
    ctx: Context,
    pluginDef: PluginObject,
    config: unknown,
    runtime: Runtime,
    uid: number,
    bag: ServiceBag,
  ) {
    this.ctx = ctx
    this.pluginDef = pluginDef
    this.config = config
    this.runtime = runtime
    this.uid = uid
    this.bag = bag
    this.inject = pluginDef.inject ?? []
    // 匿名箭头函数的 .name 是 ''（不是 undefined），用 || 而非 ??
    this.name = runtime.name || '<anonymous>'
    // dsh 在 Fiber 构造内经 parent.extend({ fiber }) 指认归属；child context
    // 从此带上 fiber，apply 内的 effect/provide 才有归所
    ctx.fiber = this
  }

  /**
   * 注册一条 effect：立即执行 execute，产出的 disposer 收进本 fiber，
   * dispose 时逆序执行。返回本条 effect 专属的撤销函数（幂等）。
   * 已 disposed 的 fiber 上注册 → fail-loud（真 cordis 的 INACTIVE_EFFECT 同款）。
   */
  effect(execute: EffectExecute, label = 'effect'): () => void | Promise<void> {
    if (this.uid === null || this.state === 'disposed') {
      throw new Error(`[mini-cordis] cannot create effect on disposed fiber <${this.name}>`)
    }
    const mine: EffectRecord[] = []
    const add = (run: Disposer) => {
      const record: EffectRecord = { run, label }
      mine.push(record)
      this._effects.push(record)
    }
    let settled = false
    const disposer = () => {
      if (settled) return
      settled = true
      // 逆序由 drainRecords 统一处理（这里只负责出册）
      const records = mine.splice(0)
      for (const record of records) {
        const index = this._effects.indexOf(record)
        if (index >= 0) this._effects.splice(index, 1)
      }
      return drainRecords(records)
    }
    const result = execute()
    if (typeof result === 'function') {
      add(result)
    } else if (result === undefined || result === null) {
      // 无 disposer 的 effect：合法（注册即全部动作的场景）
    } else if (typeof (result as Promise<Disposer | void>).then === 'function') {
      // 异步注册：disposer 晚到晚收（对齐 cordis 的 thenable effect）
      ;(result as Promise<Disposer | void>).then(
        run => { if (typeof run === 'function' && !settled) add(run) },
        error => {
          console.error(`[mini-cordis] effect failed during async setup <${this.name}> (${label})`, error)
          disposer()
        },
      )
    } else if (Symbol.iterator in (result as object)) {
      // 生成器 effect：逐个 yield 即时收集；中途抛错 → 已收集部分逆序回滚
      try {
        const iter = (result as Iterable<Disposer | void>)[Symbol.iterator]()
        while (true) {
          const step = iter.next()
          if (typeof step.value === 'function') add(step.value as Disposer)
          if (step.done) break
        }
      } catch (error) {
        disposer()
        throw error
      }
    } else {
      throw new TypeError('[mini-cordis] invalid effect（disposer / void / Promise<disposer> / 生成器 之一）')
    }
    return disposer
  }

  /** 单依赖就绪重查（notify 调用）：严格实现进表/出表。 */
  checkImpl(name: string): void {
    const impl = strictImpl(this.bag, name)
    if (impl) this._store[name] = impl
    else delete this._store[name]
  }

  /**
   * 依赖重查入口（notify 驱动）：重算 epoch，变化则驱动装载/卸载/重载。
   *   INACTIVE → epoch   首次装载（apply）
   *   epoch → INACTIVE   依赖消失：卸载，回落 pending（依赖回归可复活）
   *   epoch → epoch'     依赖实例被替换：卸载旧装载后重载（apply 重跑）
   */
  refresh(): void {
    if (this.uid === null) return
    let epoch = `${this._revision}`
    for (const name of this.inject) {
      const impl = this._store[name]
      if (!impl) {
        epoch = INACTIVE
        break
      }
      epoch += ':' + impl.uid
    }
    if (epoch === this.epoch) return
    // 失败 fiber 不复活：apply 抛错即终局（mini 无 update() 恢复通道）
    if (this._error) return
    const wasLoaded = this.epoch !== INACTIVE
    this.epoch = epoch
    const nowLoaded = epoch !== INACTIVE
    if (wasLoaded && nowLoaded) {
      this.unload()
      this.load()
    } else if (wasLoaded) {
      this.unload()
    } else if (nowLoaded) {
      this.load()
    }
  }

  /**
   * 显式卸载本 fiber。幂等：首次调用创建结算 promise，之后（含清理进行中）的
   * 调用返回同一个 promise。与 epoch 驱动的 unload 不同：uid 清空 + 出册 +
   * internal/plugin 卸载侧事件，状态终局 disposed，不可复活。
   */
  dispose(): Promise<void> {
    this.disposeTask ??= this.beginDispose()
    return this.disposeTask
  }

  private beginDispose(): Promise<void> {
    this.uid = null
    this._error ??= new Error('disposed')
    this.detachRuntime()
    dispatchEmit(this.bag.events, ['internal/plugin', this])
    if (this.epoch !== INACTIVE) {
      this.epoch = INACTIVE
      this.unload()
    } else {
      // 未装载过（pending 期间被卸）：无依赖者可唤醒，直接排干杂项 effect
      this.tail = this.drainEffects()
      this.releaseCommitted()
      this.committed = undefined
    }
    this.setState('disposed')
    return Promise.resolve(this.tail).then(() => {})
  }

  /** 装载：提交依赖快照（登记 dependents）→ apply → ACTIVE → 唤醒自己的 provides。 */
  private load(): void {
    this.committed = { ...this._store }
    for (const impl of Object.values(this.committed)) {
      if (impl.fiber !== this) impl.dependents.add(this)
    }
    this.setState('loading')
    try {
      this.pluginDef.apply(this.ctx, this.config)
    } catch (error) {
      this.tail = this.drainEffects()
      this.releaseCommitted()
      this.committed = undefined
      this.detachRuntime()
      this._error = error
      this.setState('disposed')
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`[mini-cordis] plugin <${this.name}> apply failed: ${message}`)
    }
    this.setState('active')
    // ACTIVE 才唤醒依赖者（对齐 cordis：loading 期间的 provide 不 notify）
    for (const impl of [...this.provisions]) {
      notify(this.bag, [impl.name], (ctx, n) => impl.isolate === bagOf(ctx)!.isolate[n])
    }
  }

  /** 卸载（epoch 驱动或 dispose 收尾）：先离开 ACTIVE → 唤醒依赖者 → 撤 effect → committed 结算。 */
  private unload(): void {
    // 1) 先离开 ACTIVE：依赖者的就绪检查（strictImpl 卡 provider active）随即失灵，
    //    它们在本步的 notify 里被唤醒收尾——此刻槽位还在，服务仍可读
    //    （对齐 dsh：ACTIVE 退出先于 effect 撤销，_updateState 的通知时机）
    this.setState('pending')
    for (const impl of [...this.provisions]) {
      notify(this.bag, [impl.name], (ctx, n) => impl.isolate === bagOf(ctx)!.isolate[n])
    }
    // 2) 逆序撤自己的 effect——provide 撤销在此执行：出槽 → 槽内通知 → 等清空
    this.tail = this.drainEffects()
    // 3) committed 结算：从依赖的 provider 的 dependents 自摘；最后一个走时唤醒 release
    this.releaseCommitted()
    this.committed = undefined
  }

  /** 逆序排干全部 effect（异步尾巴挂 this.tail，dispose() 会等它）。 */
  private drainEffects(): Promise<void> {
    const effects = this._effects.splice(0)
    return drainRecords(effects)
  }

  /** committed 结算：自摘 + 空了就唤醒 provider 的 provide 撤销等待。 */
  private releaseCommitted(): void {
    for (const impl of Object.values(this.committed ?? {})) {
      if (!impl.dependents.delete(this)) continue
      if (!impl.dependents.size) impl.release?.()
    }
  }

  /** 出册：离开 runtime.fibers；插件无活 fiber 时 Runtime 一并注销。 */
  private detachRuntime(): void {
    const fibers = this.runtime.fibers
    const index = fibers.indexOf(this)
    if (index >= 0) fibers.splice(index, 1)
    const registry = this.bag.registry
    if (!fibers.length && registry.has(this.runtime)) registry.remove(this.runtime)
  }

  private setState(next: FiberState): void {
    const old = this.state
    if (old === next) return
    this.state = next
    dispatchEmit(this.bag.events, ['internal/status', this, old])
  }
}
