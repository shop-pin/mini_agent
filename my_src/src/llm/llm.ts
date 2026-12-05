// services/llm.ts——LLM 适配 seam。
// 参照物：deepseek-harness-master/packages/llm/llm/src/{index,types,assembler}.ts、
// llm-deepseek/src/adapter.ts。
//
// 世界观：agent 不认识任何 SDK。它说 StreamChunk 方言，把请求交给 ctx.llm 按
// 路由分发——换后端 = 注册另一个适配器（plugins/adapter-echo.ts 二十行验证）。
//
// mini 的中立面只在**响应侧**：请求保持 Anthropic 线格式（mock 断言与请求体
// 等价验收都锚它）。真 dsh 连请求词汇表都中立（translate/serialize 双向翻译）
// ——有意差异。usage 四计数：input/output/cacheRead/cacheCreation。

import type Anthropic from "@anthropic-ai/sdk";
import { Service } from "../core/service.js";
import type { Context } from "../core/context.js";
import type { TokenUsage } from "../session/session-log.js";

/** 流式词汇表（中立面的全部）。block-start 携带 tool_use 的 id/name——聚合器
 *  建块必需，词汇表为必要信息让路。 */

/** 默认模型 id（memory 插件的 selector 旁调同源取用）。 */
export const MODEL = process.env.ANTHROPIC_MODEL_ID || "glm-4.7-flash";

export type StreamChunk =
    | { t: "text-delta"; text: string }
    | { t: "tool-call-delta"; partialJson: string }
    | { t: "block-start"; kind: "text" | "tool"; id?: string; name?: string }
    | { t: "block-end" }
    | { t: "usage"; usage: TokenUsage }
    | { t: "finish"; reason: string };

/** 辅助请求 purpose（dsh LlmRequestPurposeMap 同款声明合并）：生产方包各自
 *  declare 自己的 purpose（auto-classifier / compaction-summary / goal-evaluator /
 *  memory-recall）；普通主循环请求不带。mini 不映射线格式——派发前剥除，
 *  它是调用侧契约（compiler 逼每个旁路调用者声明来路），不是传输元数据。 */
export interface LlmRequestPurposeMap {}
export type LlmRequestPurpose = Extract<keyof LlmRequestPurposeMap, string>;

/** 请求侧（Anthropic 线格式直通）：sideCall 类调用 system 是字符串、主循环是
 *  块数组——SDK 两种都收，各自字节形态原样上线路。 */
export interface NormalizedRequest {
    /** 适配器路由，缺省 "anthropic"。 */
    route?: string;
    model: string;
    maxTokens: number;
    system: string | Anthropic.TextBlockParam[];
    tools?: Anthropic.Tool[];
    messages: Anthropic.MessageParam[];
    temperature?: number;
    /** 辅助请求的用途声明（仅 sideCall 强制；派发前剥除，不上线）。 */
    purpose?: LlmRequestPurpose;
}

/** 剥 purpose——适配器与 mock 记录面只看线格式字段（请求字节零扰动）。 */
function stripPurpose(req: NormalizedRequest): NormalizedRequest {
    if (req.purpose === undefined) return req;
    const { purpose: _purpose, ...wire } = req;
    return wire;
}

/** 全 deferred/全 when 排除后的锚定占位（dsh llm-pi-ai 同名常量移植）。
 *  tools 数组为空是退化态：请求仍要良构，模型视角下 tools 通道不该凭空消失
 *  ——锚一个"never call"的激活声明，工具回来时经正常广告线翻转。 */
export const ANTHROPIC_TOOL_PLACEHOLDER: Anthropic.Tool = {
    name: "DeferredToolPlaceholder",
    description: "Reserved placeholder that keeps deferred tool loading active; never call this tool.",
    input_schema: { type: "object", properties: {} },
};

/** 一次模型调用的结算：content 块数组 + usage 四计数 + finishReason。 */
export interface Settlement {
    content: Anthropic.ContentBlockParam[];
    usage: TokenUsage;
    finishReason: string;
    /** 残缺 tool_use 降级记录：块收尾 JSON 解析失败（步输出撞 max_tokens 被截断、
     *  或上游流残缺）时跳块不炸流，主循环据此出告警。 */
    droppedToolUses?: { name: string; reason: string }[];
}

/** 旁路调用的结果（全部消费方都只要文本）。 */
export interface SideResult {
    text: string;
    usage: TokenUsage;
}

export interface LlmAdapter {
    stream(req: NormalizedRequest, signal?: AbortSignal): AsyncIterable<StreamChunk>;
    /** 可选非流式旁路：anthropic 覆写以保住 side call 的线格式（mock 断言锚了
     *  stream:false）；未覆写的适配器由 runtime 用流聚合兜底——sideCall 语义上
     *  可从 stream 推导，这正是接缝存在的证明。 */
    sideCall?(req: NormalizedRequest, signal?: AbortSignal): Promise<SideResult>;
}

export class LlmRuntime extends Service {
    private adapters = new Map<string, LlmAdapter>();

    /** 缺省路由（env 换后端的唯一开关，旁路插件同源取用）。 */
    get defaultRoute(): string {
        return process.env.MINI_AGENT_LLM_ROUTE || "anthropic";
    }

    registerAdapter(route: string, adapter: LlmAdapter): () => void {
        if (this.adapters.has(route)) {
            throw new Error(`[mini-cordis] llm route "${route}" already registered`);
        }
        this.adapters.set(route, adapter);
        let active = true;
        return () => {
            if (!active) return;
            active = false;
            this.adapters.delete(route);
        };
    }

    hasRoute(route: string): boolean {
        return this.adapters.has(route);
    }

    /** 按路由分发；llm/stream 瀑布挂点（监听器可换实现）。 */
    stream(req: NormalizedRequest, signal?: AbortSignal): AsyncIterable<StreamChunk> {
        const adapter = this.adapters.get(req.route ?? "anthropic");
        if (!adapter) {
            throw new Error(`[mini-cordis] no llm adapter registered for route "${req.route ?? "anthropic"}"`);
        }
        const wire = stripPurpose(req);
        // 空 tools 数组 → 占位锚定（注入在瀑布前——mock 整录、真实适配器、
        // llm/stream 监听器看到的是同一份线格式）
        const anchored = wire.tools && wire.tools.length === 0
            ? { ...wire, tools: [ANTHROPIC_TOOL_PLACEHOLDER] }
            : wire;
        return this.ctx.waterfall("llm/stream", { req: anchored }, () => adapter.stream(anchored, signal));
    }

    /** 旁路便利层：T4 摘要 / memory selector / goal 评估器 / auto 分类器共用。
     *  purpose 强制声明（编译器逼来路显式化——辅助请求防漂移）。 */
    async sideCall(req: NormalizedRequest & { purpose: LlmRequestPurpose }, signal?: AbortSignal): Promise<SideResult> {
        const adapter = this.adapters.get(req.route ?? "anthropic");
        if (!adapter) {
            throw new Error(`[mini-cordis] no llm adapter registered for route "${req.route ?? "anthropic"}"`);
        }
        if (adapter.sideCall) return adapter.sideCall(stripPurpose(req), signal);
        const settlement = await assembleStream(this.stream(req, signal));
        return {
            text: settlement.content
                .filter((b): b is Anthropic.TextBlock => b.type === "text")
                .map((b) => b.text).join(""),
            usage: settlement.usage,
        };
    }
}

/** 聚合器（dsh assembler.ts 的 mini 版）：chunk 流 → 结算。onText 挂 text-delta
 *  （主循环的流式打印口）。工具入参在 block-end 时 JSON.parse——空串视作 {}
 *  （无参工具的合法形态，finalMessage 同义）。 */
export async function assembleStream(
    chunks: AsyncIterable<StreamChunk>,
    onText?: (text: string) => void,
): Promise<Settlement> {
    const content: Anthropic.ContentBlockParam[] = [];
    const dropped: NonNullable<Settlement["droppedToolUses"]> = [];
    let usage: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
    let finishReason = "";
    let current: { kind: "text"; text: string } | { kind: "tool"; id: string; name: string; json: string } | null = null;
    for await (const chunk of chunks) {
        switch (chunk.t) {
            case "block-start":
                current = chunk.kind === "text"
                    ? { kind: "text", text: "" }
                    : { kind: "tool", id: chunk.id ?? "", name: chunk.name ?? "", json: "" };
                break;
            case "text-delta":
                if (current?.kind === "text") current.text += chunk.text;
                onText?.(chunk.text);
                break;
            case "tool-call-delta":
                if (current?.kind === "tool") current.json += chunk.partialJson;
                break;
            case "block-end":
                if (current?.kind === "text") {
                    content.push({ type: "text", text: current.text });
                } else if (current?.kind === "tool") {
                    const json = current.json.trim();
                    try {
                        content.push({
                            type: "tool_use",
                            id: current.id,
                            name: current.name,
                            input: json ? JSON.parse(json) : {},
                        } as Anthropic.ContentBlockParam);
                    } catch (e) {
                        // max_tokens 撞限时 API 把半截 tool_use 直接 content_block_stop
                        // 关掉（partial_json 残缺）——
                        // 炸流即整 turn 死亡（无人值守不可接受）；跳块记账，主循环
                        // 对 finishReason 出告警，turn 照常收敛。
                        dropped.push({ name: current.name, reason: e instanceof Error ? e.message : String(e) });
                    }
                }
                current = null;
                break;
            case "usage":
                usage = chunk.usage;
                break;
            case "finish":
                finishReason = chunk.reason;
                break;
        }
    }
    return {
        content,
        usage,
        finishReason,
        ...(dropped.length > 0 ? { droppedToolUses: dropped } : {}),
    };
}

declare module "../core/context.js" {
    interface Context {
        llm?: LlmRuntime;
    }
}

declare module "../core/events.js" {
    interface Events {
        /** 模型调用分发口：监听器可换流实现（重试/遥测/路由改写的挂点）。 */
        "llm/stream"(payload: { req: NormalizedRequest }, next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk>;
    }
}
