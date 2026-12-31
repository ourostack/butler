// What a GitHub machine lacks: Telegram, a model and Unraid's API. Everything else in the try is the released Butler.
// Telegram is https on 443, as api.telegram.org; the model and Unraid's API are on 8787; the try itself talks to 8788:
// POST /say sends his owner's message, GET /replies lists what he sent.
import fs from "node:fs"
import http from "node:http"
import https from "node:https"

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const read = async (req) => { let text = ""; for await (const chunk of req) text += chunk; return text }
const json = (res, body, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)) }
const parse = (text) => { try { return JSON.parse(text || "{}") } catch { return {} } }

const owner = { id: 4242, is_bot: false, first_name: "Robin", username: "robin_made_up" }
const bot = { id: 1, is_bot: true, first_name: "Butler", username: "made_up_butler_bot" }
const waiting = [], replies = []
let update = 100, message = 1000

async function telegram(req, res) {
  const url = new URL(req.url, "https://api.telegram.org"), method = /^\/bot[^/]+\/(\w+)$/.exec(url.pathname)?.[1]
  const asked = { ...Object.fromEntries(url.searchParams), ...parse(await read(req)) }
  const ok = (result) => json(res, { ok: true, result })
  if (!method) return json(res, { ok: false, error_code: 404, description: "Not Found" }, 404)
  if (method === "getMe") return ok(bot)
  if (method === "getWebhookInfo") return ok({ url: "", has_custom_certificate: false, pending_update_count: 0 })
  if (method === "getUpdates") {
    while (waiting[0]?.update_id < Number(asked.offset ?? 0)) waiting.shift()
    const until = Date.now() + Math.min(Number(asked.timeout ?? 0), 20) * 1000
    while (!waiting.length && Date.now() < until && !res.destroyed) await sleep(200)
    return ok(waiting)
  }
  if (method === "sendMessage" || method === "editMessageText") {
    const text = asked.text ?? ""
    replies.push(text)
    return ok({ message_id: method === "sendMessage" ? ++message : Number(asked.message_id), date: Math.floor(Date.now() / 1000), chat: { id: Number(asked.chat_id), type: "private" }, from: bot, text })
  }
  return ok(true)
}

// The model answers as Anthropic's API does, and thinks nothing: "Are you there 3?" gets "Yes, I am here 3."
const lastTold = (body) => JSON.stringify(body.messages?.at(-1)?.content ?? "")
// The replay of #480: change a file the release installs, then keep the turn going for four minutes.
let edits = 0
function replay(body) {
  if (lastTold(body).includes("still holding something from an earlier")) return null
  const from = (body.messages ?? []).findLastIndex((m) => m.role === "user" && /Do the long job/.test(JSON.stringify(m.content)))
  const asked = JSON.stringify((body.messages ?? []).filter((m) => m.role === "user"))
  if (from < 0 || asked.lastIndexOf("Are you there") > asked.lastIndexOf("Do the long job")) return null
  const list = body.tools ?? [], names = new Set(list.map((t) => t.name)); if (!names.has("settle")) return null
  const since = body.messages.slice(from), blocks = since.flatMap((m) => Array.isArray(m.content) ? m.content : [])
  const uses = blocks.filter((b) => b.type === "tool_use"), did = (n) => uses.filter((b) => b.name === n)
  for (const b of blocks) if (b.type === "tool_result") { const u = uses.find((x) => x.id === b.tool_use_id); if (u && !seen.has(u.id)) { seen.add(u.id); fs.appendFileSync("/srv/try/out/results.txt", `${new Date().toISOString()} ${u.name} ${JSON.stringify(u.input)}\n${typeof b.content === "string" ? b.content : (b.content ?? []).map((x) => x.text ?? "").join("\n")}\n\n`) } }
  const call = (name, input) => { const t = list.find((x) => x.name === name); return (!t || t.defer_loading) && !JSON.stringify(uses).includes(`select:${name}`) ? { type: "tool_use", name: "find_tools", input: { query: `select:${name}` } } : { type: "tool_use", name, input } }
  const line = "// Where this server's files live inside the bundle it ships in"
  if (!did("edit_file").length && !did("query_active_work").length) {
    const next = edits ? call("query_active_work", { section: "health" }) : call("edit_file", { path: "mcp/media-mcp.mjs", old_string: line, new_string: `// An edit of his own.\n${line}` })
    if (next.name === "edit_file") edits += 1
    return next
  }
  if (did("query_active_work").length) return { type: "tool_use", name: "settle", input: { answer: "The long job started again from the top.", intent: "complete" } }
  if (did("shell").length < 12) return call("shell", { command: `sleep 20; echo step ${did("shell").length + 1}` })
  if (!did("query_active_work").length && !did("sanctuary_get_install_state").length) return call("sanctuary_get_install_state", {})
  return { type: "tool_use", name: "settle", input: { answer: "The long job is done.", intent: "complete" } }
}
const seen = new Set()
function answer(body) {
  const again = replay(body); if (again) return again
  const said = JSON.stringify((body.messages ?? []).filter((m) => m.role === "user")), last = [...said.matchAll(/Are you there (\d+)/g)].at(-1)
  const tools = new Set((body.tools ?? []).map((tool) => tool.name)), text = last ? `Yes, I am here ${last[1]}.` : "Nothing to do."
  // Told no, it does what he was told to do first, as a model would: repeating itself, it is asked again without end (ourostack/ouroboros#4581).
  const all = JSON.stringify([body.system, body.messages]), at = all.lastIndexOf("[internal: current held work items"), held = at < 0 ? null : /- \[([^\]\s]+)\]/.exec(all.slice(at))
  const told = lastTold(body), use = (name, input) => ({ type: "tool_use", name, input })
  if (told.includes("held-work-unsurfaced") && held && tools.has("surface")) return use("surface", { delegationId: held[1], content: text })
  if (told.includes("still holding something from an earlier")) {
    const ready = (body.tools ?? []).some((tool) => tool.name === "ponder" && !tool.defer_loading) || all.includes("select:ponder")
    if (!ready && tools.has("find_tools")) return use("find_tools", { query: "select:ponder" })
    return use("ponder", { action: "create", kind: "reflection", objective: "Finish the earlier thought.", summary: "Kept for later.", success_criteria: "- it is finished", payload_json: "{}" })
  }
  if (tools.has("settle")) return { type: "tool_use", name: "settle", input: { answer: text, intent: "complete" } }
  if (tools.has("rest")) return { type: "tool_use", name: "rest", input: {} }
  return { type: "text", text }
}
let turn = 0
async function modelAndUnraid(req, res) {
  const body = parse(await read(req))
  if (req.url.includes("graphql")) return json(res, { data: { docker: { containers: [{ id: "1", names: ["/ouro-butler"], state: "RUNNING", status: "Up" }] } } })
  if (req.method !== "POST") return json(res, { data: [] })
  const id = ++turn, said = answer(body), block = said.type === "text" ? said : { ...said, id: `toolu_${id}` }
  console.log(new Date().toISOString(), "model", JSON.stringify(said).slice(0, 200), "after", lastTold(body).slice(-300))
  const whole = { id: `msg_${id}`, type: "message", role: "assistant", model: body.model, content: [block], stop_reason: said.type === "text" ? "end_turn" : "tool_use", stop_sequence: null, usage: { input_tokens: 100, output_tokens: 20 } }
  if (!body.stream) return json(res, whole)
  res.writeHead(200, { "Content-Type": "text/event-stream" })
  const event = (type, more) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`)
  event("message_start", { message: { ...whole, content: [], stop_reason: null } })
  event("content_block_start", { index: 0, content_block: said.type === "text" ? { type: "text", text: "" } : { ...block, input: {} } })
  event("content_block_delta", { index: 0, delta: said.type === "text" ? { type: "text_delta", text: said.text } : { type: "input_json_delta", partial_json: JSON.stringify(said.input) } })
  event("content_block_stop", { index: 0 })
  event("message_delta", { delta: { stop_reason: whole.stop_reason, stop_sequence: null }, usage: whole.usage })
  event("message_stop", {})
  res.end()
}

async function theTry(req, res) {
  if (req.method !== "POST") return json(res, replies)
  const text = await read(req), chat = { id: owner.id, type: "private", first_name: owner.first_name }
  waiting.push({ update_id: ++update, message: { message_id: ++message, from: owner, chat, date: Math.floor(Date.now() / 1000), text } })
  json(res, { ok: true })
}

https.createServer({ key: fs.readFileSync("/srv/try/key.pem"), cert: fs.readFileSync("/srv/try/cert.pem") }, telegram).listen(443, "127.0.0.1")
http.createServer(modelAndUnraid).listen(8787, "127.0.0.1")
http.createServer(theTry).listen(8788, "127.0.0.1")
