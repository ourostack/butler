// Stand-in for the model. It answers as Anthropic's API does, but thinks nothing: /brain/plan.json says, for words it sees in the
// conversation, which tools to call in which order and what to say. Everything else in the turn is the Butler's own program.
// plan: [{ when: "regex", steps: [{ name, args }], say: "text", wait: seconds before the first step }]
import http from "node:http"; import fs from "node:fs"
const flat = (c) => typeof c === "string" ? c : (c ?? []).map((b) => b.type === "text" ? b.text : b.type === "tool_result" ? "" : "").join("\n")
const log = (o) => fs.appendFileSync("/brain/log.ndjson", JSON.stringify({ at: new Date().toISOString(), ...o }) + "\n")
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let n = 0, refused = 0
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
  if (/rejected:|code: [a-z-]+\)/.test(last) && ++refused > 40) return { say: plan.say ?? "Done.", why: "refused too often" }
  // $RESULT in what he says is the last thing a tool gave him, so an answer shows what he really read.
  const text = (c) => typeof c === "string" ? c : Array.isArray(c) ? c.map((x) => x.text ?? "").join("\n") : "", results = msgs.slice(at).filter((x) => x.role === "user" && Array.isArray(x.content)).flatMap((x) => x.content.filter((b) => b.type === "tool_result" && (!done.length || done.some((c) => c.id === b.tool_use_id))).map((b) => text(b.content)))
  if (!step) return { ...end((plan.say ?? "Done.").replace("$RESULT", () => (results.filter((x) => x.trim() && !/^Loaded/.test(x)).at(-1) ?? "nothing").slice(0, 1500))), why: plan.when }
  const fill = (v) => typeof v === "string" ? v.replace(/\$(\d)/g, (_, d) => m[d] ?? "") : Array.isArray(v) ? v.map(fill) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)])) : v
  if (!have.has(step.name) && !calls.some((c) => c.name === "find_tools" && JSON.stringify(c.input).includes(step.name))) { if (have.has("find_tools")) return { name: "find_tools", args: { query: `select:${step.name}` }, why: plan.when }; if (!all.has(step.name)) return { ...end(`I have no tool ${step.name}.`), why: "no such tool" } }
  return { name: step.name, args: fill(step.args ?? {}), why: plan.when, wait: step.wait ?? (done.length === 0 ? plan.wait : 0) }
}
// A healthy Unraid server, so nothing about the server itself wakes him.
const C = { containers: [{ id: "srv:1", names: ["/ouro-butler"], state: "RUNNING", status: "Up 2 hours", autoStart: true }] }
const healthy = (q) => /SanctuaryStorage/.test(q) ? { vars: { id: "srv:server" }, array: { state: "STARTED", capacity: { kilobytes: { used: "4000000000", free: "6000000000", total: "10000000000" } } }, shares: [{ id: "srv:media", name: "media", used: 4000000000, free: 6000000000, size: 10000000000 }], docker: C }
  : /SanctuaryDisks/.test(q) ? { disks: [{ id: "srv:disk1", name: "disk1", smartStatus: "PASSED", temperature: 34 }], array: { parityCheckStatus: { status: "COMPLETED", date: new Date(Date.now() - 5 * 864e5).toISOString(), duration: 40000, errors: 0, progress: 100, correcting: false, paused: false, running: false } } }
  : /ParityHistory/.test(q) ? { parityHistory: [{ date: new Date(Date.now() - 5 * 864e5).toISOString(), errors: 0, status: "COMPLETED" }] }
  : /SanctuaryNotifications/.test(q) ? { notifications: { list: [] } }
  : /SanctuarySystem/.test(q) ? { vars: { id: "srv:server", name: "tower", version: "7.1.0" }, info: { time: new Date().toISOString(), os: { uptime: 864000 }, versions: { core: { unraid: "7.1.0", api: "4.0.0" } } }, array: { state: "STARTED" } }
  : { docker: C }
http.createServer((req, res) => {
  let b = ""; req.on("data", (d) => b += d).on("end", async () => {
    let body = {}; try { body = JSON.parse(b || "{}") } catch {}
    if (req.method !== "POST") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end('{"ok":true,"data":[]}') }
    if (req.url.includes("graphql")) { log({ graphql: String(b).slice(0, 300) }); res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ data: healthy(String(b)) })) }
    const id = ++n, d = body.stream ? decide(body) : { say: "pong" }
    if (body.stream) log({ id, model: body.model, tools: body.tools?.length, last: flat(body.messages?.filter((x) => x.role === "user" && flat(x.content).trim()).at(-1)?.content).slice(-160), got: (Array.isArray(body.messages?.at(-1)?.content) ? body.messages.at(-1).content : []).filter((x) => x.type === "tool_result").map((x) => JSON.stringify(x.content).slice(0, 700)), told_of_folders: JSON.stringify([body.system, body.messages]).includes("When Robin shares the TV and film folders") || JSON.stringify([body.system, body.messages]).includes("shares the TV and film folders with me"), does: d.name ?? "text", args: d.args, why: d.why })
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
