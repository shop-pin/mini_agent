// mini-cordis 子上下文与作用域（scope）。
// 参照物：deepseek-harness-master/packages/core/scope/src/index.ts（createScope/
// bindScopeParent/ScopeParentBinding.rebind/scopeChainOf）与 store.ts（ScopedLayers
// 的分层 merge + effect 归属）。
//
// 核心认知：
//   - cordis 的 isolate 已对齐落地（core/reflect.ts）：服务表按标签分槽、同名
//     服务可多实例——它管"服务解析槽"。scope 管另一层：工具/注册表这类领域
//     结构的 scope-key 分层（ScopeLayers）——global 层铺底，scope 链从远
//     到近覆盖，**nearest scope wins**，"子遮蔽父"发生在分层注册表，不在服务表。
//     两层各司其职，与 dsh 的分工一致。
//   - dsh scope 层还有事件路由（scopeTarget：事件沿祖先链向上收容，绝不向下）；
//     mini 的每棵 agent 树自带独立事件域，子树事件天然隔离，无需载体路由，
//     有意不实现。
//
// scope 的本体只有一个：一个匿名 fiber（dsh 的 `function scope(): void {}`）
// + 一个打上 scope 标签的子上下文。经 scope.ctx 做的一切注册（effect/事件/
// 分层注册表条目）自动归属该 fiber，dispose 一次回滚。

import type { Context } from './context.js'

/** 作用域的身份：opaque、按引用比较（Symbol 就够了）。 */
export type ScopeKey = object

/** 每个 scope key 的父 scope（注册视图沿它向下继承；dsh 的事件收容沿它向上扩展）。 */
const scopeParents = new WeakMap<ScopeKey, ScopeKey>()

/** ctx → scope 标签。createScope 时打在 scope 的 ctx 上，沿 parent 链继承。 */
const scopeTags = new WeakMap<Context, ScopeKey>()

/** 父链改挂的特权凭据：只有原 bind 的持有者能 rebind（dsh ScopeParentBinding 同款）。 */
export interface ScopeParentBinding {
  /** 把 key 改挂到新父（同样的环检测）。前提：旧父下产出的东西没有被保留。 */
  rebind(parent: ScopeKey): void
}

/** bind 与 rebind 共享的环检测写入：每个消费者都要沿链走到根，闭环会全部死循环。 */
function linkScopeParent(key: ScopeKey, parent: ScopeKey): void {
  for (let cursor: ScopeKey | undefined = parent; cursor !== undefined; cursor = scopeParents.get(cursor)) {
    if (cursor === key) throw new Error('[mini-cordis] scope parent link would form a cycle')
  }
  scopeParents.set(key, parent)
}

/**
 * 绑定 key 的父 scope（一次性）。已绑过的 key 抛错：改链只能经原 bind 返回的
 * binding.rebind——作用域的祖先链不能被旁人挪动（对齐 dsh）。
 */
export function bindScopeParent(key: ScopeKey, parent: ScopeKey): ScopeParentBinding {
  if (scopeParents.has(key)) {
    throw new Error('[mini-cordis] scope key is already bound to a parent（改链要用原 bind 返回的 binding.rebind）')
  }
  linkScopeParent(key, parent)
  return {
    rebind(next: ScopeKey): void {
      linkScopeParent(key, next)
    },
  }
}

/** 读一个 key 的父 scope（root scope 为 undefined）。 */
export function scopeParentOf(key: ScopeKey): ScopeKey | undefined {
  return scopeParents.get(key)
}

/** 从 key 到根的链：nearest-first（[key, parent, grandparent, …]）。 */
export function scopeChainOf(key: ScopeKey | undefined): ScopeKey[] {
  const chain: ScopeKey[] = []
  for (let cursor = key; cursor !== undefined; cursor = scopeParents.get(cursor)) chain.push(cursor)
  return chain
}

/**
 * 读一个 ctx 归属的 scope 标签：沿 Context.parent 链向上找——scope 内挂的
 * 子插件（其 ctx 是 scope.ctx 的 child）自动继承标签，注册跟随 scope 层。
 * 这对应 dsh 里 `fiber.ctx.extend({ [kScope]: key })` 的属性继承行为。
 */
export function scopeOf(ctx: Context): ScopeKey | undefined {
  let current: Context | undefined = ctx
  while (current) {
    const tag = scopeTags.get(current)
    if (tag !== undefined) return tag
    current = current.parent
  }
  return undefined
}

/** scope 的壳：ctx 做注册入口，dispose 收口（透传 fiber 的幂等结算）。 */
export interface Scope {
  ctx: Context
  key: ScopeKey
  dispose(): Promise<void>
}

/** 匿名空插件：scope fiber 的骨架（dsh 的 `function scope(): void {}` 同款）。 */
function scopeFiber(): void {}

/**
 * 在 parent 下铸造一个作用域 = 匿名 fiber + 打标签的子上下文。
 * scope.ctx 能看到父链全部服务（同 isolate 标签视图下的槽位解析穿透），
 * 经它做的注册（ctx.effect / ctx.on / ScopeLayers.register）都归属 scope
 * fiber，dispose() 一次性回滚且幂等。key 必传：它是分层的身份，省不掉
 * （与 dsh 的单参签名分道，mini 有意要求显式 key）。
 */
export function createScope(parent: Context, key: ScopeKey, options?: { parent?: ScopeKey }): Scope {
  if (options?.parent !== undefined) bindScopeParent(key, options.parent)
  const fiber = parent.plugin(scopeFiber)
  const ctx = fiber.ctx
  scopeTags.set(ctx, key)
  return { ctx, key, dispose: () => fiber.dispose() }
}

/**
 * 分层注册表：一套 global 条目 + 每个 scope key 一层。
 *   写：register(ctx, …) 按 scopeOf(ctx) 落层；同层同名冲突抛错，
 *       不同层同名不冲突（这正是"同名不同实现"的位置）；undo 与空层回收
 *       挂 ctx.effect——条目生命周期自动跟随 scope fiber。
 *   读：resolve(scope) = global 铺底 + 沿 scope 链从最远祖先到本 scope 依次
 *       覆盖（nearest wins）；root 视图（scope=undefined）只有 global。
 */
export class ScopeLayers<V> {
  private readonly scoped = new Map<ScopeKey, Map<string, V>>()

  constructor(private readonly global = new Map<string, V>()) {}

  /** scope 层内的同名注册直接冲突（跨层同名是遮蔽，不是冲突）。 */
  register(ctx: Context, name: string, value: V): void {
    const scope = scopeOf(ctx)
    let target = scope === undefined ? this.global : this.scoped.get(scope)
    let created = false
    if (scope !== undefined && target === undefined) {
      target = new Map()
      this.scoped.set(scope, target)
      created = true
    }
    const layer = target!
    if (layer.has(name)) {
      const where = scope === undefined ? 'globally' : 'in this scope'
      throw new Error(`[mini-cordis] registry entry "${name}" has been registered ${where} already`)
    }
    layer.set(name, value)
    if (ctx.fiber !== undefined) {
      ctx.effect(() => () => {
        layer.delete(name)
        // 空层回收：undo 逆序清空后，scope 的层不留空壳
        if (scope !== undefined && layer.size === 0) this.scoped.delete(scope)
      }, `scope-registry.register("${name}")`)
    } else if (scope !== undefined) {
      // 有 scope 标签却没有 fiber 可挂（手工 new Context(scope.ctx) 这类）：
      // 条目将无法随 dispose 回滚，fail-loud 拒绝而非静默泄漏
      layer.delete(name)
      throw new Error('[mini-cordis] scope-layer registration requires a fiber（请经 scope.ctx 或其插件内 ctx 注册）')
    }
    // global 层 + 无 fiber（root）：条目随注册表生存——真 cordis 里 global
    // 挂在永不卸载的 root fiber 上，生存语义一致
  }

  /** 解析视图：global 铺底，key 链从最远祖先到本 scope 依次覆盖（nearest wins）。 */
  resolve(scope: ScopeKey | undefined): Map<string, V> {
    const merged = new Map(this.global)
    for (const key of scopeChainOf(scope).reverse()) {
      const layer = this.scoped.get(key)
      if (layer !== undefined) for (const [name, value] of layer) merged.set(name, value)
    }
    return merged
  }

  /** 便捷读取：解析后取单个条目。 */
  get(scope: ScopeKey | undefined, name: string): V | undefined {
    return this.resolve(scope).get(name)
  }
}
