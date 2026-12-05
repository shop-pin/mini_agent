// mini-cordis 事件系统——五种派发、waterfall、载体过滤（thisArg + Context.filter）。
// 参照物：deepseek-harness-master/vendor/cordis/src/events.ts（EventsService 全量）。
//
// 五种派发（语义照抄真源码）：
//   emit      —— 同步广播，不等待、忽略返回值；listener 同步抛错照常上抛（fail-loud）
//   parallel  —— 全并发 await（allSettled），任一 reject 则 AggregateError 汇总上抛
//   serial    —— 顺序 await；listener 返回 bail 值即停并返回该值
//   bail      —— serial 的同步版
//   waterfall —— around 中间件：listener 收 (...eventArgs, next)，调 next() 委托后继
//                （可改写返回值），不调 = 否决（后继与 inner 都不执行）
//   五者的 listener `this` 都绑到载体（无载体时为 undefined/null）。
//
// 载体过滤协议：
//   - thisArg 首参探测：派发首参若是 object/function，先 shift 出来，兼任 listener
//     的 this 与过滤载体；事件名从第二参开始（真源码 events.ts:163 同款判定）
//   - Context.filter：载体可带 kFilter 函数（this=载体，入参 listener 的注册 ctx），
//     返回 false 的监听器本轮不收；hook.global = true 无视过滤
//   - reflect.notify 给 internal/service 合成带 filter 的载体——"服务通知只达
//     同 isolate 槽"由此实现（事件总线本身全局于树，隔离全靠载体）
//
// internal/* 框架事件家族（cordis 的拦截面）：
//   internal/plugin   —— fiber 挂载 / 卸载（emit，fiber）
//   internal/status   —— fiber 状态迁移（emit，fiber + 旧状态）
//   internal/service  —— 服务落表/离槽（emit，带过滤载体，name + 当前值）
//   internal/dispatch —— 非 internal 事件派发前的诊断面（emit）
//   internal/listener —— on() 注册时的 bail 扩展点（返回非空 = 接管注册）
//   internal/get|set  —— ctx 严格读取 / set 写入的 waterfall 拦截
//   internal/update|config|commit 依赖 config schema 层（mini 无此层），不做

/** 取函数参数元组（cosmokit 同名工具的最小版）。 */
export type Parameters<F> = F extends (...args: infer P) => any ? P : never
/** 取函数返回类型。 */
export type ReturnType<F> = F extends (...args: any) => infer R ? R : never

/**
 * 事件表：用户用 declaration merging 自己长出来（与 Service 的类型声明同一姿势）：
 *
 *   declare module './events.js' {
 *     interface Events { 'demo/text'(s: string): void }
 *   }
 *
 * waterfall 类事件的最后一个参数是 next，由派发方在调用时以"兜底行为"填充。
 * internal/* 为框架保留段，插件可监听但不要派发同名事件。
 */
export interface Events {
  'internal/plugin'(fiber: unknown): void
  'internal/status'(fiber: unknown, oldState: string): void
  'internal/service'(name: string, value: unknown): void
  'internal/dispatch'(mode: string, name: string, args: unknown[], thisArg: unknown): void
  'internal/listener'(name: string, listener: unknown, options: EventOptions): unknown
  'internal/get'(ctx: unknown, name: string, next: () => unknown): unknown
  'internal/set'(ctx: unknown, name: string, value: unknown, next: () => void): void
}

/** 载体上的过滤钩子 symbol（Context.filter 静态成员指向它）。 */
export const kFilter: unique symbol = Symbol('mini-cordis.filter')

/** bail 判定：非 null/false/undefined 的返回值都会让 serial/bail 停下来。 */
export function isBailed(value: unknown): boolean {
  return value !== null && value !== false && value !== undefined
}

/** on()/once() 的选项；布尔是 prepend 的简写（cordis 同款）。 */
export interface EventOptions {
  /** 插到同事件监听器列表最前。 */
  prepend?: boolean
  /** 无视载体过滤，所有派发都收（框架内部监听器用）。 */
  global?: boolean
}

/** 已注册的单条监听器记录：注册 ctx 供载体过滤检查。 */
export interface Hook {
  ctx: unknown
  callback: (...args: any[]) => any
  global?: boolean
}

/** 一棵上下文树一个事件域：共享 Map（挂在 ServiceBag 上随树传递）。 */
export type HookMap = Map<string, Hook[]>

/** 取（必要时建立）某事件名的监听器列表。 */
export function getHooks(events: HookMap, name: string): Hook[] {
  const hooks = events.get(name) ?? []
  events.set(name, hooks)
  return hooks
}

/**
 * 派发解析（cordis _resolve 同款）：载体探测 → internal/dispatch 诊断 → 过滤。
 * 返回 [载体, 放行的回调列表]。事件与 isolate/scope 的隔离完全由载体决定，
 * 总线本身不做任何按源过滤。
 */
function resolveDispatch(
  events: HookMap,
  type: string,
  args: unknown[],
): readonly [unknown, ((...args: any[]) => any)[], string | symbol] {
  const thisArg = typeof args[0] === 'object' || typeof args[0] === 'function' ? args.shift() : null
  const name = args.shift() as string
  if (!(typeof name === 'string' && name.startsWith('internal/')) && events.get('internal/dispatch')?.length) {
    dispatchEmit(events, ['internal/dispatch', type, name, args, thisArg])
  }
  const filter = thisArg !== null
    ? (thisArg as Record<symbol, unknown>)[kFilter] as ((this: unknown, ctx: unknown) => boolean) | undefined
    : undefined
  const hooks = events.get(name) ?? []
  return [thisArg, hooks
    .filter(hook => hook.global || !filter || filter.call(thisArg, hook.ctx))
    .map(hook => hook.callback), name]
}

/** emit：同步广播；快照列表在 resolveDispatch 的 filter+map 处定死。 */
export function dispatchEmit(events: HookMap, args: unknown[]): void {
  const [thisArg, callbacks] = resolveDispatch(events, 'emit', args)
  for (const callback of callbacks) Reflect.apply(callback, thisArg, args)
}

/** parallel：全并发 await；任一 reject 时汇总为 AggregateError 上抛（带事件名，对齐上游 4.2.0）。 */
export async function dispatchParallel(events: HookMap, args: unknown[]): Promise<void> {
  const [thisArg, callbacks, name] = resolveDispatch(events, 'parallel', args)
  const results = await Promise.allSettled(callbacks.map(callback => Reflect.apply(callback, thisArg, args)))
  const errors = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
  if (!errors.length) return
  const label = typeof name === 'symbol' ? String(name) : `"${name}"`
  throw new AggregateError(errors.map(e => e.reason), `one or more listeners of event ${label} failed`)
}

/** serial：顺序 await，遇 bail 值即停并返回它；全部走完返回 undefined。 */
export async function dispatchSerial(events: HookMap, args: unknown[]): Promise<unknown> {
  const [thisArg, callbacks] = resolveDispatch(events, 'serial', args)
  for (const callback of callbacks) {
    const result = await Reflect.apply(callback, thisArg, args)
    if (isBailed(result)) return result
  }
}

/** bail：serial 的同步版（不 await，listener 返回 promise 视为非 bail 值）。 */
export function dispatchBail(events: HookMap, args: unknown[]): unknown {
  const [thisArg, callbacks] = resolveDispatch(events, 'bail', args)
  for (const callback of callbacks) {
    const result = Reflect.apply(callback, thisArg, args)
    if (isBailed(result)) return result
  }
}

/**
 * waterfall：around 中间件链。args 的最后一项是 inner（兜底行为）；
 * next 闭包链逐个 shift 监听器，耗尽后落到 inner。listener 不调 next = 否决。
 */
export function dispatchWaterfall(events: HookMap, args: unknown[]): unknown {
  const [thisArg, callbacks] = resolveDispatch(events, 'waterfall', args)
  const inner = args.pop() as (...args: any[]) => any
  const dispatch = (): unknown => {
    const callback = callbacks.shift()
    if (!callback) return inner()
    let called = false
    const next = () => {
      if (called) throw new Error('next() called multiple times')
      called = true
      return dispatch()
    }
    return Reflect.apply(callback, thisArg, [...args, next])
  }
  return dispatch()
}

/**
 * 注册监听器。fiber 存在且存活（插件内）→ 走 fiber effect，卸载自动摘除；
 * root（无 fiber）→ 直接登记，disposer 由调用者手动管理。
 * 已 disposed 的 fiber 上注册 → fail-loud（对齐 cordis assertActive）。
 * 返回 disposer：摘除该监听器，返回是否仍处于注册状态。
 */
export function onEvent(
  events: HookMap,
  ctx: unknown,
  fiber: import('./fiber.js').Fiber | undefined,
  name: string,
  listener: (...args: any[]) => any,
  options?: boolean | EventOptions,
): () => boolean {
  const opts: EventOptions = typeof options === 'object' && options !== null
    ? options
    : { prepend: options as boolean | undefined }
  const hook: Hook = { ctx, callback: listener, global: opts.global }
  const hooks = getHooks(events, name)
  const disposer = () => {
    const index = hooks.indexOf(hook)
    if (index >= 0) {
      hooks.splice(index, 1)
      return true
    }
    return false
  }
  const insert = () => { opts.prepend ? hooks.unshift(hook) : hooks.push(hook) }
  if (fiber) {
    if (fiber.uid === null || fiber.state === 'disposed') {
      throw new Error(`[mini-cordis] cannot register listener on disposed fiber <${fiber.name}>`)
    }
    fiber.effect(() => {
      insert()
      // effect 通道只收 void 语义的 disposer；boolean 返回值
      // 是 on 公开 API 的语义，留给 on 的直接调用者
      return () => void disposer()
    }, `ctx.on(${JSON.stringify(name)})`)
  } else {
    insert()
  }
  return disposer
}
