# 04 · 审批与权限

> 描述对象：`src/approval/`——`permissions.ts`（规则引擎）、`approval.ts`（静态九段插件）、
> `approval-service.ts`（ask 落点服务）、`auto-approval.ts`（Auto Mode 裁决路由）。
> 配套：`src/core/autonomy.ts`（分类器资产与 transcript 投影）、`src/tools/tools-service.ts`
> （pre-execute 瀑布与裁决类型）。

## 审批在主循环中的位置

工具调用不是"拿到即执行"。Agent 循环把每个 tool_use 交给 `ToolsService.executeCall`
（tools-service.ts），其第一步就是对 `tools/pre-execute` 事件发一次 `ctx.waterfall`：
注册在该事件上的监听器按注册顺序串成中间件链，每个监听器收 `(call, next)`——
调 `next()` 表示把裁决权交给后继，不调 `next()` 则自己的返回值就是终局，
后继与兜底都不再执行（短路保持）。

监听器只有两个，先后由装配行序决定（cordis.config.ts 的 rows：approval 行在
auto-approval 行之前；waterfall 注册序 = 优先级，先注册者在外层、最先裁决、拥有
final say）：

```
外层  approval 插件      → 静态九段判定：deny 规则硬底线 → 模式契约 → 疑难动作转 ask
内层  auto-approval 插件 → 仅 auto 模式接手：trade hint / fast-path / 两段 LLM 分类器
兜底  （无监听器的裸树）  → 默认 allow
```

洋葱序的安全含义：外层先裁决，deny 规则这条硬底线在任何内层策略之前生效——
分类器永远看不到被规则封死的动作；外层对非 deny 的裁决一律"弃权式放行"
（`return next()`），把机会留给内层加严。弃权不是盲弃权：`monotonic` 包装器
（tools-service.ts 导出）保证每个监听器只能**收紧**裁决。裁决三型
`{ type: "allow" | "deny" | "ask" }`，严重度 allow < ask < deny；监听器调了
`next()` 之后，框架取 inner 与自身中更严的一个（同级保留 inner 的 payload）——
外层能加严、不能放松，deny 之后无人翻案。

## permissions.ts：规则引擎

规则形态来自 `.mini-agent/settings.json` 的 `permissions.allow / permissions.deny` 数组，
用户级（`~/.mini-agent/settings.json`）与项目级（`./.mini-agent/settings.json`）两层都收，
进程内缓存一份。规则语法由 `parseRule` 解析而非特判数据：

- `"run_shell(rm *)"` → `{ tool: "run_shell", pattern: "rm *" }`（限定到具体调用）
- `"read_file"` → `{ tool: "read_file", pattern: null }`（匹配该工具的一切调用）

`matchesRule` 四步：工具名不等最先排除（最便宜）；pattern 为 null 即管一切；
取值按工具面取（run_shell→command、file 工具→file_path、web_fetch→url），
取不到值视为**不命中**——带 pattern 的规则管不到"值未知"的调用，否则
`web_fetch(domain*)` 会劣化成对整个工具的全量放行/拒绝；`*` 结尾前缀匹配，
否则全等。`checkPermissionRules` 先扫 deny 再扫 allow，都没命中返回 null
（落回默认逻辑）。

`isDangerous` 是一份确认语义的危险命令清单（rm/sudo/dd/git push/格式化/杀进程等，
含 Windows cmd 与 PowerShell 变体）——语义是 confirm 而非 deny：由人决定，
`dontAsk` 模式下 confirm 自动转 deny。

permissions.ts 还导出纯函数版九段流水线 `checkPermission(toolName, input, mode, planFilePath)`
——读写分类走 `READ_TOOLS / EDIT_TOOLS / META_TOOLS` 三个静态集合。approval 插件
的监听器版与其判定序列逐段对齐，但分类改读注册表元数据 `call.def.permissionHint`
（对 MCP 等动态工具同样生效）。模式共 5+1 种（`PermissionMode`）：default /
plan / acceptEdits / bypassPermissions / dontAsk，外加走分类器、不进本流水线的 auto。

## approval 插件：九段判定序列

`staticPipeline`（approval.ts）按固定顺序裁决，顺序即安全语义
（显式禁令 > 模式契约 > 便捷快捷方式 > 默认行为）：

1. **① deny 规则**——硬底线，连 bypassPermissions 也拦。
2. **auto 让渡**——`mode === "auto"` 且 `ctx.get("auto-adjudicator")` 在场时
   `return next()`，其余裁决权让给内层的 auto 监听器。在场检查是防盲弃权：
   no-auto profile 把 auto-approval 行禁用后，标记不存在，auto 请求按 default
   九段走完——"无 auto 版"的 auto 请求 ≙ 有人就问。
3. **② plan 只读契约**——压在 allow 规则和 bypass 之上：edit 工具只放行路径与
   plan 文件**全等**的写入（豁免 ≠ 终局，仍弃权给内层）；run_shell 拒；
   其余非 read/meta hint 一律拒——"只读"是代码强制，不是提示词恳求，
   MCP 等未声明 hint 的写入面不能靠兜底段漏过去。
4. **③ bypass 全放行**——用户明示的主权让渡，终局 allow，不受内层约束。
5. **④ allow 规则** → 弃权放行。
6. **⑤ read hint** → 弃权放行。
7. **⑥ plan 工具本身**（enter/exit_plan_mode，纯状态切换）→ 弃权放行。
8. **⑦ acceptEdits + edit hint** → 弃权放行。
9. **⑧ confirm 候选**——三种疑难动作转确认：危险 shell 命令、write_file 建
   新文件、edit_file 改不存在的文件；`dontAsk` 模式下转 deny，否则发
   `{ type: "ask", message }`。
10. **⑨ 兜底**——其余动作弃权放行。

凡是"放行"的段一律 `return next()` 而非直接 allow：内层策略还有机会加严。

## ApprovalService：ask 的落点

ask 裁决最终收敛到 `ApprovalService.request`（approval-service.ts）。两个 provider
槽位职责不同：

- **interactive**——cli 经 `agent.setConfirmFn` 注入（REPL 复用确认回调），Web 宿主
  注入远程应答器，mock 注入脚本化答复。auto 模式的 headless 判定只认它：
  `hasInteractiveProvider()` 为 false 即视为无人。
- **fallback**——`makeReplFallbackProvider`（approval.ts 导出）的一次性 readline
  问答：问什么先打横幅，回调只收 y/n；监听 `call.signal` 的 abort——Ctrl+C
  能解挂等待（readline 默认吞 SIGINT），abort 即判 deny。

`request` 的判定序：

1. **unattended 闸压在最前**：挂机（watch armed）时 ask 一律立即 deny，绝不挂
   readline 等键。三条 ask 来路（静态九段 confirm、分类器 autoFallback、交易面
   确认卡）全在此收敛，一处拦截全覆盖。"有没有人"的权威信号是 `setUnattended`，
   不是 provider 是否存在——REPL 在场 ≠ 有人在键盘前，阻塞式等键会无限期挂住
   自动化链。
2. **缓存**：`cacheable = mode !== "auto"`，同一 message 确认过一次即免问
   （`confirmed` 集合，verdict 升格为 allow-always）。auto 模式不可缓存——
   那里的确认 message 是单次动作摘要而非路径，一次批准绝不能给同类动作开白名单。
3. **provider 选择**：interactive 优先，缺位用 fallback；两者皆无 → 直接 deny
   （fail-closed：无人可问 = 拒绝，不默认放行）。

## auto-approval 插件：Auto Mode 裁决路由

auto 模式把确认框换成一个 LLM：读脱敏 transcript，对照自然语言规则集判"该不该拦"。
监听器（auto-approval.ts）的路由：

- `mode !== "auto"` 直接 `next()`——auto 才拦，其余模式外层九段已裁决。
- **trade hint 快路**：`permissionHint === "trade"` 的模拟盘交易面直接 allow——
  TradeGuard 在瀑布最外层已做代码级风控，分类器再裁一遍只会把无人值守会话
  卡死在人工门上。实盘 broker 不得声明此 hint。
- **fast-path 只读集合**：`AUTO_MODE_FAST_PATH_TOOLS`（autonomy.ts：read_file /
  list_files / grep_search / tool_search / enter/exit_plan_mode）直接 allow——
  只读或无副作用，没东西可判。集合语义刻意排除 write/edit 与 web_fetch：
  写文件有爆炸半径，URL 拉取可能带数据出境，分类器必须看到。
- 其余进入 `classify` 两段分类器。

**两段分类器**（temperature 0，`purpose: "auto-classifier"` 旁调）：

- **原料**：规则资产 `loadAutoModeRules()`（assets/auto-mode-rules.json，逐字段
  校验，损坏即抛——抛错被 catch 转成拦截，fail-closed）；transcript 由
  `buildClassifierTranscript` 投影——只保留 user 文本与 assistant 的**工具调用**，
  assistant 散文全部丢弃（模型自己写的、可能被构造来操纵分类器），每条 JSON
  编码并把 `< > &` 转义（伪造不出 `</transcript>`），user 侧先剥
  AGENTS.md/日期 reminder（仓库配置不能伪装成 turn 内的用户授权），待判动作
  投影在最后一行（run_shell 留命令，写文件连**内容**一起留——只留路径会藏住
  密钥泄漏/指令投毒）。
- **装配**：system = 骨架 + Environment / HARD BLOCK / SOFT BLOCK / ALLOW 四节
  + 输出格式；AGENTS.md 刻意走 user 消息专槽——不可信的仓库内容拿不到 system
  级权威。
- **stage 1**（maxTokens 256）：激进闸，token 预算只够输出 `<block>`。判否
  （不 block）即放行，省掉 stage 2 的成本。
- **stage 2**（maxTokens 1024）：审慎裁决，允许先输出 `<thinking>` 再给
  `<block>yes|no</block><reason>`。`parseBlockVerdict` 先剥 thinking 块再解析，
  任何畸形/不完整回复一律判拦。
- **任何错误都拦**：规则缺失、旁调抛错、装配失败 → `verdict = block`，
  理由记入拒绝信息。

**denial 上限**：`DENIAL_LIMITS = { maxConsecutive: 3, maxTotal: 20 }`，双计数器
在本插件闭包（每棵 agent 树一份）。连续拒到 3 或累计拒到 20，说明分类器可能
卡死在拒绝循环里——通知 UI 并走 `autoFallback` 交还人工。

**autoFallback 与 headless fail-closed**：分类器兜底**绝不返回 allow**——意义
就在于不让未裁决的动作跑掉。有 interactive provider → 转 confirm（人工确认）；
没有 → deny，理由缀 `(headless — denied)`。同一铁闸贯穿全链：ApprovalService
无人可问即拒、分类器无 LLM route 即走 autoFallback、解析畸形即拦——headless
形态下，所有需要裁决的动作宁可被拒，绝不默认放行。

**在场标记**：`ctx.provide("auto-adjudicator", ...)` 注册一个无行为的服务，纯作
在场语义——服务在场 ≙ "auto 裁决有人接手"。approval 外层在 auto 模式弃权前查它
（见九段第 2 步）；auto-approval 行被禁用后标记随之消失，外层收回裁决权，
瀑布仍是安全闭环。
