# 03 主循环与自治

> 一次 send 到 turn 收敛之间，agent 内部发生了什么。本篇覆盖：主循环骨架、
> prompt 组装、工具准入、usage 结算、Auto Mode、autonomy 双层分工、中断与
> 错误路径。压缩的内部机制归 05 篇，审批瀑布细节归 04 篇。

## 主循环骨架

入口面（`agent.ts` 的 `Agent`）：`send`（idle → followup；busy → 文本排
`next-step` 槽当插话）、`followup`（排 `next-turn` 开新 turn）、`steer`（排
`next-step` 并在 idle 时主动驱动）、`inject`（排 `next-step` 但**不唤醒**）。
所有入口都汇到 `ensureDriver()`：单驱动 promise，跑 `runDriver`。

`runDriver` 是 **drain-at-convergence** 循环：只要 inbox 有待消费条目就认领
一批（`claimTurnEntries`）跑 `runOneTurn`，排空即回 idle 并放行 `whenIdle`
等待者。abort 抛上来时补 `turn/end` 注记（resume 重放要 start/end 配对）后
再向外抛。

`runOneTurn` = 开场（maintenance 相位：持久化挂载 / pre-step 瀑布 / T4 压缩 /
MCP ensure）+ `runStepLoop`（running 相位）。**一个 step = 一次 LLM 请求**：

```
step 循环：
  认领 next-step 插话（steer，经 pre-step 瀑布可拒）→ pushUser
  turn/start 注记 → T1–T3 压缩管线 → resolveStepTools（工具准入）
  assemble system → llm.stream + assembleStream → usage 记账 → pushAssistant
  ├─ 无 tool_use：agent/turn-stopping（goal 可 steer 挽留 / block）
  │               → endTurn → 打印 cost → 退出循环
  ├─ budget 超限：给每个 tool_use 补拒绝 tool_result → endTurn("budget") → 退出
  └─ 有 tool_use：逐个 executeCall → tool_result 批次 → pushUser → 下一 step
```

工具自结 turn 走 `TurnConclusion`（`tools-service.ts`）：`concludeTurn` 收束本
turn，`dropBatch` 丢掉本批 tool_result（plan 的 clear-and-execute 清历史后批次
会孤儿化），`nextTurnInput` 排 `next-turn` 让 drain 循环开新 turn。循环只认识
这个对象，不认识任何工具的私有状态位。

## prompt 组装

system 不是一根手拼字符串，是**分节拼装**（`system-prompt.ts` 的
`SystemPromptService`）：每节自我描述 `{ id, order, group, render }`，服务负责
按 `SECTION_ORDERS` 升序稳定排序、分组拼接、`{{var}}` 严格插值（未知变量直接
抛错）、打缓存断点。分节（`interaction/prompt-sections.ts`）：

- **static 组**：`identity`（静态主体，来自 `prompt.ts` 的
  `buildStaticSystemPrompt`）→ 一块，尾打 `cache_control: ephemeral`。
  会话内不变，吃服务端前缀缓存（工具 schema 也在断点之前）。
- **dynamic 组**：`env` → `git` → `memory` → `agents` → `deferred-tools` →
  一块，无断点，逐请求现算；整体 trim 后为空则不出现（各节 render 返回 null
  即跳过）。`plan` 节由 Agent 自注册（读自身 mode/planFilePath 私有状态），
  只在 plan 模式渲染。

**CLAUDE.md 不进 system**（`prompt.ts` 的 `loadAgentsMd`）：从 cwd 沿父目录
逐级收集 `CLAUDE.md`（同目录 `CLAUDE.md` 兜底），`@import` 防环展开，加
`.mini-agent/rules/*.md`，经 `buildUserContextReminder` 包成 `<system-reminder>`
拼进**会话首条 user 消息**。理由有二：(a) 它是仓库内容，属不可信输入，不该
拿到系统级权威去覆盖规则；(b) system 静态主体是前缀缓存的根基，动态内容
（换目录就变、用户随时改）进静态块等于每次作废缓存。

请求侧（`runStepLoop`）：消息列表来自 `sessionLog.derive({ forModel })`（日志
投影，深拷贝安全）；`withCacheBreakpoints` 在最后一条消息的尾块补一个断点——
之前所有轮次留在缓存前缀，只有最新消息按全价处理（thinking 块内容不稳定，
跳过不打标）。system 编码后与日志里上一条 `system/message` 对比去重，变了才
append。

## 工具准入

每 step 由 `resolveStepTools` 解析一次工具集（`tools-service.ts` 的
`ToolsService.resolve`）：

```
wireTools = getActiveToolDefinitions(广告视图).filter(set.admits) + mcpTools
```

- **when 准入**：`register(def, { when })` 是注册策略（留在注册表层，永不上
  请求体）。resolve 时逐个串行 await 谓词；`false` = 本 step 不广告也不可执行；
  谓词**抛错 = 整个 step 准备失败**（`ToolActivationError`，fail-closed，
  绝不静默隐藏）；零 when 注册表上是恒真零成本路径。
- **deferred 过滤**：deferred 工具不随 schema 广告，`tool_search` 命中后激活
  （激活态是模块级全局，跨请求含子 agent 生效）；未激活者名单进 system 的
  `deferred-tools` 节当"目录页"。
- **声明与分发双门**：广告（请求体 schema）与执行（`stepToolSet.admits`）共用
  同一数组、在 resolve 时刻冻结。模型擅自调用 schema 没广告的工具 → 按
  `Unknown tool` 拒——只做可见性不做执行门是安全漏洞。`schedule_wakeup` 的
  显隐开关（dynamic loop 期 splice 进出广告视图）就作用在这条广告线上。

## usage 结算与压缩触发点

每次请求结算（`llm.ts` 的 `Settlement`）后，agent 侧做**四计数**累加：
input / cacheRead / cacheCreation / output 分开——缓存读按 0.1x、缓存写按
1.25x 计费，混在一起费用就是错的（`/cost` 与预算检查读这份账）。

同时 `recordUsage(usage, wireTools)` 进 token-meter（`compaction/token-meter.ts`）：
**锚 = 最近一次成功调用的 usage 总额**，仅当它不低于锚定时刻的全 heuristic
锚价（surface 估价 + tools 估价）才采信——混合口径防低估；锚定时刻 surface
尚不含本条 assistant 输出，输出本体作为后续 delta 计入。压缩换血或清历史后
`invalidateAnchor`，回落纯估计。广告线（wireTools）与锚定共用同一数组——同
step 字节一致，tools 估价才稳定。

压缩触发点只有两处：**T4** `checkAndCompact` 在 turn 边界（此刻最后一条消息是
纯 user 文本，重建的不变式才成立；放进 step 循环顶会切坏工具配对）；**T1–T3**
`runPipeline` 在每 step 发请求前零成本过一遍。四层递进的内部归 05 篇。

## Auto Mode

`--auto` 把确认框换成 LLM 分类器。裁决权在 `auto-approval` 插件
（`approval/auto-approval.ts`）：注册在 approval 之后 = waterfall 内层，外层
先做 deny 规则硬底线再 `next()` 放进来；监听器经 `monotonic` 包装，只能加严
不能放松。auto 模式下外层九段流水线在 deny 规则之后即弃权（查
`auto-adjudicator` 服务确认内层有人接手——`no-auto` profile 把 auto 行注释掉
后外层自己走完 default 九段）。

进入分类器前的三条快路（按序判定）：

1. 非 auto 模式 → 透传 `next()`。
2. **trade hint 快路**：`permissionHint === "trade"`（模拟盘交易面）直接
   allow——TradeGuard 在瀑布最外层已做代码级风控，分类器再裁一遍只会把无人
   值守会话卡死在人工门上。实盘 broker 不得声明此 hint。
3. **只读 fast-path**：`AUTO_MODE_FAST_PATH_TOOLS`（read_file / list_files /
   grep_search / tool_search / enter / exit_plan_mode）直接 allow。
   write/edit 与 web_fetch 刻意不在集合里——写有落盘半径，URL 拉取可能带
   数据出境，分类器必须看到。

两段式裁决（`classify`）：

- **stage 1 廉价闸**：`maxTokens: 256`、后缀 `suffix_stage1`，只够输出
  `<block>yes|no</block>`。判 no → 放行，省掉第二段。
- **stage 2 审慎裁决**：stage 1 拦下才跑；`maxTokens: 1024`、后缀
  `suffix_stage2`，允许先输出 `<thinking>` 再裁决。

分类器读的东西（规则常量都在 `core/autonomy.ts`）：

- **规则资产** `assets/auto-mode-rules.json`：`loadAutoModeRules` 逐字段校验，
  缺一个就抛（损坏必须 fail-closed）；`buildClassifierSystem` 拼成骨架 +
  Environment / HARD BLOCK / SOFT BLOCK / ALLOW 四桶 + 输出格式。
- **transcript 投影** `buildClassifierTranscript`："推理盲"记录 = user 文本 +
  assistant 的 tool_use（assistant 散文全丢——那是模型自己写的，可能被构造
  来操纵分类器）。`stripReminder` 剥掉首条消息里的 AGENTS.md reminder（防双重
  注入 + 防误认成用户授权）；`safeJson` 把 `< > &` 转成 `\u` 转义（敌意内容
  伪造不出一行记录、也注入不了 `</transcript>`）；`projectActionForClassifier`
  保留决定爆炸半径的部分（shell 留命令、写文件连内容一起留）。待判动作追加在
  最后一行。
- **AGENTS.md 走 user 消息专槽**：`classifierUserMessage` 把它 JSON 编码进
  `<user_agents_md>`——仓库内容拿不到 system 权威。

安全收口：

- **拒绝上限降级**：`DENIAL_LIMITS`（连续 3 / 累计 20）触发 → `autoFallback`。
- **headless 判定**：审批服务 `hasInteractiveProvider()`——有 interactive
  provider（人在键盘前）转人工 confirm；没有则直接 deny。兜底**永不返回
  allow**。
- **fail-closed 解析**：`parseBlockVerdict` 剥 thinking 后必须以完整的
  `<block>…</block>` 开头，截断/畸形/任何例外一律判拦；分类器调用或规则资产
  出错也转拦截。

## autonomy.ts 与 autonomy-plugin.ts 的分工

所有权三分：**服务持状态、监听器做决策、入口管生命周期**。

**`core/autonomy.ts` = 纯规则层**（无状态、可直接单测）：goal 提示词族
（`goalDirective` / `GOAL_EVALUATOR_SYSTEM` 三态 JSON 契约 /
`GOAL_TRANSCRIPT_FRAMING` 角色分离防注入 / `goalJudgeUserMessage`）、
`parseGoalVerdict`（容错解析，任何非法输出落 NOT_MET——评估器坏了不能误清
goal）、`GOAL_MAX_ITERATIONS`；loop 解析（`parseLoopInput` 三分支：前导间隔
token / 尾部 `every N 单位` / dynamic 自排程）、`isDailyWording`、
`OFFER_CLOUD_THRESHOLD_SECONDS`、`SCHEDULE_WAKEUP_TOOL`、`clampWakeupDelay`
（[60, 3600] 秒钳位）、`dynamicLoopDirective`、`LOOP_MAX_ITERATIONS`；以及
Auto Mode 分类器的全部提示词组装 / 投影 / 解析函数（见上节）。

**`core/autonomy-plugin.ts` = 插件接线层**：

- 三个服务：`ScheduleService`（`schedule/schedule.ts`：键控一次性定时器，同
  key 顶替；唤醒意图槽——工具侧 `requestWakeup`、边界侧 `takeWakeup` 读写隔
  一个 turn 边界）、`GoalService` / `LoopService`（纯状态 + 日志注记，定时
  一概不持有）。
- `schedule_wakeup` 注册为注册表公民（执行体带 `wakeupEnabled` 守卫防裸调；
  广告显隐在 agent 的工具视图上）。
- `agent/turn-stopping` 监听器（goal）：收敛点做三态评估——`met` 清状态放行、
  `impossible` block 停机、未达则 steer 回灌续命；budget 触顶或
  `GOAL_MAX_ITERATIONS` 到限停机。
- `agent/turn-end` 监听器（loop）：stopFlag / dynamic 无 wakeup（收敛）/
  budget / maxTurns / `LOOP_MAX_ITERATIONS` 五个停机口；否则
  `schedule.after` 定时，到点 `fireTick` → `bridge.wake(directive)` 注入
  inbox，drain 循环跑下一个 tick。

入口（Agent 的 `setGoal`/`pursueGoal`/`runLoop`）管首 turn 与 finally 收尾：
abort（SIGINT）绕过事件监听器，清状态必须由发起方兜底——stale goal/loop 不能
留着。

## 中断与错误路径

**cancel(cause)**（SIGINT 收口，`agent.ts` 的 `cancel`）：停 loop/goal 标志 →
`inbox.clear()`（打断后的下一条输入获得干净上下文，旧插话不在暗处生效）→
`abortController.abort()`（abort 在途 API 请求与工具执行）。busy 时经 ui 报告
cause——CLI 不再需要判忙和打印。

**取消 ≠ 失败**：分派前已 abort 的工具得到结构化文案 "tool call aborted
before dispatch"；执行中 abort 得到 "tool call aborted"。模型据
"aborted vs failed" 决定重试还是放弃——语义混掉会触发无意义的重试风暴。

**PersistError fail-closed**：会话日志未确认耐久落盘时，带病继续会让后续事件
全部悬空（resume 即丢段）。三个触发边界（pre-step 门、请求边界、工具边界
pre-execute）抛上来到 `runDriver` 后：整 turn 收敛、不外抛（无人值守纪律：
进程必须活着）；`turn/end` 注记在坏盘上写不进去，由 resume 侧
`repairUnclosedTurn` 兜底合成。

**孤儿 tool_use 防护**（历史污染 = 之后每个请求 400）：budget 超限时给每个
未执行 tool_use 补拒绝 tool_result 再停；工具批次被意外异常打断时，catch 为
每个无果 tool_use 补 isError tool_result 再上抛；单个工具的全包 try/catch 把
任何意外抛错转成 error tool_result。

**看门狗**：`withToolWatchdog` 墙钟竞速（缺省 10 分钟，env
`MINI_TOOL_TIMEOUT_MS`）。管线里任何结构性挂死（execSync 卡死、审批 readline
等人按键）只烧掉这一个工具的结果，driver 继续。注意它是"解放 driver"不是
"终止器"——孤儿继续挂着，迟到的人按仍会生效。

**崩溃留痕**：`installCrashRecorder` 在 uncaughtException / unhandledRejection
时先 `noteShutdown` 落一条 shutdown note 再 exit；优雅退出（SIGINT×2 / stdin
EOF）同款。关窗/强杀无钩子可挂——外部守护是另一层的事。
