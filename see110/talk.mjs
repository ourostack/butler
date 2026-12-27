// Asks the Butler the same thing in fresh conversations, each from a new person, and keeps every word and every tool result.
// Usage: talk.mjs <label> <friend|family> <how many> <words>. Between conversations his whole folder goes back to how it was.
import fs from "node:fs"; import { randomUUID } from "node:crypto"; import { execFileSync } from "node:child_process"
import { carryOn } from "./carry.mjs"
import { B, brainLog, card, person, say, send, session, sleep, trace, V } from "./houselib.mjs"
const calls_ = () => brainLog().filter((x) => !x.side)
const [label, trust, count, words] = process.argv.slice(2), run = (f, ...a) => execFileSync(f, a, { encoding: "utf8" }), keep = "/srv/see/as-it-was", out = []
const up = async () => { for (let i = 0; i < 80; i++) { try { if ((await fetch(card)).ok) return } catch {} await sleep(2000) } throw new Error("the Butler didn't come back") }
const idle = async (secs) => { let quiet = 0; for (let i = 0; i < secs && quiet < 12; i += 2) { const l = calls_(), open = l.filter((x) => x.began && !l.some((y) => y.id === x.id && !y.began)); quiet = open.length ? 0 : quiet + 1; await sleep(2000) } }
// One question that isn't counted, so the model has read his instructions once before the counted conversations start.
const settled = (s) => { const e = s?.events ?? [], last = e.at(-1); if (!last) return false; if (last.role === "tool") return e.some((x) => (x.toolCalls ?? []).some((c) => c.id === last.toolCallId && c.function?.name === "settle")); return last.role === "assistant" && last.content?.length > 0 && !last.toolCalls?.length }
await idle(900); run("docker", "stop", "-t", "20", "ouro-butler"); run("cp", "-a", B, keep); run("docker", "start", "ouro-butler"); await up()
for (let i = 0; i <= +count; i++) {
  if (i > 0) { run("docker", "stop", "-t", "20", "ouro-butler"); fs.renameSync(B, `/srv/see/after-${i}`); run("cp", "-a", keep, B); run("docker", "start", "ouro-butler"); await up() }
  const who = person("sol", trust), c = randomUUID(); await idle(600); const mark = calls_().length, t0 = Date.now()
  say(`${label}, alpha.${V}, conversation ${i}`); const r = await send(who, i ? words : "good evening, how are you?", c); let s; const sent = (Date.now() - t0) / 1000
  for (let k = 0; k < 150 && (k < 2 || Date.now() - t0 < 690000); k++) { s = session(c); if (settled(s)) break; await sleep(5000) }
  const t = trace(c), calls = calls_().slice(mark), seconds = Math.round((Date.now() - t0) / 1000), done = settled(s) && seconds < 598 // half a sentence kept when the ten minutes ran out is not an answer
  console.log(`asked: ${i ? words : "(not counted) good evening, how are you?"}\nreply (${Math.round(sent)} s, code ${r.code}): ${r.text}\n${r.code ? r.err : ""}\nturn finished: ${done}, ${seconds} s`)
  for (const x of t) console.log("  he called", x.name, String(x.args).slice(0, 1500), "\n    came back:", String(x.result).slice(0, 1800))
  for (const x of calls.filter((x) => !x.began)) console.log("  model call", x.id, x.http ?? "", `first word ${x.first_word_s} s, all ${x.seconds} s`, JSON.stringify(x.usage ?? {}), x.stopped ?? "", x.gave_up ?? x.failed ?? x.error ?? "", (x.said ?? []).map((b) => `${b.type}${b.name ? ` ${b.name}` : ""} ${b.text?.length}`).join("; "))
  let carried; const last = calls.filter((x) => x.began).at(-1)
  if (i > 0 && !done && last && process.env.CARRY !== "no") { say(`${label}, alpha.${V}, conversation ${i}: carried on outside the Butler from request ${last.id}`); await idle(600); carried = await carryOn(who, words, last.id).catch((e) => ({ error: e.message, steps: [] }))
    for (const x of carried.steps) { console.log(`  ${x.seconds} s ${JSON.stringify(x.usage)} ${x.stopped}`); for (const y of x.results) console.log("  it called", y.name, JSON.stringify(y.input).slice(0, 1500), "\n    came back:", JSON.stringify(y.content).slice(0, 1800)) }
    console.log(`the model's answer to what this release told it (${carried.how ?? carried.error}, ${carried.seconds} s): ${carried.answer ?? ""}`) }
  out.push({ label, version: V, i, counted: i > 0, words: i ? words : "good evening, how are you?", trust, reply: r, done, carried, seconds, trace: t, session: s, calls }); fs.writeFileSync(`/srv/see/out/talk-${label}.json`, JSON.stringify(out, null, 1))
}
