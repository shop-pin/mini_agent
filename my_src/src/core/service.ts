// mini-cordis Service 基类。
// 参照物：deepseek-harness-master/vendor/cordis/src/service.ts（constructor 内
// `self.ctx.reflect.provide(name, self, ...)`）。
//
// 用法：子类构造时 `super(ctx, '服务名')`，实例即在 ctx 上可读：
//   class Greeter extends Service { constructor(ctx: Context) { super(ctx, 'greeter') } }
//   ctx.greeter  // → Greeter 实例（service 即服务值）
//
// 类型面：`ctx.greeter` 能有 Greeter 类型靠 declaration merging，由插件方自己声明：
//   declare module './context.js' { interface Context { greeter: Greeter } }
//
// isolate 提示：同一 Service 类可在 ctx.isolate('名') 的子树里各 new 一份
// （同名不同槽，互不冲突）——多实例模式对 Service 同样成立。
// check：可选可用性谓词，透传给 provide；依赖者就绪检查（strictImpl）时调用。

import type { Context } from './context.js'

export class Service {
  /** 挂回注册时的 ctx，子类由此访问其他服务（this.ctx.tools 之类）。 */
  protected ctx: Context

  constructor(ctx: Context, name: string, check?: () => boolean) {
    this.ctx = ctx
    ctx.provide(name, this, check)
  }
}
