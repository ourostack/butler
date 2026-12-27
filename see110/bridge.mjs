// Stands between the Butler and an open model on this machine (llama.cpp's server, which speaks Anthropic's message format itself).
// It passes everything on and writes everything down. It does three things Anthropic's own service does and llama.cpp's doesn't:
//   - a tool marked defer_loading stays out of the prompt until find_tools has loaded it, and its description then appears at that point
//     of the conversation, not at the top (see template.sh for the other half)
//   - it takes any model name
//   - it answers the one-token "are you there" check at once, so a busy model isn't taken for a dead one
// The Butler's chores in the background (turns nobody asked for) go to the scripted stand-in, so they don't hold up the one model.
import http from "node:http"; import fs from "node:fs"
const UP = "http://127.0.0.1:8090", log = (o) => fs.appendFileSync("/brain/log.ndjson", JSON.stringify({ at: new Date().toISOString(), ...o }) + "\n")
fs.mkdirSync("/brain/calls", { recursive: true }); let n = 0
function plain(body) {
  const loaded = new Set(), byName = new Map((body.tools ?? []).map((t) => [t.name, t])); let deferred = 0
  const messages = (body.messages ?? []).map((m) => Array.isArray(m.content) ? { ...m, content: m.content.map((b) => { if (b.type !== "tool_result" || !Array.isArray(b.content) || !b.content.some((x) => x.type === "tool_reference")) return b; const names = b.content.filter((x) => x.type === "tool_reference").map((x) => x.tool_name); names.forEach((x) => loaded.add(x)); return { ...b, content: `Loaded. You can call these functions now, in the same way as the others:\n<tools>\n${names.map((x) => byName.get(x)).filter(Boolean).map((t) => JSON.stringify({ type: "function", function: { name: t.name, description: t.description, parameters: t.input_schema } })).join("\n")}\n</tools>` } }) } : m)
  const now = [], later = []; for (const t of body.tools ?? []) { const { defer_loading, ...x } = t; if (!defer_loading) now.push(x); else if (loaded.has(t.name)) later.push({ ...x, description: `[[below]] ${x.description}` }); else deferred++ }
  return { out: { ...body, model: "local", messages, ...(body.tools ? { tools: [...now, ...later] } : {}), max_tokens: Math.min(body.max_tokens ?? 4096, 4096) }, listed: now.length + later.length, loaded: [...loaded], deferred }
}
// A side conversation (carry.mjs): call one named tool, write down what the Butler gives back, and finish. No model is asked.
function relay(body, res) {
  const want = fs.existsSync("/brain/relay.json") ? JSON.parse(fs.readFileSync("/brain/relay.json", "utf8")) : {}, all = new Map((body.tools ?? []).map((t) => [t.name, t])), { out } = plain(body)
  const from = body.messages.findLastIndex((m) => m.role === "user" && (typeof m.content === "string" || m.content.some((b) => b.type === "text")) && !(Array.isArray(m.content) && m.content.some((b) => b.type === "tool_result")))
  const uses = body.messages.slice(from).filter((m) => m.role === "assistant" && Array.isArray(m.content)).flatMap((m) => m.content.filter((b) => b.type === "tool_use")), mine = uses.find((u) => u.id.startsWith("relay_"))
  let next = { id: `relay_${Date.now()}`, name: want.name, input: want.input }
  if (mine) { const r = out.messages.flatMap((m) => Array.isArray(m.content) ? m.content : []).find((b) => b.type === "tool_result" && b.tool_use_id === mine.id)
    if (want.name && !fs.existsSync("/brain/relay.done.json")) { const names = new Set(want.name === "find_tools" ? plain(body).loaded : []); fs.writeFileSync("/brain/relay.part", JSON.stringify({ content: r?.content ?? "", tools: (out.tools ?? []).filter((t) => names.has(t.name)) })); fs.renameSync("/brain/relay.part", "/brain/relay.done.json") }
    // Asked to hand an earlier, private thought on first: do that once, then finish. Without this the side turn goes round until the sender gives up.
    if (/still holding something from an earlier/.test(JSON.stringify(body.messages.at(-1)?.content ?? "")) && !uses.some((u) => u.id.startsWith("later_"))) next = { id: `later_${Date.now()}`, name: "ponder", input: { action: "create", kind: "reflection", objective: "Finish the earlier thought.", summary: "Kept for later.", success_criteria: "- it is finished", payload_json: "{}" } }
    else next = { id: `end_${Date.now()}`, name: "settle", input: { answer: "Done.", intent: "complete" } } }
  else if (all.get(want.name)?.defer_loading && !uses.some((u) => u.id.startsWith("load_"))) next = { id: `load_${Date.now()}`, name: "find_tools", input: { query: `select:${want.name}` } }
  res.writeHead(200, { "Content-Type": "text/event-stream" }); const ev = (type, o) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`), usage = { input_tokens: 1, output_tokens: 1 }
  if (uses.filter((u) => u.id.startsWith("end_")).length > 4) { ev("message_start", { message: { id: next.id, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } }); ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } }); ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Done." } }); ev("content_block_stop", { index: 0 }); ev("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage }); ev("message_stop", {}); return res.end() }
  ev("message_start", { message: { id: next.id, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } }); ev("content_block_start", { index: 0, content_block: { type: "tool_use", id: next.id, name: next.name, input: {} } })
  ev("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(next.input) } }); ev("content_block_stop", { index: 0 }); ev("message_delta", { delta: { stop_reason: "tool_use", stop_sequence: null }, usage }); ev("message_stop", {}); res.end()
}
http.createServer((req, res) => {
  let b = ""; req.on("data", (d) => b += d).on("end", async () => {
    const json = (o, c = 200) => { res.writeHead(c, { "Content-Type": "application/json" }); res.end(typeof o === "string" ? o : JSON.stringify(o)) }
    if (req.url.includes("graphql")) return json({ data: { docker: { containers: [{ id: "1", names: ["/ouro-butler"], state: "RUNNING", status: "Up" }] } } })
    if (req.method !== "POST" || !req.url.includes("/messages")) return json({ ok: true, data: [] })
    let body; try { body = JSON.parse(b) } catch { return json({ type: "error", error: { type: "invalid_request_error", message: "not JSON" } }, 400) }
    if (body.max_tokens === 1) return json({ id: "msg_ping", type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: "pong" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } })
    const has = new Set((body.tools ?? []).map((t) => t.name))
    if (has.has("rest") && !has.has("settle")) { const f = http.request("http://127.0.0.1:8788/v1/messages", { method: "POST", headers: { "Content-Type": "application/json" } }, (up) => { res.writeHead(up.statusCode, up.headers); up.pipe(res) }); f.on("error", (e) => json({ type: "error", error: { type: "api_error", message: e.message } }, 502)); return f.end(b) }
    if (fs.existsSync("/brain/relay.json") || /"id":"(relay|load)_\d+"/.test(JSON.stringify(body.messages))) { log({ side: true, last: JSON.stringify(body.messages.at(-1)?.content ?? "").slice(-200) }); return relay(body, res) }
    const id = ++n, t0 = Date.now(), { out, listed, loaded, deferred } = plain(body), sys = JSON.stringify(body.system ?? "")
    const last = (body.messages ?? []).at(-1), rec = { id, stream: Boolean(body.stream), tools: listed, loaded, held_back: deferred, chars: { system: sys.length, tools: JSON.stringify(out.tools ?? []).length, messages: JSON.stringify(out.messages).length }, last: JSON.stringify(last?.content ?? "").slice(-300) }
    fs.writeFileSync(`/brain/calls/${id}.request.json`, JSON.stringify(out)); log({ ...rec, began: true })
    const stop = new AbortController(); let done = false; res.on("close", () => { if (!done) { log({ id, gave_up: "the Butler closed the connection", seconds: (Date.now() - t0) / 1000 }); stop.abort() } })
    const fwd = http.request(`${UP}/v1/messages`, { method: "POST", headers: { "Content-Type": "application/json", "anthropic-version": "2023-06-01" }, signal: stop.signal }, (up) => {
      let all = "", first; res.writeHead(up.statusCode, { "Content-Type": up.headers["content-type"] ?? "application/json" })
      up.on("data", (d) => { const s = d.toString(); if (!first && /content_block_start/.test(s)) first = Date.now(); all += s; res.write(d) })
      up.on("end", () => { done = true; res.end(); fs.writeFileSync(`/brain/calls/${id}.response.txt`, all)
        const ev = all.split("\n").filter((l) => l.startsWith("data:")).flatMap((l) => { try { return [JSON.parse(l.slice(5))] } catch { return [] } }), blocks = {}, usage = {}; let stopped
        for (const e of ev) { if (e.type === "message_start") Object.assign(usage, e.message.usage); if (e.type === "content_block_start") blocks[e.index] = { ...e.content_block, s: "" }; if (e.type === "content_block_delta") blocks[e.index].s += e.delta.text ?? e.delta.thinking ?? e.delta.partial_json ?? ""; if (e.type === "message_delta") { Object.assign(usage, e.usage); stopped = e.delta.stop_reason } }
        log({ id, http: up.statusCode, first_word_s: first ? (first - t0) / 1000 : null, seconds: (Date.now() - t0) / 1000, usage, stopped, said: Object.values(blocks).map((x) => ({ type: x.type, name: x.name, text: x.s })), ...(up.statusCode === 200 ? {} : { error: all.slice(0, 1500) }) }) })
    })
    fwd.on("error", (e) => { if (done) return; done = true; log({ id, failed: e.message, seconds: (Date.now() - t0) / 1000 }); if (!res.headersSent) json({ type: "error", error: { type: "api_error", message: e.message } }, 502); else res.end() })
    fwd.end(JSON.stringify(out))
  })
}).listen(8787, "127.0.0.1")
