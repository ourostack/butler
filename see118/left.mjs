// Issue 146; setup lines as in pack.mjs.
import fs from "node:fs"; 
import { ask, useImage, addFilm, addShow, command, env, HERE, http, radarr, say, setupArr, sh, show, sleep, sonarr, until, W } from "./lib.mjs"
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
// Issue 146: finished downloads whose film or show has left Radarr or Sonarr, next to an owner's own download that isn't theirs.
const CHANGED = process.env.CHANGED, RELEASED = env.IMG
const all = async () => [...(await sonarr("/queue?pageSize=1000&includeUnknownSeriesItems=true")).records.map((r) => ({ ...r, app: "sonarr" })), ...(await radarr("/queue?pageSize=1000&includeUnknownMovieItems=true")).records.map((r) => ({ ...r, app: "radarr" }))]
const plain = async () => [...(await sonarr("/queue?pageSize=1000")).records, ...(await radarr("/queue?pageSize=1000")).records]
const tin = await addFilm(770003, "Tin Compass"), kite = await addFilm(770006, "Blue Kite Hill"), fern = await addShow(990005, "Fern Valley"), slate = await addShow(990004, "Slate Harbor")
await until("episodes", async () => (await sonarr(`/episode?seriesId=${slate.id}`)).length === 3 && (await sonarr(`/episode?seriesId=${fern.id}`)).length === 2)
for (const app of [sonarr, radarr]) await until("no size limits", async () => { const d = await app("/qualitydefinition"); if (d.every((x) => !x.minSize)) { await sleep(5000); return (await app("/qualitydefinition")).every((x) => !x.minSize) } await app("/qualitydefinition/update", { method: "PUT", body: d.map((x) => ({ ...x, minSize: 0 })) }); return false }, { tries: 20 })
// 1. Imported while its film was there, and still seeding when the film goes.
await importing(true)
const K = "Blue.Kite.Hill.2024.1080p.WEB-DL.H264-SEE"; await push(K, { app: radarr, id: { tmdbId: 770006 } })
await until("the import", async () => { await command(radarr, { name: "RefreshMonitoredDownloads" }); return (await radarr(`/movie/${kite.id}`)).hasFile }, { soft: true, tries: 40 })
await importing(false)
// 2. Finished and waiting when the film or show goes.   3. Still coming down when it goes.   4. Its film stays.
const E = (t, s, e) => `${t}.S0${s}E0${e}.1080p.WEB-DL.H264-SEE`, clip = (names) => Object.fromEntries(names.map((x) => [`${x}.mkv`, video]))
await push("Quiet.Orchard.2024.1080p.WEB-DL.H264-SEE", { app: radarr, id: { tmdbId: 770002 } })
await push("Tin.Compass.2024.1080p.WEB-DL.H264-SEE", { app: radarr, id: { tmdbId: 770003 }, have: 0.3 })
await push("The.Paper.Harbour.and.the.Winter.Tide.2024.1080p.WEB-DL.H264-SEE", { app: radarr, id: { tmdbId: 770001 } })
const bell = await addFilm(770009, "Harvest Bell"), pier = await addFilm(770010, "Cobalt Pier")
for (const [t, id] of [["Harvest.Bell", 770009], ["Cobalt.Pier", 770010]]) await push(`${t}.and.the.Far.Shore.2024.1080p.WEB-DL.H264-SEE`, { app: radarr, id: { tmdbId: id } })
await push("Slate.Harbor.S01.1080p.WEB-DL.H264-SEE", { id: { tvdbId: 990004 }, files: clip([1, 2, 3].map((e) => E("Slate.Harbor", 1, e))) })
await push(E("Fern.Valley", 1, 1), { id: { tvdbId: 990005 } })
// 5. The owner's own: put into the same download program by hand, with no category. One of them is even named like a film.
async function own(name) {
  n++; const dir = `${W}/files/seed/${name}`; fs.mkdirSync(dir, { recursive: true }); fs.copyFileSync(video, `${dir}/${name}.mkv`); fs.appendFileSync(`${dir}/${name}.mkv`, `own ${n}`)
  sh("python3", ["-I", `${HERE}/torrent.py`, dir, `${W}/files/${n}.torrent`]); fs.mkdirSync(`${W}/downloads/${name}`, { recursive: true }); fs.copyFileSync(`${dir}/${name}.mkv`, `${W}/downloads/${name}/${name}.mkv`); sh("chmod", ["-R", "777", `${W}/downloads/${name}`])
  console.log("own", name, sh("curl", ["-sS", "-F", `torrents=@${W}/files/${n}.torrent`, "-F", "savepath=/downloads", "http://qbit:8080/api/v2/torrents/add"]))
}
await own("holiday-video"); await own("Some.Other.Film.2023.1080p.WEB-DL.H264-OWN")
const finished = async () => (await http("http://qbit:8080/api/v2/torrents/info")).map((t) => `${t.name} | category "${t.category}" | ${t.state} ${Math.round(t.progress * 100)}%`)
await until("the downloads", async () => (await http("http://qbit:8080/api/v2/torrents/info")).filter((t) => t.progress === 1).length >= 9, { soft: true, tries: 40 })
console.log((await finished()).join("\n"))
await importing(true); await sleep(5000)
const facts = {}
async function look(label) {
  for (const app of [sonarr, radarr]) await command(app, { name: "RefreshMonitoredDownloads" }); await sleep(5000)
  const rows = await all(), usual = new Set((await plain()).map((r) => r.id))
  say(`${label}: ${rows.length} rows, ${usual.size} of them without asking for unknown ones`)
  for (const r of rows) console.log("  ROW", JSON.stringify({ app: r.app, title: r.title, film: r.movieId, show: r.seriesId, state: `${r.status}/${r.trackedDownloadState}/${r.trackedDownloadStatus}`, left: r.sizeleft, usual: usual.has(r.id), why: (r.statusMessages ?? []).flatMap((m) => [m.title, ...m.messages]) }))
  for (const [who, image] of [["released", RELEASED], ["changed", CHANGED]]) {
    useImage(image); const [a, b] = ask([{ tool: "house_sweep (its report only)" }, { tool: "house_sweep (its report only)" }]).map((x) => [...x.result.findings ?? [], ...x.result.all ?? []])
    console.log(` ${who}: ${a.length} lines, asked twice the same: ${JSON.stringify(a) === JSON.stringify(b)}`)
    for (const f of a) console.log("  LINE", JSON.stringify({ id: f.id, says: f.summary, next: f.next, fix: f.fix }))
    facts[`${label} | ${who}`] = Object.fromEntries([...new Set(rows.map((r) => r.title))].map((t) => [t, a.filter((f) => (f.summary ?? "").includes(t)).length]))
  }
  fs.writeFileSync(`${W}/out/left.json`, JSON.stringify(facts, null, 1))
}
await look("1 before anything leaves")
await radarr(`/movie/${orchard.id}?deleteFiles=false`, { method: "DELETE" }); await radarr(`/movie/${tin.id}?deleteFiles=false`, { method: "DELETE" }); await radarr(`/movie/${kite.id}?deleteFiles=false`, { method: "DELETE" })
await sonarr(`/series/${slate.id}?deleteFiles=false`, { method: "DELETE" }); await sonarr(`/series/${fern.id}?deleteFiles=false`, { method: "DELETE" }); await sleep(8000)
await look("2 three films and two shows gone")
for (const a of ["sonarr", "radarr"]) sh("docker", ["restart", a]); for (const app of [sonarr, radarr]) await until("the app again", () => app("/system/status")); await sleep(20000)
await look("3 after both apps restart")
for (const f of [harbour, bell, pier]) await radarr(`/movie/${f.id}?deleteFiles=false`, { method: "DELETE" }); sh("docker", ["restart", "radarr"]); await until("the app again", () => radarr("/system/status")); await sleep(20000)
await look("4 five finished films gone from Radarr")
say("In short: lines naming each download"); for (const [k, v] of Object.entries(facts)) console.log(k, JSON.stringify(v))
