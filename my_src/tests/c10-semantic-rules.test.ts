// 语义小规则三合一的单测。
// ①异源 thinking 省略（pi-ai 重放规则 mini 版）：assistant 事件带 source，
//   derive({forModel}) 对异源消息剥 thinking、整条皆 thinking 的整体省略、
//   无 source 的历史保守保留。
// ②purpose 声明：sideCall 强制 purpose（编译器层）；派发前剥除——适配器
//   收到的线格式请求不带 purpose（请求字节零扰动）。
// ③取消≠失败：工具体抛 AbortError → tool_result 文案 "Error: tool call
//   aborted"（isError 注记），不再伪装成 "Tool execution failed"。
// 运行：npm run cordis
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Context } from '../src/core/context.js'
import { SessionLog } from '../src/session/session-log.js'
import { LlmRuntime } from '../src/llm/llm.js'
import { Agent } from '../src/core/agent.js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const { startMock } = await import(
    new URL('../../src/llm/mock-anthropic.mjs', import.meta.url).href
) as any

// purpose 注册（声明合并）：本测试文件的探针用途。
declare module '../src/llm/llm.js' {
    interface LlmRequestPurposeMap {
        'test-probe': never
    }
}

// ── ① 异源 thinking 省略 ────────────────────────────────────────────────────

function logWithForeignThinking(): SessionLog {
    const log = new SessionLog(new Context(), 'session-log')
    log.append({ type: 'system/message', content: '[]' })
    log.append({ type: 'user/message', content: 'q' })
    log.append({
        type: 'assistant/message',
        content: [
            { type: 'thinking', thinking: 'model-a reasoning' } as any,
            { type: 'text', text: 'answer' },
        ],
        source: 'model-a',
    })
    log.append({ type: 'user/message', content: 'follow' })
    return log
}

test('derive：异源 thinking 省略，同源与无 source 保留', () => {
    const log = logWithForeignThinking()
    // 同模型重放：thinking 保留
    const same = log.derive({ forModel: 'model-a' }).messages
    assert.equal((same[1].content as any[]).some((b) => b.type === 'thinking'), true)
    // 无 forModel（测试/resume 投影）：原样
    assert.equal((log.derive().messages[1].content as any[]).some((b) => b.type === 'thinking'), true)
    // 异模型重放：thinking 剥除、text 保留
    const foreign = log.derive({ forModel: 'model-b' }).messages
    const blocks = foreign[1].content as any[]
    assert.equal(blocks.some((b) => b.type === 'thinking'), false)
    assert.deepEqual(blocks, [{ type: 'text', text: 'answer' }])
})

test('derive：整条皆异源 thinking 的消息整体省略；redacted_thinking 同罪', () => {
    const log = new SessionLog(new Context(), 'session-log')
    log.append({ type: 'user/message', content: 'q' })
    log.append({
        type: 'assistant/message',
        content: [{ type: 'thinking', thinking: 'only reasoning' } as any],
        source: 'model-a',
    })
    log.append({
        type: 'assistant/message',
        content: [
            { type: 'redacted_thinking', data: 'xx' } as any,
            { type: 'text', text: 'ok' },
        ],
        source: 'model-a',
    })
    const out = log.derive({ forModel: 'model-b' }).messages
    // 纯 thinking 消息消失；redacted 同样剥除
    assert.equal(out.length, 2)
    assert.deepEqual(out[1].content, [{ type: 'text', text: 'ok' }])
})

test('derive：无 source 的历史事件保守保留（旧会话兼容）', () => {
    const log = new SessionLog(new Context(), 'session-log')
    log.append({ type: 'assistant/message', content: [{ type: 'thinking', thinking: 'legacy' } as any] })
    assert.equal((log.derive({ forModel: 'model-x' }).messages[0].content as any[]).length, 1)
})

// ── ② purpose 声明与剥除 ────────────────────────────────────────────────────

test('sideCall：派发前剥 purpose——适配器收到的请求无线外字段', async () => {
    const ctx = new Context()
    const rt = new LlmRuntime(ctx, 'llm')
    let seen: any = null
    rt.registerAdapter('probe', {
        // eslint-disable-next-line require-yield
        async *stream(req) {
            seen = req
            return
        },
    })
    const p = rt.stream({ route: 'probe', model: 'm', maxTokens: 8, system: 's', messages: [{ role: 'user', content: 'q' }], purpose: 'test-probe' })
    for await (const _ of p) { /* 空流 */ }
    assert.ok(seen, '适配器被调')
    assert.equal('purpose' in seen, false, 'purpose 不上线')
    assert.equal(seen.model, 'm')
})

// ── ③ 取消≠失败 ─────────────────────────────────────────────────────────────

test('工具体抛 AbortError → tool_result 是 aborted 文案非 failed', async () => {
    const home = mkdtempSync(join(tmpdir(), 'c10-abort-'))
    const oldHome = process.env.HOME
    const oldProfile = process.env.USERPROFILE
    process.env.HOME = home
    process.env.USERPROFILE = home
    const mock = await startMock({
        scenario: {
            id: 'c10-abort',
            turns: [
                { tools: [{ name: 'read_file', input: { file_path: 'x.txt' } }] },
                { text: 'done' },
            ],
        },
    })
    process.env.ANTHROPIC_BASE_URL = mock.url
    process.env.ANTHROPIC_API_KEY = 'test'
    try {
        const agent = new Agent({ customSystemPrompt: 'test-only' })
        // 分发面替换：模拟工具体被取消（AbortError 形态与 SDK/平台一致）
        ;(agent as any).executeToolCall = async () => {
            throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
        }
        await agent.chat('go')
        const log: SessionLog = (agent as any).sessionLog
        const tr = log.events.filter((e) => e.type === 'tool/result') as any[]
        assert.equal(tr.length, 1)
        assert.equal(tr[0].content, 'Error: tool call aborted')
        assert.equal(tr[0].isError, true)
        assert.equal(log.events.some((e) => e.type === 'tool/result' && String((e as any).content).includes('Tool execution failed')), false)
        await agent.close()
    } finally {
        process.env.HOME = oldHome
        process.env.USERPROFILE = oldProfile
        await mock.close()
        rmSync(home, { recursive: true, force: true })
    }
})
