// Issues 185, 186, 188 and 192: a title with an episode or a year in it, asked of the Butler's own tools through his own program. Real Sonarr, Radarr
// and Jellyfin, made-up titles. Jellyseerr and Prowlarr are stand-ins. Nothing here judges: it writes down what was sent and what came back.
import fs from "node:fs"; import { spawn } from "node:child_process"; import readline from "node:readline"; import { fileURLToPath } from "node:url"
import { addFilm, addShow, command, env, http, radarr, say, setupArr, sh, sleep, sonarr, until, W } from "../see87/lib.mjs"
const HERE = fileURLToPath(new URL(".", import.meta.url)), rows = []
sh("docker", ["run", "-d", "--name", "extra", "--network", "see", "-v", `${W}/files:/files:ro`, "-v", `${HERE}:/see110:ro`, "node:22-bookworm-slim", "node", "/see110/episode-extra.mjs"])
sh("docker", ["run", "-d", "--name", "index", "--network", "see", "-v", `${W}/files:/files:ro`, "-v", `${HERE}:/see110:ro`, "node:22-bookworm-slim", "node", "/see110/extra.mjs"])
const cred = `${W}/bundle/mcp/media-credentials.json`, X = "0123456789abcdef0123456789abcdef"
const settings = (x) => fs.writeFileSync(cred, JSON.stringify({ sonarr: { url: "http://sonarr:8989", apiKey: X }, radarr: { url: "http://radarr:7878", apiKey: X }, jellyseerr: { url: "http://extra:5070/seerr", apiKey: "x" }, prowlarr: { url: "http://extra:5070/prowlarr", apiKey: "x" }, ...x }))
function open() {
  const c = spawn("docker", ["run", "--rm", "-i", "--network", "see", "--user", "10001:10001", "--mount", `type=bind,src=${W}/bundle,dst=/home/ouro/AgentBundles/${env.AGENT}.ouro`, "--mount", `type=bind,src=${HERE},dst=/see110,ro`, "--entrypoint", "node", env.IMG, "/see110/session.cjs", env.AGENT], { stdio: ["pipe", "pipe", "pipe"] })
  let err = ""; c.stderr.on("data", (d) => err = (err + d).slice(-3000)); const lines = [], wait = []
  readline.createInterface({ input: c.stdout }).on("line", (l) => { if (!l.startsWith("@@")) return; const x = JSON.parse(l.slice(2)); wait.length ? wait.shift()(x) : lines.push(x) })
  const next = () => lines.length ? lines.shift() : new Promise((ok, no) => { wait.push(ok); c.once("close", () => no(new Error(`the Butler's program ended: ${err}`))) })
  return { hello: next(), call: async (tool, args) => { c.stdin.write(JSON.stringify({ tool, args }) + "\n"); return next() }, end: () => c.stdin.end() }
}
let b; const begin = async (x) => { b?.end(); settings(x); b = open(); return b.hello }
const wrote = () => sh("docker", ["logs", "extra"]).split("\n").filter((l) => /^50(81|83|70) (PUT|POST|DELETE)/.test(l))
const brief = (x) => ({ refused: x.refused, found: x.found, playable: x.playable, reason: x.reason, result: x.result, title: x.title ?? x.request?.title, kind: x.kind ?? x.request?.kind, tmdb_id: x.tmdb_id ?? x.request?.tmdb_id, request: x.request?.id, episode_asked: x.episode_asked, before_saying_ready: x.before_saying_ready, summary: x.diagnosis?.summary, message: x.message, about: x.about, note: x.note, next: x.next ?? x.diagnosis?.next,
  matches: x.library_matches?.map((i) => `${i.kind} ${i.title} ${i.year ?? ""} ${i.match ?? ""}`), candidates: x.candidates?.map((i) => `${i.kind} ${i.title} ${i.tmdb_id}`), lookup: x.lookup_candidates?.map((i) => `${i.kind} ${i.title}`), items: x.items?.map((i) => `${i.kind} ${i.title} ${i.year} ${i.on_shelf}`), notes: x.notes, keys: Object.keys(x) })
const S = "media_search", R = "media_request_status", P = "media_play_or_resolve", F = "media_diagnose_and_fix"
async function ask(label, tool, args) {
  const before = wrote().length, r = await b.call(tool, args), x = r.result ?? {}, writes = wrote().slice(before)
  const row = { label, tool, args, seconds: r.seconds, ...brief(x), writes, result: x }
  rows.push(row); const { result, keys, ...short } = row; say(label); console.log(JSON.stringify(short, null, 1)); return x
}
const each = async (label, args, tools = [P, R]) => { for (const t of tools) await ask(`${label} [${t.slice(6)}]`, t, args) }
const words = (label, title, more = {}) => ask(`${label} [search]`, S, { query: title, ...more })
const all3 = async (label, title) => { await each(label, { title }); await words(label, title) }
const step = async (label, fn) => { try { await fn() } catch (e) { console.log(`!! ${label}:`, e.stack); rows.push({ label, before_saying_ready: `DID NOT RUN: ${e.message.slice(0, 300)}` }) } }
// ---- titles and files
function make(file, audio, subs = []) {
  fs.mkdirSync(file.replace(/\/[^/]*$/, ""), { recursive: true }); const srt = `${W}/files/s.srt`; fs.writeFileSync(srt, "1\n00:00:01,000 --> 00:00:05,000\nun cartello\n")
  const a = ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=5:d=170"]; audio.forEach((_, i) => a.push("-f", "lavfi", "-i", `sine=f=${300 + 100 * i}:d=170`)); subs.forEach(() => a.push("-i", srt))
  for (let i = 0; i < 1 + audio.length + subs.length; i++) a.push("-map", String(i))
  a.push("-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-c:s", "srt", "-disposition:a", "0"); audio.forEach((l, i) => l && a.push(`-metadata:s:a:${i}`, `language=${l}`)); subs.forEach(([l, f], i) => a.push(`-metadata:s:s:${i}`, `language=${l}`, `-disposition:s:${i}`, f ? "forced" : "0")); sh("ffmpeg", [...a, file])
}
const nfo = (dir, kind, title, ids, year) => fs.writeFileSync(`${dir}/${kind}.nfo`, `<?xml version="1.0"?><${kind}><title>${title}</title><year>${year}</year>${ids.map(([t, i]) => `<uniqueid type="${t}">${i}</uniqueid><${t}id>${i}</${t}id>`).join("")}</${kind}>`)
await setupArr(sonarr, "/tv"); await setupArr(radarr, "/movies")
fs.writeFileSync(`${W}/files/indexer.json`, JSON.stringify([{ title: "Nobody.Asked.2024.1080p.WEB-DL.H264-SEE", cat: 2040, file: "none.torrent", size: 90000000 }, { title: "Nobody.Asked.S01E02.1080p.WEB-DL.H264-SEE", cat: 5040, file: "none2.torrent", size: 90000000 }]))
for (const [app, cats] of [[sonarr, [5000, 5040]], [radarr, [2000, 2040]]]) { const t = (await app("/indexer/schema")).find((x) => x.implementation === "Torznab"); for (const f of t.fields) { if (f.name === "baseUrl") f.value = "http://index:5070/torznab"; if (f.name === "apiPath") f.value = "/api"; if (f.name === "categories") f.value = cats }
  await until("the indexer", () => app("/indexer", { method: "POST", body: { ...t, name: "See", enableRss: true, enableAutomaticSearch: true, enableInteractiveSearch: true, priority: 25 } }), { tries: 8 }) }
const E = [["eng"]], DUB = [["ita", "eng"], [["ita", true]]], show = {}, film = {}, seerr = {}
for (const [n, t, year, files, more] of [
  [20, "Marble Street", 2025, { E01: E, E02: E, E03: DUB, E06E07: E }, { req: 501 }],
  [21, "Bright Harbour (UK)", 2001, { E01: E, E02: E }, { title: "Bright Harbour" }], [22, "Bright Harbour (US)", 2005, { E01: E, S07E01: E }, { title: "Bright Harbour" }],
  [23, "Comet Wars The Long Siege", 2008, { E01: E }], [24, "Winter Ferry", 2020, { E01: DUB }, { orig: "Vinterfergen", req: 504 }],
  [25, "Ember Vale", 2019, { E01: E }, { req: 505, finds: ["Ember Vales", "Ember Vale Nights", "Ember Vale Nights S01E01"] }], [26, "Answer 1988", 2015, { E01: E }], [27, "Answer", 2012, { E02: E }]]) {
  const s = show[t] = await addShow(990000 + n, t), dir = `${W}/media/tv${s.path.slice(3)}`; await until("episodes", async () => (await sonarr(`/episode?seriesId=${s.id}`)).length)
  seerr[`tv/${880000 + n}`] = { title: t, year, svc: s.id, tvdb: 990000 + n, ...more }
  for (const [k, spec] of Object.entries(files)) { const c = k.startsWith("S") ? k : `S01${k}`; make(`${dir}/Season ${+c.slice(1, 3)}/${t} - ${c} WEBDL-1080p.mkv`, ...spec) }
  nfo(dir, "tvshow", t, [["tvdb", 990000 + n], ["tmdb", 880000 + n]], year)
}
for (const [n, t, there] of [[20, "Winter Season 2", 1], [21, "Iron Race 2000", 1], [22, "Paper Runner 2049", 1], [23, "Paper Runner", 0], [24, "Marble Streets", 1], [25, "Ember Valley", 1]]) {
  const f = film[t] = await addFilm(770000 + n, t), dir = `${W}/media/movies${f.path.slice(7)}`; seerr[`movie/${770000 + n}`] = { title: t, year: 2024, svc: f.id }
  if (there) { make(`${dir}/${t} (2024) WEBDL-1080p.mkv`, ["eng"]); nfo(dir, "movie", t, [["tmdb", 770000 + n]], 2024) }
}
seerr["tv/880030"] = { title: "Slate Harbour", year: 2026, req: 510, status: 1 } // requested, waiting for a yes, so not in Sonarr
seerr["tv/880031"] = { title: "Marble Streetcar", year: 2023 } // real, and nobody here has it
fs.writeFileSync(`${W}/files/seerr.json`, JSON.stringify(seerr))
sh("chmod", ["-R", "777", `${W}/media`]); for (const s of Object.values(show)) await command(sonarr, { name: "RescanSeries", seriesId: s.id }); for (const f of Object.values(film)) await command(radarr, { name: "RescanMovie", movieId: f.id })
// Put there by hand after Sonarr looked: an episode, and a whole show, that only Jellyfin has.
make(`${W}/media/tv${show["Marble Street"].path.slice(3)}/Season 1/Marble Street - S01E05 WEBDL-1080p.mkv`, ...E)
make(`${W}/media/tv/Paper Lantern/Season 1/Paper Lantern - S01E01.mkv`, ...E); nfo(`${W}/media/tv/Paper Lantern`, "tvshow", "Paper Lantern", [["tmdb", 880040]], 2022); sh("chmod", ["-R", "777", `${W}/media`])
// ---- Jellyfin
const J = "http://jellyfin:8096", A = (t) => ({ Authorization: `MediaBrowser Client="see", Device="see", DeviceId="see", Version="1"${t ? `, Token="${t}"` : ""}` })
await until("Jellyfin", () => http(`${J}/Startup/Configuration`, { headers: A() }))
await http(`${J}/Startup/Configuration`, { method: "POST", body: { UICulture: "en-US", MetadataCountryCode: "US", PreferredMetadataLanguage: "en" }, headers: A() }); await http(`${J}/Startup/User`, { headers: A() })
await http(`${J}/Startup/User`, { method: "POST", body: { Name: "Robin", Password: "see" }, headers: A() }); await http(`${J}/Startup/Complete`, { method: "POST", headers: A() })
const T = A((await http(`${J}/Users/AuthenticateByName`, { method: "POST", body: { Username: "Robin", Pw: "see" }, headers: A() })).AccessToken)
await http(`${J}/Auth/Keys?app=see`, { method: "POST", headers: T }); const key = (await http(`${J}/Auth/Keys`, { headers: T })).Items[0].AccessToken
const fern = await http(`${J}/Users/New`, { method: "POST", body: { Name: "Fern", Password: "see" }, headers: T })
for (const [name, t, p] of [["TV", "tvshows", "/media/tv"], ["Films", "movies", "/media/movies"]]) await http(`${J}/Library/VirtualFolders?name=${name}&collectionType=${t}&paths=${encodeURIComponent(p)}&refreshLibrary=false`, { method: "POST", body: { LibraryOptions: { EnableInternetProviders: false, EnableRealtimeMonitor: false, TypeOptions: [], PathInfos: [{ Path: p }] } }, headers: T })
for (let i = 0; i < 2; i++) { await http(`${J}/Library/Refresh`, { method: "POST", headers: T }); await sleep(5000); await until("Jellyfin's scan", async () => (await http(`${J}/ScheduledTasks`, { headers: T })).find((x) => x.Key === "RefreshLibrary").State === "Idle", { every: 2000 }) }
say("What Jellyfin has"); for (const it of (await http(`${J}/Items?recursive=true&includeItemTypes=Series,Episode,Movie&fields=Path,ProviderIds`, { headers: T })).Items) console.log(it.Type, it.SeriesName ?? "", it.Name, it.ParentIndexNumber ?? "", it.IndexNumber ?? "", it.Path, JSON.stringify(it.ProviderIds))
say("What Sonarr has"); for (const s of await sonarr("/series")) for (const e of await sonarr(`/episode?seriesId=${s.id}`)) console.log(s.id, s.title, s.year, s.tmdbId, `S${e.seasonNumber}E${e.episodeNumber}`, "file", e.hasFile, e.airDateUtc)
say("Health"); console.log(JSON.stringify([await sonarr("/health"), await radarr("/health")]))
const only = (await http(`${J}/Items?recursive=true&includeItemTypes=Series&searchTerm=Paper%20Lantern`, { headers: T })).Items[0]?.Id
const rules = (r) => fs.writeFileSync(`${W}/files/pass.json`, JSON.stringify(r)); rules([])
await begin({ sonarr: { url: "http://extra:5081", apiKey: X }, radarr: { url: "http://extra:5083", apiKey: X }, jellyfin: { url: "http://extra:5082", apiKey: key } })
const id = (n) => 880000 + n
await step("plain titles", async () => {
  for (const t of ["Marble Street", "marble street", "Marble Street (2025)", "Marble Stret", "Bright Harbour", "Bright Harbour (US)", "Ember Vale", "Winter Ferry", "Vinterfergen", "Answer 1988", "Answer", "Winter Season 2", "Paper Runner 2049", "Paper Runner", "Iron Race 2000", "Marble Streetcar", "Slate Harbour", "Paper Lantern", "Zebra Umbrella"]) await all3(`plain: ${t}`, t)
  for (const [l, a] of [["show's id", { tmdb_id: id(20) }], ["film's id", { tmdb_id: 770020 }], ["request id", { request_id: "jellyseerr:501" }], ["id with its title", { tmdb_id: id(20), title: "Marble Street" }], ["id only Jellyfin has", { tmdb_id: 880040 }], ["an id nobody knows", { tmdb_id: 880099 }], ["an old request id, no title", { request_id: "jellyseerr:4242" }]]) await each(`plain: ${l}`, a)
  await ask("plain: browse [search]", S, { genres: ["Drama"], on_shelf: true })
})
await step("episodes", async () => {
  for (const [l, t] of [["on the shelf", "Marble Street S01E03"], ["aired, not here", "Marble Street S01E04"], ["not aired", "Marble Street S01E12"], ["only Jellyfin has it", "Marble Street S01E05"], ["second half of a double file", "Marble Street S01E07"], ["no such episode", "Marble Street S01E99"], ["no such season", "Marble Street S04E01"], ["a show only Jellyfin has, episode there", "Paper Lantern S01E01"], ["a show only Jellyfin has, episode not there", "Paper Lantern S01E02"]]) await all3(l, t)
  for (const t of ["marble street s01e04", "Marble Street season 1 episode 4", "Marble Street 1x04", "episode 4 of Marble Street", "Marble.Street.S01E04", "Marble Street (2025) S01E04", "Marble Street 2025 S01E04", "Marble Street - S01E04", "Marble Street S1E4", "Marble Street S01E03-E04", "Marble Street episode 4", "Marble Street season 1", "Marble Street season 3", "Marble Street series one episode four", "S01E04 Marble Street", "Marble Stret S01E04", "Marble S01E04", "Marble Street S01E04 Part 1.4"]) await all3(`written: ${t}`, t)
  for (const t of ["Marble Street 2025", "Marble Street 1999", "Answer 1988 S01E01", "Answer 1988 S01E02", "Answer S01E02", "Paper Runner 2049", "Iron Race 2008", "Marble Streets S01E01", "Marble Streetcar S01E01", "Zebra Umbrella S01E01"]) await all3(`number or name: ${t}`, t)
})
await step("which one", async () => {
  await all3("two versions", "Bright Harbour S07E01"); await all3("two versions, one named", "Bright Harbour (US) S07E01"); await all3("two versions, one named, not here", "Bright Harbour (US) S07E02"); await all3("a similar name only", "Comet Wars Episode 1"); await all3("a similar name only, S01E01", "Comet Wars S01E01")
  const t = "Bright Harbour S07E01"; await each("two versions, US id", { title: t, tmdb_id: id(22) }); await each("two versions, UK id", { title: t, tmdb_id: id(21) }); await each("two versions, US id and kind", { title: t, tmdb_id: id(22), kind: "series" })
  await each("similar name, its id", { title: "Comet Wars Episode 1", tmdb_id: id(23) }); await each("similar name, its id, S01E02", { title: "Comet Wars S01E02", tmdb_id: id(23) })
  for (const [l, n] of [["on the shelf", 3], ["aired, not here", 4], ["only Jellyfin has it", 5], ["not aired", 12]]) { const x = `Marble Street S01E${String(n).padStart(2, "0")}`; await each(`id, ${l}`, { title: x, tmdb_id: id(20) }); await each(`request id, ${l}`, { title: x, request_id: "jellyseerr:501" }) }
  await each("id of another show", { title: "Marble Street S01E04", tmdb_id: id(24) }); await each("request id of another show", { title: "Marble Street S01E04", request_id: "jellyseerr:504" })
  await each("a show only Jellyfin has, by id", { title: "Paper Lantern S01E02", tmdb_id: 880040 }); await ask("a show only Jellyfin has, by jellyfin_id, S01E01 [play_or_resolve]", P, { title: "Paper Lantern S01E01", jellyfin_id: only }); await ask("a show only Jellyfin has, by jellyfin_id, S01E02 [play_or_resolve]", P, { title: "Paper Lantern S01E02", jellyfin_id: only })
  await each("film's id with S01E02", { title: "Marble Street S01E02", tmdb_id: 770021 }); await each("film's id with S01E02, kind movie", { title: "Marble Street S01E02", tmdb_id: 770021, kind: "movie" }); await each("film's id with its own name and S01E02", { title: "Iron Race 2000 S01E02", tmdb_id: 770021 })
  await each("film named like a season, with its id", { title: "Winter Season 2", tmdb_id: 770020 }); await each("film named like a season, kind movie", { title: "Winter Season 2", kind: "movie" }); await all3("film named like a season, with an episode", "Winter Season 2 S01E01")
  await all3("original name, on the shelf", "Vinterfergen S01E01"); await all3("original name, not here", "Vinterfergen S01E02"); await each("original name with its id", { title: "Vinterfergen S01E02", tmdb_id: id(24) }); await each("original name with its request id", { title: "Vinterfergen S01E02", request_id: "jellyseerr:504" })
  await all3("requested, not in Sonarr yet", "Slate Harbour S01E03"); await each("requested, not in Sonarr yet, by id", { title: "Slate Harbour S01E03", tmdb_id: 880030 }); await each("requested, not in Sonarr yet, by request id", { title: "Slate Harbour S01E03", request_id: "jellyseerr:510" })
})
// ---- the tool that changes things. Before each call every show and film is set to unmonitored; afterwards, which ones aren't.
const reset = async () => { for (const [app, p] of [[sonarr, "series"], [radarr, "movie"]]) for (const x of await app(`/${p}`)) if (x.monitored) await app(`/${p}/${x.id}`, { method: "PUT", body: { ...x, monitored: false } }) }
const fix = async (label, args) => { await reset(); await ask(`fix: ${label}`, F, args); const on = [...(await sonarr("/series")).filter((x) => x.monitored).map((x) => x.title), ...(await radarr("/movie")).filter((x) => x.monitored).map((x) => `film ${x.title}`)]; rows.at(-1).changed = on; console.log("CHANGED:", JSON.stringify(on)) }
await step("fix", async () => {
  const M = { action: "enable_monitoring" }
  await fix("proof it can act, by title", { title: "Ember Vale", ...M }); await fix("proof it can act, by id", { tmdb_id: id(20), ...M }); await fix("proof it can act, by request id", { request_id: "jellyseerr:505", ...M })
  for (const t of ["Ember Vales", "Ember Vale Nights", "Ember Vale Nights S01E01"]) { await fix(`old request id, ${t}`, { request_id: "jellyseerr:4242", title: t, ...M }); await fix(`no id, ${t}`, { title: t, ...M }) }
  await fix("old request id, exact title", { request_id: "jellyseerr:4242", title: "Ember Vale", ...M }); await fix("old request id, title of a similar film", { request_id: "jellyseerr:4242", title: "Ember Valleys", ...M }); await fix("old request id, typing slip", { request_id: "jellyseerr:4242", title: "Marble Stret", ...M }); await fix("old request id, two versions", { request_id: "jellyseerr:4242", title: "Bright Harbour", ...M })
  await fix("old request id, no action named", { request_id: "jellyseerr:4242", title: "Ember Vale Nights" }); await fix("old request id, kind", { request_id: "jellyseerr:4242", title: "Ember Vale Nights", kind: "series", ...M }); await fix("an id nobody knows, similar title", { tmdb_id: 880099, title: "Ember Vale Nights", ...M }); await fix("old request id and an id nobody knows", { request_id: "jellyseerr:4242", tmdb_id: 880099, title: "Ember Vales", ...M })
  await fix("episode in the title", { title: "Marble Street S01E04", ...M }); await fix("episode in the title, old request id", { title: "Marble Street S01E04", request_id: "jellyseerr:4242", ...M }); await fix("episode in the title, right id", { title: "Marble Street S01E04", tmdb_id: id(20), ...M }); await fix("episode in the title, right request id", { title: "Marble Street S01E04", request_id: "jellyseerr:501", ...M })
  await fix("live request id of another show", { title: "Marble Street", request_id: "jellyseerr:504", ...M }); await fix("live request id of another show, episode in the title", { title: "Marble Street S01E04", request_id: "jellyseerr:504", ...M }); await fix("film's id with an episode", { title: "Marble Street S01E02", tmdb_id: 770021, ...M }); await fix("two versions, an episode, US id", { title: "Bright Harbour S07E01", tmdb_id: id(22), ...M }); await fix("two versions, an episode", { title: "Bright Harbour S07E01", ...M })
  for (const [app, p] of [[sonarr, "series"], [radarr, "movie"]]) for (const x of await app(`/${p}`)) await app(`/${p}/${x.id}`, { method: "PUT", body: { ...x, monitored: true } })
})
// ---- apps that are down, slow or failing in part
const four = async (l, tools = [P, R]) => { for (const [w, n] of [["on the shelf", 3], ["not here", 4], ["only Jellyfin has it", 5], ["not aired", 12]]) { const t = `Marble Street S01E${String(n).padStart(2, "0")}`; await each(`${l}, ${w}`, { title: t }, tools); await words(`${l}, ${w}`, t) } }
const byId = async (l) => { await each(`${l}, by id, not here`, { title: "Marble Street S01E04", tmdb_id: id(20) }); await each(`${l}, by id, only Jellyfin has it`, { title: "Marble Street S01E05", tmdb_id: id(20) }); await each(`${l}, by request id, not here`, { title: "Marble Street S01E04", request_id: "jellyseerr:501" }) }
await step("in part", async () => {
  for (const [l, r] of [["Sonarr's episodes fail", [{ port: 5081, match: "/episode\\?", status: 500 }]], ["Jellyfin's episodes fail", [{ port: 5082, match: "Episode", status: 500 }]], ["Jellyfin fails", [{ port: 5082, match: ".", status: 500 }]], ["Sonarr fails", [{ port: 5081, match: ".", status: 500 }]], ["Jellyseerr fails", [{ port: 5070, match: ".", status: 500 }]], ["Radarr fails", [{ port: 5083, match: ".", status: 500 }]]]) { rules(r); await four(l); await byId(l) }
  const never = 120000
  for (const [l, r] of [["Sonarr's file list never comes", [{ port: 5081, match: "/episodefile", late: never }]], ["Sonarr's show page never comes", [{ port: 5081, match: "/series/\\d", late: never }]], ["Jellyfin never answers", [{ port: 5082, match: ".", late: never }]], ["each Sonarr answer 4 s late", [{ port: 5081, match: ".", late: 4000 }]], ["Sonarr's episodes never come", [{ port: 5081, match: "/episode\\?", late: never }]]]) { rules(r); await words(l, "Marble Street"); await ask(`${l} [request_status]`, R, { title: "Marble Street" }); await each(`${l}, id and episode`, { title: "Marble Street S01E04", tmdb_id: id(20) }); await each(`${l}, episode`, { title: "Marble Street S01E04" }) }
  rules([{ port: 5083, match: "/movie/\\d", late: never }]); await words("Radarr's film page never comes", "Winter Season 2"); await ask("Radarr's film page never comes [request_status]", R, { title: "Winter Season 2" })
  rules([])
})
await step("Sonarr down", async () => { sh("docker", ["stop", "sonarr"]); await four("Sonarr down"); await byId("Sonarr down"); await words("Sonarr down, plain", "Marble Street"); await each("Sonarr down, plain", { title: "Marble Street" }); await all3("Sonarr down, a show only Jellyfin has", "Paper Lantern S01E02"); await all3("Sonarr down, two versions", "Bright Harbour S07E02"); await fix2()
  sh("docker", ["start", "sonarr"]); await until("Sonarr", () => sonarr("/series")); await sleep(5000) })
async function fix2() { await ask("fix: Sonarr down, old request id", F, { request_id: "jellyseerr:4242", title: "Ember Vale Nights", action: "enable_monitoring" }) }
await step("Jellyfin down", async () => { sh("docker", ["stop", "jellyfin"]); await four("Jellyfin down"); await byId("Jellyfin down"); await words("Jellyfin down, plain", "Marble Street"); await each("Jellyfin down, plain", { title: "Marble Street" }); await all3("Jellyfin down, a show only Jellyfin has", "Paper Lantern S01E01") })
await step("both down", async () => { sh("docker", ["stop", "sonarr"]); await four("both down") })
b.end()
fs.writeFileSync(`${W}/out/episode.json`, JSON.stringify(rows, null, 1))
say("In short"); for (const r of rows) console.log(`${r.label} | ${JSON.stringify(r.args)} | ${r.seconds ?? "-"} s | ${[r.playable === undefined ? "" : `playable ${r.playable}`, r.found === undefined ? "" : `found ${r.found}`, r.reason, r.result?.result, r.title, r.episode_asked].filter(Boolean).join(" · ")}${r.changed ? ` | CHANGED ${JSON.stringify(r.changed)}` : ""}`)
process.exit(0)
