// 记忆系统——四类文件式记忆 + MEMORY.md 索引。
// 对齐原版记忆架构：经 sideQuery 做语义召回。

import {
    readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync,
    statSync,
} from "fs";
import { join } from "path";
import { homedir } from "os";
import { createHash } from "crypto";
import { parseFrontmatter, formatFrontmatter } from "../util/frontmatter.js";

/** 发送一次 prompt 并返回模型文本回复的函数。 */
export type SideQueryFn = (system: string, userMessage: string, signal?: AbortSignal) => Promise<string>;

export type MemoryType = "user" | "feedback" | "project" | "reference";

export interface MemoryEntry {
    name: string;
    description: string;
    type: MemoryType;
    filename: string;
    content: string;
}

const VALID_TYPES = new Set<MemoryType>(["user", "feedback", "project", "reference"]);
const MAX_INDEX_LINES = 200;
const MAX_INDEX_BYTES = 25000;

// 每个项目隔离：目录名 = cwd 的 sha256 前 16 位。
// 运行时惰性求值（HOME 沙箱 / mock 依赖这一点，不能提为模块常量）
function getProjectHash(): string {
    return createHash("sha256").update(process.cwd()).digest("hex").slice(0, 16);
}

export function getMemoryDir(): string {
    const dir = join(homedir(), ".mini_agent", "projects", getProjectHash(), "memory");
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    return dir;
}

function getIndexPath(): string {
    return join(getMemoryDir(), "MEMORY.md");
}

function slugify(text: string): string {
    return text
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_|_$/g, "")
        .slice(0, 40);
}

export function listMemories(): MemoryEntry[] {
    const dir = getMemoryDir();
    const files = readdirSync(dir).filter(
        (f) => f.endsWith(".md") && f !== "MEMORY.md"
    );
    const entries: MemoryEntry[] = [];
    for (const file of files) {
        try {
            const raw = readFileSync(join(dir, file), "utf-8");
            const { meta, body } = parseFrontmatter(raw);
            if (!meta.name || !meta.type) continue;
            entries.push({
                name: meta.name,
                description: meta.description || "",
                type: (VALID_TYPES.has(meta.type as MemoryType) ? meta.type : "project") as MemoryType,
                filename: file,
                content: body,
            });
        } catch { /* 跳过损坏文件 */ }
    }
    // 排序键=文件名字典序：索引是目录页不是时间线。mtime 排序在批量写入下
    // 是竞态——同毫秒完成的两次写在 NTFS 时间片粒度下时序不稳定（同 tick 平局
    // 落 readdir 序、跨 tick 落真实先后），MEMORY.md 行序会闪变。
    entries.sort((a, b) => a.filename.localeCompare(b.filename));
    return entries;
}

export function saveMemory(entry: Omit<MemoryEntry, "filename">): string {
    const dir = getMemoryDir();
    const filename = `${entry.type}_${slugify(entry.name)}.md`;
    const content = formatFrontmatter(
        { name: entry.name, description: entry.description, type: entry.type },
        entry.content
    );
    writeFileSync(join(dir, filename), content);
    updateMemoryIndex();
    return filename;
}

// 导出给 tools.ts 复用：write_file 落进记忆目录时自动重建索引（写时重建，
// 模型永远不要手动维护 MEMORY.md）
export function updateMemoryIndex(): void {
    const memories = listMemories();
    const lines = ["# Memory Index", ""];
    for (const m of memories) {
        lines.push(`- **[${m.name}](${m.filename})** (${m.type}) — ${m.description}`);
    }
    writeFileSync(getIndexPath(), lines.join("\n"));
}

export function loadMemoryIndex(): string {
    const indexPath = getIndexPath();
    if (!existsSync(indexPath)) return "";
    let content = readFileSync(indexPath, "utf-8");
    // 截断到上限（对齐原版：200 行、25KB）
    const lines = content.split("\n");
    if (lines.length > MAX_INDEX_LINES) {
        content = lines.slice(0, MAX_INDEX_LINES).join("\n") +
            "\n\n[... truncated, too many memory entries ...]";
    }
    if (Buffer.byteLength(content) > MAX_INDEX_BYTES) {
        content = content.slice(0, MAX_INDEX_BYTES) +
            "\n\n[... truncated, index too large ...]";
    }
    return content;
}

export interface MemoryHeader {
    filename: string;
    filePath: string;
    mtimeMs: number;
    description: string | null;
    type: MemoryType | undefined;
}

const MAX_MEMORY_FILES = 200;
const MAX_MEMORY_BYTES_PER_FILE = 4096;
const MAX_SESSION_MEMORY_BYTES = 60 * 1024; // 会话累计上限 60KB

/** 扫描记忆目录——为提速只读前 30 行取 frontmatter。 */
export function scanMemoryHeaders(): MemoryHeader[] {
    const dir = getMemoryDir();
    const files = readdirSync(dir).filter(
        (f) => f.endsWith(".md") && f !== "MEMORY.md"
    );
    const headers: MemoryHeader[] = [];
    for (const file of files) {
        try {
            const filePath = join(dir, file);
            const stat = statSync(filePath);
            const raw = readFileSync(filePath, "utf-8");
            const first30 = raw.split("\n").slice(0, 30).join("\n");
            const { meta } = parseFrontmatter(first30);
            headers.push({
                filename: file,
                filePath,
                mtimeMs: stat.mtimeMs,
                description: meta.description || null,
                type: VALID_TYPES.has(meta.type as MemoryType) ? (meta.type as MemoryType) : undefined,
            });
        } catch { /* 跳过损坏文件 */ }
    }
    // 秒级时间桶降序 + 文件名字典序决胜：批量写入的相邻两次写常落进同一
    // NTFS 时间片——mtimeMs 平局落 readdir 序、跨片落真实先后，manifest 行序
    // 会闪变。桶内字典序
    // 完全确定；桶间仍保近似新近度（MAX_MEMORY_FILES 截断的语义）。
    const bucket = (ms: number) => Math.floor(ms / 1000);
    headers.sort((a, b) => bucket(b.mtimeMs) - bucket(a.mtimeMs) || a.filename.localeCompare(b.filename));
    return headers.slice(0, MAX_MEMORY_FILES);
}

/** 给语义选择器的 manifest 格式：每条记忆一行。 */
export function formatMemoryManifest(headers: MemoryHeader[]): string {
    return headers
        .map((h) => {
            const tag = h.type ? `[${h.type}] ` : "";
            const ts = new Date(h.mtimeMs).toISOString();
            return h.description
                ? `- ${tag}${h.filename} (${ts}): ${h.description}`
                : `- ${tag}${h.filename} (${ts})`;
        })
        .join("\n");
}

export function memoryAge(mtimeMs: number): string {
    const days = Math.max(0, Math.floor((Date.now() - mtimeMs) / 86_400_000));
    if (days === 0) return "today";
    if (days === 1) return "yesterday";
    return `${days} days ago`;
}

export function memoryFreshnessWarning(mtimeMs: number): string {
    const days = Math.max(0, Math.floor((Date.now() - mtimeMs) / 86_400_000));
    if (days <= 1) return "";
    return `This memory is ${days} days old. Memories are point-in-time observations, not live state — claims about code behavior may be outdated. Verify against current code before asserting as fact.`;
}

const SELECT_MEMORIES_PROMPT = `You are selecting memories that will be useful to an AI coding assistant as it processes a user's query. You will be given the user's query and a list of available memory files with their filenames and descriptions.

Return a JSON object with a "selected_memories" array of filenames for the memories that will clearly be useful (up to 5). Only include memories that you are certain will be helpful based on their name and description.
- If you are unsure if a memory will be useful, do not include it.
- If no memories would clearly be useful, return an empty array.`;

export interface RelevantMemory {
    path: string;
    content: string;
    mtimeMs: number;
    header: string;
}

/**
 * 调模型对相关记忆做语义挑选。
 * 用的是用户配置的同一模型（不另起小模型）。
 */
export async function selectRelevantMemories(
    query: string,
    sideQuery: SideQueryFn,
    alreadySurfaced: Set<string>,
    signal?: AbortSignal,
): Promise<RelevantMemory[]> {
    const headers = scanMemoryHeaders();
    if (headers.length === 0) return [];

    const candidates = headers.filter((h) => !alreadySurfaced.has(h.filePath));
    if (candidates.length === 0) return [];

    const manifest = formatMemoryManifest(candidates);

    try {
        const text = await sideQuery(
            SELECT_MEMORIES_PROMPT,
            `Query: ${query}\n\nAvailable memories:\n${manifest}`,
            signal,
        );

        // 从回复里抽 JSON（模型可能包在 markdown 代码块里）
        const jsonMatch = text.match(/\{[\s\S]*\}/);
        if (!jsonMatch) return [];

        const parsed = JSON.parse(jsonMatch[0]);
        const selectedFilenames: string[] = parsed.selected_memories || [];

        const filenameSet = new Set(selectedFilenames);
        const selected = candidates.filter((h) => filenameSet.has(h.filename));

        return selected.slice(0, 5).map((h) => {
            let content = readFileSync(h.filePath, "utf-8");
            if (Buffer.byteLength(content) > MAX_MEMORY_BYTES_PER_FILE) {
                content = content.slice(0, MAX_MEMORY_BYTES_PER_FILE) +
                    "\n\n[... truncated, memory file too large ...]";
            }
            const freshness = memoryFreshnessWarning(h.mtimeMs);
            const headerText = freshness
                ? `${freshness}\n\nMemory: ${h.filePath}:`
                : `Memory (saved ${memoryAge(h.mtimeMs)}): ${h.filePath}:`;

            return { path: h.filePath, content, mtimeMs: h.mtimeMs, header: headerText };
        });
    } catch (err: any) {
        // 静默失败——语义召回绝不能阻塞主循环
        if (signal?.aborted) return [];
        console.error(`[memory] semantic recall failed: ${err.message}`);
        return [];
    }
}

export interface MemoryPrefetch {
    promise: Promise<RelevantMemory[]>;
    settled: boolean;
    consumed: boolean;
}

// 语义召回的三道门。查询要有"内容"才值得花一次 selector 调用：
// CJK 至少 2 字，或含空白（多词英文）——"hi" 这种寒暄不触发
function isQuerySubstantial(query: string): boolean {
    const trimmed = query.trim();
    if (trimmed.length === 0) return false;

    // 检查 CJK 字符（中日韩）
    const cjkRegex = /[一-鿿぀-ヿ가-힯]/g;
    const cjkMatches = trimmed.match(cjkRegex);
    if (cjkMatches && cjkMatches.length >= 2) return true;

    if (/\s/.test(trimmed)) return true;

    return false;
}

// 发起异步语义召回，返回可轮询的句柄。三道门：查询够重、会话记忆预算
// 未超（60KB）、记忆目录里确实有文件。全不满足就返回 null——零成本跳过
export function startMemoryPrefetch(
    query: string,
    sideQuery: SideQueryFn,
    alreadySurfaced: Set<string>,
    sessionMemoryBytes: number,
    signal?: AbortSignal,
): MemoryPrefetch | null {
    if (!isQuerySubstantial(query)) return null;
    if (sessionMemoryBytes >= MAX_SESSION_MEMORY_BYTES) return null;

    const dir = getMemoryDir();
    const hasMemories = readdirSync(dir).some(
        (f) => f.endsWith(".md") && f !== "MEMORY.md"
    );
    if (!hasMemories) return null;

    const handle: MemoryPrefetch = {
        promise: selectRelevantMemories(query, sideQuery, alreadySurfaced, signal),
        settled: false,
        consumed: false,
    };
    handle.promise.then(() => { handle.settled = true; }).catch(() => { handle.settled = true; });
    return handle;
}

/** 把召回的记忆格式化为 user 消息内容注入。 */
export function formatMemoriesForInjection(memories: RelevantMemory[]): string {
    return memories
        .map((m) => `<system-reminder>\n${m.header}\n\n${m.content}\n</system-reminder>`)
        .join("\n\n");
}

export function buildMemoryPromptSection(): string {
    const index = loadMemoryIndex();
    const memoryDir = getMemoryDir();

    return `\n\n# Memory System

You have a persistent, file-based memory system at \`${memoryDir}\`.

## Memory Types
- **user**: User's role, preferences, knowledge level
- **feedback**: Corrections and guidance from the user (include Why + How to apply)
- **project**: Ongoing work, goals, deadlines, decisions
- **reference**: Pointers to external resources (URLs, tools, dashboards)

## How to Save Memories
Use the write_file tool to create a memory file with YAML frontmatter:

\`\`\`markdown
---
name: memory name
description: one-line description
type: user|feedback|project|reference
---
Memory content here.
\`\`\`

Save to: \`${memoryDir}/\`
Filename format: \`{type}_{slugified_name}.md\`

The MEMORY.md index is auto-updated when you write to the memory directory — do NOT update it manually.

## What NOT to Save
- Code patterns or architecture (read the code instead)
- Git history (use git log)
- Anything already in AGENTS.md
- Ephemeral task details

## When to Recall
When the user asks you to remember or recall, or when prior context seems relevant.
${index ? `\n## Current Memory Index\n${index}` : "\n(No memories saved yet.)"}`;
}
