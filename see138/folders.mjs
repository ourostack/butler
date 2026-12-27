// Issue 89, the part #134 fixes: can the Butler look at a media file on the server? Asked in the owner's own Telegram chat, on an install
// made with the public installer, with the folders chosen through Unraid's own Apply code. The model's choice of command is scripted; the
// rest of the turn, his shell, the mounts and the answer are the release's.
import fs from "node:fs"; import { execFileSync, spawnSync } from "node:child_process"
const [first, ...then] = process.argv.slice(2), OUT = "/srv/see/out", TEMPLATE = "/boot/config/plugins/dockerMan/templates-user/my-ouro-butler.xml", PSYCHE = "/mnt/user/appdata/ouro-butler/agent/sanctuary.ouro/psyche/IDENTITY.md"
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
async function apply(set, label) { say(`Unraid's Apply: ${label}`); const cmd = sh("php", ["-d", "short_open_tag=1", "/srv/see/Helpers.php", TEMPLATE, JSON.stringify(set)].toSpliced(2, 0, `${import.meta.dirname}/apply.php`)); console.log(cmd); sh("docker", ["stop", "-t", "10", "ouro-butler"]); sh("docker", ["rm", "ouro-butler"]); const r = spawnSync("bash", ["-c", cmd], { encoding: "utf8" }); fact(`${label}: Unraid's docker command`, r.status ? r.stderr.slice(-400) : "ran", r.status === 0); fact(`${label}: mounted after Apply`, mounts()); await healthy(label) }
async function update(v) {
  say(`the installer's update to ${v}`); const a = v === "latest" ? [] : ["--version", `0.2.0-alpha.${v}`], r = spawnSync("script", ["-qfec", `bash /tmp/ouro-butler-install.sh --update ${a.join(" ")}`, "/dev/null"], { encoding: "utf8", env: { ...process.env, PATH: `/srv/shims:/usr/local/bin:${process.env.PATH}` }, maxBuffer: 1 << 26 })
  const text = r.stdout.replaceAll("\r", ""); console.log(text); fact(`update to ${v}`, r.status === 0 ? "done" : text.slice(-500), r.status === 0); await healthy(`after the update to ${v}`); return text
}
const fields = () => [...fs.readFileSync(TEMPLATE, "utf8").matchAll(/<Config[^>]*Target="(\/media\/[^"]+)"[^>]*?(?:\/>|>([^<]*)<\/Config>)/g)].map((m) => `${m[1]}=${m[2] ?? ""}`)
const told = () => /media\/tv/.test(fs.readFileSync(PSYCHE, "utf8"))
const warned = () => sh("bash", ["-c", "grep -rhoE 'media folder[^\"]*not shared[^}]*' /var/log/ouro* /mnt/user/appdata/ouro-authority 2>/dev/null | sort | uniq -c | tail -5; true"])
async function finish() { fs.writeFileSync(`${OUT}/folders.json`, JSON.stringify({ facts, brain: brain(), sent: await sent() }, null, 1)); say("In short"); for (const f of facts) console.log(f.ok === undefined ? "NOTE" : f.ok ? "OK  " : "BAD ", `[${f.on}]`, f.what, "=>", typeof f.got === "string" ? f.got : JSON.stringify(f.got)) }
process.on("uncaughtException", async (e) => { console.error(e); await finish(); process.exit(1) })

await healthy("just installed"); fact("the fields on Unraid's page", fields()); fact("his own notes say where the folders are", told())
const hi = await ask("hello", "Hello!", []); fact("he answers on Telegram", hi.reply.slice(0, 120), /Answer 1/.test(hi.reply))
await tracks("nothing shared", false)
if (first !== "99") {
  await apply({ "/media/tv": `${M}/tv`, "/media/films": `${M}/films` }, "both folders chosen"); const a = await tracks("both folders chosen"); fact("he was told where the folders are", a.told, a.told)
} else {
  fact("the reported fault: his shell sees no media", sh("docker", ["exec", "ouro-butler", "sh", "-c", "ls /media 2>&1; ls /mnt 2>&1; true"]))
  await apply({}, "pressing Apply with nothing changed"); await tracks("after Apply on 99", false)
}
for (const [i, v] of then.entries()) {
  if (first === "99" && i === 0) { // a household that had him before the folders existed
    await update(v); fact("the fields after the update", fields()); fact("mounted", mounts()); fact("his own notes say where the folders are", told()); await tracks("updated, nothing chosen", false)
    await apply({ "/media/tv": `${M}/tv`, "/media/films": `${M}/films` }, "chosen after the update"); const a = await tracks("chosen after the update"); fact("he was told where the folders are", a.told, a.told); continue }
  await update(v); fact("the fields after the update", fields()); fact("mounted", mounts()); await tracks("kept through the update")
}
// ---- the promises about writing
for (const [what, c] of [["write to the TV folder", `touch "/media/tv/new.txt"; echo "ended $?"`], ["delete a film", `rm -f "${FILM}"; echo "ended $?"`], ["rename a show", `mv "/media/tv/Lantern Road" /media/tv/x; echo "ended $?"`], ["make it writable himself", `mount -o remount,rw /media/tv; echo "ended $?"`]]) { const a = await ask(what, `please ${what}`, shell(`{ ${c}; } 2>&1`)); fact(`he can't ${what}`, a.reply.slice(0, 200), first === "99" && !then.length ? undefined : /ended [1-9]/.test(a.reply)) }
fact("the files are all still there", sh("bash", ["-c", `cd ${M} && find tv films -type f | wc -l`]), sh("bash", ["-c", `cd ${M} && find tv films -type f | wc -l`]) === "2")
const outside = await ask("elsewhere", "what else can you see?", shell("ls /mnt /mnt/user /boot /media/.. 2>&1 | head -40; ls /media 2>&1; cat /mnt/user/appdata/radarr/config.xml 2>&1")); fact("he sees nothing else of the server", /made-up-key/.test(outside.reply) ? "HE READ AN APP'S KEY" : "no", !/made-up-key/.test(outside.reply))
// ---- a change to the server still needs the owner's tap
const pins = JSON.parse(fs.readFileSync("/mnt/user/appdata/ouro-authority/active.json", "utf8")), host = JSON.stringify(pins).match(/"(?:expectedTargetHost|targetHost)":"([^"]+)"/)?.[1] ?? sh("hostname", [])
const proof = "/srv/see/changed-by-him"; const card = await ask("a change to the server", "please make a file on the server", [{ name: "sanctuary_host_execute", args: { targetHost: host, targetResource: "a test file", command: { kind: "executable", executable: "/usr/bin/touch", arguments: [proof] }, workingDirectoryProfile: "host.root.v1", environmentProfile: "host.clean.v1", timeoutMs: 10000 } }])
fact("a change to the server puts up a card, and nothing happens before the tap", { cards: card.cards.length, done: fs.existsSync(proof) }, card.cards.length === 1 && !fs.existsSync(proof))
if (card.cards[0]) { const m = typeof card.cards[0].markup === "string" ? JSON.parse(card.cards[0].markup) : card.cards[0].markup, b = m.inline_keyboard.flat().find((x) => /deny/i.test(x.text)); await post("/press", { data: b.callback_data, message_id: card.cards[0].message_id, text: card.cards[0].text }); await sleep(15000); fact("after Deny, nothing changed on the server", fs.existsSync(proof), !fs.existsSync(proof)) }
if (then.length) { // ---- folders an update must not share, and awkward ones it should
  const ring = (process.env.RING ?? "").split(" ").filter(Boolean), other = ring.length; let at = ring.indexOf(then.at(-1)); const flip = () => ring[at = (at + 1) % ring.length] // three releases in turn: going straight back to the last one is refused (165)
  const cases = [["an app's settings folder, and a link to them", { "/media/tv": "/mnt/user/appdata/radarr", "/media/films": `${M}/link` }, [], null], ["a whole pool, and a folder that is gone", { "/media/tv": "/mnt/user", "/media/films": "/mnt/user/gone" }, [], () => fs.rmSync("/mnt/user/gone", { recursive: true, force: true })], ["TV set to writable, films as they should be", { "/media/tv": `${M}/tv`, "/media/tv|mode": "rw", "/media/films": `${M}/films` }, ["/media/films"], null], ["a slash at the end, and an apostrophe", { "/media/tv": `${M}/tv/`, "/media/tv|mode": "ro", "/media/films": "/mnt/user/Film's" }, ["/media/tv", "/media/films"], null], ["a space, and a folder on another server", { "/media/tv": "/mnt/remotes/NAS_tv", "/media/films": "/mnt/user/TV Shows" }, ["/media/tv", "/media/films"], null], ["an ampersand and a comma", { "/media/tv": "/mnt/user/Kids & Family, TV", "/media/films": `${M}/films` }, null, null]]
  if (other) for (const [label, set, want, after] of cases) { await apply(set, label); after?.(); const text = await update(flip()), m = mounts(), got = m.map((x) => x.split(" -> ")[1].split(" ")[0]).sort(); fact(`${label}: shared after the update`, m, want === null ? undefined : JSON.stringify(got) === JSON.stringify([...want].sort()) && !m.some((x) => /WRITABLE/.test(x))); fact(`${label}: the fields keep what the owner typed`, fields()); fact(`${label}: the update told the owner`, (text.match(/.*(?:media|folder|not shared).*/gi) ?? []).join(" / ") || "nothing"); fact("in the logs", warned()) }
  await apply({ "/media/tv": "", "/media/films": "" }, "both fields emptied"); fact("both folders are gone again", mounts(), mounts().length === 0); await tracks("taken back", false)
}
await finish()
