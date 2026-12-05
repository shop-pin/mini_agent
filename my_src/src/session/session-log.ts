// services/session-log.ts——会话事件日志。
// 参照物：deepseek-harness-master/packages/core/session/src/index.ts 的 derive 段
// 与 surface.ts。
//
// 世界观：会话 = 事件日志。model-visible ⟺ logged——请求参数是日志的投影，
// 不是平行记账的另一份状态。
//
// mini 的边界（与 dsh 的有意差异）：
//   - 请求体是日志投影：压缩层 T1–T4 的改写以 message/replace、
//     history/truncate 事件追加进日志，derive 在 user/tool_result 事件 →
//     MessageParam 的映射处应用它们
//   - tool/call 与 tool/result 是注记事件（derive 不消费）：线格式已完整保存在
//     user/assistant 事件里，注记供压缩按块定位改写与主循环事件使用。
//     真 dsh 从 tool 事件重组消息（surface.ts），mini 双记——有意差异
//   - system/message 的 content 是 JSON 编码的 system 块数组（含 cache_control），
//     而非裸文本——derive 只取最新一条，解析后与请求体逐字节等价
//   - turn/step 两级词汇对齐 dsh（turn/start { turn } 每真 turn 一次 +
//     step/start|step/end { turn, step } 每圈一对）；保留偏差：turn/end 的
//     结束原因字段名沿用 `reason: string`（dsh 为 `kind`，值是结构化对象）
//   - turn/end 也带 `turn`（dsh types.ts:318 同形）；`turn` 在 turn/start|turn/end
//     上是可选字段——TW-1 前的旧账本 turn/start 无 payload、无 step 事件，
//     读侧（编号基线扫描 / 崩溃修复 / UI 折叠）一律容错；reason 词汇表 =
//     end-turn / blocked / budget / aborted / persist-failed / concluded /
//     error（runDriver 异常收敛）/ interrupted（仅崩溃修复合成，live 永不写）；
//     `error?` 为 dsh reason.error 的字符串版（仅 persist-failed / error 携带）

import type Anthropic from "@anthropic-ai/sdk";
import { Service } from "../core/service.js";

export interface TokenUsage {
    input: number;
    output: number;
    cacheRead: number;
    cacheCreation: number;
}

export type SessionEvent =
    | { type: "system/message"; content: string; cacheBreakpoint?: boolean }
    | { type: "user/message"; content: string | Anthropic.ContentBlockParam[] }
    | { type: "assistant/message"; content: Anthropic.ContentBlockParam[]; usage?: TokenUsage; source?: string }
    | { type: "tool/call"; id: string; name: string; input: Record<string, any> }
    | { type: "tool/result"; callId: string; content: string; isError?: boolean }
    /** turn 边界注记（derive 不消费）：turn/start 在 runOneTurn 入口（pre-step
     *  门卫之前，blocked turn 也有 start...end 且零 step）；step/start|step/end
     *  每圈一对（step 号每 turn 从 1 起）。不变式：turn/end 之前不得有开着的 step。 */
    | { type: "turn/start"; turn?: number }
    | { type: "turn/end"; turn?: number; reason: string; error?: string }
    | { type: "step/start"; turn: number; step: number }
    | { type: "step/end"; turn: number; step: number }
    | { type: "meta/note"; key: string; value: unknown }
    /** 投影 replace：按 events 下标（seq）定位一条消息事件，整条 content 换血。
     *  链式——后续 replace 看到的是前一 replace 之后的投影
     *  （T1 截断后 T2 在截断结果上判剪）。 */
    | { type: "message/replace"; target: number; content: string | Anthropic.ContentBlockParam[] }
    /** T4 重建——投影清空，其后的消息事件从零累积（日志本体只增不改）。 */
    | { type: "history/truncate"; reason: string }
    /** bracket 事务三件套（dsh compaction/start|summary|end 对齐）：start 是
     *  durable 锁（未配对的 start 在场 = 压缩进行中，二次压缩拒入）；summary 是
     *  摘要记录（含被换血区域与定价）；end 收口（error 在场 = 失败也落盘）。 */
    | { type: "compaction/start"; compactionId: string }
    | {
        type: "compaction/summary"; compactionId: string; summary: string;
        shadowedRange: { start: number; end: number }; shadowedTokenCount: number;
        usage?: TokenUsage;
    }
    | { type: "compaction/end"; compactionId: string; error?: string }
    /** 区间换血：[start..end] 事件下标的投影区间替换为单条 checkpoint 消息。
     *  replacement 节点继承本事件自身下标（append-only 稳定身份）；端点在当前
     *  投影中找不到（truncate/replace 后指向旧世界）防御性跳过。 */
    | { type: "history/replace"; start: number; end: number; content: string | Anthropic.ContentBlockParam[]; reason: string }
    /** Inbox 持久化三件套（dsh ReactLoopInbox 队列投影 + claim 恢复的
     *  mini 简化版）：append = 入队；take =
     *  认领定局（delivered=false = pre-step 拒绝，"认领即所有权"不回队不进消息）；
     *  clear = 显式清空（SIGINT 契约：打断后的下一条输入获得干净上下文）。
     *  三者都是注记（derive 不消费）；resume 沿事件流重建队列，崩溃时未定局
     *  的条目按原文本重投（at-least-once）。 */
    | { type: "inbox/append"; target: "next-turn" | "next-step"; text: string }
    | {
        type: "inbox/take"; boundary: "turn" | "step";
        items: { target: "next-turn" | "next-step"; text: string }[];
        delivered: boolean;
    }
    | { type: "inbox/clear" };

/** 折叠节点：seq = 事件在 events 数组中的下标（append-only 下的稳定身份）。 */
export interface FoldedNode {
    seq: number;
    message: Anthropic.MessageParam;
    /** 生产该 assistant 消息的模型（pi-ai 重放规则的 mini 版：异源 thinking 省略的判据）。 */
    source?: string;
}

/** durable checkpoint 失败：会话日志未确认耐久落盘（dsh session-checkpoint-policy
 *  语义——fail-closed，checkpoint 策略抛出后下游 adapter/工具体/step 不进入；
 *  agent 层捕获后整 turn 收敛，不带病继续：resume 正确性高于单 turn 存活）。 */
export class PersistError extends Error {
    constructor(message: string, public readonly reason: unknown) {
        super(message);
        this.name = "PersistError";
    }
}

/** 连续 user 合并（投影层）：字符串拼进字符串（\n\n 分隔）；批次宿主追加
 *  text 块。 */
function mergeUserContent(
    prev: string | Anthropic.ContentBlockParam[],
    add: string | Anthropic.ContentBlockParam[],
): string | Anthropic.ContentBlockParam[] {
    if (typeof prev === "string" && typeof add === "string") {
        return prev ? `${prev}\n\n${add}` : add;
    }
    const blocks = (Array.isArray(prev)
        ? prev.slice()
        : prev ? [{ type: "text", text: prev }] : []) as Anthropic.ContentBlockParam[];
    if (typeof add === "string") {
        blocks.push({ type: "text", text: add });
    } else {
        blocks.push(...add);
    }
    return blocks;
}

export class SessionLog extends Service {
    private log: SessionEvent[] = [];
    // 持久化订阅——onAppend 拿到的是原始事件（append 纯追加；合并/压缩
    // 都在投影层，重放同一事件流必得同一视图，JSONL 因此可以存原始流）
    private appendListeners: Array<(evt: SessionEvent) => void> = [];
    private clearListeners: Array<() => void> = [];
    // durable checkpoint：持久化插件登记的耐久化实现（fsync 门）与逐事件
    // 写失败的暂存（append 路径不抛——内存日志仍是真相；失败推迟到下一个
    // checkpoint 边界 fail-closed）。
    private flushImpl: (() => void) | null = null;
    private pendingWriteError: unknown = null;

    get events(): readonly SessionEvent[] {
        return this.log;
    }

    onAppend(fn: (evt: SessionEvent) => void): () => void {
        this.appendListeners.push(fn);
        let active = true;
        return () => {
            if (!active) return;
            active = false;
            this.appendListeners = this.appendListeners.filter((f) => f !== fn);
        };
    }

    onClear(fn: () => void): () => void {
        this.clearListeners.push(fn);
        let active = true;
        return () => {
            if (!active) return;
            active = false;
            this.clearListeners = this.clearListeners.filter((f) => f !== fn);
        };
    }

    /**
     * 追加事件——纯追加，不做任何合并。连续 user 的合并语义在投影层
     * （fold：注记事件隔在中间也算相邻）；
     * 在 append 合并则要回改已落盘的事件，重放即发散——日志即真相的红线。
     */
    append(evt: SessionEvent): void {
        for (const fn of [...this.appendListeners]) fn(evt);
        this.log.push(evt);
    }

    /** 持久化插件登记耐久化实现（fsync 门）；卸载时传 null。未挂载 = flush no-op。 */
    setFlusher(fn: (() => void) | null): void {
        this.flushImpl = fn;
    }

    /** 逐事件写失败的登记口（持久化插件调用）。不在 append 路径抛错——
     *  日志即真相，内存侧继续；代价在下一个 checkpoint 边界结清。 */
    noteWriteError(error: unknown): void {
        this.pendingWriteError = error;
    }

    /**
     * durable checkpoint（dsh session-checkpoint-policy 语义）：等会话日志
     * 耐久落盘，失败抛 PersistError——模型请求 / 顶层工具 / step 边界前由
     * checkpoint 策略调用，抛错即下游边界不进入（fail-closed）。
     */
    flush(): void {
        if (this.pendingWriteError !== null) {
            const error = this.pendingWriteError;
            this.pendingWriteError = null;
            throw new PersistError("session log write failed", error);
        }
        if (!this.flushImpl) return;
        try {
            this.flushImpl();
        } catch (e) {
            throw new PersistError("session log fsync failed", e);
        }
    }

    /** 最近一条 system 事件的编码内容（对比去重用），没有则 undefined。 */
    peekLastSystem(): string | undefined {
        for (let i = this.log.length - 1; i >= 0; i--) {
            const evt = this.log[i];
            if (evt.type === "system/message") return evt.content;
        }
        return undefined;
    }

    /**
     * 纯投影（请求组装的来源）：事件流 → 请求参数。同一事件流重放任意次
     * 结果一致；返回深拷贝，调用方改写不影响日志。只取最新一条 system；注记
     * （tool/turn/meta）不进请求；**message/replace 链式换血、history/truncate
     * 清空重建**——压缩自此只追加事件，日志本体只增不改。
     *
     * `forModel`（pi-ai 重放规则 mini 版）：assistant 事件带 source（生产模型）
     * 时，异源 thinking 块省略（换模型重放，thinking 是上一个模型的推理痕迹，
     * 对新模型既无效也危险）；整条皆异源 thinking 的消息整体省略。无 source
     * 的历史事件（旧会话）无法判源，保守保留。
     */
    derive(opts?: { forModel?: string }): { system: Anthropic.TextBlockParam[]; messages: Anthropic.MessageParam[] } {
        const { system, nodes } = this.fold();
        const forModel = opts?.forModel;
        const projected = forModel === undefined
            ? nodes
            : nodes.flatMap((node) => {
                if (node.source === undefined || node.source === forModel) return [node];
                if (!Array.isArray(node.message.content)) return [node];
                const kept = (node.message.content as Anthropic.ContentBlockParam[])
                    .filter((b) => b.type !== "thinking" && b.type !== "redacted_thinking");
                if (kept.length === 0) return []; // 整条皆异源 thinking → 整条省略
                return [{ seq: node.seq, message: { ...node.message, content: kept }, source: node.source }];
            });
        return { system, messages: projected.map((n) => n.message) };
    }

    /** 折叠中间态：带 seq 的消息节点——压缩层定位与换血的接口。 */
    nodes(): FoldedNode[] {
        return this.fold().nodes;
    }

    private fold(): { system: Anthropic.TextBlockParam[]; nodes: FoldedNode[] } {
        let system: Anthropic.TextBlockParam[] = [];
        const nodes: FoldedNode[] = [];
        const bySeq = new Map<number, FoldedNode>();
        this.log.forEach((evt, seq) => {
            switch (evt.type) {
                case "system/message":
                    try {
                        system = JSON.parse(evt.content);
                    } catch { /* 防御：坏编码不炸投影 */ }
                    break;
                case "user/message":
                case "assistant/message": {
                    // 连续 user 的合并在投影层做：注记事件（turn/* 等）隔开的
                    // user/message 也算相邻，合并语义以消息视图为准
                    // （防 roles-must-alternate 400）。节点身份
                    // （seq）保持创建事件的序号，replace 定位不受影响。
                    if (evt.type === "user/message") {
                        const lastNode = nodes[nodes.length - 1];
                        if (lastNode && lastNode.message.role === "user") {
                            lastNode.message = {
                                ...lastNode.message,
                                content: mergeUserContent(lastNode.message.content, clone(evt.content)),
                            } as Anthropic.MessageParam;
                            break;
                        }
                    }
                    const node: FoldedNode = {
                        seq,
                        message: { role: evt.type === "user/message" ? "user" : "assistant", content: clone(evt.content) } as Anthropic.MessageParam,
                        ...(evt.type === "assistant/message" && evt.source !== undefined ? { source: evt.source } : {}),
                    };
                    nodes.push(node);
                    bySeq.set(seq, node);
                    break;
                }
                case "message/replace": {
                    // 未知 target（truncate 之后指向旧世界）防御性跳过
                    const node = bySeq.get(evt.target);
                    if (node) {
                        node.message = { ...node.message, content: clone(evt.content) } as Anthropic.MessageParam;
                    }
                    break;
                }
                case "history/truncate":
                    nodes.length = 0;
                    bySeq.clear();
                    break;
                case "history/replace": {
                    const startIdx = nodes.findIndex((n) => n.seq === evt.start);
                    const endIdx = nodes.findIndex((n) => n.seq === evt.end);
                    if (startIdx !== -1 && endIdx !== -1 && startIdx <= endIdx) {
                        const replacement: FoldedNode = {
                            seq,
                            message: { role: "user", content: clone(evt.content) },
                        };
                        nodes.splice(startIdx, endIdx - startIdx + 1, replacement);
                        for (let s = evt.start; s <= evt.end; s++) bySeq.delete(s);
                        bySeq.set(seq, replacement);
                    }
                    break;
                }
                default:
                    break; // tool/call | tool/result | turn/* | step/* | meta/note：注记
            }
        });
        return { system, nodes };
    }

    /** 回放：消息数组 → 事件流（session 恢复路径）。usage 不可考，不带。 */
    load(messages: Anthropic.MessageParam[]): void {
        this.log = [];
        for (const msg of messages) {
            if (msg.role === "user") {
                this.append({ type: "user/message", content: clone(msg.content) as Anthropic.ContentBlockParam[] });
            } else if (msg.role === "assistant") {
                this.append({
                    type: "assistant/message",
                    content: clone(msg.content) as Anthropic.ContentBlockParam[],
                });
            }
        }
    }

    /** 截断（clearHistory 路径）。 */
    clear(): void {
        for (const fn of [...this.clearListeners]) fn();
        this.log = [];
    }
}

function clone<T>(value: T): T {
    return value === undefined ? value : JSON.parse(JSON.stringify(value));
}

declare module "../core/context.js" {
    interface Context {
        "session-log"?: SessionLog;
    }
}
