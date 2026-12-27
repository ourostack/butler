// Issue 137: asking to play what is on the shelf, requested or not.
import fs from "node:fs"
import { HERE, ask, addFilm, addShow, command, http, radarr, say, setupArr, sh, sonarr, until, W } from "./lib.mjs"
const clip = `${W}/files/clip.mkv`
sh("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=1920x1080:r=5:d=120", "-f", "lavfi", "-i", "sine=f=300:d=120", "-c:v", "libx264", "-preset", "veryfast", "-c:a", "aac", "-metadata:s:a:0", "language=eng", clip])
await setupArr(sonarr, "/tv"); await setupArr(radarr, "/movies")
const onShelf = (rel) => { const f = `${W}/media/${rel}`; fs.mkdirSync(f.replace(/\/[^/]*$/, ""), { recursive: true }); fs.copyFileSync(clip, f); sh("chmod", ["-R", "777", `${W}/media`]) }
const slate = await addShow(990004, "Slate Harbor"), fern = await addShow(990005, "Fern Valley"), lantern = await addShow(990001, "Lantern Road")
const harbour = await addFilm(770001, "The Paper Harbour"), orchard = await addFilm(770002, "Quiet Orchard"), compass = await addFilm(770003, "Tin Compass")
const ferry = await addFilm(770005, "The Glass Ferry"), pier = await addFilm(770010, "Cobalt Pier")
await until("episodes", async () => (await sonarr(`/episode?seriesId=${slate.id}`)).length === 3 && (await sonarr(`/episode?seriesId=${lantern.id}`)).length === 10)
for (const e of [1, 2, 3]) onShelf(`tv/Slate Harbor/Season 1/Slate Harbor - S01E0${e} - x WEBDL-1080p.mkv`)
onShelf("tv/Lantern Road/Season 1/Lantern Road - S01E01 - x WEBDL-1080p.mkv")
onShelf("tv/Hollow Bridge/Season 1/Hollow Bridge - S01E01 - x WEBDL-1080p.mkv")
onShelf("movies/The Paper Harbour (2024)/The Paper Harbour (2024) WEBDL-1080p.mkv")
onShelf("movies/Old Kiln (2020)/Old Kiln (2020).mkv")
// Two films of one name: Radarr's own and an older one put there by hand. For Cobalt Pier only the older one is there.
onShelf("movies/The Glass Ferry (2024)/The Glass Ferry (2024) WEBDL-1080p.mkv")
onShelf("movies/By hand/The Glass Ferry (1984) [tmdbid-99770905]/The Glass Ferry (1984) [tmdbid-99770905].mkv")
onShelf("movies/By hand/Cobalt Pier (1984) [tmdbid-99770910]/Cobalt Pier (1984) [tmdbid-99770910].mkv")
// Radarr tracks it but looks in another folder, and Jellyfin has it.
onShelf("movies/By hand/Tin Compass (2024) [tmdbid-770003]/Tin Compass (2024) [tmdbid-770003].mkv")
for (const s of [slate, lantern, fern]) await command(sonarr, { name: "RescanSeries", seriesId: s.id })
for (const f of [harbour, orchard, compass, ferry, pier]) await command(radarr, { name: "RescanMovie", movieId: f.id })
await until("the shelf in Sonarr", async () => (await sonarr(`/series/${slate.id}`)).statistics.episodeFileCount === 3)
await until("the shelf in Radarr", async () => (await radarr(`/movie/${harbour.id}`)).hasFile)

const J = "http://jellyfin:8096", A = (t) => ({ Authorization: `MediaBrowser Client="see", Device="see", DeviceId="see", Version="1"${t ? `, Token="${t}"` : ""}` })
await until("Jellyfin", () => http(`${J}/Startup/Configuration`, { headers: A() }))
await http(`${J}/Startup/Configuration`, { method: "POST", body: { UICulture: "en-US", MetadataCountryCode: "US", PreferredMetadataLanguage: "en" }, headers: A() })
await http(`${J}/Startup/User`, { headers: A() }); await http(`${J}/Startup/User`, { method: "POST", body: { Name: "see", Password: "see" }, headers: A() }); await http(`${J}/Startup/Complete`, { method: "POST", headers: A() })
const login = await http(`${J}/Users/AuthenticateByName`, { method: "POST", body: { Username: "see", Pw: "see" }, headers: A() }), T = A(login.AccessToken)
await http(`${J}/Auth/Keys?app=see`, { method: "POST", headers: T }); const key = (await http(`${J}/Auth/Keys`, { headers: T })).Items[0].AccessToken
const cred = `${W}/bundle/mcp/media-credentials.json`
const creds = (over) => fs.writeFileSync(cred, JSON.stringify({ ...JSON.parse(fs.readFileSync(cred, "utf8")), jellyfinWebUrl: "https://watch.example", jellyfin: { url: J, apiKey: key }, ...over }))
creds({})
for (const [n, t, p] of [["TV", "tvshows", "/media/tv"], ["Films", "movies", "/media/movies"]]) await http(`${J}/Library/VirtualFolders?name=${n}&collectionType=${t}&paths=${encodeURIComponent(p)}&refreshLibrary=true`, { method: "POST", body: { LibraryOptions: { EnableInternetProviders: false, TypeOptions: [], PathInfos: [{ Path: p }] } }, headers: T })
const items = async (type) => (await http(`${J}/Items?userId=${login.User.Id}&recursive=true&includeItemTypes=${type}&fields=ProviderIds,Path`, { headers: T })).Items
await until("Jellyfin to know the films", async () => (await items("Movie")).length >= 6, { soft: true })
await until("Jellyfin to know the shows", async () => (await items("Episode")).length >= 5, { soft: true })
for (const t of ["Movie", "Series"]) for (const i of await items(t)) console.log("jellyfin:", t, i.Name, JSON.stringify(i.ProviderIds), i.Path)

const out = [], sum = []
const go = (when, want, args) => { const [r] = ask([{ who: "family", tool: "media_play_or_resolve", args }]); const x = r.result; out.push({ when, want, ...r }); const line = `${x.playable === (want === "plays") && (want === "plays" || x.reason === want) ? "as wanted" : "WRONG    "} | ${when} | ${JSON.stringify(args)} | playable ${x.playable} ${x.reason ?? ""} | ${x.kind ?? ""} ${x.title ?? ""} ${x.episodes_on_disk ?? ""}/${x.episodes_total ?? ""} ${x.size_bytes ?? ""} | ${r.ms} ms`; sum.push(line); console.log(line); console.log(JSON.stringify(x).slice(0, 1500)) }
const all = (when) => {
  go(when, "plays", { title: "Slate Harbor" }); go(when, "plays", { tmdb_id: 880004 }); go(when, "plays", { title: "lantern road" })
  go(when, "plays", { title: "The Paper Harbour" }); go(when, "plays", { tmdb_id: 770001 })
  go(when, "plays", { title: "Old Kiln" }); go(when, "plays", { title: "Hollow Bridge" }); go(when, "plays", { title: "Tin Compass" })
  go(when, "which_title", { title: "The Glass Ferry" }); go(when, "plays", { tmdb_id: 770005 }); go(when, "plays", { tmdb_id: 99770905 })
  go(when, "plays", { title: "Cobalt Pier" }); go(when, "plays", { title: "Cobalt Pier (1984)" }); go(when, "which_title", { title: "The Paper Harbour", tmdb_id: 880004 }); go(when, "not_on_shelf", { tmdb_id: 770010 }); const close = when.startsWith("requested") ? "plays" : "which_title" // Jellyseerr's search and the library agree on it
  go(when, close, { title: "Paper Harbour film" }); go(when, close, { title: "harbour" })
  go(when, "not_on_shelf", { title: "Quiet Orchard" }); go(when, "not_on_shelf", { title: "Fern Valley" }); go(when, "not_on_shelf", { title: "Nowhere At All" })
}
all("nothing requested")
fs.writeFileSync(`${W}/files/asked.json`, JSON.stringify({ "tv/880004": slate.id, "tv/880005": fern.id, "movie/770001": harbour.id, "movie/770002": orchard.id, "movie/770003": compass.id, "movie/770010": pier.id }))
all("requested in Jellyseerr")
fs.writeFileSync(`${W}/files/asked.json`, "{}")
fs.writeFileSync(`${W}/files/late.txt`, "0")
sh("docker", ["run", "-d", "--name", "late", "--network", "see", "-v", `${W}/files:/files:ro`, "-v", `${HERE}:/see137:ro`, "node:22-bookworm-slim", "node", "/see137/late.mjs"])
creds({ jellyfin: { url: "http://late:8096", apiKey: key } })
for (const how of ["2000", "refuse", "error", "stall", "20000"]) {
  fs.writeFileSync(`${W}/files/late.txt`, how); const when = `Jellyfin: ${how}`
  go(when, "plays", { title: "Slate Harbor" }); go(when, "plays", { title: "The Paper Harbour" }); go(when, how === "2000" ? "plays" : "unknown_library_unreadable", { title: "Old Kiln" }); go(when, how === "2000" ? "not_on_shelf" : "unknown_library_unreadable", { title: "Nowhere At All" })
}
creds({ jellyfin: { url: J, apiKey: key } })
sh("docker", ["stop", "sonarr"])
go("Sonarr stopped", "plays", { title: "The Paper Harbour" }); go("Sonarr stopped", "plays", { title: "Slate Harbor" }); go("Sonarr stopped", "unknown_library_unreadable", { title: "Nowhere At All" })
sh("docker", ["start", "sonarr"]); await until("Sonarr again", () => sonarr("/system/status"))
// Issue 133: books, and what is wrong with a title nobody requested.
fs.mkdirSync(`${W}/bundle/books`, { recursive: true }); fs.copyFileSync(`${HERE}/books.cjs`, `${W}/bundle/books/books`); fs.writeFileSync(`${W}/bundle/books/house.json`, JSON.stringify({ books: [{ id: 7, title: "Paper Lantern: A Novel", authors: "Ada Quillfeather" }] }))
sh("chmod", ["-R", "777", `${W}/bundle/books`])
const tell = (what, tool, args, ok) => { const [r] = ask([{ who: "family", tool, args }]); out.push({ when: what, ...r }); let good = false; try { good = ok(r.result) } catch { /* not there */ } const line = `${good ? "as wanted" : "WRONG    "} | ${what} | ${tool} ${JSON.stringify(args)} | ${JSON.stringify(r.result).slice(0, 260)} | ${r.ms} ms`; sum.push(line); console.log(line) }
tell("a book that is there", "media_search", { kind: "book", query: "paper lantern" }, (x) => x.in_library === true)
tell("a book that isn't", "media_search", { kind: "book", query: "the salt road" }, (x) => x.in_library === false && x.lookup_candidates.length === 1)
tell("add it", "media_request", { kind: "book", title: "The Salt Road", author: "Ada Quillfeather" }, (x) => x.approval_state === "added" && x.shelf_state === "available")
tell("add it again", "media_request", { kind: "book", title: "The Salt Road", author: "Ada Quillfeather" }, (x) => x.approval_state === "already_available" && !x.changed.length)
tell("what is wrong, not requested", "media_request_status", { title: "Quiet Orchard" }, (x) => x.found && x.request.id === null && x.request.radarr_id === orchard.id)
tell("what is wrong, by id", "media_request_status", { tmdb_id: 880005 }, (x) => x.found && x.request.id === null && x.request.sonarr_id === fern.id)
tell("the fix, reported only", "media_diagnose_and_fix", { title: "Quiet Orchard", action: "report_only" }, (x) => x.result === "reported")
await radarr(`/movie/${orchard.id}`, { method: "PUT", body: { ...(await radarr(`/movie/${orchard.id}`)), monitored: false } })
tell("nothing can download, so no fix", "media_diagnose_and_fix", { title: "Quiet Orchard" }, (x) => x.result === "rejected_fix_unsafe")
fs.writeFileSync(`${W}/out/play.json`, JSON.stringify(out, null, 1)); fs.writeFileSync(`${W}/out/summary.txt`, sum.join("\n") + "\n")
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, "```\n" + sum.join("\n") + "\n```\n")
say("wrong:", sum.filter((x) => x.startsWith("WRONG")).length, "of", sum.length)
