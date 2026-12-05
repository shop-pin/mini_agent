# 10 · 交互面与 Web 宿主

> 描述对象：`src/interaction/`（ui.ts / ui-service.ts / commands.ts /
> commands-service.ts）、`src/host/`（host-webserver.ts 与 webui/ 六件）。

## 两种交互面

同一个 Agent 内核配两个宿主形态：

- **终端 REPL**：`UiService` 默认挂 `consoleRenderer`（`interaction/ui.ts` 的
  控制台实现）——流式文本直写 stdout、chalk 图标渲染工具调用、spinner 动画、
  cost 行、plan 审批四选项打印。slash 输入经 `CommandService.dispatch`，表里
  没有的输入透传给 agent。
- **Web UI**：`host/host-webserver.ts` 起一个只绑回环的 HTTP + WebSocket 服务
  （一元 RPC + 事件流），`src/host/webui/` 的 SPA 连上去。启用走 web profile：
  清单里 `host-webserver` 是默认 disabled 行，profile 工厂从宿主取
  `HostBridge`（`agentId` / `isBusy` / `sendText`——会话身份/忙闲/驱动入口）
  整行替换注入。构造时把 `ApprovalService` 的 interactive provider 换成远程
  转发器（浏览器作答），并把 `Agent.setPlanApprovalFn` 接到
  `HostService.requestPlanApproval`（cli --web 分支接线）。

混合形态（web profile 在、终端 REPL 也在）下两边都装渲染器：Host 先换
interactive provider，CLI 随后的接线覆盖它——**最后接线者生效**。

## interaction 层

**UiService**（`interaction/ui-service.ts`，服务 `"ui"`）分两面：

- **消息面（会话事实）**：`attachSessionLog()` 订阅 `session-log.onAppend`，
  `tool/call` 事件驱动工具调用渲染——引擎不直印工具调用，日志里有的事实 UI
  自己看得见，渲染顺序 = 日志顺序。
- **叙事面（状态旁白）**：info / error / cost / spinner / confirmation /
  sub-agent 横幅走 `ctx.ui.*`，引擎只说"发生了什么"，渲染器决定长什么样。
  `setRenderer(null)` = 静默（测试/headless 用）。assistant 流式文本走
  `text()`（增量，不经日志投影，否则与流式双打）。

渲染器接口 `UiRenderer` 九个方法；`consoleRenderer` 是默认实现。web 宿主的
`installNarrativeRenderer` 在其上复合一层：控制台照旧 + info/error/cost 加播
narrative 帧（见下）。

**命令注册与分发**（`commands-service.ts` + `commands.ts`）：命令 =
`{ name, description, run }`，`CommandService`（服务 `"commands"`）持有静态表 +
一个技能回退 resolver。`dispatch(input)`：非斜杠直接 false；`/name args` 切词后
静态表命中 → run，未命中 → 技能回退，都不认 → false（REPL 透传 agent）。
`handles(input)` 是 dispatch 的同步判定版（查表不 run）——web 侧先回
`{ handled }` 再 fire-and-forget。`commandsPlugin` 注册
clear / plan / cost / compact / memory / goal / loop / skills 八条，全部经
`CommandsBridge` 把 REPL 动词映射到 agent 能力（桥由 app 装配层注入）；长驻命令
（/goal /loop）在 handler 里 await 收敛，CLI 不需要知道谁阻塞。技能回退：
`userInvocable` 技能投影成命令——fork 型发提示词借模型之手调 skill 工具，
inline 型直接把 `resolveSkillPrompt` 的产物 send 进对话（与 skill 工具同源：
同一 registry、同一解析）。

## Host webserver

`HostService`（服务 `"host"`）——一元 RPC + 信封 + `/api/stream` 事件流。

**方法面**（`/api/<method>`；信封 `{ ok, value } | { ok, error }`，语义错误
HTTP 200 + `ok:false`——客户端按信封分支，不在传输层分支；未知方法 404 + 信封）：

| 方法 | 动词 | 语义 |
|---|---|---|
| `session.create` | POST | 幂等返回本树唯一会话 |
| `session.list` | GET | 恒返回单元素数组 |
| `session.prompt` | POST | `{ text }` → `{ accepted: true }` |
| `session.events?since=` | GET | 拉取版兜底（调试/回放对照） |
| `approval.decide` | POST | `{ id, verdict }` 浏览器作答工具审批 |
| `plan.decide` | POST | `{ id, choice, feedback? }` 四选项 |
| `commands.list` | GET | 静态命令 + userInvocable 技能（kind 标来源） |
| `commands.dispatch` | POST | `handles` 同步回 `handled`；run 不 await |

**accepted 语义**：`session.prompt` 调 `bridge.sendText(text)` 但 **不 await**，
立即回 accepted。结算由客户端看流观察，两个界碑——`turn/end`（正常收敛 + abort
补注）与 `meta/note key=prompt-error`（busy 拒后的非 abort 失败不会落 turn/end，
Host 主动补记进日志：失败的 prompt 也是会话事实）。bridge 拒绝（busy）时 RPC
信封直接报错，没有挂起。

**事件流 `/api/stream`**（WS，upgrade 只认此路径）：follow-first——先挂 live
订阅、再拍历史快照。订阅与快照之间的增量落 per-connection `pending` 缓冲，
baseline 之后按 seq 去重补发。帧表：`baseline`（全量回填 + lastSeq）、
`event`（seq + 事件）、`heartbeat`（缺省 30s 单 interval 广播，顺带播 lastSeq）、
`resume(since)` 应答 `resumed`（尾页补洞）、`narrative` / `approval` /
`approval-resolved`（瞬态，不进日志——待决审批卡是 Host 活状态，baseline 后
逐条重宣告补发）。seq = 事件在 session-log 里的下标；**seq 回落 = 物理清史**
（clear-and-execute 的 `sessionLog.clear`），连续性断裂 → rebaseline：全量快照
重发、客户端整体替换本地状态（清史 = 新世界，瞬态一并清空）。

**审批跨端**：`askBrowser` 广播 approval 帧、等第一个 decide RPC（迟到者信封
报错——pending 已摘除）；**fail-closed 四路**：无客户端立即 deny、超时 deny
（缺省 120s，可配 0 = 不超时）、最后一位浏览器断线 deny、服务收口 deny。
裁决事实经 `meta/note key=approval` 落日志（谁在哪端怎么裁的，回放可考）。

**安全默认**：只绑 `127.0.0.1`；`crossSiteBlocked` 校验 Origin 同源 + Host 必须是
回环域名 + 实际端口（防浏览器恶意页跨站 POST / DNS rebinding）；静态目录前缀
守卫防路径穿越（SPA dist 缺省位：config > env `MINI_WEB_STATIC` > 编译产物相对
的 webui/dist）；请求体 1MB 上限。收口：cordis effect + `shutdown()` 双路幂等，
keep-alive 连接一并断（不吊事件循环），在途审批全 deny。

webui 源码改动后须 `npm run webui` 重建，并把 `dist/` 产物一并提交——dist 入库是 `--web` 开箱即用的前提。

## webui 六件与数据流

```
session-log 事件 ── host 帧化 ──▶ connection（seq 对账/重连）
   ── StreamSink ──▶ store（app-state 写集）──▶ 两个纯 fold
   ├── conversation.ts：事件 → ConversationNode[]（消息流）
   └── projection.ts：事件 → SessionProjection（侧栏指标）
   ──▶ renderer.tsx（useSyncExternalStore 唯一 React 绑定）+ slots 组合
```

- **store.ts**：React-free observable snapshot 引擎。三根柱子——快照稳定
  （immer `produce` 没改动则同引用不通知，`getSnapshot` 契约不空转）；审计面
  （组件只能经声明的 actions 写状态，draft 参数被烘掉，write set = 声明表）；
  `select` 切片订阅（缺省 `Object.is`，按需渲染）。
- **app-state.ts**：`WebUiState` 完整写集。`events` 原样囤积（两个 fold 的数据
  源）；`stream.phase/generation/lastSeq`；`pendingPrompt` 是 accepted 语义的
  客户端落地——accept 起挂起、两个界碑解除（`reconcilePending`，重连
  `setBaseline` 对账共用）；`pendingApproval` 是 Host 活状态的镜像（approval
  帧挂卡、resolved/decide 摘卡）；`narrative` 上限 100 条；新代 baseline 整体
  替换时瞬态（旁白/待决卡）一并清空——服务端会重宣告仍 pending 的卡，客户端
  不猜。
- **connection.ts**：传输面，分层红线是不 import store——状态落地经
  `StreamSink` 注入的回调；只有它许可 import host 插件类型（其余 webui 文件
  用自有结构副本）。`call()` 一元：input 缺省 → GET（读），否则 POST；
  `ok:false` → `RpcError`（与服务端"语义走信封不走状态码"互为镜像）。流消费
  对账身份是 seq：event 帧只接受 `seq === lastSeq + 1`，跳号 → 主动
  `resume(since=lastSeq)`；heartbeat 播报领先 → 有洞，resume。断线重连 =
  generation++ 换代连接，必得全量 baseline 整体替换收敛——resume 只做代内
  带宽优化；换代先关旧连接（僵尸 ws 会让"无客户端即拒"失真），旧代残帧被代数
  守卫拦下；指数退避 500ms → 8s，收到 baseline 才算一代站住。
- **conversation.ts**：事件流 → 节点数组的纯 fold（React-free，测试直吃）。
  三条装配规则：UI = **原始日志视图**——`message/replace`、`history/truncate`
  是请求投影的改写事件，UI 不跟随（压缩不改写已发生的历史，用户看到真相）；
  tool 卡由 `tool/call` + `tool/result` 按 id 配对装配（assistant 消息里的
  tool_use 块不重复渲染，双记事件只出一份卡）；user 文本里的
  `<system-reminder>` 拆成独立 injection 节点（目录/记忆注入是机制事实，不冒充
  用户的话）。孤儿 tool_result（无主 callId）与 prompt-error 各出独立错误行。
- **projection.ts**：同一事件流上的第二个 fold → 侧栏 `SessionProjection`
  （turns / compactions / tokens / costUsd / goal / loop / trades）。数据源
  纪律：只认日志事件——mode/goal/goal-progress/loop/trade 都是 meta/note 落
  日志的会话事实，侧栏因此天然 live 且 resume 后自动重现。cost 公式与终端打印、
  host narrative 帧是三份拷贝（注释互认，改一处改三处）。有意不加 RPC/帧：
  客户端已从流里拿到全量日志，投影只是本地 fold。
- **slots.ts**：具名槽位注册表（跨包 UI 只靠 Slots 组合，装配层不 import 任何
  feature 的值）。`root` 是 single（同 id 后写替换），`sidebar` /
  `conversation` / `composer` 是 list（追加有序）；摘除按条目身份。

用户动作线：composer 输入 → `session.prompt`（`beginPrompt` 挂本地 busy）或
`commands.dispatch`；审批卡到场 → `approval.decide` / `plan.decide`；`/` 补全
数据源来自 `commands.list`。

## 会话隔离单元

**HostService 是单会话设计**：`session.create` 幂等返回本树唯一会话，
`session.list` 恒返回单元素——没有多会话寻址、没有跨树 RPC。

隔离单元是**一棵 mini-cordis 树**：每棵树（主 agent 或子 agent）自带全套服务
与会话日志；子 agent 树不持久化、不接 host 行（web profile 只在根树的装配里
启用）。Host 的事件流、RPC、审批转发都只锚定构造它的那棵树的 `session-log` 与
agent——`HostBridge` 的三个方法（agentId / isBusy / sendText）就是这条边界。
子 agent 的对话不进 Host 流：它的输出经 `runOnce` 回到父级 `tool_result`，在
父树日志里以工具调用/结果的形态出现。
