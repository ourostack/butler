// What a sender sees when the Butler takes long. A scripted stand-in takes a step every 90 seconds, for 7.5 minutes, twice.
import { randomUUID } from "node:crypto"; import fs from "node:fs"; import { brainLog, env, card, person, plan, say, send, session, sleep, trace, cli, B, V } from "./houselib.mjs"
const pal = person("pal", "friend"), out = []
plan([4.5, 7.5, 12].map((m) => ({ when: `slow question ${m} please`, steps: Array.from({ length: m / 1.5 }, () => ({ name: "read_file", args: { path: "psyche/TACIT.md" }, wait: 90 })), say: `answer after ${m} minutes` })))
for (const m of [7.5, 7.5]) {
  const c = randomUUID(), t0 = Date.now(), r = await send(pal, `slow question ${m} please`, c), s = Math.round((Date.now() - t0) / 1000)
  say(`${m} minutes on alpha.${V}`); console.log(`after ${s} s the sender's program ended with code ${r.code}; text: ${JSON.stringify(r.text)}; error: ${JSON.stringify(r.err)}`)
  const mark = brainLog().length; let e = []
  while (Date.now() - t0 < 960000 && !JSON.stringify(e = session(c)?.events ?? []).includes("(delivered)")) await sleep(5000)
  console.log(`his own record was complete after ${Math.round((Date.now() - t0) / 1000)} s`); console.log("the last model calls:", JSON.stringify(brainLog().slice(-9).map((x) => [x.at, x.last?.slice(-60), x.does, x.why])))
  console.log("in his own record of the conversation afterwards:", JSON.stringify(e.slice(-3)).slice(0, 1500))
  let box = ""; try { box = cli(["a2a", "outbox", "list", "--to", card, "--why", "a throwaway test", "--identity-file", pal.file, "--json"]) } catch (x) { box = String(x.stderr ?? x.message) } console.log("waiting for the sender in his outbox:", box.slice(0, 1200)); out.push({ m, s, r, e, box })
}
fs.writeFileSync("/srv/see/out/slow.json", JSON.stringify(out, null, 1))
