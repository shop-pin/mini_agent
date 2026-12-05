// compaction/tool-pairing.ts——切边配对平衡（dsh compaction/tool-pairing
// 的 mini 版）。压缩切边绝不拆散 assistant tool_use ↔ user tool_result 配对：
// 拆散的请求注定 400（tool_result 没有前置 tool_use）。dsh 有按 surface 生成
// 代号的增量缓存（WeakMap + cutBalanced），mini 调用点少，每次现折 O(surface)。
//
// mini 折算口径：tool_use 在 assistant 消息块里（+1/块），tool_result 在 user
// 消息块里（-1/块）——注记事件（tool/call、tool/result）不在投影，不看。

import type Anthropic from "@anthropic-ai/sdk";
import type { FoldedNode } from "../session/session-log.js";

/** 切边下标 i 的平衡态：nodes[i] 之前（含 i 左沿）没有悬空 tool_use。 */
function cutBalances(nodes: FoldedNode[]): boolean[] {
    const balances: boolean[] = [true]; // 空沿（首节点之前）恒平衡
    let inProgress = 0;
    for (const node of nodes) {
        const content = node.message.content;
        if (Array.isArray(content)) {
            for (const block of content as Anthropic.ContentBlockParam[]) {
                if (block.type === "tool_use") inProgress += 1;
                else if (block.type === "tool_result") inProgress -= 1;
            }
        }
        if (inProgress < 0) {
            // 结果先于调用：损坏投影，fail-loud（与 dsh corrupt-surface 同语义）
            throw new Error("tool-pairing: tool_result has no preceding tool_use (corrupt projection)");
        }
        balances.push(inProgress === 0);
    }
    return balances;
}

/**
 * 切边在节点下标 idx 之前（nodes[idx] 左沿）是否配对平衡。
 * idx === nodes.length 表示尾沿。
 */
export function toolPairingBalancedBefore(nodes: FoldedNode[], idx: number): boolean {
    return cutBalances(nodes)[idx];
}

/**
 * 切边在节点下标 idx 之后（nodes[idx] 右沿）是否配对平衡。
 */
export function toolPairingBalancedAfter(nodes: FoldedNode[], idx: number): boolean {
    return cutBalances(nodes)[idx + 1];
}
