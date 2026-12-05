// apply_patch 纯函数核的单测（dsh fs-patch 移植，Codex rust-v0.158.0 语义）。
// parse：Add/Update/Delete/Move、heredoc 包裹、End of File 锚、语法错误行号。
// applyHunks：四轮宽松匹配（精确→去尾→去两端→Unicode 标点）、EOF 尾候选、
// 结构化失败（不抛不留半成品）、LF 归一（无尾换行补齐）。
// applyPatch 编排：整体预检（一处失败全拒绝零落盘）、顺序执行、Add 存在/Delete
// 缺失拒单、Move。
// 运行：npm run cordis
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { parsePatch, applyHunks, applyPatch, PatchParseError } from '../src/tools/fs-patch.js'

/** hunk 字面量助手（isEndOfFile 必填字段的糖）。 */
const h = (lineNumber: number, oldLines: string[], newLines: string[], isEndOfFile = false) =>
  ({ lineNumber, oldLines, newLines, isEndOfFile })


// ── parse ────────────────────────────────────────────────────────────────────

test('parse：Add/Update/Delete/Move 四操作有序解析', () => {
    const ops = parsePatch([
        '*** Begin Patch',
        '*** Add File: new.txt',
        '+hello',
        '+world',
        '*** Update File: a.txt',
        '*** Move to: b.txt',
        '@@ old line',
        ' old line',
        '-removed',
        '+added',
        '*** Delete File: gone.txt',
        '*** End Patch',
    ].join('\n'))
    assert.equal(ops.length, 3)
    assert.deepEqual(ops[0], { kind: 'add', path: 'new.txt', lineNumber: 2, content: 'hello\nworld\n' })
    assert.equal(ops[1].kind, 'update')
    if (ops[1].kind === 'update') {
        assert.equal(ops[1].moveTo, 'b.txt')
        assert.equal(ops[1].hunks.length, 1)
        assert.deepEqual(ops[1].hunks[0].context, 'old line')
        assert.deepEqual(ops[1].hunks[0].oldLines, ['old line', 'removed'])
        assert.deepEqual(ops[1].hunks[0].newLines, ['old line', 'added'])
    }
    assert.deepEqual(ops[2], { kind: 'delete', path: 'gone.txt', lineNumber: 11 })
})

test('parse：heredoc 包裹剥除；End of File 锚进 hunk', () => {
    const ops = parsePatch([
        '<<EOF',
        '*** Begin Patch',
        '*** Update File: a.txt',
        '@@ tail',
        ' tail line',
        '+appended',
        '*** End of File',
        '*** End Patch',
        'EOF',
    ].join('\n'))
    assert.equal(ops.length, 1)
    if (ops[0].kind === 'update') assert.equal(ops[0].hunks[0].isEndOfFile, true)
})

test('parse：语法错误带行号；Update 无 hunk 拒；Environment ID 拒', () => {
    assert.throws(() => parsePatch('no wrapper at all'), PatchParseError)
    // 空补丁合法：返回空数组（dsh 语义）
    assert.deepEqual(parsePatch('*** Begin Patch\n*** End Patch\n'), [])
    // 空 Update：ensureUpdate 在 END 行检查
    assert.throws(() => parsePatch('*** Begin Patch\n*** Update File: a.txt\n*** End Patch\n'), /requires at least one hunk/)
    assert.throws(() => parsePatch('*** Begin Patch\n*** Environment ID: x\n*** End Patch\n'), /Environment ID/)
    // 内容行缺前缀
    assert.throws(() => parsePatch('*** Begin Patch\n*** Add File: x\nplain line no plus\n*** End Patch\n'), /added content must start with \+/)
})

// ── applyHunks：四轮宽松匹配与结构化失败 ─────────────────────────────────────

test('applyHunks：精确、去尾空白、去两端空白、Unicode 标点四轮逐级放宽', () => {
    const file = ['alpha', 'beta with trailing   ', '  gamma with both  ', 'end — dash', 'fin'].join('\n') + '\n'
    const r1 = applyHunks(file, [h(2, ['beta with trailing'], ['beta trimmed'])])
    assert.ok(r1.ok && r1.after.includes('beta trimmed'), 'pass 1: 精确（该行无尾部差异时才走）与 pass 2 去尾空白')

    const r2 = applyHunks(file, [h(3, ['gamma with both'], ['gamma ok'])])
    assert.ok(r2.ok && r2.after.includes('gamma ok'), 'pass 3: 两端空白修剪')

    // 第 4 轮：Unicode 标点映射——文件含 em-dash，pattern 用 ASCII 破折号
    const r3 = applyHunks(file, [h(4, ['end - dash'], ['end - dash fixed'])])
    assert.ok(r3.ok && r3.after.includes('end - dash fixed'), 'pass 4: — → - 标点映射')
})

test('applyHunks：EOF 锚取尾候选（光标前也允许）；失败返回结构化数据不抛', () => {
    const file = 'head\nold\nmid\nold\n'
    // EOF：最后一个 'old' 才是候选（尽管 start=0 处也有）
    const eofHunks = [h(2, ['old'], ['old-tail'], true)]
    const r = applyHunks(file, eofHunks)
    assert.ok(r.ok && r.after === 'head\nold\nmid\nold-tail\n')

    // 不匹配：结构化失败，stage=searchStart=pattern，无抛错无半成品
    const bad = applyHunks(file, [h(7, ['nope'], [])])
    assert.equal(bad.ok, false)
    if (!bad.ok) {
        assert.equal(bad.failure.stage, 'oldLines')
        assert.equal(bad.failure.hunkLineNumber, 7)
        assert.deepEqual(bad.failure.pattern, ['nope'])
    }
    // 尾部空哨兵行匹配失败时自动去哨兵重试
    const sentinel = applyHunks(file, [h(2, ['mid', ''], ['mid', 'added', ''])])
    assert.ok(sentinel.ok && sentinel.after === 'head\nold\nmid\nadded\nold\n')
})

test('applyHunks：LF 归一——无尾换行的输入产出带尾 LF 的全文', () => {
    const r = applyHunks('a\nb', [h(1, ['b'], ['b2'])])
    assert.ok(r.ok && r.after === 'a\nb2\n')
})

// ── applyPatch 编排（chdir 沙箱——applyPatch 按相对路径读写，cwd 即工作区） ──

function inSandbox(fn: (dir: string) => void): void {
    const dir = mkdtempSync(join(tmpdir(), 'c11-patch-'))
    const cwd = process.cwd()
    process.chdir(dir)
    try {
        fn(dir)
    } finally {
        process.chdir(cwd)
        rmSync(dir, { recursive: true, force: true })
    }
}

test('applyPatch：add+update+delete 多操作；update 支持 CRLF 输入', () => {
    inSandbox((dir) => {
        writeFileSync(join(dir, 'a.txt'), 'first\r\nsecond\r\n', 'utf-8')
        writeFileSync(join(dir, 'gone.txt'), 'bye', 'utf-8')
        const ok = applyPatch([
            '*** Begin Patch',
            '*** Add File: new.txt',
            '+created',
            '*** Update File: a.txt',
            '-second',
            '+second patched',
            '*** Delete File: gone.txt',
            '*** End Patch',
        ].join('\n'))
        assert.ok(ok.ok, ok.error)
        assert.equal(readFileSync(join(dir, 'new.txt'), 'utf-8'), 'created\n')
        assert.equal(readFileSync(join(dir, 'a.txt'), 'utf-8'), 'first\nsecond patched\n') // CRLF 归一 + LF 落盘
        assert.equal(existsSync(join(dir, 'gone.txt')), false)
    })
})

test('applyPatch：整体预检——一处失败全拒绝零落盘；Add 存在/Delete 缺失拒单', () => {
    inSandbox((dir) => {
        writeFileSync(join(dir, 'keep.txt'), 'untouched\n', 'utf-8')
        writeFileSync(join(dir, 'exists.txt'), 'x', 'utf-8')
        // Add 已存在 + Update 正常 → 预检拒绝，keep.txt 不被改
        const r1 = applyPatch([
            '*** Begin Patch',
            '*** Add File: exists.txt',
            '+dup',
            '*** Update File: keep.txt',
            '-untouched',
            '-changed',
            '*** End Patch',
        ].join('\n'))
        assert.equal(r1.ok, false)
        assert.match(r1.error ?? '', /already exists/)
        assert.match(r1.error ?? '', /did not match/)
        assert.equal(readFileSync(join(dir, 'keep.txt'), 'utf-8'), 'untouched\n')

        // Delete 缺失
        const r2 = applyPatch('*** Begin Patch\n*** Delete File: nope.txt\n*** End Patch\n')
        assert.equal(r2.ok, false)
        assert.match(r2.error ?? '', /not found/)
    })
})

test('applyPatch：Update+Move 换名落盘并删旧文件', () => {
    inSandbox((dir) => {
        writeFileSync(join(dir, 'old.txt'), 'body\n', 'utf-8')
        const r = applyPatch([
            '*** Begin Patch',
            '*** Update File: old.txt',
            '*** Move to: new.txt',
            '-body',
            '+body moved',
            '*** End Patch',
        ].join('\n'))
        assert.ok(r.ok, r.error)
        assert.equal(existsSync(join(dir, 'old.txt')), false)
        assert.equal(readFileSync(join(dir, 'new.txt'), 'utf-8'), 'body moved\n')
    })
})
