// What a sender sees when the Butler takes long. A scripted stand-in waits before it answers: 4, 6 and 11 minutes.
import { randomUUID } from "node:crypto"; import fs from "node:fs"; import { env, card, person, plan, say, send, session, sleep, trace, cli, B, V } from "./houselib.mjs"
const pal = person("pal", "friend"), out = []
plan([4, 6, 11].map((m) => ({ when: `slow question ${m}\\.`, steps: [{ name: "find_tools", args: { query: "select:media_queue" }, wait: m * 60 }], say: `answer after ${m} minutes` })))
for (const m of [4, 6, 11]) {
  const c = randomUUID(), t0 = Date.now(), r = await send(pal, `slow question ${m}.`, c), s = Math.round((Date.now() - t0) / 1000)
  say(`${m} minutes on alpha.${V}`); console.log(`after ${s} s the sender's program ended with code ${r.code}; text: ${JSON.stringify(r.text)}; error: ${JSON.stringify(r.err)}`)
  await sleep(Math.max(0, m * 60000 + 60000 - (Date.now() - t0)))
  const e = session(c)?.events ?? []; console.log("in his own record of the conversation afterwards:", JSON.stringify(e.slice(-3)).slice(0, 1500))
  let box = ""; try { box = cli(["a2a", "outbox", "list", "--to", card, "--why", "a throwaway test", "--identity-file", pal.file, "--json"]) } catch (x) { box = String(x.stderr ?? x.message) } console.log("waiting for the sender in his outbox:", box.slice(0, 1200)); out.push({ m, s, r, e, box })
}
fs.writeFileSync("/srv/see/out/slow.json", JSON.stringify(out, null, 1))
