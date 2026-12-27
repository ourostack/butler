// Issue 182 (part of 77): somebody asks "is the new episode ready to watch?" and he looks it up with media_search. Does the answer say
// that the file starts in another language? Real Sonarr, Radarr and Jellyfin, his own tools through his own program, no model.
import fs from "node:fs"
import { addFilm, addShow, ask, command, env, HERE, http, radarr, say, setupArr, sh, sleep, sonarr, until, W } from "./lib.mjs"
const J = "http://jellyfin:8096", A = (t) => ({ Authorization: `MediaBrowser Client="see", Device="see", DeviceId="see", Version="1"${t ? `, Token="${t}"` : ""}` })
const freq = { ita: 200, eng: 440, und: 800, tgl: 700 }
function make(file, audio, subs = []) {
  fs.mkdirSync(file.replace(/\/[^/]*$/, ""), { recursive: true }); const srt = `${W}/files/s.srt`; fs.writeFileSync(srt, "1\n00:00:01,000 --> 00:00:05,000\nun cartello\n")
  const a = ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=5:d=170"]; audio.forEach((l) => a.push("-f", "lavfi", "-i", `sine=f=${freq[l]}:d=170`)); subs.forEach(() => a.push("-i", srt))
  for (let i = 0; i < 1 + audio.length + subs.length; i++) a.push("-map", String(i))
  a.push("-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-c:s", "srt", "-disposition:a", "0"); audio.forEach((l, i) => { if (l !== "und") a.push(`-metadata:s:a:${i}`, `language=${l}`) }); subs.forEach(([l, f], i) => a.push(`-metadata:s:s:${i}`, `language=${l}`, `-disposition:s:${i}`, f ? "forced" : "0")); sh("ffmpeg", [...a, file])
}
const FORCED = [["ita", true], ["eng", false]], DUB = [["ita", "eng"], FORCED], ENG = [["eng"]]
await setupArr(sonarr, "/tv"); await setupArr(radarr, "/movies")
// ---- the shelf. Copper Lane is the one reported: two English episodes, then a new one with Italian first.
const S = { "Copper Lane": [990002, "en", { 1: ENG, 2: ENG, 3: DUB }], "Strada Lontana": [990003, "it", { 1: [["ita", "eng"]] }], "Slate Harbor": [990004, "en", { 1: ENG, 2: ENG }], "Fern Valley": [990005, "en", { 1: [["ita"]] }], "Birch Point": [990007, "en", { 1: [["und", "eng"]] }], "Twin Bells": [990008, "en", { 1: DUB }], "Kite Parade": [990010, "en", {}] }
const F = [[770003, "Tin Compass", 2024, DUB], [770009, "Harvest Bell", 2024, ENG], [770006, "Blue Kite Hill", 2024, [["tgl", "eng"]]], [770002, "Quiet Orchard", 2024, [["und", "eng"]]], [770012, "Willow Gate", 2024, [["ita", "eng"]]], [770017, "Night Tram", 2024, DUB], [770024, "Night Tram", 2019, ENG], [770007, "Amber Signal", 2024, null]]
const shows = {}, films = {}
const ids = (kind, title, list) => `<?xml version="1.0"?><${kind}><title>${title}</title>${list.map(([t, i]) => `<uniqueid type="${t}">${i}</uniqueid><${t}id>${i}</${t}id>`).join("")}</${kind}>`
for (const [t, [id, , eps]] of Object.entries(S)) {
  shows[t] = await addShow(id, t); const dir = `${W}/media/tv/${t}`
  for (const [e, spec] of Object.entries(eps)) make(`${dir}/Season 1/${t} - S01E0${e} - WEBDL-1080p.mkv`, ...spec)
  if (Object.keys(eps).length) fs.writeFileSync(`${dir}/tvshow.nfo`, ids("tvshow", t, [["tvdb", id], ["tmdb", id - 110000]]))
}
for (const [id, t, year, spec] of F) {
  films[id] = year === 2024 ? await addFilm(id, t) : await radarr("/movie", { method: "POST", body: { tmdbId: id, title: t, year, qualityProfileId: 1, rootFolderPath: "/movies", monitored: true, minimumAvailability: "released", addOptions: { searchForMovie: false } } })
  if (spec) { const dir = `${W}/media/movies/${films[id].path.split("/").pop()}`; make(`${dir}/${t} (${year}) WEBDL-1080p.mkv`, ...spec); fs.writeFileSync(`${dir}/movie.nfo`, ids("movie", t, [["tmdb", id]])) }
}
make(`${W}/media/movies/Garden Reel (2020)/Garden Reel (2020).mkv`, ...DUB) // only Jellyfin has this one
fs.writeFileSync(`${W}/files/asked.json`, JSON.stringify({ "tv/880002": shows["Copper Lane"].id, "movie/770003": films[770003].id }))
sh("chmod", ["-R", "777", `${W}/media`])
await until("episodes", async () => (await sonarr(`/episode?seriesId=${shows["Copper Lane"].id}`)).length === 12)
for (const s of Object.values(shows)) await command(sonarr, { name: "RescanSeries", seriesId: s.id }); for (const f of Object.values(films)) await command(radarr, { name: "RescanMovie", movieId: f.id })
// ---- Jellyfin: two people, neither with a preferred language
await until("Jellyfin", () => http(`${J}/Startup/Configuration`, { headers: A() }))
await http(`${J}/Startup/Configuration`, { method: "POST", body: { UICulture: "en-US", MetadataCountryCode: "US", PreferredMetadataLanguage: "en" }, headers: A() }); await http(`${J}/Startup/User`, { headers: A() })
await http(`${J}/Startup/User`, { method: "POST", body: { Name: "Robin", Password: "see" }, headers: A() }); await http(`${J}/Startup/Complete`, { method: "POST", headers: A() })
const login = await http(`${J}/Users/AuthenticateByName`, { method: "POST", body: { Username: "Robin", Pw: "see" }, headers: A() }), T = A(login.AccessToken)
await http(`${J}/Auth/Keys?app=see`, { method: "POST", headers: T }); const key = (await http(`${J}/Auth/Keys`, { headers: T })).Items[0].AccessToken
await http(`${J}/Users/New`, { method: "POST", body: { Name: "Fern", Password: "see" }, headers: T })
for (const [name, t, p] of [["TV", "tvshows", "/media/tv"], ["Films", "movies", "/media/movies"]]) await http(`${J}/Library/VirtualFolders?name=${name}&collectionType=${t}&paths=${encodeURIComponent(p)}&refreshLibrary=false`, { method: "POST", body: { LibraryOptions: { EnableInternetProviders: false, EnableRealtimeMonitor: false, TypeOptions: [], PathInfos: [{ Path: p }] } }, headers: T })
for (let i = 0; i < 2; i++) { await http(`${J}/Library/Refresh`, { method: "POST", headers: T }); await sleep(5000); await until("Jellyfin's scan", async () => (await http(`${J}/ScheduledTasks`, { headers: T })).find((x) => x.Key === "RefreshLibrary").State === "Idle", { every: 2000 }) }
say("What Jellyfin itself starts each file with, asked as an app asks on play")
for (const it of (await http(`${J}/Items?userId=${login.User.Id}&recursive=true&includeItemTypes=Episode,Movie&fields=Path`, { headers: T })).Items) { const m = (await http(`${J}/Items/${it.Id}/PlaybackInfo?userId=${login.User.Id}`, { headers: T })).MediaSources[0], s = (i) => m.MediaStreams.find((x) => x.Index === i); console.log(it.Path, "| audio", s(m.DefaultAudioStreamIndex)?.Language ?? "unlabelled", "| subtitle", s(m.DefaultSubtitleStreamIndex)?.Language ?? "none") }
say("What Sonarr and Radarr have"); for (const [t, s] of Object.entries(shows)) console.log(t, (await sonarr(`/episodefile?seriesId=${s.id}`)).length, "files"); for (const [id, f] of Object.entries(films)) console.log(id, f.title, f.year, (await radarr(`/movie/${f.id}`)).hasFile)
// ---- his settings, through a relay that can hold an app's replies back
const cred = `${W}/bundle/mcp/media-credentials.json`, c = JSON.parse(fs.readFileSync(cred, "utf8")); delete c.unmanic
for (const a of ["sonarr", "radarr"]) c[a].url = c[a].url.replace(`//${a}`, "//relay"); fs.writeFileSync(cred, JSON.stringify({ ...c, jellyseerr: { url: "http://relay:5055", apiKey: "x" }, jellyfin: { url: "http://relay:8096", apiKey: key } }))
const cut = (o) => fs.writeFileSync(`${W}/files/cut.json`, JSON.stringify(o)); cut({})
sh("docker", ["run", "-d", "--name", "relay", "--network", "see", "-v", `${W}/files:/files:ro`, "-v", `${HERE}:/see138:ro`, "node:22-bookworm-slim", "node", "/see138/cut-relay.mjs"]); await sleep(3000)
const rows = []
function one(label, args, { tool = "media_search", state } = {}) {
  cut(state ?? {}); const [a] = ask([{ who: "family", tool, args }]); cut({}); const r = a.result ?? {}, all = JSON.stringify(r)
  const said = r.before_saying_ready ?? (all.match(/"(?:before_saying_ready|say_first|tell_them)":"((?:[^"\\]|\\.)*)"/) ?? [])[1] ?? (all.match(/[^"]*(?:Say this before|starts in)[^"]*/) ?? [])[0]
  rows.push({ label, tool, args, ms: a.ms, said: said ?? "NOTHING ABOUT LANGUAGE", shelf: (r.library_matches ?? []).map((m) => `${m.title} (${m.year ?? "?"}) on shelf ${m.has_file ?? m.on_shelf}`), error: r.error }); console.log(JSON.stringify(rows.at(-1))); fs.appendFileSync(`${W}/out/answers.ndjson`, JSON.stringify({ label, tool, args, ms: a.ms, result: r }) + "\n")
}
const q = (label, query, more = {}, o) => one(label, { query, ...more }, o)
say("As reported"); q("the show whose new episode starts in Italian", "Copper Lane"); q("the same, as a series", "Copper Lane", { kind: "series" }); q("the same, only what is on the shelf", "Copper Lane", { on_shelf: true }); one("the same, asked of media_request_status", { title: "Copper Lane" }, { tool: "media_request_status" })
say("Typed another way"); for (const [l, x] of [["small letters", "copper lane"], ["misspelled", "Coper Lane"], ["part of the name", "Copper"], ["with the episode", "Copper Lane S01E03"], ["with words", "new Copper Lane episode"], ["with the year", "Copper Lane 2025"]]) q(l, x)
say("Other titles"); q("only a dub", "Fern Valley"); q("a film, dub first", "Tin Compass"); q("a film, dub first, as a movie", "Tin Compass", { kind: "movie" }); q("a new show asked for by nobody, dub first", "Twin Bells")
say("Nothing to warn about"); q("English show in English", "Slate Harbor"); q("English film in English", "Harvest Bell"); q("Italian show in Italian", "Strada Lontana"); q("Italian film in Italian", "Willow Gate"); q("not on the shelf", "Amber Signal"); q("a show with no files", "Kite Parade"); q("nobody has it", "Zebra Quilt")
say("Can't be told"); q("first track unlabelled, a show", "Birch Point"); q("first track unlabelled, a film", "Quiet Orchard"); q("original language not certain", "Blue Kite Hill"); q("only Jellyfin has it", "Garden Reel")
say("More than one"); q("two films with one name", "Night Tram"); q("two films with one name, the older year", "Night Tram", { year_range: [2019, 2019] }); q("a name shared in part, not on the shelf itself", "Kite"); q("several bells", "Bell"); q("no name, browsing the shelf", undefined, { on_shelf: true, genres: ["Drama"] })
say("An app in trouble"); for (const [l, s] of [["Jellyfin never finishes", { jellyfin: "hold" }], ["Jellyfin refuses", { jellyfin: "refuse" }], ["Sonarr never finishes", { sonarr: "hold" }], ["Jellyseerr never finishes", { meta: "hold" }]]) q(l, "Copper Lane", {}, { state: s })
sh("docker", ["stop", "jellyfin"]); q("Jellyfin switched off", "Copper Lane"); q("Jellyfin switched off, English show", "Slate Harbor")
say("In short"); console.log(env.IMG); for (const x of rows) console.log(`${x.label} | ${x.args.query ?? x.args.title ?? "-"} | ${x.ms} ms | ${x.said.slice(0, 330)} | ${x.shelf.join("; ").slice(0, 200)}${x.error ? ` | error ${JSON.stringify(x.error).slice(0, 160)}` : ""}`)
