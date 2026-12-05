// 内核对齐轮单测——isolate 分槽、epoch 精确失效与自动重载、
// 依赖感知拆卸、generator/Promise effect、set 归属校验、internal/* 事件、
// 载体过滤（thisArg + Context.filter）、on 选项（prepend/global/once）、
// scope rebind、loader entry 级 isolate（Realm）。
// 参照物：vendor/cordis/src/{reflect,fiber,events}.ts 与
// packages/core/scope/src/index.ts（ScopeParentBinding）、vendor/loader（Realm）。
// 运行：npm run cordis（tsc && node --test "dist/cordis-tests/*.test.js"）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '../src/core/context.js'
import { Service } from '../src/core/service.js'
import { createScope, scopeChainOf, bindScopeParent, ScopeLayers } from '../src/core/scope.js'
import { loadRows, dumpTree } from '../src/core/loader.js'
import type { Row } from '../src/core/loader.js'
import type { Context as Ctx } from '../src/core/context.js'
import type { Plugin, Disposer } from '../src/core/fiber.js'

declare module '../src/core/events.js' {
  interface Events {
    'demo/who'(s: string): void
  }
}

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

// ---------- isolate：服务行多实例 ----------

test('isolate 基本形态：子树读不到父槽的实现，可提供自己的那份', () => {
  const root = new Context()
  root.provide('svc', 'root-impl')
  const iso = root.isolate('svc')
  assert.equal(root.get('svc'), 'root-impl')
  assert.equal(iso.get('svc'), undefined) // 标签不同：解析不到父槽
  iso.provide('svc', 'own-impl') // 同名不同槽：不冲突
  assert.equal(iso.get('svc'), 'own-impl')
  assert.equal(root.get('svc'), 'root-impl') // 父树不受影响
})

test('同一 label 的两次 isolate 合流同一槽（join 语义）', () => {
  const root = new Context()
  const label = Symbol('db')
  const x = root.isolate('db', label)
  const y = root.isolate('db', label)
  x.provide('db', 'shared')
  assert.equal(y.get('db'), 'shared')
  assert.equal(root.get('db'), undefined) // 默认槽仍然没有
})

test('不 isolate 时行为与 B2 完全一致：全树同槽同名同实例', () => {
  const root = new Context()
  const child = new Context(root)
  child.provide('plain', 42)
  assert.equal(root.get('plain'), 42) // 默认槽整树共享
})

test('Service 多实例：两个 isolate 子树各 new 一份，互不串状态', () => {
  class Counter extends Service {
    n = 0
    next(): number { return ++this.n }
  }
  const root = new Context()
  const a = root.isolate('counter')
  const b = root.isolate('counter')
  const ca = new Counter(a, 'counter')
  const cb = new Counter(b, 'counter')
  assert.equal(ca.next(), 1)
  assert.equal(cb.next(), 1) // 独立实例：各自从 0 计
  assert.equal(ca.next(), 2)
  assert.equal(a.get('counter'), ca)
  assert.equal(b.get('counter'), cb)
})

test('依赖等待按槽过滤：isolate 树的 pending 只被同槽 provide 唤醒', () => {
  const root = new Context()
  const iso = root.isolate('db')
  let ran = false
  const fiber = iso.plugin({ inject: ['db'], apply: () => { ran = true } })
  assert.equal(fiber.state, 'pending')
  root.provide('db', 'root-db') // 不同槽：不唤醒
  assert.equal(fiber.state, 'pending')
  assert.equal(ran, false)
  iso.provide('db', 'own-db') // 同槽：唤醒
  assert.equal(fiber.state, 'active')
  assert.equal(ran, true)
})

test('check 谓词：实现在场但谓词拒绝时依赖不就绪；同槽重提供按新谓词重查', () => {
  const root = new Context()
  let ok = false
  const disposeV1 = root.provide('svc', 'v1', () => ok)
  let ran = false
  const fiber = root.plugin({ inject: ['svc'], apply: () => { ran = true } })
  assert.equal(fiber.state, 'pending') // 在场但 check 拒绝
  assert.equal(ran, false)
  ok = true
  disposeV1()
  root.provide('svc', 'v2', () => ok) // 同槽重提供（新 impl）→ 依赖按新谓词重查
  assert.equal(fiber.state, 'active')
  assert.equal(ran, true)
})

// ---------- epoch 精确失效与自动重载 ----------

test('依赖实例被替换 → 插件自动卸载重载（apply 重跑，读新实例）', async () => {
  const root = new Context()
  let runs = 0
  let seen: unknown
  const effects: number[] = []
  const fiber = root.plugin({
    name: 'consumer',
    inject: ['svc'],
    apply(c) {
      runs++
      seen = c.require('svc')
      c.effect(() => () => { effects.push(runs) })
    },
  })
  const disposeV1 = root.provide('svc', 'v1')
  assert.equal(fiber.state, 'active')
  assert.equal(runs, 1)
  assert.equal(seen, 'v1')
  disposeV1() // 出槽 → notify → consumer epoch 失效 → 卸载（旧 effect 撤销）
  assert.equal(fiber.state, 'pending') // 回落 pending（可复活）
  assert.deepEqual(effects, [1]) // 旧装载的 effect 已撤销
  root.provide('svc', 'v2') // 新实例 → notify → 重载
  assert.equal(fiber.state, 'active')
  assert.equal(runs, 2) // apply 重跑
  assert.equal(seen, 'v2')
  await fiber.dispose()
})

test('依赖感知拆卸：provider 卸载时依赖者先收尾（槽位还在时可读），之后才出槽', async () => {
  const root = new Context()
  const trace: string[] = []
  const provider = root.plugin({
    name: 'provider',
    apply(c) {
      c.effect(() => () => { trace.push('provider-drain') })
      c.provide('svc', { ping: () => trace.push('svc-read') })
    },
  })
  const dependent = root.plugin({
    name: 'dependent',
    inject: ['svc'],
    apply(c) {
      const svc = c.require<{ ping: () => void }>('svc')
      c.effect(() => () => {
        svc.ping() // 收尾期间读服务：provider 槽位还没出
        trace.push('dependent-drain')
      })
    },
  })
  assert.equal(provider.state, 'active')
  assert.equal(dependent.state, 'active')
  await provider.dispose()
  assert.deepEqual(trace, ['svc-read', 'dependent-drain', 'provider-drain'])
  assert.equal(root.has('svc'), false)
  assert.equal(dependent.state, 'pending') // 依赖消失：回落 pending 而非死亡
  root.provide('svc', { ping: () => {} }) // 依赖回归 → 复活
  assert.equal(dependent.state, 'active')
})

// ---------- effect 形态扩展 ----------

test('generator effect：yield 即时收集，中途抛错回滚已收集部分（逆序）', () => {
  const root = new Context()
  const order: string[] = []
  assert.throws(
    () => root.plugin({
      name: 'gen',
      apply(c) {
        c.effect(function* () {
          order.push('setup:a')
          yield () => { order.push('undo:a') }
          order.push('setup:b')
          yield () => { order.push('undo:b') }
          throw new Error('mid-generator')
        }, 'gen')
      },
    }), /plugin <gen> apply failed: mid-generator/,
  )
  assert.deepEqual(order, ['setup:a', 'setup:b', 'undo:b', 'undo:a']) // 已 yield 部分逆序回滚
})

test('Promise effect：disposer 晚到晚收，dispose 照常等待', async () => {
  const root = new Context()
  let cleaned = false
  const fiber = root.plugin({
    name: 'async-reg',
    apply: c => void c.effect(() =>
      new Promise<Disposer>(resolve => setTimeout(() => resolve(() => { cleaned = true }), 10)),
    ),
  })
  assert.equal(fiber.state, 'active')
  await delay(30) // 等 promise 解析、disposer 入册
  await fiber.dispose()
  assert.equal(cleaned, true)
})

// ---------- set：归属校验 ----------

test('ctx.set：提供 fiber 自己可以覆写，他者 set 抛错，未提供抛错', async () => {
  const root = new Context()
  const fiber = root.plugin({
    name: 'holder',
    apply(c) {
      c.provide('box', 1)
      c.set('box', 2) // 自己改：合法
    },
  })
  assert.equal(root.get('box'), 2)
  assert.throws(() => root.set('box', 3), /in multiple fibers/) // root 无 fiber ≠ 提供 fiber
  await fiber.dispose()
  assert.throws(() => root.set('box', 3), /without provide/) // 槽位已撤
})

// ---------- internal/* 框架事件 ----------

test('internal/service：provide 落表即发（带名字与当前值）；internal 事件不触发 internal/dispatch', () => {
  const root = new Context()
  const events: string[] = []
  root.on('internal/service', (name, value) => events.push(`service:${name}=${value}`))
  root.on('internal/dispatch', () => events.push('dispatch'))
  root.provide('x', 1)
  assert.deepEqual(events, ['service:x=1'])
})

test('internal/status + internal/plugin：状态迁移与挂载/卸载全程可观测', async () => {
  const root = new Context()
  const events: string[] = []
  root.on('internal/status', (fiber, old) => {
    events.push(`status:${(fiber as { name: string }).name}:${old}->${(fiber as { state: string }).state}`)
  })
  root.on('internal/plugin', fiber => {
    events.push(`plugin:${(fiber as { name: string }).name}:${(fiber as { uid: number | null }).uid === null ? 'out' : 'in'}`)
  })
  const fiber = root.plugin({ name: 'watched', inject: ['x'], apply: () => {} })
  root.provide('x', 1)
  await fiber.dispose()
  assert.deepEqual(events, [
    'plugin:watched:in',
    'status:watched:pending->loading',
    'status:watched:loading->active',
    'plugin:watched:out',
    'status:watched:active->pending',
    'status:watched:pending->disposed',
  ])
})

// ---------- 载体过滤（thisArg + Context.filter） ----------

test('载体探测：首参对象 = listener 的 this + 过滤载体；global 监听器无视过滤', () => {
  const root = new Context()
  const seen: string[] = []
  const scopeA = createScope(root, { id: 'a' })
  const scopeB = createScope(root, { id: 'b' })
  scopeA.ctx.on('demo/who', function (this: { tag?: string }, s: string) {
    seen.push(`A:${s}:${this?.tag ?? '-'}`) // this = 载体
  })
  scopeB.ctx.on('demo/who', (s: string) => seen.push(`B:${s}`), { global: true }) // 无视过滤
  root.on('demo/who', (s: string) => seen.push(`R:${s}`))
  const carrier = Object.assign(Object.create(root), {
    tag: 'CA',
    [Context.filter]: (ctx: unknown) => ctx === scopeA.ctx, // 只放行 scope A 注册的监听器
  })
  root.emit(carrier, 'demo/who', 'x')
  assert.deepEqual(seen, ['A:x:CA', 'B:x']) // R 被过滤掉；this 绑到载体
  root.emit('demo/who', 'y') // 无载体：全收
  assert.deepEqual(seen, ['A:x:CA', 'B:x', 'A:y:-', 'B:y', 'R:y'])
})

test('载体过滤用于服务通知：internal/service 只达同 isolate 槽的监听器', () => {
  const root = new Context()
  const iso = root.isolate('db')
  const seen: string[] = []
  root.on('internal/service', (name, value) => seen.push(`root:${name}=${value}`))
  iso.on('internal/service', (name, value) => seen.push(`iso:${name}=${value}`))
  root.provide('db', 'root-db') // notify 的载体只放行 root 槽视图
  assert.deepEqual(seen, ['root:db=root-db'])
  iso.provide('db', 'iso-db')
  assert.deepEqual(seen, ['root:db=root-db', 'iso:db=iso-db'])
})

// ---------- on 选项 ----------

test('prepend（布尔简写）与 once', () => {
  const root = new Context()
  const calls: string[] = []
  root.on('demo/who', () => calls.push('first'))
  root.on('demo/who', () => calls.push('second'), true) // prepend 简写
  root.emit('demo/who', 'x')
  assert.deepEqual(calls, ['second', 'first'])
  let n = 0
  const off = root.once('demo/who', () => n++)
  root.emit('demo/who', 'y')
  root.emit('demo/who', 'z')
  assert.equal(n, 1)
  assert.equal(off(), false) // once 自摘后，disposer 返回 false
})

// ---------- scope rebind ----------

test('bindScopeParent 返回 binding：rebind 换父，环检测拒绝闭环，重复 bind 拒绝', () => {
  const root = new Context()
  const layers = new ScopeLayers<string>()
  const kP = { id: 'p' }
  const kC = { id: 'c' }
  const kQ = { id: 'q' }
  const binding = bindScopeParent(kC, kP)
  assert.deepEqual(scopeChainOf(kC), [kC, kP])
  const sP = createScope(root, kP)
  const sC = createScope(root, kC) // 链已手动绑过：不再传 options.parent
  layers.register(sP.ctx, 'tool', 'P')
  layers.register(sC.ctx, 'tool', 'C')
  assert.equal(layers.get(kC, 'tool'), 'C') // nearest wins：C 遮蔽 P
  binding.rebind(kQ) // c 改挂 q：与 P 断开
  assert.deepEqual(scopeChainOf(kC), [kC, kQ])
  assert.equal(layers.get(kC, 'tool'), 'C') // 自己的层还在
  assert.throws(() => bindScopeParent(kC, kP), /already bound/) // 无 open 路径
  const kA = { id: 'a' }
  bindScopeParent(kP, kA) // p→a
  bindScopeParent(kA, kC) // a→c：链长成 a→c→q（合法，不闭环）
  assert.deepEqual(scopeChainOf(kA), [kA, kC, kQ])
})

test('rebind 的环检测：把祖先挂到后代身上会被拒绝', () => {
  const kA = { id: 'ra' }
  const kB = { id: 'rb' }
  bindScopeParent(kA, kB) // a→b
  assert.throws(() => bindScopeParent(kB, kA), /cycle/) // b→a 且 a 的链上正是 b
})

// ---------- loader entry 级 isolate（Realm） ----------

test('loader realm：isolate 行各自独占槽（同插件多实例），同组名共享一份实现', () => {
  const root = new Context()
  const counterInst: Plugin = {
    name: 'counter-inst',
    apply(c: Ctx) {
      class Counter extends Service {
        n = 0
        next(): number { return ++this.n }
      }
      new Counter(c, 'counter')
    },
  }
  const dbOwner: Plugin = {
    name: 'db-owner',
    apply(c: Ctx) { c.provide('db', 'pooled') },
  }
  const dbUser: Plugin = {
    name: 'db-user',
    inject: ['db'],
    apply(c: Ctx) { c.provide('db-view', c.require<string>('db')) },
  }
  const plugins: Record<string, Plugin> = { counterInst, dbOwner, dbUser }
  const rows: Row[] = [
    { id: 'inst-a', name: 'counterInst', isolate: { counter: true } },
    { id: 'inst-b', name: 'counterInst', isolate: { counter: true } },
    { id: 'g1', name: 'dbOwner', isolate: { db: 'pool' } },
    { id: 'g2', name: 'dbUser', isolate: { db: 'pool' } },
  ]
  loadRows(root, rows, name => plugins[name]!)
  // 各行独占 counter 槽：root 默认槽没有 counter
  assert.equal(root.get('counter'), undefined)
  const tree = dumpTree(root)
  assert.ok(tree.includes('[inst-a]'))
  assert.ok(tree.includes('[inst-b]'))
  // 同组名共享：g2 解析到 g1 的那份 db
  assert.equal(root.get('db'), undefined) // 默认槽同样没有 db
  assert.equal(root.get('db-view'), 'pooled') // g2 在默认槽 provide 的派生服务
  assert.ok(tree.includes('[g1]'))
  assert.ok(tree.includes('[g2]'))
})
