// compaction/token-meter.ts——单一重放感知 token meter（dsh token-meter
// 服务思想的 mini 版）。压缩全链的唯一计价口径：T1–T3 触发线、T4 触发门、
// 保留尾预算、shrink 校验全读同一个 measure()——dsh 设计的本意就是决策同源。
//
// mini 简化（已知偏差）：
//   - 无投影推进/O(1) 缓存：每次 measure 全量扫 nodes()（调用频率 = 每 step
//     少数几次，O(surface) 可接受；dsh 有 sessionProjections 基础设施，mini 无）
//   - 锚定协议同 dsh：最近一次成功调用的 usage 总额作 baseline，但仅当
//     usage ≥ 锚定时刻全 heuristic 锚价才采信（混合口径防低估）；否则纯估计
//   - 压缩换血后锚作废（invalidateAnchor）——dsh 靠 replaceGeneration 判 staleness，
//     mini 以显式失效等价

import type Anthropic from "@anthropic-ai/sdk";
import { Service } from "../core/service.js";
import type { SessionLog, TokenUsage } from "../session/session-log.js";
import { estimateMessage, estimateTools } from "./estimate.js";

export interface TokenSurfaceNode {
    /** 事件下标（FoldedNode.seq，append-only 稳定身份）。 */
    seq: number;
    /** 该节点投影消息的启发式价。 */
    tokens: number;
}

export interface TokenMeasurement {
    /** 当前请求压力估计（非负）。 */
    totalTokens: number;
    baseline:
        | { kind: "none"; tokens: 0 }
        | { kind: "estimated"; tokens: number }
        | { kind: "usage"; tokens: number };
    /** 当前 surface 总价相对锚定时刻的带符号增量。 */
    surfaceDeltaTokens: number;
    /** 当前投影节点按序定价（区间选择与 stability 检查的原料）。 */
    nodes: TokenSurfaceNode[];
}

interface UsageAnchor {
    /** 锚定时刻的真实路由用量总额（input+cacheRead+cacheCreation+output）。 */
    usageTokens: number;
    /** 锚定时刻的全 heuristic 锚价（surface 总价 + tools 价）——usage 采信下限。 */
    anchorHeuristicTokens: number;
    /** 锚定时刻的 surface 总价（delta 的比较基线）。 */
    anchorSurfaceTokens: number;
}

export class TokenMeterService extends Service {
    private anchor: UsageAnchor | null = null;
    private toolsTokens = 0;

    private log(): SessionLog {
        return this.ctx.require<SessionLog>("session-log");
    }

    /**
     * 每次成功 API 调用结算后记账（agent 循环调用）。此刻 surface 尚不含本条
     * assistant 输出——usage.output 计入 baseline、输出本体作为后续 delta 计入，
     * 与 dsh"锚 = assistant 前 surface"的协议同构。
     */
    noteUsage(usage: TokenUsage, tools: Anthropic.Tool[]): void {
        const nodes = this.priceSurface();
        const surfaceTokens = nodes.reduce((sum, n) => sum + n.tokens, 0);
        this.toolsTokens = estimateTools(tools);
        this.anchor = {
            usageTokens: usage.input + usage.cacheRead + usage.cacheCreation + usage.output,
            anchorHeuristicTokens: this.toolsTokens + surfaceTokens,
            anchorSurfaceTokens: surfaceTokens,
        };
    }

    /** 压缩换血后调用：旧锚的 delta 基线已失真，回落纯估计直到下次记账。 */
    invalidateAnchor(): void {
        this.anchor = null;
    }

    /**
     * 量当前请求压力与逐节点定价。
     *  - 有锚且 usage 可采信：baseline=usage，total = usage + (当前价 - 锚面价)
     *  - 有锚但 usage 低于 heuristic 锚价（保守防低估）：baseline=estimated，
     *    total = heuristic 锚价 + delta
     *  - 无锚：total = tools 价 + 当前 surface 总价（"estimated"，无 delta 概念）
     */
    measure(): TokenMeasurement {
        const nodes = this.priceSurface();
        const surfaceTokens = nodes.reduce((sum, n) => sum + n.tokens, 0);
        const anchor = this.anchor;
        if (anchor === null) {
            const tokens = this.toolsTokens + surfaceTokens;
            return {
                totalTokens: tokens,
                baseline: tokens === 0 ? { kind: "none", tokens: 0 } : { kind: "estimated", tokens },
                surfaceDeltaTokens: 0,
                nodes,
            };
        }
        const surfaceDeltaTokens = surfaceTokens - anchor.anchorSurfaceTokens;
        if (anchor.usageTokens >= anchor.anchorHeuristicTokens) {
            return {
                totalTokens: Math.max(0, anchor.usageTokens + surfaceDeltaTokens),
                baseline: { kind: "usage", tokens: anchor.usageTokens },
                surfaceDeltaTokens,
                nodes,
            };
        }
        const tokens = Math.max(0, anchor.anchorHeuristicTokens + surfaceDeltaTokens);
        return {
            totalTokens: tokens,
            baseline: { kind: "estimated", tokens },
            surfaceDeltaTokens,
            nodes,
        };
    }

    /** 单条消息启发式价（shrink 校验用：替换 checkpoint 与被换血区域同口径比较）。 */
    estimateMessage(message: Anthropic.MessageParam): number {
        return estimateMessage(message);
    }

    private priceSurface(): TokenSurfaceNode[] {
        return this.log().nodes().map((n) => ({ seq: n.seq, tokens: estimateMessage(n.message) }));
    }
}

declare module "../core/context.js" {
    interface Context {
        "token-meter"?: TokenMeterService;
    }
}
