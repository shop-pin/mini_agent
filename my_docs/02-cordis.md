# 02 cordis 地基

> mini-cordis 是自研的插件化服务容器，框架里一切能力的装载体。
> 本篇按模块讲机制：Context / Fiber / Events / Scope / Loader / Service。
> 核心源码都在 `src/core/`，对外入口是 `Context`。

## cordis 是什么

插件化 IoC：**行清单 → loader → fiber 树**。插件是"对 ctx 做注册"的代码单元，
支持三形态（`registry.ts` 的 `resolvePlugin` 归一为 `{ name, inject?, apply }`）：

- 对象形态：`{ name, inject, apply(ctx, config) }`
- 箭头函数形态：函数体即 apply
- 类形态：构造函数即入口（`Service` 子类插件靠构造器注册服务）

一棵上下文树共享一份 `ServiceBag`（`reflect.ts`）：`store`（服务实现仓库）、
`registry`（插件注册表）、`events`（事件域）整树同引用；`isolate`（隔离标签
视图）沿父链原型继承。**上下文树是"生命周期树"，隔离靠标签不靠树。**
Context 实例被 Proxy 包裹，`ctx.<name>` 即服务读取。

## Context（context.ts）

### Proxy get 关卡

`ctx.<name>` 走 get 陷阱：symbol 键直通（内部机制会读）、`then` 返回 undefined
（thenable 安全）、自有属性与原型链方法优先于服务查找（因此服务不许与
`get`/`provide`/`require` 这些名字冲突）。命中返回实现值，未命中**严格抛错**——
可空读取请用 `ctx.get(name)`，运行时字符串用 `ctx.require(name)`，探测用
`ctx.has(name)`。有监听器时严格读取还要过 `internal/get` waterfall 拦截面
（读路径零开销：没有监听器就不进派发机器）。

内部状态存 WeakMap，key 同时挂 raw 实例与 proxy 两个身份——Proxy 会改变
`this` 身份，`#private` 品牌检查会在 proxy 身份上直接 TypeError，双挂解决。
所有方法都要求经 ctx 实例调用（解构丢 this 时 `bagOf` 返回 undefined，fail-loud）。

### provide 的三语义

`ctx.provide(name, value, check?)` 返回 disposer，三个语义各占一段生命周期：

1. **冲突 fail-loud**：同名同槽已注册直接抛错（`service "x" has been registered`）。
   要同名多实例请走 isolate——冲突在槽位粒度上判定。
2. **清理**：disposer 执行"出槽 → 槽内通知（依赖者趁槽位还在时收尾/重载）→
   等 dependents 清空"（release promise；依赖者在自身卸载/重载的 committed
   结算里自摘并唤醒）。插件内发起的 provide 走 fiber.effect——
   **provide 即 effect**，插件卸载自动撤销。
3. **唤醒等待者**：落表后 `notify` 沿本树 registry 精确失效——只碰 inject
   含该名、且同 isolate 槽的 fiber（checkImpl + refresh）。提供方还在 loading
   时不唤醒，等转 ACTIVE 统一通知（`fiber.ts` 的 `load`）。

`check` 是可选可用性谓词：依赖就绪检查（`strictImpl`：提供 fiber 已 active +
谓词通过）时调用；宽容解析（`resolveImpl`）只看槽位，不卡提供方状态。

其余入口：`isolate(name, label?)` 铸子上下文，把 name 的标签 shadow 到新槽
（子树里同名服务可提供另一份实现；两次调用传同一 label 合流同一槽）；
`set(name, value)` 覆写已提供服务的值（仅提供 fiber 自己可以，归属校验）；
`plugin(def, config)` 挂载子插件（见下）。

## Fiber（fiber.ts）

一个插件实例 = 一个 Fiber，持有专属 child Context（生命周期边界）与自己的
apply/config/inject。

### 状态机

```
pending ──依赖齐──▶ loading ──apply 成功──▶ active
   ▲                  │apply 抛错             │
   │                  ▼                       ▼
   └──依赖回归◀──依赖消失(unload)        显式 dispose
                     （可复活）          （终局 disposed，不可复活）
```

### inject 等待链断环

声明 `inject: ["a", "b"]` 的插件，依赖未齐时扣在 pending，不执行 apply。
任何 provide 落表/离槽都会经 `notify` 唤醒相关 fiber 重查（`checkImpl` 进出
就绪表）并 `refresh`。refresh 比对 **epoch**——依赖编码串
`${revision}:${implUid}:...`，缺依赖时为 `INACTIVE`：

- `INACTIVE → epoch`：首次装载（apply）
- `epoch → INACTIVE`：依赖消失，卸载，回落 pending（可复活）
- `epoch → epoch'`：依赖实例被替换，卸载旧装载后重载（apply 重跑）

**inject 把"书写顺序"从装配语义里剔除**——声明顺序无关，等待自动断环续链。

### effect 账本

`ctx.effect(execute)`：execute 立即执行，产出的 disposer 收进 fiber 账本；
dispose 时**逆序**执行（`drainRecords`，单个抛错只记日志不阻断其余清理）。
execute 的返回形态：disposer / void / `Promise<disposer>`（异步注册，晚到晚收；
setup 抛错则回滚已收部分）/ 生成器（逐个 yield 即时收集，**中途抛错逆序回滚
已收集部分**——组合 effect 的事务语义）。在已 disposed 的 fiber 上注册 →
fail-loud。

### 装载 / 卸载 / 回滚

- `load`：提交依赖快照 `committed`（向每个依赖 impl 登记 dependents）→ apply →
  ACTIVE → 唤醒自己 provisions 里的服务的等待者。
- **apply 抛错**：已收集 effect 逆序排干 + committed 结算 + 出册 + 置 disposed
  终局，错误包上插件名原样上抛。失败 fiber 不复活（无 update 恢复通道）。
- `unload`（epoch 驱动或 dispose 收尾）三步定序：①先离开 ACTIVE（此刻槽位还在，
  依赖者被唤醒后仍可读服务收尾）→ ②逆序撤自己的 effect（provide 撤销在此）→
  ③committed 结算（从依赖的 provider 的 dependents 自摘，最后一个走时唤醒
  release）。
- **级联卸载**：`ctx.plugin()` 创建的子 fiber，其 dispose 注册为父 fiber 的一条
  effect——父卸载连带子卸载，孙随子，深度不限。`dispose()` 幂等（首次调用创建
  结算 promise，之后返回同一个）。

## Events（events.ts）

一棵树一个事件域（`HookMap` 挂在 ServiceBag 上）。监听器经 `ctx.on` / `ctx.once`
注册：插件内调用走 fiber effect（卸载自动摘除），root 上手动管理。
事件表 `Events` 由使用方 declaration merging 自行长出。

### 五种派发

| 派发 | 语义 |
|---|---|
| `emit` | 同步广播，不等待、忽略返回值；listener 同步抛错照常上抛 |
| `parallel` | 全并发 await（allSettled），任一 reject 则 AggregateError 汇总上抛 |
| `serial` | 顺序 await；listener 返回非 null/false/undefined 即停（bail）并返回该值 |
| `bail` | serial 的同步版（不 await） |
| `waterfall` | around 中间件链：listener 收 `(...args, next)`，调 `next()` 委托后继（可改写返回值），**不调 = 否决**；调用方在末参传兜底行为 inner |

### 载体过滤协议

派发首参若是 object/function，视为**载体**：兼任 listener 的 `this` 与过滤
载体，事件名从第二参开始。载体可带 `kFilter` 函数（`Context.filter` 静态成员），
返回 false 的监听器本轮不收；`{ global: true }` 的监听器无视过滤。事件总线
本身全局于树，**隔离全靠载体**——`internal/service` 合成带 filter 的载体，
"服务通知只达同 isolate 槽"由此实现。

### internal/* 框架事件家族

`internal/plugin`（挂载/卸载）、`internal/status`（状态流转）、`internal/service`
（服务落表/离槽）、`internal/dispatch`（派发诊断面）、`internal/listener`
（注册接管扩展点）、`internal/get|set`（读取/写入的 waterfall 拦截）。
插件可监听，不要派发同名事件。

### 产品侧典型用点

| 事件 | 派发方式 | 用途 |
|---|---|---|
| `agent/pre-step` | waterfall | turn/step 边界的输入改写与拒绝 |
| `agent/turn-stopping` | serial | turn 收敛前最后裁决（goal 监听器 steer/block） |
| `agent/turn-end` | emit | loop 监听器决定下一 tick 的定时 |
| `tools/pre-execute` | waterfall | 审批瀑布（监听器经 `monotonic` 只能加严） |
| `tools/post-execute` | waterfall | 输出改写 / guard 追加提醒 |
| `llm/stream` | waterfall | 换流实现（默认透传适配器） |

## Scope（scope.ts）

作用域 = **匿名 fiber + 打了 scope 标签的子上下文**。`createScope(parent, key)`
铸造；经 `scope.ctx` 做的一切注册（effect / 事件 / ScopeLayers 条目）自动归属
scope fiber，`dispose()` 一次幂等回滚。祖先链经 `bindScopeParent` 一次性绑定
（改链只能用原 bind 返回的 `binding.rebind`，带环检测）；`scopeChainOf` 给出
nearest-first 链。

`ScopeLayers<V>` 是分层注册表：global 层铺底，scope 链从最远祖先到本 scope
依次覆盖（**nearest wins**）；同层同名注册抛错，跨层同名是遮蔽不是冲突；
条目的 undo 挂 `ctx.effect`，生命周期跟随 scope fiber。

与 isolate 的分工：isolate 管"服务解析槽"，scope 管"工具/注册表这类领域结构
的 scope-key 分层"。需要如实注明：这是一套完整的容器能力，当前产品装配
（`cordis.config.ts`）未大量使用；mini 的每棵 agent 树自带独立事件域，dsh
scope 层的事件路由（scopeTarget）有意不实现。

## Loader（loader.ts）

行模型与解析的落点。**id ≠ name**：`id` 是配置身份（分层叠加的去重键，patch
整行替换按它），`name` 是实现入口（`resolve(name)` 的键；同 name 多 id 合法，
配合 isolate 声明即多实例）。

- `disabled: true` = 该行不挂载。"注释掉"的机制化：上层 profile 把同 id 行
  替换成 disabled 行即下线能力；占位行不需要插件实现（loader 在 resolve 之前
  跳过）。
- `isolate: { 服务名: true | 组名 }` = entry 级隔离声明：`true` 行独占
  （`Symbol(name#id)`），组名字符串让多行共享一份实现（`Symbol(name#组名)`）。
- `loadRows(ctx, rows, resolve)`：同 id 后写胜（整行替换）→ disabled 过滤 →
  resolve → `ctx.plugin`。行记录挂树根（`dumpTree` 用任意 ctx 都能读到同一份）。
- 依赖晚到的行由 provide 通知唤醒，激活与书写顺序无关。

## Service 基类与 registry（service.ts / registry.ts）

`Service` 基类把"类即服务"压成一行：构造时 `super(ctx, '服务名')` 即同步
`ctx.provide(name, this)`——实例本身就是服务值，`ctx.<name>` 读到的就是它。
子类经 `this.ctx` 访问其他服务；类型面靠插件方 declaration merging
（`declare module … { interface Context { tools?: ToolsService } }`）。
可选 `check` 谓词透传给 provide，参与依赖就绪检查。同一 Service 类可在
isolate 子树里各 new 一份（同名不同槽）。

`registry.ts`：`resolvePlugin` 做三形态归一（带 prototype 的 function 会被当
类 new 调用——函数形态请一律用箭头函数）；`Runtime`（`{ name, callback,
fibers }`）按**插件定义**归档，同一插件的全部 fiber 共享一条记录
（`runtime.fibers` 即归树）；`RegistryService` 每棵树一份（uid 计数器发号、
`values()` 供 notify 精确失效遍历、最后一个 fiber 出册时注销 Runtime）。
