// when-gate.ts——条件工具 when 的演示/锚定插件（非产品能力，不进 baseRows）。
// 只经插件表解析、由场景 extraRows 行挂载：
//   默认形态：open_gate（门关时可见）/ gated_probe（门开时可见）双 when 门——
//     广告线翻转 + 分发门拒绝的联合锚定；
//   probeOnly 形态：只注册关着的 gated_probe——配 core 行全关即"全排除"，
//     供锚定 llm 层 DeferredToolPlaceholder。
// dsh 参照：packages/core/tools/src/contracts.ts 的 when/ToolActivationError
// 契约（when 挂注册选项不挂 definition；false = 声明与分发双门）。
import type { Context } from "../core/context.js";
import type { ToolsService } from "../tools/tools-service.js";

export const whenGatePlugin = {
    name: "when-gate",
    apply(ctx: Context, config?: { probeOnly?: boolean }) {
        const tools = ctx.require<ToolsService>("tools");
        let open = false;
        if (!config?.probeOnly) {
            tools.register({
                name: "open_gate",
                description: "Open the gate. Once open, gated_probe becomes available.",
                parameters: { type: "object", properties: {} },
                permissionHint: "read",
                execute: () => {
                    open = true;
                    return "Gate opened.";
                },
            }, { when: () => !open });
        }
        tools.register({
            name: "gated_probe",
            description: "Probe that only exists while the gate is open.",
            parameters: { type: "object", properties: {} },
            permissionHint: "read",
            execute: () => "gated probe executed",
        }, { when: () => open });
    },
};
