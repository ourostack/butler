// What a GitHub machine lacks: Telegram, a model and Unraid's API. Everything else in the try is the released Butler.
// Telegram is https on 443, as api.telegram.org; the model and Unraid's API are on 8787; the try itself talks to 8788:
// POST /say sends his owner's message, POST /photo and /voice a file from this machine with it, POST /tap says yes on
// the newest card, and POST /stop stops the lamp, an app of the server. GET / lists what he sent, GET /cards the messages with buttons,
// GET /turns how often his model was asked anything, and GET /restarts how often an app was restarted. POST /a2a takes what he writes
// to the other agent he knows, and GET /agent shows it (agent.mjs). GET /releases/... is GitHub's release page, from the files in
// /srv/try/releases, for a release that isn't marked as tried yet or was never released.
import fs from "node:fs"
import http from "node:http"
import https from "node:https"
import { agent, take } from "./agent.mjs"

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const read = async (req) => { let text = ""; for await (const chunk of req) text += chunk; return text }
const json = (res, body, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)) }
const parse = (text) => { try { return JSON.parse(text || "{}") } catch { return {} } }

const owner = { id: 4242, is_bot: false, first_name: "Robin", username: "robin_made_up" }
const bot = { id: 1, is_bot: true, first_name: "Butler", username: "made_up_butler_bot" }
const waiting = [], replies = [], cards = [], files = new Map()
let update = 100, message = 1000
// A healthy server in Unraid's words, with the app he is asked to restart.
const lamp = { id: "server:lamp", names: ["/lamp"], state: "RUNNING", status: "Up 5 days", autoStart: true }
const server = () => ({
  vars: { id: "server:1", name: "Lantern House", version: "7.2.3" }, info: { time: new Date().toISOString(), os: { uptime: 400_000 }, versions: { core: { unraid: "7.2.3", api: "4.0.0" } } },
  docker: { containers: [{ id: "server:butler", names: ["/ouro-butler"], state: "RUNNING", status: "Up 5 days", autoStart: true }, lamp] },
  array: { state: "STARTED", capacity: { kilobytes: { used: 400, free: 600, total: 1000 } }, disks: [{ name: "disk1", fsUsed: 400, fsFree: 600 }], parityCheckStatus: { status: "COMPLETED", date: new Date(Date.now() - 86_400_000).toISOString(), errors: 0 } },
  shares: [{ id: "server:tv", name: "tv", used: 400, free: 600, size: 1000 }], disks: [{ id: "server:disk", name: "disk1", smartStatus: "PASSED", temperature: 31 }], parityHistory: [], notifications: { list: [] },
})
/** What Sonarr was told, and what it says of itself. */
const sonarr = []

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

// What he is woken with on the v2 engine: news of a job he handed off, news of the house, or the job itself. Else it is his owner.
const JOB_NEWS = /(?:a job you handed off has news \([^\n]*\)\.|A job you handed off (is over|asks something|has gone quiet|waits for a yes)\.(?: This was so at [^\n]*)?)\n([^]*?)\n\nThe job: /
const HOUSE_NEWS = /Something changed in the house\.[^]*?\n- ([^\n]+)[^]*\(telegram:(\d+)\)/, JOB = "This job was handed to you from a conversation"
// A look at something he waits for, which the move made a habit of: what it is, whom he tells and how he ends it.
const WAIT = /You are waiting for this: ([^\n]+)[^]*?It has happened: tell [^\n]*?\(sense `(\w+)`, conversation `([^`]+)`\)[^\n]*?`tune_habit` \(id `([^`]+)`/
const ASKS = /Are you there (\d+)|photo number (\d+)|Restart the lamp (\d+)|Start the lamp (\d+)|Run uptime (\d+)|Write down (\d+)|Unwatch the episode (\d+)|(\[This (?:approved|denied|answer|didn't)[^\]]*\])|machine transcript; may mishear words\): *(.+)/g
// What another session of his gives the turn that runs in the chat to say there, and what he hears when that turn left it out.
const GIVEN = /\[(?:from|brought here by) your session [^\]]*\]\n([^]*)/, LEFT_OUT = /gave the turn running in (\w+) chat `(\d+)` this to say there:\n\n((?:>.*(?:\n|$))+)/
let restarts = 0

/**
 * On the v2 engine his words are the reply. In a chat he looks things up, records, and hands off what has to be done; the job does it
 * and ends with the result, and he is woken to tell his owner. What he does goes by the newest message that isn't a tool's result.
 */
function answerOnV2(body) {
  const words = (content) => (typeof content === "string" ? content : (content ?? []).filter((block) => block.type === "text").map((block) => block.text).join("\n"))
  // What the engine tells him beside a message can quote an earlier one, and is no message itself.
  const CONTEXT = /<turn_context[^]*?<\/turn_context>|^\[[^\]\n]* has waited \d+ [^\n]*\]$|^\[Your turn here is over\. [^]*?call rest\.\]$|\[harness: now\][^]*/gm, said = ({ content }) => words(content).replace(CONTEXT, "").trim()
  const messages = body.messages ?? [], text = (its) => ({ type: "text", text: its })
  const at = messages.findLastIndex((m) => m.role === "user" && [JOB_NEWS, HOUSE_NEWS, LEFT_OUT, WAIT, ASKS].some((each) => said(m).search(each) >= 0))
  // Everything a tool must have that isn't said here is some words of his own.
  const use = (ending, input) => {
    const tool = (body.tools ?? []).find(({ name }) => name.endsWith(ending))
    if (!tool) return text(`There is no ${ending} among my tools: ${(body.tools ?? []).map(({ name }) => name).join(" ")}`)
    // The engine gives only the name of most tools, and a model can call one only after a search has brought it.
    if (tool.defer_loading && !JSON.stringify(messages).includes(`"tool_name":"${tool.name}"`)) return { type: "tool_use", name: "find_tools", input: { names: [tool.name] } }
    return { type: "tool_use", name: tool.name, input: { ...Object.fromEntries((tool.input_schema?.required ?? []).map((name) => [name, "as they asked"])), ...input } }
  }
  const rest = () => use("rest", { reason: "nothing to do" })
  // After a turn the engine has him read once more what he was asked. He has done all of it, unless a message of his owner's came with that.
  const newest = messages.at(-1)
  if (at < 0 || (newest?.role === "user" && /^\[Your turn here is over\. /m.test(words(newest.content)) && !said(newest))) return rest()
  const searches = new Set(messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter(({ type, name }) => type === "tool_use" && name === "find_tools").map(({ id }) => id))
  const asked = said(messages[at]), results = messages.slice(at + 1).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((block) => block.type === "tool_result" && !searches.has(block.tool_use_id))
  const done = results.map((block) => (typeof block.content === "string" ? block.content : words(block.content))).join("\n")

  const [, news, result] = JOB_NEWS.exec(asked) ?? []
  if (result !== undefined) {
    // A job that waits for a yes has put its question in the chat already.
    if (results.length || news === "has gone quiet" || result.includes("it waits for approval")) return rest()
    // In the chat that asked, his own words are the answer.
    const address = /exactly these arguments, plus `text`: (\{.*\})/.exec(asked)?.[1]
    return address ? use("send_message", { ...JSON.parse(address), text: result }) : text(result)
  }
  const [, sense, conversation, left] = LEFT_OUT.exec(asked) ?? []
  if (left) return results.length ? rest() : use("send_message", { sense, conversation_id: conversation, text: left.replace(/^> ?/gm, "").trim() })
  // It can come with the message he answers, or while he is still at it.
  const given = messages.slice(at).map((m) => GIVEN.exec(said(m))?.[1]).filter(Boolean).at(-1)
  if (given) return text(given)
  const [, waited, where, whom, habit] = WAIT.exec(asked) ?? []
  if (waited) return [use("send_message", { sense: where, conversation_id: whom, text: `It has happened: ${waited}.` }), use("tune_habit", { id: habit, status: "cancelled" })][results.length] ?? rest()
  const [, finding, chat] = HOUSE_NEWS.exec(asked) ?? []
  if (finding) {
    return results.length ? rest() : use("send_message", { sense: "telegram", conversation_id: chat, text: `The house: ${finding}` })
  }
  const [, there, photo, restart, start, uptime, note, unwatch, answered, heard] = [...asked.matchAll(ASKS)].at(-1), inJob = asked.includes(JOB)
  if (there) return text(`Yes, I am here ${there}.`)
  if (photo) return text(`${JSON.stringify(messages[at].content).includes('"type":"image"') ? "I see" : "I don't see"} photo number ${photo}.`)
  if (heard) return text(`I heard: ${heard}`)
  if (answered) return text(`Noted: ${answered}`)
  // Quick, and nobody has to say yes to it, so it is done in the chat.
  if (start) return results.length ? text(`Start ${start}: ${done}`) : use("unraid_restart_container", { container: "lamp" })
  if (unwatch) return results.length ? text(`Unwatch ${unwatch}: ${done}`) : use("media_monitor", { service_id: 7, episode_ids: [71], monitored: false })
  if (!inJob) {
    if (results.length) return text(`I'm on it: ${done}`)
    const address = /^reply_to: (\{.*\})$/m.exec(words(messages[at].content))?.[1]
    if (!address) return rest()
    return use("hand_off", { job: `Do what they ask: ${asked}`, done_when: "It is done, and the result says what the tool answered.", words: asked, part_of: "Nothing covers it; I looked at my open tasks.", answer_to: JSON.parse(address) })
  }
  if (restart) return results.length ? text(`Restart ${restart}: ${done}`) : use("unraid_restart_container_with_approval", { container: "lamp" })
  if (uptime) return results.length ? text(`Uptime ${uptime}: ${done}`) : use("sanctuary_host_execute", { targetHost: "server", targetResource: "how long the server has been up", command: { kind: "executable", executable: "/usr/bin/uptime", arguments: ["-p"] }, workingDirectoryProfile: "host.root.v1", environmentProfile: "host.clean.v1", timeoutMs: 30_000 })
  return results.length ? text(`Written down ${note}: ${done}`) : use("write_file", { path: "desk/_record/notes/blue-pot.md", content: `The key is under the blue pot (${note}).\n` })
}
let turn = 0
async function modelAndUnraid(req, res) {
  const body = parse(await read(req))
  if (req.url.includes("graphql")) {
    if (body.query?.includes("SanctuaryRestart")) { restarts += 1; Object.assign(lamp, { state: "RUNNING", status: "Up 1 second" }); return json(res, { data: { docker: { restart: lamp } } }) }
    return json(res, { data: server() })
  }
  if (req.url.startsWith("/sonarr/")) {
    if (req.method !== "GET") sonarr.push(`${req.method} ${req.url} ${JSON.stringify(body)}`)
    return json(res, { version: "4.0.0", changed: sonarr })
  }
  if (req.method !== "POST") return json(res, { data: ["claude-opus-5-5", "claude-sonnet-5-5"].map((id) => ({ type: "model", id, name: id, display_name: id, vendor: "Anthropic", model_picker_enabled: true, supported_endpoints: ["/v1/messages"], capabilities: { type: "chat", family: id, limits: { max_context_window_tokens: 200_000, max_output_tokens: 32_000, max_prompt_tokens: 160_000 }, supports: { tool_calls: true, streaming: true, vision: true } } })) })
  const names = new Set((body.tools ?? []).map((tool) => tool.name))
  // No real model answers in milliseconds. One that does writes before his senses have connected after a start (ourostack/ouroboros#6145).
  await sleep(1_500)
  const id = ++turn, said = names.has("send_message") && !names.has("settle") ? answerOnV2(body) : answer(body), block = said.type === "text" ? said : { ...said, id: `toolu_${id}` }
  console.log(new Date().toISOString(), "model", JSON.stringify(said).slice(0, 900), "after", lastTold(body).slice(-900), "with", names.size, "tools", said.text?.startsWith("There is no") ? [...names].join(" ") : "")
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
  if (req.method !== "POST") return json(res, { "/cards": cards, "/turns": turn, "/restarts": restarts, "/agent": agent, "/sonarr": sonarr }[req.url] ?? replies)
  if (req.url === "/a2a") return json(res, take(parse(await read(req))))
  const text = await read(req), chat = { id: owner.id, type: "private", first_name: owner.first_name }
  const said = { message_id: ++message, from: owner, chat, date: Math.floor(Date.now() / 1000) }
  if (req.url === "/tap") {
    const { message: card, buttons, text: shown } = cards.at(-1), yes = buttons.find((button) => /approve|allow|yes/i.test(button.text)) ?? buttons[0]
    waiting.push({ update_id: ++update, callback_query: { id: String(update), from: owner, chat_instance: "1", message: { ...said, message_id: card, from: bot, text: shown }, data: yes.callback_data } })
    return json(res, { tapped: yes })
  }
  if (req.url === "/stop") { Object.assign(lamp, { state: "EXITED", status: "Exited (0) 2 minutes ago" }); return json(res, lamp) }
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
