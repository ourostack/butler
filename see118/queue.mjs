// Issue 115 (from the setup for 71 and 70): real Sonarr, Radarr and qBittorrent, with downloads in every state, read by the Butler's tools and by the release check.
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


const facts = []
async function look(label) {
  for (const app of [sonarr, radarr]) await command(app, { name: "RefreshMonitoredDownloads" })
  await sleep(4000)
  const films = await radarr("/movie"), episodes = [...await sonarr(`/episode?seriesId=${lantern.id}`), ...await sonarr(`/episode?seriesId=${copper.id}`)] // the library itself: the queue's own word goes stale
  const q = { sonarr: await queue(sonarr), radarr: await queue(radarr) }
  say(`${label}: what Sonarr and Radarr say`); console.log([...brief(q.sonarr), "--- Radarr", ...brief(q.radarr)].join("\n"))
  const [one, two] = ask([{ tool: "house_sweep (its report only)" }, { tool: "house_sweep (its report only)" }]).map((x) => x.result)
  results[label] = { q, one, two }
  say(`${label}: his house sweep`); show(one); console.log("asked twice, the same report:", JSON.stringify(one) === JSON.stringify(two))
  for (const app of ["sonarr", "radarr"]) for (const r of q[app]) {
    const f = one.findings.filter((x) => x.id.endsWith(`:${app}:${r.id}`)), text = f.map((x) => x.summary).join(" // ")
    const reasons = (r.statusMessages ?? []).flatMap((m) => m.messages), shelf = app === "sonarr" ? episodes.find((x) => x.id === r.episodeId)?.hasFile : films.find((x) => x.id === r.movieId)?.hasFile
    const offer = f.map((x) => x.fix).filter(Boolean); let dry
    if (r.sizeleft === 0 && offer.length) dry = ask(offer.map((o) => ({ who: "family", tool: o.tool, args: { ...(o.args ?? {}), dry_run: true } }))).map((x) => x.result)
    facts.push({ look: label[0], app, download: r.title, state: `${r.status}/${r.trackedDownloadState}/${r.trackedDownloadStatus}`, left: r.sizeleft, app_says_on_shelf: shelf, rows: f.length, group: f.map((x) => x.id.split(":")[0]).join(), next: f.map((x) => x.next).join(), called_stuck: /stuck at/.test(text), gives_apps_reason: reasons.length ? reasons.every((m) => text.includes(m.slice(0, 40))) : "app gave none", only_its_name: new RegExp(`\\): ${r.title}$`).test(text), offers: offer.map((o) => o.tool).join(), says: text, dry })
  }
}
await importing(false)
const L = (x) => `Lantern.Road.${x}.WEB-DL.H264-SEE`, notes = { "readme.txt": "nothing to watch here\n".repeat(9000) }
const tin = await addFilm(770003, "Tin Compass"), kite = await addFilm(770006, "Blue Kite Hill")
// the shelf first, so that a finished copy is refused and not taken
onShelf("tv/Lantern Road/Season 1/Lantern Road - S01E01 - The Gate WEBDL-1080p.mkv"); onShelf("tv/Lantern Road/Season 1/Lantern Road - S01E02 - The Frost WEBDL-1080p.mkv"); onShelf("tv/Lantern Road/Season 2/Lantern Road - S02E01 - The Return WEBDL-1080p.mkv")
onShelf("movies/The Paper Harbour (2024)/The Paper Harbour (2024) WEBDL-1080p.mkv"); onShelf("movies/Tin Compass (2024)/Tin Compass (2024) WEBDL-1080p.mkv")
// Sonarr can put its own size limits back just after it starts, so set them until they hold
for (const app of [sonarr, radarr]) await until("no size limits", async () => { const d = await app("/qualitydefinition"); if (d.every((x) => !x.minSize)) { await sleep(5000); return (await app("/qualitydefinition")).every((x) => !x.minSize) } await app("/qualitydefinition/update", { method: "PUT", body: d.map((x) => ({ ...x, minSize: 0 })) }); return false }, { tries: 20 })
// grabbed before Sonarr and Radarr know about those copies, as at home when a second copy is already on its way
await push(L("S01E01.480p"), { id: {}, age: 10 })
await push(L("S01E04.1080p"), { id: {}, age: 10, files: notes })
await push("Lantern.Road.and.the.First.Winter.S01E02.1080p.WEB-DL.H264-SEE", { id: { tvdbId: 990001 }, age: 10 })
await push("Lantern.Road.and.the.First.Winter.S01E03.1080p.WEB-DL.H264-SEE", { id: { tvdbId: 990001 }, age: 10 })
await push("Lantern.Road.and.the.First.Winter.S02.1080p.WEB-DL.H264-SEE", { id: { tvdbId: 990001 }, age: 10, files: { "Lantern.Road.and.the.First.Winter.S02E01.1080p.WEB-DL.H264-SEE.mkv": video, "Lantern.Road.and.the.First.Winter.S02E02.1080p.WEB-DL.H264-SEE.mkv": video } })
await push("Tin.Compass.2024.480p.WEB-DL.H264-SEE", { app: radarr, id: { tmdbId: 770003 }, age: 10 })
await push("Blue.Kite.Hill.2024.1080p.WEB-DL.H264-SEE", { app: radarr, id: { tmdbId: 770006 }, age: 10, files: notes })
await push("The.Paper.Harbour.and.the.Winter.Tide.2024.1080p.WEB-DL.H264-SEE", { app: radarr, id: { tmdbId: 770001 }, age: 10 })
await push("Quiet.Orchard.and.the.Long.Field.2024.1080p.WEB-DL.H264-SEE", { app: radarr, id: { tmdbId: 770002 }, age: 10 })
await push("Copper.Lane.S01E01.1080p.WEB-DL.H264-SEE", { id: {}, age: 10, have: 0 })
await push(L("S01E05.1080p"), { id: {}, age: 100, have: 0.4 })
await push(L("S01E07.1080p"), { id: {}, age: 10, have: 0, web: true })
const paused = await push(L("S01E08.1080p"), { id: {}, age: 10, have: 0 })
await sleep(10000)
for (const verb of ["stop", "pause"]) await fetch(`http://qbit:8080/api/v2/torrents/${verb}`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: `hashes=${paused}` })
await rescan(); await command(radarr, { name: "RescanMovie", movieId: tin.id }); await makeOlder()
await look("1 finished, and waiting its turn: importing is switched off")
await importing(true)
const refused = async (app, n) => { const q = (await queue(app)).filter((x) => x.sizeleft === 0); return q.length >= n && q.every((x) => x.trackedDownloadStatus === "warning") }
await until("Sonarr to refuse them", () => refused(sonarr, 6), { soft: true, tries: 40 }); await until("Radarr to refuse them", () => refused(radarr, 4), { soft: true, tries: 40 })
await sleep(20000)
await look("2 every kind at once")
// a copy arrives another way while the refused one waits, with no restart in between; then one is taken away again
onShelf("tv/Lantern Road/Season 1/Lantern Road - S01E03 - The Well WEBDL-1080p.mkv"); onShelf("movies/Quiet Orchard (2024)/Quiet Orchard (2024) WEBDL-1080p.mkv"); fs.rmSync(`${W}/media/movies/The Paper Harbour (2024)/The Paper Harbour (2024) WEBDL-1080p.mkv`); fs.rmSync(`${W}/media/tv/Lantern Road/Season 1/Lantern Road - S01E02 - The Frost WEBDL-1080p.mkv`)
await rescan(); await command(radarr, { name: "RescanMovie", movieId: orchard.id }); await sleep(5000)
await look("4 a copy came, and another went, while they waited")
const truth = { orchard: (await radarr(`/movie/${orchard.id}`)).hasFile, harbour: (await radarr(`/movie/${harbour.id}`)).hasFile, episodes: Object.fromEntries((await sonarr(`/episode?seriesId=${lantern.id}`)).map((e) => [`S${e.seasonNumber}E${e.episodeNumber}`, e.hasFile])) }
for (const x of await queue(radarr)) console.log("STALE?", x.title, "queue says movieFileId", x.movie?.movieFileId); const qe = (await sonarr("/queue?pageSize=200&includeEpisode=true")).records
for (const x of qe) console.log("STALE?", x.title, `S${x.episode?.seasonNumber}E${x.episode?.episodeNumber}`, "queue's episode.hasFile", x.episode?.hasFile, "episodeHasFile", x.episodeHasFile); console.log("STALE? the truth", JSON.stringify(truth))
for (const x of await queue(sonarr)) if (!/S01E0[14]/.test(x.title)) await sonarr(`/queue/${x.id}?removeFromClient=true&blocklist=false`, { method: "DELETE", ok: true })
for (const x of await queue(radarr)) if (!/Tin|Kite/.test(x.title)) await radarr(`/queue/${x.id}?removeFromClient=true&blocklist=false`, { method: "DELETE", ok: true })
await sleep(5000)
await look("3 only the ones as reported, and the same two as films")
fs.writeFileSync(`${W}/out/queue.json`, JSON.stringify({ results, facts }, null, 1))
say("In short"); console.log(env.IMG); for (const f of facts) console.log(JSON.stringify(f))
const done = facts.filter((f) => f.left === 0 && f.look !== "1")
console.log("COUNTS finished downloads", done.length, "| called stuck", done.filter((f) => f.called_stuck).length, "| app's reason given", done.filter((f) => f.gives_apps_reason === true).length, "| only its own name as the reason", done.filter((f) => f.only_its_name).length, "| offered a replacement", done.filter((f) => f.offers.includes("fill_missing")).length, "| on the shelf", done.filter((f) => f.app_says_on_shelf).length)
