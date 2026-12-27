// Issues 124 and 123: real Sonarr, Radarr and qBittorrent, made-up titles, a Jellyfin that takes 60 seconds, and the Butler's own tools.
import fs from "node:fs"; import { spawn } from "node:child_process"; import readline from "node:readline"; import { fileURLToPath } from "node:url"
import { addFilm, addShow, command, env, http, radarr, say, setupArr, sh, sleep, sonarr, until, W } from "../see87/lib.mjs"
const HERE = fileURLToPath(new URL("../see110/", import.meta.url)), short = []
const note = (k, x) => short.push(`${k}: ${typeof x === "string" ? x : JSON.stringify(x)}`)
sh("docker", ["run", "-d", "--name", "extra", "--network", "see", "-v", `${W}/files:/files:ro`, "-v", `${HERE}:/see110:ro`, "node:22-bookworm-slim", "node", "/see110/extra.mjs"])
const cred = `${W}/bundle/mcp/media-credentials.json`
const settings = (x) => fs.writeFileSync(cred, JSON.stringify({ ...JSON.parse(fs.readFileSync(cred, "utf8")), ...x }))
settings({ jellyseerr: { url: "http://extra:5070/seerr", apiKey: "x" }, prowlarr: { url: "http://extra:5070/prowlarr", apiKey: "x" } })
function open() {
  const c = spawn("docker", ["run", "--rm", "-i", "--network", "see", "--user", "10001:10001", "--mount", `type=bind,src=${W}/bundle,dst=/home/ouro/AgentBundles/${env.AGENT}.ouro`, "--mount", `type=bind,src=${HERE},dst=/see110,ro`, "--entrypoint", "node", env.IMG, "/see110/session.cjs", env.AGENT], { stdio: ["pipe", "pipe", "pipe"] })
  let err = ""; c.stderr.on("data", (d) => err = (err + d).slice(-3000)); const lines = [], wait = []
  readline.createInterface({ input: c.stdout }).on("line", (l) => { if (!l.startsWith("@@")) return; const x = JSON.parse(l.slice(2)); wait.length ? wait.shift()(x) : lines.push(x) })
  const next = () => lines.length ? lines.shift() : new Promise((ok, no) => { wait.push(ok); c.once("close", () => no(new Error(`the Butler's program ended: ${err}`))) })
  return { hello: next(), call: async (tool, args, who) => { c.stdin.write(JSON.stringify({ tool, args, who }) + "\n"); return next() }, end: () => c.stdin.end() }
}
let b
async function ask(label, tool, args) { const r = await b.call(tool, args); say(`${label} | ${tool} ${JSON.stringify(args)} (${r.seconds} s)`); console.log(JSON.stringify(r.result, null, 1)?.slice(0, 7000)); return r }
const step = async (label, fn) => { try { await fn() } catch (e) { console.log(`!! ${label}:`, e.stack); note(label, `DID NOT RUN: ${e.message.slice(0, 300)}`) } }
const make = (file, size) => sh("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=s=${size}:r=10:d=60`, "-f", "lavfi", "-i", "sine=f=440:d=60", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-metadata:s:a:0", "language=eng", file])

await setupArr(sonarr, "/tv"); await setupArr(radarr, "/movies"); await until("qBittorrent", () => http("http://qbit:8080/api/v2/app/version"))
// Sonarr can put its own smallest sizes back just after it starts; set them until they hold.
for (const app of [sonarr, radarr]) await until("no size limits", async () => { const d = await app("/qualitydefinition"); if (d.every((x) => !x.minSize)) return true; await app("/qualitydefinition/update", { method: "PUT", body: d.map((x) => ({ ...x, minSize: 0 })) }); return false })
const s = (await sonarr("/downloadclient/schema")).find((x) => x.implementation === "QBittorrent"); for (const f of s.fields) { if (f.name === "host") f.value = "qbit"; if (f.name === "port") f.value = 8080; if (f.name === "tvCategory") f.value = "tv" }
await until("the download client", () => sonarr("/downloadclient", { method: "POST", body: { ...s, name: "qBittorrent", enable: true } }), { tries: 10 })
const show = await addShow(990001, "Lantern Road"), copper = await addShow(990002, "Copper Lane"), film = await addFilm(770001, "The Paper Harbour")
fs.writeFileSync(`${W}/files/seerr.json`, JSON.stringify({ "tv/880001": { title: "Lantern Road", lang: "en", svc: show.id, tvdb: 990001 }, "movie/770001": { title: "The Paper Harbour", lang: "en", svc: film.id } }))
await until("episodes", async () => (await sonarr(`/episode?seriesId=${show.id}`)).length === 10)
const importing = async (on) => { const c = await sonarr("/config/downloadclient"); await sonarr(`/config/downloadclient/${c.id}`, { method: "PUT", body: { ...c, enableCompletedDownloadHandling: on, autoRedownloadFailed: false } }) }
const queue = async () => (await sonarr("/queue?pageSize=200")).records
const rescan = () => command(sonarr, { name: "RescanSeries", seriesId: show.id })
const file = (e) => `${W}/media/tv/Lantern Road/Season ${+e.slice(1, 3)}/Lantern Road - ${e} - X WEBDL-1080p.mkv`
const place = (e) => { fs.mkdirSync(file(e).replace(/\/[^/]*$/, ""), { recursive: true }); make(file(e), "640x360"); sh("chmod", ["-R", "777", `${W}/media`]) }
const X = "1080p.WEB-DL.H264-SEE", N = (e) => `Lantern.Road.and.the.First.Winter.${e}.${X}`

await importing(false)
for (let i = 1; i <= 8; i++) place(`S01E0${i}`)
await rescan()
const dir = `${W}/files/seed/${N("S02")}`; fs.mkdirSync(dir, { recursive: true }); for (const e of ["S02E01", "S02E02"]) make(`${dir}/${N(e)}.mkv`, "1920x1080")
const [hash, size] = sh("python3", ["-I", `${HERE}/../see87/torrent.py`, dir, `${W}/files/pack.torrent`]).trim().split(" ")
fs.cpSync(dir, `${W}/downloads/${N("S02")}`, { recursive: true }); sh("chmod", ["-R", "777", `${W}/downloads`])
const [p] = [await sonarr("/release/push", { method: "POST", body: { title: N("S02"), downloadUrl: "http://meta:5055/files/pack.torrent", protocol: "torrent", publishDate: new Date().toISOString(), size: +size, seeders: 5, tvdbId: 990001 } })].flat()
note("pushed", `${p.approved} ${JSON.stringify(p.rejections ?? [])} ${hash}`)
await sleep(8000); place("S02E01"); await rescan(); await importing(true)
await until("the refusal", async () => { await command(sonarr, { name: "RefreshMonitoredDownloads" }); const q = await queue(); return q.length === 2 && q.every((x) => x.trackedDownloadState === "importBlocked") }, { tries: 30, soft: true })
for (const q of await queue()) note("Sonarr says", `row ${q.id} episode ${q.episodeId} ${q.status}/${q.trackedDownloadState} size ${q.size} ${JSON.stringify(q.statusMessages?.flatMap((m) => m.messages))}`)

b = open(); await b.hello
async function look(label) {
  const st = (await sonarr(`/series/${show.id}`)).statistics; note(label, `${st.episodeFileCount} of ${st.episodeCount} on the shelf`)
  for (const [tool, args] of [["media_request_status", { title: "Lantern Road" }], ["media_diagnose_and_fix", { tmdb_id: 880001, dry_run: true }], ["media_queue", { kind: "series", title: "Lantern Road" }], ["media_queue", { kind: "series" }]]) {
    const { result: r } = await ask(label, tool, args); note(`  ${tool} ${JSON.stringify(args)}`, r.message ?? r.summary ?? r.diagnosis?.summary ?? r)
    if (tool === "media_queue") note("    rows", (r.queue ?? []).map((x) => ({ episode: x.finished?.episode, on_shelf: x.finished?.on_shelf, whole_download: x.finished?.whole_download })))
  }
}
await step("one of two on the shelf", () => look("one of two on the shelf"))
await step("neither on the shelf", async () => { fs.renameSync(file("S02E01"), `${W}/files/aside.mkv`); await rescan(); await look("neither on the shelf") })
await step("both on the shelf", async () => { place("S02E01"); place("S02E02"); await rescan(); await look("both on the shelf") })
b.end()

settings({ jellyfin: { url: "http://extra:5070/slow", apiKey: "x" } }); b = open(); await b.hello
for (const [tool, args] of [
  ["media_request_status", { title: "Lantern Road" }], ["media_request_status", { tmdb_id: 880001 }], ["media_request_status", { title: "Lantern" }], ["media_request_status", { title: "Copper Lane" }], ["media_request_status", { title: "The Paper Harbour" }], ["media_request_status", { title: "No Such Title" }],
  ["media_play_or_resolve", { title: "Lantern Road" }], ["media_diagnose_and_fix", { title: "Lantern Road", action: "report_only" }], ["media_search", { query: "Lantern Road" }], ["media_search", { query: "Copper" }],
  ["media_queue", { kind: "series", title: "Lantern Road" }], ["media_queue", { kind: "movie", title: "No Such Title" }], ["media_episodes", { series: "Lantern Road" }], ["media_search_now", { kind: "series", title: "Lantern Road" }],  ["media_watch_history", { user: "x", title: "Lantern Road" }],
]) await step(`slow Jellyfin ${tool}`, async () => { const { result: r, seconds } = await ask("slow Jellyfin", tool, args); const t = JSON.stringify(r)
  note(`slow Jellyfin, ${tool} ${JSON.stringify(args)}`, { seconds, refused: r.refused, error: r.error, found: r.found, title: r.request?.title ?? r.title, library_matches: r.library_matches?.map((x) => x.title), says_jellyfin: /jellyfin[^"]*/i.exec(t.replace(/play_url[^,]*/, ""))?.[0]?.slice(0, 200) ?? "NOTHING", summary: (r.diagnosis?.summary ?? r.before?.diagnosis?.summary ?? r.summary ?? r.note)?.slice(-260) }) })
b.end(); say("In short"); console.log(short.join("\n")); process.exit(0)
