# 06 · 工具系统

> 描述对象：`src/tools/`——`tools.ts`（schema 单一来源）、`tools-service.ts`
> （注册表 + 执行管线 + when 准入 + 看门狗）、`core-exec-tools.ts` /
> `core-fs-tools.ts` / `core-meta-tools.ts`（内置工具族）、`fs-patch.ts`
> （apply_patch 纯函数核）；`src/plugins/when-gate.ts`（when 锚定插件）。

## 工具定义形态

注册表公民是 `ToolDefinition`（tools-service.ts）：

| 字段 | 作用 |
|---|---|
| `name` / `description` | 模型面身份与说明 |
| `parameters` | JSON Schema（请求体 `input_schema`） |
| `permissionHint?` | 权限瀑布的读写分类：`"read" | "edit" | "exec" | "meta" | "trade"` |
| `deferred?` | 不随 schema 广告，`tool_search` 命中后才激活 |
| `snippable?` | 结果可剪（压缩 T2 snip 的对象集合，见 05） |
| `execute(input, exec)` | 执行体：返回字符串（永远 resolve、不抛） |

schema 数据的单一来源是 `tools.ts` 的 `toolDefinitions` 数组
（`ToolDef = Anthropic.Tool & { deferred? }`）：**数组顺序 = 注册序基准 = 请求体
tools 数组序**。内置插件用 `schemaOf(name)` 按名取回三件套
（description/parameters/deferred）就地组装定义——schema 改一处，广告与注册
同步。`ToolExec` 是 agent 循环借给工具的运行时资源：`readFileState`
（read-before-edit 簿记）、`dispatch`（agent 的魔法名分发链）、`signal`
（在途请求的中断信号）。

## 注册与广告：注册表投影 = 广告视图

`ToolsService.register(def, options?)`（tools-service.ts）返回 disposer（只删
自己的注册，幂等）；插件内调用经 fiber effect 自动收集——**插件卸载，工具从
模型视野消失**。同名重复注册 fail-loud 抛错。`list()` 返回注册序快照，
`get()` 按名取定义。

广告是注册表的投影，不是另一份状态：

- `getActiveToolDefinitions`：非 deferred 全量 + 已激活的 deferred，
  deferred 标记剥掉后进请求体——大多数会话用不到的工具不占提示词空间。
- `getDeferredToolNames`：还没激活的 deferred 名单，拼进 system 提示，
  模型才知道去搜什么。
- 激活态 `activatedTools` 是模块级共享集合（跨 Agent 实例生效：主对话激活
  对后续所有请求含子 agent 生效）；`tool_search` 激活的同时以
  `meta/note key="activated-tools"` 落会话日志——resume 重放后仍广告
  （见 07）。

工具输出统一经 `truncateResult`：上限 50000 字符，保留头尾、砍中间——
编译错误摘要、测试统计这类关键信息往往在末尾。

## 执行管线：executeCall

```
snapshotArgs → tools/pre-execute 瀑布（monotonic，只能收紧）
  ├─ deny  → denied 结果（announce 供 UI 留痕）
  ├─ ask   → ApprovalService.request（无审批服务 = fail-closed deny；
  │          无人值守自动拒也带 announce）
  └─ allow → 执行 → truncateResult → tools/post-execute 瀑布 → result
```

要点：

- **输入快照**：`structuredClone` 一份 input 给监听器与审批记录（同一份不可变
  视图），执行用原始 input。
- **分发序**：`exec.dispatch` 优先——agent 循环的魔法名链（plan/skill 等
  工具的真身在 agent 层，注册表只挂 schema 占位）；无 dispatch 才走注册表
  `execute`；两皆无名 → "Unknown tool" 字符串。
- **TurnConclusion**：工具可经 dispatch 自结 turn——`concludeTurn: true` 使
  本 step 后收敛；`dropBatch` 丢弃本批 tool_result 回灌（clear-and-execute
  清历史后批次里的结果没有对应 tool_use，孤儿化会 400）；`nextTurnInput`
  注入 inbox 由 drain 循环开新 turn 消费。结论原样上浮，输出不进批次、
  不做截断。循环只认识这个对象，不认识任何工具的私有状态位。
- **post-execute**：监听器可改写输出（block 带反馈 / guard 追加提醒）；
  payload 携带 input——同参重复侦测（repeat-guard）的键。
- **pre/post 都是 `ctx.waterfall`**：无监听器的裸树零成本直通（inner 默认
  allow / 原样输出）。

## 看门狗：墙钟硬解

`toolWatchdogMs`（env `MINI_TOOL_TIMEOUT_MS` 覆盖，缺省 10 分钟）+ 
`withToolWatchdog`（tools-service.ts 导出）：driver 级墙钟竞速——超时 reject
（agent 循环 catch 转成 error tool_result，turn 继续），败者的后续
resolve/reject 一律丢弃。两条边界须知：孤儿**不会被打断**（审批 readline
仍会挂着等人按键，迟到的 y 仍会执行写入）——看门狗是把 driver 从等待里
解放出来，不是终止器；孤儿 reject 被 `.catch(() => {})` 吸收，不变成
unhandled rejection。能吃满 10 分钟的只有结构性挂死，常规工具各有更短的
自有超时。

## 内置工具族

**core-exec-tools**（exec 面）：

- `run_shell`（hint exec、snippable）：异步 `spawn(shell: true)`，POSIX
  detached 成组长、stdin 关闭（读 stdin 的命令立刻 EOF）。30s 超时触发
  `killTree`——win32 走 `taskkill /pid /T /F` 杀整树，POSIX 负 pid 杀进程组
  （timeout 只杀直接子进程时，孤儿握住 stdio 管道会吊死等待方）；再给 5s
  宽限期硬解。输出从流里自己收（上限 5MB），**契约是永远 resolve 字符串、
  不抛**——失败也格式化成文本（exit code + stdout/stderr）。
- `web_fetch`（hint read）：30s abort；HTML 剥 script/style/标签、还原实体、
  压空白（模型看纯文本省 token）；`max_length` 缺省 50000 截断。

**core-fs-tools**（fs 面；`applyPatch` 为显式 opt-in 的插件 config）：

- 五件套：`read_file`/`list_files`/`grep_search`（hint read、snippable）、
  `write_file`/`edit_file`（hint edit）。read_file 输出带行号；list_files 走
  glob（忽略 node_modules/.git，截 200 条）；grep 优先系统 grep，失败退回
  JS 遍历（Windows 无系统 grep），上限 100 条。
- **read-before-edit 守卫**：`exec.readFileState`（路径 → 上次读取的 mtime）。
  写/编辑已存在的文件必须先读过、且读后未被外部改过（mtime 不符返回警告
  要求重读）；写/编辑成功后回写 mtime——防"自己上次写入被误判成外部修改"
  的自伤。新文件跳过（没东西可读）。簿记失败不毁一次成功的读写（stat 单独
  包 try）。
- `write_file` 自动建目录；落进记忆目录时自动重建 MEMORY.md 索引
  （模型只管写，索引机器维护，非关键路径静默跳过）。
- `edit_file`：弯引号容错匹配（LLM 偶发把直引号写成弯引号），命中返回文件
  原始子串、替换保持原有字符风格；old_string 必须唯一命中；用 split/join 做
  字面量替换（`String.replace` 会把 `$&`、`$1` 当替换模式展开）；返回语义
  diff（hunk 头 + 增删行，非逐字符 diff）。
- `apply_patch`（fs-patch.ts）：Codex 风格补丁（Add/Delete/Update File、
  Move to、@@ context、End of File 锚）。**预检语义是红线**：`parsePatch`
  纯解析不读盘（语法错抛带行号的 `PatchParseError`）；`applyHunks` 全程在
  原文上搜索、四轮宽松匹配（精确 → 去尾空白 → 去两端空白 → Unicode 标点
  映射）、EOF 锚只探尾候选、失败返回结构化数据不抛不留半成品。编排层
  `applyPatch`：**整张补丁先全量预检**（语法 / 文件存在性 / 每个 hunk 匹配），
  任一失败 = 整体拒绝零变更；通过后按序落盘，首个 I/O 失败即停、**不回滚**，
  结果如实报告已应用部分。

**core-meta-tools**（meta 面）：`enter_plan_mode` / `exit_plan_mode` / `skill`
注册 schema 占位（`magicFallback` 执行体——真跑到注册表即路由异常报错），
注册它们只为保住**广告顺序**这条生命线（注册序 = toolDefinitions 数组序 =
请求体 tools 数组序）；`agent` 工具由 subagent 插件注册真身。`tool_search`
是真身：子串匹配 deferred 工具的名与描述，命中即 `activateTools` +
meta/note 落日志，直接返回完整 schema 让模型立刻会用。

## when 准入：每 step 的条件工具

`register` 的 `options.when` 是**注册策略而非 definition 数据**——definition
走白名单投影进请求体，when 留在注册表层，永不上线。`ToolsService.resolve`
（tools-service.ts）在每 step 准入解析：

- 带 when 的注册逐个**串行 await**；任一谓词抛错 → 包成 `ToolActivationError`
  ——step 准备失败，turn 以错误收场（与请求失败的既有传播路径同路），
  **fail-closed，绝不静默隐藏**。声明与分发双门：false = 本 step 既不广告
  也不可执行（执行侧由 `admits` 挡）。
- 每个谓词之后查在途信号——取消优先于谓词结果（长谓词随 turn 取消）。
- 未带 when 的工具天然准入；零 when 注册表上这是零成本路径。
- 返回 `ResolvedToolSet`（集合在 resolve 时刻冻结；step 内中途注销的注册由
  registry-get 兜底：get 不到 = Unknown tool）。

条件不得改动注册表或启动工具工作。`when-gate.ts`（plugins/）是契约的
锚定插件：`open_gate`（门关时可见）/ `gated_probe`（门开时可见）双 when 门，
联合锚定"广告线翻转 + 分发门拒绝"；`probeOnly` 形态只注册关着的
gated_probe，配 core 行全关即"全排除"。

## 新工具接入清单

1. **schema**：在 `tools.ts` 的 `toolDefinitions` 按注册序位置追加
   `ToolDef`（name/description/input_schema；偶尔用到才开 → 加 `deferred: true`）。
2. **注册**：插件 `apply` 里 `ctx.require<ToolsService>("tools").register`，
   `schemaOf` 取 schema，填 `permissionHint`（决定审批瀑布九段与 Auto Mode
   路由）、必要时 `snippable`；execute 永远 resolve 字符串、不抛。
3. **顺序敏感**：确认注册序与 `toolDefinitions` 数组序一致（请求体 tools
   数组序的稳定性），动前先跑 mock 回归。
4. **副作用面**：写类工具接 `exec.readFileState` 守卫；长任务自设超时
   （看门狗 10 分钟只是墙钟兜底）；输出过大交给 `truncateResult`，
   结果可丢则标 `snippable`。
5. **危险动作**：需人工确认的路径不自己弹窗——让审批瀑布的 confirm 候选段
   或专用 hint 接管；模拟盘交易面用 `permissionHint: "trade"`（实盘不得用）。
6. **条件可见**：仅特定状态可用的工具用 `options.when`，并接受"谓词抛错 =
   step 失败"的 fail-closed 语义。
7. **验证**：`npm run mock` 全链回放 + `npm run snapshot` 快照对拍。
