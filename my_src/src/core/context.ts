// mini-cordis 服务容器 Context（isolate + set + 载体事件）。
// 参照物：deepseek-harness-master/vendor/cordis/src/context.ts（isolate/extend）与
// reflect.ts（ReflectService.handler 的 get/set 陷阱）、events.ts（载体探测段）。
//
// 核心机制：
//   1. Context 实例被 Proxy 包裹，`ctx.<name>` 走 get 陷阱做服务查找——命中返回
//      实现值，未命中抛错。解析 = bag.isolate[name]（标签视图）→ store 槽位
//      （isolate 分槽见 reflect.ts；不 isolate 时全树同槽）。
//   2. 内部状态存 WeakMap（key 同时挂 raw 实例与 proxy 两个身份，见 reflect.ts
//      的 bags）：Proxy 会改变 this 的身份，#private 品牌检查会在 proxy 身份上
//      直接 TypeError。
//   3. `provide` 返回 disposer；插件内调用走 fiber.effect（"注册即可撤销"），
//      root 上手动管理。provide 即 effect（对齐 cordis）。
//   4. `isolate(name, label?)`：铸一个子上下文，其标签视图把 name shadow 到新
//      槽——子树里同名服务可提供另一份实现（服务行多实例）；传同一 label 合流。
//   5. `set(name, value)`：覆写已提供服务的值，仅提供 fiber 自己可以（归属校验）。
//
// 与真 cordis 的已知差异：
//   - get 陷阱不做 inject 声明校验（真版：'cannot get property without inject'）
//     ——依赖纪律靠 inject 声明 + 评审；ctx.<name> 保留严格抛错语义
//   - 无 traceable/shadow（跨 ctx 调用的 this/参数重绑）、无 intercept（配置拦截，
//     mini 无 config schema 层）
//   - 单树假设已解除：store/registry/events/isolate 全在 ServiceBag 随树传递，
//     多树并存互不串扰（notify 只遍历本树 registry）

import { Fiber } from './fiber.js'
import type { EffectExecute, Plugin } from './fiber.js'
import { RegistryService, resolvePlugin } from './registry.js'
import {
  bagOf, setBag, provideImpl, resolveImpl, setImpl,
  type ServiceBag, type IsolateMap,
} from './reflect.js'
import {
  kFilter, getHooks, onEvent,
  dispatchEmit, dispatchParallel, dispatchSerial, dispatchBail, dispatchWaterfall,
  type Events, type Parameters, type ReturnType, type EventOptions,
} from './events.js'

const contextProxyHandler: ProxyHandler<Context> = {
  get(target, prop, receiver) {
    // symbol 键（node:test、util.inspect 等内部机制会读）不做服务查找
    if (typeof prop !== 'string') return Reflect.get(target, prop, target)
    // thenable 安全：`await ctx` 时 JS 会读 `ctx.then`，若这里抛错会把
    // 普通使用变成莫名其妙 rejection；返回 undefined 即"不是 thenable"
    if (prop === 'then') return undefined
    // 自有属性与原型链方法（get/provide/require/has/isolate/set/...）
    // 优先于服务查找——因此服务不许与这些名字冲突（已知限制）。
    // receiver 传 target（raw 实例）：方法内的 `this` 必须是 WeakMap 挂过 key 的身份
    if (Reflect.has(target, prop)) return Reflect.get(target, prop, target)
    const bag = bagOf(target)
    if (!bag) throw new Error(`[mini-cordis] service "${prop}" is not provided`)
    const impl = resolveImpl(bag, prop)
    if (!impl) {
      throw new Error(
        `[mini-cordis] service "${prop}" is not provided`
        + `（ctx.${prop} 是严格读取；可空读取请用 ctx.get("${prop}")）`,
      )
    }
    // internal/get 拦截面（waterfall）：只在有监听器时才走派发机器，读路径零开销
    if (bag.events.get('internal/get')?.length) {
      return dispatchWaterfall(bag.events, ['internal/get', receiver, prop, () => impl.value])
    }
    return impl.value
  },
  has(target, prop) {
    if (Reflect.has(target, prop)) return true
    const bag = bagOf(target)
    return typeof prop === 'string' && !!bag && resolveImpl(bag, prop) !== undefined
  },
}

export class Context {
  /**
   * 本上下文归属的 fiber（生命周期所有者）。root context 没有 fiber；
   * 插件的 child context 在 Fiber 构造里指认。effect 必须有 fiber 才有归属。
   * 与 get/provide 等自有成员一样，服务不许占用 "fiber" 这个名字（已知限制）。
   */
  fiber?: Fiber

  /** 载体过滤钩子的 symbol（events.ts 的 kFilter；对齐 cordis Context.filter）。 */
  static readonly filter = kFilter

  constructor(parent?: Context) {
    // 标签视图沿父链原型继承（shadow 一名即隔离一名）；store/registry/events
    // 整树共享同一引用——上下文树是"生命周期树"，隔离靠标签不靠树
    const parentBag = parent ? bagOf(parent) : undefined
    const bag: ServiceBag = {
      ctx: undefined!,
      store: parentBag?.store ?? new Map(),
      isolate: (parentBag ? Object.create(parentBag.isolate) : Object.create(null)) as IsolateMap,
      registry: parentBag?.registry ?? new RegistryService(),
      events: parentBag?.events ?? new Map(),
      root: undefined!,
      parent,
    }
    bag.root = parentBag?.root ?? bag
    const proxy = new Proxy(this, contextProxyHandler)
    bag.ctx = parentBag?.ctx ?? proxy
    setBag(this, bag)
    setBag(proxy, bag)
    return proxy
  }

  /**
   * 铸一个子上下文，把 name 的隔离标签 shadow 到新槽（默认 Symbol(name)）。
   * 子树里同名服务可提供另一份实现；两次调用传同一 label 合流同一槽。
   * （对齐 cordis Context.isolate；"服务行多实例"的入口。）
   */
  isolate(name: string, label?: symbol): Context {
    const parentBag = bagOf(this)
    if (!parentBag) throw new Error('[mini-cordis] isolate() 必须通过 ctx 实例调用（不要解构方法）')
    const child = new Context(this)
    const childBag = bagOf(child)!
    const shadow: IsolateMap = Object.create(parentBag.isolate)
    shadow[name] = label ?? Symbol(name)
    childBag.isolate = shadow
    return child
  }

  /**
   * 注册服务（同名同槽冲突直接抛错，与真 cordis 一致：
   * `service "x" has been registered at <fiber>`；要隔离实例请用 isolate）。
   * 返回 disposer：出槽 → 槽内通知（依赖者收尾）→ 等 dependents 清空。
   * 插件内发起的 provide 走 fiber.effect（provide 即 effect，对齐 cordis），
   * 卸载自动撤销；root 上手动管理。check 是可选的可用性谓词（依赖就绪检查时调用）。
   */
  provide(name: string, service: unknown, check?: () => boolean): () => void | Promise<void> {
    const bag = bagOf(this)
    if (!bag) throw new Error('[mini-cordis] provide() 必须通过 ctx 实例调用（不要解构方法）')
    const fiber = this.fiber
    if (fiber && fiber.uid !== null && fiber.state !== 'disposed') {
      return fiber.effect(() => provideImpl(bag, this, name, service, check), `ctx.provide(${JSON.stringify(name)})`)
    }
    return provideImpl(bag, this, name, service, check)
  }

  /**
   * 覆写已提供服务的值（cordis 的 ctx.set）：仅提供 fiber 自己可以改，
   * 未提供/他者提供都抛错。经 internal/set waterfall 拦截面（有监听器时）。
   */
  set(name: string, value: unknown): void {
    const bag = bagOf(this)
    if (!bag) throw new Error('[mini-cordis] set() 必须通过 ctx 实例调用（不要解构方法）')
    const run = () => setImpl(bag, this, name, value)
    if (bag.events.get('internal/set')?.length) {
      dispatchWaterfall(bag.events, ['internal/set', this, name, value, run])
    } else {
      run()
    }
  }

  /**
   * 注册一条随本 fiber 卸载自动执行的 effect：execute 立即执行，
   * 返回的 disposer 由 fiber 收集，dispose 时逆序执行。支持生成器
   * （逐个 yield disposer，中途抛错回滚已收集）与 Promise<disposer>。
   * 必须在插件 apply 内调用——root context 没有 fiber，注册无主，直接 fail-loud。
   */
  effect(execute: EffectExecute, label?: string): () => void | Promise<void> {
    const fiber = this.fiber
    if (!fiber) {
      throw new Error('[mini-cordis] ctx.effect() requires a plugin fiber（请在插件 apply 内调用）')
    }
    return fiber.effect(execute, label)
  }

  /**
   * 挂载插件。创建 fiber 专属的 child Context（生命周期边界），同一插件
   * 定义归同一条 Runtime（runtime.fibers 归树）。未就绪的依赖使 fiber 扣在
   * pending，由 provide 通知（reflect.notify）精确唤醒。子 fiber 的 dispose
   * 注册为父 fiber 的一条 effect（级联卸载）——父卸载连带子卸载，孙随子，深度
   * 不限；root 上挂载的插件没有父 fiber，不参与级联（root 在 mini 版里不可卸载）。
   * 返回 Fiber 以便检查状态与显式 dispose。
   */
  plugin(pluginDef: Plugin, config?: unknown): Fiber {
    const bag = bagOf(this)
    if (!bag) throw new Error('[mini-cordis] plugin() 必须通过 ctx 实例调用（不要解构方法）')
    const runtime = bag.registry.ensure(pluginDef)
    const child = new Context(this)
    const fiber = new Fiber(child, resolvePlugin(pluginDef), config, runtime, bag.registry.counter, bagOf(child)!)
    const parentFiber = this.fiber
    if (parentFiber && parentFiber.uid !== null) {
      parentFiber.effect(() => {
        runtime.fibers.push(fiber)
        child.emit('internal/plugin', fiber)
        // disposer 本身可异步：父 fiber 卸载时会等待子 fiber 清理结算
        return () => fiber.dispose()
      }, `child <${fiber.name}>`)
    } else {
      runtime.fibers.push(fiber)
      child.emit('internal/plugin', fiber)
    }
    try {
      // 初始就绪检查 + 首次 refresh（dsh Fiber 构造尾部的同款动作）
      for (const name of fiber.inject) fiber.checkImpl(name)
      fiber.refresh()
    } catch (error) {
      // 装载失败已在 load 里回滚并出册；这里兜底 dispose（幂等）后原样上抛
      void Promise.resolve(fiber.dispose()).catch(() => {})
      throw error
    }
    return fiber
  }

  /** 可空读取：找不到返回 undefined，不抛错。 */
  get<T = unknown>(name: string): T | undefined {
    const bag = bagOf(this)
    const impl = bag ? resolveImpl(bag, name) : undefined
    return impl ? (impl.value as T) : undefined
  }

  /** 严格读取：找不到直接抛错（与 `ctx.<name>` 同一语义，但名字可以是运行时字符串）。 */
  require<T = unknown>(name: string): T {
    const bag = bagOf(this)
    const impl = bag ? resolveImpl(bag, name) : undefined
    if (!impl) {
      throw new Error(`[mini-cordis] service "${name}" is not provided（require 严格读取）`)
    }
    return impl.value as T
  }

  /** 是否可解析到该服务（本树、本标签视图下）。 */
  has(name: string): boolean {
    const bag = bagOf(this)
    return !!bag && resolveImpl(bag, name) !== undefined
  }

  /** 本上下文的父上下文（root 为 undefined）。供 scope 标签继承等机制沿链读取。 */
  get parent(): Context | undefined {
    return bagOf(this)?.parent
  }

  /** 本树的根上下文（默认隔离槽的分配点、合成事件载体的原型）。 */
  get root(): Context {
    return bagOf(this)!.root.ctx
  }

  // ---------- 事件系统（载体过滤协议）：五种派发 + on/once ----------

  /**
   * 注册监听器。插件内调用 → disposer 走 fiber effect（卸载自动摘除，级联卸载
   * 顺带清干净子树）；root 上调用 → 返回 disposer 手动管理。
   * options：布尔 = prepend 简写；{ prepend, global }（global 无视载体过滤）。
   * 注册先过 internal/listener bail 扩展点（返回非空 = 接管本次注册）。
   */
  on<K extends keyof Events>(name: K, listener: Events[K], options?: boolean | EventOptions): () => boolean {
    const bag = bagOf(this)
    if (!bag) throw new Error('[mini-cordis] 事件方法必须通过 ctx 实例调用（不要解构方法）')
    const takeover = dispatchBail(bag.events, [this, 'internal/listener', name, listener, options])
    if (takeover) return takeover as () => boolean
    return onEvent(bag.events, this, this.fiber, name as string, listener as (...args: any[]) => any, options)
  }

  /** 同 on，但 listener 首次调用后自摘（cordis once 同款包装）。 */
  once<K extends keyof Events>(name: K, listener: Events[K], options?: boolean | EventOptions): () => boolean {
    let dispose: () => boolean = () => false
    dispose = this.on(name, function (this: unknown, ...args: any[]) {
      dispose()
      return (listener as (...args: any[]) => any).apply(this, args)
    } as Events[K], options)
    return dispose
  }

  /**
   * 同步广播：不等待、忽略返回值；listener 同步抛错照常上抛。
   * 首参若是 object/function，视为载体（listener 的 this + 过滤载体），
   * 事件名移到第二参——服务通知按 isolate 槽过滤就靠这个协议。
   */
  emit<K extends keyof Events>(name: K, ...args: Parameters<Events[K]>): void
  emit(thisArg: object | ((...args: any[]) => unknown), name: string, ...args: unknown[]): void
  emit(...args: unknown[]): void {
    const bag = bagOf(this)
    if (!bag) throw new Error('[mini-cordis] 事件方法必须通过 ctx 实例调用（不要解构方法）')
    dispatchEmit(bag.events, args)
  }

  /** 全并发 await；任一 reject 时以 AggregateError 汇总上抛。载体协议同 emit。 */
  parallel<K extends keyof Events>(name: K, ...args: Parameters<Events[K]>): Promise<void>
  parallel(thisArg: object | ((...args: any[]) => unknown), name: string, ...args: unknown[]): Promise<void>
  parallel(...args: unknown[]): Promise<void> {
    const bag = bagOf(this)
    if (!bag) throw new Error('[mini-cordis] 事件方法必须通过 ctx 实例调用（不要解构方法）')
    return dispatchParallel(bag.events, args)
  }

  /** 顺序 await；listener 返回非 null/false/undefined 即停（bail），返回该值。载体协议同 emit。 */
  serial<K extends keyof Events>(name: K, ...args: Parameters<Events[K]>): Promise<Awaited<ReturnType<Events[K]> | undefined>>
  serial(thisArg: object | ((...args: any[]) => unknown), name: string, ...args: unknown[]): Promise<unknown>
  serial(...args: unknown[]): Promise<unknown> {
    const bag = bagOf(this)
    if (!bag) throw new Error('[mini-cordis] 事件方法必须通过 ctx 实例调用（不要解构方法）')
    return dispatchSerial(bag.events, args)
  }

  /** serial 的同步版：不 await，遇 bail 值即停并返回它。载体协议同 emit。 */
  bail<K extends keyof Events>(name: K, ...args: Parameters<Events[K]>): ReturnType<Events[K]>
  bail(thisArg: object | ((...args: any[]) => unknown), name: string, ...args: unknown[]): unknown
  bail(...args: unknown[]): unknown {
    const bag = bagOf(this)
    if (!bag) throw new Error('[mini-cordis] 事件方法必须通过 ctx 实例调用（不要解构方法）')
    return dispatchBail(bag.events, args)
  }

  /**
   * around 中间件链：listener 收 (...eventArgs, next)，调 next() 委托后继
   * （可改写返回值），不调 = 否决（后继与兜底都不执行）。
   * 调用方在最后一个参数位置传入兜底行为 inner。载体协议同 emit。
   */
  waterfall<K extends keyof Events>(name: K, ...args: Parameters<Events[K]>): ReturnType<Events[K]>
  waterfall(thisArg: object | ((...args: any[]) => unknown), name: string, ...args: unknown[]): unknown
  waterfall(...args: unknown[]): unknown {
    const bag = bagOf(this)
    if (!bag) throw new Error('[mini-cordis] 事件方法必须通过 ctx 实例调用（不要解构方法）')
    return dispatchWaterfall(bag.events, args)
  }
}
