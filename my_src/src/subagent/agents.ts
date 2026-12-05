// services/agents.ts——Agent handle 与 inbox。
// 参照物：deepseek-harness-master/packages/core/agent/src/runtime-types.ts（Agent
// 接口段）、agent-loop/src/inbox.ts（claim 语义）、agent.ts 的 wakeDriver 段。
//
// 世界观：输入是数据。send/followup/steer 只往 inbox 排队；认领发生在循环的
// 边界上——turn 边界 = 全部 next-step + 恰一条 next-turn，step 边界 = 只取
// next-step。与 dsh 的差异：排空循环取代 wake/latch。

import { Service } from "../core/service.js";
import type { Context } from "../core/context.js";
import type { SessionEvent } from "../session/session-log.js";
// 值导入 Agent 但只在 create 调用时 new——与 agent.ts（导入 Inbox）构成运行期
// 才求值的环，模块求值期无环序问题
import { Agent, type AgentOptions } from "../core/agent.js";

/** mini 的 Agent 状态：maintenance = turn 开场段（T4/prefetch/MCP），没有 step 在跑。
 *  dsh 的 maintenance 是可独立起任务的相位（runMaintenance），mini 只在 turn 开场
 *  内部经过。 */
export type AgentStatus = "idle" | "running" | "maintenance";

export type InboxTarget = "next-turn" | "next-step";

/** pre-step 监听器的裁决：reject = 本 turn 不消耗模型调用直接收敛（输入
 *  已 claim，不回队列不进消息——对齐 dsh "认领即所有权"）；input = 改写后
 *  进入消息的文本。 */
export interface PreStepDecision {
    reject?: string;
    input?: string[];
}

/** turn-stopping 监听器手里的两个动作：steer 挽留（文本排 next-step，排空
 *  循环开新 turn 续跑）；block 把本 turn 的收敛注记从 end-turn 改成 blocked
 *  （mini 扩展——dsh 的 turn end reason 由机器独占）。 */
export interface TurnStoppingState {
    steer: (text: string) => void;
    block: (reason?: string) => void;
}

/** 认领条目：带目标队列的出处（inbox/take 事件与 resume 重建的定位键）。 */
export interface InboxEntry {
    target: InboxTarget;
    text: string;
}

/** inbox 持久化事件（session-log 的 inbox/* 三件套）。append/clear 在 Inbox
 *  改动点经 recorder 即时落日志；take 的结局（delivered）只有循环侧知道，
 *  由 agent 在 fate 点补记。 */
export type InboxJournalEvent =
    | { type: "inbox/append"; target: InboxTarget; text: string }
    | { type: "inbox/take"; boundary: "turn" | "step"; items: InboxEntry[]; delivered: boolean }
    | { type: "inbox/clear" };

/**
 * 内存版双队列 inbox + 持久化记录。dsh 的 ReactLoopInbox 把队列变更持久化为
 * session 投影（agent/inbox/spliced，重启不丢），claim 到 step/start 之间未
 * 消费的认领还有 returnClaims/restoreInterrupted 三态结算（feat #9145）。
 * mini 简化版：append/take/clear 三种事件
 * 落 session-log，resume 沿事件流重建队列——mini 的 claim→定局之间是同步短
 * 窗口，运行中丢不了，只会丢在进程崩溃，故不需要 turn-end 结算模型。
 */
export class Inbox {
    private nextTurnQueue: string[] = [];
    private nextStepQueue: string[] = [];
    /** 持久化记录器（主 agent 才接；子 agent 树不持久化）。 */
    private recorder: ((evt: InboxJournalEvent) => void) | null = null;

    /** 接持久化记录器（传 null 摘除）。resume 重建走 enqueue/consume/wipe
     *  还原通道，绕开本记录器——重放不产生新事件（防自复制）。 */
    setRecorder(fn: ((evt: InboxJournalEvent) => void) | null): void {
        this.recorder = fn;
    }

    get hasPending(): boolean {
        return this.nextTurnQueue.length > 0 || this.nextStepQueue.length > 0;
    }

    /** 待消费条数（resume 还原的播报用）。 */
    get pendingCount(): number {
        return this.nextTurnQueue.length + this.nextStepQueue.length;
    }

    /** 当前队列快照（持久化挂载点的补登用；next-step 在前、next-turn 在后）。 */
    pendingEntries(): InboxEntry[] {
        return [
            ...this.nextStepQueue.map((text) => ({ target: "next-step" as const, text })),
            ...this.nextTurnQueue.map((text) => ({ target: "next-turn" as const, text })),
        ];
    }

    append(target: InboxTarget, text: string): void {
        (target === "next-turn" ? this.nextTurnQueue : this.nextStepQueue).push(text);
        this.recorder?.({ type: "inbox/append", target, text });
    }

    /** step 边界：取走全部 next-step（插话注入点）。next-turn 不动。 */
    claimStep(): string[] {
        return this.claimStepEntries().map((e) => e.text);
    }

    claimStepEntries(): InboxEntry[] {
        return this.nextStepQueue.splice(0).map((text) => ({ target: "next-step" as const, text }));
    }

    /** turn 边界：全部 next-step + 恰一条 next-turn（steer 在前、turn 输入在后，
     *  与 dsh claim 的返回顺序同形）。两条 followup 各开各的 turn——turn 的所有权
     *  不混。 */
    claimTurn(): string[] {
        return this.claimTurnEntries().map((e) => e.text);
    }

    claimTurnEntries(): InboxEntry[] {
        const claimed: InboxEntry[] = this.nextStepQueue.splice(0).map((text) => ({ target: "next-step" as const, text }));
        const [firstTurn] = this.nextTurnQueue.splice(0, 1);
        if (firstTurn !== undefined) claimed.push({ target: "next-turn", text: firstTurn });
        return claimed;
    }

    /** 全清：先 next-step 后 next-turn（对齐 dsh Inbox.clear 的清理顺序）。 */
    clear(): void {
        this.nextStepQueue.splice(0);
        this.nextTurnQueue.splice(0);
        this.recorder?.({ type: "inbox/clear" });
    }

    // ---------- resume 还原通道（绕开 recorder：重放不产生新事件） ----------

    /** 重放入队。 */
    enqueue(target: InboxTarget, text: string): void {
        (target === "next-turn" ? this.nextTurnQueue : this.nextStepQueue).push(text);
    }

    /** 重放摘除：按 target+text 取首个命中（同文多条时 FIFO 语义保序）；
     *  找不到防御性跳过（take 与 append 理应配对，防脏日志炸恢复）。 */
    consume(entry: InboxEntry): void {
        const queue = entry.target === "next-turn" ? this.nextTurnQueue : this.nextStepQueue;
        const index = queue.indexOf(entry.text);
        if (index >= 0) queue.splice(index, 1);
    }

    /** 重放清空。 */
    wipe(): void {
        this.nextStepQueue.splice(0);
        this.nextTurnQueue.splice(0);
    }
}

/**
 * resume 重建（简化版 claim 恢复的核心）：沿日志事件流重放 inbox——
 * append 入队 / take 按原目摘除 / clear 清空。崩溃时未定局（take 未落日志）
 * 的条目自然留在队列里 = 按原文本重投（at-least-once；take 已落而消息事件
 * 未落的极窄窗口会重投一次，与 dsh 的窗口量级相同）。
 * 返回重放过的入队事件数（0 = 日志里没有 inbox 足迹，旧会话兼容）。
 */
export function rebuildInbox(inbox: Inbox, events: readonly SessionEvent[]): number {
    let appended = 0;
    for (const evt of events) {
        if (evt.type === "inbox/append") {
            inbox.enqueue(evt.target, evt.text);
            appended++;
        } else if (evt.type === "inbox/take") {
            for (const item of evt.items) inbox.consume(item);
        } else if (evt.type === "inbox/clear") {
            inbox.wipe();
        }
    }
    return appended;
}

/** mini 的 Agent handle 面（Agent 类实现）。dsh 还有 inject 与
 *  runMaintenance（独立维护相位，mini 不做）。 */
export interface AgentHandle {
    readonly id: string;
    readonly status: AgentStatus;
    readonly inbox: Inbox;
    /** idle → 开新 turn；running → 排 next-step，由最近 step 边界认领。 */
    send(text: string): Promise<void>;
    /** 排 next-turn：每个条目独占一个 turn。 */
    followup(text: string): Promise<void>;
    /** 插话：next-step；idle 时也开 turn（对齐 dsh "An idle driver starts a turn"）。 */
    steer(text: string): void;
    /** 下一请求注入：排 next-step 但**不唤醒**（对齐 dsh inject()——idle 时挂起
     *  等 followup/steer 唤醒；running 时最近 step 边界认领）。 */
    inject(text: string): void;
    /** 停止驱动（loop/goal 标志 + 清 inbox + abort 在途请求）。 */
    cancel(cause?: unknown): void;
    /** 收敛到静默后 resolve（含排空循环里的后续 turn）。 */
    whenIdle(): Promise<void>;
    /** 释放资源（MCP 子进程等）。 */
    close(): Promise<void>;
    /** 子 agent 的一次性结算（subagent 插件消费）。 */
    runOnce(prompt: string): Promise<{ text: string; tokens: { input: number; output: number } }>;
}

// ---------- 树内命名寻址（dsh subagent/src/names.ts mini 版） ----------
// 名字规则与 dsh 同款：小写字母开头、[a-z0-9-]、≤32；'lead' 是 dsh 的根名，
// mini 保留作防占用字（send_message 只在父侧注册，父不在 registry——无根寻址）。
// dsh 名字存创建者 catalog（持久、可嵌套路径）；
// mini 内存态、树深恒 1（子树不装插件）——名字表扁平寄存在创建树的本
// registry，父 close（disposeAll）随树亡。
export const AGENT_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/u;
export const RESERVED_AGENT_NAMES: ReadonlySet<string> = new Set(["lead"]);

/** dsh names.ts 校验同款：非法/保留名 fail-loud（INVALID_AGENT_NAME 语义）。 */
export function validateAgentName(name: string): void {
    if (!AGENT_NAME_PATTERN.test(name)) {
        throw new Error(`[mini-cordis] invalid agent name "${name}" — expected /^[a-z][a-z0-9-]{0,31}$/`);
    }
    if (RESERVED_AGENT_NAMES.has(name)) {
        throw new Error(`[mini-cordis] agent name "${name}" is reserved`);
    }
}

export class AgentRegistry extends Service {
    private agents = new Map<string, AgentHandle>();
    private names = new Map<string, AgentHandle>();
    private nameCounter = 0;

    /** opts.name 显式命名（校验+查重 fail-loud，dsh reserve 同款）；
     *  缺省自动 agent-N（本 registry 内单调递增防撞名）。名字在构造成功后
     *  才登记——构造抛错不留死名。opts 透传 AgentOptions。 */
    create(opts: AgentOptions & { name?: string } = {}): AgentHandle {
        let name = opts.name;
        if (name !== undefined) {
            validateAgentName(name);
            if (this.names.has(name)) {
                throw new Error(`[mini-cordis] agent name "${name}" already taken`);
            }
        } else {
            do {
                name = `agent-${++this.nameCounter}`;
            } while (this.names.has(name));
        }
        const agent = new Agent(opts);
        this.agents.set(agent.id, agent);
        this.names.set(name, agent);
        return agent;
    }

    get(id: string): AgentHandle | undefined {
        return this.agents.get(id);
    }

    /** 名字/id 双模解析（dsh resolveName 同款兜底：不匹配名字规则的串按 id
     *  找）。'lead' 不在表 → undefined（保留字不可寻址）。 */
    resolve(nameOrId: string): AgentHandle | undefined {
        const byName = this.names.get(nameOrId);
        if (byName) return byName;
        return this.agents.get(nameOrId);
    }

    /** handle 反查名字（自动命名的回执用）。 */
    getName(agent: AgentHandle): string | undefined {
        for (const [name, handle] of this.names) {
            if (handle === agent) return name;
        }
        return undefined;
    }

    list(): AgentHandle[] {
        return [...this.agents.values()];
    }

    /** 关闭全部子 agent（父 close 时收口——MCP 子进程等资源不悬挂）。
     *  名字表一并清空：树亡名亡（dsh 有 catalog 持久化，mini 有意不做）。 */
    async disposeAll(): Promise<void> {
        await Promise.all(this.list().map((a) => a.close()));
        this.agents.clear();
        this.names.clear();
    }
}

declare module "../core/context.js" {
    interface Context {
        agents?: AgentRegistry;
    }
}

// 循环扩展点进全局 Events 表（与 tools/* 管线事件同一手法）。
// payload 是 dsh 的子集（无 turn/step/signal——mini 的循环没有独立 phase 对象）。
declare module "../core/events.js" {
    interface Events {
        /** 组装前：可改写/拒绝本 step 的输入（waterfall，不调 next = 否决）。
         *  historyEmpty：会话首批输入（目录/reminder 类一次性注入的锚点）；
         *  boundary：turn 开场的首批认领，还是 step 边界的插话认领。 */
        "agent/pre-step"(
            payload: { input: string[]; historyEmpty: boolean; boundary: "turn" | "step" },
            next: () => PreStepDecision | Promise<PreStepDecision>,
        ): PreStepDecision | Promise<PreStepDecision>;
        /** 收敛前：监听器可 steer 文本挽留（serial 无 next；返回非空值会 bail 后继）。 */
        "agent/turn-stopping"(state: TurnStoppingState): void | Promise<void>;
        /** turn 真实收敛（end-turn/budget/aborted/blocked/concluded；step 边界是
         *  step/start|step/end 账本注记，不发事件）。 */
        "agent/turn-end"(payload: { reason: string }): void;
    }
}
