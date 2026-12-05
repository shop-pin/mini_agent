// src/tools/fs-patch.ts——apply_patch 的纯函数核（dsh packages/fs/fs-patch 移植）。
//
// 三个来源段各自保留上游头部声明：
//   [types]   补丁语法与应用结果（路径不解析——由调用方决定文件系统语义）
//   [parse]   OpenAI Codex rust-v0.158.0 parser.rs / streaming_parser.rs 批解析器的
//             纯 TS 改写（Copyright 2025 OpenAI, Apache-2.0——完整许可文本见上游
//             E:\deepseek-harness\packages\fs\fs-patch\LICENSE，本仓私有不分发）
//   [apply]   NormalizeToLf 语义的 seek_sequence/file_update 纯文本更新（同上归属）
//
// 语义红线（照抄）：parse 不读盘不抛以外的副作用；applyHunks 全程在原文上搜索、
// 失败返回结构化数据不抛、不留半成品；四轮宽松匹配（精确→去尾空白→去两端空白
// →Unicode 标点映射）；EOF 锚只探尾候选。

// ── [types] ──────────────────────────────────────────────────────────────────

/** 一段连续的更新。 */
export interface PatchHunk {
    /** 补丁输入中标记（或首个隐式 hunk 行）所在的行号（1 起）。 */
    lineNumber: number;
    /** `@@ ` 之后的文本，供文本匹配器作搜索锚点。 */
    context?: string;
    /** 上下文行与删除行，不含补丁前缀与行尾符。 */
    oldLines: string[];
    /** 上下文行与新增行，不含补丁前缀与行尾符。 */
    newLines: string[];
    /** 该 hunk 之后是否紧跟 `*** End of File`。 */
    isEndOfFile: boolean;
}

/** 有序的文件操作；move 即带目标路径的 update。 */
export type PatchOperation =
    | {
        kind: "add";
        path: string;
        lineNumber: number;
        /** 新增行以 LF 连接，每个新增行末尾都带一个 LF。 */
        content: string;
    }
    | {
        kind: "delete";
        path: string;
        lineNumber: number;
    }
    | {
        kind: "update";
        path: string;
        lineNumber: number;
        moveTo?: string;
        hunks: PatchHunk[];
    };

/** 第一个锚点或 old 行在原文中定位失败的 hunk。 */
export interface HunkApplyFailure {
    /** 失败 hunk 在补丁输入中的行号（1 起）。 */
    hunkLineNumber: number;
    /** 失败所处阶段：锚点搜索或 old 内容搜索。 */
    stage: "context" | "oldLines";
    /** 顺序搜索游标（0 起）；EOF 搜索会用尾部候选覆盖它。 */
    searchStart: number;
    /** 原始锚点或 old 行；即使重试时已去掉末尾空行哨兵，这里仍保留原样。 */
    pattern: string[];
}

/** 完整新文本或匹配失败；失败时不返回部分更新的文本。 */
export type ApplyHunksResult =
    | { ok: true; after: string }
    | { ok: false; failure: HunkApplyFailure };

// ── [parse] ──────────────────────────────────────────────────────────────────
// 批解析器，对应 OpenAI Codex rust-v0.158.0 parser.rs 与 streaming_parser.rs。
// 改写为纯 TS 解析器：保留原始输入行号诊断，不做环境路由。
// Copyright 2025 OpenAI. Apache-2.0.

const BEGIN = "*** Begin Patch";
const END = "*** End Patch";
const EOF = "*** End of File";
const MOVE = "*** Move to: ";
const ADD = "*** Add File: ";
const DELETE = "*** Delete File: ";
const UPDATE = "*** Update File: ";

/** Rust 采用 Unicode White_Space（均在 BMP 内）；JavaScript 的 trim 还会额外移除 BOM。 */
const WHITE_SPACE = /\p{White_Space}/u;

/** 语法失败，行号指向原始输入（1 起），含包裹层在内的计数。 */
export class PatchParseError extends Error {
    constructor(readonly lineNumber: number, readonly reason: string) {
        super(`Invalid patch at line ${lineNumber}: ${reason}`);
        this.name = "PatchParseError";
    }
}

/** 只扫两端，避免正则在长段内部空白上回溯。 */
function trim(value: string): string {
    let start = 0;
    while (start < value.length && WHITE_SPACE.test(value.charAt(start))) start++;
    return trimEnd(value.slice(start));
}

function trimEnd(value: string): string {
    let end = value.length;
    while (end > 0 && WHITE_SPACE.test(value.charAt(end - 1))) end--;
    return value.slice(0, end);
}

interface InputLine {
    text: string;
    number: number;
}

function patchLines(patch: string): InputLine[] {
    const leading = patch.slice(0, patch.length - patch.replace(/^\p{White_Space}+/u, "").length);
    const offset = leading.split("\n").length - 1;
    let lines = trim(patch).split(/\r?\n/u).map((text, index) => ({ text, number: offset + index + 1 }));
    const first = lines[0] as InputLine;
    const last = lines.at(-1) as InputLine;
    if (["<<EOF", "<<'EOF'", '<<"EOF"'].includes(first.text) && last.text.endsWith("EOF") && lines.length >= 4) {
        lines = lines.slice(1, -1);
    }
    // split 至少产出一行；去掉包裹层后至少仍剩两行。
    const start = lines[0] as InputLine;
    const end = lines.at(-1) as InputLine;
    if (trim(start.text) !== BEGIN) {
        throw new PatchParseError(start.number, `Expected '${BEGIN}'`);
    }
    if (trim(end.text) !== END) {
        throw new PatchParseError(end.number, `Expected '${END}'`);
    }
    // Codex 会拼接 Rust str::lines 的输出，其流式解析器随后又会把 LF 前的 CR 再剥一次。
    return lines.map((line, index) => index < lines.length - 1
        ? { ...line, text: line.text.replace(/\r$/u, "") }
        : line);
}

function emptyHunk(hunk: PatchHunk): boolean {
    return hunk.oldLines.length === 0 && hunk.newLines.length === 0;
}

function ensureUpdate(operation: PatchOperation | undefined, lineNumber: number): void {
    if (operation?.kind !== "update") return;
    const last = operation.hunks.at(-1);
    if (last === undefined) {
        throw new PatchParseError(operation.lineNumber, `Update for '${operation.path}' requires at least one hunk`);
    }
    if (emptyHunk(last)) {
        throw new PatchParseError(lineNumber, "Update hunk must contain context, added, or removed lines");
    }
}

function newHunk(lineNumber: number): PatchHunk {
    return { lineNumber, oldLines: [], newLines: [], isEndOfFile: false };
}

function readUpdate(operation: Extract<PatchOperation, { kind: "update" }>, line: InputLine): void {
    const text = trimEnd(line.text);
    const previous = operation.hunks.at(-1);
    const marker = text === "@@" || text.startsWith("@@ ");
    if (previous?.isEndOfFile) {
        if (text === "") return;
        if (!marker) throw new PatchParseError(line.number, "Expected '@@' after '*** End of File'");
    }
    if (previous === undefined && operation.moveTo === undefined && text.startsWith(MOVE)) {
        operation.moveTo = text.slice(MOVE.length);
        return;
    }
    if (marker) {
        if (previous !== undefined && emptyHunk(previous)) {
            throw new PatchParseError(line.number, "Update hunk must contain context, added, or removed lines");
        }
        const hunk = newHunk(line.number);
        if (text.startsWith("@@ ")) hunk.context = text.slice(3);
        operation.hunks.push(hunk);
        return;
    }
    if (text === EOF) {
        if (previous !== undefined) {
            if (emptyHunk(previous)) {
                throw new PatchParseError(line.number, "Update hunk must contain context, added, or removed lines");
            }
            previous.isEndOfFile = true;
        }
        return;
    }
    const prefix = line.text[0];
    if (line.text !== "" && prefix !== " " && prefix !== "+" && prefix !== "-") {
        throw new PatchParseError(line.number, "Expected a context (' '), added ('+'), removed ('-') line, or '@@'");
    }
    const hunk = previous ?? newHunk(line.number);
    if (previous === undefined) operation.hunks.push(hunk);
    const content = line.text.slice(1);
    if (prefix === "+") hunk.newLines.push(content);
    else if (prefix === "-") hunk.oldLines.push(content);
    else {
        hunk.oldLines.push(content);
        hunk.newLines.push(content);
    }
}

/**
 * 解析完整的 Codex 风格补丁，不读盘也不改文件。
 * @param patch - 补丁文本，可选地用字面 EOF heredoc 包裹。
 * @returns 有序、可 JSON 序列化的操作；空补丁返回空数组。
 * @throws PatchParseError 语法非法，或出现不支持的 Environment ID 头。
 */
export function parsePatch(patch: string): PatchOperation[] {
    const lines = patchLines(patch);
    const operations: PatchOperation[] = [];
    let ended = false;
    for (const line of lines.slice(1)) {
        const operation = operations.at(-1);
        // Codex 批解析器收尾时即使在 update 模式下也会对最后的标记做 trim。
        const header = operation?.kind === "update" && line !== lines.at(-1) ? trimEnd(line.text) : trim(line.text);
        if (ended && line !== lines.at(-1)) {
            if (trim(line.text) !== "") throw new PatchParseError(line.number, `Unexpected content after '${END}'`);
            continue;
        }
        if (header === END) {
            ensureUpdate(operation, line.number);
            ended = true;
        } else if (header.startsWith(ADD)) {
            ensureUpdate(operation, line.number);
            operations.push({ kind: "add", path: header.slice(ADD.length), lineNumber: line.number, content: "" });
        } else if (header.startsWith(DELETE)) {
            ensureUpdate(operation, line.number);
            operations.push({ kind: "delete", path: header.slice(DELETE.length), lineNumber: line.number });
        } else if (header.startsWith(UPDATE)) {
            ensureUpdate(operation, line.number);
            operations.push({ kind: "update", path: header.slice(UPDATE.length), lineNumber: line.number, hunks: [] });
        } else if (operations.length === 0 && header.startsWith("*** Environment ID:")) {
            throw new PatchParseError(line.number, "Environment ID headers are unsupported; the caller selects the filesystem provider");
        } else if (operation?.kind === "add" && line.text.startsWith("+")) {
            operation.content += `${line.text.slice(1)}\n`;
        } else if (operation?.kind === "update") {
            readUpdate(operation, line);
        } else {
            throw new PatchParseError(line.number, "Expected an Add File, Delete File, or Update File header; added content must start with +");
        }
    }
    return operations;
}

// ── [apply] ──────────────────────────────────────────────────────────────────
// 纯文本更新，遵循 OpenAI Codex rust-v0.158.0 的 NormalizeToLf 行为。
// 改写自 seek_sequence.rs 与 file_update.rs，匹配失败返回结构化数据。
// Copyright 2025 OpenAI. Apache-2.0.

function trimWhitespace(value: string, leading: boolean): string {
    let start = 0;
    let end = value.length;
    if (leading) {
        while (start < end && WHITE_SPACE.test(value.charAt(start))) start++;
    }
    while (end > start && WHITE_SPACE.test(value.charAt(end - 1))) end--;
    return value.slice(start, end);
}

function normalizePunctuation(value: string): string {
    return trimWhitespace(value, true)
        .replace(/[\u2010-\u2015\u2212]/gu, "-")
        .replace(/[\u2018-\u201B]/gu, "'")
        .replace(/[\u201C-\u201F]/gu, '"')
        .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/gu, " ")
}

const MATCH_PASSES = [
    (value: string) => value,
    (value: string) => trimWhitespace(value, false),
    (value: string) => trimWhitespace(value, true),
    normalizePunctuation,
];

/** NormalizeToLf 对 EOF 只探测尾部候选，即使该位置在游标之前。 */
function seekSequence(lines: readonly string[], pattern: readonly string[], start: number, eof: boolean): number | undefined {
    if (pattern.length === 0) return start;
    if (pattern.length > lines.length) return undefined;
    const last = lines.length - pattern.length;
    const first = eof ? last : start;
    for (const normalize of MATCH_PASSES) {
        const expected = pattern.map(normalize);
        for (let index = first; index <= last; index++) {
            if (expected.every((line, offset) => normalize(lines[index + offset] as string) === line)) return index;
        }
    }
    return undefined;
}

interface Replacement {
    start: number;
    oldLength: number;
    newLines: readonly string[];
}

/**
 * 把解析出的 hunk 应用到 LF 归一化后的文本，无 I/O、不改入参。
 * 所有搜索都在原文上进行；搜索失败不返回部分更新的文本。
 * 成功的非空输出以 LF 结尾，包括最初未以换行结束的文本。
 * @param before - 调用方已归一化的文本；CR 字符不做行尾处理。
 * @param hunks - parsePatch 输出的有序 hunk；EOF 搜索遵循 NormalizeToLf 的尾探语义。
 * @returns 新文本，或第一个未匹配的 hunk；匹配失败不抛异常。
 */
export function applyHunks(before: string, hunks: readonly PatchHunk[]): ApplyHunksResult {
    const original = before.split("\n");
    if (original.at(-1) === "") original.pop();
    const replacements: Replacement[] = [];
    let lineIndex = 0;

    for (const hunk of hunks) {
        if (hunk.context !== undefined) {
            const pattern = [hunk.context];
            const found = seekSequence(original, pattern, lineIndex, false);
            if (found === undefined) {
                return { ok: false, failure: { hunkLineNumber: hunk.lineNumber, stage: "context", searchStart: lineIndex, pattern } };
            }
            lineIndex = found + 1;
        }
        if (hunk.oldLines.length === 0) {
            const start = original.at(-1) === "" ? original.length - 1 : original.length;
            replacements.push({ start, oldLength: 0, newLines: hunk.newLines });
            continue;
        }

        let pattern = hunk.oldLines;
        let newLines = hunk.newLines;
        let found = seekSequence(original, pattern, lineIndex, hunk.isEndOfFile);
        if (found === undefined && pattern.at(-1) === "") {
            pattern = pattern.slice(0, -1);
            if (newLines.at(-1) === "") newLines = newLines.slice(0, -1);
            found = seekSequence(original, pattern, lineIndex, hunk.isEndOfFile);
        }
        if (found === undefined) {
            return {
                ok: false,
                failure: { hunkLineNumber: hunk.lineNumber, stage: "oldLines", searchStart: lineIndex, pattern: [...hunk.oldLines] },
            };
        }
        replacements.push({ start: found, oldLength: pattern.length, newLines });
        lineIndex = found + pattern.length;
    }

    // 稳定排序也让同一源位置的多次插入保持补丁顺序。
    replacements.sort((left, right) => left.start - right.start);
    let lines = original;
    for (const replacement of replacements.reverse()) {
        lines = [
            ...lines.slice(0, replacement.start),
            ...replacement.newLines,
            ...lines.slice(replacement.start + replacement.oldLength),
        ];
    }
    if (lines.at(-1) !== "") lines.push("");
    return { ok: true, after: lines.join("\n") };
}

// ── 工具编排层（mini）：预检整体 → 顺序落盘 ────────────────────────────────
// dsh 语义：整张补丁先全检（语法/hunk 匹配/文件存在性），拒绝时零变更；
// 落盘阶段按序执行、首个 I/O 失败即停、不回滚。

import { existsSync, readFileSync, rmSync, writeFileSync } from "fs";

export interface PatchApplyOutcome {
    ok: boolean;
    /** 每个已落盘操作的模型面摘要行；拒绝时为空。 */
    ops: string[];
    /** 模型面错误汇总（拒绝=预检失败清单；落盘失败=已应用+失败点）。 */
    error?: string;
}

/** CRLF → LF（NormalizeToLf 的调用方职责段）。 */
function normalizeToLf(text: string): string {
    return text.replace(/\r\n?/gu, "\n");
}

export function applyPatch(patchText: string): PatchApplyOutcome {
    let operations: PatchOperation[];
    try {
        operations = parsePatch(patchText);
    } catch (e) {
        const err = e as PatchParseError;
        return { ok: false, ops: [], error: `Patch rejected (syntax): ${err.message}` };
    }
    if (operations.length === 0) {
        return { ok: false, ops: [], error: "Patch rejected: empty patch" };
    }

    // 阶段一：全量预检（文件存在性 + 每个 update 的 hunk 匹配），任一失败=整体拒绝
    const prepared: { op: PatchOperation; after?: string }[] = [];
    const rejections: string[] = [];
    for (const op of operations) {
        if (op.kind === "add") {
            if (existsSync(op.path)) rejections.push(`line ${op.lineNumber}: Add File '${op.path}' already exists`);
            else prepared.push({ op });
        } else if (op.kind === "delete") {
            if (!existsSync(op.path)) rejections.push(`line ${op.lineNumber}: Delete File '${op.path}' not found`);
            else prepared.push({ op });
        } else {
            if (!existsSync(op.path)) {
                rejections.push(`line ${op.lineNumber}: Update File '${op.path}' not found`);
                continue;
            }
            const before = normalizeToLf(readFileSync(op.path, "utf-8"));
            const result = applyHunks(before, op.hunks);
            if (!result.ok) {
                const f = result.failure;
                rejections.push(
                    `line ${f.hunkLineNumber}: hunk in '${op.path}' did not match (${f.stage} at search offset ${f.searchStart}); `
                    + `pattern: ${JSON.stringify(f.pattern.slice(0, 4))}`,
                );
                continue;
            }
            prepared.push({ op, after: result.after });
        }
    }
    if (rejections.length > 0) {
        return { ok: false, ops: [], error: `Patch rejected, nothing changed:\n${rejections.join("\n")}` };
    }

    // 阶段二：顺序落盘，失败即停不回滚
    const ops: string[] = [];
    try {
        for (const { op, after } of prepared) {
            if (op.kind === "add") {
                writeFileSync(op.path, op.content, "utf-8");
                ops.push(`Added ${op.path}`);
            } else if (op.kind === "delete") {
                rmSync(op.path);
                ops.push(`Deleted ${op.path}`);
            } else {
                writeFileSync(op.moveTo ?? op.path, after as string, "utf-8");
                if (op.moveTo) rmSync(op.path);
                ops.push(op.moveTo ? `Moved ${op.path} → ${op.moveTo}` : `Updated ${op.path}`);
            }
        }
    } catch (e) {
        return {
            ok: false,
            ops,
            error: `Patch partially applied (no rollback); failed at: ${String((e as Error)?.message ?? e)}`
                + `\nApplied so far:\n${ops.join("\n")}`,
        };
    }
    return { ok: true, ops };
}
