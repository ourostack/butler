// Issues 77 (points 1 to 3), 90 and 91: real Sonarr, Radarr, qBittorrent and Jellyfin, an indexer with made-up releases, and the Butler's
// own tools called through his own program.
import fs from "node:fs"; import { spawn } from "node:child_process"; import readline from "node:readline"; import { fileURLToPath } from "node:url"
import { addFilm, addShow, command, env, http, radarr, say, setupArr, sh, sleep, sonarr, until, W } from "../see87/lib.mjs"
const HERE = fileURLToPath(new URL(".", import.meta.url)), out = {}, short = [], v = +env.IMG.split(".").pop()
const note = (k, x) => { short.push(`${k}: ${typeof x === "string" ? x : JSON.stringify(x)}`) }
// ---- stand-ins, and the Butler's settings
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
async function ask(label, tool, args, who) { const r = await b.call(tool, args, who); say(`${label} | ${tool} ${JSON.stringify(args)} (${who ?? "family"}, ${r.seconds} s)`); console.log(JSON.stringify(r.result, null, 1)?.slice(0, 6000)); (out[label] ??= []).push({ tool, args, who, ...r }); return r.result }
// ---- files
function make(file, { audio, subs = [], size = "640x360", secs = 60, codec = "libx264" }) {
  const a = ["-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=s=${size}:r=10:d=${secs}`]; const freq = { ita: 200, eng: 440, fra: 600, und: 800, dan: 500, tgl: 700 }
  audio.forEach(([l]) => a.push("-f", "lavfi", "-i", `sine=f=${freq[l]}:d=${secs}`)); const srt = `${W}/files/s.srt`; fs.writeFileSync(srt, "1\n00:00:01,000 --> 00:00:05,000\nun cartello\n"); subs.forEach(() => a.push("-i", srt))
  for (let i = 0; i < 1 + audio.length + subs.length; i++) a.push("-map", String(i))
  a.push("-c:v", codec, "-preset", "ultrafast", "-c:a", "aac", "-c:s", "srt", "-disposition:a", "0")
  audio.forEach(([l, d], i) => { if (l !== "und") a.push(`-metadata:s:a:${i}`, `language=${l}`); if (d) a.push(`-disposition:a:${i}`, "default") }); subs.forEach(([l, f], i) => a.push(`-metadata:s:s:${i}`, `language=${l}`, `-disposition:s:${i}`, f ? "forced" : "0")); sh("ffmpeg", [...a, file])
}
const DUB = { audio: [["ita"], ["eng"]], subs: [["ita", true], ["eng"]] }, ENG = { audio: [["eng"]] }
let n = 0; const index = [], hash = {}
/** A release on the indexer. full: its files are already in the download folder, so qBittorrent finishes it at once; else it never gets anywhere. */
function release(name, cat, files, { full = true, listed = true } = {}) {
  n++; const dir = `${W}/files/seed/${name}`; fs.mkdirSync(dir, { recursive: true })
  for (const [f, spec] of Object.entries(files)) { make(`${dir}/${f}`, spec); fs.appendFileSync(`${dir}/${f}`, `see ${n}`) }
  const [h, size] = sh("python3", ["-I", `${HERE}/../see87/torrent.py`, dir, `${W}/files/${n}.torrent`]).trim().split(" "); hash[name] = h.toUpperCase()
  if (full) { fs.cpSync(dir, `${W}/downloads/${name}`, { recursive: true }); sh("chmod", ["-R", "777", `${W}/downloads/${name}`]) }
  if (listed) { index.push({ title: name, cat, file: `${n}.torrent`, size: +size }); fs.writeFileSync(`${W}/files/indexer.json`, JSON.stringify(index)) }
  return { file: `${n}.torrent`, size: +size, hash: h }
}
const one = (name, cat, spec, o) => release(name, cat, { [`${name}.mkv`]: spec }, o)
const push = async (app, name, r, id) => { const [x] = [await app("/release/push", { method: "POST", body: { title: name, downloadUrl: `http://meta:5055/files/${r.file}`, protocol: "torrent", publishDate: new Date().toISOString(), size: r.size, seeders: 5, ...id } })].flat(); console.log("pushed", name, x.approved, JSON.stringify(x.rejections ?? [])) }
// ---- the apps
await setupArr(sonarr, "/tv"); await setupArr(radarr, "/movies"); await until("qBittorrent", () => http("http://qbit:8080/api/v2/app/version"))
fs.writeFileSync(`${W}/files/indexer.json`, "[]")
one("Copper.Lane.S01E12.1080p.WEB-DL.H264-SEE", 5040, ENG, { full: false }); one("Amber.Signal.2024.1080p.WEB-DL.H264-SEE", 2040, ENG, { full: false })
for (const [app, cat, cats, kind] of [[sonarr, "tvCategory", [5000, 5040], "tv"], [radarr, "movieCategory", [2000, 2040], "movies"]]) {
  const s = (await app("/downloadclient/schema")).find((x) => x.implementation === "QBittorrent"); for (const f of s.fields) { if (f.name === "host") f.value = "qbit"; if (f.name === "port") f.value = 8080; if (f.name === cat) f.value = cat }
  await until("the download client", () => app("/downloadclient", { method: "POST", body: { ...s, name: "qBittorrent", enable: true } }), { tries: 10 })
  const t = (await app("/indexer/schema")).find((x) => x.implementation === "Torznab"); for (const f of t.fields) { if (f.name === "baseUrl") f.value = "http://extra:5070/torznab"; if (f.name === "apiPath") f.value = "/api"; if (f.name === "categories") f.value = cats }
  await until("the indexer", () => app("/indexer", { method: "POST", body: { ...t, name: "See", enableRss: true, enableAutomaticSearch: true, enableInteractiveSearch: true, priority: 25 } }), { tries: 8 })
}
for (const app of [sonarr, radarr]) { const c = await app('/config/indexer'); await app(`/config/indexer/${c.id}`, { method: 'PUT', body: { ...c, rssSyncInterval: 0 } }) }
const show = {}, film = {}, seerr = {}
for (const [id, tm, t, l] of [[990001, 880001, "Lantern Road", "en"], [990002, 880002, "Copper Lane", "en"], [990003, 880003, "Strada Lontana", "it"]]) { show[t] = await addShow(id, t); seerr[`tv/${tm}`] = { title: t, lang: l, svc: show[t].id, tvdb: id } }
for (const [id, t, l] of [[770001, "The Paper Harbour", "en"], [770002, "Quiet Orchard", "en"], [770003, "Tin Compass", "en"], [770004, "Il Faro Spento", "it"], [770005, "The Glass Ferry", "en"], [770006, "Blue Kite Hill", "tl"], [770007, "Amber Signal", "en"]]) { film[t] = await addFilm(id, t); seerr[`movie/${id}`] = { title: t, lang: l, svc: film[t].id } }
fs.writeFileSync(`${W}/files/seerr.json`, JSON.stringify(seerr))
await until("episodes", async () => (await sonarr(`/episode?seriesId=${show["Copper Lane"].id}`)).length === 12 && (await sonarr(`/episode?seriesId=${show["Strada Lontana"].id}`)).length === 2)
const eps = Object.fromEntries(await Promise.all(Object.entries(show).map(async ([t, s]) => [t, Object.fromEntries((await sonarr(`/episode?seriesId=${s.id}`)).map((e) => [`${e.seasonNumber}x${e.episodeNumber}`, e]))])))
const importing = async (on) => { for (const app of [sonarr, radarr]) { const c = await app("/config/downloadclient"); await app(`/config/downloadclient/${c.id}`, { method: "PUT", body: { ...c, enableCompletedDownloadHandling: on, autoRedownloadFailed: false } }) } }
const refresh = async () => { for (const app of [sonarr, radarr]) await command(app, { name: "RefreshMonitoredDownloads" }) }
const queue = async (app) => (await app("/queue?pageSize=200&includeUnknownSeriesItems=true")).records
// ---- Jellyfin
const J = "http://jellyfin:8096", A = (t) => ({ Authorization: `MediaBrowser Client="see", Device="see", DeviceId="see", Version="1"${t ? `, Token="${t}"` : ""}` })
await until("Jellyfin", () => http(`${J}/Startup/Configuration`, { headers: A() }))
await http(`${J}/Startup/Configuration`, { method: "POST", body: { UICulture: "en-US", MetadataCountryCode: "US", PreferredMetadataLanguage: "en" }, headers: A() }); await http(`${J}/Startup/User`, { headers: A() })
await http(`${J}/Startup/User`, { method: "POST", body: { Name: "Robin", Password: "see" }, headers: A() }); await http(`${J}/Startup/Complete`, { method: "POST", headers: A() })
const login = await http(`${J}/Users/AuthenticateByName`, { method: "POST", body: { Username: "Robin", Pw: "see" }, headers: A() }), T = A(login.AccessToken)
await http(`${J}/Auth/Keys?app=see`, { method: "POST", headers: T }); const key = (await http(`${J}/Auth/Keys`, { headers: T })).Items[0].AccessToken
const fern = await http(`${J}/Users/New`, { method: "POST", body: { Name: "Fern", Password: "see" }, headers: T }); await http(`${J}/Users/Configuration?userId=${fern.Id}`, { method: "POST", body: { ...fern.Configuration, AudioLanguagePreference: "eng", PlayDefaultAudioTrack: false }, headers: T })
settings({ jellyfin: { url: J, apiKey: key } })
fs.mkdirSync(`${W}/media/tv`, { recursive: true })
for (const [name, t, p] of [["TV", "tvshows", "/media/tv"], ["Films", "movies", "/media/movies"]]) await http(`${J}/Library/VirtualFolders?name=${name}&collectionType=${t}&paths=${encodeURIComponent(p)}&refreshLibrary=false`, { method: "POST", body: { LibraryOptions: { EnableInternetProviders: false, EnableRealtimeMonitor: false, TypeOptions: [], PathInfos: [{ Path: p }] } }, headers: T })
const libs = await http(`${J}/Library/VirtualFolders`, { headers: T })
const scan = async () => { await http(`${J}/Library/Refresh`, { method: "POST", headers: T }); await sleep(4000); await until("Jellyfin's scan", async () => (await http(`${J}/ScheduledTasks`, { headers: T })).find((x) => x.Key === "RefreshLibrary").State === "Idle", { every: 2000 }) }
const nfo = (dir, kind, title, ids) => { for (const d of fs.readdirSync(`${W}/media/${dir}`)) if (d.startsWith(title)) fs.writeFileSync(`${W}/media/${dir}/${d}/${kind === "tvshow" ? "tvshow" : "movie"}.nfo`, `<?xml version="1.0"?><${kind}><title>${title}</title>${ids.map(([t, i]) => `<uniqueid type="${t}">${i}</uniqueid><${t}id>${i}</${t}id>`).join("")}</${kind}>`) }
const nfos = () => { sh("chmod", ["-R", "777", `${W}/media`]); for (const t of Object.keys(show)) nfo("tv", "tvshow", t, [["tvdb", show[t].tvdbId]]); for (const t of Object.keys(film)) nfo("movies", "movie", t, [["tmdb", film[t].tmdbId]]) }
/** What Jellyfin itself starts a file with, asked as an app asks when somebody presses play. */
async function pressPlay(part, user) { const it = (await http(`${J}/Items?userId=${user}&recursive=true&includeItemTypes=Episode,Movie&fields=Path`, { headers: T })).Items.find((x) => x.Path?.includes(part)); if (!it) return "not listed"
  const m = (await http(`${J}/Items/${it.Id}/PlaybackInfo?userId=${user}`, { headers: T })).MediaSources[0], s = (i) => m.MediaStreams.find((x) => x.Index === i); return `audio ${s(m.DefaultAudioStreamIndex)?.Language ?? "unlabelled"}, subtitle ${s(m.DefaultSubtitleStreamIndex)?.Language ?? "none"}` }

b = open(); const { tools } = await b.hello
const fix = tools.find((t) => t.name === "media_diagnose_and_fix"); note("actions media_diagnose_and_fix takes", fix?.parameters?.properties?.action?.enum ?? fix?.parameters?.properties?.action)
const LR = show["Lantern Road"].id, CL = show["Copper Lane"].id, SL = show["Strada Lontana"].id
async function pick(label, kind, id, more, part) { const s = await ask(label, "media_release_search", { kind, service_id: id, ...more }); const r = s.releases?.find((x) => x.title.includes(part)); if (!r) { note(label, `NO RELEASE ${part}`); return null }
  note(`${label}, choosing`, { title: r.title, languages: r.languages ?? "NOT SHOWN", original: s.original_language ?? "NOT SHOWN" }); return r }
async function grab(label, kind, r, more = {}) { if (!r) return; const g = await ask(label, "media_release_grab", { kind, guid: r.guid, indexer_id: r.indexer_id, ...more }); const q = await ask(label, "media_queue", { kind })
  const row = q.queue?.filter((x) => (x.download_id ?? x.downloadId) && (x.download_id ?? x.downloadId) === hash[r.title] || x.title === r.title) ?? []
  note(`${label}, grab`, { result: g.result, response: g.response, download_id: g.download_id, right_id: g.download_id ? g.download_id.toUpperCase() === hash[r.title] : undefined, queue_id: g.queue_id, queue_ids: g.queue_ids, not_shown_yet: g.not_shown_yet, language_note: g.language_note, message: g.message, refused: g.refused, seconds: out[label].at(-2).seconds, media_queue_shows: row.map((x) => x.queue_id) }); return g }
const step = async (label, fn) => { try { await fn() } catch (e) { console.log(`!! ${label}:`, e.stack); note(label, `DID NOT RUN: ${e.message.slice(0, 300)}`) } }

// ---- 1. choosing and grabbing
await importing(false)
const X = "1080p.WEB-DL.H264-SEE"
one(`Copper.Lane.S01E01.ITA.ENG.${X}`, 5040, DUB); one(`Copper.Lane.S01E02.${X}`, 5040, ENG); one(`Copper.Lane.S01E03.ITALIAN.${X}`, 5040, { audio: [["ita"]] }); one(`Copper.Lane.S01E04.${X}`, 5040, DUB) // the last one's name doesn't say it is a dub
release(`Copper.Lane.S01E05E06.ITA.ENG.${X}`, 5040, { [`Copper.Lane.S01E05E06.ITA.ENG.${X}.mkv`]: { ...DUB, secs: 200 } })
one(`Strada.Lontana.S01E01.ITA.ENG.${X}`, 5040, { audio: [["ita"], ["eng"]] }); one(`Strada.Lontana.S01E02.ENGLISH.${X}`, 5040, { audio: [["eng"]] })
release(`Lantern.Road.S02.${X}`, 5040, { [`Lantern.Road.S02E01.${X}.mkv`]: ENG, [`Lantern.Road.S02E02.${X}.mkv`]: ENG })
one(`Tin.Compass.2024.ITA.ENG.${X}`, 2040, DUB); one(`Il.Faro.Spento.2024.ENGLISH.${X}`, 2040, { audio: [["eng"]] }); one(`Blue.Kite.Hill.2024.${X}`, 2040, { audio: [["tgl"], ["eng"]] }); one(`Quiet.Orchard.2024.${X}`, 2040, { audio: [["und"], ["eng"]] })
one(`Lantern.Road.S01E07.${X}`, 5040, ENG, { full: false }); one(`Lantern.Road.S01E08.${X}`, 5040, ENG); one(`Copper.Lane.S01E10.${X}`, 5040, ENG)
const ep = (t, k) => ({ series_id: show[t].id, episode_ids: [eps[t][k].id] })
await step("77 A dub first", async () => { const r = await pick("77 A dub first", "series", CL, { season_number: 1 }, "S01E01.ITA"); await grab("77 A dub first", "series", r, ep("Copper Lane", "1x1")) })
await step("90 A episode, no mapping", async () => { const r = await pick("90 A episode, no mapping", "series", CL, { episode_ids: [eps["Copper Lane"]["1x2"].id] }, "S01E02"); await grab("90 A episode, no mapping", "series", r) })
for (const [l, k, part] of [["77 B only a dub", "1x3", "S01E03"], ["77 C name hides the dub", "1x4", "S01E04"]]) await step(l, async () => { await grab(l, "series", await pick(l, "series", CL, { episode_ids: [eps["Copper Lane"][k].id] }, part), ep("Copper Lane", k)) })
await step("90 B two episodes in a file", async () => { const l = "90 B two episodes in a file"; await grab(l, "series", await pick(l, "series", CL, { season_number: 1 }, "S01E05E06"), { series_id: CL, episode_ids: [eps["Copper Lane"]["1x5"].id, eps["Copper Lane"]["1x6"].id] }) })
await step("90 C season pack", async () => { const l = "90 C season pack"; await grab(l, "series", await pick(l, "series", LR, { season_number: 2 }, ".S02."), { season_number: 2 }) })
await step("77 D foreign original with a dub", async () => { const l = "77 D foreign original with a dub"; await grab(l, "series", await pick(l, "series", SL, { season_number: 1 }, "S01E01"), ep("Strada Lontana", "1x1")) })
await step("77 E foreign original, dub only", async () => { const l = "77 E foreign original, dub only"; await grab(l, "series", await pick(l, "series", SL, { season_number: 1 }, "S01E02"), ep("Strada Lontana", "1x2")) })
for (const [l, t, part] of [["77 F film, dub first", "Tin Compass", "Tin.Compass"], ["77 G foreign film, dub only", "Il Faro Spento", "Il.Faro"], ["77 H film TMDB disagrees about", "Blue Kite Hill", "Blue.Kite"], ["77 I film with an unlabelled track", "Quiet Orchard", "Quiet.Orchard"]]) await step(l, async () => { await grab(l, "movie", await pick(l, "movie", film[t].id, {}, part)) })
await step("90 D nothing arrives yet", async () => { const l = "90 D nothing arrives yet"; await grab(l, "series", await pick(l, "series", LR, { season_number: 1 }, "S01E07"), ep("Lantern Road", "1x7")) })
await step("90 E the same release again", async () => { const l = "90 E the same release again"; await grab(l, "series", await pick(l, "series", LR, { season_number: 1 }, "S01E07"), ep("Lantern Road", "1x7")) })

// The same with importing on and nothing finished yet, as at home in the first seconds of a download
await importing(true)
one(`Copper.Lane.S01E11.${X}`, 5040, ENG, { full: false }); one(`Amber.Signal.2024.1080p.WEBRip.H264-SEE`, 2040, ENG, { full: false }); one(`The.Glass.Ferry.2024.${X}`, 2040, ENG, { full: false })
for (const s of ["S01E03", "S01E04", "S01E05", "S01E06"]) one(`Lantern.Road.${s}.${X}`, 5040, ENG, { full: false })
release(`Lantern.Road.S02.720p.WEB-DL.H264-SEE`, 5040, { [`Lantern.Road.S02E01.720p.WEB-DL.H264-SEE.mkv`]: ENG, [`Lantern.Road.S02E02.720p.WEB-DL.H264-SEE.mkv`]: ENG }, { full: false })
const early = [["90 J episode still downloading", "series", CL, { episode_ids: [eps["Copper Lane"]["1x11"].id] }, "S01E11", {}], ["90 K film still downloading", "movie", film["Amber Signal"].id, {}, "WEBRip", {}], ["90 L season pack still downloading", "series", LR, { season_number: 2 }, "S02.720p", { season_number: 2 }],
  ...["S01E03", "S01E04", "S01E05"].map((e, i) => [`90 M one after another ${i + 1}`, "series", LR, { episode_ids: [eps["Lantern Road"][`1x${i + 3}`].id] }, e, ep("Lantern Road", `1x${i + 3}`)])]
for (const [l, k, id, more, part, how] of early) await step(l, async () => { await grab(l, k, await pick(l, k, id, more, part), how) })
await step("90 N grabbed, taken out, grabbed again", async () => { const l = "90 N grabbed, taken out, grabbed again", r = () => pick(l, "movie", film["The Glass Ferry"].id, {}, "Glass.Ferry"); const a = await grab(l, "movie", await r()); await refresh(); const old = (await queue(radarr)).find((x) => x.title.includes("Glass.Ferry")); if (old) await radarr(`/queue/${old.id}?removeFromClient=true&blocklist=false`, { method: "DELETE", ok: true }); await sleep(5000); await grab(l, "movie", await r()); const [f1, f2] = out[l].filter((x) => x.tool === "media_release_grab"); note(l, { first: f1.result, second: f2.result, "history rows": (await radarr(`/history/movie?movieId=${film["The Glass Ferry"].id}`)).filter((h) => h.eventType === "grabbed").length }) })
for (const app of [sonarr, radarr]) for (const q of await queue(app)) if (q.sizeleft > 0) await app(`/queue/${q.id}?removeFromClient=true&blocklist=false`, { method: "DELETE", ok: true })
// ---- 2. onto the shelf, and what it starts with
await importing(true); await refresh()
await until("the imports", async () => { await refresh(); return (await queue(sonarr)).filter((x) => x.sizeleft === 0).length === 0 && (await queue(radarr)).filter((x) => x.sizeleft === 0).length === 0 }, { tries: 30, soft: true })
for (const q of [...await queue(sonarr), ...await queue(radarr)]) console.log("still queued:", q.title, q.trackedDownloadState, JSON.stringify(q.statusMessages))
nfos()
const starts = async (label, args, tool = "media_request_status") => { const r = await ask(label, tool, args); const s = r.file?.starts_in ?? r.starts_in; note(label, s ? { original: s.original_language, starts: s.starts?.map((w) => `${w.files} ${w.audio}/${w.subtitle} original:${w.is_original} for ${w.for}`), not_known: s.not_known, tell_them: s.tell_them } : `says nothing about language; ${r.diagnosis?.summary ?? r.reason ?? r.refused ?? ""}`); note(`${label} (summary)`, r.diagnosis?.summary ?? "none"); return r }
await starts("77 J before Jellyfin has read it", { title: "Copper Lane" })
await scan()
/** Whether Jellyfin lists a show's episodes when asked the way the tool asks, and the way an app does. */
async function lists(t) { const all = (await http(`${J}/Items?recursive=true&includeItemTypes=Series,Episode&fields=Path,ProviderIds`, { headers: T })).Items, x = all.find((i) => i.Type === "Series" && i.Name === t); if (!x) return "no such show"
  const a = (await http(`${J}/Items?ParentId=${x.Id}&IncludeItemTypes=Episode&Recursive=true&IsMissing=false&Fields=Path`, { headers: T })).Items.length, c = (await http(`${J}/Shows/${x.Id}/Episodes?userId=${login.User.Id}`, { headers: T })).Items.length, season = (await http(`${J}/Shows/${x.Id}/Seasons?userId=${login.User.Id}`, { headers: T })).Items.length
  return `in the library ${all.filter((i) => i.Type === "Episode" && i.Path?.includes(`/${t}/`)).length}, under the show as the tool asks ${a}, as an app asks ${c}, seasons ${season}` }
const probe = async (when) => { for (const t of ["Copper Lane", "Strada Lontana"]) note(`77 P Jellyfin's own count of episodes, ${when}: ${t}`, await lists(t)) }
await probe("after its first scan")
for (const [t, id] of [["Copper Lane", 880002], ["Strada Lontana", 880003]]) { await starts(`77 K ${t}`, { title: t }); console.log("Jellyfin itself says it starts with:", (await http(`${J}/Items?userId=${login.User.Id}&recursive=true&includeItemTypes=Series,Episode&fields=Path,ProviderIds`, { headers: T })).Items.map((x) => `${x.Type} ${x.Name} ${x.Path} ${JSON.stringify(x.ProviderIds)}`).join("\n")); await starts(`77 K ${t}, play`, { tmdb_id: id }, "media_play_or_resolve") }
for (const t of ["Tin Compass", "Il Faro Spento", "Blue Kite Hill", "Quiet Orchard"]) await starts(`77 L ${t}`, { title: t })
for (const part of ["Copper.Lane.S01E01", "Copper.Lane.S01E02", "Copper.Lane.S01E03", "Copper.Lane.S01E04", "Strada.Lontana.S01E01", "Strada.Lontana.S01E02", "Tin Compass", "Il Faro Spento", "Blue Kite Hill", "Quiet Orchard"]) note(`pressing play in Jellyfin: ${part}`, `Robin ${await pressPlay(part, login.User.Id)}; Fern (prefers English) ${await pressPlay(part, fern.Id)}`)
await probe("a little later"); await sleep(60000); await probe("a minute later"); await scan(); await probe("after a second scan")
for (const [t, id] of [["Copper Lane", 880002], ["Strada Lontana", 880003]]) { await starts(`77 Q after a second scan, ${t}`, { title: t }); await starts(`77 Q after a second scan, ${t}, play`, { tmdb_id: id }, "media_play_or_resolve") }
await step("77 M a new episode Jellyfin hasn't read", async () => { const l = "77 M a new episode Jellyfin hasn't read"; await grab(l, "series", await pick(l, "series", CL, { episode_ids: [eps["Copper Lane"]["1x10"].id] }, "S01E10"), ep("Copper Lane", "1x10")); await until("its import", async () => { await refresh(); return (await sonarr(`/episode/${eps["Copper Lane"]["1x10"].id}`)).hasFile }, { tries: 20, soft: true }); await starts(l, { title: "Copper Lane" }) })
await step("90 F import right after the grab", async () => { const l = "90 F import right after the grab"; await grab(l, "series", await pick(l, "series", LR, { episode_ids: [eps["Lantern Road"]["1x8"].id] }, "S01E08"), ep("Lantern Road", "1x8")) })
await step("77 N Jellyfin down", async () => { sh("docker", ["stop", "jellyfin"]); await starts("77 N Jellyfin down", { title: "Copper Lane" }); sh("docker", ["start", "jellyfin"]); await until("Jellyfin again", () => http(`${J}/Users`, { headers: T })) })
await step("77 O Jellyfin too slow", async () => { b.end(); settings({ jellyfin: { url: "http://extra:5070/slow", apiKey: key } }); b = open(); await b.hello; await starts("77 O Jellyfin too slow", { title: "Copper Lane" }); note("77 O seconds", String(out["77 O Jellyfin too slow"].at(-1).seconds)); await starts("77 O2 too slow, asked by TMDB id", { tmdb_id: 880002 }); note("77 O2 seconds", String(out["77 O2 too slow, asked by TMDB id"].at(-1).seconds)); b.end(); settings({ jellyfin: { url: J, apiKey: key } }); b = open(); await b.hello })

// ---- 3. finished, and refused
const shelfCopy = (rel, spec) => { const f = `${W}/media/${rel}`; fs.mkdirSync(f.replace(/\/[^/]*$/, ""), { recursive: true }); make(f, spec); sh("chmod", ["-R", "777", `${W}/media`]) }
const BIG = { size: "1920x1080", secs: 60 }
const refusedAs = async (app, name, r, ids) => { await push(app, name, r, ids) }
const gone = (dir, part) => { for (const f of fs.readdirSync(`${W}/media/${dir}`, { recursive: true })) if (String(f).includes(part) && /\.mkv$/.test(f)) fs.renameSync(`${W}/media/${dir}/${f}`, `${W}/files/set-aside-${Date.now()}-${part}.mkv`) }
const blocked = async (n) => until("the refusals", async () => { await refresh(); const q = [...await queue(sonarr), ...await queue(radarr)]; return q.length >= n && q.every((x) => x.trackedDownloadState === "importBlocked") }, { tries: 30, soft: true })
const N = (e) => `Lantern.Road.and.the.First.Winter.${e}.${X}`
const place = (e, spec) => shelfCopy(`tv/Lantern Road/Season ${+e.slice(1, 3)}/Lantern Road - ${e} - X WEBDL-1080p.mkv`, spec)
await step("91 set up", async () => {
  // Lantern Road is full on the shelf, episode 2 as a dub that came in while the good copy was refused, as reported
  for (const app of [sonarr, radarr]) for (const q of await queue(app)) if (q.sizeleft > 0) await app(`/queue/${q.id}?removeFromClient=true&blocklist=false`, { method: "DELETE", ok: true })
  gone("tv", "S01E02"); gone("tv", "Lantern.Road.S01E02"); for (let i = 1; i <= 8; i++) if (i !== 2 && !(await sonarr(`/episode/${eps["Lantern Road"][`1x${i}`].id}`)).hasFile) place(`S01E0${i}`, ENG)
  await command(sonarr, { name: "RescanSeries", seriesId: LR }); await importing(false)
  await push(sonarr, N("S01E02"), one(N("S01E02"), 5040, { ...ENG, ...BIG }, { listed: false }), { tvdbId: 990001 })
  const F = `The.Paper.Harbour.and.the.Winter.Tide.2024.${X}`, G = `The.Glass.Ferry.and.the.Long.Field.2024.${X}`
  await push(radarr, F, one(F, 2040, ENG, { listed: false }), { tmdbId: 770001 }); await push(radarr, G, one(G, 2040, { ...ENG, ...BIG }, { listed: false }), { tmdbId: 770005 })
  await sleep(8000); place("S01E02", DUB); shelfCopy("movies/The Glass Ferry (2024)/The Glass Ferry (2024) WEBDL-1080p.mkv", DUB)
  await command(sonarr, { name: "RescanSeries", seriesId: LR }); await command(radarr, { name: "RescanMovie", movieId: film["The Glass Ferry"].id }); nfos(); await scan()
  const s = await sonarr(`/series/${LR}`); note("Lantern Road on the shelf", `${s.statistics.episodeFileCount} of ${s.statistics.episodeCount}`)
  await importing(true); await blocked(3)
  for (const q of [...await queue(sonarr), ...await queue(radarr)]) note("the app says", `${q.title} ${q.status}/${q.trackedDownloadState} ${JSON.stringify(q.statusMessages?.flatMap((m) => m.messages))} id ${q.downloadId}`)
  const a = await ask("91 A nothing waiting", "media_diagnose_and_fix", { title: "Strada Lontana", dry_run: true }); note("91 A another full show, nothing waiting", a.before?.diagnosis?.summary ?? a)
})
const diag = async (label, tool, args) => { const r = await ask(label, tool, args), d = r.before?.diagnosis ?? r.diagnosis; note(label, { result: r.result, action: r.action, message: r.message, refused: r.refused, stuck: d?.stuck_reason, summary: d?.summary, next: r.next ?? d?.next, compared: d?.detail?.map?.((x) => ({ episode: x.episode ?? x.film, this_copy: x.this_copy, shelf_copy: x.shelf_copy, may_be_better: x.may_be_better })) }); return r }
await step("91 B", () => diag("91 B full shelf, one refused: status", "media_request_status", { title: "Lantern Road" }))
await step("91 C", () => diag("91 C the same, by TMDB id, only looking", "media_diagnose_and_fix", { tmdb_id: 880001, dry_run: true }))
await step("91 D", () => diag("91 D the same, for real", "media_diagnose_and_fix", { title: "Lantern Road", dry_run: false }))
await step("91 E", () => diag("91 E force_import_scan", "media_diagnose_and_fix", { title: "Lantern Road", action: "force_import_scan", dry_run: false }))
await step("91 E2", () => diag("91 E2 report_only", "media_diagnose_and_fix", { title: "Lantern Road", action: "report_only" }))
await step("91 E3", () => diag("91 E3 rescan (a fresh search)", "media_diagnose_and_fix", { title: "Lantern Road", action: "rescan", dry_run: false }))
await step("91 F", () => diag("91 F film, no copy on the shelf", "media_diagnose_and_fix", { title: "The Paper Harbour", dry_run: false }))
await step("91 G", () => diag("91 G film, the dub on the shelf", "media_diagnose_and_fix", { title: "The Glass Ferry", dry_run: false }))
await step("91 H", async () => { // does the step it names work?
  const q = (await queue(sonarr)).find((x) => x.title.includes("First.Winter")); const next = out["91 D the same, for real"]?.[0].result.next ?? out["91 B full shelf, one refused: status"]?.[0].result.diagnosis?.next
  const p = await ask("91 H following the named step", next?.tool ?? "media_manual_import", next?.arguments ?? { mode: "preview", service_id: LR, download_id: q?.downloadId }); note("91 H the named step, as given", p)
})
await step("91 I a pack", async () => {
  await importing(false); gone("tv", "S02E01"); gone("tv", "S02E02"); await command(sonarr, { name: "RescanSeries", seriesId: LR })
  await push(sonarr, N("S02"), release(N("S02"), 5040, { [`${N("S02E01")}.mkv`]: { ...ENG, ...BIG }, [`${N("S02E02")}.mkv`]: { ...ENG, ...BIG } }, { listed: false }), { tvdbId: 990001 }); await sleep(8000)
  place("S02E01", DUB); await command(sonarr, { name: "RescanSeries", seriesId: LR }); await importing(true); await blocked(5)
  await diag("91 I a pack refused too, one of its two episodes on the shelf", "media_diagnose_and_fix", { title: "Lantern Road", dry_run: true })
})
await step("91 J after the import he was pointed to", async () => {
  const q = (await queue(sonarr)).find((x) => x.title === N("S01E02")); const p = await ask("91 J preview", "media_manual_import", { mode: "preview", service_id: LR, download_id: q.downloadId }); console.log(JSON.stringify(tools.find((t) => t.name === "media_manual_import").parameters))
  const r = await ask("91 J import", "media_manual_import", { mode: "import", service_id: LR, download_id: q.downloadId, files: p.files.map((f) => ({ path: f.path, episode_ids: [eps["Lantern Road"]["1x2"].id] })) }); note("91 J import", r); await sleep(15000); await refresh(); const f = (await sonarr(`/episode/${eps["Lantern Road"]["1x2"].id}?includeEpisodeFile=true`)); note("91 J the shelf now holds", `${f.episodeFile?.relativePath} ${JSON.stringify(f.episodeFile?.languages?.map((l) => l.name))}`)
})
// ---- 4. grabs with the download program in trouble, and the tool that fills gaps
await step("90 G fill missing", async () => { for (const i of [7, 8, 9]) one(`Copper.Lane.S01E${String(i).padStart(2, "0")}.${X}`, 5040, ENG, { full: false }); const t = tools.find((x) => x.name === "media_fill_missing"); console.log(JSON.stringify(t?.parameters)); const props = t.parameters.properties; const args = { ...(props.service_id ? { service_id: CL } : { title: "Copper Lane" }), ...(props.kind ? { kind: "series" } : {}), ...(props.dry_run ? { dry_run: false } : {}) }; const r = await ask("90 G fill missing", "media_fill_missing", args); note("90 G fill missing", JSON.stringify(r).slice(0, 1500)); const q = await ask("90 G fill missing", "media_queue", { kind: "series", service_id: CL }); note("90 G media_queue shows", q.queue?.map((x) => `${x.queue_id} ${x.title}`)) })
await step("90 H download program down", async () => { one(`Lantern.Road.S01E01.PROPER.${X}`, 5040, ENG, { full: false }); sh("docker", ["stop", "qbit"]); const l = "90 H download program down"; await grab(l, "series", await pick(l, "series", LR, { episode_ids: [eps["Lantern Road"]["1x1"].id] }, "PROPER"), ep("Lantern Road", "1x1")); sh("docker", ["start", "qbit"]) })
b.end(); fs.writeFileSync(`${W}/out/media.json`, JSON.stringify(out, null, 1)); say("In short"); console.log(short.join("\n")); process.exit(0)
