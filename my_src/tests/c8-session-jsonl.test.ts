// SessionLog 订阅钩子（原始事件/合并前）、JSONL 往返（落盘→读回→
// 重放 derive 等价）、/clear 标记、崩溃修复（半行丢弃 + 未闭合 turn/step 两级
// 补合成 end：step/end 先、turn/end(interrupted) 后；旧格式无 payload 容错）。
// Agent 级 resume 的请求体续接由场景 32 背书。
// 运行：npm run cordis（tsc && node --test "dist/cordis-tests/*.test.js"）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, utimesSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Context } from '../src/core/context.js'
import { SessionLog } from '../src/session/session-log.js'
import { sessionJsonlPlugin, readSessionLines, repairUnclosedTurn, persistClosers, getLatestSessionId, type PersistLine } from '../src/session/session-jsonl.js'

function makeLog(): SessionLog {
  return new SessionLog(new Context(), 'session-log')
}

/** 请求面零孤儿（TW-3 决策 1 口径）：derive 消息里每个 assistant tool_use
 *  都有 tool_result 回应——孤儿 tool_use 会让下一次请求 400。 */
function assertNoOrphanToolUse(log: SessionLog): void {
  const asked: string[] = []
  const answered = new Set<string>()
  for (const msg of log.derive().messages) {
    if (!Array.isArray(msg.content)) continue
    if (msg.role === 'assistant') {
      for (const b of msg.content) if (b.type === 'tool_use' && !asked.includes(b.id)) asked.push(b.id)
    } else {
      for (const b of msg.content) if (b.type === 'tool_result') answered.add(b.tool_use_id)
    }
  }
  assert.deepEqual(asked.filter((id) => !answered.has(id)), [], 'derive 请求面不得有未应答 tool_use')
}

test('onAppend 拿到合并前的原始事件；disposer 摘除', () => {
  const log = makeLog()
  const seen: string[] = []
  const off = log.onAppend((e) => seen.push(e.type))
  log.append({ type: 'user/message', content: 'a' })
  log.append({ type: 'user/message', content: 'b' }) // 合并进上一条，但订阅方看到原始 b
  assert.deepEqual(seen, ['user/message', 'user/message'])
  off()
  log.append({ type: 'user/message', content: 'c' })
  assert.equal(seen.length, 2)
  // 日志侧合并照常：一条消息
  assert.equal(log.derive().messages.length, 1)
})

test('JSONL 往返：落盘 → 读回 → 重放 derive 与原日志逐字节一致（合并语义复现）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'c8-jsonl-'))
  const ctx = new Context()
  const log = new SessionLog(ctx, 'session-log')
  ctx.plugin(sessionJsonlPlugin, { sessionId: 'roundtrip', dir })
  log.append({ type: 'system/message', content: JSON.stringify([{ type: 'text', text: 'sys' }]) })
  log.append({ type: 'user/message', content: 'hello' })
  log.append({ type: 'assistant/message', content: [{ type: 'text', text: 'hi' }], usage: { input: 1, output: 2, cacheRead: 0, cacheCreation: 0 } })
  log.append({ type: 'user/message', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' } as any] })
  log.append({ type: 'user/message', content: 'followup' }) // 与上一条批次合并
  const original = JSON.stringify(log.derive())

  const lines = readSessionLines('roundtrip', dir)!
  const replayed = makeLog()
  for (const line of lines) replayed.append(line as any)
  assert.equal(JSON.stringify(replayed.derive()), original)
})

test('/clear 落一个标记行；重放时截断', () => {
  const dir = mkdtempSync(join(tmpdir(), 'c8-clear-'))
  const ctx = new Context()
  const log = new SessionLog(ctx, 'session-log')
  ctx.plugin(sessionJsonlPlugin, { sessionId: 'cleared', dir })
  log.append({ type: 'user/message', content: 'before' })
  log.clear()
  log.append({ type: 'user/message', content: 'after' })
  const lines = readSessionLines('cleared', dir)!
  assert.equal(lines.filter((l) => (l as { type: string }).type === 'log/clear').length, 1)
  const replayed = makeLog()
  for (const line of lines) {
    if ((line as { type: string }).type === 'log/clear') replayed.clear()
    else replayed.append(line as any)
  }
  assert.equal(replayed.derive().messages.length, 1)
  assert.equal((replayed.derive().messages[0].content as string), 'after')
})

test('崩溃修复：半行丢弃；未闭合 turn/start 补合成 end(interrupted)；配对完整则不动', () => {
  const dir = mkdtempSync(join(tmpdir(), 'c8-crash-'))
  const file = join(dir, 'crash.jsonl')
  const good = [
    JSON.stringify({ type: 'turn/start', turn: 1 }) + '\n',
    JSON.stringify({ type: 'user/message', content: 'x' }) + '\n',
    JSON.stringify({ type: 'turn/end', turn: 1, reason: 'end-turn' }) + '\n',
    JSON.stringify({ type: 'turn/start', turn: 2 }) + '\n', // 未闭合
    '{"type":"user/mes', // 半行
  ].join('')
  writeFileSync(file, good)
  const lines = readSessionLines('crash', dir)!
  assert.equal(lines.length, 4) // 半行被丢
  const log = makeLog()
  for (const line of lines) log.append(line as any)
  const before = log.events.length
  repairUnclosedTurn(log)
  assert.equal(log.events.length, before + 1, '只补一条 turn/end（无开着的 step）')
  const last = log.events[log.events.length - 1] as { type: string; reason?: string }
  assert.equal(last.type, 'turn/end')
  assert.equal(last.reason, 'interrupted')

  // 配对完整：repair 是 no-op
  const balanced = makeLog()
  balanced.append({ type: 'turn/start', turn: 1 })
  balanced.append({ type: 'turn/end', turn: 1, reason: 'end-turn' })
  const n = balanced.events.length
  repairUnclosedTurn(balanced)
  assert.equal(balanced.events.length, n)
})

test('崩溃修复两级闭合矩阵：step 开→先补 step/end 再补 turn/end；step 关→只补 turn/end；旧格式无 payload 视为 turn 0', () => {
  // ① turn 开 / step 关（本 turn 的 step 都已闭合）→ 只补 turn/end
  const stepClosed = makeLog()
  stepClosed.append({ type: 'turn/start', turn: 3 })
  stepClosed.append({ type: 'step/start', turn: 3, step: 1 })
  stepClosed.append({ type: 'step/end', turn: 3, step: 1 })
  stepClosed.append({ type: 'step/start', turn: 3, step: 2 })
  stepClosed.append({ type: 'step/end', turn: 3, step: 2 })
  repairUnclosedTurn(stepClosed)
  assert.equal(stepClosed.events.length, 6)
  assert.deepEqual(stepClosed.events[5], { type: 'turn/end', turn: 3, reason: 'interrupted' })

  // ② turn 开 / step 开 → step/end 先、turn/end 后（dsh openTurnClosers 同序）
  const stepOpen = makeLog()
  stepOpen.append({ type: 'turn/start', turn: 7 })
  stepOpen.append({ type: 'step/start', turn: 7, step: 1 })
  stepOpen.append({ type: 'step/end', turn: 7, step: 1 })
  stepOpen.append({ type: 'step/start', turn: 7, step: 2 })
  stepOpen.append({ type: 'assistant/message', content: [{ type: 'text', text: 'crashed mid-step' }] })
  repairUnclosedTurn(stepOpen)
  assert.equal(stepOpen.events.length, 7)
  assert.deepEqual(stepOpen.events.slice(5), [
    { type: 'step/end', turn: 7, step: 2 },
    { type: 'turn/end', turn: 7, reason: 'interrupted' },
  ])
  // 幂等：修复后账本平衡，再修 no-op
  repairUnclosedTurn(stepOpen)
  assert.equal(stepOpen.events.length, 7)

  // ③ 旧格式账本（turn/start 无 payload、无 step 事件）→ 视为 turn 0，仍只补 turn/end
  const legacy = makeLog()
  legacy.append({ type: 'turn/start' })
  legacy.append({ type: 'user/message', content: 'legacy ledger' })
  repairUnclosedTurn(legacy)
  assert.deepEqual(legacy.events.slice(-1), [{ type: 'turn/end', turn: 0, reason: 'interrupted' }])

  // ④ 旧格式已配对（turn/end 无 payload）→ 识别为平衡，no-op
  const legacyBalanced = makeLog()
  legacyBalanced.append({ type: 'turn/start' })
  legacyBalanced.append({ type: 'turn/end', reason: 'end-turn' })
  repairUnclosedTurn(legacyBalanced)
  assert.equal(legacyBalanced.events.length, 2)

  // ⑤ 游标只认 turn/step 事件：中间的 turn/end 已闭合后再开 turn，补的是后一个
  const reopened = makeLog()
  reopened.append({ type: 'turn/start', turn: 1 })
  reopened.append({ type: 'turn/end', turn: 1, reason: 'end-turn' })
  reopened.append({ type: 'turn/start', turn: 2 })
  reopened.append({ type: 'step/start', turn: 2, step: 1 })
  repairUnclosedTurn(reopened)
  assert.deepEqual(reopened.events.slice(-2), [
    { type: 'step/end', turn: 2, step: 1 },
    { type: 'turn/end', turn: 2, reason: 'interrupted' },
  ])
})

test('getLatestSessionId 按 mtime 挑最新；空目录返回 null', () => {
  const dir = mkdtempSync(join(tmpdir(), 'c8-latest-'))
  assert.equal(getLatestSessionId(dir), null)
  writeFileSync(join(dir, 'aaa.jsonl'), '{"type":"turn/start"}\n')
  writeFileSync(join(dir, 'zzz.jsonl'), '{"type":"turn/start"}\n')
  // Windows mtime 粒度：显式回拨 aaa 的时间戳
  const past = new Date(Date.now() - 60_000)
  utimesSync(join(dir, 'aaa.jsonl'), past, past)
  assert.equal(getLatestSessionId(dir), 'zzz')
  const lines: PersistLine[] | null = readSessionLines('zzz', dir)
  assert.equal(lines?.length, 1)
})

test('崩溃修复补 tool_result：未应答 tool_use 合成错误结果（started / not-started 两文案）→ step/end → turn/end；幂等；replace 掉的不合成', () => {
  // ① b 无 tool/call → notStarted 文案；closers = tool/result + user/message + step/end + turn/end（长度 4）
  const t1 = makeLog()
  t1.append({ type: 'turn/start', turn: 1 })
  t1.append({ type: 'step/start', turn: 1, step: 1 })
  t1.append({ type: 'assistant/message', content: [{ type: 'tool_use', id: 'a', name: 'read_file', input: {} }, { type: 'tool_use', id: 'b', name: 'read_file', input: {} }] })
  t1.append({ type: 'tool/call', id: 'a', name: 'read_file', input: {} })
  t1.append({ type: 'tool/result', callId: 'a', content: 'ok' })
  t1.append({ type: 'user/message', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'ok' } as any] })
  const closers1 = repairUnclosedTurn(t1)
  assert.equal(closers1.length, 4)
  assert.deepEqual(closers1.map((e) => e.type), ['tool/result', 'user/message', 'step/end', 'turn/end'])
  const res1 = closers1[0] as any
  assert.equal(res1.callId, 'b')
  assert.equal(res1.isError, true)
  assert.ok(res1.content.includes('before it was recorded as started'), 'notStarted 文案')
  const batch1 = closers1[1] as any
  assert.deepEqual(batch1.content, [{ type: 'tool_result', tool_use_id: 'b', content: res1.content, is_error: true }])
  assert.deepEqual(closers1[2], { type: 'step/end', turn: 1, step: 1 })
  assert.deepEqual(closers1[3], { type: 'turn/end', turn: 1, reason: 'interrupted' })
  assertNoOrphanToolUse(t1)
  const n1 = t1.events.length
  assert.deepEqual(repairUnclosedTurn(t1), [], '幂等：再修返回 []')
  assert.equal(t1.events.length, n1, '幂等：账本不再增长')

  // ② b 有 tool/call → started 文案（OUTCOME_UNKNOWN）
  const t2 = makeLog()
  t2.append({ type: 'turn/start', turn: 1 })
  t2.append({ type: 'step/start', turn: 1, step: 1 })
  t2.append({ type: 'assistant/message', content: [{ type: 'tool_use', id: 'b', name: 'read_file', input: {} }] })
  t2.append({ type: 'tool/call', id: 'b', name: 'read_file', input: {} })
  const closers2 = repairUnclosedTurn(t2)
  assert.equal(closers2.length, 4)
  assert.ok((closers2[0] as any).content.includes('after it was recorded as started'), 'started 文案')
  assertNoOrphanToolUse(t2)

  // ③ a、b 都未应答（a started、b not）→ 两条 tool/result 按出现序 + 一条合并 user/message（两块同序）
  const t3 = makeLog()
  t3.append({ type: 'turn/start', turn: 2 })
  t3.append({ type: 'step/start', turn: 2, step: 1 })
  t3.append({ type: 'assistant/message', content: [{ type: 'tool_use', id: 'a', name: 'read_file', input: {} }, { type: 'tool_use', id: 'b', name: 'read_file', input: {} }] })
  t3.append({ type: 'tool/call', id: 'a', name: 'read_file', input: {} })
  const closers3 = repairUnclosedTurn(t3)
  assert.equal(closers3.length, 5)
  assert.deepEqual(closers3.map((e) => e.type), ['tool/result', 'tool/result', 'user/message', 'step/end', 'turn/end'])
  const res3a = closers3[0] as any
  const res3b = closers3[1] as any
  assert.ok(res3a.content.includes('after it was recorded as started'), 'a started')
  assert.ok(res3b.content.includes('before it was recorded as started'), 'b not-started')
  const batch3 = closers3[2] as any
  assert.deepEqual(batch3.content, [
    { type: 'tool_result', tool_use_id: 'a', content: res3a.content, is_error: true },
    { type: 'tool_result', tool_use_id: 'b', content: res3b.content, is_error: true },
  ])
  assertNoOrphanToolUse(t3)

  // ④ 旧格式账本（turn/start 无 payload、无 step 事件）+ 孤儿 tool_use → 合成结果 + turn/end{turn:0}，不崩
  const t4 = makeLog()
  t4.append({ type: 'turn/start' })
  t4.append({ type: 'user/message', content: 'legacy ledger' })
  t4.append({ type: 'assistant/message', content: [{ type: 'tool_use', id: 'x', name: 'read_file', input: {} }] })
  const closers4 = repairUnclosedTurn(t4)
  assert.equal(closers4.length, 3)
  assert.deepEqual(closers4[2], { type: 'turn/end', turn: 0, reason: 'interrupted' })
  assertNoOrphanToolUse(t4)

  // ⑤ 连续 user 合并：事件层合成的是独立 user/message([b])，derive 里 a、b 在同一 user content 数组
  const t5 = makeLog()
  t5.append({ type: 'turn/start', turn: 1 })
  t5.append({ type: 'step/start', turn: 1, step: 1 })
  t5.append({ type: 'assistant/message', content: [{ type: 'tool_use', id: 'a', name: 'read_file', input: {} }, { type: 'tool_use', id: 'b', name: 'read_file', input: {} }] })
  t5.append({ type: 'tool/call', id: 'a', name: 'read_file', input: {} })
  t5.append({ type: 'tool/result', callId: 'a', content: 'ok' })
  t5.append({ type: 'user/message', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'ok' } as any] })
  repairUnclosedTurn(t5)
  const userNodes = t5.derive().messages.filter((m) => m.role === 'user')
  const lastUser = userNodes[userNodes.length - 1]
  assert.deepEqual(
    (lastUser.content as any[]).filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id),
    ['a', 'b'],
    '事件层两条独立 user/message 在投影层合并为同一条（tool_result a + b 同序）',
  )
  assertNoOrphanToolUse(t5)

  // ⑥ message/replace 把带 tool_use 的 assistant 消息整条换成纯文本 → derive 无 tool_use → 不合成（长度 2）
  const t6 = makeLog()
  t6.append({ type: 'turn/start', turn: 1 })
  t6.append({ type: 'step/start', turn: 1, step: 1 })
  t6.append({ type: 'assistant/message', content: [{ type: 'tool_use', id: 'a', name: 'read_file', input: {} }] })
  const target = t6.events.length - 1
  t6.append({ type: 'message/replace', target, content: [{ type: 'text', text: 'rewritten away' }] })
  const closers6 = repairUnclosedTurn(t6)
  assert.deepEqual(closers6.map((e) => e.type), ['step/end', 'turn/end'], 'replace 掉的 tool_use 不合成结果')
  assert.equal(closers6.length, 2)
  assertNoOrphanToolUse(t6)
})

test('persistClosers：半行先隔断再追加；写后重读 = 已修复账本；二次 resume no-op', () => {
  // 半行尾巴：文件末字节非 \n → 先补 \n 隔断成独立脏行，再逐条追加 closers
  const dir = mkdtempSync(join(tmpdir(), 'c8-persist-'))
  const file = join(dir, 'persist.jsonl')
  const original = [
    JSON.stringify({ type: 'turn/start', turn: 1 }) + '\n',
    JSON.stringify({ type: 'user/message', content: 'x' }) + '\n',
    '{"type":"user/mes', // 半行
  ].join('')
  writeFileSync(file, original)
  const lines = readSessionLines('persist', dir)!
  const log = makeLog()
  for (const line of lines) log.append(line as any)
  const closers = repairUnclosedTurn(log)
  assert.deepEqual(closers.map((e) => e.type), ['turn/end'], '此尾巴无孤儿 tool_use，只补 turn/end')
  persistClosers('persist', closers, dir)

  const raw = readFileSync(file, 'utf-8')
  assert.equal(raw, original + '\n' + closers.map((c) => JSON.stringify(c) + '\n').join(''), '文件字节 = 原内容 + 隔断 \\n + closers 各一行')

  const reread = readSessionLines('persist', dir)!
  assert.deepEqual(reread, [...lines, ...closers], '重读 = 正常两行 + closers（半行被丢）')
  const log2 = makeLog()
  for (const line of reread) log2.append(line as any)
  assert.deepEqual(repairUnclosedTurn(log2), [], '对重读的已修复账本再 repair 返回 []')

  // 文件末已有换行（无半行）→ 不多写空行
  const dir2 = mkdtempSync(join(tmpdir(), 'c8-persist2-'))
  const clean = JSON.stringify({ type: 'turn/start', turn: 1 }) + '\n'
  writeFileSync(join(dir2, 'clean.jsonl'), clean)
  const lines2 = readSessionLines('clean', dir2)!
  const log3 = makeLog()
  for (const line of lines2) log3.append(line as any)
  const closers2 = repairUnclosedTurn(log3)
  persistClosers('clean', closers2, dir2)
  const raw2 = readFileSync(join(dir2, 'clean.jsonl'), 'utf-8')
  assert.ok(!raw2.includes('\n\n'), '不多写空行')
  assert.equal(raw2, clean + closers2.map((c) => JSON.stringify(c) + '\n').join(''))
})
