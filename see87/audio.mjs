// Issue 80: a real Unmanic 0.4.0 set up as the report describes, with real Sonarr, Radarr and Jellyfin. MODE old: no rule to set.
import fs from "node:fs"
import { addFilm, addShow, ask, command, HERE, http, radarr, say, setupArr, sh, show, sleep, sonarr, until, W } from "./lib.mjs"
const CHANGED = true, AFTER = ["changed", "released"].includes(process.env.COPY), SCANS = process.env.SCANS === "on", LAST = process.env.STEPS === "encoder-last"
console.log({ copy: process.env.COPY, scans: process.env.SCANS, steps: process.env.STEPS })
const out = {}
// ---- films and episodes with made-up tracks
const D = 60, freq = { ita: 200, eng: 440, fra: 600, tgl: 700, und: 800 }
function make(file, { codec = "libx265", rate = "900k", audio, subs = [] }) {
  const a = ["-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=s=640x360:r=24:d=${D},noise=alls=25:allf=t`]
  audio.forEach(([l]) => a.push("-f", "lavfi", "-i", `sine=f=${freq[l]}:d=${D}`))
  const srt = `${W}/files/s.srt`; fs.writeFileSync(srt, "1\n00:00:01,000 --> 00:00:05,000\nun cartello\n"); subs.forEach(() => a.push("-i", srt))
  for (let i = 0; i < 1 + audio.length + subs.length; i++) a.push("-map", String(i))
  a.push("-c:v", codec, "-preset", "ultrafast", "-b:v", rate, "-c:a", "aac", "-b:a", "96k", ...(subs.length ? ["-c:s", "srt"] : []), "-disposition:a", "0")
  audio.forEach(([l, title, aside], i) => { if (aside) a.push(`-disposition:a:${i}`, "comment"); if (l !== "und") a.push(`-metadata:s:a:${i}`, `language=${l}`); if (title) a.push(`-metadata:s:a:${i}`, `title=${title}`) })
  subs.forEach(([l, forced], i) => a.push(`-metadata:s:s:${i}`, `language=${l}`, `-disposition:s:${i}`, forced ? "forced" : "0"))
  sh("ffmpeg", [...a, file])
}
function tracks(file) {
  if (!fs.existsSync(file)) return { missing: file }
  const s = JSON.parse(sh("ffprobe", ["-v", "error", "-show_streams", "-of", "json", file])).streams
  const md5 = sh("ffmpeg", ["-v", "error", "-i", file, "-map", "0:v:0", "-c", "copy", "-f", "md5", "-"]).trim()
  return { each_track: s.filter((x) => x.codec_type === "audio").map((x) => `${x.tags?.language} ${x.tags?.title ?? x.tags?.name ?? "(no name shown)"}${x.disposition.comment ? " [commentary flag]" : ""}, sound ${sh("ffmpeg", ["-v", "error", "-i", file, "-map", `0:${x.index}`, "-c", "copy", "-f", "md5", "-"]).trim().slice(4, 12)}`), size: fs.statSync(file).size, video: s.filter((x) => x.codec_type === "video").map((x) => x.codec_name).join(), video_md5: md5.slice(4, 16), audio: s.filter((x) => x.codec_type === "audio").map((x) => `${x.tags?.language ?? "untagged"}${x.tags?.title ? ` "${x.tags.title}"` : ""}${x.disposition.default ? " (default)" : ""}`), subtitles: s.filter((x) => x.codec_type === "subtitle").map((x) => `${x.tags?.language}${x.disposition.forced ? " forced" : ""}${x.disposition.default ? " default" : ""}`) }
}
const find = (dir, part) => { for (const e of fs.readdirSync(dir, { recursive: true })) if (e.includes(part) && /\.(mkv|mp4)$/.test(e)) return `${dir}/${e}`; return null }
// ---- Unmanic, set up as in the report
const U = (p, body) => http(`http://unmanic:8888/unmanic/api/v2${p}`, body === undefined ? {} : { method: "POST", body })
await until("Unmanic", () => U("/version/read"), { tries: 80 }); console.log("Unmanic", (await U("/version/read")).version)
const PL = ["ignore_under_size", "video_transcoder", "reorder_audio_streams_by_language", "reject_files_larger_than_original"]
for (const id of PL) {
  const index = await http(`https://api.github.com/repos/Unmanic/unmanic-plugins/contents/${id}?ref=repo`, { headers: { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } })
  const f = index.find((x) => x.name.endsWith(".zip")); const zip = Buffer.from(await (await fetch(f.download_url)).arrayBuffer())
  const body = Buffer.concat([Buffer.from(`--see\r\nContent-Disposition: form-data; name="fileName"; filename="${f.name}"\r\nContent-Type: application/zip\r\n\r\n`), zip, Buffer.from("\r\n--see--\r\n")])
  await until(`plugin ${f.name}`, async () => { const r = await fetch("http://unmanic:8888/unmanic/api/v2/upload/plugin/file", { method: "POST", headers: { "Content-Type": "multipart/form-data" }, body }); console.log("plugin", f.name, r.status); return r.ok }, { tries: 10 })
}
const lib = async (id, name, path) => U("/settings/library/write", { library_config: { id, name, path, enable_scanner: SCANS, enable_inotify: true, priority_score: 0, tags: [], locked: false, enable_remote_only: false }, plugins: { enabled_plugins: PL.map((plugin_id) => ({ library_id: id, plugin_id, name: plugin_id, description: "", icon: "", has_config: false })) } })
// Unmanic takes a moment to know a plugin it was just given
const made = async () => (await U("/settings/libraries")).libraries.some((l) => l.name === "Movies")
await until("the TV library", async () => { await lib(1, "TV Shows", "/library/tv"); return true }, { tries: 10 }); await until("the film library", async () => { if (!(await made())) await lib(0, "Movies", "/library/movies"); return made() }, { tries: 10 })
const libs = (await U("/settings/libraries")).libraries; console.log("libraries", libs.map((l) => `${l.id} ${l.name} ${l.path}`).join("; "))
const set = async (plugin_id, library_id, values) => { const { settings } = await U("/plugins/info", { plugin_id, library_id }); for (const s of settings) if (s.key in values) s.value = values[s.key]; await U("/plugins/settings/update", { plugin_id, library_id, settings }) }
for (const { id } of libs) {
  await set("ignore_under_size", id, { minimum_file_size: "4MB" })
  await set("video_transcoder", id, { video_codec: "hevc", video_encoder: "libx265", mode: "standard", preset: "ultrafast", constant_quality_scale: id === 1 ? "8" : "36", ...(LAST ? { keep_container: false, dest_container: "mkv" } : {}) }) // episodes come out bigger, films smaller
  await set("reorder_audio_streams_by_language", id, { "Search String": "eng" })
  await set("reject_files_larger_than_original", id, { if_end_result_file_is_still_larger_mark_as_ignore: true })
  const order = { "library_management.file_test": PL, "worker.process": LAST ? ["reorder_audio_streams_by_language", "reject_files_larger_than_original", "video_transcoder"] : ["video_transcoder", "reorder_audio_streams_by_language", "reject_files_larger_than_original"], "postprocessor.file_move": ["reject_files_larger_than_original"] }
  for (const [plugin_type, want] of Object.entries(order)) {
    const { results } = await U("/plugins/flow", { library_id: id, plugin_type }); const by = Object.fromEntries(results.map((r) => [r.plugin_id, r]))
    const plugin_flow = want.filter((w) => by[w]).map((w) => by[w]); await U("/plugins/flow/save", { library_id: id, plugin_type, plugin_flow })
    console.log(id, plugin_type, plugin_flow.map((x) => x.plugin_id).join(" > "))
  }
}
const group = (await U("/settings/worker_groups")).worker_groups[0] ?? {} // a fresh Unmanic has none, and nothing runs without one
await U("/settings/worker_group/write", { ...group, id: group.id ?? 0, locked: false, name: group.name ?? "see", number_of_workers: 2, worker_event_schedules: [], tags: [] })
await until("Unmanic's workers", async () => (await U("/workers/status")).workers_status.length > 0, { tries: 40 })
show((await U("/plugins/info", { plugin_id: "video_transcoder", library_id: 1 })).settings.filter((s) => ["video_codec", "video_encoder", "constant_quality_scale", "mode"].includes(s.key)).map((s) => `${s.key}=${s.value}`))
// ---- Jellyfin, with a key for the Butler as his setup asks
const J = "http://jellyfin:8096", A = (t) => ({ Authorization: `MediaBrowser Client="see", Device="see", DeviceId="see", Version="1"${t ? `, Token="${t}"` : ""}` })
await until("Jellyfin", () => http(`${J}/Startup/Configuration`, { headers: A() }), { tries: 60 })
await http(`${J}/Startup/Configuration`, { method: "POST", body: { UICulture: "en-US", MetadataCountryCode: "US", PreferredMetadataLanguage: "en" }, headers: A() })
await http(`${J}/Startup/User`, { headers: A() }); await http(`${J}/Startup/User`, { method: "POST", body: { Name: "see", Password: "see" }, headers: A() }); await http(`${J}/Startup/Complete`, { method: "POST", headers: A() })
const login = await http(`${J}/Users/AuthenticateByName`, { method: "POST", body: { Username: "see", Pw: "see" }, headers: A() }), T = A(login.AccessToken)
await http(`${J}/Auth/Keys?app=see`, { method: "POST", headers: T }); const key = (await http(`${J}/Auth/Keys`, { headers: T })).Items[0].AccessToken
const cred = `${W}/bundle/mcp/media-credentials.json`; fs.writeFileSync(cred, JSON.stringify({ ...JSON.parse(fs.readFileSync(cred, "utf8")), jellyfin: { url: J, apiKey: key } }))
// ---- Sonarr and Radarr
await setupArr(sonarr, "/tv"); await setupArr(radarr, "/movies")
const copper = await addShow(990002, "Copper Lane"), strada = await addShow(990003, "Strada Lontana"), lantern = await addShow(990001, "Lantern Road")
const film = {}; for (const [id, t] of [[770003, "Tin Compass"], [770004, "Il Faro Spento"], [770005, "The Glass Ferry"], [770006, "Blue Kite Hill"], [770001, "The Paper Harbour"], [770002, "Quiet Orchard"], [770007, "Amber Signal"], [770008, "Lago Nero"], [770009, "Harvest Bell"], [770010, "Cobalt Pier"], [770011, "Silver Monsoon"], [770012, "Willow Gate"], [770013, "Marble Coast"], [770014, "Winter Ferryman"], [770015, "Little Beacon"]]) film[t] = await addFilm(id, t)
await until("episodes", async () => (await sonarr(`/episode?seriesId=${copper.id}`)).length === 12 && (await sonarr(`/episode?seriesId=${strada.id}`)).length === 2)
for (const [app] of [[sonarr], [radarr]]) { const c = await app("/config/mediamanagement"); await app(`/config/mediamanagement/${c.id}`, { method: "PUT", body: { ...c, setPermissionsLinux: true, chmodFolder: "777" } }) }
const before = {}
const spot = (name) => /S\d\dE\d\d/.test(name) ? [`${W}/media/tv`, sonarr, "DownloadedEpisodesScan"] : [`${W}/media/movies`, radarr, "DownloadedMoviesScan"]
const shelfFile = (name) => { const [dir] = spot(name); const ep = /S\d\dE\d\d/.exec(name); const title = ep ? name.split(".S0")[0] : name.split(".2024")[0]; const t = title.replaceAll(".", " "); const d = fs.readdirSync(dir).find((x) => x.startsWith(t)); return d ? find(`${dir}/${d}`, ep ? ep[0] : "") : null }
// A new file arrives as it does at home: it lands in the downloads folder, and Sonarr or Radarr moves it onto the shelf.
async function arrive(names) {
  for (const [name, spec] of Object.entries(names)) {
    fs.mkdirSync(`${W}/downloads/${name}`, { recursive: true }); const f = `${W}/downloads/${name}/${name}.${spec.ext ?? "mkv"}`
    make(f, spec); before[name] = tracks(f); sh("chmod", ["-R", "777", `${W}/downloads/${name}`])
    const [, app, cmd] = spot(name); await command(app, { name: cmd, path: `/downloads/${name}`, importMode: "Move" })
    const s = await until(`${name} on the shelf`, () => shelfFile(name), { tries: 20, soft: true }); console.log(`${name}: ${s ? "imported" : "NOT imported"}`)
  }
}
async function idle() {
  let quiet = 0
  const ok = await until("Unmanic to finish", async () => { const p = await U("/pending/tasks", { start: 0, length: 10 }); const busy = (await U("/workers/status")).workers_status.some((w) => !w.idle); quiet = p.recordsTotal || busy ? 0 : quiet + 1; return quiet >= 10 }, { tries: 300, every: 3000, soft: true })
  if (!ok) { show(await U("/pending/tasks", { start: 0, length: 10 })); show(await U("/workers/status")); console.log(sh("docker", ["logs", "--tail", "80", "unmanic"])); throw new Error("Unmanic did not finish") }
}
const compare = (label, names) => { say(label); const r = {}; for (const n of names) { const f = shelfFile(n); const b = before[n], a = f ? tracks(f) : { missing: true }; r[n] = { name: f, before: b, after: a, same_picture: a.video_md5 === b.video_md5, starts_with: a.audio?.[0] }; console.log(`${n}\n   before ${b.size} ${b.video} | ${b.audio.join(", ")} | ${b.subtitles.join(", ") || "no subtitles"}\n   after  ${a.size} ${a.video} | ${a.audio?.join(", ")} | ${a.subtitles?.join(", ") || "no subtitles"}\n   same picture: ${r[n].same_picture}`) } out[label] = r; return r }
const history = async () => { const h = await U("/history/tasks", { start: 0, length: 50, search_value: "", status: "all", order_by: "finish_time", order_direction: "desc" }); console.log(h.results.map((t) => `${t.task_label} ${t.task_success ? "success" : "FAILED"}`).join("\n")); return h.results }
const log = async (t) => { const l = await U("/history/task/log", { task_id: t.id }).catch((e) => String(e)); return JSON.stringify(l).replace(/<[^>]+>/g, "").replace(/\\n/g, "\n") }
const marks = () => sh("bash", ["-c", `find ${W}/media -name '.unmanic*' -type f -print -exec cat {} + 2>/dev/null || true`])

// ---- as reported, before any rule
const L = (e) => `Copper.Lane.S01E${e}.1080p.WEB-DL.x265-SEE`
const big = { audio: [["ita"], ["eng"]], subs: [["ita", true], ["eng"]] }, small = { ...big, rate: "250k" }
await arrive({ [L("01")]: big, [L("02")]: small, "Tin.Compass.2024.1080p.WEB-DL.x265-SEE": big })
await sleep(15000); await idle()
compare("A. no rule: a large episode, a small one and a large film, Italian first", [L("01"), L("02"), "Tin.Compass.2024.1080p.WEB-DL.x265-SEE"])
const h = await history(); if (h[0]) console.log((await log(h[h.length - 1])).split("\n").filter((l) => /reset|original|cache file|runner|stream|size/i.test(l)).slice(0, 40).join("\n"))
console.log("Unmanic's marks:\n" + marks())

// ---- a film that came while nobody watched the shelf: still H.264, so Unmanic would re-encode it if it looked
const BEACON = "Little.Beacon.2024.1080p.WEB-DL.x265-SEE", FERRY = "Winter.Ferryman.2024.1080p.WEB-DL.H264-SEE", COAST = "Marble.Coast.2024.1080p.WEB-DL.H264-SEE", GATE = "Willow.Gate.2024.1080p.WEB-DL.x265-SEE", MONSOON = "Silver.Monsoon.2024.1080p.WEB-DL.H264-SEE", BELL = "Harvest.Bell.2024.1080p.WEB-DL.H264-SEE", NERO = "Lago.Nero.2024.1080p.WEB-DL.H264-SEE", PIER = "Cobalt.Pier.2024.1080p.WEB-DL.H264-SEE"
if (!SCANS) { sh("docker", ["stop", "unmanic"]); await arrive({ [BELL]: { ...big, codec: "libx264" } }); sh("docker", ["start", "unmanic"]); await until("Unmanic again", async () => (await U("/workers/status")).workers_status.length > 0, { tries: 80 }); await sleep(30000); await idle(); compare("A2. a film nobody looked at", [BELL]) }

// ---- the Butler sets the rule
say("B. the Butler's tool")
const words = "strip the wrong audio and make English the default"
out.tool = ask([{ who: "family", tool: "media_audio_rule", args: { action: "read" } }, { who: "family", tool: "media_audio_rule", args: { action: "set" } }, { who: "friend", tool: "media_audio_rule", args: { action: "set", dry_run: false, owner_words: words } }, { who: "family", tool: "media_audio_rule", args: { action: "set", dry_run: false } }, { who: "family", tool: "media_audio_rule", args: { action: "set", dry_run: false, owner_words: words } }, { who: "family", tool: "media_audio_rule", args: { action: "read" } }])
show(out.tool)
const on = out.tool.some((c) => c.args.owner_words && c.who === "family" && !c.result.refused && !c.result.no_such_tool && !c.result.error)
console.log("rule set:", on)
const news = {
  [L("03")]: big, [L("04")]: small,
  [L("05")]: { ...big, codec: "libx264" }, // Unmanic would re-encode this one, and at this quality it comes out bigger
  [L("11")]: { ext: "mp4", codec: "libx264", audio: [["ita"], ["eng"]] }, // the same, as an mp4
  [L("06")]: { audio: [["eng"]], codec: "libx264" },
  [L("07")]: { audio: [["fra"], ["eng"], ["eng", "Director commentary"]] },
  [L("08")]: { audio: [["ita"], ["und"]] },
  [L("09")]: { audio: [["ita"], ["eng"], ["und"]] },
  "Strada.Lontana.S01E01.1080p.WEB-DL.x265-SEE": { audio: [["ita"], ["eng"]] },
  "Strada.Lontana.S01E02.1080p.WEB-DL.x265-SEE": { audio: [["ita"]] },
  "Il.Faro.Spento.2024.1080p.WEB-DL.x265-SEE": { ...small },
  "The.Glass.Ferry.2024.1080p.WEB-DL.x265-SEE": { audio: [["ita"]] },
  "Blue.Kite.Hill.2024.1080p.WEB-DL.x265-SEE": { audio: [["tgl"], ["eng"]], rate: "250k" },
  "Lantern.Road.S01E01.1080p.WEB-DL.x265-SEE": big, // the first file of a show, in folders made for it
  "The.Paper.Harbour.2024.1080p.WEB-DL.H264-SEE": { ...big, codec: "libx264" }, // re-encoded smaller, and the audio as well
  "Amber.Signal.2024.1080p.WEB-DL.H264-SEE": { codec: "libx264", audio: [["eng"]], subs: [["ita"], ["eng"]] }, // audio already right; only a re-encode, and no subtitle marked
  "Quiet.Orchard.2024.1080p.WEB-DL.H264-SEE": { ...small, codec: "libx264" }, // small: its audio only, no re-encode
  [GATE]: { audio: [["ita"], ["eng", "Commentary"]], rate: "250k" }, // nothing to fix, and only the reorder step would want it
  [MONSOON]: { codec: "libx264", audio: [["tgl", "Main"], ["eng"], ["tgl", "Commentary by the sound engineer"]], subs: [["tgl"], ["eng"]] }, // Radarr says English, TMDB says Tagalog; due a re-encode
  [NERO]: { ...big, codec: "libx264" }, // made in Italy, and due a re-encode
  [BEACON]: { ext: "mp4", audio: [["ita", "Main"], ["eng", "Commentary"]], rate: "250k" }, // the same as an mp4, too small for a re-encode
  [FERRY]: { codec: "libx264", audio: [["ita"], ["eng", "Extra", true]] }, // its only English is a commentary by its flag alone, which the reorder step clears
  [COAST]: { ext: "mp4", codec: "libx264", audio: [["ita", "Main"], ["eng", "Commentary"]] }, // its only English is a commentary, and ffmpeg can't see that in an mp4
  [PIER]: { ext: "mp4", codec: "libx264", audio: [["ita"], ["eng"]] }, // another kind of file, due a re-encode
}
await arrive(news); await sleep(15000); await idle()
if (SCANS) for (const nth of [1, 2]) { await U("/pending/rescan", {}); await sleep(30000); await idle(); console.log("library scan", nth, "done") }
compare(on ? "C. with the rule: new files" : "C. no rule could be set: new files", Object.keys(news)); const C = out[on ? "C. with the rule: new files" : "C. no rule could be set: new files"]
for (const t of await history()) if (/S01E05|S01E06|Harbour|Orchard/.test(t.task_label)) console.log(`-- ${t.task_label}: ` + [...new Set((await log(t)).split("\n").filter((l) => /^(Resetting|  - (Original|Cache) File|ffmpeg )/.test(l)).map((l) => l.slice(0, 260)))].join("\n   ")); console.log("Unmanic's marks:\n" + marks())
if (on) {
  say("D. what his tool says about them, and the files already on the shelf")
  await command(sonarr, { name: "RescanSeries", seriesId: copper.id }); await command(radarr, { name: "RescanMovie", movieId: film["Tin Compass"].id })
  out.after = ask([{ who: "family", tool: "media_audio_rule", args: { action: "read" } }, { who: "family", tool: "media_audio_rule", args: { action: "read", kind: "series", service_id: copper.id } }, { who: "family", tool: "media_audio_rule", args: { action: "fix_shelf" } }, { who: "family", tool: "media_audio_rule", args: { action: "fix_shelf", dry_run: false, owner_words: words } }]); show(out.after)
  await sleep(15000); await idle()
  compare("E. the first three after fix_shelf", [L("01"), L("02"), "Tin.Compass.2024.1080p.WEB-DL.x265-SEE"])
}
// ---- how often each file went through the encoder
const encodes = {}; for (const t of await history()) { const l = await log(t); encodes[t.task_label] = (encodes[t.task_label] ?? 0) + (new Set(l.match(/ffmpeg [^\n"]*-c:v:0 libx265[^\n"]*/g) ?? [])).size }
say("times each file was encoded"); show(encodes)
if (on && !SCANS) compare("E2. the film nobody looked at, after fix_shelf", [BELL])
// ---- what Jellyfin starts with, for a person with no language preference
say("F. what Jellyfin starts with")
const none = { EnableInternetProviders: false, TypeOptions: [] }
for (const [n, t, p] of [["TV", "tvshows", "/media/tv"], ["Films", "movies", "/media/movies"]]) await http(`${J}/Library/VirtualFolders?name=${n}&collectionType=${t}&paths=${encodeURIComponent(p)}&refreshLibrary=true`, { method: "POST", body: { LibraryOptions: { ...none, PathInfos: [{ Path: p }] } }, headers: T })
const items = async () => (await http(`${J}/Items?userId=${login.User.Id}&recursive=true&includeItemTypes=Episode,Movie&fields=Path,MediaStreams`, { headers: T })).Items
await until("Jellyfin to read the files", async () => { const i = await items(); return i.length >= (SCANS ? 27 : 28) && i.every((x) => x.MediaStreams?.length) }, { tries: 60, soft: true })
async function starts(label) { const list = []
for (const i of await items()) { const m = (await http(`${J}/Items/${i.Id}/PlaybackInfo?userId=${login.User.Id}`, { method: "POST", body: {}, headers: T })).MediaSources[0]; const l = (n) => { const s = m.MediaStreams.find((x) => x.Index === n && x.Type !== "Video"); return s ? `${s.Language ?? "untagged"}${s.Title ? ` "${s.Title}"` : ""}${s.IsForced ? " forced" : ""}` : "none" }; list.push({ file: m.Path.split("/").pop(), audio: l(m.DefaultAudioStreamIndex), subtitle: l(m.DefaultSubtitleStreamIndex) }) }
console.log(label); console.table(list.sort((a, b) => a.file.localeCompare(b.file))); return list }
out.jellyfin = await starts("as they came through")
// ---- does Unmanic's next library scan bring back a re-encode that was thrown away?
const SHOWN = [BEACON, FERRY, COAST, GATE, NERO, MONSOON, PIER, "Amber.Signal.2024.1080p.WEB-DL.H264-SEE", "The.Paper.Harbour.2024.1080p.WEB-DL.H264-SEE", "Quiet.Orchard.2024.1080p.WEB-DL.H264-SEE"]
for (const l of (await U("/settings/libraries")).libraries) { const { library_config } = await U("/settings/library/read", { id: l.id }); await U("/settings/library/write", { library_config: { ...library_config, enable_scanner: true } }) }
for (const nth of ["first", "second"]) {
  await U("/pending/rescan", {}); await sleep(30000); await idle(); compare(`H. the films after Unmanic's ${nth} library scan`, SHOWN)
  await http(`${J}/Library/Refresh`, { method: "POST", headers: T }); await sleep(60000); out[`jellyfin after the ${nth} scan`] = await starts(`what Jellyfin starts with after the ${nth} scan`)
}
if (on) {
  say("G. the rule turned off again")
  out.off = ask([{ who: "family", tool: "media_audio_rule", args: { action: "set", enabled: false, dry_run: false, owner_words: "stop doing that" } }, { who: "family", tool: "media_audio_rule", args: { action: "read" } }]); show(out.off)
  await arrive({ [L("10")]: big }); await sleep(15000); await idle(); compare("G. a new file with the rule off", [L("10")])
}
fs.writeFileSync(`${W}/out/audio.json`, JSON.stringify(out, null, 1))

// ---- what each release was expected to show; the run is red only when it shows something else
const v = +(await import("./lib.mjs")).env.IMG.split(".").pop(), works = true
const a1 = (n) => C[n]?.after.audio?.map((x) => x.replace(" (default)", "")).join(), j = (part) => { const x = out.jellyfin.find((f) => f.file.includes(part)); return `${x?.audio}/${x?.subtitle}` }, H = "The.Paper.Harbour.2024.1080p.WEB-DL.H264-SEE", Q = "Quiet.Orchard.2024.1080p.WEB-DL.H264-SEE", R = "Lantern.Road.S01E01.1080p.WEB-DL.x265-SEE"
const saw = {
  "the Butler can set the rule": on,
  "large episode: English only": a1(L("03")) === "eng", "small episode": a1(L("04")) === "eng", "first file of a new show": a1(R) === "eng",
  "large film": a1(H) === "eng" && H in C, "small film, not re-encoded": a1(Q) === "eng" && C[Q].same_picture,
  "Jellyfin starts them in English with no forced subtitle": ["S01E03", "S01E04", "Lantern", "Orchard"].every((x) => j(x) === "eng/none"),
}
const inFilms = (t) => fs.readdirSync(`${W}/media/movies`, { recursive: true }).filter((e) => e.includes(t) && /\.(mkv|mp4|part|avi)$|-audio$/.test(e)), enc = (n) => Object.entries(encodes).filter(([k]) => k.includes(n)).reduce((x, [, c]) => x + c, 0)
const AMBER = "Amber.Signal.2024.1080p.WEB-DL.H264-SEE", E2 = out["E2. the film nobody looked at, after fix_shelf"]?.[BELL]
// What #116 and the rest of #80 are about: wrong on the released copy with scans off.
const fixedNow = {
  "116: the large film keeps its re-encode and is English only": C[H].after.video === "hevc" && a1(H) === "eng", "116: so does the mp4": C[PIER].after.video === "hevc" && a1(PIER) === "eng",
  "116: the large film was encoded once": enc("Harbour") === 1,
  "80: Jellyfin opens the re-encoded film with no subtitle": j("Amber") === "eng/none" && C[AMBER].after.video === "hevc",
  "small files never went to the encoder": enc("Orchard") === 0 && enc("S01E03") === 0 && enc("S01E04") === 0,
}
const always = {
  "a re-encode that came out bigger is turned down": C[L("05")].same_picture && C[L("06")].same_picture, "a bigger re-encode of an mp4 too, and it stays an mp4 in English": C[L("11")].same_picture && a1(L("11")) === "eng" && C[L("11")].name.endsWith(".mp4"), "commentary kept": C[L("07")].after.audio.some((x) => x.includes("commentary")),
  "untagged kept": C[L("08")].after.audio.length === 2 && C[L("09")].after.audio.includes("untagged"), "foreign, unclear and no-English titles untouched": Object.keys(C).filter((n) => /Strada|Faro|Glass\.Ferry|Kite/.test(n)).every((n) => C[n].before.audio.length === C[n].after.audio.length && C[n].same_picture),
  "an Italian film due a re-encode gets it and keeps its own audio": C[NERO].after.video === "hevc" && C[NERO].after.audio.length === 2,
  "one file per film": Object.keys(film).every((t) => inFilms(t.replace(/^The /, "")).length === 1 || (SCANS && t === "Harvest Bell")),
  "every subtitle still there": [H, Q, AMBER, NERO, L("03"), L("05")].every((n) => C[n].after.subtitles?.length === C[n].before.subtitles?.length),
  ...(E2 ? { "nobody had touched that film": out["A2. a film nobody looked at"][BELL].same_picture, "fix_shelf changed the audio only": E2.same_picture && E2.after.audio.length === 1 } : {}),
  ...(CHANGED ? { "library scans change none of it": SHOWN.every((n) => out[`H. the films after Unmanic's second library scan`][n].after.video_md5 === C[n].after.video_md5) } : {}),
}
console.log("the Italian film opens in", j("Lago"), "(Unmanic's own reorder step decides that)"); console.log("the re-encode: the re-encode of the large film is", C[H].after.video === "hevc" ? "kept" : "thrown away")
say(`alpha.${v}`); 
const later = out["jellyfin after the second scan"], jl = (part) => { const x = later.find((f) => f.file.includes(part)); return `${x?.audio}/${x?.subtitle}` }, runs = Object.fromEntries((await history()).reduce((m, t) => m.set(t.task_label, (m.get(t.task_label) ?? 0) + 1), new Map()))
const order = (n) => C[n].after.audio.map((x) => x.replace(" (default)", "")).join()
const foreign = {
  "121: the re-encoded Italian film opens as an untouched one does": C[NERO].after.video === "hevc" && order(NERO) === "ita,eng" && j("Lago") === j("Faro") && j("Lago").startsWith("ita/"),
  "121: so does the one of unclear origin": C[MONSOON].after.video === "hevc" && order(MONSOON) === 'tgl "Main",eng,tgl "Commentary by the sound engineer"' && j("Monsoon") === 'tgl "Main"/none',
  "121: an English mp4 whose only English is a commentary keeps its main track first": C[COAST].after.video === "hevc" && order(COAST).replace(/ "[^"]*"/g, "") === "ita,eng",
  "121: so does one whose commentary is known by its flag": C[FERRY].after.video === "hevc" && order(FERRY) === 'ita,eng "Extra"',
  "lost track: a small mp4, no re-encode, keeps both tracks": C[BEACON].same_picture && enc("Beacon") === 0 && order(BEACON).replace(/ "[^"]*"/g, "") === "ita,eng",
  "121: and after two library scans": jl("Lago") === j("Faro") && jl("Monsoon") === 'tgl "Main"/none',
  "121: Unmanic worked on them once": enc("Lago") === 1 && runs["Lago.Nero.2024.1080p.WEB-DL.H264-SEE.mkv"] === 1 && runs["Silver.Monsoon.2024.1080p.WEB-DL.H264-SEE.mkv"] === 1 && !runs["Strada.Lontana.S01E01.1080p.WEB-DL.x265-SEE.mkv"],
  "121: a film whose only English is a commentary isn't touched": !runs[GATE + ".mkv"] && C[GATE].same_picture && order(GATE) === 'ita,eng "Commentary"' && j("Willow").startsWith("ita/"),
}
for (const [n, what] of [[FERRY, "mkv, re-encoded"], [COAST, "mp4, re-encoded"], [BEACON, "mp4, not re-encoded"]]) console.log(`LOST TRACK? ${n} (${what}; made in English, main track Italian, only English track a commentary; library scan ${SCANS ? "on" : "off"})\n   arrived: ${C[n].before.video} | ${C[n].before.each_track.join(" | ")}\n   shelf:   ${C[n].after.video} | ${C[n].after.each_track.join(" | ")}\n   the encoder ran on it ${enc(n)} times; ${C[n].after.each_track.some((t) => t.startsWith("ita")) ? "main track kept" : "MAIN TRACK LOST"}`); console.log("opens in", { faro: j("Faro"), lago: j("Lago"), monsoon: j("Monsoon"), lagoLater: jl("Lago"), monsoonLater: jl("Monsoon") }, runs)
show({ ...saw, ...always, ...fixedNow, ...foreign }); const wrong = [...(AFTER ? Object.entries(foreign).filter(([, ok]) => !ok) : foreign["121: the re-encoded Italian film opens as an untouched one does"] && !LAST ? [["already right before the change", foreign]] : []), ...(CHANGED ? Object.entries(fixedNow).filter(([, ok]) => !ok) : SCANS || LAST ? [] : Object.entries(fixedNow).some(([k, ok]) => ok && !k.includes("encoded once")) ? [["the released copy already does part of this", fixedNow]] : []), ...Object.entries(saw).filter(([, ok]) => ok !== works), ...Object.entries(always).filter(([, ok]) => !ok)]
console.log(wrong.length ? `NOT AS EXPECTED: ${JSON.stringify(wrong)}` : "as expected for this release"); process.exitCode = wrong.length ? 1 : 0
