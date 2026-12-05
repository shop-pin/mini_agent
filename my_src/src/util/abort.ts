// util/abort.ts——中断判定单源（dsh 各包自持 abort 小工具的 mini 版，约定
// name === "AbortError"）。宽松口径：非 Error 形态（AbortSignal.reason 包的
// 普通对象、message 带 "aborted" 的 DOMException）也认——中断不是错误，
// 四处调用方（agent 驱动/ autonomy 监听/ 命令守卫 / REPL）同一判定。
export function isAbortLike(e: unknown): boolean {
    const err = e as { name?: string; message?: string };
    return err?.name === "AbortError" || String(err?.message ?? "").includes("aborted");
}
