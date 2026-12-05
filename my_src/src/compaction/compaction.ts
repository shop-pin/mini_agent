// plugins/compaction.ts——四层压缩插件化 + bracket 事务。
// 参照物：dsh compaction-basic（packages/compaction/compaction-basic）四核心：
//   tokenMeter 单一 / bracket 事务 / warm-prefix 重放 / summarize 钩子。
//
// T1–T3 以"追加投影事件"实现——
//   T1 budget / T2 snip / T3 microcompact → message/replace（按 seq 定位、
//   链式换血——后续层看到前一层的投影）
// T4 走 bracket 事务：compaction/start（durable 锁）→ compaction/summary
//   （摘要记录）→ history/replace（区间换血投影）→ compaction/end（失败也落
//   end{error}）；区间选择带切边配对平衡与保留尾；摘要请求 = 会话自己的
//   system + tools + 区域消息 + 指令尾 user（warm-prefix——真前缀复用 KV 缓存）；
//   shrink 校验保证换血必降压力。
//
// 计价单一化：触发/保留/区间/shrink 全读 token-meter 服务（estimate.ts
// 固定启发式）；usage 锚定由 agent 结算经 recordUsage 喂入。

import { randomUUID } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import { Service } from "../core/service.js";
import type { Context } from "../core/context.js";
import type { SessionLog, FoldedNode } from "../session/session-log.js";
import type { TokenUsage } from "../session/session-log.js";
import { getActiveToolDefinitions } from "../tools/tools-service.js";
import type { ToolsService } from "../tools/tools-service.js";
import type { LlmRuntime } from "../llm/llm.js";
import { MODEL } from "../llm/llm.js";
import { UiService } from "../interaction/ui-service.js";
import type { McpBridge } from "../mcp/mcp-bridge.js";
import { TokenMeterService } from "./token-meter.js";
import type { TokenMeasurement, TokenSurfaceNode } from "./token-meter.js";
import { estimateMessage } from "./estimate.js";
import { toolPairingBalancedBefore } from "./tool-pairing.js";

const MODEL_CONTEXT: Record<string, number> = {
    "glm-4.7-flash": 128000,
    "glm-5.3-flash": 128000,
    "claude-sonnet-4-6": 200000,
};
function getContextWindow(model: string): number {
    return MODEL_CONTEXT[model] || 200000;
}

const SNIP_PLACEHOLDER = "[Content snipped - re-read if needed]";
const SNIP_THRESHOLD = 0.60;
// 热缓存覆盖线：utilization 超过它，就算缓存还热也允许改写老结果——
// 溢出风险比重建一次缓存更贵（0.60 < 0.75 < 0.85 三线各管一层）
const SNIP_HOT_OVERRIDE = 0.75;
const MICROCOMPACT_IDLE_MS = 5 * 60 * 1000; // 缓存 5 分钟没用就算冷
const KEEP_RECENT_RESULTS = 3;
/** 保留尾预算（dsh 默认 retainRatio 0.16）：压缩时按启发式价从尾保留的份额。 */
const RETAIN_RATIO = 0.16;

// ── summarize 钩子：结构化 checkpoint（dsh summarizer.ts 模板照搬） ──

const SUMMARY_OPEN_TAG = "<compacted-summary>";
const SUMMARY_CLOSE_TAG = "</compacted-summary>";

/**
 * 摘要指令——作为最后一条 user 消息追加在被重放的对话之后（而非独立
 * summarizer system prompt）。会话自己的 system prompt、tools、消息前缀
 * 原样在前，使辅助调用成为最近一次主请求的真前缀，KV 缓存复用而非失效。
 */
const COMPACTION_INSTRUCTION = [
    "You are now acting as a compaction engine for this AI coding assistant. Condense the conversation ABOVE into a structured checkpoint that lets another model resume the work with no loss of essential context.",
    "",
    "Output EXACTLY the Markdown structure below: keep every section, in order. Use terse bullets, not prose paragraphs. Write \"(none)\" for an empty section — never drop a section.",
    "",
    "## Primary Request and Intent",
    "- [the user's original and evolving goals; quote verbatim where the exact wording matters]",
    "",
    "## Key Technical Concepts",
    "- [technologies, frameworks, patterns, and conventions in play]",
    "",
    "## Files and Code",
    "- [exact path: why it matters, key changes or snippets]",
    "",
    "## Errors and Fixes",
    "- [error: how it was resolved, plus any related user feedback]",
    "",
    "## Pending Jobs",
    "- [explicitly requested work not yet completed]",
    "",
    "## Current Work",
    "- [precisely what was in progress at this checkpoint]",
    "",
    "## Next Step",
    "- [the single next action, directly in line with the most recent request, or \"(none)\"]",
    "",
    "## Critical Context",
    "- [decisions and their rationale, constraints, user preferences, open questions, data needed to continue]",
    "",
    "Rules:",
    "- Write concise English engineering prose. Preserve exact file paths, commands, error strings, identifiers, numeric values, function signatures, and syntax fragments.",
    "- Capture user feedback and explicit instructions faithfully, especially corrections.",
    "- Do NOT mention this summarization request or that the context was compacted.",
    "- Output only the checkpoint text: do not call any tool or take any other action.",
    `- If the conversation already contains a ${SUMMARY_OPEN_TAG} block, it is a PRIOR checkpoint. Do not copy it forward verbatim: preserve still-true facts, drop stale ones, and merge newer information into a single consolidated summary under the same structure.`,
].join("\n");

/** 让替换消息成为"既有背景"的框前语（dsh CHECKPOINT_PREAMBLE 照搬）。 */
const CHECKPOINT_PREAMBLE =
    "This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.";

/** 摘要文本 → 落盘 checkpoint 内容（标签框 + 框前语）。 */
function frameSummary(summary: string): Anthropic.ContentBlockParam[] {
    return [
        { type: "text", text: `${CHECKPOINT_PREAMBLE}\n\n${SUMMARY_OPEN_TAG}` },
        { type: "text", text: summary },
        { type: "text", text: SUMMARY_CLOSE_TAG },
    ];
}

/**
 * 区间选择（dsh selectCompactableRange 的 mini 版）：保留 heuristic 价不低于
 * retainTokens 的最近尾、切边不拆 tool 配对。mini 投影无 system 头节点，
 * 区间恒从 0 起。无安全区间 → null。
 */
function selectCompactableRange(
    nodes: FoldedNode[],
    pricedNodes: TokenSurfaceNode[],
    retainTokens: number,
): { startIdx: number; endIdx: number } | null {
    if (pricedNodes.length === 0 || pricedNodes.length !== nodes.length) return null;
    let accumulated = 0;
    let keepFromIdx = pricedNodes.length;
    for (let i = pricedNodes.length - 1; i >= 0; i--) {
        accumulated += pricedNodes[i].tokens;
        keepFromIdx = i;
        if (accumulated >= retainTokens) break;
    }
    while (keepFromIdx > 0 && !toolPairingBalancedBefore(nodes, keepFromIdx)) keepFromIdx -= 1;
    if (keepFromIdx <= 0) return null;
    return { startIdx: 0, endIdx: keepFromIdx - 1 };
}

/** durable 锁：日志尾部存在未配对的 compaction/start = 压缩进行中。 */
function hasUnmatchedCompactionStart(log: SessionLog): boolean {
    for (let i = log.events.length - 1; i >= 0; i--) {
        const evt = log.events[i];
        if (evt.type === "compaction/end") return false;
        if (evt.type === "compaction/start") return true;
    }
    return false;
}

/** stability：摘要前后投影未变（seq 序列 + 逐节点价一致）。 */
function assertSurfaceStable(before: TokenMeasurement, after: TokenMeasurement): void {
    const same = before.nodes.length === after.nodes.length &&
        before.nodes.every((n, i) => n.seq === after.nodes[i].seq && n.tokens === after.nodes[i].tokens);
    if (!same) {
        throw new Error("compaction: session projection changed during summarization");
    }
}

export class CompactionService extends Service {
    // 压缩仪表：最近一次 API 调用时刻——T2/T3 用它判断缓存冷热（T1–T4 的
    // utilization 判据已统一走 token-meter）。
    lastApiCallTime = 0;
    // 有效窗口 = 上下文窗口 - 20000 安全边际（给摘要请求本身和系统块留余量）
    readonly effectiveWindow: number;

    constructor(ctx: Context, name: string) {
        super(ctx, name);
        this.effectiveWindow = getContextWindow(MODEL) - 20000;
    }

    private log(): SessionLog {
        return this.ctx.require<SessionLog>("session-log");
    }

    private get meter(): TokenMeterService {
        return this.ctx.require<TokenMeterService>("token-meter");
    }

    private get ui(): UiService {
        return this.ctx.require<UiService>("ui");
    }

    /** 当前请求压力估计 / 有效窗口（T1–T3 的 utilization 判据，单一口径）。 */
    private utilization(measurement?: TokenMeasurement): number {
        return (measurement ?? this.meter.measure()).totalTokens / this.effectiveWindow;
    }

    /** 每个 assistant 结算后记账（agent 循环调用）：usage 锚入 meter + 缓存冷热戳。 */
    recordUsage(usage: TokenUsage, tools: Anthropic.Tool[]): void {
        this.meter.noteUsage(usage, tools);
        this.lastApiCallTime = Date.now();
    }

    // ── 组装层：顺序即语义（budget → snip → microcompact） ──

    runPipeline(): void {
        // 单一 meter：一次 measure 喂三层（判据同源，dsh 的设计本意）
        const measurement = this.meter.measure();
        this.budgetToolResults(measurement);
        this.snipStaleResults(measurement);
        this.microcompact();
    }

    /** T4 门：唯一要花 API 的一层。0.85 线，turn 边界才检查。 */
    async checkAndCompact(): Promise<void> {
        if (this.utilization() > 0.85) {
            this.ui.info("Context window filling up, compacting conversation...");
            const compacted = await this.compact();
            if (compacted) this.ui.info("Conversation compacted.");
        }
    }

    // ── T1 budget：把超大 tool_result 掐头去尾缩进预算。零 API 成本，无缓存
    //    门控（它只处理大块头——那种结果留着必溢出，缩了顶多重建一次缓存）。
    private budgetToolResults(measurement?: TokenMeasurement): void {
        const utilization = this.utilization(measurement);
        if (utilization < 0.5) return; // 上下文过半才开始管
        const budget = utilization > 0.7 ? 15000 : 30000; // 越满预算越紧

        for (const node of this.log().nodes()) {
            const content = node.message.content;
            if (!Array.isArray(content)) continue;
            let changed = false;
            const next = content.map((block) => {
                const b = block as Anthropic.ToolResultBlockParam;
                if (b.type === "tool_result" && typeof b.content === "string" && b.content.length > budget) {
                    changed = true;
                    const keepEach = Math.floor((budget - 80) / 2); // 减 80：给截断提示文案留位
                    return {
                        ...b,
                        content: b.content.slice(0, keepEach) +
                            `\n\n[... budgeted: ${b.content.length - keepEach * 2} chars truncated ...]\n\n` +
                            b.content.slice(-keepEach),
                    };
                }
                return block;
            });
            if (changed) this.appendReplace(node, next);
        }
    }

    // ── T2 snip：同文件旧读去重 + 只保最近 N 条，被剪的整个 tool_result 换
    //    SNIP_PLACEHOLDER。双门控是本层灵魂：缓存热且 utilization 未越覆盖
    //    线 → 忍住。剪谁由工具元数据（snippable）判。
    private snipStaleResults(measurement?: TokenMeasurement): void {
        const utilization = this.utilization(measurement);
        const cacheHot = this.lastApiCallTime > 0 && (Date.now() - this.lastApiCallTime) < MICROCOMPACT_IDLE_MS;
        if (cacheHot && utilization < SNIP_HOT_OVERRIDE) return;
        if (utilization < SNIP_THRESHOLD) return;

        const tools = this.ctx.get<ToolsService>("tools");
        const log = this.log();
        const nodes = log.nodes();
        const messages = nodes.map((n) => n.message);

        // 收集所有可剪结果（已剪过的 placeholder 不再收），带定位与反查元数据
        const results: { node: FoldedNode; blockIdx: number; toolName: string; filePath?: string }[] = [];
        for (const node of nodes) {
            const content = node.message.content;
            if (node.message.role !== "user" || !Array.isArray(content)) continue;
            content.forEach((block, blockIdx) => {
                const b = block as Anthropic.ToolResultBlockParam;
                if (b.type === "tool_result" && typeof b.content === "string" && b.content !== SNIP_PLACEHOLDER) {
                    const toolInfo = this.findToolUseById(messages, b.tool_use_id);
                    if (toolInfo && tools?.get(toolInfo.name)?.snippable) {
                        results.push({ node, blockIdx, toolName: toolInfo.name, filePath: toolInfo.input?.file_path });
                    }
                }
            });
        }

        if (results.length <= KEEP_RECENT_RESULTS) return;

        // 两个剪枝下标集合，最后按受影响节点分组换血（别边遍历边改）
        const toSnip = new Set<{ node: FoldedNode; blockIdx: number }>();
        const seenFiles = new Map<string, number[]>(); // file_path → 出现下标

        for (let i = 0; i < results.length; i++) {
            const r = results[i];
            if (r.toolName === "read_file" && r.filePath) {
                const existing = seenFiles.get(r.filePath) || [];
                existing.push(i);
                seenFiles.set(r.filePath, existing);
            }
        }
        // ① 同文件旧读：同一 file_path 只留最后一次
        for (const indices of seenFiles.values()) {
            if (indices.length > 1) {
                for (let j = 0; j < indices.length - 1; j++) toSnip.add(results[indices[j]]);
            }
        }
        // ② 保最近：最老的 results.length - KEEP_RECENT_RESULTS 条剪掉
        const snipBefore = results.length - KEEP_RECENT_RESULTS;
        for (let i = 0; i < snipBefore; i++) toSnip.add(results[i]);

        const byNode = new Map<FoldedNode, Set<number>>();
        for (const r of toSnip) {
            const set = byNode.get(r.node) ?? new Set<number>();
            set.add(r.blockIdx);
            byNode.set(r.node, set);
        }
        for (const [node, blocks] of byNode) {
            const next = (node.message.content as Anthropic.ToolResultBlockParam[]).map((b, i) =>
                blocks.has(i) ? { ...b, content: SNIP_PLACEHOLDER } : b,
            );
            this.appendReplace(node, next);
        }
    }

    // ── T3 microcompact：缓存已冷才允许的"大扫除"——所有 tool_result 只保
    //    最近 KEEP_RECENT_RESULTS 条，其余换成 "[Old result cleared]"。
    private microcompact(): void {
        if (!this.lastApiCallTime || (Date.now() - this.lastApiCallTime) < MICROCOMPACT_IDLE_MS) return;

        const nodes = this.log().nodes();
        const allResults: { node: FoldedNode; blockIdx: number }[] = [];
        for (const node of nodes) {
            const content = node.message.content;
            if (node.message.role !== "user" || !Array.isArray(content)) continue;
            content.forEach((block, blockIdx) => {
                const b = block as Anthropic.ToolResultBlockParam;
                if (b.type === "tool_result" && typeof b.content === "string" &&
                    b.content !== SNIP_PLACEHOLDER && b.content !== "[Old result cleared]") {
                    allResults.push({ node, blockIdx });
                }
            });
        }

        const clearCount = allResults.length - KEEP_RECENT_RESULTS;
        if (clearCount <= 0) return;
        const byNode = new Map<FoldedNode, Set<number>>();
        for (let i = 0; i < clearCount && i < allResults.length; i++) {
            const set = byNode.get(allResults[i].node) ?? new Set<number>();
            set.add(allResults[i].blockIdx);
            byNode.set(allResults[i].node, set);
        }
        for (const [node, blocks] of byNode) {
            const next = (node.message.content as Anthropic.ToolResultBlockParam[]).map((b, i) =>
                blocks.has(i) ? { ...b, content: "[Old result cleared]" } : b,
            );
            this.appendReplace(node, next);
        }
    }

    /**
     * T4：唯一花 API 的层——bracket 事务。区间选择（保留尾+切边配对）→
     * start 锁 → warm-prefix 摘要 → stability → shrink 校验 → summary 记录
     * → history/replace 区间换血 → end。任何失败落 end{error}（日志可考）。
     */
    async compact(): Promise<boolean> {
        const log = this.log();
        const meter = this.meter;
        const nodes = log.nodes();
        if (nodes.length < 4) return false; // 太短的对话不值得摘要
        const measurement = meter.measure();
        const surfaceTokens = measurement.nodes.reduce((s, n) => s + n.tokens, 0);

        let retainTokens = Math.round(this.effectiveWindow * RETAIN_RATIO);
        // 估计失真保护：投影 heuristic 总价不够保留尾预算（usage 锚与启发式
        // 严重背离，如短文本+大注入场景）——退化全区间压缩（dsh overflow 路径
        // selectCompactableRange(...,0) 同思想）
        if (surfaceTokens <= retainTokens) retainTokens = 0;

        const range = selectCompactableRange(nodes, measurement.nodes, retainTokens);
        if (!range) return false;
        if (hasUnmatchedCompactionStart(log)) return false; // durable 锁：压缩进行中

        const compactionId = randomUUID();
        log.append({ type: "compaction/start", compactionId });
        try {
            const regionNodes = nodes.slice(range.startIdx, range.endIdx + 1);
            const shadowedSeqs = regionNodes.map((n) => n.seq);
            const shadowedRange = { start: shadowedSeqs[0], end: shadowedSeqs[shadowedSeqs.length - 1] };
            const shadowedTokenCount = measurement.nodes
                .slice(range.startIdx, range.endIdx + 1)
                .reduce((s, n) => s + n.tokens, 0);
            const regionMessages: Anthropic.MessageParam[] =
                JSON.parse(JSON.stringify(regionNodes.map((n) => n.message)));

            const summaryText = await this.summarizeWarmPrefix(regionMessages);

            // stability：摘要期间投影未变（异步唤醒/插话场景的守门）
            assertSurfaceStable(measurement, meter.measure());

            const framed = frameSummary(summaryText);
            const framedTokens = estimateMessage({ role: "user", content: framed });
            // shrink 校验：换血必降压力，否则这次压缩没意义
            if (framedTokens >= shadowedTokenCount) {
                throw new Error(
                    `summary is not smaller than the shadowed content (${framedTokens} estimated framed tokens >= ${shadowedTokenCount})`,
                );
            }

            log.append({
                type: "compaction/summary",
                compactionId,
                summary: summaryText,
                shadowedRange,
                shadowedTokenCount,
            });
            log.append({ type: "history/replace", ...shadowedRange, content: framed, reason: "compact" });
            log.append({ type: "compaction/end", compactionId });
            // 旧锚的 delta 基线已失真——回落纯估计，下次真实调用重新锚定
            meter.invalidateAnchor();
            return true;
        } catch (e) {
            log.append({
                type: "compaction/end",
                compactionId,
                error: e instanceof Error ? e.message : String(e),
            });
            return false;
        }
    }

    /**
     * warm-prefix 摘要（dsh summarizeWithLlm 思想）：会话自己的 system 块 +
     * 主循环同款 tools + 区域消息，指令作最后一条 user 消息——请求是真前缀，
     * 复用 KV 缓存而非失效。区域消息未经 forModel 过滤（异源 thinking 保留
     * 进摘要请求：同模型摘要调用下无害；已知偏差）。
     */
    private async summarizeWarmPrefix(regionMessages: Anthropic.MessageParam[]): Promise<string> {
        const { system } = this.log().derive();
        const mcp = this.ctx.get<McpBridge>("mcp");
        const tools = [...getActiveToolDefinitions(), ...(mcp?.listToolDefinitions() ?? [])];
        const llm = this.ctx.get<LlmRuntime>("llm");
        if (!llm) throw new Error("compaction: no llm runtime");
        const { text } = await llm.sideCall({
            model: MODEL,
            maxTokens: 4096,
            system,
            tools,
            messages: [
                ...regionMessages,
                { role: "user", content: [{ type: "text", text: COMPACTION_INSTRUCTION }] },
            ],
            purpose: "compaction-summary",
        });
        const summary = (text || "").trim();
        if (!summary) throw new Error("compaction: summarization produced no text content");
        return summary;
    }

    private appendReplace(node: FoldedNode, content: string | Anthropic.ContentBlockParam[]): void {
        this.log().append({ type: "message/replace", target: node.seq, content: JSON.parse(JSON.stringify(content)) });
    }

    /** 机械反查：tool_use_id → { name, input }。给 T2 判"这条结果出自哪个工具"用。 */
    private findToolUseById(messages: Anthropic.MessageParam[], toolUseId: string): { name: string; input: any } | null {
        for (const msg of messages) {
            if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
            for (const block of msg.content as any[]) {
                if (block.type === "tool_use" && block.id === toolUseId) {
                    return { name: block.name, input: block.input };
                }
            }
        }
        return null;
    }
}

export const compactionPlugin = {
    name: "compaction",
    inject: ["session-log", "llm"],
    apply(ctx: Context) {
        new TokenMeterService(ctx, "token-meter");
        new CompactionService(ctx, "compaction");
    },
};

declare module "../core/context.js" {
    interface Context {
        compaction?: CompactionService;
    }
}

// purpose 注册（声明合并）：本服务的辅助请求用途——T4 摘要。
declare module "../llm/llm.js" {
    interface LlmRequestPurposeMap {
        "compaction-summary": never;
    }
}
