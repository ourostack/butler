// Asks his own tools and writes down what came back. Nothing here judges.
import fs from "node:fs"; import { spawn } from "node:child_process"; import readline from "node:readline"
import { addFilm, addShow, command, env, HERE, http, radarr, say, setupArr, sh, sleep, sonarr, until, W } from "./lib.mjs"
const rows = [], X = "0123456789abcdef0123456789abcdef", cred = `${W}/bundle/mcp/media-credentials.json`
fs.writeFileSync(`${W}/files/pass.json`, "[]")
sh("docker", ["run", "-d", "--name", "extra", "--network", "see", "-p", "5070:5070", "-v", `${W}/files:/files:ro`, "-v", `${HERE}:/see286:ro`, "node:22-bookworm-slim", "node", "/see286/extra.mjs"])
const settings = (x) => fs.writeFileSync(cred, JSON.stringify({ sonarr: { url: "http://sonarr:8989", apiKey: X }, radarr: { url: "http://radarr:7878", apiKey: X }, jellyseerr: { url: "http://extra:5070/seerr", apiKey: "x" }, prowlarr: { url: "http://extra:5070/prowlarr", apiKey: "x" }, ...x }))
function open() {
  const c = spawn("docker", ["run", "--rm", "-i", "--network", "see", "--user", "10001:10001", "--mount", `type=bind,src=${W}/bundle,dst=/home/ouro/AgentBundles/${env.AGENT}.ouro`, "--mount", `type=bind,src=${HERE},dst=/see286,ro`, "--entrypoint", "node", env.IMG, "/see286/session.cjs", env.AGENT], { stdio: ["pipe", "pipe", "pipe"] })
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
  [990008, 880008, "Signal 1988", 2015, { S01E01: "dub" }], [990009, 880009, "Signal", 2012, { S01E01: "eng" }], [990010, 880010, "Open Season", 2020, { S01E01: "dub" }], [990007, 880007, "The Glass Ferry", 2025, { S01E01: "eng" }], [990011, 880011, "Empty Quay", 2024, null], [990031, 880061, "The Finale of 2015", 2016, { S01E01: "eng" }], [990032, 880062, "Night Ferry Crossing", 2020, { S01E01: "eng" }], [990014, 880014, "The Green House", 2023, { S01E01: "eng" }], [990015, 880015, "Comet Run", 2000, { S01E01: "eng" }], [990016, 880016, "Kite Wars: The Long Wind", 2008, { S01E01: "eng" }], [990018, 880018, "The Ninth Season", 2019, { S01E01: "eng" }], [990019, 880019, "Letters from 1950", 2018, { S01E01: "eng" }], [990020, 880020, "Muddy 4x4", 2016, { S01E01: "eng" }]]) {
  const s = await addShow(id, t), dir = `${W}/media/tv${s.path.slice(3)}`; shows.push(s); await until("episodes", async () => (await sonarr(`/episode?seriesId=${s.id}`)).length)
  seerr[`tv/${tm}`] = { title: t.replace(/ \(\d+\)$/, ""), lang: "en", year, svc: s.id, tvdb: id }
  if (files) { for (const [k, what] of Object.entries(files)) put(what, `${dir}/Season ${+k.slice(1, 3)}/${t} - ${k} WEBDL-1080p.mkv`); nfo(dir, "tvshow", t, [["tvdb", id], ["tmdb", tm]], year) }
}
for (const [id, t, year, what] of [[770003, "Tin Compass", 2024, "dub"], [770005, "The Glass Ferry", 2024, "dub"], [770020, "Harbour 2049", 2017, "dub"], [770021, "Harbour", 1982, "eng"], [770022, "Comet Run 2000", 1975, "eng"], [770023, "Summer '25", 2023, "eng"], [770024, "Internal", 2021, "eng"], [770081, "Vive la Fra", 2019, "eng"], [770082, "Brass Heron 2", 2018, "eng"], [770083, "Zinc Meadow Rising", 2022, "eng"], [770084, "The Old Salt Kettle", 2015, "eng"], [770085, "La Torre Azul 2", 2021, "eng"], [335984, "Blade Runner 2049", 2017, "eng"], [770086, "Rook's Landing Party", 2020, "eng"], [770087, "Spider-Wren 2", 2019, "eng"], [770088, "Тихий Берег 2", 2021, "eng"], [770089, "Синяя Река", 2017, "eng"], [9471, "Charlie's Angels: Full Throttle", 2003, "eng"], [863, "Toy Story 2", 1999, "eng"], [10138, "Iron Man 2", 2010, "eng"], [76341, "Mad Max: Fury Road", 2015, "eng"], [361743, "Top Gun: Maverick", 2022, "eng"], [558, "Spider-Man 2", 2004, "eng"], [809, "Shrek 2", 2004, "eng"], [604, "The Matrix Reloaded", 2003, "eng"]]) {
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
onlyJellyfin("movie", "Oaks", 2018, 770071); onlyJellyfin("movie", "Otar", 2012, 770072)
for (const [k, t, y, id] of [["movie", "Night of the Living Dead", 1968, 10331], ["movie", "Nosferatu", 1922, 653], ["series", "Bonanza", 1959, 2442]]) onlyJellyfin(k, t, y) // real names, for the real Jellyseerr
seerr["tv/880013"] = { title: "Zinc Meadow", lang: "en", year: 2023, asked: 880013, tvdb: 990013 } // asked for, and not in Sonarr yet
for (const [k, title, year, x] of [["movie/770091", "Vive la", 2009], ["tv/880071", "The Finale", 2012], ["tv/880072", "2015", 2014], ["movie/770092", "Brass Heron", 1961], ["movie/770093", "Salt Kettle", 2003], ["movie/770094", "Night Ferry", 1999], ["movie/770095", "Blue Tower", 2010, { orig: "La Torre Azul" }], ["movie/770096", "Rook's Landing", 2011], ["movie/770097", "Spider-Wren", 2014], ["movie/770098", "Тихий Берег", 2016]]) seerr[k] = { title, lang: "en", year, ...x } // exist, and nobody has them
for (const id of [335984, 9471, 863, 10138, 76341, 361743, 558, 809, 604]) delete seerr[`movie/${id}`]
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
for (let i = 0; i < 2; i++) { await http(`${J}/Library/Refresh`, { method: "POST", headers: T }); await sleep(5000); await until("Jellyfin's scan", async () => (await http(`${J}/ScheduledTasks`, { headers: T })).find((x) => x.Key === "RefreshLibrary").State === "Idle", { every: 2000, tries: 450 }) }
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
await begin(pass)
const lines = [], started = () => sh("docker", ["logs", "extra"]).split("\n").filter((l) => /^508[13] POST \/api\/v3\/command/.test(l)).length
/** want: "asks" (nothing starts, and it asks) or the title that must be searched for. */
async function one(part, want, tool, args) {
  const before = started(), r = await b.call(tool, args), x = r.result ?? {}; await sleep(300); const began = started() - before
  const asked = x.result === "ambiguous", about = x.title ?? x.series
  const right = want === "asks" ? asked && began === 0 : !asked && about === want && (began > 0 || tool === "media_fill_missing")
  lines.push({ part, want, tool, args, right, began, seconds: r.seconds, result: x })
  console.log(`${right ? "ok   " : "WRONG"} [${part}] ${tool} ${JSON.stringify(args)} | want ${want} | searches started ${began} | ${r.seconds} s | ${JSON.stringify(x).slice(0, 700)}`)
}
const N = "media_search_now", F = "media_fill_missing", film = (title) => ({ kind: "movie", title }), show = (title) => ({ kind: "series", title })
await step("A title that is not here, with a longer one that is", async () => {
  for (const t of ["Vive la", "vive la", "Vive la 2009", "Vive la (2009)", "Vive.la", "the Vive la", "Brass Heron", "Brass-Heron", "Salt Kettle", "La Torre Azul", "Rook's Landing", "Rook\u2019s Landing", "Rooks Landing", "Spider-Wren", "Spider Wren", "\u0422\u0438\u0445\u0438\u0439 \u0411\u0435\u0440\u0435\u0433"]) await one("not here", "asks", N, film(t))
  for (const t of ["The Finale", "the finale", "Finale", "The-Finale", "The Finale (2012)", "2015"]) { await one("not here", "asks", N, show(t)); await one("not here", "asks", F, { series: t }) }
})
await step("The way round it must still work", async () => {
  for (const [t, want] of [["Vive la Fr", "Vive la Fra"], ["Vive la Fra", "Vive la Fra"], ["Zinc Meadow", "Zinc Meadow Rising"], ["Old Salt", "The Old Salt Kettle"], ["Brass Heron 2", "Brass Heron 2"]]) await one("short or full name", want, N, film(t))
  for (const [t, want] of [["The Finale of", "The Finale of 2015"], ["The Finale of 2015", "The Finale of 2015"], ["Copper", "Copper Lane"], ["Night Ferry", "Night Ferry Crossing"], ["Copper Lane", "Copper Lane"], ["Hollow Bay (2021)", "Hollow Bay (2021)"]]) { await one("short or full name", want, N, show(t)); await one("short or full name", want, F, { series: t }) }
  const id = films.find((f) => f.title === "Vive la Fra").id
  await one("after the answer", "Vive la Fra", N, { kind: "movie", service_id: id })
})
await step("Jellyseerr is down", async () => {
  rules([{ port: 5070 }]); await one("Jellyseerr down", "asks", N, film("Vive la")); await one("Jellyseerr down", "asks", F, { series: "The Finale" }); await one("Jellyseerr down", "Vive la Fra", N, film("Vive la Fra"))
  for (const second of ["fail", "cut", "junk"]) { rules([{ port: 5070, keep: true, second }]); await one(`second look: ${second}`, "asks", N, film("Vive.la")) }
  rules([])
})
await step("A house without Jellyseerr", async () => { await begin({ ...pass, jellyseerr: undefined }); await one("no Jellyseerr", "Vive la Fra", N, film("Vive la Fr")); await one("no Jellyseerr", "The Finale of 2015", F, { series: "The Finale of" }) })
await step("The real Jellyseerr, with well-known names", async () => {
  const K = "see286see286see286", H = { "X-Api-Key": K }, L = "http://127.0.0.1:5056/api/v1"
  sh("docker", ["run", "-d", "--name", "seerr", "--network", "see", "-p", "5056:5055", "-e", `API_KEY=${K}`, "fallenbagel/jellyseerr:2.7.3"], { stdio: ["ignore", "pipe", "inherit"] })
  await until("Jellyseerr", () => http(`${L}/status`)); console.log("Jellyseerr", (await http(`${L}/status`)).version)
  await http(`${L}/auth/jellyfin`, { method: "POST", body: { username: "Robin", password: "see", email: "robin@example.invalid", hostname: "jellyfin", port: 8096, useSsl: false, urlBase: "", serverType: 2 } }); await http(`${L}/settings/initialize`, { method: "POST", headers: H })
  const PAIRS = [[335984, "Blade Runner 2049", "Blade Runner"], [863, "Toy Story 2", "Toy Story"], [10138, "Iron Man 2", "Iron Man"], [76341, "Mad Max: Fury Road", "Mad Max"], [361743, "Top Gun: Maverick", "Top Gun"], [558, "Spider-Man 2", "Spider-Man"], [809, "Shrek 2", "Shrek"], [604, "The Matrix Reloaded", "The Matrix"], [9471, "Charlie's Angels: Full Throttle", "Charlie's Angels"]]
  for (const [mediaId, name] of PAIRS) { const x = await http(`${L}/movie/${mediaId}`, { headers: H }); console.log(`${x.title === name ? "id ok" : "!! WRONG ID"} ${mediaId} ${name} = ${x.title}`); await http(`${L}/request`, { method: "POST", headers: H, body: { mediaType: "movie", mediaId } }) }
  await begin({ ...pass, jellyseerr: { url: "http://seerr:5055", apiKey: K } })
  for (const [, long, short] of PAIRS) for (const t of [short, `${short}!`]) await one("real Jellyseerr", "asks", N, film(t))
  for (const [, long] of PAIRS) await one("real Jellyseerr", long, N, film(long))
  for (const [t, want] of [["Blade Runner 20", "Blade Runner 2049"], ["Matrix Reload", "The Matrix Reloaded"], ["Top Gun Mav", "Top Gun: Maverick"], ["Mad Max 2015", "Mad Max: Fury Road"]]) await one("real Jellyseerr, shortened", want, N, film(t))
})
say("Counts"); for (const part of [...new Set(lines.map((l) => l.part))]) { const l = lines.filter((x) => x.part === part); console.log(`${part} | tried ${l.length} | wrong ${l.filter((x) => !x.right).map((x) => `${x.args.title ?? x.args.series}${x.tool === F ? " (fill)" : ""}`).join(", ") || "none"} | slowest ${Math.max(...l.map((x) => x.seconds ?? 0))} s`) }
fs.writeFileSync(`${W}/out/look.json`, JSON.stringify(lines)); process.exit(0)
