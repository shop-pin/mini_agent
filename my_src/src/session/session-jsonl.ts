// plugins/session-jsonl.ts——会话持久化（JSONL 追加日志）。
// 参照物：packages/core/session/src/ 的持久化段（generation/独占写句柄/migration）。
//
// 世界观：落盘的不是"消息快照"，是**事件日志本身**——resume = 逐行重放进
// SessionLog，derive 恢复请求历史，meta/note 顺带恢复 mode/cost/激活工具/goal。
//
// 已知裁剪（真 dsh 有、mini 不做）：
//   - generation/独占写句柄/migration（旧代日志升级）：重启即弃
//
// durable checkpoint（dsh session-checkpoint-policy 对齐）：写路径 fd 化
// （openSync 'a' + writeSync 逐事件，进程崩不丢行），flush = fsyncSync 把
// "进程崩耐久"升级为"断电耐久"；三个瀑布边界（模型请求/顶层工具/step）
// 前置 log.flush()——抛 PersistError 即下游 adapter/工具体/step 不进入。
//
// 崩溃修复三段闭合（dsh repair.ts openTurnClosers 同义）：扫尾 turn 开着时
// 未应答 tool_use 合成错误 tool_result（检测走 derive 请求面，见函数注）→
// step/end → turn/end { reason: "interrupted" }；合成 closer 由 resume() 回写
// 文件（半行先隔断），第二次 resume 看到的是已修复账本。旧格式账本
// （turn/start 无 payload、无 step 事件）容错——无 payload 的 turn 视为 0。

import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, writeSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import type { Context } from "../core/context.js";
import type { SessionEvent, SessionLog } from "./session-log.js";

/** 文件里的一行：会话事件，或 /clear 的截断标记。 */
export type PersistLine = SessionEvent | { type: "log/clear" };

export function sessionDir(): string {
    return join(homedir(), ".mini_agent", "sessions");
}

/** 读会话文件：逐行 parse，半行（崩溃尾巴）静默丢弃。文件不存在返回 null。 */
export function readSessionLines(sessionId: string, dir: string = sessionDir()): PersistLine[] | null {
    const file = join(dir, `${sessionId}.jsonl`);
    if (!existsSync(file)) return null;
    const lines: PersistLine[] = [];
    for (const raw of readFileSync(file, "utf-8").split("\n")) {
        if (!raw.trim()) continue;
        try {
            lines.push(JSON.parse(raw) as PersistLine);
        } catch { /* 崩溃尾巴：半行丢弃 */ }
    }
    return lines;
}

/** 最新会话 id：按文件 mtime（"每事件即落盘"让 mtime 天然新鲜）。 */
export function getLatestSessionId(dir: string = sessionDir()): string | null {
    try {
        const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
        if (files.length === 0) return null;
        let best: string | null = null;
        let bestMtime = -1;
        for (const f of files) {
            const m = statSync(join(dir, f)).mtimeMs;
            if (m > bestMtime) {
                bestMtime = m;
                best = f;
            }
        }
        return best ? best.replace(/\.jsonl$/, "") : null;
    } catch {
        return null;
    }
}

/** 崩溃修复合成结果的模型可见文案（dsh repair.ts :34-35 语义，mini 话术；
 *  按 tool/call 是否在场区分 started=OUTCOME_UNKNOWN / notStarted=NOT_STARTED）。 */
const RECOVERY_TEXT = {
    started: "Tool call interrupted after it was recorded as started, but no result was recorded (crash recovery). Its outcome is unknown: retry only if the operation is read-only or idempotent; otherwise verify external state or ask the user first.",
    notStarted: "Tool call interrupted before it was recorded as started (crash recovery). Retry it if it is still needed.",
};

/** 崩溃修复（dsh openTurnClosers 三段闭合同义）：沿日志扫 turn/step 游标，
 *  turn 开着时——① 未应答的 assistant tool_use 各合成一条错误 tool_result
 *  （注记）+ 一条带 tool_result 块的 user/message（请求面的修复，derive 只认
 *  它）；② step 开着补 step/end；③ 补 turn/end(interrupted)。返回全部合成
 *  事件（平衡账本返回 []，幂等——修完再修无未应答、游标平衡）。
 *
 *  孤儿检测口径 = derive 后的请求面（与 dsh 扫事件流有意不同）：mini 的
 *  message/replace（可指向 assistant 消息）/ history/truncate / 连续 user 合并
 *  都发生在 fold 层，扫原始事件会把被 replace 掉的 tool_use 也合成结果——
 *  反向孤儿 tool_result 同样 400。started 判定扫原始事件的 tool/call.id。 */
export function repairUnclosedTurn(log: SessionLog): SessionEvent[] {
    let openTurn: number | null = null;
    let openStep: number | null = null;
    for (const evt of log.events) {
        switch (evt.type) {
            case "turn/start":
                openTurn = evt.turn ?? 0;
                openStep = null;
                break;
            case "turn/end":
                openTurn = null;
                openStep = null;
                break;
            case "step/start":
                openStep = evt.step;
                break;
            case "step/end":
                openStep = null;
                break;
            default:
                break;
        }
    }
    if (openTurn === null) return [];

    const asked: string[] = [];
    const answered = new Set<string>();
    for (const msg of log.derive().messages) {
        if (!Array.isArray(msg.content)) continue;
        if (msg.role === "assistant") {
            for (const b of msg.content) {
                if (b.type === "tool_use" && !asked.includes(b.id)) asked.push(b.id);
            }
        } else {
            for (const b of msg.content) {
                if (b.type === "tool_result") answered.add(b.tool_use_id);
            }
        }
    }

    const closers: SessionEvent[] = [];
    const unanswered = asked.filter((id) => !answered.has(id));
    if (unanswered.length > 0) {
        const startedIds = new Set(log.events.filter((e) => e.type === "tool/call").map((e) => (e as { id: string }).id));
        const blocks: Extract<SessionEvent, { type: "user/message" }>["content"] = [];
        for (const callId of unanswered) {
            const text = startedIds.has(callId) ? RECOVERY_TEXT.started : RECOVERY_TEXT.notStarted;
            const result: SessionEvent = { type: "tool/result", callId, content: text, isError: true };
            log.append(result);
            closers.push(result);
            blocks.push({ type: "tool_result", tool_use_id: callId, content: text, is_error: true });
        }
        const batch: SessionEvent = { type: "user/message", content: blocks };
        log.append(batch);
        closers.push(batch);
    }
    if (openStep !== null) {
        const stepEnd: SessionEvent = { type: "step/end", turn: openTurn, step: openStep };
        log.append(stepEnd);
        closers.push(stepEnd);
    }
    const turnEnd: SessionEvent = { type: "turn/end", turn: openTurn, reason: "interrupted" };
    log.append(turnEnd);
    closers.push(turnEnd);
    return closers;
}

/** 修复事件回写（TW-3 缺口②）：把 resume 合成的 closer 追加进会话文件，使
 *  第二次 resume 看到的是已修复账本。文件末若是崩溃半行（无换行）先补一个
 *  \n 隔断成独立脏行——下次读取自然丢弃，新事件不粘在半行后。不做 fsync
 *  （与逐事件写路径同级，耐久交给 checkpoint 边界 flush）。写失败不抛不毁
 *  resume——内存日志仍是真相，下次 resume 会再修一次（幂等）。 */
export function persistClosers(sessionId: string, closers: SessionEvent[], dir: string = sessionDir()): void {
    if (closers.length === 0) return;
    try {
        const file = join(dir, `${sessionId}.jsonl`);
        // "a+" 而非 "a"：读末字节需要可读 fd（Windows "a" = O_WRONLY|O_APPEND，
        // readSync 直接 EBADF）；"a+" 仍带 O_APPEND——追加写语义与逐事件路径一致
        const fd = openSync(file, "a+");
        try {
            const size = statSync(file).size;
            if (size > 0) {
                const tail = Buffer.alloc(1);
                readSync(fd, tail, 0, 1, size - 1);
                if (tail[0] !== 0x0a) writeSync(fd, "\n");
            }
            for (const evt of closers) writeSync(fd, JSON.stringify(evt) + "\n");
        } finally {
            closeSync(fd);
        }
    } catch (e) {
        console.error(`[session-jsonl] persistClosers failed: ${e instanceof Error ? e.message : String(e)}`);
    }
}

export const sessionJsonlPlugin = {
    name: "session-jsonl",
    inject: ["session-log"],
    apply(ctx: Context, config: { sessionId: string; dir?: string }) {
        const dir = config.dir ?? sessionDir();
        mkdirSync(dir, { recursive: true });
        const file = join(dir, `${config.sessionId}.jsonl`);
        const log = ctx.require<SessionLog>("session-log");
        const fd = openSync(file, "a");
        // 写失败不抛不毁会话——内存日志仍是真相；登记进 log，下一个
        // checkpoint 边界 flush 时 fail-closed（带病继续会让 resume 丢段）
        const writeLine = (line: string) => {
            try {
                writeSync(fd, line);
            } catch (e) {
                log.noteWriteError(e);
            }
        };
        const offAppend = log.onAppend((evt) => writeLine(JSON.stringify(evt) + "\n"));
        const offClear = log.onClear(() => writeLine(JSON.stringify({ type: "log/clear" }) + "\n"));
        // checkpoint 门：三个边界全部前置耐久化（waterfall——flush 抛错即
        // next() 不到，adapter/工具体/step 整体不进入）
        const offLlm = ctx.on("llm/stream", (_payload, next) => {
            log.flush();
            return next();
        });
        const offTool = ctx.on("tools/pre-execute", (_call, next) => {
            log.flush();
            return next();
        });
        const offStep = ctx.on("agent/pre-step", (_payload, next) => {
            log.flush();
            return next();
        });
        ctx.effect(() => () => {
            offAppend();
            offClear();
            offLlm();
            offTool();
            offStep();
            log.setFlusher(null);
            closeSync(fd);
        });
    },
};
