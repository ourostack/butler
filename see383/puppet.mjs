// Stands in for the model in the scripted tries. It makes the calls in /brain/play.json in order, one at a time, then gives the answer in it.
// Told to speak first, it speaks and makes the call again. It writes down everything the Butler hands back.
import http from "node:http"; import fs from "node:fs"
let play = { id: "" }, at = 0, seq = 0, loaded = new Set(), last = null, got, told = 0
const text = (c) => typeof c === "string" ? c : (c ?? []).map((b) => b.type === "tool_result" ? text(b.content) : b.text ?? JSON.stringify(b)).join("\n")
http.createServer((req, res) => {
  let b = ""; req.on("data", (d) => b += d).on("end", () => {
    const json = (o, c = 200) => { res.writeHead(c, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)) }
    if (req.url.includes("graphql")) return json({ data: { docker: { containers: [] } } })
    if (req.method !== "POST" || !req.url.includes("/messages")) return json({ ok: true, data: [] })
    const body = JSON.parse(b), tools = new Map((body.tools ?? []).map((t) => [t.name, t]))
    if (body.max_tokens === 1) return json({ id: "msg_ping", type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: "pong" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } })
    if (!tools.has("settle")) return json({ type: "error", error: { type: "api_error", message: "no background work here" } }, 502)
    const now = JSON.parse(fs.readFileSync("/brain/play.json", "utf8")); if (now.id !== play.id) { play = now; at = 0; loaded = new Set(); last = null; told = 0; got = { id: play.id, results: [], still_needed: [], steps: 0 } }
    const back = text(body.messages.at(-1)?.content), held = /speak-first/.test(back); got.steps++
    if (/Still needed/i.test(back)) got.still_needed.push(back.slice(0, 400))
    if (last?.kind === "call" && !held) { got.results.push({ call: play.calls[at], back }); at++ }
    if (last?.kind === "settle" && !held) told++
    const next = play.calls[at]; let use
    if (held) { last = { kind: "speak" }; use = ["speak", { message: `Looking at that now, step ${got.steps}.` }] }
    else if (next && tools.get(next.name)?.defer_loading && !loaded.has(next.name)) { loaded.add(next.name); last = { kind: "load" }; use = ["find_tools", { query: `select:${next.name}` }] }
    else if (next) { last = { kind: "call" }; use = [next.name, next.input] }
    else { last = { kind: "settle" }; use = ["settle", { answer: play.answer, intent: "complete" }] }
    fs.writeFileSync("/brain/got.json", JSON.stringify(got))
    const id = `play_${Date.now()}_${++seq}`, usage = { input_tokens: 1, output_tokens: 1 }, ev = (type, o) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`)
    res.writeHead(200, { "Content-Type": "text/event-stream" }); ev("message_start", { message: { id, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } })
    ev("content_block_start", { index: 0, content_block: { type: "tool_use", id, name: use[0], input: {} } }); ev("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(use[1]) } }); ev("content_block_stop", { index: 0 })
    ev("message_delta", { delta: { stop_reason: "tool_use", stop_sequence: null }, usage }); ev("message_stop", {}); res.end()
  })
}).listen(8787, "127.0.0.1")
