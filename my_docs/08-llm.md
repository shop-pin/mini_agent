# 08 · LLM 运行时

> 描述对象：`src/llm/` 三件（`llm.ts` / `llm-anthropic.ts` / `retry.ts`），
> 以及主循环（`core/agent.ts`）与旁路消费方对它们的用法。

## 世界观：agent 不认识 SDK

agent 循环只说一种方言——`StreamChunk` 流。请求侧不做中立化：`NormalizedRequest`
就是 Anthropic 线格式的直通形态（mock 断言与请求体等价验收都锚它）；中立词汇表
只在**响应侧**。换后端 = 注册另一个适配器、agent 循环零改动——
`plugins/adapter-echo.ts`（复读最后一条 user 消息的二十行适配器）就是这条接缝的活证。

```
主循环        ── stream(req)  ──▶  LlmRuntime ── 按 route 分发 ──▶ LlmAdapter
旁路消费方    ── sideCall(req) ──▶     │                                │
                                  waterfall("llm/stream")          AnthropicAdapter
                                  （监听器可换流实现）              （或 echo 等假后端）
```

## LlmRuntime：主调用与旁调的统一入口

`llm.ts` 导出 `LlmRuntime`（服务名 `"llm"`，由 `plugins/services.ts` 的
`serviceLlm` 行提供）。内部是一张 `adapters: Map<string, LlmAdapter>`：

- `registerAdapter(route, adapter)`：注册适配器，同路由重复注册抛错；返回反注册
  函数（卸载期摘除）。
- `defaultRoute`：env `MINI_AGENT_LLM_ROUTE`，缺省 `"anthropic"`。旁路插件同源
  取用这个 getter，保证主调用与旁调永远走同一后端。
- `hasRoute(route)`：路由可用性查询。消费方在依赖 LLM 的能力启动前用它判断
  （见「fail 语义」）。

两个调用面共用同一张适配器表：

**主调用 `stream(req, signal?)`** —— 返回 `AsyncIterable<StreamChunk>`。三步：
按 `req.route ?? "anthropic"` 查适配器（未注册即抛错）；`stripPurpose` 剥除用途
字段；空 `tools` 数组替换为 `ANTHROPIC_TOOL_PLACEHOLDER`（"never call" 占位——
全 deferred 排除后的退化态也要请求良构，工具回来时经正常广告线翻转）。注入发生在
瀑布之前：mock、真实适配器、`llm/stream` 监听器看到的是同一份线格式。最终包进
`ctx.waterfall("llm/stream", { req }, () => adapter.stream(...))`——监听器可以整体
换掉流实现（重试/遥测/路由改写的挂点；`session/session-jsonl.ts` 用它当 checkpoint
的 flush 门：请求边界先把日志耐久化，再放行）。

**旁调 `sideCall(req & { purpose }, signal?)`** —— 返回 `SideResult { text, usage }`。
purpose 在签名上强制（编译器逼每个旁路调用者声明来路）；适配器覆写了 `sideCall`
就直接用（Anthropic 走非流式，保住线格式 `stream:false`），没覆写则用本类的
`stream` 流聚合兜底、拼出 text——sideCall 语义上可从 stream 推导，这正是接缝
存在的证明。echo 适配器故意不覆写 sideCall 来验证这条兜底路。

## Route 抽象

路由只是适配器表的一个字符串键，没有路由对象。语义三层：

1. **缺省路由**：`defaultRoute`（env 一换即换后端）；`Agent` 的 `llmRoute` 字段
   同源读同一个 env。
2. **显式路由**：请求里带 `route` 字段即按它分发（旁路消费方都显式传
   `llm.defaultRoute`，与主循环等价）。
3. **教学路由**：`adapterEchoPlugin` 注册 `"echo"` 路由，env 把缺省路由指过去即
   全链跑在假后端上，mock 不应收到任何请求。

## purpose 类型面

`llm.ts` 声明空接口 `LlmRequestPurposeMap`，`LlmRequestPurpose` 是其键的
`Extract`。各消费方用 `declare module` 声明合并注册自己的用途——purpose 是
**调用侧契约**（compiler 逼来路显式化，防辅助请求漂移），不是传输元数据：
`stripPurpose` 在派发前剥除，请求字节零扰动。当前注册表四个：

| purpose | 消费方 | 用途与预算 |
|---|---|---|
| `auto-classifier` | `approval/auto-approval.ts` | auto 模式两段裁决：stage 1 `maxTokens 256` 廉价闸，stage 2 `1024` 审慎裁决；`temperature 0` 保证确定性 |
| `compaction-summary` | `compaction/compaction.ts` 的 `CompactionService.summarizeWarmPrefix` | T4 摘要，`maxTokens 4096`；带会话自己的 system 块 + 主循环同款 tools + 区域消息，指令作末条 user 消息——请求是真前缀，复用 KV 缓存 |
| `goal-evaluator` | `core/autonomy-plugin.ts` 的 `evaluateGoal` | goal 三态裁决，`maxTokens 512`、`temperature 0`；评估出错按未达处理（fail-closed 绝不误清 goal） |
| `memory-recall` | `memory/memory-plugin.ts` 的 `sideQuery` | 记忆语义 selector，`maxTokens 256`、`temperature 0` |

模型 id 也统一：`llm.ts` 导出 `MODEL = process.env.ANTHROPIC_MODEL_ID ||
"glm-4.7-flash"`，主循环与全部旁调取同一个值。

## 请求参数约定

`NormalizedRequest` 字段（请求侧，Anthropic 线格式直通）：

- `route?`：适配器路由，缺省 `"anthropic"`。
- `model` / `maxTokens`：模型与输出上限。主循环 `maxTokens` 取 16384（步输出
  天花板——上限放宽不增加按量计费的成本，却避免长 turn 里 tool_use 半截被截断）。
- `system`：`string | TextBlockParam[]`。主循环传块数组，sideCall 类传字符串——
  SDK 两种都收，各自字节形态原样上线。
- `tools?` / `messages` / `temperature?`：undefined 字段在线参数里**整体省略**
  （`llm-anthropic.ts` 的 `toParams`：键不出现在请求体里，字节等价的细节之一）。
- `purpose?`：仅 sideCall 强制；派发前剥除。

主循环请求（`core/agent.ts` 的 step 循环）的组装：`route = llmRoute`、
`model = MODEL`、`system` 为请求时现算的块数组、`tools` 为本 step 的注册表
准入集 + MCP 工具、`messages` 取 `sessionLog.derive({ forModel })` 投影并打缓存
断点、`signal` 挂 turn 级 `AbortController`。

## retry 策略

`retry.ts` 两件：

- `isRetryable(error)`：只认瞬态——HTTP 429（限流）/ 503 / 529（overloaded）、
  `ECONNRESET` / `ETIMEDOUT`、message 含 "overloaded"。4xx 参数错等重试也不会好，
  直接抛。
- `withRetry(fn, maxRetries = 3)`：指数退避 `min(1000 × 2^attempt, 30000)` 加
  随机抖动（防同刻重试雷群），每次经 `printRetry`（`interaction/ui.ts`）出提示。

挂点在主循环：`withRetry` 包住「**建流 + 聚合**」整段——重试时旧流已死，必须
重建整个流（已打印的半截文本不缝合、重打）。另有一层 SDK 自带重试
（`llm-anthropic.ts` 构造器，默认 2 次）：env `MINI_AGENT_SDK_MAX_RETRIES=0`
可在测试里封掉它，否则 SDK 先吞失败，mock 注入的 429 永远到不了自家的
`withRetry`。

## Anthropic 适配层

`llm-anthropic.ts` 导出 `AnthropicAdapter` 与 `llmAnthropicPlugin`（注册到
`"anthropic"` 路由）。客户端读 `ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL`。

**流式 `stream()`**：`messages.stream` 的 SSE 事件逐一翻译为 `StreamChunk`——
`content_block_start` → `block-start`（tool_use 块携带 id/name，聚合器建块必需）；
`content_block_delta` 的 `text_delta` / `input_json_delta` → `text-delta` /
`tool-call-delta`；`content_block_stop` → `block-end`。usage 四计数的线位置：
input / cacheRead / cacheCreation 在 `message_start`，output 在 `message_delta`
（与 SDK finalMessage 合并口径一致）；`message_stop` 时一次性发出
`usage` + `finish`（stop_reason）。

**旁调 `sideCall()`**：`messages.create` 非流式。线格式 `stream:false` 被 mock
断言锚定必须原样保留——这是适配器覆写 sideCall 的唯一理由。

## 流聚合与 fail 语义

`llm.ts` 的 `assembleStream(chunks, onText?)` 把 chunk 流折成 `Settlement`：
content 块数组 + usage 四计数 + finishReason。工具入参在 `block-end` 时
`JSON.parse`——空串视作 `{}`（无参工具的合法形态）。`onText` 是 text-delta 的
直通口（主循环的流式打印）。

fail 三条线：

1. **残缺 tool_use 降级不炸流**：块收尾 JSON 解析失败（步输出撞 `max_tokens`
   被截断、或上游流残缺）时跳块记账进 `droppedToolUses`，turn 照常收敛；主循环
   逐条出告警（上限放宽后此路应趋沉默，再响即上游流残缺，追责有据）。
2. **路由缺失 fail-loud**：`stream` / `sideCall` 查不到适配器直接抛
   `[mini-cordis] no llm adapter registered for route "..."`。
3. **消费方各自 fail-closed**：auto 分类器先 `hasRoute(defaultRoute)` 探测，无
   路由不发起请求、按"分类器不可用"走人工确认/headless 拒绝；compaction 无 llm
   runtime 抛错、摘要空文本抛错（压缩轮失败向上返回 false）；goal 评估器
   catch 一切异常按 NOT_MET 处理；memory selector 失败静默（召回是尽力而为，
   不阻塞主循环）。

## 消费方接缝一览

| 调用方 | 入口 | 备注 |
|---|---|---|
| `core/agent.ts` 主循环 | `stream()` + `assembleStream` | withRetry 包建流+聚合 |
| `approval/auto-approval.ts` | `sideCall` ×2（两段） | 信号挂 `PreExecCall.signal` |
| `compaction/compaction.ts` | `sideCall` | warm-prefix 前缀复用 |
| `core/autonomy-plugin.ts` | `sideCall` | goal 裁决 |
| `memory/memory-plugin.ts` | `sideCall` | turn 边界异步 prefetch |
| `plugins/adapter-echo.ts` | 注册 `"echo"` 路由 | 教学锚：sideCall 可从 stream 推导 |
