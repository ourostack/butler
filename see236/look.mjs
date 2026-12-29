// Asks his own tools and writes down what came back. Nothing here judges.
import fs from "node:fs"; import { spawn } from "node:child_process"; import readline from "node:readline"
import { addFilm, addShow, command, env, HERE, http, radarr, say, setupArr, sh, sleep, sonarr, until, W } from "./lib.mjs"
const rows = [], X = "0123456789abcdef0123456789abcdef", cred = `${W}/bundle/mcp/media-credentials.json`
fs.writeFileSync(`${W}/files/pass.json`, "[]")
sh("docker", ["run", "-d", "--name", "extra", "--network", "see", "-p", "5070:5070", "-v", `${W}/files:/files:ro`, "-v", `${HERE}:/see236:ro`, "node:22-bookworm-slim", "node", "/see236/extra.mjs"])
const settings = (x) => fs.writeFileSync(cred, JSON.stringify({ sonarr: { url: "http://sonarr:8989", apiKey: X }, radarr: { url: "http://radarr:7878", apiKey: X }, jellyseerr: { url: "http://extra:5070/seerr", apiKey: "x" }, prowlarr: { url: "http://extra:5070/prowlarr", apiKey: "x" }, ...x }))
function open() {
  const c = spawn("docker", ["run", "--rm", "-i", "--network", "see", "--user", "10001:10001", "--mount", `type=bind,src=${W}/bundle,dst=/home/ouro/AgentBundles/${env.AGENT}.ouro`, "--mount", `type=bind,src=${HERE},dst=/see236,ro`, "--entrypoint", "node", env.IMG, "/see236/session.cjs", env.AGENT], { stdio: ["pipe", "pipe", "pipe"] })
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
  [990008, 880008, "Signal 1988", 2015, { S01E01: "dub" }], [990009, 880009, "Signal", 2012, { S01E01: "eng" }], [990010, 880010, "Open Season", 2020, { S01E01: "dub" }], [990007, 880007, "The Glass Ferry", 2025, { S01E01: "eng" }], [990011, 880011, "Empty Quay", 2024, null], [990014, 880014, "The Green House", 2023, { S01E01: "eng" }], [990015, 880015, "Comet Run", 2000, { S01E01: "eng" }], [990016, 880016, "Kite Wars: The Long Wind", 2008, { S01E01: "eng" }], [990018, 880018, "The Ninth Season", 2019, { S01E01: "eng" }], [990019, 880019, "Letters from 1950", 2018, { S01E01: "eng" }], [990020, 880020, "Muddy 4x4", 2016, { S01E01: "eng" }], [990030, 0, "Dusk Ferry", 2022, { S01E01: "eng" }], ...(process.env.SHELF === "clash" ? [[990031, 880031, "Watch Copper Lane", 2020, { S01E01: "eng" }], [990032, 880032, "Copper Lane Pilot", 2019, { S01E01: "eng" }], [990033, 880033, "Lane Christmas", 2018, { S01E01: "eng" }]] : [])]) {
  const s = await addShow(id, t), dir = `${W}/media/tv${s.path.slice(3)}`; shows.push(s); await until("episodes", async () => (await sonarr(`/episode?seriesId=${s.id}`)).length)
  if (tm) seerr[`tv/${tm}`] = { title: t.replace(/ \(\d+\)$/, ""), lang: "en", year, svc: s.id, tvdb: id }
  if (files) { for (const [k, what] of Object.entries(files)) put(what, `${dir}/Season ${+k.slice(1, 3)}/${t} - ${k} WEBDL-1080p.mkv`); nfo(dir, "tvshow", t, [["tvdb", id], ...(tm ? [["tmdb", tm]] : [])], year) }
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
onlyJellyfin("movie", "Oaks", 2018, 770071); onlyJellyfin("movie", "Otar", 2012, 770072)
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
for (let i = 0; i < 2; i++) { await http(`${J}/Library/Refresh`, { method: "POST", headers: T }); await sleep(5000); await until("Jellyfin's scan", async () => (await http(`${J}/ScheduledTasks`, { headers: T })).find((x) => x.Key === "RefreshLibrary").State === "Idle", { every: 3000, tries: 400 }) }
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
const loosely = [{ port: 5070, loose: true, match: "never" }], slow = [{ port: 5082, match: ".", late: 25000 }]
const writes = () => sh("docker", ["logs", "extra"]).split("\n").filter((l) => /^50(70|81|83) (POST|PUT|DELETE)/.test(l)).length
const lines = []
// Written before any run. ask:X|Y = must not play, must offer each named, and nothing twice. first:X = the same, X first. play:X = plays X itself.
// not:X = must not play or offer X. none = plays and offers nothing. free = written down only.
const L = (part, want, ...titles) => titles.map((t) => [part, want, t])
const PLAIN = [
  ...L("#188 reported: a spin-off", "not:Copper Lane", "Copper Lane - Red Moon"), ...L("#188 with a colon", "not:Copper Lane", "Copper Lane: Red Moon"),
  ...L("#188 other ways", "not:Copper Lane", "Copper Lane \u2013 Red Moon", "Copper Lane \u2014 Red Moon", "Copper Lane-Red Moon", "COPPER LANE - RED MOON", "Copper Lane - The Red Moon", "Copper Lane - Red Moon S01E01", "Copper Lane - Red Moon 2025", "Copper Lane - Red Moon 4k", "watch Copper Lane - Red Moon", "Copper Lane - Red", "Coper Lane - Red Moon"),
  ...L("#188 other shows", "not:Moss Harbour", "Moss Harbour - Red Moon"), ...L("#188 other shows", "not:Tin Compass", "Tin Compass - Red Moon"), ...L("#188 other shows", "not:Lantern Road", "Lantern Road - Blue Hill"),
  ...L("lower case, said to be the same", "free", "copper lane - red moon"),
  ...L("a remark after a dash", "has:Copper Lane", "Copper Lane - Dubbed", "Copper Lane - English Audio", "Copper Lane - The Original", "Copper Lane - Christmas one", "Copper Lane - 4k", "Copper Lane - last episode", "Copper Lane - in Italian", "Copper Lane - Christmas special", "Copper Lane - Season 1", "Copper Lane - S01E03", "Copper Lane - Episode 3", "Copper Lane - Director's Cut", "Copper Lane - Box Set", "Copper Lane - With Subtitles", "Copper Lane - please"),
  ...L("a dash for the colon in its name", "has:Kite Wars: The Long Wind", "Kite Wars - The Long Wind", "Kite Wars: The Long Wind", "Kite Wars \u2013 The Long Wind"),
  ...L("#185 with only the main show here", "ask:Copper Lane", "Watch Copper Lane 4k", "Watch Copper Lane box set", "watch Copper Lane 4k", "Play Copper Lane 4k"),
  ...L("spelled right", "play:Copper Lane", "Copper Lane", "Copper Lane S01E03"), ...["Lantern Road", "Harbour 2049", "Paper Moth", "Moss Harbour", "Tin Compass"].flatMap((t) => L("spelled right", `play:${t}`, t)),
  ...L("nobody has it", "none", "Zebra Cabinet", "Zebra Cabinet - Red Moon", "watch Zebra Cabinet 4k"),
]
const CLASH = [
  ...L("#185 reported", "first:Watch Copper Lane", "Watch Copper Lane 4k", "Watch Copper Lane box set"),
  ...L("#185 other ways", "first:Watch Copper Lane", "Watch Copper Lane 1080p", "Watch Copper Lane HDR", "Watch Copper Lane bluray", "Watch Copper Lane dubbed", "Watch Copper Lane in Italian", "Watch Copper Lane with subtitles", "Watch Copper Lane miniseries", "Watch Copper Lane special", "Watch Copper Lane pilot", "Watch Copper Lane finale", "Watch Copper Lane last episode", "Watch Copper Lane complete series", "WATCH COPPER LANE 4K", "watch Watch Copper Lane 4k", "the complete Watch Copper Lane", "Watch Copper Lane - 4k", "[NONE] Watch Copper Lane [BD 1080p][x265]", "Watch Coper Lane 4k"),
  ...L("lower case", "free", "watch copper lane 4k", "watch copper lane box set", "watch the Copper Lane 4k"),
  ...L("the main show by name", "ask:Copper Lane", "Copper Lane 4k", "Copper Lane box set", "Play Copper Lane 4k"),
  ...L("a spin-off of the Watch show", "not:Watch Copper Lane", "Watch Copper Lane - Red Moon", "Watch Copper Lane: Red Moon"), ...L("#188 with both here", "not:Copper Lane", "Copper Lane - Red Moon", "Copper Lane: Red Moon"),
  ...L("spelled right", "play:Copper Lane", "Copper Lane", "Copper Lane S01E03"), ...["Watch Copper Lane", "Copper Lane Pilot", "Lane Christmas"].flatMap((t) => L("spelled right", `play:${t}`, t)), ...L("spelled right", "play:Watch Copper Lane", "Watch Copper Lane S01E01"),
  ...L("nobody has it", "none", "Zebra Cabinet box set", "watch Zebra Cabinet"),
]
const CASES = process.env.SHELF === "clash" ? CLASH : PLAIN
const bare = (t) => String(t ?? "").replace(/ \(\d{4}\)$/, ""), key2 = (c) => `${bare(c.title)}|${c.year ?? ""}|${c.kind ?? c.media_type ?? ""}`
const twice = (l) => { const k = (l ?? []).map(key2); return [...new Set(k.filter((x, i) => k.indexOf(x) !== i))] }
async function look(how, part, want, title) {
  const before = writes(), P = await b.call(T2, { title }), S = await b.call(T1, { title }), F = await b.call("media_search", { query: title }), sent = writes() - before, p = P.result ?? {}, s = S.result ?? {}, f = F.result ?? {}
  const rowsP = p.candidates ?? p.library_matches ?? [], offered = rowsP.map((c) => bare(c.title)), [w, x] = want.split(/:(.*)/s), names = (x ?? "").split("|"), here = (f.library_matches ?? []).map((c) => bare(c.title))
  const dup = { play: twice(rowsP), status: twice(s.library_matches ?? s.candidates), search: twice(f.library_matches) }, doubled = Object.values(dup).some((d) => d.length)
  const right = w === "free" ? null : w === "has" ? (offered.includes(x) || (p.playable === true && bare(p.title) === x)) && !doubled : w === "ask" ? !p.playable && names.every((n) => offered.includes(n)) && !doubled : w === "first" ? !p.playable && offered[0] === x && !doubled : w === "play" ? p.playable === true && bare(p.title) === x : w === "not" ? !(p.playable && bare(p.title) === x) && !offered.includes(x) : !p.playable && !offered.length
  const inSearch = ["ask", "first", "play", "has"].includes(w) ? names.every((n) => here.includes(n)) : w === "none" ? !here.length : null
  const sm = s.found ? `found ${s.title ?? s.request?.title ?? s.request?.tmdb_id}` : `offers ${JSON.stringify((s.library_matches ?? s.candidates ?? []).map((c) => bare(c.title)))}`
  lines.push({ how, part, want, title, right, inSearch, dup, sent, seconds: [P.seconds, S.seconds, F.seconds], play: p, status: s, search: f })
  console.log(`${right === null ? "--" : right ? "ok" : "XX"} [${how}] ${part} | ${title} | want ${want} | play: playable=${p.playable} title=${JSON.stringify(p.title ?? null)} reason=${p.reason ?? "-"} offers=${JSON.stringify(offered)} | status: ${sm} | search ${inSearch === null ? "--" : inSearch ? "ok" : "XX"} ${JSON.stringify(here)} | twice ${doubled ? JSON.stringify(dup) : "no"} | writes ${sent} | ${P.seconds}/${S.seconds}/${F.seconds} s`)
  if (right === false) console.log("     play " + JSON.stringify(p).slice(0, 700))
}
for (const [how, r] of [["strict search", []], ["loose search", loosely]]) await step(how, async () => { rules(r); for (const [part, want, title] of CASES) await look(how, part, want, title); rules([]) })
await step("Jellyfin takes 25 seconds over everything", async () => { rules(slow); for (const [part, want, title] of L("slow Jellyfin", "free", "Copper Lane Christmas special", "Coper Lane Christmas special", "watch the pilot of Copper Lane", "Moss Harbour Christmas special", "Copper Lane")) { await look("slow Jellyfin", part, want, title); const l = lines.at(-1); console.log("     says: play " + JSON.stringify(l.play.notes ?? l.play.note ?? null).slice(0, 500) + " | search " + JSON.stringify(l.search.notes ?? l.search.note ?? null).slice(0, 500)) } rules([]) })
await step("Tools that change something, with a title that had to be worked out", async () => {
  const guess = CASES.filter(([p, w]) => /^#1/.test(p) && /^(ask|first|not)/.test(w)).map((c) => c[2]).slice(0, 8), calls = (t) => [["media_diagnose_and_fix", { title: t }], ["media_search_now", { kind: "series", title: t }], ["media_fill_missing", { series: t }]]
  for (const [group, list] of [["worked out", guess], ["plain name, which should act", ["Copper Lane", "Lantern Road"]]]) for (const title of list) for (const [tool, args] of calls(title)) { const n = writes(), r = await b.call(tool, args), sent = writes() - n; lines.push({ how: "changes", part: `${group}: ${tool}`, title, right: null, sent, result: r.result }); if (sent || group !== "worked out") console.log(`${group} | ${tool} | ${title} | sent ${sent} | ${JSON.stringify(r.result).slice(0, 300)}`) }
})
say("Counts"); for (const how of ["strict search", "loose search", "slow Jellyfin", "changes"]) for (const part of [...new Set(lines.filter((x) => x.how === how).map((c) => c.part))]) { const l = lines.filter((x) => x.how === how && x.part === part); console.log(`${how} | ${part} | right ${l.filter((x) => x.right).length} of ${l.length} | wrong: ${l.filter((x) => x.right === false).map((x) => x.title).join(", ") || "none"} | not in search: ${l.filter((x) => x.inSearch === false).map((x) => x.title).join(", ") || "none"} | writes ${l.reduce((n, x) => n + x.sent, 0)}`) }
fs.writeFileSync(`${W}/out/look.json`, JSON.stringify(lines)); process.exit(0)
