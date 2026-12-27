// Issue 182: does a search by name say which language a title starts in? Real Sonarr, Radarr and Jellyfin, made-up titles, and the Butler's own
// tools called through his own program. Jellyseerr is a stand-in. Nothing here judges: it writes down what came back.
import fs from "node:fs"; import { spawn } from "node:child_process"; import readline from "node:readline"; import { fileURLToPath } from "node:url"
import { addFilm, addShow, command, env, http, radarr, say, setupArr, sh, sleep, sonarr, until, W } from "../see87/lib.mjs"
const HERE = fileURLToPath(new URL(".", import.meta.url)), rows = []
sh("docker", ["run", "-d", "--name", "extra", "--network", "see", "-v", `${W}/files:/files:ro`, "-v", `${HERE}:/see110:ro`, "node:22-bookworm-slim", "node", "/see110/search-extra.mjs"])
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
const passed = () => sh("docker", ["logs", "extra"]).split("\n").filter((l) => l.startsWith("5082")).length
async function ask(label, args, tool = "media_search") {
  const before = passed(), r = await b.call(tool, args), x = r.result ?? {}
  const row = { label, tool, args, seconds: r.seconds, before_saying_ready: "before_saying_ready" in x ? x.before_saying_ready : "(no such field)", keys: Object.keys(x), on_shelf: x.items?.map((i) => `${i.title} ${i.year} ${i.on_shelf}`), library_matches: x.library_matches?.map((i) => `${i.title} ${i.year} ${i.match} file:${i.has_file}`), notes: x.notes, through_the_pass: passed() - before, result: x }
  rows.push(row); const { result, ...brief } = row; say(label); console.log(JSON.stringify(brief, null, 1)); if (tool !== "media_search" || x.refused) console.log(JSON.stringify(x, null, 1).slice(0, 5000)); return x
}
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
const DUB = [["ita", "eng"], [["ita", true], ["eng"]]], seerr = {}, show = {}, film = {}
for (const [id, tm, t, lang, year, files] of [
  [990001, 880001, "Lantern Road", "en", 2025, { "1x01": [["eng"]], "1x02": [["eng", "ita"]] }],
  [990002, 880002, "Copper Lane", "en", 2025, { "1x01": [["eng"]], "1x02": [["eng"]], "1x03": DUB }],
  [990003, 880003, "Strada Lontana", "it", 2025, { "1x01": [["ita", "eng"]] }],
  [990007, 880007, "The Glass Ferry", "en", 2025, { "1x01": [["eng"]] }],
  [990004, 880004, "Hollow Bay", "en", 2005, { "1x01": [["fra", "eng"]] }], [990005, 880005, "Hollow Bay (2021)", "en", 2021, { "1x01": [["ita", "eng"]] }]]) {
  const s = show[t] = await addShow(id, t), dir = `${W}/media/tv${s.path.slice(3)}`; await until("episodes", async () => (await sonarr(`/episode?seriesId=${s.id}`)).length)
  seerr[`tv/${tm}`] = { title: t.replace(/ \(\d+\)$/, ""), lang, year, svc: s.id, tvdb: id, ...(t === "Copper Lane" ? { also: ["Via del Rame"] } : {}) }
  for (const [k, spec] of Object.entries(files)) make(`${dir}/Season 1/${t} - S0${k.replace("x", "E")} WEBDL-1080p.mkv`, ...spec); nfo(dir, "tvshow", t, [["tvdb", id], ["tmdb", tm]], year)
}
for (const [id, t, lang, spec] of [[770001, "The Paper Harbour", "en", [[null, "eng"]]], [770002, "Quiet Orchard", "en", [["eng"]]], [770003, "Tin Compass", "en", DUB], [770004, "Il Faro Spento", "it", [["ita"]]], [770005, "The Glass Ferry", "en", [["ita"]]], [770006, "Blue Kite Hill", "tl", [["tgl", "eng"]]],
  [770007, "Amber Signal", "en", null], [770008, "Amber Signals", "en", DUB], [770009, "Silver Mill", "en", DUB], [770010, "Silver Gate", "en", DUB], [770011, "Silver Oak", "en", DUB], [770012, "Lost Weather", "en", DUB]]) {
  const f = film[t] = await addFilm(id, t), dir = `${W}/media/movies${f.path.slice(7)}`; seerr[`movie/${id}`] = { title: t, lang, year: 2024, svc: f.id }
  if (spec) { make(`${dir}/${t} (2024) WEBDL-1080p.mkv`, ...spec); nfo(dir, "movie", t, [["tmdb", id]], 2024) }
}
seerr["tv/880006"] = { title: "Copper Lanes", lang: "en", year: 2025 } // a title that exists and nobody has added
make(`${W}/media/movies/Paper Moth (2024)/Paper Moth (2024).mkv`, ...DUB); nfo(`${W}/media/movies/Paper Moth (2024)`, "movie", "Paper Moth", [["tmdb", 770099]], 2024) // put there by hand: only Jellyfin has it
fs.writeFileSync(`${W}/files/seerr.json`, JSON.stringify(seerr))
const rescan = async () => { sh("chmod", ["-R", "777", `${W}/media`]); for (const s of Object.values(show)) await command(sonarr, { name: "RescanSeries", seriesId: s.id }); for (const f of Object.values(film)) await command(radarr, { name: "RescanMovie", movieId: f.id }) }
await rescan()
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
say("What Jellyfin itself starts each file with, asked as an app asks on play")
const plays = async (u) => { for (const it of (await http(`${J}/Items?userId=${u.Id}&recursive=true&includeItemTypes=Episode,Movie&fields=Path`, { headers: T })).Items) { const m = (await http(`${J}/Items/${it.Id}/PlaybackInfo?userId=${u.Id}`, { headers: T })).MediaSources[0], s = (i) => m.MediaStreams.find((x) => x.Index === i); console.log(u.Name, it.Path.split("/").pop(), "| audio", s(m.DefaultAudioStreamIndex)?.Language ?? "unlabelled", "| subtitle", s(m.DefaultSubtitleStreamIndex)?.Language ?? "none") } }
for (const u of await http(`${J}/Users`, { headers: T })) await plays(u)
say("What Sonarr and Radarr have"); for (const s of await sonarr("/series")) console.log(s.title, s.year, "files", s.statistics?.episodeFileCount); for (const f of await radarr("/movie")) console.log(f.title, f.year, f.hasFile)
// ---- the eight cases, straight to the real apps
const real = { jellyfin: { url: J, apiKey: key } }
await begin(real)
await step("asked", async () => {
  await ask("1 a show in a dub, by name", { query: "Copper Lane" })
  await ask("2 the same, on_shelf true", { query: "Copper Lane", on_shelf: true })
  await ask("3 a show in its original language", { query: "Lantern Road" })
  await ask("3b an Italian show in Italian", { query: "Strada Lontana" })
  await ask("4 a film in a dub", { query: "Tin Compass" })
  await ask("4b a film in English", { query: "Quiet Orchard" })
  await ask("5a a title nobody here has, one letter from a show here", { query: "Copper Lanes" })
  await ask("5b the same, on_shelf true", { query: "Copper Lanes", on_shelf: true })
  await ask("5c a name no catalogue knows, near a show here", { query: "Copper Lanez" })
  await ask("5d a film tracked but not here yet, near one that is", { query: "Amber Signal" })
  await ask("5e the same, on_shelf true", { query: "Amber Signal", on_shelf: true })
  await ask("8 media_request_status for title 1", { title: "Copper Lane" }, "media_request_status")
  await ask("8b media_request_status for the film", { title: "Tin Compass" }, "media_request_status")
  await ask("8c media_play_or_resolve for title 1", { title: "Copper Lane" }, "media_play_or_resolve")
})
await step("more ways of asking", async () => {
  for (const [l, a] of [["lower case", { query: "copper lane" }], ["kind series", { query: "Copper Lane", kind: "series" }], ["kind movie", { query: "Copper Lane", kind: "movie" }], ["part of the name", { query: "copper" }], ["a typing slip", { query: "Coper Lane" }], ["with its year", { query: "Copper Lane (2025)" }], ["with a wrong year", { query: "Copper Lane (1999)" }], ["its other name", { query: "Via del Rame" }], ["season and episode in the words", { query: "Copper Lane season 1 episode 3" }], ["years that fit", { query: "Copper Lane", year_range: [2020, 2026] }], ["years that don't", { query: "Copper Lane", year_range: [1990, 2000] }], ["on_shelf false", { query: "Copper Lane", on_shelf: false }], ["genre and name", { query: "Copper Lane", genres: ["Drama"] }], ["limit 1", { query: "Copper Lane", limit: 1 }],
    ["two shows, one name", { query: "Hollow Bay" }], ["two shows, one name, with a year", { query: "Hollow Bay (2021)" }], ["three films it could be", { query: "silver" }], ["found by its description", { query: "marionettes theatre documentary" }], ["only Jellyfin has it", { query: "Paper Moth" }], ["first track has no language", { query: "The Paper Harbour" }], ["original language not certain", { query: "Blue Kite Hill" }], ["a film in a dub and a show in English with one name; no English in the film", { query: "The Glass Ferry" }], ["an Italian film in Italian", { query: "Il Faro Spento" }], ["nothing like it anywhere", { query: "Zebra Umbrella" }]]) await ask(l, a)
  await ask("status, original language not certain", { title: "Blue Kite Hill" }, "media_request_status"); await ask("status, first track has no language", { title: "The Paper Harbour" }, "media_request_status")
})
// ---- how much Jellyfin is asked, and what happens when it is slow or fails
const pass = { sonarr: { url: "http://extra:5081", apiKey: X }, jellyfin: { url: "http://extra:5082", apiKey: key } }, rules = (r) => fs.writeFileSync(`${W}/files/pass.json`, JSON.stringify(r))
rules([]); await begin(pass)
await step("counted", async () => {
  await ask("7 browse by genre", { genres: ["Drama"] }); await ask("7b browse by genre, on_shelf true", { genres: ["Drama"], on_shelf: true }); await ask("7c browse by year, series", { kind: "series", year_range: [2020, 2026] })
  await ask("counted: title not here", { query: "Zebra Umbrella" }); await ask("counted: title 1", { query: "Copper Lane" }); await ask("counted: three films it could be", { query: "silver" })
  for (const [l, r] of [["each Jellyfin answer 2 s late", [{ port: 5082, match: ".", late: 2000 }]], ["each Jellyfin answer 6 s late", [{ port: 5082, match: ".", late: 6000 }]], ["Jellyfin answers with errors", [{ port: 5082, match: ".", status: 500 }]], ["Jellyfin's users can't be read", [{ port: 5082, match: "/Users", status: 500 }]], ["Sonarr's page for the show never comes", [{ port: 5081, match: "/series/\\d", late: 120000 }]], ["Sonarr's list of files never comes", [{ port: 5081, match: "/episodefile", late: 120000 }]]]) { rules(r); await ask(l, { query: "Copper Lane" }) }
  await ask("status: Sonarr's list of files never comes", { title: "Copper Lane" }, "media_request_status")
  const never = { port: 5082, match: ".", late: 120000 }
  for (const [l, r] of [["each Sonarr answer 7 s late, Jellyfin never answers", [{ port: 5081, match: ".", late: 7000 }, never]], ["Sonarr's list of shows 14 s late, its page for the show 7 s, Jellyfin never answers", [{ port: 5081, match: "/series\\?|/series$", late: 14000 }, { port: 5081, match: "/series/\\d", late: 7000 }, never]]]) { rules(r); await ask(l, { query: "Copper Lane" }) }
  rules([]); await ask("all well again", { query: "Copper Lane" })
})
await begin(real)
await step("one person's settings", async () => {
  await http(`${J}/Users/Configuration?userId=${fern.Id}`, { method: "POST", body: { ...fern.Configuration, AudioLanguagePreference: "eng", PlayDefaultAudioTrack: false }, headers: T })
  await plays(fern); await ask("Fern prefers English, Robin has no preference", { query: "Copper Lane" })
})
await step("a new file", async () => {
  const f = (await sonarr(`/series/${show["Copper Lane"].id}`)).path; make(`${W}/media/tv${f.slice(3)}/Season 1/Copper Lane - S01E04 WEBDL-1080p.mkv`, ...DUB); await rescan(); await ask("an episode Jellyfin hasn't read yet", { query: "Copper Lane" })
})
await step("Jellyfin away", async () => {
  sh("docker", ["pause", "jellyfin"]); await ask("6b Jellyfin takes the call and never answers", { query: "Copper Lane" }); await ask("6c the same, for a film", { query: "Tin Compass" }); await ask("6d the same, for two shows with one name", { query: "Hollow Bay" }); await ask("6e status, the same", { title: "Copper Lane" }, "media_request_status"); sh("docker", ["unpause", "jellyfin"])
  sh("docker", ["stop", "jellyfin"]); await ask("6 Jellyfin stopped", { query: "Copper Lane" }); await ask("6f Jellyfin stopped, on_shelf true", { query: "Copper Lane", on_shelf: true }); await ask("6g Jellyfin stopped, a film", { query: "Tin Compass" }); await ask("6h Jellyfin stopped, browse", { genres: ["Drama"] })
  sh("docker", ["start", "jellyfin"]); await until("Jellyfin", () => http(`${J}/Users`, { headers: T }))
})
await step("Sonarr away", async () => { sh("docker", ["stop", "sonarr"]); await ask("Sonarr stopped, a show", { query: "Copper Lane" }); await ask("Sonarr stopped, a film", { query: "Tin Compass" }); sh("docker", ["stop", "radarr"]); await ask("Sonarr and Radarr stopped", { query: "Copper Lane" }) })
b.end()
fs.writeFileSync(`${W}/out/search.json`, JSON.stringify(rows, null, 1))
say("In short"); for (const r of rows) console.log(`${r.label} | ${r.seconds ?? "-"} s | jf ${r.through_the_pass ?? "-"} | ${r.tool === "media_search" || !r.tool ? r.before_saying_ready : r.result.diagnosis?.summary ?? ""}`)
process.exit(0)
