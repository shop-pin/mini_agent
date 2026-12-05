// mini-cordis 插件注册表——三形态归一化 + per-tree Runtime。
// 参照物：deepseek-harness-master/vendor/cordis/src/registry.ts（Plugin.Runtime 段）。
//
// 对齐点：真 cordis 的 registry 按"插件定义"归 Runtime（同一插件的全部 fiber
// 共享一条记录，runtime.fibers 即归树），依赖通知沿 runtime×fibers 精确失效。
// 每棵树一个 RegistryService（挂 ServiceBag 随树传递），pending 等待由
// reflect.notify 驱动。

import type { Fiber, Plugin, PluginObject } from './fiber.js'

/**
 * 插件三形态归一化为 PluginObject：
 *   - 对象形态：原样返回（name/inject/apply）
 *   - 箭头函数形态：函数体即 apply（箭头函数没有 prototype）
 *   - 类形态：构造函数即入口，包一层 new（Service 子类插件靠构造器注册服务）
 *
 * 已知限制：带 prototype 的普通 function 会被当类处理（new 调用）——
 * 函数形态请一律用箭头函数，与 cordis 教程的约定一致。
 */
export function resolvePlugin(plugin: Plugin): PluginObject {
  if (typeof plugin === 'function') {
    if (plugin.prototype !== undefined) {
      const Cls = plugin as new (ctx: import('./context.js').Context, config: unknown) => void
      return { name: plugin.name, apply: (ctx, config) => void new Cls(ctx, config) }
    }
    return { name: plugin.name, apply: plugin as (ctx: import('./context.js').Context, config: unknown) => void }
  }
  return plugin
}

/** 同一插件定义共享的运行时记录（dsh Plugin.Runtime 同构）。 */
export interface Runtime {
  /** 显示名（fiber 的 name 兜底用它）。 */
  name?: string
  /** 注册身份：插件定义本身的引用（函数或对象）。 */
  callback: Plugin
  /** 本插件全部活 fiber（挂载时入册，dispose/apply 失败时出册）。 */
  fibers: Fiber[]
}

/** 一棵树一个注册表（挂 ServiceBag）：Runtime 归档 + fiber uid 计数。 */
export class RegistryService {
  private readonly _internal = new Map<Plugin, Runtime>()
  private _counter = 0

  /** 分配下一个 fiber uid（读即自增，dsh 同款）。 */
  get counter(): number {
    return ++this._counter
  }

  /** 遍历本树全部 Runtime（notify 的精确失效走这里）。 */
  values(): IterableIterator<Runtime> {
    return this._internal.values()
  }

  /** 该 Runtime 是否仍归属本注册表。 */
  has(runtime: Runtime): boolean {
    return this._internal.get(runtime.callback) === runtime
  }

  /** 注销 Runtime（最后一个 fiber 出册时）。 */
  remove(runtime: Runtime): void {
    if (this._internal.get(runtime.callback) === runtime) this._internal.delete(runtime.callback)
  }

  /** 取（必要时建立）插件定义的 Runtime。 */
  ensure(pluginDef: Plugin): Runtime {
    const existing = this._internal.get(pluginDef)
    if (existing) return existing
    const runtime: Runtime = { name: resolvePlugin(pluginDef).name || undefined, callback: pluginDef, fibers: [] }
    this._internal.set(pluginDef, runtime)
    return runtime
  }
}
