// mini-cordis 内核：服务仓库、isolate 分槽解析与依赖通知（reflect）。
// 参照物：deepseek-harness-master/vendor/cordis/src/reflect.ts（store/Impl、
// provide 的 effect 化与依赖感知拆卸、set 归属校验、notify 的精确失效 +
// internal/service 载体过滤）与 context.ts（isolate 标签表的原型链 shadow）。
//
// isolate 对齐（"整树共享一张服务表"到"按标签分槽"的再修正）：
//   - 服务实现仓库 store 按 isolate 标签（symbol）分槽：一张物理表、多个名字空间
//   - 默认槽：首次 provide 在树根分配 Symbol(name)——全树同名同槽
//   - ctx.isolate(name, label?) 之后的子树：同名服务解析到新槽，可提供另一份
//     实现（"服务行多实例"）；两次 isolate 传同一 label 合流同一槽
//   - 解析：bag.isolate[name]（原型链 shadow 的标签表）→ store.get(标签)
//   - 解析宽容度对齐 cordis 代理想理：只看"槽里有没有"，不卡提供方状态
//     （提供方收尾期间依赖者仍可读）；严格门（provider 已 active + check 谓词）
//     只用于依赖就绪检查 strictImpl，即 fiber.checkImpl 的进表/出表
//
// provide 即 effect + 依赖感知拆卸（对齐 dsh Impl.dependents/release）：
//   - 插件内 provide 走 fiber.effect，卸载自动撤销
//   - provide 撤销顺序：出槽 → 槽内通知（依赖者趁槽位还在时收尾/重载）→
//     等 dependents 清空（release promise；依赖者在自身卸载/重载的 committed
//     结算里自摘并唤醒——见 fiber.releaseCommitted）
//   - loading 期间 provide 不唤醒：等提供 fiber 转 ACTIVE 时统一通知
//     （fiber.load），对齐 cordis"ACTIVE 才 notify"

import { kFilter, dispatchEmit } from './events.js'
import type { HookMap } from './events.js'
import type { Context } from './context.js'
import type { Fiber } from './fiber.js'
import type { RegistryService } from './registry.js'

/** 隔离标签表：service name → symbol；子表以父表为原型，shadow 一名即隔离一名。 */
export type IsolateMap = Record<string, symbol>

/** 服务实现行（dsh Impl 同构）。 */
export interface Impl {
  /** 落表序号：epoch 用它感知"同名换实例"。 */
  uid: number
  name: string
  value: unknown
  /** 提供 fiber；root 手动 provide 无 fiber（视为常驻）。 */
  fiber: Fiber | undefined
  /** 可用性谓词：依赖就绪检查（strictImpl）时调用。 */
  check: (() => boolean) | undefined
  /** 实际落槽的隔离标签（可能 ≠ 默认槽：经 isolate 的子树 provide）。 */
  isolate: symbol
  /** 装载了该实现的依赖 fiber（支撑依赖感知拆卸）。 */
  dependents: Set<Fiber>
  /** 最后一个依赖者离开时唤醒 provide 撤销的等待。 */
  release: (() => void) | undefined
}

/**
 * 一棵树的服务袋：store/registry/events/isolate 全部根部创建、子层拿引用
 * （isolate 例外：子层可以换成父表的原型链 shadow）。WeakMap 挂 raw 实例与
 * proxy 两个身份（this 身份问题，见 context.ts 头注）。
 */
export interface ServiceBag {
  /** 树根的 proxy（合成 internal/service 载体的原型）。 */
  ctx: Context
  /** 实现仓库：isolate 标签 → Impl。 */
  store: Map<symbol, Impl>
  /** 本 ctx 的标签视图（原型链继承父层；root 的原型是 null）。 */
  isolate: IsolateMap
  /** 本树的插件注册表（notify 的遍历域）。 */
  registry: RegistryService
  /** 本树的事件域。 */
  events: HookMap
  /** 树根 bag（默认槽分配点）。 */
  root: ServiceBag
  parent?: Context
}

// key 同时挂 raw 实例与 proxy：构造函数里 `this` 是 raw，而使用者手里的引用
// 是 proxy。同一份 bag 挂两个 key，查找/注册无论从哪个身份进来都能命中。
const bags = new WeakMap<Context, ServiceBag>()

/** 取 ctx 的服务袋；解构调用（this 身份丢失）时 fail-loud。 */
export function bagOf(ctx: Context): ServiceBag | undefined {
  return bags.get(ctx)
}

/** 注册 bag（Context 构造时对 raw 与 proxy 双身份各挂一次）。 */
export function setBag(ctx: Context, bag: ServiceBag): void {
  bags.set(ctx, bag)
}

let implCounter = 0

/** 本 ctx 视角下 name 的隔离标签。 */
export function isolateLabelOf(bag: ServiceBag, name: string): symbol | undefined {
  return bag.isolate[name]
}

/** 按标签出仓：只看槽位，不卡提供方状态（提供方收尾期间依赖者仍可读）。 */
export function resolveImpl(bag: ServiceBag, name: string): Impl | undefined {
  const key = bag.isolate[name]
  return key ? bag.store.get(key) : undefined
}

/** 就绪检查（严格）：提供 fiber 已 active（或 root 常驻）+ check 谓词通过。 */
export function strictImpl(bag: ServiceBag, name: string): Impl | undefined {
  const impl = resolveImpl(bag, name)
  if (!impl) return undefined
  if (impl.fiber && impl.fiber.state !== 'active') return undefined
  if (impl.check) {
    try {
      if (!impl.check()) return undefined
    } catch (error) {
      console.error(`[mini-cordis] check() failed for service "${name}"`, error)
      return undefined
    }
  }
  return impl
}

/** 落表（dsh reflect.provide 同构）：默认槽分配 → Impl 行入仓 → ACTIVE 才通知。 */
export function provideImpl(
  bag: ServiceBag,
  ctx: Context,
  name: string,
  value: unknown,
  check?: () => boolean,
): () => Promise<void> {
  bag.root.isolate[name] ??= Symbol(name)
  const key = bag.isolate[name]
  const existing = bag.store.get(key)
  if (existing) {
    throw new Error(`[mini-cordis] service "${name}" has been registered at <${existing.fiber?.name ?? 'root'}>`)
  }
  const impl: Impl = {
    uid: ++implCounter,
    name,
    value,
    fiber: ctx.fiber,
    check,
    isolate: key,
    dependents: new Set(),
    release: undefined,
  }
  bag.store.set(key, impl)
  ctx.fiber?.provisions.add(impl)
  // loading 期间不唤醒（对齐 cordis：等 ACTIVE 转换统一通知，见 fiber.load）
  if (!ctx.fiber || ctx.fiber.state === 'active') notify(bag, [name])
  return () => disposeImpl(bag, name, impl)
}

/** 撤销一份实现：出槽 → 槽内通知（依赖者开始收尾）→ 等 dependents 清空。 */
function disposeImpl(bag: ServiceBag, name: string, impl: Impl): Promise<void> {
  if (bag.store.get(impl.isolate) === impl) bag.store.delete(impl.isolate)
  notify(bag, [name], (ctx, n) => isolateLabelOf(bagOf(ctx)!, n) === impl.isolate)
  return new Promise<void>(resolve => {
    impl.release = resolve
    if (!impl.dependents.size) resolve()
  }).then(() => {
    impl.release = undefined
  })
}

/** 覆写已提供服务的值（仅提供 fiber 自己可以 set——归属校验对齐 cordis）。 */
export function setImpl(bag: ServiceBag, ctx: Context, name: string, value: unknown): void {
  const impl = resolveImpl(bag, name)
  if (!impl) throw new Error(`[mini-cordis] cannot set property "${name}" without provide`)
  if (impl.fiber !== ctx.fiber) throw new Error(`[mini-cordis] cannot set property "${name}" in multiple fibers`)
  impl.value = value
}

/**
 * 依赖通知（dsh reflect.notify 同构）：沿本树 registry 的 runtime×fibers 精确
 * 失效——只碰 inject 含该名、同 isolate 槽的 fiber（checkImpl + refresh）；
 * 随后以"带 filter 的合成载体"emit internal/service（事件隔离与 isolate 槽对齐）。
 * 默认 filter = 与通知发起 ctx 同槽。
 */
export function notify(
  bag: ServiceBag,
  names: readonly string[],
  filter?: (ctx: Context, name: string) => boolean,
): void {
  const match = filter ?? ((ctx, name) => isolateLabelOf(bagOf(ctx)!, name) === isolateLabelOf(bag, name))
  for (const runtime of bag.registry.values()) {
    for (const fiber of [...runtime.fibers]) {
      let hasUpdate = false
      for (const name of names) {
        if (!fiber.inject.includes(name)) continue
        if (!match(fiber.ctx, name)) continue
        hasUpdate = true
        fiber.checkImpl(name)
      }
      if (hasUpdate) fiber.refresh()
    }
  }
  for (const name of names) {
    const carrier = Object.assign(Object.create(bag.ctx), {
      [kFilter]: (ctx: Context) => match(ctx, name),
    })
    dispatchEmit(bag.events, [carrier, 'internal/service', name, resolveImpl(bag, name)?.value])
  }
}
