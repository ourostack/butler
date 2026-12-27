// Issues 124 and 123: refused season packs in real Sonarr, and a real Jellyfin that answers late.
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
const out = {}, LONG = +(process.env.LONG || 110)
const add = { slate: [990004, "Slate Harbor"], fern: [990005, "Fern Valley"], meadow: [990006, "Long Meadow"], birch: [990007, "Birch Point"], bells: [990008, "Twin Bells"] }, S = { lantern, copper }
for (const [k, [id, t]] of Object.entries(add)) S[k] = await addShow(id, t)
await until("all episodes", async () => (await sonarr(`/episode?seriesId=${S.meadow.id}`)).length === LONG && (await sonarr(`/episode?seriesId=${S.bells.id}`)).length === 2)
await importing(false)
const two = (x) => String(x).padStart(2, "0")
const shelf = (t, s, list) => { for (const e of list) onShelf(`tv/${t}/Season ${s}/${t} - S${two(s)}E${two(e)} - x WEBDL-1080p.mkv`) }
const range = (n) => Array.from({ length: n }, (_, i) => i + 1)
shelf("Lantern Road", 2, [1]); shelf("Copper Lane", 1, [2]); shelf("Slate Harbor", 1, [1, 2, 3]); shelf("Long Meadow", 1, range(LONG - 1)); shelf("Birch Point", 1, [1]); shelf("Twin Bells", 1, [1])
for (const app of [sonarr, radarr]) await until("no size limits", async () => { const d = await app("/qualitydefinition"); if (d.every((x) => !x.minSize)) { await sleep(5000); return (await app("/qualitydefinition")).every((x) => !x.minSize) } await app("/qualitydefinition/update", { method: "PUT", body: d.map((x) => ({ ...x, minSize: 0 })) }); return false }, { tries: 20 })
const pack = (title, extra, s, eps, tvdbId, clip = video) => { const b = `${title.replaceAll(" ", ".")}${extra}`; return push(`${b}.S${two(s)}.1080p.WEB-DL.H264-SEE`, { id: tvdbId ? { tvdbId } : {}, files: Object.fromEntries(eps.map((e) => [`${b}.S${two(s)}E${two(e)}.1080p.WEB-DL.H264-SEE.mkv`, clip])) }) }
const X = ".and.the.First.Winter"
await pack("Long Meadow", X, 1, range(LONG), 990006, shelfClip)
await pack("Lantern Road", X, 2, [1, 2], 990001)
await pack("Copper Lane", X, 1, [1, 2, 3, 4], 990002)
await pack("Slate Harbor", X, 1, [1, 2, 3], 990004)
await pack("Fern Valley", X, 1, [1, 2], 990005)
await push("Birch.Point.S01.480p.WEB-DL.H264-SEE", { id: {}, files: Object.fromEntries([1, 2].map((e) => [`Birch.Point.S01E0${e}.480p.WEB-DL.H264-SEE.mkv`, video])) })
await push(`Twin.Bells${X}.S01E01E02.1080p.WEB-DL.H264-SEE`, { id: { tvdbId: 990008 } })
await sleep(10000)
for (const s of Object.values(S)) await command(sonarr, { name: "RescanSeries", seriesId: s.id })
await importing(true); await command(sonarr, { name: "RefreshMonitoredDownloads" })
await until("Sonarr to refuse them", async () => { const q = (await sonarr("/queue?pageSize=1000")).records; return new Set(q.map((x) => x.downloadId)).size >= 6 && q.every((x) => x.sizeleft === 0 && x.trackedDownloadStatus === "warning") }, { soft: true, tries: 50 })
await sleep(15000)
const rows = (await sonarr("/queue?pageSize=1000&includeEpisode=true")).records
say("the queue in Sonarr:", rows.length, "rows"); const packs = {}
const names = Object.fromEntries(Object.values(S).map((s) => [s.id, s.title]))
const now = {}; for (const s of Object.values(S)) now[s.title] = Object.fromEntries((await sonarr(`/episode?seriesId=${s.id}`)).map((e) => [`S${two(e.seasonNumber)}E${two(e.episodeNumber)}`, e.hasFile]))
rows.forEach((r, i) => { const p = packs[r.title] ??= { show: names[r.seriesId], rows: 0, first_row: i + 1, state: `${r.trackedDownloadState}/${r.trackedDownloadStatus}`, missing: [], on_shelf: 0, why: (r.statusMessages ?? []).flatMap((m) => m.messages)[0] }; const c = `S${two(r.episode.seasonNumber)}E${two(r.episode.episodeNumber)}`; p.rows++; if (now[p.show][c]) p.on_shelf++; else p.missing.push(c) })
out.packs = packs; out.shelf = now; show(packs)
const timed = (who, tool, args) => { const t = Date.now(), [r] = ask([{ who, tool, args }]); return { tool, args, ms: r.ms ?? Date.now() - t, result: r.result } }
fs.writeFileSync(`${W}/files/asked.json`, JSON.stringify(Object.fromEntries([...Object.values(S).map((s) => [`tv/${s.tvdbId - 990000 + 880000}`, s.id]), ["movie/770001", harbour.id]])))
const kept = []; out.pack_answers = kept
for (const [k, s] of Object.entries(S)) {
  const tmdb_id = { lantern: 880001, copper: 880002, slate: 880004, fern: 880005, meadow: 880006, birch: 880007, bells: 880008 }[k]
  for (const [tool, args] of [["media_diagnose_and_fix", { title: s.title, dry_run: true }], ["media_request_status", { title: s.title }], ["media_request_status", { tmdb_id }], ["media_queue", { kind: "series", title: s.title }]]) kept.push({ show: s.title, ...timed("family", tool, args) })
}
kept.push({ show: "(all)", ...timed("family", "media_queue", { kind: "series" }) }); kept.push({ show: "(all)", ...timed("self", "house_sweep (its report only)", {}) })
for (const a of kept) { say(a.show, a.tool, JSON.stringify(a.args), `${a.ms} ms`); console.log(JSON.stringify(a.result).slice(0, 2500)) }
fs.writeFileSync(`${W}/out/pack.json`, JSON.stringify(out, null, 1))

if (process.env.PACKS_ONLY) process.exit(0)
// ---- 123: a real Jellyfin behind something that makes it late
const J = "http://jellyfin:8096", A = (t) => ({ Authorization: `MediaBrowser Client="see", Device="see", DeviceId="see", Version="1"${t ? `, Token="${t}"` : ""}` })
fs.mkdirSync(`${W}/media/movies/Old Kiln (2020)`, { recursive: true }); fs.copyFileSync(shelfClip, `${W}/media/movies/Old Kiln (2020)/Old Kiln (2020).mkv`); onShelf("movies/The Paper Harbour (2024)/The Paper Harbour (2024) WEBDL-1080p.mkv")
await command(radarr, { name: "RescanMovie", movieId: harbour.id })
await until("Jellyfin", () => http(`${J}/Startup/Configuration`, { headers: A() }), { tries: 60 })
await http(`${J}/Startup/Configuration`, { method: "POST", body: { UICulture: "en-US", MetadataCountryCode: "US", PreferredMetadataLanguage: "en" }, headers: A() })
await http(`${J}/Startup/User`, { headers: A() }); await http(`${J}/Startup/User`, { method: "POST", body: { Name: "see", Password: "see" }, headers: A() }); await http(`${J}/Startup/Complete`, { method: "POST", headers: A() })
const login = await http(`${J}/Users/AuthenticateByName`, { method: "POST", body: { Username: "see", Pw: "see" }, headers: A() }), T = A(login.AccessToken)
await http(`${J}/Auth/Keys?app=see`, { method: "POST", headers: T }); const key = (await http(`${J}/Auth/Keys`, { headers: T })).Items[0].AccessToken
const cred = `${W}/bundle/mcp/media-credentials.json`; fs.writeFileSync(cred, JSON.stringify({ ...JSON.parse(fs.readFileSync(cred, "utf8")), jellyfin: { url: "http://late:8096", apiKey: key } }))
for (const [n, t, p] of [["TV", "tvshows", "/media/tv"], ["Films", "movies", "/media/movies"]]) await http(`${J}/Library/VirtualFolders?name=${n}&collectionType=${t}&paths=${encodeURIComponent(p)}&refreshLibrary=true`, { method: "POST", body: { LibraryOptions: { EnableInternetProviders: false, TypeOptions: [], PathInfos: [{ Path: p }] } }, headers: T })
await until("Jellyfin to know the films", async () => (await http(`${J}/Items?userId=${login.User.Id}&recursive=true&includeItemTypes=Movie`, { headers: T })).Items.length >= 2, { tries: 60, soft: true })
await until("Jellyfin to know a show", async () => (await http(`${J}/Items?userId=${login.User.Id}&recursive=true&includeItemTypes=Series`, { headers: T })).Items.length >= 5, { tries: 60, soft: true })
const mode = (m) => fs.writeFileSync(`${W}/files/late.txt`, m); mode("0")
sh("docker", ["run", "-d", "--name", "late", "--network", "see", "-v", `${W}/files:/files:ro`, "-v", `${HERE}:/see118:ro`, "node:22-bookworm-slim", "node", "/see118/late.mjs"]); await sleep(4000)
const calls = [
  ["media_request_status", { title: "Slate Harbor" }], ["media_request_status", { tmdb_id: 880004 }], ["media_request_status", { title: "The Paper Harbour" }],
  ["media_search", { query: "Slate Harbor" }], ["media_play_or_resolve", { title: "Slate Harbor" }], ["media_diagnose_and_fix", { title: "Fern Valley", dry_run: true }], ["media_queue", { kind: "series", title: "Fern Valley" }], ["media_search_now", { kind: "series", title: "Slate Harbor" }], ["media_watch_history", { user: "see" }],
  ["media_request_status", { title: "Old Kiln" }], ["media_search", { query: "Old Kiln" }], ["media_play_or_resolve", { title: "Old Kiln" }], ["media_search", { query: "Nowhere At All" }], ["media_request_status", { title: "Nowhere At All" }],
]
out.late = []
for (const m of ["0", "3000", "8000", "60000", "refuse", "error", "stall"]) { mode(m); say("Jellyfin:", m)
  const list = [...calls, ...(m === "60000" ? [["media_fill_missing", { series: "Slate Harbor" }], ["media_request_status", { title: "Slate Harbor" }], ["media_request_status", { title: "Slate Harbor" }]] : [])]
  for (const [tool, args] of list) { const a = timed("family", tool, args); out.late.push({ mode: m, ...a }); console.log(`${m} | ${tool} ${JSON.stringify(args)} | ${a.ms} ms | ${JSON.stringify(a.result).slice(0, 900)}`) }
  fs.writeFileSync(`${W}/out/pack.json`, JSON.stringify(out, null, 1)) }
