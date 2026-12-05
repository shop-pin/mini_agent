// compaction/estimate.ts——固定密度启发式定价（dsh token-meter/estimate
// 的 mini 版）。单一 meter 与 shrink 校验共用同一套数字：同内容同价是
// "单一 meter"思想的地基——比较才有意义。
//
// mini 简化（已知偏差）：dsh 有 route-pricing 双轨（图片按路由视觉价），
// mini 无图片路径，单轨启发式足矣。

import type Anthropic from "@anthropic-ai/sdk";

/** 固定文本密度：4 字符 ≈ 1 token（标点密集的 JSON 会低估，协议可容忍）。 */
const CHARS_PER_TOKEN = 4;
/** 每块的 JSON 框架 + 类型标签结构开销。 */
const BLOCK_OVERHEAD = 4;
/** 每条消息的 role 字段框架开销。 */
const ROLE_OVERHEAD = 4;

function textCost(text: string): number {
    return Math.ceil(text.length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD;
}

function structuralCost(value: unknown): number {
    return BLOCK_OVERHEAD + Math.ceil(JSON.stringify(value).length / CHARS_PER_TOKEN);
}

/** 启发式定价单个 content 块（不改动）。未知块走保守 JSON 结构价。 */
export function estimateBlock(block: Anthropic.ContentBlockParam): number {
    switch (block.type) {
        case "text":
            return textCost(block.text);
        case "thinking":
            return textCost((block as Anthropic.ThinkingBlockParam).thinking);
        case "tool_use":
            return Math.ceil(block.name.length / CHARS_PER_TOKEN) +
                Math.ceil(JSON.stringify(block.input).length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD;
        case "tool_result":
            if (typeof block.content === "string") return textCost(block.content);
            if (Array.isArray(block.content)) {
                return block.content.reduce((sum, b) => sum + estimateBlock(b as Anthropic.ContentBlockParam), 0);
            }
            return structuralCost(block);
        default:
            return structuralCost(block);
    }
}

/** 启发式定价一条消息：content 块价 + 角色框架。 */
export function estimateMessage(message: Anthropic.MessageParam): number {
    if (typeof message.content === "string") {
        return (message.content.length > 0 ? textCost(message.content) : 0) + ROLE_OVERHEAD;
    }
    return message.content.reduce((sum, b) => sum + estimateBlock(b), 0) + ROLE_OVERHEAD;
}

/** 定价工具 schema 段（请求体的独立计价字段）。 */
export function estimateTools(tools: Anthropic.Tool[]): number {
    if (tools.length === 0) return 0;
    return Math.ceil(JSON.stringify(tools).length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD;
}
