# 09 · 能力插件

> 描述对象：`src/skill/`、`src/subagent/`、`src/memory/`、`src/mcp/`、
> `src/schedule/`、`src/guard/`、`src/plugins/`。基础设施服务行
> （tools/session-log/ui/commands/llm/agents）的行化在 `plugins/services.ts`，
> 与能力插件同权——同一套行模型管"装什么"。

## 能力插件总览

清单行名与插件的对应关系见 `cordis.config.ts` 的 `plugins` 表与 `baseRows`；
行序 = 激活序（服务行在前，能力行依赖就绪后才挂）。

| 插件（清单 name） | 提供的服务 / 能力 | 挂载钩子 / 挂点 |
|---|---|---|
| `skills-registry` | `SkillRegistry`（服务 `"skills"`） | `agent/pre-step`（目录注入） |
| `subagent` | `agent` / `send_message` 工具 | 工具注册表；`send_message` 带 when 门 |
| `memory-prefetch` | `save_memory` 工具（config 门控）+ 语义召回 | `agent/pre-step`（turn 形态） |
| `mcp-bridge` | `McpBridge`（服务 `"mcp"`） | 无事件钩子——turn 开场 maintenance 段 `ensure()` |
| `autonomy`（附带） | `ScheduleService`（服务 `"schedule"`） | `agent/turn-end` 消费唤醒意图 |
| `repeat-guard` | 同参重复调用提醒 | `tools/post-execute` |
| `commands` | slash 命令注册（详见 10 篇） | 无钩子——REPL/Host 消费 |
| `host-webserver` | `HostService`（服务 `"host"`），默认关行 | 无钩子——HTTP/WS 服务 |
| `adapter-echo` | 教学路由 `"echo"` 的假适配器 | 无钩子 |

## Skills

两层：纯函数层 `skill/skills.ts`，发现与竞争层 `skill/skills-registry.ts`。

**SKILL.md 形状**（`parseSkillFile`）：frontmatter `name`（缺省取目录名）、
`description`、`when_to_use`（也收 `when-to-use`）、`allowed-tools`（JSON 数组
串或裸逗号串都收）、`user-invocable`（缺省 true）、`context`（`fork` |
`inline`，缺省 inline）；正文 = `promptTemplate`。解析失败返回 null（坏文件
静默跳过）。

**三层 provider registry**（`SkillRegistry`，服务 `"skills"`）：

- `product` rank 5（`config.productSkills` 传入目录，默认不开——base 首条 user
  消息零变化）；`user` rank 10（`~/.mini-agent/skills`）；`project` rank 20
  （`<cwd>/.mini-agent/skills`）。
- `list()` 按 rank 升序逐层写入同名 Map——**高 rank 后写胜**：项目同名技能覆盖
  用户/产品技能。
- 每次调用现扫目录（无模块级缓存），registry 视图永远新鲜。

**slash 与 when-to-use 两条缝**：

1. **目录注入（模型侧）**：`agent/pre-step` 监听器在会话首批输入
   （`historyEmpty`）把 `buildSkillDescriptions` 产出的目录追加到末条输入，
   `<system-reminder>` 包裹（skill 描述与 AGENTS.md 同属不可信仓库内容）。
   目录分两段：`userInvocable` 技能列 `/<name>` 用法，其余列 "auto-invocable
   （用 skill 工具按需调）"——`whenToUse` 文本跟着描述进目录，供模型自行判断
   何时该调。around 礼仪：先 `next()` 取 inner 裁决，上游拒绝/改空则原样尊重，
   只在"继续进入"时追加（否决链不能被注入翻案）。子 agent 不注入
   （app 装配层传 `catalogInjection: !host.isSubAgent`——它的定界已由
   system/白名单完成）。
2. **slash 直调（用户侧）**：`interaction/commands.ts` 把 userInvocable 技能
   投影成命令（`setSkillResolver`），与静态命令共用 `/<name>` 语法。

**skill 工具的双入口分流**（`core/agent.ts` 的 `executeSkillTool`，魔法名拦截——
`tools/core-meta-tools.ts` 注册的只是保广告顺序的占位，真跑到执行体即路由异常）：
查同一个 registry（与 slash 同源），`resolveSkillPrompt` 展开
`$ARGUMENTS` / `${ARGUMENTS}` → 参数、`${SKILL_DIR}` → 技能目录；
`context: "fork"` 派给隔离子 agent（system=解析后模板，tools=白名单过滤父工具集），
`inline` 把解析后文本作为 tool_result 注入主对话照做。

## Subagent

**agent 树与隔离模型**：每个 `Agent`（`core/agent.ts`）构造时自建一棵完整
mini-cordis 树——`buildRows` 四层铺平 + `loadRows` 挂载，工具注册表与各服务都挂
在本树上。子 agent 仍取独立树：树间零共享，隔离是结构性的。子树的 app 装配层
（`cordis.config.ts` 的 `appRows`）按 `isSubAgent` 关掉 subagent / mcp /
memory / 目录注入——**树深恒 1**，子不能再开子。再叠一层
`subagent-plugin.ts` 的 `DEFAULT_EXCLUDES`（`agent` 防递归失控 +
`schedule_wakeup` 是 loop 驱动内部工具 + `send_message` 是父侧寻址工具）。

**命名**（`subagent/agents.ts`）：`AGENT_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/`，
`"lead"` 保留不可寻址。显式名走校验 + 查重，fail-loud（名字在构造成功后才登记，
抛错不留死名）；缺省自动 `agent-N`（本 registry 内单调递增防撞）。名字表扁平
寄存在创建树的本 registry，内存态——父 `close()` 时 `disposeAll()` 随树亡。
`resolve(nameOrId)` 双模解析：不匹配名字规则的串按 id 找。

**preset 构造**：`buildPresetFromType` —— 内建 `explore` / `plan`（只读三件套
`read_file` / `list_files` / `grep_search`，各自专属 system 提示）、`general`
（全量工具）；自定义类型扫 `~/.mini-agent/agents` 与 `<cwd>/.mini-agent/agents` 的
`*.md` frontmatter（`subagent/subagent.ts` 的 `discoverCustomAgents`，模块级
缓存，`resetAgentCache` 重置），allowedTools 缺省全量。`buildPresetFromSkill`
服务 skill fork：白名单在父工具集上解析。两处都过排除表。
**防洗白**：`childModeOf` —— plan/auto 模式必须穿透到子 agent，否则主对话被拦
的操作可以借 bypass 子 agent 绕过闸门；其余模式落 `bypassPermissions`。

**工具与生命周期**：`agent` 工具的 execute = 查 preset → `agents.create`（子树
构造）→ `runOnce(prompt)`（`outputBuffer` 抓文本 + `chat()` 收敛，返回
`{ text, tokens }`）→ token 增量记回父级（费用统计完整）→ 末尾附
`[sub-agent name: ...]` 名字回执，模型拿到名字即可立即 `send_message` 寻址。
`send_message` 带 when 门（树里有子才广告——无子的会话广告线零扰动）：目标
idle 时同步 `runOnce` 续聊（复用子上下文，回复直接回父）；running/maintenance
时 steer 署名投递（"Agent lead sent a message:"，结果不回传）。错误一律以
`tool_result` 文案回模型，不炸父 turn。

## Memory

**文件形状**（`memory/memory.ts`）：目录
`~/.mini_agent/projects/<sha256(cwd) 前 16 位>/memory/`（项目隔离；惰性求值）。
条目 = `{type}_{slugified_name}.md`，frontmatter `name` / `description` / `type`，
四类型 `user`（画像）/ `feedback`（纠正）/ `project`（项目事实）/
`reference`（外部指引）。`MEMORY.md` 是索引（目录页不是时间线——排序键为文件
名字典序），**自动重建**：`saveMemory` / `deleteMemory` / `write_file` 落进记忆
目录时都触发 `updateMemoryIndex`——模型永远不手改索引。

**注入时机**（`memory/memory-plugin.ts`）：turn 边界（`agent/pre-step` 的 turn
形态）发起 `startMemoryPrefetch` 异步召回；落定即 `bridge.inject(text)`——排
inbox next-step，最近的 step/turn 边界 claim 后经 `pushUser` 进消息与日志
（model-visible ⟺ logged）。落定是**推**（settle → inject），注入不会成为日志
盲区；晚归的 prefetch 不需要"排掉"——continuation 照样 inject，由下一个 claim
点消费。会话级簿记（插件闭包）：`alreadySurfaced` 去重防同一记忆注两次，
`surfacedBytes` 是会话预算。

**三道门**（全不满足返回 null，零成本跳过）：查询要有"内容"（CJK ≥ 2 字或含
空白——寒暄不触发）；会话记忆预算未超（60KB）；记忆目录里确实有文件。

**selector 旁调**：`scanMemoryHeaders` 只读每文件前 30 行 frontmatter（最多
200 个；秒级时间桶降序 + 文件名字典序决胜——批量写入下 mtime 平局行序不闪变），
manifest 一行一条喂给 `sideCall`（purpose `memory-recall`），模型回
`selected_memories` JSON，命中者全量读入（单条 4KB 截断，超一天的记忆带头部
新鲜度警告），最多 5 条。失败静默——召回不阻塞主循环。

**观察者礼仪**：pre-step 监听器**先委托** `next()`，裁决原样返回、不改写输入；
召回只是旁路动作。写口工具化：`config.writeTool` 打开时注册 `save_memory`
（permissionHint `edit`；索引纪律照旧由 `saveMemory` 维护）——不开写口的最小树
不被迫挂 tools。`buildMemoryPromptSection` 把使用说明 + 当前索引内嵌进静态
system 提示。

## MCP 桥

`mcp/mcp-bridge.ts` 三件事：

**① 公共工具名**：`publicToolName(server, raw)` = `mcp__<server>__<tool>`，非法
字符规范化 + 64 字符上限；任何有损变换（替换/截断）缀 12 位 SHA-256 短哈希保
唯一——简单名零变化。dispatch 闭包捕获 server/raw 原名，公共名被截断也能路由。

**② 两代切换**（`syncTools`）：整代**先构建后注册**（纯数据期暴露重复公共名/
坏 schema，失败不动注册表）；换名副撤旧注册新；新代注册撞车（外部 squat 本
命名空间）→ 回滚新代 + 恢复旧代（恢复再失败只能记录——注册表回到无 MCP 态）。

**③ 连接与配置**：配置三处合并（后者覆盖前者）：`~/.mini-agent/settings.json` →
`.mini-agent/settings.json` → `.mcp.json`，只认 `mcpServers` 键，坏文件静默跳过，
`NODE_TEST_CONTEXT` 下全空（测试密封）。连接 = stdio 子进程
（stderr 收进管道吞掉防污染 UI）+ 换行分隔 JSON-RPC；`initialize` 握手
（protocolVersion `2024-11-05`）→ `notifications/initialized` → `tools/list`。
`ensure()` 惰性幂等：时机在 turn 开场 maintenance 段（不在插件激活期连接），
握手/发现各 15s 超时；**单 server 失败不拖垮整体**——报错并 close，其余照连。
工具调用 60s 超时，只取 text 内容块；MCP 工具不带 permissionHint（未知写入面，
plan 模式拒）。fail 语义：子进程死亡 = 所有挂起请求注定无回应，逐个 reject
防悬挂；未连接的 server 调用抛错回 `tool_result`；子 agent 树 `disable()`
（不建连接，服务仍在）。

## Schedule

`schedule/schedule.ts` 的 `ScheduleService`（`autonomy` 插件创建，服务
`"schedule"`）收口两样"未来才发生的事"：

- **键控一次性定时器**：`after(key, ms, fn)` —— 同 key 再排 = 顶替
  （cancel + 重排，旧回调作废）；`cancel` / `has` 配套。loop 模式的定时器住这里，
  LoopService 只持纯状态。
- **唤醒意图槽**：`schedule_wakeup` 工具侧 `requestWakeup({ delaySeconds,
  reason, prompt })` 写入；`agent/turn-end` 监听器 `takeWakeup()` 取走即清。
  读写两端隔着一个 turn 边界——工具在 turn 内声明意图，收敛点消费并排
  next-turn 唤醒驱动。

## Guard

`guard/repeat-reminder.ts` 的 `repeatGuardPlugin`：同名同参连续重复调用的**建议性**
提醒。挂 `tools/post-execute`，键 = 工具名 + 参数 JSON 串，换键即重置连续计数；
达到阈值（config `threshold`，缺省 3）后在 tool_result 尾部追加
`<repeat-guard>` 提醒——不否决、不拦截，模型自己决定改行为，文案指路
schedule_wakeup / dynamic loop。动机场景：挂机轮询同一探针烧穿上下文。只认
「连续」（历史采样不做）；状态在插件闭包（每树一实例，进程内天然隔离）。
清单行位在 approval 之前——guard 语义是瀑布外层的卫生检查。
