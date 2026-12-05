// llm/pricing.ts——token 价目单源（dsh 把 ModelCost 放在 llm 目录层、成本在
// token-meter 投影里算；mini 单模型：一张表 + 一个函数）。求值顺序固定
// input → cacheRead → cacheCreation → output，三处消费方（agent 累计 /
// REPL printCost / host costLine）逐位同值。webui/projection.ts 是浏览器侧
// 副本（vite 独立打包），改价目两处同步。
import type { TokenUsage } from "../session/session-log.js";

/** 美元 / 百万 token（Anthropic Sonnet 档，mini 估算口径）。 */
export const PRICE_USD_PER_M = { input: 3, cacheRead: 0.3, cacheCreation: 3.75, output: 15 } as const;

export function costUsd(u: TokenUsage): number {
    return (
        (u.input / 1_000_000) * PRICE_USD_PER_M.input +
        (u.cacheRead / 1_000_000) * PRICE_USD_PER_M.cacheRead +
        (u.cacheCreation / 1_000_000) * PRICE_USD_PER_M.cacheCreation +
        (u.output / 1_000_000) * PRICE_USD_PER_M.output
    );
}
