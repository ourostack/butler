// Asks his own tools and writes down what came back. Nothing here judges.
import fs from "node:fs"; import { spawn } from "node:child_process"; import readline from "node:readline"
import { addFilm, addShow, command, env, HERE, http, radarr, say, setupArr, sh, sleep, sonarr, until, W } from "./lib.mjs"
const rows = [], X = "0123456789abcdef0123456789abcdef", cred = `${W}/bundle/mcp/media-credentials.json`
fs.writeFileSync(`${W}/files/pass.json`, "[]")
sh("docker", ["run", "-d", "--name", "extra", "--network", "see", "-v", `${W}/files:/files:ro`, "-v", `${HERE}:/see265:ro`, "node:22-bookworm-slim", "node", "/see265/extra.mjs"])
const settings = (x) => fs.writeFileSync(cred, JSON.stringify({ sonarr: { url: "http://sonarr:8989", apiKey: X }, radarr: { url: "http://radarr:7878", apiKey: X }, jellyseerr: { url: "http://extra:5070/seerr", apiKey: "x" }, prowlarr: { url: "http://extra:5070/prowlarr", apiKey: "x" }, ...x }))
function open() {
  const c = spawn("docker", ["run", "--rm", "-i", "--network", "see", "--user", "10001:10001", "--mount", `type=bind,src=${W}/bundle,dst=/home/ouro/AgentBundles/${env.AGENT}.ouro`, "--mount", `type=bind,src=${HERE},dst=/see265,ro`, "--entrypoint", "node", env.IMG, "/see265/session.cjs", env.AGENT], { stdio: ["pipe", "pipe", "pipe"] })
  let err = ""; c.stderr.on("data", (d) => err = (err + d).slice(-3000)); const lines = [], wait = []
  readline.createInterface({ input: c.stdout }).on("line", (l) => { if (!l.startsWith("@@")) return; const x = JSON.parse(l.slice(2)); wait.length ? wait.shift()(x) : lines.push(x) })
  const next = () => lines.length ? lines.shift() : new Promise((ok, no) => { wait.push(ok); c.once("close", () => no(new Error(`the Butler's program ended: ${err}`))) })
  return { hello: next(), call: async (tool, args) => { c.stdin.write(JSON.stringify({ tool, args }) + "\n"); return next() }, end: () => c.stdin.end() }
}
let b; const begin = async (x) => { b?.end(); settings(x); b = open(); return b.hello }
async function ask(part, label, args, tool = "media_search") {
  const r = await b.call(tool, args), x = r.result ?? {}
  rows.push({ part, label, tool, args, seconds: r.seconds, result: x })
  if (tool !== "media_search") return console.log(`[${part}] ${label} | ${tool} ${JSON.stringify(args)} | ${r.seconds} s\n    ${JSON.stringify(x).slice(0, 2500)}`)
  const { items, library_matches, before_saying_ready, notes, note, ...rest } = x
  console.log(`[${part}] ${label} | ${JSON.stringify(args)} | ${r.seconds} s\n    items: ${items?.map((i) => `${i.title} (${i.year}) ${i.kind ?? i.media_type ?? ""} on_shelf=${i.on_shelf}`).join("; ")}\n    library: ${library_matches?.map((i) => `${i.title} (${i.year}) ${i.kind ?? ""} ${i.match} file=${i.has_file}`).join("; ")}\n    before ready: ${JSON.stringify(before_saying_ready)}\n    notes: ${JSON.stringify(notes ?? note)}\n    other: ${JSON.stringify(rest).slice(0, 900)}`)
}
const step = async (label, fn) => { say(label); try { await fn() } catch (e) { console.log(`!! ${label} DID NOT RUN:`, e.stack); rows.push({ label, broke: e.message }) } }
// ---- titles and files
function make(file, audio) { const a = ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=5:d=170"]; audio.forEach((_, i) => a.push("-f", "lavfi", "-i", `sine=f=${300 + 100 * i}:d=170`)); for (let i = 0; i <= audio.length; i++) a.push("-map", String(i)); a.push("-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-disposition:a", "0"); audio.forEach((l, i) => a.push(`-metadata:s:a:${i}`, `language=${l}`)); sh("ffmpeg", [...a, file]) }
make(`${W}/files/eng.mkv`, ["eng"]); make(`${W}/files/dub.mkv`, ["ita", "eng"])
const put = (what, file) => { fs.mkdirSync(file.replace(/\/[^/]*$/, ""), { recursive: true }); fs.copyFileSync(`${W}/files/${what}.mkv`, file) }
const nfo = (dir, kind, title, ids, year) => fs.writeFileSync(`${dir}/${kind}.nfo`, `<?xml version="1.0"?><${kind}><title>${title}</title><year>${year}</year>${ids.map(([t, i]) => `<uniqueid type="${t}">${i}</uniqueid><${t}id>${i}</${t}id>`).join("")}</${kind}>`)
await setupArr(sonarr, "/tv"); await setupArr(radarr, "/movies"); const seerr = {}, shows = [], films = []
// FEW: a library where the similar titles are missing. Jellyseerr still knows them, as the real one would.
const ONLY = ["Copper Lane", "Lantern Road", "Hollow Bay", "Signal", "The Finale of 2015", "Extreme", "Heron", "Open Season", "Paper Boats", "Tin Compass", "Winter", "Harbour", "Club", "Hollow", "Vive la Fra", "Football", "Kettles", "The Last Orchard"]
const here = (r) => { const tv = r.length === 5, [id, a, c, d] = r, t = tv ? c : a; if (process.env.LIB !== "few" || ONLY.includes(t)) return true; seerr[tv ? `tv/${a}` : `movie/${id}`] = { title: t.replace(/ \(\d+\)$/, ""), lang: "en", year: tv ? d : c }; return false }
for (const [id, tm, t, year, files] of [[990002, 880002, "Copper Lane", 2025, { S01E01: "eng", S01E02: "eng", S01E03: "dub", S02E01: "eng" }], [990001, 880001, "Lantern Road", 2025, { S01E01: "eng" }], [990004, 880004, "Hollow Bay", 2005, { S01E01: "eng" }], [990005, 880005, "Hollow Bay (2021)", 2021, { S01E01: "dub" }],
  [990008, 880008, "Signal 1988", 2015, { S01E01: "dub" }], [990009, 880009, "Signal", 2012, { S01E01: "eng" }], [990010, 880010, "Open Season", 2020, { S01E01: "dub" }], [990007, 880007, "The Glass Ferry", 2025, { S01E01: "eng" }], [990011, 880011, "Empty Quay", 2024, null], [990023, 880023, "Muddy", 2016, { S01E01: "eng", S01E02: "eng" }], [990024, 880024, "1931", 2022, { S01E01: "eng" }], [990025, 880025, "The Finale", 2015, { S01E01: "eng" }], [990014, 880014, "The Green House", 2023, { S01E01: "eng" }], [990015, 880015, "Comet Run", 2000, { S01E01: "eng" }], [990016, 880016, "Kite Wars: The Long Wind", 2008, { S01E01: "eng" }], [990018, 880018, "The Ninth Season", 2019, { S01E01: "eng" }], [990019, 880019, "Letters from 1950", 2018, { S01E01: "eng" }], [990020, 880020, "Muddy 4x4", 2016, { S01E01: "eng" }], [990021, 880021, "The Last Season", 2017, { S01E01: "eng" }], [990022, 880022, "The Latest Episode", 2018, { S01E01: "eng" }], [990030, 880030, "Season Finale", 2015, { S01E01: "eng" }], [990031, 880031, "The Finale of 2015", 2019, { S01E01: "eng" }], [990032, 880032, "2015", 2014, { S01E01: "eng" }], [990033, 880033, "Extreme", 2015, { S01E01: "eng" }], [990034, 880034, "Extras", 2005, { S01E01: "eng" }], [990035, 880035, "New Heron", 2011, { S01E01: "eng" }], [990036, 880036, "Heron", 2003, { S01E01: "eng" }], [990037, 880037, "Extreme 4x4", 2015, { S01E01: "eng" }], [990038, 880038, "Paper Boats", 2020, { S01E01: "eng" }]].filter(here)) {
  const s = await addShow(id, t), dir = `${W}/media/tv${s.path.slice(3)}`; shows.push(s); await until("episodes", async () => (await sonarr(`/episode?seriesId=${s.id}`)).length)
  seerr[`tv/${tm}`] = { title: t.replace(/ \(\d+\)$/, ""), lang: "en", year, svc: s.id, tvdb: id }
  if (files) { for (const [k, what] of Object.entries(files)) put(what, `${dir}/Season ${+k.slice(1, 3)}/${t} - ${k} WEBDL-1080p.mkv`); nfo(dir, "tvshow", t, [["tvdb", id], ["tmdb", tm]], year) }
}
for (const [id, t, year, what] of [[770003, "Tin Compass", 2024, "dub"], [770005, "The Glass Ferry", 2024, "dub"], [770020, "Harbour 2049", 2017, "dub"], [770021, "Harbour", 1982, "eng"], [770022, "Comet Run 2000", 1975, "eng"], [770023, "Summer '25", 2023, "eng"], [770024, "Internal", 2021, "eng"], [770025, "Winter of 2019", 2022, "eng"], [770026, "Winter", 2010, "eng"], [770027, "[DUSK] Hollow", 2019, "eng"], [770028, "Hollow", 2011, "eng"], [770029, "Fern/Gate", 2015, "eng"], [770030, "Gate", 2009, "eng"], [770031, "The 2025 Club", 2023, "eng"], [770032, "Club", 2003, "eng"], [770040, "Kettles", 2010, "eng"], [770041, "Kite Collection", 2012, "eng"], [770042, "The Lamp of Us", 2013, "eng"], [770044, "The Last Orchard", 2018, "eng"], [770045, "Football", 2016, "eng"], [770050, "Vive la Fra", 2014, "eng"], [770051, "Vive la", 2013, "eng"]].filter(here)) {
  const f = await addFilm(id, t), dir = `${W}/media/movies${f.path.slice(7)}`; films.push(f); seerr[`movie/${id}`] = { title: t, lang: "en", year, svc: f.id }
  put(what, `${dir}/${t.replace("/", "+")} (${year}) WEBDL-1080p.mkv`); nfo(dir, "movie", t, [["tmdb", id]], year)
}
if (seerr["tv/880014"]) seerr["tv/880014"].orig = "La Casa Verde"
for (const [t, tm, tv] of [["Moss Harbour", 880017, 990017], ["Reed Lantern", null, null]]) { const dir = `${W}/media/tv/${t}`; put("eng", `${dir}/Season 1/${t} - S01E01 WEBDL-1080p.mkv`); nfo(dir, "tvshow", t, tm ? [["tvdb", tv], ["tmdb", tm]] : [], 2022) } // only Jellyfin has these
seerr["tv/880017"] = { title: "Moss Harbour", lang: "en", year: 2022, tvdb: 990017 }
seerr["movie/770043"] = { title: "The New Kettles", lang: "en", year: 2020 } // exists, and nobody has added it
seerr["tv/880012"] = { title: "Amber Wharf", lang: "en", year: 2023 } // exists, and nobody has added it
put("dub", `${W}/media/movies/Paper Moth (2024)/Paper Moth (2024).mkv`); nfo(`${W}/media/movies/Paper Moth (2024)`, "movie", "Paper Moth", [["tmdb", 770099]], 2024) // only Jellyfin has it
seerr["tv/880013"] = { title: "Zinc Meadow", lang: "en", year: 2023, asked: 880013, tvdb: 990013 } // asked for, and not in Sonarr yet
fs.writeFileSync(`${W}/files/seerr.json`, JSON.stringify(seerr)); sh("chmod", ["-R", "777", `${W}/media`])
for (const s of shows) await command(sonarr, { name: "RescanSeries", seriesId: s.id }); for (const f of films) await command(radarr, { name: "RescanMovie", movieId: f.id })
put("eng", `${W}/media/tv${shows[1].path.slice(3)}/Season 1/Lantern Road - S01E03 WEBDL-1080p.mkv`); sh("chmod", ["-R", "777", `${W}/media`]) // Sonarr isn't told of this one, so only Jellyfin has it
const J = "http://jellyfin:8096", A = (t) => ({ Authorization: `MediaBrowser Client="see", Device="see", DeviceId="see", Version="1"${t ? `, Token="${t}"` : ""}` })
await until("Jellyfin", () => http(`${J}/Startup/Configuration`, { headers: A() }))
await http(`${J}/Startup/Configuration`, { method: "POST", body: { UICulture: "en-US", MetadataCountryCode: "US", PreferredMetadataLanguage: "en" }, headers: A() }); await http(`${J}/Startup/User`, { headers: A() })
await http(`${J}/Startup/User`, { method: "POST", body: { Name: "Robin", Password: "see" }, headers: A() }); await http(`${J}/Startup/Complete`, { method: "POST", headers: A() })
const T = A((await http(`${J}/Users/AuthenticateByName`, { method: "POST", body: { Username: "Robin", Pw: "see" }, headers: A() })).AccessToken)
await http(`${J}/Auth/Keys?app=see`, { method: "POST", headers: T }); const key = (await http(`${J}/Auth/Keys`, { headers: T })).Items[0].AccessToken
for (const [name, t, p] of [["TV", "tvshows", "/media/tv"], ["Films", "movies", "/media/movies"]]) await http(`${J}/Library/VirtualFolders?name=${name}&collectionType=${t}&paths=${encodeURIComponent(p)}&refreshLibrary=false`, { method: "POST", body: { LibraryOptions: { EnableInternetProviders: false, EnableRealtimeMonitor: false, TypeOptions: [], PathInfos: [{ Path: p }] } }, headers: T })
for (let i = 0; i < 2; i++) { await http(`${J}/Library/Refresh`, { method: "POST", headers: T }); await sleep(5000); await until("Jellyfin's scan", async () => (await http(`${J}/ScheduledTasks`, { headers: T })).find((x) => x.Key === "RefreshLibrary").State === "Idle", { every: 2000 }) }
say("What is really on the shelf"); for (const s of await sonarr("/series")) console.log("Sonarr:", s.title, s.year, "files", s.statistics?.episodeFileCount); for (const f of await radarr("/movie")) console.log("Radarr:", f.title, f.year, f.hasFile)
console.log("Jellyfin:", (await http(`${J}/Items?recursive=true&includeItemTypes=Episode,Movie&fields=Path`, { headers: T })).Items.map((i) => i.Path.split("/").pop()).join("; "))
// ---- a real indexer and a download client in Sonarr and Radarr, whose own health pages are used as they are
const pass = { sonarr: { url: "http://extra:5081", apiKey: X }, radarr: { url: "http://extra:5083", apiKey: X }, jellyfin: { url: "http://extra:5082", apiKey: key } }
const HEALTH = [{ port: 5081, match: "/health" }, { port: 5083, match: "/health" }] // a rule with nothing to do lets the real page through
const rules = (r) => fs.writeFileSync(`${W}/files/pass.json`, JSON.stringify([...r, ...HEALTH])); rules([])
fs.mkdirSync(`${W}/downloads/watch`, { recursive: true }); fs.mkdirSync(`${W}/downloads/drop`, { recursive: true }); sh("chmod", ["-R", "777", `${W}/downloads`])
for (const [name, app, categories] of [["Sonarr", sonarr, [5000, 5030, 5040]], ["Radarr", radarr, [2000, 2040]]]) {
  const add = async (what, impl, values) => { const x = (await app(`/${what}/schema`)).find((s) => s.implementation === impl); for (const f of x.fields) if (f.name in values) f.value = values[f.name]
    await app(`/${what}`, { method: "POST", body: { ...x, name: "See", enable: true, enableRss: true, enableAutomaticSearch: true, enableInteractiveSearch: true, priority: 1, tags: [] } }) }
  await add("indexer", "Torznab", { baseUrl: "http://extra:5070/torznab", apiPath: "/api", apiKey: "x", categories, minimumSeeders: 0 })
  await add("downloadclient", "TorrentBlackhole", { torrentFolder: "/downloads/drop", watchFolder: "/downloads/watch" })
  await command(app, { name: "CheckHealth" }); console.log(name, "indexers:", (await app("/indexer")).map((i) => `${i.name} automatic search=${i.enableAutomaticSearch}`).join(), "| health:", JSON.stringify((await app("/health")).map((h) => `${h.type} ${h.source}: ${h.message}`)))
}
const hello = await begin(pass); console.log("TOOLS", JSON.stringify(hello.tools.filter((t) => t.name.startsWith("media") || /media/.test(t.name))))
const T1 = "media_request_status", T2 = "media_play_or_resolve", D = "media_diagnose_and_fix"
const loosely = [{ port: 5070, loose: true, match: "never" }]
const log = () => sh("docker", ["logs", "extra"]).split("\n"), writes = () => log().filter((l) => /^50(70|81|83) (POST|PUT|DELETE)/.test(l)), hunts = () => log().filter((l) => /torznab\/api\?.*(t=(tvsearch|search|movie))/.test(l))
// ---- the words, written down before anything was run
const ISSUE = ["Vive la", "The Finale", "2015"], both = async (g, x, more = {}) => { await ask(g, x, { query: x, ...more }); for (const t of [T1, T2]) await ask(g, x, { title: x, ...more }, t) }
const WAYS = ["vive la", "VIVE LA", "Vive la?", "Vive-la", "Vive.la", "Vive la 2013", "Vive la (2013)", "Vive la 2012", "Vive la (2014)", "Vive la 1990", "Finale", "The Finale (2015)", "The Finale 2016", "The Finale S01E01", "2015 S01E01", "2015 season 1", "Finale of 2015", "the movie Vive la", "the show The Finale", "Vive la.mkv", "/movies/Vive la (2013)/x.mkv", "Football Finale", "The New Kettles", "New Kettles", "The New Football", "Season Finale", "The Glass Ferry", "Signal 1988", "Harbour 2049", "La Casa Verde", "The Green House"]
const SHORT = ["Vive", "Vive la F", "Vive la Fra", "Copper", "Copper La", "Lantern", "Hollow", "The Finale of", "The Finale of 2015", "Kettles", "Last Orchard", "Orchard", "Tin", "Paper", "Coper Lane", "Copper Lane", "Copper Lane S01E03", "pilot of Copper Lane", "Zebra Umbrella", "Amber Wharf", "Zinc Meadow", "Moss Harbour", "Paper Moth", "Signal", "Club", "Winter", "Football"]
// ---- the tools that change something: what reaches the apps, and what the indexer is then asked for
const fix = async (label, a, tool) => { const n = writes().length, h = hunts().length; await ask("writes", label, a, tool); await sleep(1500); const r = rows.at(-1); r.writes = writes().slice(n); r.asked = hunts().slice(h).map((l) => decodeURIComponent(l.replace(/^.*?\?/, "").replace(/&?apikey=[^&]*/, ""))); console.log(`    SENT ${JSON.stringify(r.writes)} | the indexer was asked ${JSON.stringify(r.asked.slice(0, 4))}`) }
const controls = async (when) => { for (const a of [{ title: "Copper Lane" }, { title: "Copper Lane", action: "rescan" }, { title: "Vive la Fra", action: "rescan" }]) await fix(`control, ${when}`, a, D); await fix(`control, ${when}`, { title: "Copper Lane", kind: "series" }, "media_search_now"); await fix(`control, ${when}`, { title: "Vive la Fra", kind: "movie" }, "media_search_now") }
await step("tools that change something: controls first", () => controls("before"))
const N = "media_search_now", M = "media_fill_missing"
const each = async (label, list) => { for (const [x, kind] of list) { await fix(label, { title: x, kind }, N); if (kind === "series") await fix(label, { series: x }, M) } }
const EXACT = [["Vive la", "movie"], ["The Finale", "series"], ["2015", "series"], ["Vive la 2013", "movie"], ["Vive la (2013)", "movie"], ["vive la", "movie"], ["Finale", "series"], ["The Finale (2015)", "series"], ["Harbour 2049", "movie"], ["Signal 1988", "series"], ["Extreme 4x4", "series"], ["The Green House", "series"], ["The New Kettles", "movie"], ["Glass Ferry", "movie"]]
const NOBODY = [["Vive", "movie"], ["Vive la F", "movie"], ["The Finale of", "series"], ["Copper", "series"], ["Copper La", "series"], ["Tin", "movie"], ["Last Orchard", "movie"], ["Paper", "series"], ["Lantern", "series"]]
const THERE = [["Vive la Fra", "movie"], ["Vive la Fra 2014", "movie"], ["The Finale of 2015", "series"], ["Winter", "movie"], ["Harbour", "movie"], ["Signal", "series"], ["Signal 2012", "series"], ["Hollow Bay", "series"], ["Football", "movie"], ["Kettles", "movie"], ["Copper Lane", "series"]]
await step("another title has that very name", () => each("not here", EXACT))
await step("no title has that name", () => each("short", NOBODY))
await step("it is in the library", () => each("here", THERE))
await step("Jellyseerr is down", async () => { rules([{ port: 5070 }]); await each("down", [...EXACT.slice(0, 3), ["Vive", "movie"], ["Copper Lane", "series"]]); rules([]) })
await step("Jellyseerr finds loosely", async () => { rules(loosely); await each("loose", [...EXACT.slice(0, 3), ["Vive", "movie"], ["Copper Lane", "series"]]); rules([]) })
await step("tools that change something: controls last", () => controls("after"))
fs.writeFileSync(`${W}/out/look.json`, JSON.stringify(rows)); process.exit(0)
