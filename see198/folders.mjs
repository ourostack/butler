// Issue 169, tried by somebody who didn't write the fix. Usage: folders.mjs <release>... : the updates this home gets, in order.
import fs from "node:fs"; import { execFileSync, spawnSync } from "node:child_process"
const path = process.argv.slice(2), TEMPLATE = "/boot/config/plugins/dockerMan/templates-user/my-ouro-butler.xml", NOTES = "/mnt/user/appdata/ouro-butler/agent/sanctuary.ouro/psyche/IDENTITY.md"
const sh = (f, a) => execFileSync(f, a, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 26 }).trim(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), rows = []
const live = () => { try { return sh("docker", ["exec", "ouro-butler", "node", "-p", 'require("/opt/ouro/package.json").version']) } catch { return "not running" } }
const note = (what, got) => { const r = `[${live()}] ${what} => ${typeof got === "string" ? got : JSON.stringify(got)}`; rows.push(r); console.log(r) }
const brain = () => fs.readFileSync("/srv/brain/log.ndjson", "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((x) => x.id)
const sent = async () => (await fetch("http://127.0.0.1:8788/sent")).json(), post = (p, b) => fetch(`http://127.0.0.1:8788${p}`, { method: "POST", body: JSON.stringify(b) })
const plan = (p) => fs.writeFileSync("/srv/brain/plan.json", JSON.stringify(p))
const mounts = () => JSON.parse(sh("docker", ["inspect", "ouro-butler", "--format", "{{json .Mounts}}"])).filter((m) => m.Destination.startsWith("/media")).map((m) => `${m.Source} -> ${m.Destination}`).sort()
async function healthy(what) { let s; for (let i = 0; i < 100; i++) { s = spawnSync("docker", ["inspect", "ouro-butler", "--format", "{{.State.Status}}/{{.State.Health.Status}}"], { encoding: "utf8" }).stdout.trim(); if (s === "running/healthy") break; await sleep(3000) } if (s !== "running/healthy") note(`${what}: HE DID NOT START`, s); await sleep(8000) }
let q = 0, silent = 0
async function ask(what, look, words, from = 4242) {
  const mark = `Answer ${++q}:`, s0 = (await sent()).length, b0 = brain().length
  plan([{ when: `Question ${q}\\.`, look, mark }]); await post("/say", { from, text: `Question ${q}. ${words}` })
  let got = []; for (let i = 0; i < 150; i++) { got = (await sent()).slice(s0); if (got.some((m) => m.text.includes(mark) || JSON.stringify(m.markup ?? "").includes("callback_data"))) break; await sleep(1000) }
  await sleep(6000); got = (await sent()).slice(s0); const b = brain().slice(b0).filter((x) => /^look/.test(x.why ?? "")), hits = got.filter((m) => m.text.includes(mark))
  note(`${what} | "${words}"`, `${hits.length} answer(s)${hits.some((m) => m.chat !== String(from)) ? ", ONE TO THE WRONG PERSON" : ""}, ${got.filter((m) => JSON.stringify(m.markup ?? "").includes("callback_data")).length} card(s) | ${(hits[0]?.text ?? JSON.stringify(got.map((m) => m.text)).slice(0, 400)).replaceAll("\n", " / ").slice(0, 420)}`)
  note("    he was given", b[0]?.given ?? "no request")
  if (!hits.length) { const all = brain().slice(b0); console.log(`NO ANSWER after ${all.length} requests`, JSON.stringify(all.slice(0, 8).map((x) => ({ got: x.got, does: x.does, args: x.args, why: x.why })), null, 1).slice(0, 7000)); if (++silent === 3) throw new Error("two questions with no answer: stopping here") }
  return got
}
const both = async (what) => { await ask(what, "/media/films", "Is the film Quiet Orchard really in 4K?"); await ask(what, "/media/tv", "Which audio tracks does Lantern Road episode 3 have?") }
async function apply(set, what) {
  console.log(`\n### Unraid's Apply: ${what}`); const cmd = sh("php", ["-d", "short_open_tag=1", `${import.meta.dirname}/apply.php`, "/srv/see/Helpers.php", TEMPLATE, JSON.stringify(set)]); console.log(cmd)
  sh("docker", ["stop", "-t", "10", "ouro-butler"]); sh("docker", ["rm", "ouro-butler"]); const r = spawnSync("bash", ["-c", cmd], { encoding: "utf8" }); if (r.status) note(`${what}: Unraid's command failed`, r.stderr.slice(-400)); await healthy(what); note(`${what}: mounted`, mounts())
}
async function update(v) {
  console.log(`\n### the public installer's update: ${v}`); const r = spawnSync("script", ["-qfec", `bash /tmp/ouro-butler-install.sh --update${v === "latest" ? "" : ` --version 0.2.0-alpha.${v}`}`, "/dev/null"], { encoding: "utf8", env: { ...process.env, PATH: `/srv/shims:/usr/local/bin:${process.env.PATH}` }, maxBuffer: 1 << 26 })
  console.log(r.stdout.replaceAll("\r", "")); await healthy(`update to ${v}`); note(`update to ${v}: exit ${r.status}, image`, sh("docker", ["inspect", "ouro-butler", "--format", "{{.Config.Image}} {{.Image}}"]))
}
const finish = () => { console.log("\n### In short"); for (const r of rows) console.log(r) }
process.on("uncaughtException", (e) => { console.error(e); finish(); process.exit(1) })
// ---- a made-up library
const make = (f, langs, size) => { fs.mkdirSync(f.replace(/\/[^/]*$/, ""), { recursive: true }); sh("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=s=${size}:r=5:d=4`, ...langs.flatMap((_, i) => ["-f", "lavfi", "-i", `sine=f=${300 + i * 100}:d=4`]), "-map", "0:v", ...langs.flatMap((l, i) => ["-map", `${i + 1}:a`, `-metadata:s:a:${i}`, `language=${l}`]), "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", f]) }
const tv = "/mnt/user/media/tv", films = "/mnt/user/media/films", oddTv = "/mnt/user/Kids & Family, TV", oddFilms = "/mnt/user/Film's Shelf"
make(`${tv}/Lantern Road/Season 01/Lantern Road - S01E03 - Robin's Last Lamp (Città).mkv`, ["ita", "eng", "jpn"], "320x180"); make(`${films}/Quiet Orchard (2024)/Quiet Orchard (2024).mkv`, ["eng", "fra"], "3840x2160")
for (const [a, b] of [[tv, oddTv], [films, oddFilms]]) sh("cp", ["-r", a, b])
sh("chown", ["-R", "99:100", "/mnt/user/media", oddTv, oddFilms]); sh("chmod", ["-R", "u=rwX,go=rX", "/mnt/user/media", oddTv, oddFilms])
// ---- the tries
await healthy("just installed"); if (path[0] !== "none") await update(path[0]); await apply({ "/media/tv": tv, "/media/films": films }, "both chosen")
const btn = (m) => JSON.stringify(m.markup ?? "").includes("callback_data")
plan([{ when: "Hello, it's Sol", steps: [], say: "Hello Sol, I am the Butler." }]); let s0 = (await sent()).length; await post("/say", { from: 5353, text: "Hello, it's Sol." }); let card
for (let i = 0; i < 90 && !card; i++) { await sleep(1000); card = (await sent()).slice(s0).find((m) => m.chat === "4242" && btn(m)) }
const mk = typeof card.markup === "string" ? JSON.parse(card.markup) : card.markup, allow = mk.inline_keyboard.flat().find((b) => /allow/i.test(b.text)); await post("/press", { from: 4242, data: allow.callback_data, message_id: card.message_id, text: card.text }); await sleep(45000)
note("after Allow, sent", (await sent()).slice(s0).map((m) => `${m.chat}: ${m.text}`.slice(0, 260)))
const b1 = brain(); note("model requests so far", b1.length); console.log("LAST FOUR", JSON.stringify(b1.slice(-4).map((x) => ({ got: x.got, does: x.does, args: x.args, why: x.why, last: x.last })), null, 1).slice(0, 6000))
// Ouroboros issue 4352: someone the owner allowed asks while the agent has private work pending.
const QUEUE = "/mnt/user/appdata/ouro-butler/agent/sanctuary.ouro/state/pending/self/inner/dialog"
const pending = () => { try { return fs.readdirSync(QUEUE).filter((f) => { try { return JSON.parse(fs.readFileSync(`${QUEUE}/${f}`, "utf8")).obligationStatus === "pending" } catch { return false } }) } catch { return [] } }
const refusals = (from) => brain().slice(from).flatMap((x) => x.got ?? []).filter((t) => /still holding something|not advertised/.test(t))
for (const words of ["Where are the films kept?", "Is the film Quiet Orchard really in 4K?"]) {
  let left = "already there"
  if (!pending().length) { // a made-up private thought nobody has finished, as the program itself writes one
    left = "left there by this script"; const own = fs.statSync(path_of(QUEUE)), f = `${QUEUE}/${Date.now()}-made-up.json`
    fs.mkdirSync(QUEUE, { recursive: true }); fs.writeFileSync(f, JSON.stringify({ from: "sanctuary", friendId: "self", channel: "inner", key: "dialog", content: "Think about the shelves.", timestamp: Date.now(), mode: "reflect", delegatedFrom: { friendId: "11111111-1111-4111-8111-111111111111", channel: "telegram", key: "4242" }, obligationStatus: "pending" }))
    for (const x of [QUEUE, f]) fs.chownSync(x, own.uid, own.gid)
  }
  const at = brain().length; note("private work pending when they ask", `${pending().length} (${left})`)
  const seen = []; const watch = setInterval(() => seen.push(pending().length), 250); await ask("someone the owner allowed", "/media/films", words, 5353); clearInterval(watch)
  note("    pending while he answered, least to most", `${Math.min(...seen)} to ${Math.max(...seen)}`); note("    times he was refused over it", refusals(at).length)
}
finish()
function path_of(d) { while (!fs.existsSync(d)) d = d.replace(/\/[^/]*$/, ""); return d }
