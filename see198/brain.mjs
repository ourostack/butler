// Stand-in for the model. It answers as Anthropic's API does, but thinks nothing: /brain/plan.json says, for words it sees in the
// conversation, which tools to call in which order and what to say. Everything else in the turn is the Butler's own program.
// plan: [{ when: "regex", steps: [{ name, args }], say: "text", wait: seconds before the first step }]
import http from "node:http"; import fs from "node:fs"
const flat = (c) => typeof c === "string" ? c : (c ?? []).map((b) => b.type === "text" ? b.text : b.type === "tool_result" ? "" : "").join("\n")
const log = (o) => fs.appendFileSync("/brain/log.ndjson", JSON.stringify({ at: new Date().toISOString(), ...o }) + "\n")
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let n = 0, refused = 0
// Issue 169: only what this request itself tells him counts: his instructions, and the tools he can see. A deferred tool is a name to look
// up, so its words count once he has loaded it. Not counted: the owner's words, and anything said earlier in the chat.
const paths = (t) => [...new Set(t.match(/\/media\/[a-z]+/g) ?? [])].sort()
function given(body, loaded) { const tools = body.tools ?? [], shell = tools.find((t) => t.name === "shell"), sys = flat(body.system); return { system: paths(sys), shell: shell ? shell.defer_loading ? "deferred" : "in sight" : "not offered", shell_paths: paths(shell?.description ?? ""), known: paths([sys, ...tools.filter((t) => !t.defer_loading || loaded).map((t) => t.description ?? "")].join("\n")) } }
// He goes only where he was told the folder is, lists it, and reads the first film or episode he finds there.
function look(plan, body, msgs, at, have, all, end) {
  const calls = msgs.slice(at).filter((x) => x.role === "assistant" && Array.isArray(x.content)).flatMap((x) => x.content.filter((b) => b.type === "tool_use")), loaded = calls.some((c) => c.name === "find_tools")
  const g = given(body, loaded), ran = calls.filter((c) => c.name === "shell"), why = `look ${JSON.stringify(g)}`
  const got = msgs.slice(at).filter((x) => x.role === "user" && Array.isArray(x.content)).flatMap((x) => x.content.filter((b) => b.type === "tool_result" && ran.some((c) => c.id === b.tool_use_id)).map((b) => typeof b.content === "string" ? b.content : (b.content ?? []).map((c) => c.text ?? "").join("\n")))
  if (g.shell === "deferred" && !loaded && all.has("find_tools")) return { name: "find_tools", args: { query: "select:shell" }, why }
  const dir = g.known.find((p) => p === plan.look)
  if (!dir) return { ...end(`${plan.mark} I was not told where that folder is. Told of: ${g.known.join(", ") || "none"}.`), why }
  if (!ran.length) return { name: "shell", args: { command: `find ${dir} -type f` }, why }
  const file = /\/media\/[^\n"\\]*?\.mkv/.exec(got[0] ?? "")?.[0]
  if (ran.length === 1 && file) return { name: "shell", args: { command: `ffprobe -v error -show_entries stream=codec_type,width,height:stream_tags=language -of csv=p=0 "${file}"` }, why }
  return { ...end(`${plan.mark} Looked in ${dir}. ${file ?? "No file"}: ${(got.at(-1) ?? "").slice(0, 500)}`), why }
}
function decide(body) {
  const plans = [...JSON.parse(fs.readFileSync("/brain/plan.json", "utf8")), { when: "await tick: (\\S+) —", steps: [{ name: "resolve_await", args: { name: "$1", verdict: "no", observation: "Not yet." } }], say: "done" }]
  const msgs = body.messages ?? []; let at = -1, plan, m
  for (let i = msgs.length - 1; i >= 0 && at < 0; i--) if (msgs[i].role === "user") { const t = flat(msgs[i].content); for (const p of plans) { m = new RegExp(p.when, "i").exec(t); if (m) { at = i; plan = p; break } } }
  const have = new Set((body.tools ?? []).filter((t) => !t.defer_loading).map((t) => t.name)), all = new Set((body.tools ?? []).map((t) => t.name))
  const end = (say) => have.has("settle") || !have.has("rest") ? (have.has("settle") ? { name: "settle", args: { answer: say, intent: "complete" } } : { say }) : { name: "rest", args: {} }
  if (!plan) return { ...end("Nothing to do."), why: "no plan" }
  const calls = msgs.slice(at).filter((x) => x.role === "assistant").flatMap((x) => Array.isArray(x.content) ? x.content.filter((b) => b.type === "tool_use") : [])
  const done = calls.filter((c) => !["find_tools", "settle", "rest", "ponder", "surface"].includes(c.name)), step = plan.steps?.[done.length]
  // Work the Butler holds for somebody must be handed back before he may rest: hand back the first item the refusal is about.
  const all_ = JSON.stringify([body.system, msgs]), frame = all_.lastIndexOf("[internal: current held work items"), held = frame < 0 ? null : /- \[([^\]\s]+)\] ([^"\\]{0,80})/.exec(all_.slice(frame))
  const last = JSON.stringify(msgs.at(-1)?.content ?? "")
  if (/held-work-unsurfaced/.test(last) && held && all.has("surface")) return { name: "surface", args: { delegationId: held[1], content: plan.say ?? "Done." }, why: `held for ${held[2]}: ${all_.slice(frame, frame + 900)}` }
  // Asked to hand an earlier, private thought on first: do that once, then answer.
  if (/still holding something from an earlier/.test(last)) { const has = have.has("ponder") || calls.some((c) => c.name === "find_tools" && JSON.stringify(c.input).includes("ponder")); return has ? { name: "ponder", args: { action: "create", kind: "reflection", objective: "Finish the earlier thought.", summary: "Kept for later.", success_criteria: "- it is finished", payload_json: "{}" }, why: "asked to ponder first" } : { name: "find_tools", args: { query: "select:ponder" }, why: "asked to ponder first" } }
  if (/rejected:|code: [a-z-]+\)/.test(last) && ++refused > 40) return { say: `${plan.mark ?? ""} ${plan.say ?? "Done."} (refused too often)`, why: "refused too often" }
  if (plan.look) return look(plan, body, msgs, at, have, all, end)
  // $RESULT in what he says is the last thing a tool gave him, so an answer shows what he really read.
  const text = (c) => typeof c === "string" ? c : Array.isArray(c) ? c.map((x) => x.text ?? "").join("\n") : "", results = msgs.slice(at).filter((x) => x.role === "user" && Array.isArray(x.content)).flatMap((x) => x.content.filter((b) => b.type === "tool_result" && (!done.length || done.some((c) => c.id === b.tool_use_id))).map((b) => text(b.content)))
  if (!step) return { ...end((plan.say ?? "Done.").replace("$RESULT", () => (results.filter((x) => x.trim() && !/^Loaded/.test(x)).at(-1) ?? "nothing").slice(0, 1500))), why: plan.when }
  const fill = (v) => typeof v === "string" ? v.replace(/\$(\d)/g, (_, d) => m[d] ?? "") : Array.isArray(v) ? v.map(fill) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)])) : v
  if (!have.has(step.name) && !calls.some((c) => c.name === "find_tools" && JSON.stringify(c.input).includes(step.name))) { if (have.has("find_tools")) return { name: "find_tools", args: { query: `select:${step.name}` }, why: plan.when }; if (!all.has(step.name)) return { ...end(`I have no tool ${step.name}.`), why: "no such tool" } }
  return { name: step.name, args: fill(step.args ?? {}), why: plan.when, wait: step.wait ?? (done.length === 0 ? plan.wait : 0) }
}
http.createServer((req, res) => {
  let b = ""; req.on("data", (d) => b += d).on("end", async () => {
    let body = {}; try { body = JSON.parse(b || "{}") } catch {}
    if (req.method !== "POST") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end('{"ok":true,"data":[]}') }
    if (req.url.includes("graphql")) { log({ graphql: String(b).slice(0, 300) }); res.writeHead(200, { "Content-Type": "application/json" }); return res.end('{"data":{"docker":{"containers":[{"id":"1","names":["/ouro-butler"],"state":"RUNNING","status":"Up"}]}}}') }
    const id = ++n, d = body.stream ? decide(body) : { say: "pong" }
    if (body.stream) { fs.mkdirSync('/brain/req', { recursive: true }); fs.writeFileSync(`/brain/req/${id}.json`, JSON.stringify(body)) }
    if (body.stream) log({ id, given: given(body, false), model: body.model, tools: body.tools?.length, last: flat(body.messages?.filter((x) => x.role === "user" && flat(x.content).trim()).at(-1)?.content).slice(-160), got: (Array.isArray(body.messages?.at(-1)?.content) ? body.messages.at(-1).content : []).filter((x) => x.type === "tool_result").map((x) => JSON.stringify(x.content).slice(0, 700)), told_of_folders: JSON.stringify([body.system, body.messages]).includes("When Robin shares the TV and film folders") || JSON.stringify([body.system, body.messages]).includes("shares the TV and film folders with me"), shell_says: (body.tools ?? []).find((t) => t.name === "shell")?.description, does: d.name ?? "text", args: d.args, why: d.why })
    if (d.wait) await sleep(d.wait * 1000)
    const block = d.name ? { type: "tool_use", id: `toolu_${id}_${Date.now()}`, name: d.name, input: d.args } : { type: "text", text: d.say }
    const usage = { input_tokens: 100, output_tokens: 20 }, msg = { id: `msg_${id}`, type: "message", role: "assistant", model: body.model, content: [block], stop_reason: d.name ? "tool_use" : "end_turn", stop_sequence: null, usage }
    if (!body.stream) { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify(msg)) }
    res.writeHead(200, { "Content-Type": "text/event-stream" }); const ev = (type, o) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`)
    ev("message_start", { message: { ...msg, content: [], stop_reason: null } })
    if (d.name) { ev("content_block_start", { index: 0, content_block: { ...block, input: {} } }); ev("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(d.args) } }) }
    else { ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } }); ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: d.say } }) }
    ev("content_block_stop", { index: 0 }); ev("message_delta", { delta: { stop_reason: msg.stop_reason, stop_sequence: null }, usage }); ev("message_stop", {}); res.end()
  })
}).listen(8787, "127.0.0.1")
