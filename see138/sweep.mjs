// Issues 115 (#130) and 136 (#140): what the daily house sweep says about finished downloads that Sonarr and Radarr turned down,
// held against their own libraries at that moment. The way to put a download in each state is from see-118; the cases are this session's.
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

const LONG = +(process.env.LONG || 60), two = (x) => String(x).padStart(2, "0"), range = (n) => Array.from({ length: n }, (_, i) => i + 1), X = ".and.the.First.Winter"
const S = {}; for (const [id, t] of [[990001, "Lantern Road"], [990002, "Copper Lane"], [990004, "Slate Harbor"], [990005, "Fern Valley"], [990006, "Long Meadow"], [990007, "Birch Point"], [990008, "Twin Bells"]]) S[t] = await addShow(id, t)
const FILMS = { "The Paper Harbour": 770001, "Quiet Orchard": 770002, "Tin Compass": 770003, "Blue Kite Hill": 770006, "Amber Signal": 770007, "Harvest Bell": 770009, "Cobalt Pier": 770010, "Marble Coast": 770013, "Winter Ferryman": 770014, "Little Beacon": 770015, "Stone Lantern": 770016, "Night Tram": 770017, "Oak Whistle": 770018, "Paper Moth": 770019, "Grey Heron": 770020, "Red Kettle": 770021 }, F = {}
for (const [t, id] of Object.entries(FILMS)) F[t] = await addFilm(id, t)
await until("all episodes", async () => (await sonarr(`/episode?seriesId=${S["Long Meadow"].id}`)).length === LONG && (await sonarr(`/episode?seriesId=${S["Twin Bells"].id}`)).length === 2)
await importing(false)
const ep = (t, s, e) => `tv/${t}/Season ${s}/${t} - S${two(s)}E${two(e)} - x WEBDL-1080p.mkv`, fm = (t) => `movies/${t} (2024)/${t} (2024) WEBDL-1080p.mkv`
const gone = (rel) => fs.rmSync(`${W}/media/${rel}`), notes = { "readme.txt": "nothing to watch here\n".repeat(9000) }
for (const e of [1, 2]) onShelf(ep("Lantern Road", 1, e)); onShelf(ep("Lantern Road", 2, 1)); for (const e of [2, 5, 9]) onShelf(ep("Copper Lane", 1, e)); for (const e of [1, 2, 3]) onShelf(ep("Slate Harbor", 1, e))
for (const e of range(LONG)) if (e !== 30) onShelf(ep("Long Meadow", 1, e)); onShelf(ep("Twin Bells", 1, 2)); for (const t of ["The Paper Harbour", "Tin Compass", "Quiet Orchard"]) onShelf(fm(t))
for (const app of [sonarr, radarr]) await until("no size limits", async () => { const d = await app("/qualitydefinition"); if (d.every((x) => !x.minSize)) { await sleep(5000); return (await app("/qualitydefinition")).every((x) => !x.minSize) } await app("/qualitydefinition/update", { method: "PUT", body: d.map((x) => ({ ...x, minSize: 0 })) }); return false }, { tries: 20 })
const pack = (title, extra, s, eps, tvdbId, o = {}) => { const b = `${title.replaceAll(" ", ".")}${extra}`, q = o.q ?? "1080p"; return push(`${b}.S${two(s)}.${q}.WEB-DL.H264-SEE`, { id: { tvdbId }, age: 10, files: Object.fromEntries(eps.map((e) => [`${b}.S${two(s)}E${two(e)}.${q}.WEB-DL.H264-SEE.mkv`, video])), ...o }) }
// 115 as reported: a worse copy of one on the shelf; one with only a text file inside. The same two as films.
await push("Lantern.Road.S01E01.480p.WEB-DL.H264-SEE", { id: {}, age: 10 }); await push("Lantern.Road.S01E04.1080p.WEB-DL.H264-SEE", { id: {}, age: 10, files: notes })
await push("Tin.Compass.2024.480p.WEB-DL.H264-SEE", { app: radarr, id: { tmdbId: 770003 }, age: 10 }); await push("Blue.Kite.Hill.2024.1080p.WEB-DL.H264-SEE", { app: radarr, id: { tmdbId: 770006 }, age: 10, files: notes })
// other ways: one file with two episodes; two downloads of one film; a film taken out of Radarr while its download waits
await push(`Twin.Bells${X}.S01E01E02.1080p.WEB-DL.H264-SEE`, { id: { tvdbId: 990008 }, age: 10 })
for (const x of ["The.Paper.Harbour.and.the.Winter.Tide.2024.1080p", "The.Paper.Harbour.and.the.Summer.Tide.2024.720p"]) await push(`${x}.WEB-DL.H264-SEE`, { app: radarr, id: { tmdbId: 770001 }, age: 10 })
await push("Quiet.Orchard.and.the.Long.Field.2024.1080p.WEB-DL.H264-SEE", { app: radarr, id: { tmdbId: 770002 }, age: 10 })
// 136: packs with one, nine, none and all of their episodes missing; two packs of one show; a long season; a pack that got stuck on the way
await pack("Lantern Road", X, 2, [1, 2], 990001); await pack("Copper Lane", X, 1, range(12), 990002); await pack("Fern Valley", X, 1, [1, 2], 990005)
await pack("Slate Harbor", X, 1, [1, 2, 3], 990004); await pack("Slate Harbor", ".and.the.Second.Winter", 1, [1, 2, 3], 990004, { q: "720p" }); await pack("Long Meadow", X, 1, range(LONG), 990006)
await pack("Birch Point", "", 1, [1, 2], 990007, { have: 0.3, age: 100 })
await sleep(10000); for (const s of Object.values(S)) await command(sonarr, { name: "RescanSeries", seriesId: s.id }); for (const f of Object.values(F)) await command(radarr, { name: "RescanMovie", movieId: f.id })
await makeOlder(); await importing(true)
const settledQ = async (app, n) => { await command(app, { name: "RefreshMonitoredDownloads" }); const q = (await app("/queue?pageSize=1000")).records.filter((x) => x.sizeleft === 0); return new Set(q.map((x) => x.downloadId)).size >= n && q.every((x) => x.trackedDownloadStatus === "warning") }
await until("Sonarr to refuse them", () => settledQ(sonarr, 9), { soft: true, tries: 40 }); await until("Radarr to refuse them", () => settledQ(radarr, 5), { soft: true, tries: 40 }); await sleep(15000)

const all = [], CRED = `${W}/bundle/mcp/media-credentials.json`
async function look(label, { broken = false } = {}) {
  for (const app of [sonarr, radarr]) await command(app, { name: "RefreshMonitoredDownloads" }); await sleep(4000)
  const eps = new Map(); for (const s of Object.values(S)) for (const e of await sonarr(`/episode?seriesId=${s.id}`)) eps.set(e.id, { code: `S${two(e.seasonNumber)}E${two(e.episodeNumber)}`, has: e.hasFile })
  const films = new Map((await radarr("/movie")).map((m) => [m.id, m.hasFile])), rows = [...(await sonarr("/queue?pageSize=1000")).records.map((r) => ({ ...r, app: "sonarr" })), ...(await radarr("/queue?pageSize=1000&includeUnknownMovieItems=true")).records.map((r) => ({ ...r, app: "radarr" }))]
  const [a] = ask([{ tool: "house_sweep (its report only)" }]), found = [...a.result.findings ?? [], ...a.result.all ?? []]
  const D = new Map(); for (const r of rows) { const d = D.get(r.downloadId) ?? D.set(r.downloadId, { title: r.title, app: r.app, left: r.sizeleft, state: `${r.trackedDownloadState}/${r.trackedDownloadStatus}`, ids: [], has: [], missing: [], why: (r.statusMessages ?? []).flatMap((m) => m.messages) }).get(r.downloadId); d.ids.push(r.id); if (r.app === "sonarr") { const e = eps.get(r.episodeId); (e?.has ? d.has : d.missing).push(e?.code ?? "?") } else if (r.movieId && films.has(r.movieId)) (films.get(r.movieId) ? d.has : d.missing).push("film"); else d.unknown = true }
  say(`${label}: ${rows.length} rows, ${D.size} downloads, ${found.length} lines in his report, ${a.ms} ms`)
  for (const f of found) console.log("  LINE", JSON.stringify({ id: f.id, says: f.summary, next: f.next, fix: f.fix?.tool }))
  let right = 0, wrong = 0, silent = 0, absent = 0, stuck = 0, reason = 0, named = 0, toName = 0, over = 0
  for (const d of D.values()) {
    const lines = found.filter((f) => (f.summary ?? "").includes(d.title) || d.ids.some((i) => f.id?.endsWith(`:${d.app}:${i}`))), text = lines.map((f) => f.summary).join(" // "), done = d.left === 0
    const yes = /a copy (?:is|of every episode is) already there|copy of every/i.test(text), no = /no other copy/i.test(text), truth = d.unknown ? "not in the library" : d.has.length && d.missing.length ? "some" : d.has.length ? "all" : "none"
    const verdict = !lines.length ? "NO LINE" : !yes && !no ? "says nothing of the shelf" : truth === "all" ? (yes && !no ? "right" : "WRONG") : truth === "none" ? (no && !yes ? "right" : "WRONG") : truth === "some" ? (no ? "right" : "WRONG") : "WRONG"
    if (done) { if (lines.length > 1) over++; if (verdict === "right") right++; else if (verdict === "WRONG") wrong++; else if (verdict === "NO LINE") absent++; else silent++; if (/stuck at/.test(text)) stuck++; if (d.why.length && d.why.some((w) => text.includes(w.slice(0, 40)))) reason++; if (truth === "some") { toName++; if (d.missing.slice(0, 5).every((c) => text.includes(c))) named++ } }
    const r = { look: label, download: d.title, app: d.app, state: d.state, left: d.left, rows: d.ids.length, truth, missing: d.missing.length > 8 ? `${d.missing.length}: ${d.missing.slice(0, 8)}` : d.missing.join(), lines: lines.length, verdict, says: lines[0]?.summary, reasons: [...new Set(d.why)].slice(0, 2) }; results[`${label}|${d.title}`] = r; console.log("  DOWNLOAD", JSON.stringify(r))
  }
  const c = { look: label, downloads: [...D.values()].filter((d) => d.left === 0).length, "shelf right": right, "shelf WRONG": wrong, "says nothing of the shelf": silent, "no line": absent, "called stuck": stuck, "gives the app's reason": reason, "more than one line": over, "missing episode named": `${named} of ${toName}`, "lines in all": found.length, ms: a.ms }
  all.push(c); fs.writeFileSync(`${W}/out/sweep.json`, JSON.stringify({ all, results }, null, 1))
}
await look("1 refused")
// While they wait: copies arrive and go, and a film leaves Radarr
onShelf(ep("Lantern Road", 1, 4)); gone(ep("Lantern Road", 1, 1)); onShelf(ep("Lantern Road", 2, 2)); gone(ep("Slate Harbor", 1, 2)); onShelf(ep("Long Meadow", 1, 30)); onShelf(ep("Fern Valley", 1, 1)); gone(fm("Tin Compass")); onShelf(fm("Blue Kite Hill"))
for (const s of Object.values(S)) await command(sonarr, { name: "RescanSeries", seriesId: s.id }); for (const t of ["Tin Compass", "Blue Kite Hill"]) await command(radarr, { name: "RescanMovie", movieId: F[t].id })
await radarr(`/movie/${F["Quiet Orchard"].id}?deleteFiles=false`, { method: "DELETE" }); await sleep(5000)
await look("2 copies came and went, a film left Radarr")
// The apps answer about their queues but not about their libraries, then answer that late
const keep = fs.readFileSync(CRED, "utf8"), c = JSON.parse(keep)
for (const [mode, port] of [["error", 7001], ["late", 7002]]) {
  sh("docker", ["run", "-d", "--name", `half-${mode}`, "--network", "see", "-e", `MODE=${mode}`, "-v", `${HERE}:/see138:ro`, "node:22-bookworm-slim", "node", "/see138/half.mjs"]); await sleep(3000)
  fs.writeFileSync(CRED, JSON.stringify({ ...c, sonarr: { ...c.sonarr, url: `http://half-${mode}:8989` }, radarr: { ...c.radarr, url: `http://half-${mode}:7878` } })); await look(`3 the libraries ${mode === "error" ? "answer with an error" : "take 60 s to answer"}`); console.log(sh("docker", ["logs", "--tail", "30", `half-${mode}`]))
}
fs.writeFileSync(CRED, keep)
// A backlog: fourteen more films waiting, half of them on the shelf
let i = 0; for (const [t, id] of Object.entries(FILMS)) if (!["The Paper Harbour", "Quiet Orchard", "Tin Compass", "Blue Kite Hill"].includes(t)) { if (i++ % 2) { onShelf(fm(t)); await command(radarr, { name: "RescanMovie", movieId: F[t].id }) } await push(`${t.replaceAll(" ", ".")}.and.the.Far.Shore.2024.720p.WEB-DL.H264-SEE`, { app: radarr, id: { tmdbId: id } }) }
await until("Radarr to refuse the backlog", () => settledQ(radarr, 16), { soft: true, tries: 40 }); await sleep(10000); await look("4 a backlog of films as well")
say("In short"); console.log(env.IMG); for (const x of all) console.log(JSON.stringify(x))
