# mini_agent 框架文档

> 本目录是 mini_agent 的机制文档——目标是**只看 my_docs 就能看懂这个框架**。
> 描述对象 = `my_src` 的当前代码；代码与文档不一致时以代码为准并欢迎修文档。

## mini_agent 是什么

一个从零自研的终端 LLM agent 框架（TypeScript，"mini agent"）：会话循环、
工具系统、审批瀑布、上下文压缩、技能/子代理/记忆等能力插件，以及 Web UI 宿主。
业务域（如 A 股量化域）作为独立目录经 profile 机制挂接，框架代码零反向依赖
（业务域代码与文档随域维护，不在本仓）。

两个消费面共用同一框架：

| 形态 | 入口 | 说明 |
|---|---|---|
| 终端会话 | `node dist/cli.js`（`--profile <name>` 切装配场景） | REPL 交互 / 挂机自动会话 |
| mock / 快照验证 | `npm run mock` / `npm run snapshot` | 零 API key 的确定性回放 |

## 仓库地图（my_src）

```
my_src/
├── cli.ts                  # 终端入口：参数解析 → Agent 装配 → REPL/单发
├── cordis.config.ts        # 装配配置：行清单（插件/服务/能力）与 profiles
├── run-mock.mjs            # mock 场景运行器（罐头 LLM 输出，零 key）
├── run-snapshot.mjs        # 快照对拍驱动（录制/重放）
├── snapshot-lib.mjs        # 快照 harvest/对拍库
├── mcp-demo-server.mjs     # 真实 stdio MCP 服务器（mock 场景用）
├── src/                    # 框架本体（分层见下）
├── tests/                  # 框架单测（node --test）
└── snapshots/              # 框架快照（业务域快照随域，双根扫描自动并入）
```

`src/` 分层：

| 目录 | 职责 | 文档 |
|---|---|---|
| `core/` | cordis 地基（context/fiber/events/scope/loader/service）+ agent 主循环 + autonomy | 01 02 03 |
| `approval/` | 权限与审批（规则、服务、Auto Mode 分类器） | 04 |
| `compaction/` | 上下文压缩（计价 meter、四层递进、bracket 事务） | 05 |
| `tools/` | 工具系统（注册与广告、执行管线、内置工具族） | 06 |
| `session/` | 会话真相源（事件流、投影、JSONL 落盘） | 07 |
| `llm/` | LLM 运行时（route、sideCall、retry、SDK 适配） | 08 |
| `skill/ subagent/ memory/ mcp/ schedule/ guard/ plugins/` | 能力插件 | 09 |
| `interaction/ host/` | 交互面（REPL 命令/渲染器）与 Web 宿主（单会话设计） | 10 |

业务域（如 `stock/`）的文档随域维护，不在本目录。

## 文档索引

| 篇 | 内容 |
|---|---|
| [01-architecture](01-architecture.md) | 全景：装配流水线（rows 四层→fiber 树）、profiles、一次 turn 的旅行 |
| [02-cordis](02-cordis.md) | cordis 地基：Context/Fiber/Events/Scope/Loader/Service |
| [03-agent-loop](03-agent-loop.md) | 主循环：turn 驱动、prompt 组装、工具准入、Auto Mode |
| [04-approval](04-approval.md) | 审批与权限：瀑布洋葱序、Auto Mode 两段分类器、headless fail-closed |
| [05-compaction](05-compaction.md) | 压缩：单一 meter、T1–T4 递进、bracket 事务、warm-prefix |
| [06-tools](06-tools.md) | 工具系统：注册/广告/执行/看门狗、内置工具族、接入清单 |
| [07-session](07-session.md) | 会话：事件流真相源、投影、JSONL、checkpoint |
| [08-llm](08-llm.md) | LLM 运行时：Route、sideCall、purpose 注册、retry |
| [09-capabilities](09-capabilities.md) | 能力插件：Skills/Subagent/Memory/MCP/Schedule/Guard |
| [10-host-ui](10-host-ui.md) | 交互与宿主：REPL/渲染器/Web UI 六件/单会话设计 |
| [11-testing](11-testing.md) | 测试体系：单测三层/mock 场景/快照对拍/回归纪律 |

## 快速上手

```bash
cd my_src
npm install

# 零 key 验证（推荐第一步）
npm run mock        # mock 场景回放（罐头 LLM 输出驱动全链）
npm run snapshot    # 快照对拍（44 场景 byte-identical 断言）
npm run cordis      # 框架单测
npm run stock       # 量化域单测

# 真机会话（需要模型 API key）
node dist/cli.js                      # 默认 profile
node dist/cli.js --profile <name>    # 业务域 profile（随域提供）
```

## 阅读路径建议

- **只想要全貌**：读 01 即可。
- **要改框架核心**：01 → 02 → 03（装配 → 地基 → 主循环），其余按需。
- **要接新能力插件**：02（Context/Fiber 语义）→ 09（现有插件范式）→ 06（工具接入）。
- **要挂业务域**：01（profiles 与动态发现）→ 11（测试与快照并入）。
