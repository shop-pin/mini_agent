// 账本事件两级词汇的 Agent 级验收（TW-1：对齐 dsh agent-loop 的 turn/step）：
//   1. 正常路径：一 turn 三 step 的账本序列 = turn/start{1} → (step/start,step/end)×3
//      → turn/end{1}；不变式「turn/end 之前不得有开着的 step」
//   2. blocked turn：pre-step 拒绝 → turn/start...turn/end(blocked) 且零 step
//      （turn/start 在门卫之前，与 dsh 同形）
//   3. 编号连续性：新 Agent resume 同一 JSONL 续跑，turn 号 = 账本 max+1、step 号
//      每 turn 从 1 起（重启不重复、单调递增）
//   4. 子 agent 各自独立计数（各有各的日志，从 turn 1 起）
//   5. 工具事件落在 step 窗口内（TW-1-C）
//   6. LLM 请求失败 → runDriver 异常收敛 turn/end(error)（TW-2）
//   7. Agent 级崩溃修复：resume 合成错误 tool_result 并回写文件，续跑无孤儿
//      （TW-3；c8 复制同款 assertNoOrphanToolUse——两文件各自独立，不抽共享模块）
// 运行：npm run cordis
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, appendFileSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Agent } from '../src/core/agent.js'
import { sessionDir, readSessionLines } from '../src/session/session-jsonl.js'
import type { SessionEvent } from '../src/session/session-log.js'

// mock-anthropic.mjs 不进 tsc 产物——运行时从 dist 上溯回源码根引（f4 同款）
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const { startMock } = await import(
    new URL('../../src/llm/mock-anthropic.mjs', import.meta.url).href
) as any

type Boundary = { type: string; turn?: number; step?: number; reason?: string }

/** 账本里的 turn/step 边界事件（只留 wire 上的边界字段，断言形状）。 */
function boundaries(agent: Agent): Boundary[] {
    const events = (agent as any).sessionLog.events as SessionEvent[]
    return events
        .filter((e) => e.type === 'turn/start' || e.type === 'turn/end' || e.type === 'step/start' || e.type === 'step/end')
        .map((e) => {
            const { type, turn, step, reason } = e as any
            // 只带 wire 上实际存在的字段（undefined 不进断言形状）
            return {
                type,
                ...(turn !== undefined ? { turn } : {}),
                ...(step !== undefined ? { step } : {}),
                ...(reason !== undefined ? { reason } : {}),
            }
        })
}

/** 不变式：扫描账本，turn/end 到场时不得有开着的 step；turn/step 嵌套不交叉。 */
function assertStepInvariant(agent: Agent): void {    let openTurn: number | null = null
    let openStep: number | null = null
    for (const e of (agent as any).sessionLog.events as SessionEvent[]) {
        if (e.type === 'turn/start') {
            assert.equal(openTurn, null, 'turn/start 时不得有开着的 turn')
            openTurn = e.turn ?? null
        } else if (e.type === 'step/start') {
            assert.notEqual(openTurn, null, 'step/start 必须在 turn 内')
            assert.equal(openStep, null, 'step/start 时不得有开着的 step')
            assert.equal(e.turn, openTurn, 'step 的 turn 号 = 宿主 turn')
            openStep = e.step
        } else if (e.type === 'step/end') {
            assert.equal(openStep, e.step, 'step/end 配对开着的 step')
            assert.equal(e.turn, openTurn)
            openStep = null
        } else if (e.type === 'turn/end') {
            assert.equal(openStep, null, '不变式：turn/end 之前不得有开着的 step')
            assert.equal(e.turn, openTurn, 'turn/end 配对开着的 turn')
            openTurn = null
        }
    }
    assert.equal(openTurn, null, '账本末尾不得有开着的 turn')
    assert.equal(openStep, null, '账本末尾不得有开着的 step')
}

/** 请求面零孤儿（TW-3，c8 同款）：derive 消息里每个 assistant tool_use 都有
 *  tool_result 回应——孤儿 tool_use 会让下一次请求 400。 */
function assertNoOrphanToolUse(agent: Agent): void {
    const asked: string[] = []
    const answered = new Set<string>()
    for (const msg of (agent as any).sessionLog.derive().messages as { role: string; content: any }[]) {
        if (!Array.isArray(msg.content)) continue
        if (msg.role === 'assistant') {
            for (const b of msg.content) if (b.type === 'tool_use' && !asked.includes(b.id)) asked.push(b.id)
        } else {
            for (const b of msg.content) if (b.type === 'tool_result') answered.add(b.tool_use_id)
        }
    }
    assert.deepEqual(asked.filter((id) => !answered.has(id)), [], 'derive 请求面不得有未应答 tool_use')
}

/** 事件 i 所在的 step 窗口 [step/start 下标, step/end 下标)——向前扫先撞 step/end、
 *  或向后扫先撞 step/start，即在所有窗口之外，返回 null。 */
function stepWindow(events: SessionEvent[], i: number): [number, number] | null {
    let start = -1
    for (let j = i - 1; j >= 0; j--) {
        if (events[j].type === 'step/start') { start = j; break }
        if (events[j].type === 'step/end') return null
    }
    if (start < 0) return null
    for (let j = i + 1; j < events.length; j++) {
        if (events[j].type === 'step/end') return [start, j]
        if (events[j].type === 'step/start') return null
    }
    return null
}

const ENV_KEYS = ['HOME', 'USERPROFILE', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'MINI_AGENT_SDK_MAX_RETRIES', 'MINI_AGENT_LLM_ROUTE'] as const

/** 沙箱 HOME + 进程内 mock 后端（剧本在沙箱目录建好后才拼绝对路径）。 */
async function boot(turns: (dir: string) => any[]): Promise<{ dir: string; restore: () => Promise<void> }> {
    const dir = mkdtempSync(join(tmpdir(), 'c16-turn-step-'))
    const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
    process.env.HOME = dir
    process.env.USERPROFILE = dir
    process.env.ANTHROPIC_API_KEY = 'test'
    process.env.MINI_AGENT_SDK_MAX_RETRIES = '0'
    delete process.env.MINI_AGENT_LLM_ROUTE
    const mock = await startMock({ scenario: { turns: turns(dir) } })
    process.env.ANTHROPIC_BASE_URL = mock.url
    return {
        dir,
        restore: async () => {
            await mock.close()
            for (const k of ENV_KEYS) {
                if (saved[k] === undefined) delete process.env[k]
                else process.env[k] = saved[k]
            }
            rmSync(dir, { recursive: true, force: true })
        },
    }
}

test('正常路径：一 turn 三 step 的账本序列 = turn/start → (step/start,step/end)×3 → turn/end', async () => {
    const env = await boot((dir) => {
        const file = join(dir, 'greeting.txt')
        writeFileSync(file, 'hello from c16')
        return [
            { tools: [{ name: 'read_file', input: { file_path: file } }] },
            { tools: [{ name: 'read_file', input: { file_path: file } }] },
            { text: 'done after three steps' },
        ]
    })
    const a = new Agent({ customSystemPrompt: 'test-only' })
    try {
        await a.chat('read it three times')
        assert.deepEqual(boundaries(a), [
            { type: 'turn/start', turn: 1 },
            { type: 'step/start', turn: 1, step: 1 },
            { type: 'step/end', turn: 1, step: 1 },
            { type: 'step/start', turn: 1, step: 2 },
            { type: 'step/end', turn: 1, step: 2 },
            { type: 'step/start', turn: 1, step: 3 },
            { type: 'step/end', turn: 1, step: 3 },
            { type: 'turn/end', turn: 1, reason: 'end-turn' },
        ])
        assertStepInvariant(a)
    } finally {
        await a.close()
        await env.restore()
    }
})

test('blocked turn：pre-step 拒绝 → turn/start...turn/end(blocked) 且零 step；随后真 turn 编号递增、step 从 1 起', async () => {
    const env = await boot(() => [{ text: 'first answer' }, { text: 'second answer' }])
    const a = new Agent({ customSystemPrompt: 'test-only' })
    let rejectNext = true
    ;(a as any).cordis.on('agent/pre-step', (payload: any, next: () => unknown) => {
        if (payload.boundary === 'turn' && rejectNext) {
            rejectNext = false
            return { reject: 'not allowed' }
        }
        return next()
    })
    try {
        await a.chat('blocked one') // 零 step，不发请求
        await a.chat('real one') // 一 step
        await a.chat('real two') // 一 step
        assert.deepEqual(boundaries(a), [
            { type: 'turn/start', turn: 1 },
            { type: 'turn/end', turn: 1, reason: 'blocked' },
            { type: 'turn/start', turn: 2 },
            { type: 'step/start', turn: 2, step: 1 },
            { type: 'step/end', turn: 2, step: 1 },
            { type: 'turn/end', turn: 2, reason: 'end-turn' },
            { type: 'turn/start', turn: 3 },
            { type: 'step/start', turn: 3, step: 1 },
            { type: 'step/end', turn: 3, step: 1 },
            { type: 'turn/end', turn: 3, reason: 'end-turn' },
        ])
        assertStepInvariant(a)
    } finally {
        await a.close()
        await env.restore()
    }
})

test('编号连续性：新 Agent resume 同一 JSONL 续跑 → turn = 账本 max+1、step 每 turn 从 1 起', async () => {
    const env = await boot((dir) => {
        const file = join(dir, 'greeting.txt')
        writeFileSync(file, 'hello from c16')
        return [
            { tools: [{ name: 'read_file', input: { file_path: file } }] },
            { text: 'first turn done' },
            { text: 'resumed turn done' },
        ]
    })
    try {
        // 第一段生命周期：turn 1（两 step），落盘
        const a = new Agent({ customSystemPrompt: 'test-only' })
        await a.chat('read it')
        const sid = (a as any).sessionId as string
        assert.deepEqual(boundaries(a).filter((e) => e.type === 'turn/start').map((e) => e.turn), [1])
        await a.close()

        // 第二段生命周期：新 Agent 从同一文件 resume → 续跑一个 turn
        const b = new Agent({ customSystemPrompt: 'test-only' })
        assert.equal(b.resume(sid), true)
        await b.chat('continue')
        assert.deepEqual(
            boundaries(b).filter((e) => e.type === 'turn/start').map((e) => e.turn),
            [1, 2],
            '重放的 turn 1 + 续跑的 turn 2（max+1），不重复',
        )
        assert.deepEqual(
            boundaries(b).filter((e) => e.type === 'step/start').map((e) => [e.turn, e.step]),
            [[1, 1], [1, 2], [2, 1]],
            'step 号每 turn 从 1 起',
        )
        assert.equal(boundaries(b).at(-1)?.reason, 'end-turn')
        assertStepInvariant(b)
        await b.close()
    } finally {
        await env.restore()
    }
})

test('子 agent 各自独立计数：父 agent 未跑 turn，子 agent 从 turn 1 起', async () => {
    const env = await boot(() => [{ text: 'child answer' }, { text: 'parent answer' }])
    const parent = new Agent({ customSystemPrompt: 'test-only' })
    try {
        const child = (parent as any).cordis.require('agents').create({
            customSystemPrompt: 'child',
            customTools: [],
            isSubAgent: true,
        })
        await child.runOnce('do the child thing')
        assert.deepEqual(boundaries(child), [
            { type: 'turn/start', turn: 1 },
            { type: 'step/start', turn: 1, step: 1 },
            { type: 'step/end', turn: 1, step: 1 },
            { type: 'turn/end', turn: 1, reason: 'end-turn' },
        ])
        assert.deepEqual(boundaries(parent), [], '子 agent 的 turn 不进父账本')
        // 父 agent 自己的首 turn 仍从 1 起（独立计数）
        await parent.chat('parent turn')
        assert.deepEqual(boundaries(parent).filter((e) => e.type === 'turn/start').map((e) => e.turn), [1])
    } finally {
        await parent.close()
        await env.restore()
    }
})

test('工具事件落在 step 窗口内：tool/call 与 tool/result 严格夹在所属 step/start…step/end 之间（TW-1-C）', async () => {
    // step = 一次模型调用 + 它请求的工具执行（dsh types.ts:319）：step/end 在工具
    // 执行之后，tool/call、tool/result 在窗口内；user/message(tool_result 批) 是
    // 下一 step 的输入，落在 step/end 之后
    const env = await boot((dir) => {
        const file = join(dir, 'greeting.txt')
        writeFileSync(file, 'hello from c16')
        return [
            { tools: [{ name: 'read_file', input: { file_path: file } }] },
            { text: 'done after two steps' },
        ]
    })
    const a = new Agent({ customSystemPrompt: 'test-only' })
    try {
        await a.chat('read it once')
        const events = (a as any).sessionLog.events as SessionEvent[]
        // 边界序列与挪位前逐字同（挪位只动 tool 事件相对位置，不动边界）
        assert.deepEqual(boundaries(a), [
            { type: 'turn/start', turn: 1 },
            { type: 'step/start', turn: 1, step: 1 },
            { type: 'step/end', turn: 1, step: 1 },
            { type: 'step/start', turn: 1, step: 2 },
            { type: 'step/end', turn: 1, step: 2 },
            { type: 'turn/end', turn: 1, reason: 'end-turn' },
        ])
        const idx = (pred: (e: SessionEvent) => boolean) => events.findIndex(pred)
        const iStart1 = idx((e) => e.type === 'step/start')
        const iCall = idx((e) => e.type === 'tool/call')
        const iResult = idx((e) => e.type === 'tool/result')
        const iEnd1 = idx((e) => e.type === 'step/end')
        const iBatch = idx((e) => e.type === 'user/message' && Array.isArray(e.content) && e.content[0]?.type === 'tool_result')
        assert.ok(iStart1 > -1 && iCall > -1 && iResult > -1 && iEnd1 > -1 && iBatch > -1, '五类事件都在')
        assert.ok(iStart1 < iCall && iCall < iResult && iResult < iEnd1,
            `step 1 窗口内含工具事件：step/start@${iStart1} < tool/call@${iCall} < tool/result@${iResult} < step/end@${iEnd1}`)
        assert.ok(iEnd1 < iBatch, `tool_result 批 user/message@${iBatch} 在 step/end@${iEnd1} 之后（它是下一 step 的输入）`)
        // 通用扫描：每个工具事件都在某对 step/start…step/end 之内
        for (let i = 0; i < events.length; i++) {
            const e = events[i]
            if (e.type !== 'tool/call' && e.type !== 'tool/result') continue
            const w = stepWindow(events, i)
            assert.ok(w !== null, `${e.type}@${i} 落在所有 step 窗口之外`)
        }
        assertStepInvariant(a)
    } finally {
        await a.close()
        await env.restore()
    }
})

test('LLM 请求失败 → turn/end(error) 带错误文本，step 由 endTurn 关闭；同进程续跑不嵌套', async () => {
    // runDriver 的异常收敛（dsh finally 同义）：500 + MAX_RETRIES=0 → withRetry
    // 不重试直接上抛 → catch 落 step/end（closeStep）+ turn/end{reason:'error'}
    // 并带错误文本；账本不留开着的 turn/step，续跑的 turn/start 不嵌套
    const env = await boot(() => [{ failWith: { status: 500 } }, { text: 'recovered' }])
    const a = new Agent({ customSystemPrompt: 'test-only' })
    try {
        await assert.rejects(a.chat('break it'))
        assert.deepEqual(boundaries(a), [
            { type: 'turn/start', turn: 1 },
            { type: 'step/start', turn: 1, step: 1 },
            { type: 'step/end', turn: 1, step: 1 },
            { type: 'turn/end', turn: 1, reason: 'error' },
        ])
        const turnEnd = ((a as any).sessionLog.events as SessionEvent[]).find((e) => e.type === 'turn/end') as any
        assert.ok(typeof turnEnd.error === 'string' && turnEnd.error.includes('500'),
            `turn/end 应带错误文本（dsh reason.error 字符串版）：${JSON.stringify(turnEnd.error)}`)
        assertStepInvariant(a)

        await a.chat('continue')
        assert.deepEqual(
            boundaries(a).filter((e) => e.type === 'turn/start').map((e) => e.turn),
            [1, 2],
            '同进程续跑：turn/start 序列 [1, 2]，不嵌套、无孤儿 step',
        )
        assertStepInvariant(a)
    } finally {
        await a.close()
        await env.restore()
    }
})

test('Agent 级：崩在工具执行中 → resume 合成结果并回写 → 续跑无孤儿 → 二次 resume no-op', async () => {
    // a 跑 turn 1（read_file + text）正常落盘收口；手工向 JSONL 追加崩溃尾巴
    // （turn 2 开着 + assistant(tool_use) + tool/call + 半行）；b resume → 三段
    // 闭合 + persistClosers 回写；续跑成功；c 再 resume → 已修复账本，不再合成
    const env = await boot((dir) => {
        const file = join(dir, 'greeting.txt')
        writeFileSync(file, 'hello from c16')
        return [
            { tools: [{ name: 'read_file', input: { file_path: file } }] },
            { text: 'first turn done' },
            { text: 'resumed after crash' },
        ]
    })
    const a = new Agent({ customSystemPrompt: 'test-only' })
    try {
        await a.chat('read it')
        const sid = (a as any).sessionId as string
        await a.close()

        const file = join(sessionDir(), `${sid}.jsonl`)
        appendFileSync(file, [
            JSON.stringify({ type: 'turn/start', turn: 2 }) + '\n',
            JSON.stringify({ type: 'step/start', turn: 2, step: 1 }) + '\n',
            JSON.stringify({ type: 'assistant/message', content: [{ type: 'tool_use', id: 'crash-tu-1', name: 'read_file', input: {} }] }) + '\n',
            JSON.stringify({ type: 'tool/call', id: 'crash-tu-1', name: 'read_file', input: {} }) + '\n',
            '{"type":"tool/re', // 半行（崩溃尾巴）
        ].join(''))

        const b = new Agent({ customSystemPrompt: 'test-only' })
        try {
            assert.equal(b.resume(sid), true)
            const events = (b as any).sessionLog.events as SessionEvent[]
            assert.deepEqual(events.slice(-4).map((e) => e.type), ['tool/result', 'user/message', 'step/end', 'turn/end'],
                '账本尾四段：合成结果 → user 批 → step/end → turn/end')
            const syn = events[events.length - 4] as any
            assert.equal(syn.callId, 'crash-tu-1')
            assert.equal(syn.isError, true)
            assert.ok(syn.content.includes('after it was recorded as started'), 'started 文案（tool/call 在场）')
            const batch = events[events.length - 3] as any
            assert.deepEqual(batch.content, [{ type: 'tool_result', tool_use_id: 'crash-tu-1', content: syn.content, is_error: true }])
            assert.deepEqual(events[events.length - 2], { type: 'step/end', turn: 2, step: 1 })
            assert.deepEqual(events[events.length - 1], { type: 'turn/end', turn: 2, reason: 'interrupted' })
            assertNoOrphanToolUse(b)
            assertStepInvariant(b)

            // 回写断言：文件末四行 = closers；半行被隔断成独立脏行（下次读取自然丢弃）
            const raw = readFileSync(file, 'utf-8')
            assert.ok(raw.split('\n').includes('{"type":"tool/re'), '半行被隔断成独立脏行')
            const persisted = readSessionLines(sid)!
            assert.deepEqual(persisted.slice(-4).map((e) => e.type), ['tool/result', 'user/message', 'step/end', 'turn/end'])
            assert.equal(persisted.some((e) => (e as any).callId === 'crash-tu-1' && (e as any).isError === true), true, '合成 tool/result 已落盘')

            await b.chat('continue')
            assertStepInvariant(b)
            assertNoOrphanToolUse(b)
        } finally {
            await b.close()
        }

        const c = new Agent({ customSystemPrompt: 'test-only' })
        try {
            assert.equal(c.resume(sid), true)
            const evts = (c as any).sessionLog.events as SessionEvent[]
            assert.equal(evts.filter((e) => e.type === 'turn/end' && e.reason === 'interrupted').length, 1, '二次 resume 不再合成')
            assertNoOrphanToolUse(c)
        } finally {
            await c.close()
        }
    } finally {
        await env.restore()
    }
})
