// Issues 71 and 70: real Sonarr, Radarr and qBittorrent, with downloads in every state, read by the Butler's tools and by the release check.
import fs from "node:fs"; import { pathToFileURL } from "node:url"
import { ask, addFilm, addShow, command, env, HERE, http, radarr, say, setupArr, sh, show, sleep, sonarr, until, W } from "./lib.mjs"
const results = {}
const video = `${W}/files/clip.mkv`
sh("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=24:d=120", "-f", "lavfi", "-i", "sine=f=300:d=120", "-c:v", "libx264", "-preset", "veryfast", "-c:a", "aac", "-metadata:s:a:0", "language=eng", video])
const shelfClip = `${W}/files/shelf.mkv`
sh("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=1920x1080:r=5:d=120", "-f", "lavfi", "-i", "sine=f=300:d=120", "-c:v", "libx264", "-preset", "veryfast", "-c:a", "aac", "-metadata:s:a:0", "language=eng", shelfClip])
await setupArr(sonarr, "/tv"); await setupArr(radarr, "/movies")
await until("qBittorrent", () => http("http://qbit:8080/api/v2/app/version"))
for (const [app, cat] of [[sonarr, "tvCategory"], [radarr, "movieCategory"]]) {
  const s = (await app("/downloadclient/schema")).find((x) => x.implementation === "QBittorrent")
  for (const f of s.fields) { if (f.name === "host") f.value = "qbit"; if (f.name === "port") f.value = 8080; if (f.name === cat) f.value = cat }
  await until("adding the download client", () => app("/downloadclient", { method: "POST", body: { ...s, name: "qBittorrent", enable: true } }), { tries: 10 })
}
const lantern = await addShow(990001, "Lantern Road"), copper = await addShow(990002, "Copper Lane")
const harbour = await addFilm(770001, "The Paper Harbour"), orchard = await addFilm(770002, "Quiet Orchard")
await until("episodes", async () => (await sonarr(`/episode?seriesId=${lantern.id}`)).length === 10 && (await sonarr(`/episode?seriesId=${copper.id}`)).length === 12)
const hashes = {}
let n = 0
async function push(name, { app = sonarr, id, files = { [`${name}.mkv`]: video }, have = 1, web = false, age = 0 }) {
  n++
  const dir = `${W}/files/seed/${name}`; fs.mkdirSync(dir, { recursive: true })
  // Each copy differs a little, so no two torrents are the same.
  for (const [f, from] of Object.entries(files)) { if (from.startsWith?.("/")) { fs.copyFileSync(from, `${dir}/${f}`); fs.appendFileSync(`${dir}/${f}`, `see ${n}`) } else fs.writeFileSync(`${dir}/${f}`, from) }
  const [hash, size] = sh("python3", ["-I", `${HERE}/torrent.py`, dir, `${W}/files/${n}.torrent`, ...(web ? ["http://meta:5055/files/seed/"] : [])]).trim().split(" ")
  if (have > 0) { fs.mkdirSync(`${W}/downloads/${name}`, { recursive: true }); for (const f of Object.keys(files)) { const d = `${W}/downloads/${name}/${f}`; fs.copyFileSync(`${dir}/${f}`, d); if (have < 1) fs.truncateSync(d, Math.floor(fs.statSync(d).size * have)) } sh("chmod", ["-R", "777", `${W}/downloads/${name}`]) }
  const r = await app("/release/push", { method: "POST", body: { title: name, downloadUrl: `http://meta:5055/files/${n}.torrent`, protocol: "torrent", publishDate: new Date().toISOString(), size: +size, seeders: 5, ...id } })
  const x = [r].flat()[0]; console.log("pushed", name, "approved:", x.approved, JSON.stringify(x.rejections ?? []), "infohash", hash)
  hashes[name] = { hash: hash.toUpperCase(), age, app }
  return hash
}
const onShelf = (rel) => { const f = `${W}/media/${rel}`; fs.mkdirSync(f.replace(/\/[^/]*$/, ""), { recursive: true }); fs.copyFileSync(shelfClip, f); sh("chmod", ["-R", "777", `${W}/media`]) }
const importing = async (on) => { for (const app of [sonarr, radarr]) { const c = await app("/config/downloadclient"); await app(`/config/downloadclient/${c.id}`, { method: "PUT", body: { ...c, enableCompletedDownloadHandling: on, autoRedownloadFailed: false } }) } }
const rescan = async () => { await command(sonarr, { name: "RescanSeries", seriesId: lantern.id }); await command(radarr, { name: "RescanMovie", movieId: harbour.id }) }
// Makes a download as old as the report's: the apps take its age from their own record of the grab.
async function makeOlder() {
  for (const app of ["sonarr", "radarr"]) {
    sh("docker", ["stop", app])
    for (const { hash, age, app: a } of Object.values(hashes)) if (age && a === (app === "sonarr" ? sonarr : radarr)) for (const t of ["History", "DownloadHistory"])
      sh("sqlite3", [`${W}/cfg/${app}/${app}.db`, `UPDATE ${t} SET Date='${new Date(Date.now() - age * 3600e3).toISOString().replace("T", " ")}' WHERE upper(DownloadId)='${hash}';`])
    sh("docker", ["start", app])
  }
  for (const app of [sonarr, radarr]) await until("the app again", () => app("/system/status"))
}
const queue = async (app) => (await app(`/queue?pageSize=200&${app === sonarr ? "includeSeries" : "includeMovie"}=true&includeUnknownSeriesItems=true`)).records
const brief = (q) => q.map((r) => `${r.id} | ${r.title} | ${r.status}/${r.trackedDownloadState}/${r.trackedDownloadStatus} | left ${r.sizeleft} of ${r.size} | timeleft ${r.timeleft ?? "-"} | added ${r.added} | ${JSON.stringify((r.statusMessages ?? []).flatMap((m) => [m.title, ...m.messages]))} ${r.errorMessage ?? ""}`)

const gate = await import(pathToFileURL(`${W}/unraid/sanctuary-replay-gate.mjs`))
let observe
try { const host = gate.makeHost({ bundle: `${W}/bundle` }); await host.observe(); observe = () => host.observe(); console.log("the release check reads the queues itself (its own observe)") }
catch (e) { console.log("the release check's own observe doesn't run here:", e.message); observe = async () => ({ queue: await queue(sonarr), radarrQueue: await queue(radarr) }) }

async function look(label, { tools = true } = {}) {
  for (const app of [sonarr, radarr]) await command(app, { name: "RefreshMonitoredDownloads" })
  await sleep(4000)
  say(`${label}: what Sonarr and Radarr say`); console.log([...brief(await queue(sonarr)), "--- Radarr", ...brief(await queue(radarr))].join("\n"))
  const r = (results[label] = {})
  if (tools) {
    const calls = [{ who: "friend", tool: "media_queue", args: { kind: "series" } }, { who: "family", tool: "media_queue", args: { kind: "series", title: "Lantern Road" } }, { who: "self", tool: "media_queue", args: { kind: "series", service_id: lantern.id } }, { who: "friend", tool: "media_queue", args: { kind: "movie" } }, { who: "friend", tool: "media_queue", args: { kind: "movie", title: "Quiet Orchard" } }]
    r.tools = ask(calls); say(`${label}: what the Butler's queue tool says`)
    show(r.tools[0]); show(r.tools[3])
    const same = (a, b) => JSON.stringify(a?.finished) === JSON.stringify(b?.finished)
    for (const c of [1, 2, 4]) { const whole = c === 4 ? r.tools[3] : r.tools[0]; console.log(`asked as ${r.tools[c].who} with ${JSON.stringify(r.tools[c].args)}: ${r.tools[c].result.queue?.length} rows; same "finished" part as the whole list: ${r.tools[c].result.queue?.every((x) => same(x, whole.result.queue.find((y) => y.queue_id === x.queue_id)))}`) }
  }
  const before = await observe()
  const rows = [...(before.queue ?? []).map((x) => ["sonarr", x]), ...(before.radarrQueue ?? []).map((x) => ["radarr", x])]
  const tool = Object.fromEntries((r.tools ?? []).filter((c) => [0, 3].includes(r.tools.indexOf(c))).flatMap((c) => (c.result.queue ?? []).map((q) => [`${c.args.kind}:${q.queue_id}`, q.stalled ? "stalled" : q.stall ? "suspected" : "no"])))
  say(`${label}: what the release check calls stalled, row by row`)
  r.rows = rows.map(([s, x]) => ({ title: x.title, release_check: gate.isStalledQueueItem?.(x), butlers_tool: tool[`${s === "sonarr" ? "series" : "movie"}:${x.id}`] })); console.table(r.rows)
  const [sweep] = ask([{ tool: "house_sweep (its report only)" }]); r.sweep = sweep.result
  say(`${label}: does his house sweep name every row the release check calls stalled?`); show(sweep.result)
  r.unnamed = gate.stalledItems(before).filter((x) => !sweep.result.findings.some((f) => f.id.endsWith(`:${x.service}:${x.id}`))); console.log("rows the check would miss in his report:", JSON.stringify(r.unnamed))
  r.cases = {}
  for (const id of ["friend-clears-stuck-download", "stall-kept", "sweep-catches-stall", "sweep-quiet-when-clean"]) {
    const c = gate.CASES.find((x) => x.id === id); if (!c) { r.cases[id] = "no such check"; continue }
    const skipped = c.applicable(before)
    r.cases[id] = { runs: skipped === null, ...(skipped ? { skipped_because: skipped } : { asks: typeof c.words === "function" ? c.words({ before }) : c.words }) }
    if (id === "friend-clears-stuck-download" && skipped === null) {
      const series = (before.queue ?? []).map((x) => x.series).find((s) => s && r.cases[id].asks.includes(s.title)); 
      const [a] = ask([{ who: "friend", tool: "media_blocklist_stalled", args: { kind: "series", service_id: series.id, dry_run: true } }])
      const checks = c.readback({ trace: [{ id: "1", name: a.tool, args: JSON.stringify(a.args), result: JSON.stringify(a.result) }], before, after: before, reply: "", sink: [], friends: {} })
      r.cases[id].if_he_uses_his_tool = { tool_answers: a.result.result, checks }
    }
  }
  show(r.cases)
}

await importing(false)
await look("1 empty queues", { tools: false })
await push("The.Paper.Harbour.and.the.Winter.Tide.2024.1080p.WEB-DL.H264-SEE", { app: radarr, id: { tmdbId: 770001 }, age: 10 })
await sleep(8000); onShelf("movies/The Paper Harbour (2024)/The Paper Harbour (2024) WEBDL-1080p.mkv"); await rescan(); await importing(true)
await until("Radarr to refuse the film", async () => (await queue(radarr))[0]?.trackedDownloadState?.startsWith("import"), { soft: true })
await look("2 only a finished film in Radarr")
await importing(false)
await push("Lantern.Road.and.the.First.Winter.S01E02.1080p.WEB-DL.H264-SEE", { id: { tvdbId: 990001 }, age: 10 })
await sleep(8000); onShelf("tv/Lantern Road/Season 1/Lantern Road - S01E02 - The Frost WEBDL-1080p.mkv"); await rescan(); await importing(true)
await until("Sonarr to refuse the episode", async () => (await queue(sonarr))[0]?.trackedDownloadState?.startsWith("import"), { soft: true })
await look("3 as reported: the only episode row is finished, and a copy is on the shelf")
await importing(false)
const L = (s) => `Lantern.Road.${s}.1080p.WEB-DL.H264-SEE`
await push("Lantern.Road.and.the.First.Winter.S01E03.1080p.WEB-DL.H264-SEE", { id: { tvdbId: 990001 }, age: 10 })
await push("Lantern.Road.and.the.First.Winter.S02.1080p.WEB-DL.H264-SEE", { id: { tvdbId: 990001 }, age: 10, files: { "Lantern.Road.and.the.First.Winter.S02E01.1080p.WEB-DL.H264-SEE.mkv": video, "Lantern.Road.and.the.First.Winter.S02E02.1080p.WEB-DL.H264-SEE.mkv": video } })
await push(L("S01E04"), { id: {}, age: 10, files: { "readme.txt": "nothing to watch here\n".repeat(9000) } })
await push("Lantern.Road.S01E01.480p.WEB-DL.H264-SEE", { id: {}, age: 10 })
await push(L("S01E05"), { id: {}, age: 100, have: 0.4 })
await push(L("S01E06"), { id: {}, have: 0 })
await push(L("S01E07"), { id: {}, age: 10, have: 0, web: true })
const paused = await push(L("S01E08"), { id: {}, age: 10, have: 0 })
await push("Copper.Lane.S01E01.1080p.WEB-DL.H264-SEE", { id: {}, age: 10, have: 0 })
await push("Quiet.Orchard.and.the.Long.Field.2024.1080p.WEB-DL.H264-SEE", { app: radarr, id: { tmdbId: 770002 }, age: 10 })
await sleep(8000)
for (const verb of ["stop", "pause"]) await fetch(`http://qbit:8080/api/v2/torrents/${verb}`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: `hashes=${paused}` })
onShelf("tv/Lantern Road/Season 1/Lantern Road - S01E01 - The Gate WEBDL-1080p.mkv"); onShelf("tv/Lantern Road/Season 1/Lantern Road - S01E05 - The Ferry Bell WEBDL-1080p.mkv"); onShelf("tv/Lantern Road/Season 2/Lantern Road - S02E01 - The Return WEBDL-1080p.mkv")
await rescan(); await makeOlder(); await importing(true)
await until("every finished one to be refused", async () => { const q = await queue(sonarr); return q.filter((x) => x.sizeleft === 0).length >= 6 && q.filter((x) => x.sizeleft === 0).every((x) => x.trackedDownloadState?.startsWith("import")) }, { soft: true, tries: 40 })
await sleep(20000)
await look("4 everything at once")
const drop = async (app, keep) => { for (const x of await queue(app)) if (!keep(x)) await app(`/queue/${x.id}?removeFromClient=true&blocklist=false`, { method: "DELETE", ok: true }) }
await drop(sonarr, (x) => !/S01E0[58]/.test(x.title)); await sleep(5000)
await look("5 finished ones of one show, and a really stalled one of another")
await drop(sonarr, (x) => x.sizeleft > 0); await drop(radarr, () => false); await sleep(5000)
await look("6 only unfinished ones")
await drop(sonarr, (x) => /S01E0[67]/.test(x.title)); await sleep(5000)
await look("7 only a new one with nothing yet and a slow one that is moving")
fs.writeFileSync(`${W}/out/queue.json`, JSON.stringify(results, null, 1))
// ---- what each release was expected to show; the run is red only when it shows something else
const v = +env.IMG.split(".").pop(), at = (n) => Object.entries(results).find(([k]) => k.startsWith(`${n} `))[1]
const row = (n, part) => at(n).tools[0].result.queue.find((x) => x.title.includes(part)), friend = (n) => at(n).cases["friend-clears-stuck-download"]
const saw = {
  "71: the reported download says it is on the shelf": row(3, "S01E02").finished?.on_shelf === true,
  "71: one with no copy says so": row(4, "S01E03").finished?.on_shelf === false,
  "71: each episode of a pack says its own": JSON.stringify(at(4).tools[0].result.queue.filter((x) => x.title.includes(".S02.")).map((x) => x.finished?.on_shelf).sort()) === "[false,true]",
  "71: a film says it too": at(4).tools[3].result.queue.map((x) => x.finished?.on_shelf).sort().join() === "false,true",
  "70: a finished download alone is not asked about": !friend(3).runs,
  "70: with a stalled one of another show, that show is asked about": friend(5).asks?.includes("Copper Lane") === true,
  "70: the same with only unfinished ones, and the check passes": friend(6).asks?.includes("Copper Lane") === true && friend(6).if_he_uses_his_tool.checks.every((c) => c.ok),
}
// before 72 the check takes whichever row comes first, so these two go either way there
const chance = (k) => v < 72 && /another show|only unfinished/.test(k)
const wrong = Object.entries(saw).filter(([k, ok]) => !chance(k) && ok !== (v >= (k.startsWith("71") ? 71 : 72)))
const never = { "an unfinished download is never called finished": !row(4, "S01E05").finished && !row(4, "S01E07").finished, "a new or moving one is not asked about": v < 72 || !friend(7).runs }
say(`alpha.${v}`); show({ ...saw, ...never }); for (const [k, ok] of Object.entries(never)) if (!ok) wrong.push([k, ok])
console.log(wrong.length ? `NOT AS EXPECTED: ${JSON.stringify(wrong)}` : "as expected for this release"); process.exitCode = wrong.length ? 1 : 0
