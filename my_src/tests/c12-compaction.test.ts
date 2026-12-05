// compaction 的单测（dsh compaction-basic 四核心 mini 落地）。
// ①estimate 固定密度定价：4 字符/token + 块开销 4 + 角色开销 4——单一 meter
//   与 shrink 校验共用同一套数字（同内容同价，比较才有意义）。
// ②token-meter：无锚纯估计 / noteUsage usage 锚定 + surface delta / usage
//   采信下限（低于 heuristic 锚价回落估计）/ invalidateAnchor。
// ③tool-pairing 切边配对：assistant tool_use ↔ user tool_result 的切边平衡、
//   corrupt 投影 fail-loud。
// ④T4 bracket 事务：compaction/start 锁 → compaction/summary 记录 →
//   history/replace 区间换血 → compaction/end；shrink 校验拒换血（end{error}）；
//   stability 拒（摘要期间投影变化）；durable 锁拒；warm-prefix 摘要请求
//   （会话 system + tools + 区域消息 + 指令尾 user）。
// ⑤history/replace 投影：区间替换为单条 checkpoint、replacement 节点继承
//   replace 事件自身下标、区间外节点保留。
// 运行：npm run cordis
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '../src/core/context.js'
import { SessionLog, type FoldedNode } from '../src/session/session-log.js'
import { LlmRuntime, type LlmAdapter, type NormalizedRequest, type SideResult } from '../src/llm/llm.js'
import { TokenMeterService } from '../src/compaction/token-meter.js'
import { CompactionService } from '../src/compaction/compaction.js'
import { estimateMessage, estimateTools } from '../src/compaction/estimate.js'
import { toolPairingBalancedBefore, toolPairingBalancedAfter } from '../src/compaction/tool-pairing.js'

// ── ① estimate 固定密度定价 ─────────────────────────────────────────────────

test('estimate：text/tool_use/tool_result 各按固定密度计价', () => {
    // text 消息：ceil(8/4)+4(块开销) + 4(角色开销) = 10
    assert.equal(estimateMessage({ role: 'user', content: '12345678' }), 10)
    // tool_use：name + JSON(input) 各按密度 + 块开销 + 角色开销
    assert.equal(
        estimateMessage({
            role: 'assistant',
            content: [{ type: 'tool_use', id: 't1', name: 'abcd', input: { k: 'v' } }],
        }),
        Math.ceil(4 / 4) + Math.ceil(JSON.stringify({ k: 'v' }).length / 4) + 4 + 4,
    )
    // tool_result 字符串：ceil(8/4)+4 + 角色 = 10
    assert.equal(
        estimateMessage({
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 't1', content: '12345678' }],
        }),
        10,
    )
    // tools schema：空 = 0
    assert.equal(estimateTools([]), 0)
})

// ── ② token-meter ──────────────────────────────────────────────────────────

function meterRig(): { log: SessionLog; meter: TokenMeterService } {
    const ctx = new Context()
    const log = new SessionLog(ctx, 'session-log')
    const meter = new TokenMeterService(ctx, 'token-meter')
    return { log, meter }
}

const TOOLS = [{ name: 't', description: 'd', input_schema: { type: 'object' } }] as any[]
const USAGE = { input: 1000, cacheRead: 0, cacheCreation: 0, output: 100 }

test('token-meter：无锚纯估计（tools+surface），锚定后 usage+delta', () => {
    const { log, meter } = meterRig()
    log.append({ type: 'user/message', content: '12345678' }) // 10
    const m0 = meter.measure()
    assert.equal(m0.baseline.kind, 'estimated')
    // 无锚且未记账：tools 配置无从得知（mini 无 header 来源），纯 surface 价
    assert.equal(m0.totalTokens, 10)
    assert.equal(m0.surfaceDeltaTokens, 0)
    assert.deepEqual(m0.nodes.map((n) => n.tokens), [10])

    // 锚定：usage 1100 ≥ heuristic 锚价（tools+surface）→ usage baseline
    meter.noteUsage(USAGE, TOOLS)
    const m1 = meter.measure()
    assert.equal(m1.baseline.kind, 'usage')
    assert.equal(m1.totalTokens, 1100)
    // 新消息追加 → delta 正向计入（assistant 节点独立——user 会被连续合并语义吞掉）
    log.append({ type: 'assistant/message', content: [{ type: 'text', text: '12345678' }] })
    assert.equal(meter.measure().totalTokens, 1110)
    assert.equal(meter.measure().surfaceDeltaTokens, 10)
})

test('token-meter：usage 低于 heuristic 锚价回落估计；invalidateAnchor 后同', () => {
    const { log, meter } = meterRig()
    log.append({ type: 'user/message', content: 'x'.repeat(400) }) // 100+4+4 = 108
    meter.noteUsage({ input: 5, cacheRead: 0, cacheCreation: 0, output: 5 }, TOOLS) // 10 < 锚价
    const m = meter.measure()
    assert.equal(m.baseline.kind, 'estimated')
    assert.equal(m.totalTokens, estimateTools(TOOLS) + 108)

    meter.invalidateAnchor()
    const m2 = meter.measure()
    assert.equal(m2.baseline.kind, 'estimated')
    // 锚作废 → toolsTokens 保留最后记账值（仍是最后已知配置），纯 surface
    assert.equal(m2.totalTokens, estimateTools(TOOLS) + 108)
})

// ── ③ tool-pairing 切边配对 ────────────────────────────────────────────────

function pairNodes(): FoldedNode[] {
    const log = new SessionLog(new Context(), 'session-log')
    log.append({
        type: 'assistant/message',
        content: [{ type: 'tool_use', id: 't1', name: 'r', input: {} }],
    })
    log.append({
        type: 'user/message',
        content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }],
    })
    return log.nodes()
}

test('tool-pairing：配对批次内切边不平衡，批次前后平衡', () => {
    const nodes = pairNodes()
    assert.equal(toolPairingBalancedBefore(nodes, 0), true) // 首节点前
    assert.equal(toolPairingBalancedBefore(nodes, 1), false) // use 与 result 之间
    assert.equal(toolPairingBalancedAfter(nodes, 0), false) // use 之后（批次未闭）
    assert.equal(toolPairingBalancedAfter(nodes, 1), true) // 尾沿
})

test('tool-pairing：result 先于调用 = corrupt 投影 fail-loud', () => {
    const log = new SessionLog(new Context(), 'session-log')
    log.append({
        type: 'user/message',
        content: [{ type: 'tool_result', tool_use_id: 'tX', content: 'orphan' }],
    })
    assert.throws(() => toolPairingBalancedBefore(log.nodes(), 0), /corrupt projection/)
})

// ── ④ T4 bracket 事务 ──────────────────────────────────────────────────────

interface SideProbe {
    req: NormalizedRequest | null
    text: string
    /** sideCall 假实现返回前注入（模拟摘要期间的异步投影变化）。 */
    inject?: (log: SessionLog) => void
}

function compactRig(side: SideProbe): { log: SessionLog; compaction: CompactionService } {
    const ctx = new Context()
    const log = new SessionLog(ctx, 'session-log')
    const rt = new LlmRuntime(ctx, 'llm')
    const adapter: LlmAdapter = {
        // eslint-disable-next-line require-yield
        async *stream(): AsyncIterable<any> {
            throw new Error('stream not expected in compaction rig')
        },
        async sideCall(req: NormalizedRequest): Promise<SideResult> {
            side.inject?.(log)
            side.req = req
            return { text: side.text, usage: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 } }
        },
    }
    rt.registerAdapter('anthropic', adapter)
    new TokenMeterService(ctx, 'token-meter')
    const compaction = new CompactionService(ctx, 'compaction')
    return { log, compaction }
}

/** 两轮工具批次 + 收敛文本（5 节点）。result 拉长使区域价高于 framed checkpoint 价
 *  （shrink 校验放行成功路径）。 */
function toolBatchLog(log: SessionLog): void {
    for (const id of ['t1', 't2']) {
        log.append({
            type: 'assistant/message',
            content: [{ type: 'tool_use', id, name: 'read_file', input: { file_path: `${id}.txt` } }],
        })
        log.append({
            type: 'user/message',
            content: [{ type: 'tool_result', tool_use_id: id, content: `${id} says: ` + 'y'.repeat(600) }],
        })
    }
    log.append({ type: 'assistant/message', content: [{ type: 'text', text: 'done reading both.' }] })
}

test('bracket 事务：成功路径 = start → summary → replace → end，区间换血生效', async () => {
    const side: SideProbe = { req: null, text: '## Primary Request and Intent\n- read two files.' }
    const { log, compaction } = compactRig(side)
    toolBatchLog(log)
    const ok = await compaction.compact()
    assert.equal(ok, true)

    // 事务事件序（日志只增不改的兑现）
    const types = log.events.map((e) => e.type)
    assert.deepEqual(types.slice(-4), ['compaction/start', 'compaction/summary', 'history/replace', 'compaction/end'])
    const summaryEvt = log.events.find((e) => e.type === 'compaction/summary') as any
    assert.equal(summaryEvt.shadowedTokenCount > 0, true)
    assert.equal(summaryEvt.shadowedRange.start, 0)
    assert.equal(summaryEvt.shadowedRange.end, 3) // retain=0 的 dsh 同构语义保留尾 1 节点

    // 投影 = [checkpoint, 保留尾 assistant 文本]——replace 区间 [0..3] 换血为
    // checkpoint（replacement 继承 replace 事件下标 7），尾节点 seq=4 原样保留
    const messages = log.derive().messages
    assert.equal(messages.length, 2)
    assert.equal(messages[0].role, 'user')
    const blocks = messages[0].content as any[]
    assert.equal(blocks.some((b) => b.text.includes('<compacted-summary>')), true)
    assert.equal(blocks.some((b) => b.text.includes('read two files.')), true)
    assert.equal(messages[1].role, 'assistant')
    assert.equal((messages[1].content as any[])[0].text, 'done reading both.')
    assert.deepEqual(log.nodes().map((n) => n.seq), [7, 4])

    // warm-prefix 摘要请求形状：会话 system + tools + 区域消息 + 指令尾 user
    assert.deepEqual(side.req?.system, [])
    assert.ok(Array.isArray(side.req?.tools))
    const reqMessages = side.req!.messages
    assert.equal(reqMessages.length, 5) // 区域 4 + 指令尾 1
    const tail = reqMessages[reqMessages.length - 1]
    assert.equal(tail.role, 'user')
    assert.equal((tail.content as any[])[0].text.includes('compaction engine'), true)
    // 区域消息带真实 tool_result（重放，不是转录）
    assert.equal((reqMessages[1].content as any[])[0].type, 'tool_result')
})

test('bracket 事务：shrink 校验拒换血（summary 不小于区域价 → end{error}）', async () => {
    const side: SideProbe = { req: null, text: 'bloat '.repeat(500) }
    const { log, compaction } = compactRig(side)
    toolBatchLog(log)
    const eventsBefore = log.events.length
    const ok = await compaction.compact()
    assert.equal(ok, false)
    // 换血未发生：投影原样 5 节点。compaction/summary 只在校验通过后的 commit
    // 段落盘（记录的是成功摘要）——失败路径事件序 = [start, end{error}]
    assert.equal(log.derive().messages.length, 5)
    const types = log.events.slice(eventsBefore).map((e) => e.type)
    assert.deepEqual(types, ['compaction/start', 'compaction/end'])
    const endEvt = log.events[log.events.length - 1] as any
    assert.match(endEvt.error, /not smaller/)
})

test('bracket 事务：摘要期间投影变化 → stability 拒（end{error}）', async () => {
    const side: SideProbe = {
        req: null,
        text: 'summary',
        inject: (log) => log.append({ type: 'user/message', content: 'interjected during summarization' }),
    }
    const { log, compaction } = compactRig(side)
    toolBatchLog(log)
    const ok = await compaction.compact()
    assert.equal(ok, false)
    assert.equal(log.derive().messages.length, 6) // 换血未发生（5 节点 + 注入 1）
    const endEvt = log.events[log.events.length - 1] as any
    assert.equal(endEvt.type, 'compaction/end')
    assert.match(endEvt.error, /changed during summarization/)
})

test('bracket 事务：未配对 compaction/start 在场 = durable 锁拒入（零新事件）', async () => {
    const side: SideProbe = { req: null, text: 'summary' }
    const { log, compaction } = compactRig(side)
    toolBatchLog(log)
    log.append({ type: 'compaction/start', compactionId: 'outer' })
    const eventsBefore = log.events.length
    const ok = await compaction.compact()
    assert.equal(ok, false)
    assert.equal(log.events.length, eventsBefore)
})

// ── ⑤ history/replace 投影 ─────────────────────────────────────────────────

test('history/replace：区间换血 + replacement 继承事件下标 + 区间外保留', () => {
    const log = new SessionLog(new Context(), 'session-log')
    log.append({ type: 'user/message', content: 'first' })     // seq 0
    log.append({ type: 'assistant/message', content: [{ type: 'text', text: 'a' }] }) // 1
    log.append({ type: 'assistant/message', content: [{ type: 'text', text: 'b' }] }) // 2
    log.append({ type: 'user/message', content: 'last' })       // seq 3
    log.append({
        type: 'history/replace',
        start: 1,
        end: 2,
        content: [{ type: 'text', text: '<compacted-summary>checkpoint</compacted-summary>' }],
        reason: 'compact',
    }) // seq 4
    const nodes = log.nodes()
    assert.deepEqual(nodes.map((n) => n.seq), [0, 4, 3])
    assert.equal(nodes[0].message.content, 'first')
    assert.equal((nodes[1].message.content as any[])[0].text.includes('checkpoint'), true)
    assert.equal(nodes[2].message.content, 'last')
    // 后续 user/message 追加：连续 user 合并进最近 user 节点（既有合并语义）
    log.append({ type: 'user/message', content: 'newest input' })
    const after = log.nodes()
    assert.deepEqual(after.map((n) => n.seq), [0, 4, 3])
    assert.equal((after[2].message.content as string).includes('newest input'), true)
})

test('history/replace：端点不在当前投影（旧世界）→ 防御性跳过', () => {
    const log = new SessionLog(new Context(), 'session-log')
    log.append({ type: 'user/message', content: 'kept' }) // seq 0
    log.append({ type: 'history/replace', start: 7, end: 9, content: 'ghost', reason: 'compact' })
    const nodes = log.nodes()
    assert.equal(nodes.length, 1)
    assert.equal(nodes[0].message.content, 'kept')
})
