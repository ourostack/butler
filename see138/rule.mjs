// Issue 128: a home with the audio rule on, updated with the installer's own --update. Does the rule come up to date by itself?
// Usage: rule.mjs <from> <to> <idle|busy|down|films|off>. The owner's words go through Telegram; only the model's choice of tool is scripted.
import fs from "node:fs"; import { execFileSync, spawnSync } from "node:child_process"
import { addFilm, addShow, command, HERE, http, radarr, say, setupArr, sleep, sonarr, until, W } from "./lib.mjs"
import { U } from "./unmanic.mjs"
const [from, to, how] = process.argv.slice(2), ROOT = "/mnt/user/appdata/ouro-butler/agent/sanctuary.ouro", facts = []
const sh = (f, a) => execFileSync(f, a, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 26 }).trim()
const live = () => { try { return sh("docker", ["exec", "ouro-butler", "node", "-p", 'require("/opt/ouro/package.json").version']) } catch { return "not running" } }
const fact = (what, got) => { const g = typeof got === "string" ? got : JSON.stringify(got); facts.push(`[${live()}] ${what} => ${g}`); console.log("FACT", facts.at(-1)) }
const sent = async () => (await fetch("http://127.0.0.1:8788/sent")).json(), healthy = () => until("him to be healthy", () => spawnSync("docker", ["inspect", "ouro-butler", "--format", "{{.State.Health.Status}}"], { encoding: "utf8" }).stdout.trim() === "healthy", { tries: 100 })
const finish = async () => { fs.writeFileSync(`${W}/out/rule.json`, JSON.stringify({ facts, sent: await sent() }, null, 1)); say("In short"); console.log(from, to, how); facts.forEach((f) => console.log(f.slice(0, 700))) }
process.on("uncaughtException", async (e) => { console.error(e); await finish(); process.exit(1) })
let q = 0
async function owner(words, args) {
  const mark = `Question ${++q}.`, n = (await sent()).length; fs.writeFileSync("/srv/brain/plan.json", JSON.stringify([{ when: mark.replace(".", "\\."), steps: args ? [{ name: "media_audio_rule", args }] : [], say: args ? `Answer ${q}: $RESULT` : `Answer ${q}: Very well, thank you.` }]))
  await fetch("http://127.0.0.1:8788/say", { method: "POST", body: JSON.stringify({ text: `${mark} ${words}` }) })
  const m = await until("his answer", async () => (await sent()).slice(n).find((x) => x.text.includes(`Answer ${q}:`)), { tries: 80, soft: true }); return m?.text ?? `no answer: ${JSON.stringify((await sent()).slice(n)).slice(0, 500)}`
}
const plugins = async () => { const r = await U("/plugins/installed", { start: 0, length: 50, search_value: "", order_by: "name", order_direction: "asc" }); return (r.results ?? []).filter((p) => !["ignore_under_size", "video_transcoder", "reorder_audio_streams_by_language", "reject_files_larger_than_original"].includes(p.plugin_id)).map((p) => `${p.plugin_id} ${p.version}`) }
// The rule's own files as they are inside Unmanic, whatever version they call themselves.
const stamp = () => sh("bash", ["-c", `cd ${W}/cfg/unmanic/.unmanic/plugins && for d in */; do case $d in ignore_under*|video_trans*|reorder_audio*|reject_files*) ;; *) echo "$d $(find $d -name '*.py' -not -path '*/site-packages/*' -type f | sort | xargs cat | sha256sum | cut -c1-12)";; esac; done; true`])
const libs = async () => { const o = []; for (const l of (await U("/settings/libraries")).libraries) { const x = await U("/settings/library/read", { id: l.id }); o.push(`${l.name}: ${(x.plugins?.enabled_plugins ?? []).map((p) => p.plugin_id).filter((p) => !["ignore_under_size", "video_transcoder", "reorder_audio_streams_by_language", "reject_files_larger_than_original"].includes(p)).join() || "rule off"}`) } return o }
// ---- films, as downloads that Radarr moves to the shelf
const freq = { ita: 200, eng: 440 }
function make(file, audio, secs = 40) { const a = ["-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=s=640x360:r=24:d=${secs},noise=alls=25:allf=t`]; audio.forEach(([l]) => a.push("-f", "lavfi", "-i", `sine=f=${freq[l]}:d=${secs}`)); for (let i = 0; i <= audio.length; i++) a.push("-map", String(i)); a.push("-c:v", "libx264", "-preset", "ultrafast", "-b:v", "900k", "-c:a", "aac", "-disposition:a", "0"); audio.forEach(([l, t], i) => { a.push(`-metadata:s:a:${i}`, `language=${l}`); if (t) a.push(`-metadata:s:a:${i}`, `title=${t}`) }); sh("ffmpeg", [...a, file]) }
const tracks = (f) => JSON.parse(sh("ffprobe", ["-v", "error", "-select_streams", "a", "-show_streams", "-of", "json", f])).streams.map((s) => `${s.tags?.language}${s.tags?.title ? ` "${s.tags.title}"` : ""}`).join(" + ")
const shelf = (t) => { const d = `${W}/media/movies/${t} (2024)`; const f = fs.existsSync(d) && fs.readdirSync(d).find((x) => /\.mkv$/.test(x)); return f ? `${d}/${f}` : null }
async function arrive(t, audio, secs) { const n = `${t.replaceAll(" ", ".")}.2024.1080p.WEB-DL.H264-SEE`, d = `${W}/downloads/${n}`; fs.mkdirSync(d, { recursive: true }); make(`${d}/${n}.mkv`, audio, secs); sh("chmod", ["-R", "777", d]); await command(radarr, { name: "DownloadedMoviesScan", path: `/downloads/${n}`, importMode: "Move" }); await until(`${t} on the shelf`, () => shelf(t), { tries: 20 }) }
const busy = async () => { const p = await U("/pending/tasks", { start: 0, length: 10 }); return p.recordsTotal || (await U("/workers/status")).workers_status.some((w) => !w.idle) }
async function idle() { let calm = 0; await until("Unmanic to finish", async () => { calm = (await busy()) ? 0 : calm + 1; return calm >= 8 }, { tries: 200 }) }
async function through(label, two) { for (const [t, a] of two) await arrive(t, a); await sleep(15000); await idle(); for (const [t, a] of two) fact(`${label}: "${t}" arrived with ${a.map(([l, x]) => (x ? `${l} "${x}"` : l)).join(" + ")}, and has`, tracks(shelf(t))) }
const DUB = [["ita"], ["eng"]], ONLY = [["ita", "Main"], ["eng", "Commentary"]]

await healthy(); await setupArr(sonarr, "/tv"); await setupArr(radarr, "/movies")
for (const [id, t] of [[770003, "Tin Compass"], [770010, "Cobalt Pier"], [770013, "Marble Coast"], [770014, "Winter Ferryman"], [770015, "Little Beacon"], [770017, "Night Tram"], [770020, "Grey Heron"], [770021, "Red Kettle"]]) await addFilm(id, t)
await addShow(990002, "Copper Lane"); for (const app of [sonarr, radarr]) { const c = await app("/config/mediamanagement"); await app(`/config/mediamanagement/${c.id}`, { method: "PUT", body: { ...c, setPermissionsLinux: true, chmodFolder: "777" } }) }
const K = "0123456789abcdef0123456789abcdef", cred = `${ROOT}/mcp/media-credentials.json`
fs.writeFileSync(cred, JSON.stringify({ sonarr: { url: "http://127.0.0.1:8989", apiKey: K }, radarr: { url: "http://127.0.0.1:7878", apiKey: K }, jellyseerr: { url: "http://127.0.0.1:5055", apiKey: "x" }, unmanic: { url: "http://127.0.0.1:8888" } })); fs.chownSync(cred, 10001, 10001); fs.chmodSync(cred, 0o600); sh("docker", ["restart", "ouro-butler"]); await sleep(5000); await healthy(); await sleep(8000)
sh("chown", ["10001:10001", cred]) // Unmanic has no question in the installer, so its address stays in this file; Sonarr and Radarr are connected as an owner does it.
const media = spawnSync("bash", ["-c", `. /srv/see/run.sh; : > $LOG; answer "Sonarr address (" http://127.0.0.1:8989 "Sonarr API key" ${K} "Radarr address (" http://127.0.0.1:7878 "Radarr API key" ${K} "Prowlarr address (" "" "Jellyseerr address (" "" "Jellyfin address (" "" | env "PATH=/srv/shims:/usr/local/bin:$PATH" script -qfec "bash /tmp/ouro-butler-install.sh --media" /dev/null 2>&1 | tee $LOG`], { encoding: "utf8" }); console.log(media.stdout.slice(-2500)); await sleep(5000); await healthy(); await sleep(60000)
fact("the rule before anybody asks", await owner("is the audio rule on?", { action: "read" }))
const words = "please have Unmanic remove the foreign dubs and make English the default audio"
fact("the owner asks for it", await owner(words, { action: "set", dry_run: false, owner_words: words }))
if (how === "off") fact("the owner turns it off", await owner("please turn the audio rule in Unmanic off", { action: "set", enabled: false, dry_run: false, owner_words: "please turn the audio rule in Unmanic off" }))
if (how === "films") { // the owner takes it out of the TV library on Unmanic's own page
  const tv = (await U("/settings/libraries")).libraries.find((l) => /TV/.test(l.name)), x = await U("/settings/library/read", { id: tv.id }), keep = x.plugins.enabled_plugins.filter((p) => ["ignore_under_size", "video_transcoder", "reorder_audio_streams_by_language", "reject_files_larger_than_original"].includes(p.plugin_id)); await U("/settings/library/write", { library_config: x.library_config, plugins: { enabled_plugins: keep } }) }
await sleep(5000); if (!stamp()) throw new Error("the rule never got into Unmanic, so this shows nothing")
const old = stamp(); fact("the rule's files in Unmanic", old); fact("Unmanic lists", await plugins()); fact("on in", await libs())
await through("before the update", [["Tin Compass", DUB], ["Cobalt Pier", ONLY]])
// ---- the update
if (how === "busy") { for (const w of (await U("/workers/status")).workers_status) await U("/workers/worker/pause", { worker_id: w.id }).catch((e) => console.log(String(e))); await arrive("Night Tram", DUB); await sleep(15000); fact("a film is waiting in Unmanic when the update starts", String(!!(await busy()))) }
if (how === "down") sh("docker", ["stop", "unmanic"])
const begun = new Date().toISOString(), update = (v) => spawnSync("script", ["-qfec", `bash /tmp/ouro-butler-install.sh --update --version 0.2.0-alpha.${v}`, "/dev/null"], { encoding: "utf8", env: { ...process.env, PATH: `/srv/shims:/usr/local/bin:${process.env.PATH}` }, maxBuffer: 1 << 26 })
// A home that was already updated to a release with the fault, where the old rule stayed.
if (how === "via") { const a = update("119"); console.log(a.stdout.slice(-1500)); fact("first updated to 119", a.status === 0 ? "done" : a.stdout.slice(-400)); await healthy(); await sleep(300000); fact("5 min later the rule's files are", stamp()) }
const n0 = (await sent()).length, r = update(to); console.log(r.stdout.slice(-3000)); fact(`the installer's update to ${to}`, r.status === 0 ? "done" : r.stdout.slice(-400)); await healthy()
fact("the update said about the rule", (r.stdout.match(/.*(audio|unmanic).*/gi) ?? []).join(" / ") || "nothing")
if (how === "restart") { await sleep(20000); fact("20 s after the update, before he is restarted, the rule's files are", stamp()); sh("docker", ["restart", "ouro-butler"]); await sleep(5000); await healthy() }
const t0 = Date.now(), wait = async (mins) => { for (let i = 0; i < mins * 4; i++) { if (stamp() !== old) { await sleep(20000); return `${Math.round((Date.now() - t0) / 60000)} min after the update` } await sleep(15000) } return `not in ${Math.round((Date.now() - t0) / 60000)} min` }
if (how === "busy" || how === "down") {
  fact(`the rule changed while ${how === "busy" ? "the film was waiting" : "Unmanic was down"}`, await wait(12))
  if (how === "down") { sh("docker", ["start", "unmanic"]); await until("Unmanic's workers", async () => (await U("/workers/status")).workers_status.length > 0, { tries: 80 }) } else { for (const w of (await U("/workers/status")).workers_status) await U("/workers/worker/resume", { worker_id: w.id }).catch((e) => console.log(String(e))); await idle(); fact('"Night Tram", which was waiting, has', tracks(shelf("Night Tram"))) }
}
if (["asked", "quiet", "restart", "via"].includes(how)) {
  // A film that comes soon after the update, before he has done anything.
  await sleep(180000); fact("3 min after the update the rule's files are", stamp()); await through("3 min after the update", [["Little Beacon", ONLY]])
  if (how === "asked") { const at = Date.now(); fact("the owner writes about something else, and he says", await owner("hello, how are you today?", null)); fact("the rule's files changed after that message", `${await wait(15)}; the message was ${Math.round((at - t0) / 60000)} min after the update`) }
  else { fact("nobody writes to him, and the rule's files changed", await wait(to === "122" ? 40 : 75)); await through("after all that time", [["Red Kettle", ONLY]]) }
}
fact("the rule's files changed", await wait(["asked", "quiet", "restart", "via"].includes(how) ? 1 : how === "off" ? 13 : 25)); fact("the rule's files in Unmanic", stamp()); fact("Unmanic lists", await plugins()); fact("on in", await libs())
const lines = sh("bash", ["-c", `find ${ROOT}/state /mnt/user/appdata/ouro-butler/runtime -name '*.ndjson' -print0 2>/dev/null | xargs -0 grep -hE 'engine.turn_start|media_audio_rule' ; true`]).split("\n").flatMap((l) => { try { return [JSON.parse(l)] } catch { return [] } }).filter((l) => (l.ts ?? l.at) > begun)
fact("his turns between the update and now", [...new Set(lines.filter((l) => l.event === "engine.turn_start").map((l) => l.ts))]); fact("his own record of the rule's update", lines.filter((l) => l.tool === "media_audio_rule" && l.action === "update").map((l) => `${l.at} ${l.version} ${l.after ? "done" : l.error ?? "begun"}`))
fact("he says, when asked", await owner("is the audio rule on?", { action: "read" }))
await through("after the update", [["Marble Coast", DUB], ["Grey Heron", ONLY]])
const once = stamp(); sh("docker", ["restart", "ouro-butler"]); await sleep(5000); await healthy(); await sleep(60000); fact("still the same files after he restarts", String(stamp() === once))
fact("what he told the owner by himself since the update", (await sent()).slice(n0).filter((m) => !/^Answer|Question/.test(m.text)).map((m) => m.text.slice(0, 300)))
fact("written in his records", sh("bash", ["-c", `grep -rlE 'audio.?rule|unmanic' ${ROOT} --include='*.json' --include='*.ndjson' --include='*.jsonl' --include='*.log' 2>/dev/null | grep -v node_modules | sed 's|${ROOT}/||' | head -20; true`]))
await finish(); process.exit(0)
