# 07 · 会话：事件流真相源

> 描述对象：`src/session/`——`session-log.ts`（事件日志与投影）、
> `session-jsonl.ts`（JSONL 落盘与崩溃恢复）；简述 `src/host/webui/projection.ts`
> （Web 宿主的第二个 fold）。

## 世界观：会话 = 事件日志

`SessionLog`（session-log.ts）把会话建模为**只追加的事件流**。核心不变式：
**model-visible ⟺ logged**——发给模型的请求参数是日志的投影，不是平行记账的
另一份状态。压缩层的改写（T1–T4）、消息重写、区间换血，全都以投影事件追加
进日志；投影层在重放时应用它们。推论：

- `append(evt)` **纯追加，不做任何合并**。连续 user 消息的合并语义放在投影层
  ——在 append 里合并就要回改已落盘的事件，重放即发散，这是"日志即真相"的
  红线。
- `derive()` 是**纯投影**：同一事件流重放任意次结果一致；返回深拷贝，调用方
  改写不影响日志。
- 持久化订阅 `onAppend` 拿到的是原始事件——JSONL 因此可以存原始流。

## 事件类型面

| 族 | 事件 | 说明 |
|---|---|---|
| 内容 | `system/message` | content 是 **JSON 编码的 system 块数组**（含 cache_control），投影只取最新一条 |
| 内容 | `user/message` / `assistant/message` | 消息本体；assistant 带 `usage?`（TokenUsage 四项）与 `source?`（生产模型） |
| 注记 | `tool/call` / `tool/result` | 线格式已完整保存在 user/assistant 事件里，注记供压缩按块定位改写与主循环事件使用；**derive 不消费** |
| 注记 | `turn/start` / `turn/end` | turn 边界（end 带 reason） |
| 注记 | `meta/note` | key/value 侧通道：mode、cost、goal、activated-tools、trade、loop…… |
| 投影改写 | `message/replace` | 按 seq 定位一条消息事件，整条 content 换血；**链式**——后续 replace 看到前一 replace 之后的投影 |
| 投影改写 | `history/truncate` | 投影清空，其后的消息事件从零累积 |
| 投影改写 | `history/replace` | `[start..end]` 事件下标的投影区间替换为单条消息（T4 checkpoint 换血） |
| bracket | `compaction/start` / `compaction/summary` / `compaction/end` | 压缩事务三件套（见 05）；未配对的 start = durable 锁 |
| inbox | `inbox/append` / `inbox/take` / `inbox/clear` | 投递队列的持久化注记；take 是认领定局（delivered=false = 拒绝，不回队不进消息）；resume 沿流重建队列，崩溃时未定局条目按原文本重投（at-least-once） |

写入方分布在主循环与能力插件两端。agent 循环是内容事件的作者：system 块
变化（prompt 重装）追加 `system/message`，用户输入与 drain 注入追加
`user/message`，模型结算追加 `assistant/message`（带 usage 与 source），工具
批次同时追加 `tool/call` / `tool/result` 注记与承载结果的 `user/message`。
压缩层是投影改写事件的唯一作者（`message/replace` / `history/*` /
`compaction/*`，见 05）。`meta/note` 与 inbox 三件套由能力插件按需追加——
但约定一致：**凡是想活过 resume 的会话事实，都必须以事件形式进日志**，
不落在日志里的内存状态视为临时态。usage 的去向构成与压缩层的闭环：
`assistant/message` 上的 usage 由主循环结算后同时喂给 token-meter
（`recordUsage`），成为计价锚——日志与 meter 同源，投影与计价不会各说各话。

## 投影语义：fold 与 derive

`fold()` 把事件流折成 `{ system, nodes }`：

- `FoldedNode = { seq, message, source? }`——**seq = 事件在 events 数组中的
  下标**，append-only 下的稳定身份；压缩的定位与换血全部以此为坐标。
- system：取最新一条 `system/message`，`JSON.parse` 还原块数组（坏编码防御性
  跳过，不炸投影）。
- **连续 user 合并在投影层做**：注记事件（turn/* 等）隔开的 user/message 也算
  相邻，合并语义以消息视图为准（防 roles-must-alternate 400）；字符串拼进
  字符串（\n\n 分隔），批次宿主追加 text 块。节点身份（seq）保持创建事件的
  序号，replace 定位不受影响。
- `message/replace`：按 target seq 找节点换 content；端点找不到（truncate 后
  指向旧世界）防御性跳过。
- `history/replace`：在投影里找到区间端点后 splice 成单条 user 替换节点，
  **替换节点继承本 replace 事件的自身下标**；旧区间 seq 从索引中删除。

`derive(opts?: { forModel })` 在 fold 之上做模型面过滤：assistant 事件带
`source`（生产模型）时，**异源 thinking 块省略**——换模型重放，thinking 是
上一个模型的推理痕迹，对新模型既无效也危险；整条皆异源 thinking 的消息整体
省略。无 source 的历史事件无法判源，保守保留。`forModel` 缺省即不过滤。

`nodes()` 暴露 fold 中间态——压缩层（meter 逐节点定价、区间选择、T2/T3 改写）
与投影之间的接口。`load(messages)` 是恢复路径的反向操作：消息数组 → 事件流
（usage 不可考，不带）；`clear()` 走 `onClear` 监听器 + 清空
（落盘侧写一条 log/clear 标记）。

## JSONL 落盘：存的是事件流本身

`session-jsonl.ts` 落盘的不是"消息快照"，是**事件日志本身**——resume = 逐行
重放进 SessionLog，`derive` 恢复请求历史，meta/note 顺带恢复 mode/cost/激活
工具/goal。

**两级耐久**：写路径 fd 化——`openSync(file, "a")` + 每事件 `writeSync` 一行
（进程崩不丢行）；`flush` = `fsyncSync` 把"进程崩耐久"升级为"断电耐久"。

**durable checkpoint（fail-closed 语义）**：持久化插件在三个瀑布边界前置
`log.flush()`——`llm/stream`（模型请求）、`tools/pre-execute`（顶层工具）、
`agent/pre-step`（step 边界）。flush 抛 `PersistError` 即下游 adapter/
工具体/step **整体不进入**（waterfall 语义：抛错 = next() 不到）；agent 层
捕获后整 turn 收敛，不带病继续——resume 正确性高于单 turn 存活。

**写失败延迟结清**：逐事件 `writeSync` 失败**不在 append 路径抛**——内存日志
仍是真相，会话继续；错误经 `noteWriteError` 登记，在下一个 checkpoint 边界的
flush 时 fail-closed 结清（带病继续会让 resume 丢段）。

**崩溃恢复**（session-jsonl.ts 导出）：

- `readSessionLines`：逐行 parse，**半行（崩溃尾巴）静默丢弃**——最后一行写
  到一半的 JSON 不合法，丢弃不影响前面完整流的重放。
- `repairUnclosedTurn`：扫描出无配对 `turn/end` 的 `turn/start` → 补一条
  合成 end（reason "recovered"），注记层完整性恢复。
- `getLatestSessionId`：按文件 mtime 取最新会话——"每事件即落盘"让 mtime
  天然新鲜。

## checkpoint 与 resume 重放

恢复路径：读出 `PersistLine[]`（会话事件或 log/clear 标记）→ 逐条重放 /
`sessionLog.load(messages)` 回放消息数组 → 事件流重放完成，`derive()` 重建
请求历史。因为投影是纯函数，**重放同一事件流必得同一视图**：

- 压缩轨迹自动重现——`message/replace` / `history/replace` 在重放中再次应用，
  resume 后的上下文与崩溃前投影逐字节一致。
- `meta/note` 顺带恢复会话事实：激活过的 deferred 工具（tool_search 的
  "activated-tools"）继续广告，mode/goal 等侧通道状态归位。
- inbox 三件套重放重建投递队列，未定局（无 take）条目按原文本重投。
- `repairUnclosedTurn` 先行修复注记层，再进入正常 turn 驱动。

## Web 宿主的第二个 fold（简述）

`host/webui/projection.ts` 的 `projectSession` 是**同一事件流上的第二个
fold**（conversation 装配器是第一个）：客户端已从流里拿到全量日志
（baseline 快照 + live/补洞增量），投影不需要 RPC 也不加帧。输入
`{ seq, event }[]`，输出 `SessionProjection`：lastSeq（与流对账的快照身份）、
mode、turns、compactions、tokens、costUsd、goal（含进度）、loop、trades——
全部只从日志事件折出（turn/*、history/*、assistant usage、meta/note）。
数据源纪律的收益：goal/loop/trade 这些能力状态都以 meta/note 落日志，
侧栏因此天然 live（帧到场即重折）且 resume 后自动重现（JSONL 重放同一条
流，fold 同一个结果）。`costUsd` 公式是终端打印、host narrative 帧、客户端
显示三处共用的同式拷贝（口径耦合，注释互认）。
