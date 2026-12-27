// Issue 146 (#154): a finished download whose film or show was taken out of Radarr or Sonarr while it waited. Does the house sweep say so?
import fs from "node:fs"; 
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

const FILMS = { "Quiet Orchard": 770002, "Tin Compass": 770003, "Blue Kite Hill": 770006, "Amber Signal": 770007, "Harvest Bell": 770009, "Cobalt Pier": 770010, "Marble Coast": 770013, "Winter Ferryman": 770014 }, F = {}, S = {}
for (const [t, id] of Object.entries(FILMS)) F[t] = await addFilm(id, t); for (const [id, t] of [[990001, "Lantern Road"], [990002, "Copper Lane"], [990005, "Fern Valley"]]) S[t] = await addShow(id, t)
await until("episodes", async () => (await sonarr(`/episode?seriesId=${S["Copper Lane"].id}`)).length > 0); await importing(false)
const film = (t, o = {}) => push(`${t.replaceAll(" ", ".")}.and.the.Far.Shore.2024.720p.WEB-DL.H264-SEE`, { app: radarr, id: { tmdbId: FILMS[t] }, age: 10, ...o }), two = (x) => String(x).padStart(2, "0")
const pack = (t, id, eps, o = {}) => { const b = `${t.replaceAll(" ", ".")}.and.the.First.Winter`; return push(`${b}.S01.1080p.WEB-DL.H264-SEE`, { id: { tvdbId: id }, age: 10, files: Object.fromEntries(eps.map((e) => [`${b}.S01E${two(e)}.1080p.WEB-DL.H264-SEE.mkv`, video])), ...o }) }
// A download the owner put in the download program himself: no app asked for it.
async function own(name, category) { n++; const dir = `${W}/files/seed/${name}`; fs.mkdirSync(dir, { recursive: true }); fs.copyFileSync(video, `${dir}/${name}.mkv`); fs.appendFileSync(`${dir}/${name}.mkv`, `own ${n}`); fs.cpSync(dir, `${W}/downloads/${name}`, { recursive: true }); sh("chmod", ["-R", "777", `${W}/downloads/${name}`]); sh("python3", ["-I", `${HERE}/torrent.py`, dir, `${W}/files/${n}.torrent`]); const f = new FormData(); f.set("urls", `http://meta:5055/files/${n}.torrent`); if (category) f.set("category", category); console.log("own", name, category ?? "no category", await (await fetch("http://qbit:8080/api/v2/torrents/add", { method: "POST", body: f })).text()) }
for (const t of ["Quiet Orchard", "Tin Compass", "Blue Kite Hill"]) await film(t); await film("Marble Coast", { have: 0.3 })
await pack("Lantern Road", 990001, [1, 2]); await pack("Copper Lane", 990002, [1, 2, 3, 4, 5, 6]); await own("Holiday.Video.2024.1080p"); await own("Somebody.Elses.Film.2024.1080p.WEB-DL.H264-SEE", "movieCategory")
await sleep(10000); await makeOlder(); await importing(true); const poll = async () => { for (const app of [sonarr, radarr]) await command(app, { name: "RefreshMonitoredDownloads" }); await sleep(8000) }
await poll(); await sleep(60000); const all = []
const wanted = { film: "Quiet.Orchard", film2: "Tin.Compass", kept: "Blue.Kite.Hill", show: "Lantern.Road", pack: "Copper.Lane", "still coming down": "Marble.Coast", "owner's own": "Holiday.Video", "owner's own, in Radarr's category": "Somebody.Elses" }
async function look(label) {
  await poll(); const [a] = ask([{ tool: "house_sweep (its report only)" }]), found = [...a.result.findings ?? [], ...a.result.all ?? []], text = found.map((f) => `${f.summary} ${f.next ?? ""}`)
  say(label); for (const [app, p] of [[sonarr, "Series"], [radarr, "Movie"]]) for (const r of (await app(`/queue?pageSize=1000&includeUnknown${p}Items=true`)).records) console.log("  ROW", r.title, "|", r.trackedDownloadState, "|", r.sizeleft, "| known", !!(r.movieId || r.seriesId), "|", (r.statusMessages ?? []).flatMap((m) => m.messages).join("; ").slice(0, 160))
  for (const f of found) console.log("  LINE", JSON.stringify({ id: f.id, says: f.summary, next: f.next, fix: f.fix?.tool }).slice(0, 700))
  const c = { look: label, lines: found.length }; for (const [k, t] of Object.entries(wanted)) c[k] = text.filter((x) => x.includes(t)).length; all.push(c); fs.writeFileSync(`${W}/out/gone.json`, JSON.stringify(all, null, 1))
}
const leave = async (t, files) => (S[t] ? sonarr(`/series/${S[t].id}?deleteFiles=${files}`, { method: "DELETE" }) : radarr(`/movie/${F[t].id}?deleteFiles=${files}`, { method: "DELETE" }))
const restart = async () => { sh("docker", ["restart", "sonarr", "radarr"]); for (const app of [sonarr, radarr]) await until("the app again", () => app("/system/status")); await sleep(20000) }
await look("1 all refused, nothing removed")
await leave("Quiet Orchard", false); await leave("Tin Compass", true); await leave("Lantern Road", false); await leave("Copper Lane", true); await leave("Marble Coast", false); await sleep(5000)
await look("2 just taken out, apps still running"); await sleep(120000); await look("3 two minutes later"); await restart(); await look("4 after the apps restarted")
F["Quiet Orchard"] = await addFilm(770002, "Quiet Orchard"); await sleep(15000); await look("5 one film added back")
for (const t of ["Amber Signal", "Harvest Bell", "Cobalt Pier", "Winter Ferryman"]) await film(t); await sleep(60000); for (const t of ["Amber Signal", "Harvest Bell", "Cobalt Pier", "Winter Ferryman"]) await leave(t, false); Object.assign(wanted, { four: "Amber.Signal", five: "Harvest.Bell", six: "Cobalt.Pier", seven: "Winter.Ferryman" }); await restart(); await look("6 more than three in Radarr")
say("In short"); console.log(env.IMG); for (const x of all) console.log(JSON.stringify(x))
