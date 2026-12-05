// inbox 持久化的单测（简化版 claim 恢复）。
// 覆盖：recorder 只在 append/clear 改动点发事件；claimEntries 的出处定位；
// rebuildInbox 沿事件流重建（delivered 消费 / 拒绝不重投 / clear 清空 /
// 未定局条目原样重投）；consume 的 FIFO 同文消解与防御性跳过。
// Agent 侧的接线（claim 点/fate 点/resume 播报）由场景链与真机背书。
// 运行：npm run cordis（tsc && node --test "dist/cordis-tests/*.test.js"）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '../src/core/context.js'
import { SessionLog } from '../src/session/session-log.js'
import { Inbox, rebuildInbox, type InboxEntry } from '../src/subagent/agents.js'

function makeLog(): SessionLog {
    return new SessionLog(new Context(), 'session-log')
}

/** 主 agent 的接线形态：recorder → sessionLog（与 Agent 构造器同构）。 */
function wire(inbox: Inbox, log: SessionLog): void {
    inbox.setRecorder((evt) => log.append(evt))
}

test('recorder：append/clear 在改动点发事件；claim 不发（结局在 fate 点补记）', () => {
    const log = makeLog()
    const inbox = new Inbox()
    wire(inbox, log)
    inbox.append('next-turn', 'a')
    inbox.append('next-step', 's1')
    inbox.claimTurnEntries()
    inbox.clear()
    assert.deepEqual(
        log.events.map((e) => e.type),
        ['inbox/append', 'inbox/append', 'inbox/clear'],
    )
})

test('claimTurnEntries 出处：全部 next-step 在前 + 恰一条 next-turn；claimStepEntries 只取 step', () => {
    const inbox = new Inbox()
    inbox.append('next-step', 's1')
    inbox.append('next-step', 's2')
    inbox.append('next-turn', 't1')
    inbox.append('next-turn', 't2')
    const turn = inbox.claimTurnEntries()
    assert.deepEqual(turn, [
        { target: 'next-step', text: 's1' },
        { target: 'next-step', text: 's2' },
        { target: 'next-turn', text: 't1' },
    ])
    // 队列剩余：t2（turn 所有权不混）
    const turn2 = inbox.claimTurnEntries()
    assert.deepEqual(turn2, [{ target: 'next-turn', text: 't2' }])
    const step = inbox.claimStepEntries()
    assert.deepEqual(step, [])
})

test('rebuildInbox：delivered 消费掉、未定局条目原样重投（at-least-once）', () => {
    const log = makeLog()
    const inbox = new Inbox()
    wire(inbox, log)
    // 模拟一轮：两条入队 → turn 认领，一条已投递（take 先于崩溃前的消息也可能，
    // 此处只关心队列账）；另一条没来得及定局就"崩溃"
    inbox.append('next-turn', 'delivered-text')
    inbox.append('next-turn', 'lost-in-crash')
    const entries: InboxEntry[] = [
        { target: 'next-turn', text: 'delivered-text' },
        { target: 'next-turn', text: 'lost-in-crash' },
    ]
    log.append({ type: 'inbox/take', boundary: 'turn', items: [entries[0]], delivered: true })

    // resume：新 inbox 沿日志重建
    const restored = new Inbox()
    const appended = rebuildInbox(restored, log.events)
    assert.equal(appended, 2)
    assert.deepEqual(restored.claimTurn(), ['lost-in-crash']) // 已定局的消失，未定局的原样重投
    assert.equal(restored.hasPending, false)
})

test('rebuildInbox：delivered=false（拒绝）不重投——认领即所有权', () => {
    const log = makeLog()
    const inbox = new Inbox()
    wire(inbox, log)
    inbox.append('next-turn', 'rejected-input')
    log.append({
        type: 'inbox/take', boundary: 'turn',
        items: [{ target: 'next-turn', text: 'rejected-input' }],
        delivered: false,
    })
    const restored = new Inbox()
    rebuildInbox(restored, log.events)
    assert.equal(restored.hasPending, false)
})

test('rebuildInbox：clear 清空后续 append 照常入队；consume 同文按 FIFO 消解', () => {
    const log = makeLog()
    const inbox = new Inbox()
    wire(inbox, log)
    inbox.append('next-step', 'old')
    inbox.clear() // SIGINT 契约：打断后的下一条输入获得干净上下文
    inbox.append('next-step', 'dup')
    inbox.append('next-step', 'dup') // 同文两条
    log.append({ type: 'inbox/take', boundary: 'step', items: [{ target: 'next-step', text: 'dup' }], delivered: true })

    const restored = new Inbox()
    rebuildInbox(restored, log.events)
    assert.deepEqual(restored.claimStep(), ['dup']) // 只剩后一条（FIFO 消解第一条）
})

test('rebuildInbox：无 inbox 足迹的旧会话返回 0；未知文本防御性跳过', () => {
    const log = makeLog()
    log.append({ type: 'user/message', content: 'legacy session' })
    const restored = new Inbox()
    assert.equal(rebuildInbox(restored, log.events), 0)
    assert.equal(restored.hasPending, false)

    const dirty = makeLog()
    dirty.append({ type: 'inbox/take', boundary: 'turn', items: [{ target: 'next-turn', text: 'ghost' }], delivered: true })
    const target = new Inbox()
    assert.doesNotThrow(() => rebuildInbox(target, dirty.events))
    assert.equal(target.hasPending, false)
})

test('端到端形态：整段会话事件流重建出的队列与内存终态一致', () => {
    const log = makeLog()
    const inbox = new Inbox()
    wire(inbox, log)
    // turn 1：入队 → 认领 → 全部投递
    inbox.append('next-turn', 'hello')
    const e1 = inbox.claimTurnEntries()
    log.append({ type: 'inbox/take', boundary: 'turn', items: e1, delivered: true })
    // turn 2：steer 插话被拒绝 + 新 followup 未定局（进程在此崩溃）
    inbox.append('next-step', 'steered')
    inbox.append('next-turn', 'followup')
    log.append({ type: 'inbox/take', boundary: 'step', items: [{ target: 'next-step', text: 'steered' }], delivered: false })

    const restored = new Inbox()
    rebuildInbox(restored, log.events)
    assert.equal(restored.pendingCount, 1)
    assert.deepEqual(restored.claimTurnEntries(), [{ target: 'next-turn', text: 'followup' }])
})
