// plugins/subagent.ts——subagent 插件化。
// 参照物：dsh 的 agent 工具 + registry 分工（packages/core/agent 与 tool 层）。
//
// 三件事：
//   ① agent 工具进注册表（execute = 查 preset → ctx.agents.create
//      → runOnce → token 回滚）
//   ② preset 数据化：剥工具防递归用一张排除表
//      （DEFAULT_EXCLUDES：agent 防递归失控 + schedule_wakeup 防驱动内部工具外流）
//   ③ 防洗白检查在 preset 构造（childModeOf：plan/auto 穿透，否则 bypass）
//
// 隔离模型：内核 isolate 已落地（服务表按标签分槽，
// 同名服务可多实例），"子树共享父服务 + isolate 过滤派发"的 per-agent scope 在
// 机制上已可行；mini 的子 agent 仍取独立树——每棵树自带 store/registry/events
// 全套，隔离是结构性的（树间零共享），再加"子树不加载本插件 + preset 排除表"
// 双层。与 dsh"单树 + scope 分层 + 载体路由"是两条结构路线（有意差异）。

import type { Context } from "../core/context.js";
import type { ToolsService, ToolDefinition, JSONSchema } from "../tools/tools-service.js";
import type { AgentRegistry } from "./agents.js";
import type { AgentHandle } from "./agents.js";
import type { PermissionMode } from "../approval/permissions.js";
import type { ToolDef } from "../tools/tools.js";
import { toolDefinitions } from "../tools/tools.js";
import { getSubAgentConfig, type SubAgentType } from "./subagent.js";
import { UiService } from "../interaction/ui-service.js";

/** 排除表（数据即文档）：agent 防递归失控；schedule_wakeup 是 loop 驱动内部
 *  工具；send_message 是父侧寻址工具——同步 fork 模型下子树不装（mini 树深
 *  恒 1，子互发的输出无人收割；dsh 的异步协作模型不采用）。 */
export const DEFAULT_EXCLUDES: ReadonlySet<string> = new Set(["agent", "schedule_wakeup", "send_message"]);

/** 防洗白：plan/auto 必须穿透——
 *  否则主对话被拦的操作可以借 bypass 子 agent 绕过闸门。 */
export function childModeOf(parentMode: PermissionMode): PermissionMode {
    if (parentMode === "plan") return "plan";
    if (parentMode === "auto") return "auto";
    return "bypassPermissions";
}

export interface AgentPreset {
    systemPrompt: string;
    tools: ToolDef[];
    permissionMode: PermissionMode;
    /** 实际应用的排除表（诊断/断言用）。 */
    excludes: string[];
}

function applyExcludes(tools: ToolDef[], excludes: ReadonlySet<string>): ToolDef[] {
    return tools.filter((t) => !excludes.has(t.name));
}

/** 按类型构造 preset（内建 explore/plan/general + .mini-agent/agents 自定义）。 */
export function buildPresetFromType(type: SubAgentType, parentMode: PermissionMode): AgentPreset {
    const config = getSubAgentConfig(type);
    return {
        systemPrompt: config.systemPrompt,
        tools: applyExcludes(config.tools, DEFAULT_EXCLUDES),
        permissionMode: childModeOf(parentMode),
        excludes: [...DEFAULT_EXCLUDES],
    };
}

/** skill fork 的 preset：白名单在父工具集上解析（缺省全量），排除表同上。 */
export function buildPresetFromSkill(
    skill: { allowedTools?: string[] },
    parentMode: PermissionMode,
    base: ToolDef[] = toolDefinitions,
): AgentPreset {
    const tools = skill.allowedTools
        ? base.filter((t) => skill.allowedTools!.includes(t.name))
        : base;
    return {
        systemPrompt: "",
        tools: applyExcludes(tools, DEFAULT_EXCLUDES),
        permissionMode: childModeOf(parentMode),
        excludes: [...DEFAULT_EXCLUDES],
    };
}

/** Agent 借给插件的桥：父模式（防洗白）与 token 回滚。 */
export interface SubagentBridge {
    parentMode(): PermissionMode;
    addTokens(input: number, output: number): void;
}

export const subagentPlugin = {
    name: "subagent",
    inject: ["tools", "agents"],
    apply(ctx: Context, config: { bridge: SubagentBridge; enabled?: boolean }) {
        if (config.enabled === false) return;
        const agents = ctx.require<AgentRegistry>("agents");
        const tools = ctx.require<ToolsService>("tools");
        const ui = ctx.require<UiService>("ui");
        const def = toolDefinitions.find((t) => t.name === "agent")!;
        tools.register({
            name: "agent",
            description: def.description ?? "",
            parameters: def.input_schema as unknown as JSONSchema,
            permissionHint: "meta",
            execute: async (input: Record<string, any>) => {
                const type = (input.type || "general") as SubAgentType;
                const description = input.description || "sub-agent task";
                const prompt = input.prompt || "";
                const requestedName = typeof input.name === "string" && input.name.trim() !== ""
                    ? input.name.trim()
                    : undefined;

                ui.subAgentStart(type, description);
                const preset = buildPresetFromType(type, config.bridge.parentMode());
                let child: AgentHandle;
                try {
                    child = agents.create({
                        customSystemPrompt: preset.systemPrompt,
                        customTools: preset.tools,
                        isSubAgent: true,
                        permissionMode: preset.permissionMode,
                        name: requestedName,
                    });
                } catch (e: any) {
                    // 命名校验/查重 fail-loud：以 tool_result 文案回模型
                    ui.subAgentEnd(type, description);
                    return `Sub-agent error: ${e.message}`;
                }
                try {
                    const result = await child.runOnce(prompt);
                    // 子对话的消耗也是真实成本：token 增量记回父级，费用统计才完整
                    config.bridge.addTokens(result.tokens.input, result.tokens.output);
                    ui.subAgentEnd(type, description);
                    const base = result.text || "(Sub-agent produced no output)";
                    const name = agents.getName(child);
                    // 名字回执（dsh activation 返回 {name} 的文本版）：模型拿到
                    // 名字即可立即 send_message 寻址
                    return name ? `${base}\n\n[sub-agent name: ${name}]` : base;
                } catch (e: any) {
                    ui.subAgentEnd(type, description);
                    return `Sub-agent error: ${e.message}`;
                }
            },
        });
        // send_message——树内命名寻址（dsh tool-subagent-control 的
        // send_message mini 版）。when 门 = 树里有子才广告（条件工具的
        // 框架自用：无子的会话广告线零扰动）。idle 分支 = runOnce 同步
        // 续聊（复用子上下文——mini 不做 wait_agent，回复直接回父）；
        // running/maintenance 分支 = steer 署名
        // 投递（dsh 同款，结果不回传）。消息署名沿用 dsh 的 "Agent lead sent
        // a message:" 形状——mini 里发信人恒为父（lead）。schema 在 tools.ts
        // 静态单一来源，此处只补 execute 与 when。
        const sendDef = toolDefinitions.find((t) => t.name === "send_message")!;
        tools.register({
            name: sendDef.name,
            description: sendDef.description ?? "",
            parameters: sendDef.input_schema as unknown as JSONSchema,
            permissionHint: "meta",
            execute: async (input: Record<string, any>) => {
                const target = agents.resolve(String(input.agent ?? ""));
                if (!target) return `Unknown agent: ${input.agent}`;
                const signed = `Agent lead sent a message: ${input.message}`;
                if (target.status !== "idle") {
                    target.steer(signed);
                    return `Message delivered to ${input.agent} (still running; injected at its next step boundary).`;
                }
                const result = await target.runOnce(signed);
                config.bridge.addTokens(result.tokens.input, result.tokens.output);
                return result.text || "(Sub-agent produced no output)";
            },
        }, { when: () => agents.list().length > 0 });
    },
};
