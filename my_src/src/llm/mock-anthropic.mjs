// 本地假服务器：讲真 Anthropic Messages API（POST /v1/messages，阻塞与 SSE
// 流式都支持），按*剧本*回放场景。agent 代码零改动——只有 ANTHROPIC_BASE_URL
// 指向这里——教学代码里因此不需要任何测试分支。
//
// 回放哪一幕由请求自身推导：`messages` 里已有的 assistant 消息条数就是下一
// turn 的下标。无状态，与客户端怎么重放历史无关。
//
// 一个 scenario 是 { id, turns: [ turn, ... ] }，每个 turn 形如：
//   { "tools": [ { "name": "...", "input": {...} } ], "text": "optional preamble" }  -> stop_reason tool_use
//   { "text": "..." }                                                                 -> stop_reason end_turn
//   每轮可选 { "usage": { "input_tokens": N, "output_tokens": M } }
//   每轮可选 { "failWith": { "status": 429 } }  -> 不回剧本消息，改回该 HTTP
//     错误（Anthropic 错误体）；计数器照常前进，客户端的 RETRY 落到下一 turn
//   每轮可选 { "delayMs": N }  -> 响应挂起 N ms 再吐
//     （把"turn 运行中"的窗口撑宽，给 handle/inbox 探针用）
//
// 每个请求都追加进 MOCK_LOG（JSONL），测试在其上断言。

import { createServer } from "http";
import { appendFileSync } from "fs";

function messageFromTurn(turn, model, reqIndex) {
  const content = [];
  if (turn.text && (turn.tools?.length)) content.push({ type: "text", text: turn.text });
  else if (turn.text) content.push({ type: "text", text: turn.text });
  (turn.tools || []).forEach((t, j) => {
    content.push({ type: "tool_use", id: `toolu_mock_${reqIndex}_${j}`, name: t.name, input: t.input ?? {} });
  });
  const stop_reason = turn.tools?.length ? "tool_use" : "end_turn";
  const usage = turn.usage || { input_tokens: 100, output_tokens: 20 };
  return { id: `msg_mock_${reqIndex}`, type: "message", role: "assistant", model, content, stop_reason, stop_sequence: null, usage };
}

function writeBlocking(res, msg) {
  const body = JSON.stringify(msg);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(body);
}

function sse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

async function writeStreaming(res, msg) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  sse(res, "message_start", { type: "message_start", message: { ...msg, content: [], stop_reason: null, usage: { ...msg.usage, output_tokens: 0 } } });
  msg.content.forEach((block, i) => {
    if (block.type === "text") {
      sse(res, "content_block_start", { type: "content_block_start", index: i, content_block: { type: "text", text: "" } });
      // 把文本切成几段，让流式分块可被观察到。
      const chunks = block.text.match(/.{1,24}(\s|$)|.+$/g) || [block.text];
      for (const c of chunks) sse(res, "content_block_delta", { type: "content_block_delta", index: i, delta: { type: "text_delta", text: c } });
      sse(res, "content_block_stop", { type: "content_block_stop", index: i });
    } else {
      sse(res, "content_block_start", { type: "content_block_start", index: i, content_block: { type: "tool_use", id: block.id, name: block.name, input: {} } });
      sse(res, "content_block_delta", { type: "content_block_delta", index: i, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
      sse(res, "content_block_stop", { type: "content_block_stop", index: i });
    }
  });
  sse(res, "message_delta", { type: "message_delta", delta: { stop_reason: msg.stop_reason, stop_sequence: null }, usage: { output_tokens: msg.usage.output_tokens } });
  sse(res, "message_stop", { type: "message_stop" });
  res.end();
}

// 启动 mock。返回 { url, close, port }。
// scenario 既可以是扁平的（{turns}）——单条 "main" 轨——也可以是多轨
// （{tracks: {main: {turns}, compact: {match, turns}, ...}}）。每个请求按
// `match` 子串在 system prompt 里命中与否路由到某条轨（这样 compaction 这类
// 辅助调用就能与主循环区分开）；都不命中落 "main"。每条轨有独立请求计数器，
// 辅助调用不打乱主循环的 turn 下标。
export function startMock({ scenario, logPath, capturePath } = {}) {
  const tracks = scenario?.tracks || { main: { turns: scenario?.turns || [] } };
  const counters = {};
  let reqIndex = 0;

  const server = createServer((req, res) => {
    // C4：客户端 abort（cancel 探针）后响应写出会打到已销毁的 socket——
    // 没有这个防护，res 的 error 事件没人接，mock 进程直接崩
    res.on("error", () => {});
    if (req.method !== "POST" || !req.url.startsWith("/v1/messages")) {
      res.writeHead(404); res.end("not found"); return;
    }
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      let body;
      try { body = JSON.parse(raw); } catch { res.writeHead(400); res.end("bad json"); return; }

      const system = typeof body.system === "string" ? body.system : (Array.isArray(body.system) ? body.system.map((b) => b.text).join("") : "");
      // ch20 起 withCacheBreakpoints 会把最后一条消息的字符串 content 规范化为
      // block 数组（打 cache_control 用），所以提取要兼容两种形状
      const firstUserText = (() => {
        const m = (body.messages || []).find((x) => x.role === "user");
        if (typeof m?.content === "string") return m.content;
        if (Array.isArray(m?.content)) return m.content.map((b) => b.text ?? "").join("");
        return "";
      })();
      // ch22：最后一条 user 消息的 text 块——memory 注入追加在末条 user 消息上，
      // firstUserText 看不到它。tool_result 块本身不算 text
      const lastUserText = (() => {
        const msgs = body.messages || [];
        for (let i = msgs.length - 1; i >= 0; i--) {
          const m = msgs[i];
          if (m?.role !== "user") continue;
          if (typeof m.content === "string") return m.content;
          if (Array.isArray(m.content)) {
            return m.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
          }
          return "";
        }
        return "";
      })();
      const toolNames = (body.tools || []).map((t) => t.name);
      // 按结构化匹配路由到辅助轨（system 子串 + 可选 firstUser / tools）。
      // 遍历全部轨而非首个命中即停，歧义时响亮失败——一个请求绝不允许同时
      // 匹配两条轨（那是 scenario 写错，或轨标记串与主 system prompt 撞了）。
      const matches = (t) =>
        (!t.match || system.includes(t.match)) &&
        (!t.firstUserContains || firstUserText.includes(t.firstUserContains)) &&
        (!t.lastUserContains || lastUserText.includes(t.lastUserContains)) &&
        (!t.toolsInclude || t.toolsInclude.every((n) => toolNames.includes(n)));
      const hits = Object.entries(tracks).filter(([name, t]) =>
        name !== "main" && (t.match || t.lastUserContains || t.firstUserContains) && matches(t));
      let track = "main";
      if (hits.length > 1) {
        const err = { type: "error", error: { type: "mock_ambiguous_route", message: `request matched multiple tracks: ${hits.map(([n]) => n).join(", ")}` } };
        if (logPath) appendFileSync(logPath, JSON.stringify({ type: "ambiguous", req: reqIndex, tracks: hits.map(([n]) => n), system }) + "\n");
        res.writeHead(500, { "content-type": "application/json" }); res.end(JSON.stringify(err)); return;
      }
      if (hits.length === 1) track = hits[0][0];

      // E3 snapshot：完整请求体逐字节捕获（快照录制用；与 logPath 的摘要
      // 事件互不影响——录制是追加通道，replay 断言吃的是规范化后的产物）。
      // 带 track 写入——并行轨（memory 侧调等）与主轨的**到达顺序**是回环
      // TCP 竞态，规范层按轨名稳定排序后字节锚；轨内到达序 = 轮次序，仍锚。
      if (capturePath) appendFileSync(capturePath, JSON.stringify({ track, body }) + "\n");

      const turnIndex = counters[track] || 0;
      const turn = (tracks[track]?.turns || [])[turnIndex];

      // agent 送回的 tool_result 块——工具确实跑过的证据，且带着真实输出
      // （坏工具会在这里露出马脚：内容不对）。
      const toolResults = [];
      for (const m of body.messages || []) {
        if (Array.isArray(m.content)) for (const b of m.content) {
          if (b.type === "tool_result") toolResults.push({ tool_use_id: b.tool_use_id, content: typeof b.content === "string" ? b.content : JSON.stringify(b.content) });
        }
      }
      if (logPath) {
        appendFileSync(logPath, JSON.stringify({
          type: "request",
          req: reqIndex,
          track,
          turnIndex,
          system,
          tools: toolNames,
          toolResults,
          messageCount: (body.messages || []).length,
          firstUserText,
          lastUserText,
          stream: !!body.stream,
        }) + "\n");
      }

      // 队列耗尽：响亮失败。假绿比红测试更糟。
      if (!turn) {
        const err = { type: "error", error: { type: "mock_exhausted", message: `mock track "${track}" has no turn ${turnIndex}` } };
        if (logPath) appendFileSync(logPath, JSON.stringify({ type: "exhausted", req: reqIndex, track, turnIndex }) + "\n");
        res.writeHead(500, { "content-type": "application/json" }); res.end(JSON.stringify(err)); return;
      }
      counters[track] = turnIndex + 1;

      // C4：可选延迟——把响应卡住，让"turn 运行中"的窗口变宽（handle/inbox
      // 场景的 send/followup/cancel 探针在延迟期内落子，时序确定不靠竞速）
      if (turn.delayMs) await new Promise((r) => setTimeout(r, turn.delayMs));

      // 注入失败（ch20 重试测试用）：计数器在上面已前进，客户端的重试落到
      // 下一 turn——与真服务器行为完全一致。
      if (turn.failWith) {
        const status = turn.failWith.status || 429;
        const errTypes = { 429: "rate_limit_error", 503: "overloaded_error", 529: "overloaded_error" };
        if (logPath) appendFileSync(logPath, JSON.stringify({ type: "response", req: reqIndex, failWith: status }) + "\n");
        reqIndex++;
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: errTypes[status] || "api_error", message: turn.failWith.message || `mock injected failure (HTTP ${status})` } }));
        return;
      }

      const msg = messageFromTurn(turn, body.model || "mock", reqIndex);
      if (logPath) appendFileSync(logPath, JSON.stringify({
        type: "response", req: reqIndex, stop_reason: msg.stop_reason,
        tool_use: msg.content.filter((b) => b.type === "tool_use").map((b) => ({ name: b.name, input: b.input })),
      }) + "\n");
      reqIndex++;

      if (body.stream) await writeStreaming(res, msg);
      else writeBlocking(res, msg);
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      // closeAllConnections：SDK fetch 的 keep-alive 空闲连接不主动断，
      // server.close 会等它们到天荒地老（进程内复用 mock 的测试会被吊死）
      resolve({ url: `http://127.0.0.1:${port}`, port, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) });
    });
  });
}
