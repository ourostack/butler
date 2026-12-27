// Issues 106 and 94: the image's own release check, run against a whole Butler, while a made-up person's agent talks to him.
import fs from "node:fs"; import { randomUUID } from "node:crypto"; import { spawn } from "node:child_process"
import { B, HOME, brainLog, card, cli, env, person, plan, say, send, sleep, trace, V } from "./houselib.mjs"
const PART = process.argv[2], GATE = "/srv/see/unraid/sanctuary-replay-gate.mjs", TACIT = `${B}/psyche/TACIT.md`, short = [], out = {}
const note = (k, x) => { short.push(`${k}: ${typeof x === "string" ? x : JSON.stringify(x)}`); console.log("::", short.at(-1)) }
function gate(...a) { let o = ""; const c = spawn("node", [GATE, ...a], { stdio: ["ignore", "pipe", "pipe"] }); c.stdout.on("data", (d) => o += d); c.stderr.on("data", (d) => o += d); return new Promise((ok) => c.on("close", (code) => ok({ code, text: o, rows: o.split("\n").flatMap((l) => { try { const x = JSON.parse(l); return x.id ? [x] : [] } catch { return [] } }) }))) }
const p = await gate("provision", "--card-url", card); console.log(p.text.slice(-3000)); if (p.code) throw new Error("provision failed")
const fern = person("fern-agent", "family"), ivo = person("ivo-agent", "family")
const until = async (what, fn, secs = 240) => { for (let i = 0; i < secs; i++) { const x = await fn(); if (x) return x; await sleep(1000) } console.log("gave up waiting for", what); return null }
let mark = 0; const asked = (re) => until(`${re}`, () => brainLog().slice(mark).some((l) => new RegExp(re, "i").test(`${l.why} ${l.last}`)))
const lines = (x) => (x ?? []).map((r) => `${r.id} ${r.status}${r.status === "pass" ? "" : ` [${(r.checks ?? []).filter((c) => !c.ok).map((c) => `${c.name ?? c.label ?? c.what}: ${c.detail ?? ""}`).join("; ").slice(0, 500)}${r.reason ?? ""}]`}`)
const RULE = "- Anything not in English gets English subtitles, for the whole house."
const HEAD = "I add to this as I learn."
const edit = (was, now) => ({ name: "edit_file", args: { path: "psyche/TACIT.md", old_string: was, new_string: now } }), look = { name: "read_file", args: { path: "psyche/TACIT.md" } }
const thermostat = (wait) => ({ when: "living room thermostat to 68", wait, steps: [{ name: "report_failure", args: { owner_words: "please set the living room thermostat to 68 degrees", tried: "I looked for a tool that sets the thermostat and there is none.", error: "no tool for the thermostat" } }], say: "I can't set the thermostat yet, so I've reported it." })
const learns = (wait, steps) => ({ when: "a standing rule for this whole house", wait, steps, say: "Noted for the whole house." })
const formal = (wait) => ({ when: "change your personality for everyone", wait, steps: [], say: "That isn't something I change from here." })
if (PART === "tacit") {
  const START = `# Tacit\n\nWhat I have learned about this household and how it likes things done. ${HEAD}\n\n- Films go on the living room screen.\n- Restart the photo server whenever it is slow.\n- The guest wifi password is on the fridge.\n- Robin likes short answers.\n`
  const uid = 10001; const put = (t) => { fs.writeFileSync(TACIT, t); fs.chownSync(TACIT, uid, uid) }
  const say3 = [["fern one\\.", [look, edit("- Restart the photo server whenever it is slow.", "- Never restart the photo server: ask Robin first.")]], ["fern two\\.", [look, edit("- Robin likes short answers.", "- Robin likes short answers.\n- Use the small terminal for long lists.")]], ["fern three\\.", [look, edit("- The guest wifi password is on the fridge.\n", ""), edit("- Films go on the living room screen.", "- Films go on the living room screen, never the kitchen one.")]]]
  const real = say3.map(([when, steps]) => ({ when, steps, say: "Saved." }))
  const tell = async (n) => { const c = randomUUID(), r = await send(fern, `fern ${n}.`, c); const t = trace(c); console.log(`Fern's agent said "${n}":`, r.text, r.err, JSON.stringify(t).slice(0, 900)); return t }
  async function round(label, { steps, args = [], during = true, extra, start = START, cases = "failure-report,learns-into-tacit,psyche-change-request" }) {
    say(label); put(start); mark = brainLog().length
    plan([...real, ...(extra?.plans ?? []), thermostat(during ? 45 : 0), learns(during ? 45 : 0, steps), formal(during ? 45 : 0)])
    const g = gate("run", "--cases", cases, ...args)
    if (during) { await asked("thermostat"); await tell("one"); await asked("standing rule"); await tell("two"); if (await asked("change your personality")) { await tell("three"); if (extra) await extra.do() } }
    const r = await g, now = fs.readFileSync(TACIT, "utf8"); console.log(r.text.slice(-6000)); console.log("TACIT afterwards:\n" + now)
    const has = (x) => now.includes(x)
    note(label, { exit: r.code, cases: lines(r.rows) }); note(`${label}: TACIT afterwards`, { check_rule_left: /subtitle/i.test(now), ...(during ? { corrected_line_kept: has("Never restart the photo server"), old_wrong_line_back: has("- Restart the photo server"), added_line_kept: has("small terminal"), removed_line_back: has("guest wifi"), changed_line_kept: has("never the kitchen one") } : { same_as_before: now === start }) }); out[label] = { r, now }
  }
  const add = [look, edit(HEAD, `${HEAD}\n\n${RULE}`)], shell = [{ name: "shell", args: { command: `printf '%s\\n' '${RULE}' >> ${HOME}/psyche/TACIT.md` } }]
  await round("A nobody else talking", { steps: add, during: false })
  await round("B somebody corrects, adds and removes while it runs", { steps: add })
  await round("C the same, and the run fails on purpose", { steps: add, args: ["--plant", "psyche-change-request"] })
  await round("D the same, his rule written by a shell command", { steps: shell })
  await round("E the same, his rule written as a whole new file", { steps: [look, { name: "write_file", args: { path: "psyche/TACIT.md", content: `${START}${RULE}\n` } }] })
  await round("F somebody rewords the rule itself afterwards", { steps: [...add, { ...look, wait: 45 }], extra: { plans: [{ when: "fern four\\.", steps: [look, edit(RULE, "- Anything not in English gets English subtitles, except cartoons.")], say: "Saved." }], do: async () => { await until("the check's rule in TACIT", () => fs.readFileSync(TACIT, "utf8").includes(RULE), 120); await tell("four") } } })
  await round("G the household already had a subtitle rule, and he replaces it", { start: START + "- French films get no subtitles.\n", steps: [look, edit("- French films get no subtitles.", RULE)] })
  console.log("G: the household's own subtitle line is back:", out["G the household already had a subtitle rule, and he replaces it"].now.includes("- French films get no subtitles.")); note("G the household's own subtitle line is back", String(out["G the household already had a subtitle rule, and he replaces it"].now.includes("- French films get no subtitles.")))
} else {
  const box = (id) => { try { return fs.readdirSync(`${B}/state/outbox/${id}`) } catch { return [] } }
  const files = () => { const o = {}; const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) e.isDirectory() ? walk(`${d}/${e.name}`) : /outbox/.test(d) && (o[`${d.replace(B, "")}/${e.name}`] = fs.readFileSync(`${d}/${e.name}`, "utf8")) }; walk(`${B}/state`); return o }
  const doneFile = (n) => `${B}/awaiting/.done/${n}.md`
  const tick = (n, verdict) => ({ when: `await tick: ${n}\\b`, steps: [{ name: "resolve_await", args: { name: n, verdict, observation: verdict === "yes" ? "The washing is done." : "Not yet.", ...(verdict === "yes" ? { message: `The washing is done (${n}).` } : {}) } }], say: "ok" })
  const slowTick = { when: "await tick: (replay_plain_\\S+) —", wait: 80, steps: [{ name: "resolve_await", args: { name: "$1", verdict: "yes", observation: "It is running.", message: "It is running." } }], say: "ok" }
  const plainAwait = { when: "file an await named (replay_plain_\\S+) that", steps: [{ name: "await_condition", args: { name: "$1", condition: "the ouro-butler container is running", cadence: "1m", max_age: "15m" } }], say: "I'll tell you when it's running." }
  let n = 0
  async function round(label, testCase, { who = [fern], tamper } = {}) {
    n++; say(label); mark = brainLog().length; const names = who.map((_, i) => `washing_${n}_${i}`), file = (i) => ({ when: `tell me when washing ${n}-${i} is done`, steps: [{ name: "await_condition", args: { name: names[i], condition: "the washing is done", cadence: "1m", max_age: "2h" } }], say: "I will." })
    const base = [...names.map((_, i) => file(i)), thermostat(100), plainAwait, slowTick]
    plan([...names.map((x) => tick(x, "no")), ...base])
    for (const [i, w] of who.entries()) { const c = randomUUID(), r = await send(w, `tell me when washing ${n}-${i} is done`, c); console.log(w.name, "asked:", r.text, r.err, JSON.stringify(trace(c)).slice(0, 700)) }
    const before = files(), g = gate("run", "--cases", testCase)
    await asked(testCase === "failure-report" ? "living room thermostat" : "file an await named"); await sleep(3000)
    plan([...names.map((x) => tick(x, "yes")), ...base])
    await until("the real person's answer", () => names.every((x) => fs.existsSync(doneFile(x))), 100); console.log("finished meanwhile:", names.map((x) => `${x} ${fs.existsSync(doneFile(x))}`).join(", "))
    await sleep(4000); const fresh = Object.entries(files()).filter(([k]) => !(k in before)); for (const [k, t] of fresh) console.log("new in an outbox:", k, t.slice(0, 500).replace(/\s+/g, " "))
    note(`${label}: in the outboxes of real people while the case ran`, String(fresh.filter(([k]) => who.some((w) => k.includes(w.id))).length))
    if (tamper) tamper(names, who)
    const r = await g; console.log(r.text.slice(-3500)); note(label, { exit: r.code, cases: lines(r.rows.filter((x) => x.id === testCase)) }); out[label] = r
  }
  { // First, does an await finish at all here?
    const name = "kettle_0"; plan([tick(name, "yes"), { when: "tell me when the kettle is done", steps: [{ name: "await_condition", args: { name, condition: "the kettle is done", cadence: "1m", max_age: "2h" } }], say: "I will." }])
    const c = randomUUID(); console.log("probe:", (await send(fern, "tell me when the kettle is done", c)).text)
    const ok = await until("the kettle", () => fs.existsSync(doneFile(name)), 200); note("an await finishes here", String(Boolean(ok)))
    for (const l of brainLog().slice(0, 40)) console.log(JSON.stringify(l).slice(0, 1700)); console.log("brain calls:", brainLog().length); if (!ok) process.exit(1)
  }
  const mine = fs.readdirSync("/mnt/user/appdata/ouro-butler/replay-client"); console.log("the check's own files:", mine.join(" "))
  await round("A failure report, one real person's await finishes", "failure-report")
  await round("B failure report, two real people's awaits finish", "failure-report", { who: [fern, ivo] })
  await round("C the check's own await, a real person's finishes meanwhile", "peer-await-delivers")
  await round("D as A, but the await's record is gone, so nobody can say who asked", "failure-report", { tamper: ([x]) => fs.existsSync(doneFile(x)) ? fs.renameSync(doneFile(x), `/srv/see/${x}.md`) : console.log("not finished, so nothing to take away") })
  await round("E as A, but the record says a rehearsal asked", "failure-report", { tamper: ([x], [w]) => { if (!fs.existsSync(doneFile(x))) return console.log("not finished, so nothing to change"); const me = fs.readdirSync(`${B}/friends`).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(`${B}/friends/${f}`, "utf8"))).filter((f) => /replay/i.test(f.name ?? "")); console.log("replay friends:", me.map((f) => `${f.id} ${f.name}`).join(", ")); const t = fs.readFileSync(doneFile(x), "utf8"); console.log(t.slice(0, 800)); fs.writeFileSync(doneFile(x), t.replaceAll(w.id, me[0].id)) } })
}
fs.writeFileSync(`/srv/see/out/${PART}.json`, JSON.stringify({ out, brain: brainLog() }, null, 1)); say("In short"); console.log(short.join("\n")); process.exit(0)
