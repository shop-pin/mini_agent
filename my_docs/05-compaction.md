# 05 · 上下文压缩

> 描述对象：`src/compaction/`——`compaction.ts`（四层压缩 + bracket 事务）、
> `token-meter.ts`（单一计价 meter）、`estimate.ts`（启发式定价）、
> `tool-pairing.ts`（切边配对平衡）。

## 为什么压缩

上下文窗口有限而会话无限增长。框架的做法不是"静默丢历史"，而是**继续只追加
事件**：所有压缩改写（截断、剪枝、换血）都以投影事件（`message/replace`、
`history/replace`）追加进会话日志，投影层在重放时应用它们——日志本体只增不改，
同一事件流重放任意次必得同一视图（见 07）。

`CompactionService`（compaction.ts）持有 `effectiveWindow = getContextWindow(MODEL) - 20000`：
模型上下文窗口扣掉 20000 安全边际，给摘要请求本身和系统块留余量。
四层递进（T1–T3 零 API 成本、T4 花 API）：

| 层 | 触发线 | 动作 |
|---|---|---|
| T1 budget | utilization ≥ 0.5 | 超大 tool_result 掐头去尾缩进预算 |
| T2 snip | 0.60（缓存热时 0.75 覆盖线） | 旧读去重 + 只保最近 3 条 |
| T3 microcompact | 缓存冷（5 分钟无调用） | 全部旧结果只保最近 3 条 |
| T4 compact | utilization > 0.85（turn 边界才查） | 摘要换血（唯一花 API 的层） |

utilization = `meter.measure().totalTokens / effectiveWindow`，T1–T4 全用这一个
口径。`runPipeline` 每 step 由主循环调用：**一次 measure 喂三层**（判据同源），
按 budget → snip → microcompact 顺序执行——顺序即语义，后一层看到前一层
改写后的投影（`message/replace` 链式换血）。`checkAndCompact` 在 turn 边界检查
T4 门。

## 单一 meter：token-meter.ts

`TokenMeterService` 是压缩全链的唯一计价口径：T1–T3 触发线、T4 触发门、保留尾
预算、shrink 校验全读同一个 `measure()`——决策同源，比较才有意义。

`measure()` 返回 `{ totalTokens, baseline, surfaceDeltaTokens, nodes }`：

- `nodes`：当前投影逐节点定价 `{ seq, tokens }`（seq = 事件下标，append-only
  稳定身份）——区间选择与 stability 检查的原料。
- `baseline` 三种形态：无锚 → `estimated`（tools 价 + surface 总价）；有锚且
  usage 可采信 → `usage`；有锚但 usage 低于 heuristic 锚价 → `estimated`
  （保守防低估）。

**usage 锚定协议**：每次成功 API 调用结算后，主循环调 `recordUsage` →
`noteUsage(usage, tools)`，此刻 surface 尚不含本条 assistant 输出——锚记三样：
`usageTokens`（input + cacheRead + cacheCreation + output 真实总额）、
`anchorHeuristicTokens`（锚定时刻 surface + tools 的全 heuristic 锚价）、
`anchorSurfaceTokens`（delta 的比较基线）。之后 `measure()` 的总量 =
usage +（当前价 - 锚面价）：增长部分按启发式计，基准部分用真实 usage。
**采信下限**：仅当 usage ≥ 锚定时刻的全 heuristic 锚价才采信（混合口径防
低估）；否则退回"heuristic 锚价 + delta"。assistant 输出本体因此作为后续
delta 计入，不会双计。

**invalidateAnchor**：T4 换血后旧锚的 delta 基线失真——显式作废锚，回落纯
估计，下次真实调用重新锚定。

**附带的冷热戳**：`recordUsage` 顺手更新 `lastApiCallTime`，T2/T3 用它判断
KV 缓存冷热。

mini 简化点（相对 dsh 的已知差异）：无 route-pricing 双轨（无图片路径，单轨
启发式足矣）；无投影推进/O(1) 缓存——每次 measure 全量扫 nodes()，调用频率
低，O(surface) 可接受。

## estimate.ts：固定密度启发式

所有定价共用一套固定常数：4 字符 ≈ 1 token（`CHARS_PER_TOKEN`），每块
`BLOCK_OVERHEAD` 4、每条消息 `ROLE_OVERHEAD` 4 的框架开销。`estimateBlock`
按块型计：text/thinking 按文本价；tool_use 按名字 + JSON(input)；tool_result
按字符串或递归子块；未知块走保守的 JSON 结构价。`estimateMessage` /
`estimateSystemBlocks` / `estimateTools` 覆盖其余计价面（tools schema 是请求体
的独立字段，单独计）。"同内容同价"是单一 meter 思想的地基——shrink 校验
要拿替换 checkpoint 与被换血区域**同口径**比较。

## T1–T3：零 API 成本的递进

- **T1 budget**（`budgetToolResults`）：utilization 过半才管；预算随压力收紧
  （>0.7 时 15000，否则 30000 字符）。超预算的字符串 tool_result 掐头去尾，
  中间插 `[... budgeted: N chars truncated ...]`，逐节点追加 `message/replace`。
  无缓存门控：它只处理大块头，那种结果留着必溢出，缩了顶多重建一次缓存。
- **T2 snip**（`snipStaleResults`）：**双门控是本层灵魂**——缓存热（距上次
  API 调用 < 5 分钟）且 utilization 未越覆盖线 0.75 → 忍住不改写（保 KV 缓存）；
  utilization < 0.60 → 还没到管的份上。覆盖线的存在说明溢出风险比重建一次
  缓存更贵。剪谁由注册表元数据 `snippable`（工具定义上的标志）判，候选是
  尚未被剪的字符串 tool_result：① 同一 file_path 的旧 read_file 结果只留
  最后一次；② 只保最近 `KEEP_RECENT_RESULTS = 3` 条，更老的整块换成
  `SNIP_PLACEHOLDER`（"[Content snipped - re-read if needed]"——模型可
  re-read 找回）。收集与剪枝分两轮、按受影响节点分组换血（别边遍历边改）。
- **T3 microcompact**：缓存已冷（5 分钟无调用）才允许的"大扫除"——全部
  tool_result 只保最近 3 条，其余换成 "[Old result cleared]"。缓存冷意味着
  重建缓存的代价已经付不付都一样，此时改写历史不再有顾忌。

## T4：摘要换血与 bracket 事务

`checkAndCompact` 在 turn 边界查 utilization > 0.85，触发 `compact()`：

1. **前置检查**：投影节点 < 4 不值得摘要；`selectCompactableRange` 无安全
   区间返回 false；`hasUnmatchedCompactionStart`（日志尾部存在未配对的
   `compaction/start` = 压缩进行中）拒入——这是 **durable 锁**，锁的真相
   在日志里，崩溃恢复后依然成立。
2. **保留尾预算**：`retainTokens = effectiveWindow × RETAIN_RATIO(0.16)`；
   估计失真保护——投影 heuristic 总价不够保留尾预算时（usage 锚与启发式
   严重背离，如短文本 + 大注入）退化为全区间压缩（retainTokens = 0）。
3. **start 锁**：追加 `compaction/start {compactionId}`。
4. **warm-prefix 摘要**（下节）。
5. **stability 校验**：`assertSurfaceStable`——摘要前后逐节点比 seq 与价，
   不一致即抛（异步唤醒/插话在摘要期间改了投影，这次换血作废）。
6. **shrink 校验**：框前语 + 标签包好的 checkpoint 估价
   `>= shadowedTokenCount` 即抛——换血必降压力，否则这次压缩没意义。
7. **落盘四连**：`compaction/summary`（摘要文本 + 被换血 seq 区间 + 区间价）
   → `history/replace {start, end, content, reason:"compact"}` →
   `compaction/end`。**任何一步失败也落 `compaction/end {error}`**——事务
   轨迹完整可考，未配对的 start 不会永久锁死后续压缩。成功路径末尾
   `meter.invalidateAnchor()`。

`history/replace` 的投影语义：`[start..end]` 事件下标的投影区间替换为单条
user 消息（checkpoint），**替换节点继承本事件的自身下标**（append-only 下
稳定身份），后续 replace/压缩可继续定位它。

## 区间选择：保留尾 + 切边配对平衡

`selectCompactableRange`（compaction.ts）：从尾向前累计节点启发式价，直到攒够
`retainTokens`，得到保留尾起点；然后**向回走直到切边配对平衡**
（`toolPairingBalancedBefore`，tool-pairing.ts）——压缩切边绝不拆散
assistant tool_use ↔ user tool_result 配对，拆散的请求注定 400
（tool_result 没有前置 tool_use）。起点退到 0 仍不平衡 → 无安全区间。
mini 投影无 system 头节点，区间恒从 0 起。

`tool-pairing.ts` 的折算口径：tool_use 在 assistant 消息块里（+1/块），
tool_result 在 user 消息块里（-1/块）；注记事件（tool/call、tool/result）不在
投影，不看。扫描中出现负计数 = 结果先于调用的损坏投影，fail-loud 抛错。

## warm-prefix 摘要与 checkpoint 模板

`summarizeWarmPrefix`：摘要请求 = **会话自己的 system 块**（`derive().system`）+
主循环同款 tools（`getActiveToolDefinitions` + MCP 工具）+ 区域消息原样 +
`COMPACTION_INSTRUCTION` 作为最后一条 user 消息，经 `llm.sideCall`
（`purpose: "compaction-summary"`，maxTokens 4096）发出。因为 system、tools、
消息前缀与最近一次主请求逐字节一致，这次旁调是**真前缀**——API 侧 KV 缓存
被复用而非失效，摘要的额外成本大幅下降。已知偏差：区域消息未经 forModel
过滤（异源 thinking 保留进摘要请求；同模型摘要调用下无害）。

指令要求输出**结构化 checkpoint**，八个固定小节缺一不可：
Primary Request and Intent / Key Technical Concepts / Files and Code /
Errors and Fixes / Pending Jobs / Current Work / Next Step / Critical Context。
规则条款：保留精确的路径、命令、错误串、标识符、数值、签名；忠实记录用户
纠正与显式指令；不提"本次摘要"这件事；若对话中已有 `<compacted-summary>` 块
（上一次的 checkpoint），**不逐字照搬**——仍真的事实保留、过期事实丢弃、
合并成单一整合摘要。

摘要落盘前经 `frameSummary` 包装：`CHECKPOINT_PREAMBLE`（"把这段当既有背景，
直接接着做，不必复述"）+ `<compacted-summary>` 开闭标签框住正文——让替换
消息在投影里成为自描述的既有背景。
