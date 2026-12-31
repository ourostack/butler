// What a GitHub machine lacks: Telegram, a model and Unraid's API. Everything else in the try is the released Butler.
// Telegram is https on 443, as api.telegram.org; the model and Unraid's API are on 8787; the try itself talks to 8788:
// POST /say sends his owner's message, POST /photo and /voice a file from this machine with it, POST /tap says yes on
// the newest card; GET / lists what he sent, and GET /cards the messages with buttons. GET /releases/... is GitHub's release page, from
// the files in /srv/try/releases, for a release that isn't marked as tried yet or was never released.
import fs from "node:fs"
import http from "node:http"
import https from "node:https"

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const read = async (req) => { let text = ""; for await (const chunk of req) text += chunk; return text }
const json = (res, body, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)) }
const parse = (text) => { try { return JSON.parse(text || "{}") } catch { return {} } }

const owner = { id: 4242, is_bot: false, first_name: "Robin", username: "robin_made_up" }
const bot = { id: 1, is_bot: true, first_name: "Butler", username: "made_up_butler_bot" }
const waiting = [], replies = [], cards = [], files = new Map()
let update = 100, message = 1000
// The app he is asked to restart, in Unraid's words.
const lamp = { id: "lamp:1", names: ["/lamp"], state: "RUNNING", status: "Up 5 days", autoStart: true }

async function telegram(req, res) {
  const url = new URL(req.url, "https://api.telegram.org"), wanted = /^\/file\/bot[^/]+\/(.+)$/.exec(url.pathname)?.[1]
  if (wanted) { res.writeHead(files.has(wanted) ? 200 : 404); return res.end(files.get(wanted)) }
  const method = /^\/bot[^/]+\/(\w+)$/.exec(url.pathname)?.[1]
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
  if (method === "getFile") return ok({ file_id: asked.file_id, file_unique_id: asked.file_id, file_size: files.get(asked.file_id)?.length, file_path: asked.file_id })
  if (method === "sendMessage" || method === "editMessageText") {
    const text = asked.text ?? ""
    replies.push(text)
    const buttons = asked.reply_markup?.inline_keyboard?.flat() ?? []
    if (buttons.length) cards.push({ message: method === "sendMessage" ? message + 1 : Number(asked.message_id), text, buttons })
    return ok({ message_id: method === "sendMessage" ? ++message : Number(asked.message_id), date: Math.floor(Date.now() / 1000), chat: { id: Number(asked.chat_id), type: "private" }, from: bot, text })
  }
  return ok(true)
}

// The model answers as Anthropic's API does, and thinks nothing: "Are you there 3?" gets "Yes, I am here 3."
const lastTold = (body) => JSON.stringify(body.messages?.at(-1)?.content ?? "")
function answer(body) {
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

/** On the v2 engine his words are the reply, and tools are for doing things. What he does goes by the owner's newest words. */
function answerOnV2(body) {
  const words = (content) => (typeof content === "string" ? content : (content ?? []).filter((block) => block.type === "text").map((block) => block.text).join("\n"))
  const messages = body.messages ?? [], ASKS = /Are you there (\d+)|photo number (\d+)|Restart the lamp (\d+)|Run uptime (\d+)|Write down (\d+)|machine transcript; may mishear words\): *(.+)/g
  const at = messages.findLastIndex((m) => m.role === "user" && words(m.content).search(ASKS) >= 0)
  const text = (words_) => ({ type: "text", text: words_ })
  if (at < 0) return { type: "tool_use", name: "rest", input: { reason: "nothing to do" } }
  const [, there, photo, restart, uptime, note, heard] = [...words(messages[at].content).matchAll(ASKS)].at(-1)
  const results = messages.slice(at + 1).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((block) => block.type === "tool_result")
  const done = results.map((block) => (typeof block.content === "string" ? block.content : words(block.content))).join("\n")
  const call = (ending, input, then) => {
    if (results.length) return text(then)
    const name = (body.tools ?? []).map((tool) => tool.name).find((each) => each.endsWith(ending))
    return name ? { type: "tool_use", name, input } : text(`There is no ${ending} among my tools: ${(body.tools ?? []).map((tool) => tool.name).join(" ")}`)
  }
  if (there) return text(`Yes, I am here ${there}.`)
  if (photo) return text(`${JSON.stringify(messages[at].content).includes('"type":"image"') ? "I see" : "I don't see"} photo number ${photo}.`)
  if (restart) return call("unraid_restart_container_with_approval", { container: "lamp" }, `Restart ${restart}: ${done}`)
  if (uptime) return call("sanctuary_host_execute", { targetHost: "server", targetResource: "how long the server has been up", command: { kind: "executable", executable: "/usr/bin/uptime", arguments: ["-p"] }, workingDirectoryProfile: "host.root.v1", environmentProfile: "host.clean.v1", timeoutMs: 30_000 }, `Uptime ${uptime}: ${done}`)
  if (note) return call("write_file", { path: "desk/_record/notes/blue-pot.md", content: `The key is under the blue pot (${note}).\n` }, `Written down ${note}: ${done}`)
  return text(`I heard: ${heard}`)
}
let turn = 0
async function modelAndUnraid(req, res) {
  const body = parse(await read(req))
  if (req.url.includes("graphql")) {
    if (body.query?.includes("SanctuaryRestart")) { lamp.status = "Up 1 second"; return json(res, { data: { docker: { restart: lamp } } }) }
    return json(res, { data: { docker: { containers: [{ id: "1", names: ["/ouro-butler"], state: "RUNNING", status: "Up", autoStart: true }, lamp] } } })
  }
  if (req.method !== "POST") return json(res, { data: ["claude-opus-5-5", "claude-sonnet-5-5"].map((id) => ({ type: "model", id, name: id, display_name: id, vendor: "Anthropic", model_picker_enabled: true, supported_endpoints: ["/v1/messages"], capabilities: { type: "chat", family: id, limits: { max_context_window_tokens: 200_000, max_output_tokens: 32_000, max_prompt_tokens: 160_000 }, supports: { tool_calls: true, streaming: true, vision: true } } })) })
  const names = new Set((body.tools ?? []).map((tool) => tool.name))
  const id = ++turn, said = names.has("send_message") && !names.has("settle") ? answerOnV2(body) : answer(body), block = said.type === "text" ? said : { ...said, id: `toolu_${id}` }
  console.log(new Date().toISOString(), "model", JSON.stringify(said).slice(0, 200), "after", lastTold(body).slice(-300), "with", names.size, "tools", said.text?.startsWith("There is no") ? [...names].join(" ") : "")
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
  if (req.url.startsWith("/releases/")) {
    try { return res.end(fs.readFileSync(`/srv/try${new URL(req.url, "http://here").pathname}`)) } catch { return json(res, {}, 404) }
  }
  if (req.method !== "POST") return json(res, req.url === "/cards" ? cards : replies)
  const text = await read(req), chat = { id: owner.id, type: "private", first_name: owner.first_name }
  const said = { message_id: ++message, from: owner, chat, date: Math.floor(Date.now() / 1000) }
  if (req.url === "/tap") {
    const { message: card, buttons, text: shown } = cards.at(-1), yes = buttons.find((button) => /approve|allow|yes/i.test(button.text)) ?? buttons[0]
    waiting.push({ update_id: ++update, callback_query: { id: String(update), from: owner, chat_instance: "1", message: { ...said, message_id: card, from: bot, text: shown }, data: yes.callback_data } })
    return json(res, { tapped: yes })
  }
  if (req.url === "/say") said.text = text
  else {
    // The file's place on this machine on the first line, then what the owner says with it.
    const [file, ...caption] = text.split("\n"), file_id = file.split("/").at(-1), bytes = fs.readFileSync(file)
    files.set(file_id, bytes)
    const about = { file_id, file_unique_id: file_id, file_size: bytes.length }
    Object.assign(said, req.url === "/photo" ? { photo: [{ ...about, width: 64, height: 64 }] } : { voice: { ...about, duration: 3, mime_type: "audio/ogg" } }, caption.length ? { caption: caption.join("\n") } : {})
  }
  waiting.push({ update_id: ++update, message: said })
  json(res, { ok: true })
}

https.createServer({ key: fs.readFileSync("/srv/try/key.pem"), cert: fs.readFileSync("/srv/try/cert.pem") }, telegram).listen(443, "127.0.0.1")
http.createServer(modelAndUnraid).listen(8787, "127.0.0.1")
http.createServer(theTry).listen(8788, "127.0.0.1")
