# 11 · 测试体系：单测 / mock 场景 / 快照对拍

> 描述对象 = `my_src/package.json` scripts、`run-mock.mjs`、`run-snapshot.mjs`、
> `snapshot-lib.mjs`、`tests/`、`stock/tests/`、`stock/mock-scenarios.mjs`，
> 以及姊妹仓 `E:\mini_agent\mcp-tdx` 的 pytest 面。

## 1. 测试哲学：零 API key

三条验证线全部不依赖模型 API：

1. **单测**（node --test / pytest）——直接 import 纯函数与服务类，LLM 面
   用桩 adapter / Mock 源缝。
2. **mock 场景**（`npm run mock`）——`src/llm/mock-anthropic.mjs` 的
   `startMock` 起本地 HTTP 服务冒充 Anthropic API，模型的响应是场景脚本里
   预先写好的罐头（tool_use/text/usage 序列），驱动真实 Agent 全链跑。
3. **快照对拍**（`npm run snapshot`）——录制/重放完整请求体 + 会话事件流，
   逐字节 diff。

原则：手写 `verify` 断言是**点状锚**（场景作者挑的检查点）；快照是
**全量锚**——任何一行代码动了请求组装或事件序，回放立刻红。两道防线
互补，同一场景可以同时带。

## 2. 三层单测（node --test）

入口都是「先 tsc 再对 dist 跑 `node --test`」：

```bash
npm run cordis   # tsc && node --test "dist/tests/*.test.js"      —— 框架面
npm run stock    # tsc && node --test "dist/stock/tests/*.test.js" —— 量化面
```

- **`tests/`（框架面，35 个文件）**：文件名前缀即分层——`b*`（cordis
  地基：context/fiber/effect/events/scope/loader/isolate）、`c*`（工具/
  审批/会话/llm/压缩/能力插件）、`f*`（交互与投影）。抽读例：
  `b4-events.test.ts` 覆盖五种派发（emit 同步广播 / parallel / serial
  bail / waterfall 改写 / 卸载级联摘监听）；`c2-approval.test.ts` 对拍
  九段执行管线与旧 `checkPermission` 逐案等价、guard 单调性、headless
  fail-closed。
- **业务域测试套件**（如 `npm run stock`）：域内自带 `tests/`（组织方式
  由域自定，不在本文范围）；真机确定性靠 fixtures 留真机抓样钉格式。

## 3. mock 场景体系（`run-mock.mjs`）

### 3.1 场景结构

`npm run mock`（缺省场景 1）/ `npm run mock -- <n>`。场景键 1–49：
框架场景住 `run-mock.mjs` 的 `scenarios`，业务域场景经动态发现并入
（见 3.3），合并成 `allScenarios`。
场景定义字段：

- `setup(dir)`：在临时工作目录预置文件（watchlist/.mcp.json/记忆目录…）。
- `turns`：罐头响应序列——`{tools:[{name,input}]}` 让模型发起工具调用，
  `{text}` 收尾，`{usage}` 注入 token 数（触发压缩门等）。
- `tracks`：多轨脚本。mock 按请求特征串把请求路由到轨（如 `compact` 轨
  锚 `lastUserContains:"compaction engine"`、`goal` 轨锚评估器特征串、
  `memory` 轨锚 selector sideCall），各轨各给各的罐头序列。
- `runs`：多次 CLI 驱动（`argv` 走 `runCli`；`loop`/`confirm`/`midturn`/
  `planApproval`/`profileProbe` 等描述符直调 agent 层并注入脚本化回调，
  时序确定不靠竞速）。
- `verify(dir, logPath)`：手写断言——读请求日志 JSONL 逐条 check，
  失败置非零退出码。

### 3.2 HOME 沙箱与确定性

- 工作目录 = `mkdtempSync` 临时目录 + `process.chdir`；
  `process.env.HOME` 与 `USERPROFILE` **都**指进临时目录（Windows 读
  USERPROFILE、POSIX 读 HOME），`~/.mini_agent/...` 全部落沙箱——必须在
  动态 import `dist/cli.js` **之前**设置。
- 日志/捕获文件先 `rmSync` 清场（Windows PID 高速复用会把上一轮的行
  append 进来污染请求计数）。
- 探针的异步落定用 `probeFetchGate`：包裹 mock 行情源的调用计数做
  确定性等待（2s 超时走 crash 通道），不用裸 sleep 竞速。
- SDK 自带重试层可被 `envSdkRetries` 封掉——否则注入的 429 被先吞，
  框架自己的 retry 永远等不到失败。

### 3.3 业务域场景的动态发现

业务域的场景文件由 `run-mock.mjs` **动态发现**（existsSync 守卫 +
import；缺席→纯框架场景，存在但损坏→裸奔失败）。三出口：

- `scenarios`：与框架场景同构；
- `runHandler`：域专用 runs 描述符的执行器（注入域内假源，网络零
  依赖、快照确定性），不认识的描述符返回 false → 框架 `runCli` 兜底；
- `snapshotDir`：域快照根（快照双根扫描用）。

真实 MCP 子进程场景（区别于罐头）：**框架场景 12** 写 `.mcp.json` 挂
`my_src/mcp-demo-server.mjs`（stdio JSON-RPC 提供 `add` 工具），断言
发现→`mcp__demo__add` 广告→调用路由→结果 42 回灌；业务域也可自带
罐头 MCP 脚手架场景（地位对等：都是离线 mock 用脚手架，非学习代码）。

## 4. 快照对拍（`snapshot-lib.mjs` + `run-snapshot.mjs`）

### 4.1 录制与重放

`run-mock.mjs <n> --snapshot-record` 录制、`--snapshot-replay` 重放。
机制与上游 dsh 的差异：dsh 在 LLM 适配器层回放录制响应，mini 的
mock-anthropic 本身就是"录制响应供应者"（脚本响应 ≙ 录下的响应）——
快照锚的是**完整请求体 + 会话事件流**的逐字节 diff。载荷 =
`snapshots/ch<n>/{requests.jsonl, events.jsonl, meta.json}`；重放输出
`✓ snapshot replay: … byte-identical`。

### 4.2 规范化（`normalizeText`/`buildSnapshotPayload`）

录制内容含易变值，先替换成占位符再 diff：`{{cwd}}/{{home}}`（具体值
登记表，覆盖原始/JSON 转义/正斜杠三种路径形态，长针优先防前缀截断）、
`{{date}}/{{iso}}`、git 段折叠、Shell/Platform 行折叠、项目哈希、
session 文件按 mtime 排序重命名成稳定名、随机 sessionId/compactionId。
跨轨请求到达序是回环 TCP 竞态——**按轨名稳定排序**后再比（轨内到达序
= 轮次序，仍锚）。录制与回放同走同一规范化函数。

### 4.3 总驱动与双根扫描

`npm run snapshot`（默认 replay）/ `npm run snapshot:record`。每场景
spawn 一个子进程跑 `run-mock.mjs <n> --snapshot-replay`——HOME 沙箱、
MCP 子进程、进程级状态互相隔离；退出码汇总是验收线。**双根扫描**：
`snapshots/`（框架）+ `stock/snapshots/`（股票）——stock 目录缺席时
第二根天然为空，纯框架仓零股票场景。录制成功旗标是 `⚑`（录制期场景
verify 可能因旧期望红基线，不追究）；replay 才锚退出码 + `✓`。

### 4.4 `--record` 的时机

`--record` ≙ refresh：**代码有意变更**（请求组装、prompt 文案、事件序
 deliberate 改动）之后，重新 harvest 期望值。先看 diff 报告的首个差异
分辨类型——新行为（该重录）还是规范化漏网（该补 normalizeText 规则，
否则每次时间戳/路径漂移都会误红）。 unintended 差异 = 回归，修代码
而不是修快照。

## 5. 外部数据网关的测试面

行情数据网关（独立仓，不在本仓）自带 Python 测试面（pytest 离线单测 +
真机冒烟脚本），与本仓 JS 测试互相独立，不在本文范围。

## 6. 回归纪律

| 改动面 | 必跑 |
|---|---|
| 框架（`my_src/src`、`tests/`） | `npm run cordis` + `npm run snapshot` |
| 业务域（如 `my_src/stock`） | 该域测试（如 `npm run stock`）+ `npm run cordis`（证明零反向污染）+ `npm run mock` |

要点：

- **快照对拍是独立验收线**——单测全绿 ≠ 请求组装没变；snapshot replay
  全绿才算字节级无漂移。全量场景（框架 + 业务域）就是基线。
- mock 场景与快照共用场景定义：`npm run mock -- <n>` 看行为断言，
  `npm run snapshot <n>` 看字节锚；新场景先 `--snapshot-record` 录基线，
  进 `npm run snapshot` 常态回归。
- 红基线场景（crash/429 通道）也保留在基线里——crash 是硬信号，
  退出码不能被"verify 绿"吃掉。
