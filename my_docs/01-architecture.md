# 01 架构全景

> 读完本篇应能回答三件事：这个仓库装的是什么、它是怎么被组装起来的、
> 一次对话在内部经过哪些站。cordis 地基的机制细节归 02，主循环细节归 03。

## mini_agent 是什么

mini_agent 是一个从零自研的终端 LLM agent 框架（TypeScript，"mini agent"）：
会话循环、工具系统、审批瀑布、上下文压缩、技能/子代理/记忆等能力，全部做成
**插件**，由自研的插件化服务容器 **mini-cordis** 装配运行。装配语义只有一句话：

> 一份声明式**行清单**（装什么、什么配置）经 loader 解析成一棵 **fiber 树**，
> 树上每个节点是一个插件实例，服务（工具注册表、会话日志、LLM 运行时……）
> 都挂在同一棵树上供按名读取。

框架本体不认识任何具体业务域。业务域（如 A 股量化域）通过 profile 机制
缝接：换 profile 即换产品形态，框架代码零改动（域代码随域维护，不在本仓）。

两个消费面共用同一框架：终端会话（`dist/cli.js`，REPL / one-shot / 挂机）与
mock / 快照验证（`npm run mock` / `npm run snapshot`，罐头 LLM 输出零 key 回放）。

## 仓库地图（my_src）

| 路径 | 职责 |
|---|---|
| `cli.ts` | 终端入口：参数解析（模式旗标 / profile / patch）→ Agent 构造 → REPL / one-shot / web / goal |
| `cordis.config.ts` | 总装配点：插件表、行清单四层、profiles、`buildRows`/`formatRows` |
| `run-mock.mjs` | mock 场景运行器（罐头 LLM 输出驱动全链；兼单场景快照录制/回放） |
| `run-snapshot.mjs` | 快照对拍总驱动：每场景一个子进程（HOME 沙箱），退出码汇总是验收线 |
| `snapshot-lib.mjs` | 快照 harvest / 逐字节 diff 库 |
| `mcp-demo-server.mjs` | 最小 stdio MCP 服务器（MCP 场景的外部服务面，脚手架） |
| `src/` | 框架本体（分层见下） |
| `tests/` | 框架单测（node --test） |
| `snapshots/` | 框架快照（业务域快照随域，双根扫描自动并入） |

`src/` 分层：

| 目录 | 职责 |
|---|---|
| `core/` | cordis 地基（context/fiber/events/scope/reflect/registry/service/loader）+ agent 主循环 + autonomy（规则层与插件层）+ prompt/system-prompt |
| `approval/` | 权限规则、审批瀑布插件、审批服务、Auto Mode 分类器插件 |
| `compaction/` | 单一 token meter、启发式估价、四层压缩管线、工具配对 |
| `tools/` | 工具注册表与执行管线、内置工具族（fs/exec/meta） |
| `session/` | 会话事件日志（唯一存储）与 JSONL 持久化 |
| `llm/` | LLM 运行时（路由分发、sideCall、retry、SDK 适配、mock 适配） |
| `skill/ subagent/ memory/ mcp/ schedule/ guard/ plugins/` | 能力插件与服务行化 |
| `interaction/` | REPL 命令注册、UI 渲染服务、system prompt 分节 |
| `host/` | Web 宿主（HTTP/WS 服务）与 webui（React 前端、投影） |
| `util/` | frontmatter 解析等杂项 |

## 装配流水线

### 行清单四层

一行配置（`loader.ts` 的 `Row`）= `{ id, name, config?, disabled?, isolate? }`：
`id` 是配置身份（分层去重键），`name` 是实现入口（在插件表里查）。清单分四层
叠加，同 id **后写胜、整行替换**（不做字段合并——这是 loader 的固定语义，
patch 想改 config 必须连 name 一起写全）：

| 层 | 出处 | 内容 |
|---|---|---|
| base | `cordis.config.ts` 的 `baseRows` | 全能力清单；行序 = 激活序 |
| app | `appRows(host)` | CLI 装配层：把宿主桥/选项作为同 id 行的 config 覆盖 |
| profile | `profiles` 表 | 命名补丁（值可以是行数组，也可以是 `(host) => Row[]` 工厂） |
| extra | 调用方追加（`--patch` / 测试） | 最后落笔，赢过一切 |

两条由行序背书的生命线（分层/patch 都不许打乱）：

- **工具广告序**：`core-fs` / `core-exec` / `core-meta` 三行的相对位置 = 请求体
  tools 数组顺序（注册表 `list()` 按注册序返回）。
- **审批瀑布序**：事件监听器按注册序形成洋葱层，`approval` → `auto-approval`
  的行位决定"外层硬底线、内层分类器"的嵌套关系；guard 家族（`repeat-guard`、
  `guard`）钉在 approval 之前（外层卫生/风控）。

base 层还驻留着一批 `disabled: true` 的**占位行**（`host` / `guard` / `market` /
`news` / `signals` / `broker` / `watch` / `datastore`）：loader 对 disabled 行在
resolve 之前跳过，占位不需要插件实现，但它们钉住了瀑布序与 dump 输出的形状——
上层 profile 用同 id 整行覆盖即可启用，行位不动。

`mergeRows` 铺平时 Map 按 id 覆盖、键序取首现位——覆盖不改行位，顺序生命线
因此天然稳定。`buildRows` 把四层铺平为最终行表（`formatRows` 给出文本视图，
即 `--dump-config` 的输出）。

### 宿主能力面

`Agent` 构造时经私有 `host()` 提供一份 `AppHost` 能力面（`cordis.config.ts`
定义接口）：`parentMode` / `isSubAgent` / `customSystemPrompt` / `commands` 桥 /
`inject` / `wake` / `requestExit` / `getBudget` / `getMaxTurns` / `addTokens` /
`agentId` / `isBusy` / `sendText`。**接线知识在 config 侧**：app 层与工厂形态
profile（如 web）的工厂从宿主取桥接进行清单；Agent 类只提供能力，不决定装什么。

### loadRows 解析挂载

`Agent` 构造流：`new Context()` → `buildRows` → `loadRows(cordis, rows, resolvePlugin)`。
`loadRows`（`loader.ts`）逐行做：同 id 去重（后写胜）→ disabled 跳过 →
`resolvePlugin(name)` 查静态插件表 → `ctx.plugin(plugin, config)` 挂载。
`isolate` 行声明把指定服务 shadow 到本行专属槽（多实例模式）。

挂载结果是一棵 fiber 树：服务行在前（`plugins/services.ts` 把基础设施逐个包成
零依赖插件行，构造即 provide，所以行序 = 服务可用序 = 后续能力行的依赖就绪序）；
能力行随挂载执行 apply，向注册表注册工具、监听器与服务。依赖未就绪的插件扣在
pending，后续行的 provide 会精确唤醒——**书写顺序不影响最终激活，但行序决定
注册序**。运行态视图用 `dumpTree` 查看。

## profiles

| profile | 效果 |
|---|---|
| `full`（默认） | 空补丁 = base 原样 |
| `no-auto` | `auto-approval` 行替换为 disabled——分类器整体下线；auto 模式下危险动作直落人工确认（headless 则拒绝），审批瀑布只剩 approval 外层 |
| `web` | 工厂形态：启用 `host` 行并接上 HostBridge（会话身份/忙闲/驱动入口） |

业务域 profile 不住在 `cordis.config.ts`：缝契约下由域目录的
`cordis.<域>.config.ts` 导出，启动时动态发现并入插件表与 profiles（见下节）。

## 一次 turn 的端到端旅行

以 REPL 输入一句话为例，穿过框架的全部站台：

1. **输入进站**：readline 回调先问命令注册表（`commands` 服务的 dispatch，
   斜杠命令与技能直调都在那侧）；谁都不认 → `agent.send(text)` → 文本入
   inbox 队列（`next-turn` 槽）→ `ensureDriver()` 唤醒驱动循环。
2. **驱动循环**（`agent.ts` 的 `runDriver`）：排空 inbox 即收敛
   （drain-at-convergence）——每个 turn 认领一批队列条目跑 `runOneTurn`，
   跑完队列空了就回到 idle。
3. **turn 开场**（maintenance 相位）：`ensurePersistence()` 惰性挂载 JSONL
   持久化与 inbox recorder；`agent/pre-step` 瀑布给插件一次改写/拒绝输入的
   机会（拒绝 = 本 turn 直接收敛）；文本经 `pushUser` 进日志（会话首条消息
   拼上 `buildUserContextReminder`：AGENTS.md + 日期）；认领定局落 `inbox/take`
   注记；T4 压缩检查（此刻最后一条消息是纯 user 文本，才切得动）；MCP 桥
   ensure（连接 + 同步工具注册表）。
4. **step 循环**（`runStepLoop`，running 相位）：一个 step = 一次 LLM 请求。
   每 step：step 边界认领 `next-step` 插话（steer）→ T1–T3 压缩管线 →
   `resolveStepTools` 算本 step 工具准入集 → `SystemPromptService.assemble`
   拼两块 system → `llm.stream` 流式请求（withRetry 包住建流与聚合）→
   usage 四计数入账 + token-meter 锚定 → assistant 消息进日志。
5. **分岔**：响应无 `tool_use` → `agent/turn-stopping` 串行事件（goal 监听器
   可 steer 挽留或 block）→ `endTurn` 收敛，打印 cost。有 `tool_use` →
   budget 检查（超限给每个调用补一条拒绝 tool_result 再停）→ 逐个执行工具。
6. **工具执行**（`tools-service.ts` 的 `executeCall`）：输入快照 →
   `tools/pre-execute` 瀑布（外→内：repeat-guard 卫生层 → trade 风控 →
   approval 九段静态流水线 → auto 分类器；`monotonic` 包装保证监听器只能加严
   裁决）→ `ask` 裁决交审批
   服务（interactive provider：REPL 是 readline 问答，无人值守按 headless 规则）
   → dispatch 到注册表执行 → 输出截断 → `tools/post-execute` 瀑布（可改写/
   追加提醒）→ 大结果（>30KB）落盘 `~/.mini_agent/tool-results/` 留预览。
7. **回填循环**：tool_result 批次作为 user 消息回灌日志，进入下一个 step；
   直到模型不再调工具、budget 触顶、或工具签发 `TurnConclusion` 自结 turn。
8. **旁路面**（与主链并行发生）：JSONL 落盘（`session-jsonl`，首个 turn 挂载）；
   web Host 订阅日志广播推帧；`webui/projection.ts` 对同一事件流 fold 出
   侧栏投影（mode/turns/tokens/goal/loop/trades）。**请求组装与一切读取都走
   `session-log` 的 derive 投影——日志是唯一存储，没有第二份消息状态。**

## 业务域的挂接缝

业务域（如 A 股量化域）与框架的缝契约只有一个接触点：域目录下的
`cordis.<域>.config.ts` 导出 `{ plugins, profiles }` 两件套，`cordis.config.ts`
启动时动态发现该文件：文件在 → 并入两张表；缺席 → 纯框架启动；存在但损坏 →
import 抛错裸奔失败（fail-loud，不吞）。框架对业务域只取类型（import type
编译期擦除），零运行时 import——域代码与文档随域维护，不在本仓。

域挂进来后即框架公民：插件向工具注册表注册工具（经广告视图进请求体）、
监听 `tools/pre-execute` 瀑布参与裁决（行序=装配序，域插件自带风控层的
放在自己需要的位置）、经 `QuoteSource` 类能力接口注入数据源（同接口
多实现无感切换）。
