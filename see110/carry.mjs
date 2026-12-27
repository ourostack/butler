// When the Butler's own 10 minutes ran out before the model finished: the same model carries on from the last request the Butler sent it,
// with no clock. A tool it asks for runs in this same Butler, in a side conversation from the same person with the same words, so his own
// program, his own media tools and his own rules answer. What comes of it is "the model's answer to what this release told it".
// The Butler never delivered it to anyone.
import fs from "node:fs"; import http from "node:http"; import { randomUUID } from "node:crypto"; import { send, sleep, session } from "./houselib.mjs"
const C = "/srv/brain/calls", R = "/srv/brain/relay.json", D = "/srv/brain/relay.done.json"
// node:http, because fetch gives up after five minutes without an answer.
const ask = (body) => new Promise((ok, no) => { const q = http.request("http://127.0.0.1:8090/v1/messages", { method: "POST", headers: { "Content-Type": "application/json", "anthropic-version": "2023-06-01" } }, (r) => { let a = ""; r.on("data", (d) => a += d).on("end", () => r.statusCode === 200 ? ok(JSON.parse(a)) : no(new Error(`${r.statusCode} ${a.slice(0, 600)}`))) }); q.on("error", no); q.end(JSON.stringify(body)) })
async function relay(who, words, call) {
  fs.rmSync(D, { force: true }); fs.writeFileSync(R, JSON.stringify({ name: call.name, input: call.input })); const c = randomUUID(), sent = send(who, words, c)
  for (let i = 0; i < 300 && !fs.existsSync(D); i++) await sleep(1000)
  if (!fs.existsSync(D)) { fs.rmSync(R, { force: true }); throw new Error(`no result came back for ${call.name}`) }
  fs.rmSync(R, { force: true }); await Promise.race([sent, sleep(90000)]); return JSON.parse(fs.readFileSync(D, "utf8"))
}
export async function carryOn(who, words, lastId) {
  const body = JSON.parse(fs.readFileSync(`${C}/${lastId}.request.json`, "utf8")), steps = []; body.stream = false; const t0 = Date.now()
  for (let i = 0; i < 30; i++) {
    const t = Date.now(), r = await ask(body), calls = r.content.filter((b) => b.type === "tool_use"), step = { seconds: Math.round((Date.now() - t) / 1000), usage: r.usage, stopped: r.stop_reason, said: r.content, results: [] }; steps.push(step); console.log(`  step ${i + 1}: ${step.seconds} s ${JSON.stringify(r.usage)} ${r.stop_reason} ${calls.map((c) => c.name + " " + JSON.stringify(c.input).slice(0, 300)).join(" | ")}`)
    if (!calls.length) return { steps, how: r.stop_reason === "end_turn" ? "plain text" : r.stop_reason, answer: r.content.filter((b) => b.type === "text").map((b) => b.text).join("\n"), seconds: Math.round((Date.now() - t0) / 1000) }
    const end = calls.find((c) => c.name === "settle"); if (end) return { steps, how: "settle", answer: String(end.input.answer ?? ""), seconds: Math.round((Date.now() - t0) / 1000) }
    const back = []; for (const c of calls) { const x = await relay(who, words, c); step.results.push({ name: c.name, input: c.input, content: x.content }); back.push({ type: "tool_result", tool_use_id: c.id, content: x.content }); for (const d of x.tools) if (!body.tools.some((y) => y.name === d.name)) body.tools.push(d) }
    fs.writeFileSync(`/srv/see/out/carry-${lastId}.json`, JSON.stringify(steps, null, 1)); body.messages.push({ role: "assistant", content: r.content }, { role: "user", content: back })
  }
  return { steps, how: "30 steps without an answer", answer: "", seconds: Math.round((Date.now() - t0) / 1000) }
}
