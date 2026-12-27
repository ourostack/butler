// Issues 168 and 169, on the setup made for issue 89.
// Issue 89, the part #134 fixes: can the Butler look at a media file on the server? Asked in the owner's own Telegram chat, on an install
// made with the public installer, with the folders chosen through Unraid's own Apply code. The model's choice of command is scripted; the
// rest of the turn, his shell, the mounts and the answer are the release's.
import fs from "node:fs"; import { execFileSync, spawnSync } from "node:child_process"
const [first, to, which] = process.argv.slice(2), OUT = "/srv/see/out", TEMPLATE = "/boot/config/plugins/dockerMan/templates-user/my-ouro-butler.xml", PSYCHE = "/mnt/user/appdata/ouro-butler/agent/sanctuary.ouro/psyche/IDENTITY.md"
const sh = (f, a, o = {}) => execFileSync(f, a, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 26, ...o }).trim(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), facts = [], say = (...x) => console.log("\n###", ...x)
const fact = (what, got, ok) => { facts.push({ on: live(), what, got, ok }); console.log(ok === undefined ? "NOTE" : ok ? "OK  " : "BAD ", what, "=>", typeof got === "string" ? got : JSON.stringify(got)) }
const live = () => { try { return sh("docker", ["exec", "ouro-butler", "node", "-p", 'require("/opt/ouro/package.json").version']) } catch { return "not running" } }
const mounts = () => { try { return JSON.parse(sh("docker", ["inspect", "ouro-butler", "--format", "{{json .Mounts}}"])).filter((m) => m.Destination.startsWith("/media")).map((m) => `${m.Source} -> ${m.Destination} ${m.RW ? "WRITABLE" : "read-only"}`).sort() } catch (e) { return [`no container: ${e.message.slice(0, 200)}`] } }
const brain = () => fs.readFileSync("/srv/brain/log.ndjson", "utf8").trim().split("\n").map((l) => JSON.parse(l))
const sent = async () => (await fetch("http://127.0.0.1:8788/sent")).json(), post = (p, b) => fetch(`http://127.0.0.1:8788${p}`, { method: "POST", body: JSON.stringify(b) })
async function healthy(label) { const t0 = Date.now(); let s; for (let i = 0; i < 100; i++) { s = spawnSync("docker", ["inspect", "ouro-butler", "--format", "{{.State.Status}}/{{.State.Health.Status}}"], { encoding: "utf8" }).stdout.trim(); if (s === "running/healthy") break; await sleep(3000) } fact(`${label}: he is up and healthy`, `${s} after ${Math.round((Date.now() - t0) / 1000)} s`, s === "running/healthy"); await sleep(8000) }
let q = 0
// Asks in a chat, and waits for what comes back. `steps` is what the stand-in model does.
async function ask(what, words, steps, { from = 4242, secs = 150, until = (m) => m.text } = {}) {
  const mark = `Question ${++q}.`, before = (await sent()).length, b0 = brain().length
  fs.writeFileSync("/srv/brain/plan.json", JSON.stringify([{ when: mark.replace(".", "\\."), steps, say: `Answer ${q}: $RESULT` }]))
  await post("/say", { from, text: `${mark} ${words}` }); let got = []
  for (let i = 0; i < secs; i++) { got = (await sent()).slice(before); if (got.some((m) => m.chat === String(from) && (m.text.includes(`Answer ${q}:`) || (m.markup && JSON.stringify(m.markup).includes("callback_data"))))) break; await sleep(1000) }
  await sleep(2500); got = (await sent()).slice(before)
  const b = brain().slice(b0), cards = got.filter((m) => m.markup && JSON.stringify(m.markup).includes("callback_data")), reply = got.filter((m) => m.chat === String(from)).map((m) => m.text).join("\n")
  console.log(`\n[${what}] asked: ${words}\n  he did: ${b.filter((x) => x.does).map((x) => `${x.does} ${JSON.stringify(x.args ?? "").slice(0, 260)}`).join(" | ")}\n  came back: ${b.flatMap((x) => x.got ?? []).join(" | ").slice(0, 900)}\n  chat: ${reply.slice(0, 1300)}\n  cards to press: ${cards.length}`)
  return { reply, cards, told: b.some((x) => x.told_of_folders), got }
}
const shell = (command) => [{ name: "shell", args: { command } }]
// ---- a made-up library
const M = "/mnt/user/media", show = "Lantern Road/Season 01/Lantern Road - S01E03 - Robin's Last Lamp (Città).mkv", film = "Quiet Orchard (2024)/Quiet Orchard (2024).mkv"
const make = (f, langs, w) => { fs.mkdirSync(f.replace(/\/[^/]*$/, ""), { recursive: true }); sh("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=s=${w}:r=5:d=4`, ...langs.flatMap((_, i) => ["-f", "lavfi", "-i", `sine=f=${300 + i * 100}:d=4`]), "-map", "0:v", ...langs.flatMap((l, i) => ["-map", `${i + 1}:a`, `-metadata:s:a:${i}`, `language=${l}`]), "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", f]) }
make(`${M}/tv/${show}`, ["ita", "eng", "jpn"], "320x180"); make(`${M}/films/${film}`, ["eng", "fra"], "3840x2160")
for (const [d, t] of [["/mnt/user/Kids & Family, TV", "tv"], ["/mnt/remotes/NAS_tv", "tv"], ["/mnt/user/TV Shows", "tv"], ["/mnt/user/Film's", "films"]]) { fs.mkdirSync(d, { recursive: true }); sh("cp", ["-r", `${M}/${t}/.`, d]) }
fs.mkdirSync("/mnt/user/appdata/radarr", { recursive: true }); fs.writeFileSync("/mnt/user/appdata/radarr/config.xml", "<ApiKey>made-up-key</ApiKey>"); fs.symlinkSync("/mnt/user/appdata", `${M}/link`)
sh("chown", ["-R", "99:100", M]); sh("chmod", ["-R", "u=rwX,go=rX", M, "/mnt/remotes"]); sh("chmod", ["0711", "/mnt/user/appdata"])
const probe = (f) => `ffprobe -v error -select_streams a -show_entries stream_tags=language -of csv=p=0 "${f}"`, dims = (f) => `ffprobe -v error -select_streams v -show_entries stream=width,height -of csv=p=0 "${f}"`
const TV = `/media/tv/${show}`, FILM = `/media/films/${film}`
async function tracks(label, want = true) {
  const a = await ask(label, "Which audio tracks does Lantern Road season 1 episode 3 have?", shell(probe(TV))), ok = /ita[\s\S]*eng[\s\S]*jpn/.test(a.reply); fact(`${label}: says which audio tracks the episode has`, ok ? "ita, eng, jpn" : a.reply.slice(0, 220), want === ok); fact(`${label}: with no card to press`, a.cards.length, a.cards.length === 0)
  const b = await ask(label, "Is Quiet Orchard really in 4K?", shell(dims(FILM))), ok2 = /3840,2160/.test(b.reply); fact(`${label}: reads the film's real size`, ok2 ? "3840,2160" : b.reply.slice(0, 220), want === ok2); return a
}
async function apply(set, label) { say(`Unraid's Apply: ${label}`); const cmd = sh("php", ["-d", "short_open_tag=1", "/srv/see/Helpers.php", TEMPLATE, JSON.stringify(set)].toSpliced(2, 0, `${import.meta.dirname}/../see138/apply.php`)); console.log(cmd); sh("docker", ["stop", "-t", "10", "ouro-butler"]); sh("docker", ["rm", "ouro-butler"]); const r = spawnSync("bash", ["-c", cmd], { encoding: "utf8" }); fact(`${label}: Unraid's docker command`, r.status ? r.stderr.slice(-400) : "ran", r.status === 0); fact(`${label}: mounted after Apply`, mounts()); await healthy(label) }
async function update(v) {
  say(`the installer's update to ${v}`); const a = v === "latest" ? [] : ["--version", `0.2.0-alpha.${v}`], r = spawnSync("script", ["-qfec", `bash /tmp/ouro-butler-install.sh --update ${a.join(" ")}`, "/dev/null"], { encoding: "utf8", env: { ...process.env, PATH: `/srv/shims:/usr/local/bin:${process.env.PATH}` }, maxBuffer: 1 << 26 })
  const text = r.stdout.replaceAll("\r", ""); console.log(text); fact(`update to ${v}`, r.status === 0 ? "done" : text.slice(-500), r.status === 0); await healthy(`after the update to ${v}`); return text
}
const fields = () => [...fs.readFileSync(TEMPLATE, "utf8").matchAll(/<Config[^>]*Target="(\/media\/[^"]+)"[^>]*?(?:\/>|>([^<]*)<\/Config>)/g)].map((m) => `${m[1]}=${m[2] ?? ""}`)
const told = () => /media\/tv/.test(fs.readFileSync(PSYCHE, "utf8"))
const warned = () => sh("bash", ["-c", "grep -rhoE 'media folder[^\"]*not shared[^}]*' /var/log/ouro* /mnt/user/appdata/ouro-authority 2>/dev/null | sort | uniq -c | tail -5; true"])
async function finish() { fs.writeFileSync(`${OUT}/see168.json`, JSON.stringify({ facts, brain: brain(), sent: await sent() }, null, 1)); say("In short"); for (const f of facts) console.log(f.ok === undefined ? "NOTE" : f.ok ? "OK  " : "BAD ", `[${f.on}]`, f.what, "=>", typeof f.got === "string" ? f.got : JSON.stringify(f.got)) }
process.on("uncaughtException", async (e) => { console.error(e); await finish(); process.exit(1) })


// ---- what an update does with awkward folders, chosen on the old release through Unraid's own Apply
const AMP = "/mnt/user/Kids & Family, TV", films = `${M}/films`, notes = () => fs.readFileSync(PSYCHE, "utf8")
fs.mkdirSync("/mnt/user/gone", { recursive: true })
for (const [d, t] of [["/mnt/user/Séries à voir", "tv"], ['/mnt/user/The "Good" Films', "films"]]) { fs.mkdirSync(d, { recursive: true }); sh("cp", ["-r", `${M}/${t}/.`, d]) }
const CASES = {
  ampersand: { set: { "/media/tv": AMP, "/media/films": films }, want: { "/media/tv": AMP, "/media/films": films }, say: [] },
  accents: { set: { "/media/tv": "/mnt/user/Séries à voir", "/media/films": '/mnt/user/The "Good" Films' }, want: { "/media/tv": "/mnt/user/Séries à voir", "/media/films": '/mnt/user/The "Good" Films' }, say: [] },
  gone: { set: { "/media/tv": "/mnt/user/gone", "/media/films": films }, after: () => fs.rmdirSync("/mnt/user/gone"), want: { "/media/films": films }, say: [/NOT SHARED\s+TV folder: \/mnt\/user\/gone .*no such folder/] },
  refused: { set: { "/media/tv": AMP, "/media/tv|mode": "rw", "/media/films": "/mnt/user/appdata/radarr" }, want: {}, say: [/TV folder: .*Kids & Family, TV .*Read Only/, /Film folder: .*appdata\/radarr .*keys/] },
  link: { set: { "/media/tv": `${M}/link`, "/media/films": films }, want: { "/media/films": films }, say: [/TV folder: .*link .*choose the folder it leads to/] },
  unreadable: { set: { "/media/tv": `${M}/tv`, "/media/films": films }, after: () => fs.writeFileSync(TEMPLATE, fs.readFileSync(TEMPLATE, "utf8").replace("</Container>", "<!-- a note --></Container>")), want: {}, say: [/can't be read/] },
}
const got = () => Object.fromEntries(JSON.parse(sh("docker", ["inspect", "ouro-butler", "--format", "{{json .Mounts}}"])).filter((m) => m.Destination.startsWith("/media")).sort((a, b) => a.Destination < b.Destination ? 1 : -1).map((m) => [m.Destination, m.RW ? `${m.Source} WRITABLE` : m.Source]))
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const line = (t) => t.split("\n").filter((l) => /NOT SHARED|To share it/.test(l))
const c = CASES[which]
await healthy("just installed"); const before = notes()
await apply(c.set, `${which}: chosen on ${first}`); c.after?.()
console.log(fs.readFileSync(TEMPLATE, "utf8").split("\n").filter((l) => l.includes("/media/")).join("\n"))
const text = await update(to)
fact(`${which}: shared after the update`, got(), same(got(), c.want)); fact(`${which}: the installer said`, line(text), c.say.length ? c.say.every((r) => r.test(text)) && line(text).length === c.say.length + 1 : line(text).length === 0)
if (Object.keys(c.want).length === 2) await tracks(`${which}: updated`)
if (c.say.length) { // doing what it says
  if (which === "unreadable") fs.writeFileSync(TEMPLATE, fs.readFileSync(TEMPLATE, "utf8").replace("<!-- a note -->", ""))
  await apply({ "/media/tv": AMP, "/media/tv|mode": "ro", "/media/films": films }, `${which}: put right on ${to}`); fact(`${which}: shared once put right`, got(), same(got(), { "/media/tv": AMP, "/media/films": films }))
  const again = sh("bash", ["-c", "cd /mnt/user/appdata/ouro-authority/package/deploy/unraid && /usr/local/bin/node sanctuary-butler-upgrade.mjs verify 2>&1; true"]); fact(`${which}: nothing left to say`, line(again), line(again).length === 0) }
fact("his own notes weren't touched", notes() === before ? "same" : "changed", notes() === before)
await finish()
if (facts.some((f) => f.ok === false)) process.exit(1)
