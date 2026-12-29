// Asks his own tools and writes down what came back. Nothing here judges.
import fs from "node:fs"; import { spawn } from "node:child_process"; import readline from "node:readline"
import { addFilm, addShow, command, env, HERE, http, radarr, say, setupArr, sh, sleep, sonarr, until, W } from "./lib.mjs"
const rows = [], X = "0123456789abcdef0123456789abcdef", cred = `${W}/bundle/mcp/media-credentials.json`
fs.writeFileSync(`${W}/files/pass.json`, "[]")
sh("docker", ["run", "-d", "--name", "extra", "--network", "see", "-v", `${W}/files:/files:ro`, "-v", `${HERE}:/see253:ro`, "node:22-bookworm-slim", "node", "/see253/extra.mjs"])
const settings = (x) => fs.writeFileSync(cred, JSON.stringify({ sonarr: { url: "http://sonarr:8989", apiKey: X }, radarr: { url: "http://radarr:7878", apiKey: X }, jellyseerr: { url: "http://extra:5070/seerr", apiKey: "x" }, prowlarr: { url: "http://extra:5070/prowlarr", apiKey: "x" }, ...x }))
function open() {
  const c = spawn("docker", ["run", "--rm", "-i", "--network", "see", "--user", "10001:10001", "--mount", `type=bind,src=${W}/bundle,dst=/home/ouro/AgentBundles/${env.AGENT}.ouro`, "--mount", `type=bind,src=${HERE},dst=/see253,ro`, "--entrypoint", "node", env.IMG, "/see253/session.cjs", env.AGENT], { stdio: ["pipe", "pipe", "pipe"] })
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
for (const [id, tm, t, year, files] of [[990002, 880002, "Copper Lane", 2025, { S01E01: "eng", S01E02: "eng", S01E03: "dub", S02E01: "eng" }], [990001, 880001, "Lantern Road", 2025, { S01E01: "eng" }], [990004, 880004, "Hollow Bay", 2005, { S01E01: "eng" }], [990005, 880005, "Hollow Bay (2021)", 2021, { S01E01: "dub" }],
  [990008, 880008, "Signal 1988", 2015, { S01E01: "dub" }], [990009, 880009, "Signal", 2012, { S01E01: "eng" }], [990010, 880010, "Open Season", 2020, { S01E01: "dub" }], [990007, 880007, "The Glass Ferry", 2025, { S01E01: "eng" }], [990011, 880011, "Empty Quay", 2024, null], [990014, 880014, "The Green House", 2023, { S01E01: "eng" }], [990015, 880015, "Comet Run", 2000, { S01E01: "eng" }], [990016, 880016, "Kite Wars: The Long Wind", 2008, { S01E01: "eng" }], [990018, 880018, "The Ninth Season", 2019, { S01E01: "eng" }], [990019, 880019, "Letters from 1950", 2018, { S01E01: "eng" }], [990020, 880020, "Muddy 4x4", 2016, { S01E01: "eng" }]]) {
  const s = await addShow(id, t), dir = `${W}/media/tv${s.path.slice(3)}`; shows.push(s); await until("episodes", async () => (await sonarr(`/episode?seriesId=${s.id}`)).length)
  seerr[`tv/${tm}`] = { title: t.replace(/ \(\d+\)$/, ""), lang: "en", year, svc: s.id, tvdb: id }
  if (files) { for (const [k, what] of Object.entries(files)) put(what, `${dir}/Season ${+k.slice(1, 3)}/${t} - ${k} WEBDL-1080p.mkv`); nfo(dir, "tvshow", t, [["tvdb", id], ["tmdb", tm]], year) }
}
for (const [id, t, year, what] of [[770003, "Tin Compass", 2024, "dub"], [770005, "The Glass Ferry", 2024, "dub"], [770020, "Harbour 2049", 2017, "dub"], [770021, "Harbour", 1982, "eng"], [770022, "Comet Run 2000", 1975, "eng"], [770023, "Summer '25", 2023, "eng"], [770024, "Internal", 2021, "eng"]]) {
  const f = await addFilm(id, t), dir = `${W}/media/movies${f.path.slice(7)}`; films.push(f); seerr[`movie/${id}`] = { title: t, lang: "en", year, svc: f.id }
  put(what, `${dir}/${t} (${year}) WEBDL-1080p.mkv`); nfo(dir, "movie", t, [["tmdb", id]], year)
}
seerr["tv/880014"].orig = "La Casa Verde"
for (const [t, tm, tv] of [["Moss Harbour", 880017, 990017], ["Reed Lantern", null, null]]) { const dir = `${W}/media/tv/${t}`; put("eng", `${dir}/Season 1/${t} - S01E01 WEBDL-1080p.mkv`); nfo(dir, "tvshow", t, tm ? [["tvdb", tv], ["tmdb", tm]] : [], 2022) } // only Jellyfin has these
seerr["tv/880017"] = { title: "Moss Harbour", lang: "en", year: 2022, tvdb: 990017 }
seerr["tv/880012"] = { title: "Amber Wharf", lang: "en", year: 2023 } // exists, and nobody has added it
put("dub", `${W}/media/movies/Paper Moth (2024)/Paper Moth (2024).mkv`); nfo(`${W}/media/movies/Paper Moth (2024)`, "movie", "Paper Moth", [["tmdb", 770099]], 2024) // only Jellyfin has it
const onlyJellyfin = (kind, t, year, id) => { const film = kind === "movie", dir = film ? `${W}/media/movies/${t} (${year})` : `${W}/media/tv/${t} (${year})`; put("eng", film ? `${dir}/${t} (${year}).mkv` : `${dir}/Season 1/${t} - S01E01 WEBDL-1080p.mkv`); nfo(dir, film ? "movie" : "tvshow", t, id ? [["tmdb", id]] : [], year) }
for (const [k, t, y, id] of [["movie", "Old Mill", 1950, 770041], ["movie", "Old Mill", 2020, 770042], ["series", "Silver Weir", 2019, 880041], ["movie", "Silver Weir", 2021, 770043]]) { onlyJellyfin(k, t, y, id); seerr[`${k === "movie" ? "movie" : "tv"}/${id}`] = { title: t, lang: "en", year: y } }
for (const [k, t, y, id] of [["series", "Tern Island", 2018, 880051], ["movie", "Slow Orchard", 1987, 770051], ["movie", "Winter Ledger 1911", 2016, 770052], ["series", "1874", 2021, 880052], ["series", "Bright Pier", 2003, 880053], ["series", "Bright Pier", 2020, 880054], ["movie", "L'\u00c9t\u00e9 perdu", 2009, 770053]]) { onlyJellyfin(k, t, y, id); seerr[`${k === "movie" ? "movie" : "tv"}/${id}`] = { title: t, lang: "en", year: y } }
for (const [k, t, y, id] of [["movie", "Night of the Living Dead", 1968, 10331], ["movie", "Nosferatu", 1922, 653], ["series", "Bonanza", 1959, 2442]]) onlyJellyfin(k, t, y) // real names, for the real Jellyseerr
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
for (let i = 0; i < 2; i++) { await http(`${J}/Library/Refresh`, { method: "POST", headers: T }); await sleep(5000); await until("Jellyfin's scan", async () => { const x = (await http(`${J}/ScheduledTasks`, { headers: T })).find((x) => x.Key === "RefreshLibrary"); console.log(new Date().toISOString(), "scan", x.State, x.CurrentProgressPercentage ?? ""); return x.State === "Idle" }, { every: 5000, tries: 240 }) }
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
const both = async (part, args) => { for (const t of [T1, T2]) await ask(part, args.title, args, t) }
const REPORTED = ["Moss Harbour", "Moss Harbour 2022", "Moss Harbour (2022)", "Moss Harbour from 2022", "Paper Moth 2024", "Paper Moth (2024)", "The Glass Ferry 2024", "The Glass Ferry (2024)", "Coper Lane 2025", "Coper Lane (2025)", "Copper Lane 2025", "Tin Compass 2024",
  "Moss Harbour - 2022", "Moss Harbour-2022", "Moss_Harbour_2022", "Moss Harbour ( 2022 )", "Moss Harbour {2022}", "Moss Harbour (2022-2023)", "Moss Harbour (2022-)", "2022 Moss Harbour", "(2022) Moss Harbour", "Moss Harbour released in 2022", "Moss Harbour (2022 TV series)", "Moss Harbour (TV series 2022)", "the show Moss Harbour (2022)", "Paper Moth (2024 film)", "Paper Moth (film, 2024)", "the 2024 film Paper Moth", "the movie Paper Moth (2024)", "Paper Moth (2024) {tmdb-770099}", "Moss-Harbour-2022"]
const v = (t, y, k) => (s) => s.replaceAll("X", t).replaceAll("YY", String(y).slice(2)).replaceAll("Y", y).replaceAll("KIND", k)
const WAYS = ["X Y", "X (Y)", "Y X", "X, the Y one", "the Y X", "the Y version of X", "X Y version", "X (Y version)", "X that came out in Y", "X which came out in Y", "X came out Y", "X made in Y", "X released Y", "X (released Y)", "X in Y", "X of Y", "X, from Y", "X (from Y)", "X year Y", "X (year: Y)", "X Y KIND", "X KIND Y", "X KIND (Y)", "X (Y KIND)", "X (Y) KIND", "X, a Y KIND", "the KIND X from Y", "the KIND X Y", "Y KIND X", "\"X\" Y", "\"X\" (Y)", "\u201cX\u201d (Y)", "X \u2013 Y", "X \u2014 Y", "X: Y", "X / Y", "X\uff08Y\uff09", "X\u00a0(Y)", "X  Y", "x y?", "X 'YY", "X \u2019YY", "X (Y\u2013present)", "X (Y).", "X (Y)!", "X, Y, 1080p", "X (Y) 1080p BluRay", "X.Y.1080p.WEB.h264", "X (Y) [imdbid-tt0000001]", "X (US) (Y)", "X (Y) (US)"]
const SAID = [["Moss Harbour twenty twenty-two"], ["Moss Harbour from twenty twenty two"], ["Slow Orchard nineteen eighty-seven"], ["Slow Orchard from the eighties"], ["Slow Orchard 1980s"], ["Slow Orchard 87"]].flat()
const TRICKY = ["Winter Ledger 1911", "Winter Ledger 1911 (2016)", "Winter Ledger 1911 2016", "2016 Winter Ledger 1911", "Winter Ledger (1911)", "Winter Ledger (2016)", "1874", "1874 (2021)", "1874 2021", "2021 1874", "the show 1874 (2021)", "1874 from 2021", "1874 (1874)", "Bright Pier", "Bright Pier 2003", "Bright Pier (2020)", "the 2003 Bright Pier", "Bright Pier 2011", "Bright Pier (2020 TV series)", "L'\u00c9t\u00e9 perdu 2009", "L'Ete perdu (2009)", "l ete perdu 2009", "the 2009 film L'\u00c9t\u00e9 perdu", "Tern Island 2017", "Tern Island 2019", "Tern Island (2017)", "Slow Orchard 1978", "Tren Island 2018", "Slow Orchid (1987)", "Harbour 2049", "Harbour 2049 (2017)", "Comet Run (2000)", "Comet Run 2000 (1975)", "Signal 1988 (2015)", "Signal (2012)", "Hollow Bay 2005", "Hollow Bay (2021)", "Hollow Bay 2021", "The Glass Ferry 2025", "Old Mill 1950", "Silver Weir 2019", "Silver Weir (2021)", "Zinc Meadow 2023", "2023 Zinc Meadow", "Zinc Meadow (2023 TV series)", "Amber Wharf (2023)", "Quiet Plank (2022)", "2022 Quiet Plank", "Quiet Plank (2022 film)", "Island 2018", "Orchard (1987)", "Moss 2022", "2022", "(2022)"]
await step("as reported", async () => { for (const title of REPORTED) { await both("as reported", { title }); await ask("as reported", title, { query: title }) } })
await step("other ways, only Jellyfin has the show", async () => { for (const title of WAYS.map(v("Tern Island", 2018, "show"))) await both("other ways, show only in Jellyfin", { title }) })
await step("other ways, only Jellyfin has the film", async () => { for (const title of WAYS.map(v("Slow Orchard", 1987, "film"))) await both("other ways, film only in Jellyfin", { title }) })
await step("other ways, Sonarr has the show", async () => { for (const title of WAYS.map(v("Copper Lane", 2025, "series"))) await both("other ways, show in Sonarr", { title }) })
await step("other ways, Radarr has the film", async () => { for (const title of WAYS.map(v("Tin Compass", 2024, "movie"))) await both("other ways, film in Radarr", { title }) })
await step("said aloud, or a decade", async () => { for (const title of SAID) await both("said", { title }) })
await step("names that hold a year, and near ones", async () => { for (const title of TRICKY) await both("tricky", { title }) })
await step("with a kind, or an episode", async () => { for (const a of [{ title: "Tern Island (2018)", kind: "series" }, { title: "2018 Tern Island", kind: "series" }, { title: "Tern Island (2018)", kind: "movie" }, { title: "Slow Orchard - 1987", kind: "movie" }, { title: "Tern Island (2018) S01E01" }, { title: "2018 Tern Island S01E01" }, { title: "Tern Island 2018 season 1" }, { title: "Tern Island (2018 TV series) S01E02" }, { title: "Bright Pier", kind: "series", year: 2003 }, { title: "Tern Island", year: 2018 }]) await both("with a kind", a) })
const SOME = ["Tern Island (2018)", "2018 Tern Island", "Slow Orchard - 1987", "Copper Lane (2025 TV series)", "Zinc Meadow (2023)", "Quiet Plank (2022)"]
await step("Jellyseerr finds loosely", async () => { rules(loosely); for (const title of SOME) await both("loose", { title }); rules([]) })
await step("an app that's away", async () => {
  for (const [label, r] of [["Jellyfin fails", [{ port: 5082, match: ".", status: 500 }]], ["Jellyfin silent", [{ port: 5082, match: "searchTerm", late: 60000 }]], ["Jellyseerr fails", [{ port: 5070 }]], ["Sonarr fails", [{ port: 5081, match: "^(?!.*/health)", status: 500 }]], ["Radarr fails", [{ port: 5083, match: "^(?!.*/health)", status: 500 }]]]) { rules(r); for (const title of SOME) await both(label, { title }) } rules([]) })
const K = "see253see253see253", H = { "X-Api-Key": K }, L = "http://127.0.0.1:5056/api/v1"
const count = async (when) => { const r = await http(`${L}/request?take=100`, { headers: H }); console.log("REQUESTS", when, "|", r.results.length, "|", r.results.map((x) => `${x.id} ${x.type} tmdb ${x.media.tmdbId}`).join("; ")); return r.results.length }
await step("asked for, not here yet", async () => {
  sh("docker", ["run", "-d", "--name", "seerr", "--network", "see", "-p", "5056:5055", "-e", `API_KEY=${K}`, "fallenbagel/jellyseerr:2.7.3"], { stdio: ["ignore", "pipe", "inherit"] })
  await until("Jellyseerr", () => http(`${L}/status`))
  await http(`${L}/auth/jellyfin`, { method: "POST", body: { username: "Robin", password: "see", email: "robin@example.invalid", hostname: "jellyfin", port: 8096, useSsl: false, urlBase: "", serverType: 2 } })
  await http(`${L}/settings/initialize`, { method: "POST", headers: H })
  for (const [mediaType, mediaId, name] of [["movie", 19, "Metropolis 1927"], ["tv", 6357, "The Twilight Zone 1959"], ["movie", 841, "Dune 1984"], ["movie", 335984, "Blade Runner 2049"], ["movie", 530915, "1917 (2019)"], ["movie", 62, "2001: A Space Odyssey 1968"], ["tv", 2316, "The Office 2005"], ["movie", 194, "Amelie 2001"], ["movie", 129, "Spirited Away 2001"], ["movie", 464052, "Wonder Woman 1984 (2020)"], ["movie", 387, "Das Boot 1981"]]) {
    const x = await http(`${L}/${mediaType}/${mediaId}`, { headers: H }); console.log("requesting", name, "| TMDB says", x.title ?? x.name, x.releaseDate ?? x.firstAirDate, "|", x.originalTitle ?? x.originalName)
    await http(`${L}/request`, { method: "POST", headers: H, body: { mediaType, mediaId, ...(mediaType === "tv" ? { seasons: [1] } : {}) } })
  }
  await begin({ ...pass, jellyseerr: { url: "http://seerr:5055", apiKey: K } }); await count("before he is asked anything")
  for (const title of ["Metropolis", "The Twilight Zone", "Dune", "Blade Runner 2049", "1917", "2001: A Space Odyssey", "The Office", "Am\u00e9lie", "Spirited Away", "Wonder Woman 1984", "Das Boot"]) await both("requested, no year given", { title })
  for (const title of ["Metropolis 1927", "Metropolis (1927)", "Metropolis from 1927", "The Twilight Zone 1959", "The Twilight Zone (1959)", "The Twilight Zone from 1959"]) await both("requested, as reported", { title })
  for (const title of [...WAYS.map(v("Metropolis", 1927, "film")), ...["X Y", "Y X", "the Y X", "X (Y TV series)", "X Y KIND", "X, the Y one", "X \u2013 Y", "X that came out in Y"].map(v("The Twilight Zone", 1959, "show"))]) await both("requested, other ways", { title })
  for (const title of ["Dune 1984", "Dune (1984)", "the 1984 Dune", "Dune 2021", "Dune (2021)", "Dune (1984 film)", "Blade Runner 2049 (2017)", "Blade Runner 2049 2017", "Blade Runner 1982", "Blade Runner (1982)", "1917 (2019)", "1917 2019", "2019 1917", "2001: A Space Odyssey (1968)", "2001 A Space Odyssey 1968", "2001 Space Odyssey", "The Office 2005", "The Office (2005)", "The Office (US) 2005", "The Office (US) (2005)", "The Office 2001", "The Office (2001)", "The Office (UK)", "Am\u00e9lie 2001", "Amelie (2001)", "Le Fabuleux Destin d'Am\u00e9lie Poulain 2001", "Le Fabuleux Destin d'Am\u00e9lie Poulain (2001)", "Spirited Away (2001)", "\u5343\u3068\u5343\u5c0b\u306e\u795e\u96a0\u3057 (2001)", "\u5343\u3068\u5343\u5c0b\u306e\u795e\u96a0\u3057 2001", "Wonder Woman 1984 (2020)", "Wonder Woman 1984 2020", "Wonder Woman (2017)", "Wonder Woman 2017", "Das Boot 1981", "Das Boot (1981)", "The Boat (1981)", "Metropolis 2001", "Metropolis (1928)", "Casablanca 1942", "Casablanca (1942)", "the 1942 film Casablanca", "Nosferatu (1922)", "Nosferatu 2024", "Bonanza 1959", "Tern Island (2018)"]) await both("requested, names and versions", { title })
  await count("after both tools")
})
await step("doing as he is told", async () => { for (const a of [{ title: "Metropolis 1927" }, { title: "Metropolis (1927)", kind: "movie" }, { title: "The Twilight Zone (1959)", kind: "series" }, { title: "Dune (1984)", kind: "movie" }, { title: "Moss Harbour (2022)" }]) { await ask("media_request", a.title, a, "media_request"); await count(`after media_request ${JSON.stringify(a)}`) } })
fs.writeFileSync(`${W}/out/look.json`, JSON.stringify(rows)); process.exit(0)
