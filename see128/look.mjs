// Issue 128: a real Unmanic 0.4.0 whose audio rule was set by an older release, then the release changes. Made-up films only.
import fs from "node:fs"
import { spawn } from "node:child_process"
import { env, addFilm, ask, command, http, radarr, say, setupArr, sh, show, sleep, sonarr, until, W } from "../see87/lib.mjs"
const RULE = "household_audio_rule", words = "strip the wrong audio and make English the default"
const U = (p, body) => http(`http://unmanic:8888/unmanic/api/v2${p}`, body === undefined ? {} : { method: "POST", body })
const results = [], check = (what, ok, saw) => { results.push(`${ok ? "ok  " : "FAIL"} ${what}`); console.log(results.at(-1), saw === undefined ? "" : JSON.stringify(saw)) }
const BUNDLE = `${W}/bundle`, TOOL = `${BUNDLE}/mcp/media-mcp.mjs`, STATE = `${BUNDLE}/state/media`
const older = fs.readFileSync(TOOL), newer = process.env.NEWER ? fs.readFileSync(process.env.NEWER) : fs.readFileSync(`${W}/newer.mjs`)
const release = (text) => fs.writeFileSync(TOOL, text)
const lib = async (id, name, path) => U("/settings/library/write", { library_config: { id, name, path, enable_scanner: false, enable_inotify: false, priority_score: 0, tags: [], locked: false, enable_remote_only: false }, plugins: { enabled_plugins: [] } })
const plugin = async (id) => (await U("/plugins/flow", { library_id: id, plugin_type: "library_management.file_test" })).results.find((p) => p.plugin_id === RULE)?.version ?? null
const url = async (id) => (await U("/plugins/info", { plugin_id: RULE, library_id: id })).settings.find((s) => s.key === "titles_url")?.value
const state = async (ids) => Object.fromEntries(await Promise.all(Object.entries(ids).map(async ([n, id]) => [n, { version: await plugin(id), on: Boolean(await url(id)) }])))
const audit = () => { try { return fs.readFileSync(`${STATE}/quality-profile-audit.ndjson`, "utf8").trim().split("\n").map((l) => JSON.parse(l)) } catch { return [] } }
const note = () => { try { return JSON.parse(fs.readFileSync(`${STATE}/audio-rule-update.json`, "utf8")) } catch { return null } }
// The Butler's own programs each keep the media server running, so two of them here, held open as he holds them.
let n = 0
function serve() {
  const name = `media-${++n}`
  const p = spawn("docker", ["run", "--rm", "-i", "--name", name, "--network", "see", "--user", "10001:10001", "--mount", `type=bind,src=${BUNDLE},dst=/home/ouro/AgentBundles/${env.AGENT}.ouro`, "--entrypoint", "node", env.IMG, `/home/ouro/AgentBundles/${env.AGENT}.ouro/mcp/media-mcp.mjs`], { stdio: ["pipe", "inherit", "inherit"] })
  return () => p.stdin.end()
}
const readRule = () => { const r = ask([{ who: "family", tool: "media_audio_rule", args: { action: "read" } }])[0].result; return r.libraries ? { libraries: r.libraries, update: r.update } : r }
const set = (enabled = true) => ask([{ who: "family", tool: "media_audio_rule", args: { action: "set", enabled, dry_run: false, owner_words: words } }])[0].result

await until("Unmanic", () => U("/version/read"), { tries: 80 })
await until("the TV library", async () => { await lib(1, "TV Shows", "/library/tv"); return true }, { tries: 10 })
await until("the film library", async () => { await lib(0, "Movies", "/library/movies"); return true }, { tries: 10 })
const libs = (await U("/settings/libraries")).libraries, ids = { tv: libs.find((l) => l.name === "TV Shows").id, films: libs.find((l) => l.name === "Movies").id }
console.log("Unmanic", (await U("/version/read")).version, ids)
await setupArr(radarr, "/movies"); await setupArr(sonarr, "/tv")
// He asks Jellyfin only who is watching. Nobody is.
sh("docker", ["run", "-d", "--name", "jellyfin", "--network", "see", "node:22-bookworm-slim", "node", "-e", "require('http').createServer((q,r)=>{r.setHeader('Content-Type','application/json');r.end('[]')}).listen(8096)"])
const cred = `${BUNDLE}/mcp/media-credentials.json`; fs.writeFileSync(cred, JSON.stringify({ ...JSON.parse(fs.readFileSync(cred, "utf8")), jellyfin: { url: "http://jellyfin:8096", apiKey: "x" } }))
const film = await addFilm(770003, "Tin Compass")
const dir = `${W}/media/movies/${film.path.split("/").at(-1)}`, file = `${dir}/Tin.Compass.2024.1080p.mkv`
fs.mkdirSync(dir, { recursive: true })
sh("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=24:d=20", "-f", "lavfi", "-i", "sine=f=200:d=20", "-f", "lavfi", "-i", "sine=f=440:d=20", "-map", "0", "-map", "1", "-map", "2", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-metadata:s:a:0", "language=ita", "-metadata:s:a:1", "language=eng", "-disposition:a", "0", "-disposition:a:0", "default", file])
sh("chmod", ["-R", "777", `${W}/media`])
await command(radarr, { name: "RescanMovie", movieId: film.id })
const inside = file.replace(`${W}/media/movies`, "/library/movies")
const audio = () => JSON.parse(sh("ffprobe", ["-v", "error", "-select_streams", "a", "-show_entries", "stream_tags=language", "-of", "json", file])).streams.map((s) => s.tags.language)

say("1. the older release sets the rule")
show(set().result)
const first = await state(ids); show(first)
check("the older release's rule is on in both libraries", first.tv.on && first.films.on && first.tv.version, first)

say("2. the new release starts while a file waits in Unmanic")
await U("/pending/create", { path: inside, library_id: ids.films })
release(newer)
let stop = [serve(), serve()]
await sleep(100_000)
const second = await state(ids)
check("nothing changes under a waiting file", second.tv.version === first.tv.version && second.films.version === first.films.version, second)
check("it notes what it waits for", note()?.reason === "busy" && note().waiting === 1, note())
show(readRule())

say("3. the file is gone from the list; the next try is within ten minutes")
const { results: tasks } = await U("/pending/tasks", { start: 0, length: 10 })
await http("http://unmanic:8888/unmanic/api/v2/pending/tasks", { method: "DELETE", body: { id_list: tasks.map((t) => t.id) } })
await until("the update", async () => (await plugin(ids.films)) !== first.films.version, { tries: 75, every: 10_000, soft: true })
await sleep(30_000)
const third = await state(ids)
check("both libraries have the new release's rule, still on", third.tv.version !== first.tv.version && third.films.version === third.tv.version && third.tv.on && third.films.on, third)
check("the note is gone", note() === null, note())
const updates = audit().filter((l) => l.action === "update" && l.after)
check("one update, though two servers ran", updates.length === 1 && !audit().some((l) => l.error), updates)
const read = readRule(); show(read)
check("he reads it as on", read.libraries?.every((l) => l.rule === "on"))
check("the steps are in order", (await U("/plugins/flow", { library_id: ids.films, plugin_type: "worker.process" })).results[0]?.plugin_id === RULE)

say("4. a film goes through the updated rule")
const group = (await U("/settings/worker_groups")).worker_groups[0] ?? {}
await U("/settings/worker_group/write", { ...group, id: group.id ?? 0, locked: false, name: group.name ?? "see", number_of_workers: 1, worker_event_schedules: [], tags: [] })
await until("a worker", async () => (await U("/workers/status")).workers_status.length > 0, { tries: 40 })
const fixed = ask([{ who: "family", tool: "media_audio_rule", args: { action: "fix_shelf", dry_run: false, owner_words: words } }])[0].result; show(fixed)
await until("the film", async () => audio().join() === "eng", { tries: 60, every: 5000, soft: true })
check("the film lost its Italian track and kept English", audio().join() === "eng", audio())
stop.forEach((s) => s()); await sleep(3000)

say("5. one library on, one off, under the older release's rule")
await until("Unmanic idle", async () => !(await U("/pending/tasks", { start: 0, length: 1 })).recordsTotal, { tries: 60, soft: true })
release(older)
// Only the plugin goes in, as when an update is cut short right after it: the libraries must keep their settings.
const { AUDIO_RULE_PLUGIN: code } = await import(`${W}/older-plugin.mjs`)
const bare = `${W}/bare`; fs.mkdirSync(bare, { recursive: true }); fs.writeFileSync(`${bare}/plugin.py`, code)
fs.writeFileSync(`${bare}/info.json`, JSON.stringify({ id: RULE, name: "Household audio rule", author: "The Butler", version: "1.bare", tags: "audio", icon: "", platform: ["all"], compatibility: [2], priorities: {}, description: "x" }))
sh("python3", ["-c", "import zipfile,sys; z=zipfile.ZipFile(sys.argv[1]+'/p.zip','w'); [z.write(sys.argv[1]+'/'+n,n) for n in ('plugin.py','info.json')]; z.close()", bare])
const body = Buffer.concat([Buffer.from(`--see\r\nContent-Disposition: form-data; name="fileName"; filename="${RULE}.zip"\r\nContent-Type: application/zip\r\n\r\n`), fs.readFileSync(`${bare}/p.zip`), Buffer.from("\r\n--see--\r\n")])
console.log("plugin alone", (await fetch("http://unmanic:8888/unmanic/api/v2/upload/plugin/file", { method: "POST", headers: { "Content-Type": "multipart/form-data" }, body })).status)
const alone = await state(ids)
check("a plugin installed alone leaves both libraries' settings as they were", alone.films.version === "1.bare" && alone.films.on && alone.tv.on, alone)
show(set().result)
const settings = (await U("/plugins/info", { plugin_id: RULE, library_id: ids.tv })).settings
await U("/plugins/settings/update", { plugin_id: RULE, library_id: ids.tv, settings: settings.map((s) => (s.key === "titles_url" ? { ...s, value: "" } : s)) })
const fourth = await state(ids); show(fourth)
check("set up: old version, films on, TV off", fourth.films.version === first.films.version && fourth.films.on && !fourth.tv.on, fourth)
release(newer); stop = [serve()]
await until("the update", async () => (await plugin(ids.films)) !== first.films.version, { tries: 20, every: 6000, soft: true }); await sleep(10_000)
const fifth = await state(ids)
check("films updated and on, TV still off", fifth.films.version === third.films.version && fifth.films.on && !fifth.tv.on, fifth)
stop.forEach((s) => s()); await sleep(3000)

say("6. off everywhere")
release(older); show(set().result); show(set(false).result)
const before = audit().length
release(newer); stop = [serve()]
await sleep(100_000)
const sixth = await state(ids)
check("a rule that is off stays off, and its plugin isn't touched", !sixth.films.on && !sixth.tv.on && sixth.films.version === first.films.version && audit().length === before && note() === null, sixth)
stop.forEach((s) => s())

say("In short")
console.log(results.join("\n"))
process.exitCode = results.some((r) => r.startsWith("FAIL")) ? 1 : 0
process.exit()
