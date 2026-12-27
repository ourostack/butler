// Issue 137: is something on the shelf playable, whoever put it there? Real Sonarr, Radarr and Jellyfin; Jellyseerr is a stand-in.
// Ways to hit it, listed before running: a whole show and part of one in Sonarr; a film in Radarr; a film and a show only Jellyfin has;
// asked by title, small letters, a typo, without "The", and by TMDB id; one that was requested; and the other side: a film Radarr has with
// no file, one nobody has, a title like one that's there; then Jellyfin, Radarr or Jellyseerr not answering.
import fs from "node:fs"
import { addFilm, addShow, ask, command, http, radarr, say, setupArr, sh, sleep, sonarr, until, W } from "./lib.mjs"
const clip = `${W}/files/clip.mkv`
sh("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=1920x1080:r=5:d=180", "-f", "lavfi", "-i", "sine=f=300:d=180", "-c:v", "libx264", "-preset", "veryfast", "-c:a", "aac", "-metadata:s:a:0", "language=eng", clip])
await setupArr(sonarr, "/tv"); await setupArr(radarr, "/movies")
const put = (rel) => { const f = `${W}/media/${rel}`; fs.mkdirSync(f.replace(/\/[^/]*$/, ""), { recursive: true }); fs.copyFileSync(clip, f) }
const lantern = await addShow(990001, "Lantern Road"), fern = await addShow(990005, "Fern Valley"), slate = await addShow(990004, "Slate Harbor")
const bell = await addFilm(770009, "Harvest Bell"), harbour = await addFilm(770001, "The Paper Harbour"), orchard = await addFilm(770002, "Quiet Orchard")
await until("episodes", async () => (await sonarr(`/episode?seriesId=${lantern.id}`)).length === 10 && (await sonarr(`/episode?seriesId=${fern.id}`)).length === 2 && (await sonarr(`/episode?seriesId=${slate.id}`)).length === 3)
for (const [t, n] of [["Lantern Road", 3], ["Fern Valley", 2], ["Slate Harbor", 3], ["Twin Bells", 2]]) for (let e = 1; e <= n; e++) put(`tv/${t}/Season 01/${t} - S01E0${e} - WEBDL-1080p.mkv`)
put("movies/Cobalt Pier (2024) [tmdbid-770010]/Cobalt Pier (2024) [tmdbid-770010].mkv")
for (const t of ["Harvest Bell", "The Paper Harbour", "Night Tram"]) put(`movies/${t} (2024)/${t} (2024) WEBDL-1080p.mkv`)
sh("chmod", ["-R", "777", `${W}/media`])
for (const s of [lantern, fern, slate]) await command(sonarr, { name: "RescanSeries", seriesId: s.id })
for (const f of [bell, harbour, orchard]) await command(radarr, { name: "RescanMovie", movieId: f.id })
fs.writeFileSync(`${W}/files/asked.json`, JSON.stringify({ "movie/770001": harbour.id }))
const J = "http://jellyfin:8096", A = (t) => ({ Authorization: `MediaBrowser Client="see", Device="see", DeviceId="see", Version="1"${t ? `, Token="${t}"` : ""}` })
await until("Jellyfin", () => http(`${J}/Startup/Configuration`, { headers: A() }), { tries: 60 })
await http(`${J}/Startup/Configuration`, { method: "POST", body: { UICulture: "en-US", MetadataCountryCode: "US", PreferredMetadataLanguage: "en" }, headers: A() })
await http(`${J}/Startup/User`, { headers: A() }); await http(`${J}/Startup/User`, { method: "POST", body: { Name: "see", Password: "see" }, headers: A() }); await http(`${J}/Startup/Complete`, { method: "POST", headers: A() })
const login = await http(`${J}/Users/AuthenticateByName`, { method: "POST", body: { Username: "see", Pw: "see" }, headers: A() }), T = A(login.AccessToken)
await http(`${J}/Auth/Keys?app=see`, { method: "POST", headers: T }); const key = (await http(`${J}/Auth/Keys`, { headers: T })).Items[0].AccessToken
const cred = `${W}/bundle/mcp/media-credentials.json`; fs.writeFileSync(cred, JSON.stringify({ ...JSON.parse(fs.readFileSync(cred, "utf8")), jellyfin: { url: "http://jellyfin:8096", apiKey: key } }))
for (const [n, t, p] of [["TV", "tvshows", "/media/tv"], ["Films", "movies", "/media/movies"]]) await http(`${J}/Library/VirtualFolders?name=${n}&collectionType=${t}&paths=${encodeURIComponent(p)}&refreshLibrary=true`, { method: "POST", body: { LibraryOptions: { EnableInternetProviders: false, TypeOptions: [], PathInfos: [{ Path: p }] } }, headers: T })
const have = async (t, n) => { const x = (await http(`${J}/Items?userId=${login.User.Id}&recursive=true&includeItemTypes=${t}`, { headers: T })).Items.map((i) => i.Name); console.log(t, JSON.stringify(x)); return x.length >= n }
await until("Jellyfin to know the films", () => have("Movie", 4)); await until("Jellyfin to know the shows", () => have("Episode", 10))
console.log("Sonarr", JSON.stringify((await sonarr("/series")).map((s) => [s.title, s.statistics.episodeFileCount])), "Radarr", JSON.stringify((await radarr("/movie")).map((m) => [m.title, m.hasFile])))
const out = [], yes = true, no = false, unsure = "unsure"
function round(name, cases) {
  say(name)
  const answers = ask(cases.map(([, args]) => ({ tool: "media_play_or_resolve", args })))
  cases.forEach(([what, args, want], i) => {
    const r = answers[i].result, played = r.playable === true
    // What it should be: playable, plainly not there, or an honest "couldn't check".
    const got = played ? yes : r.playable === false && r.reason === "not_on_shelf" ? no : unsure
    const ok = got === want; out.push({ round: name, what, ok })
    console.log(`${ok ? "as wanted" : "WRONG    "} | ${what} | ${JSON.stringify(args)} | ${JSON.stringify({ playable: r.playable, reason: r.reason, title: r.title, kind: r.kind, on_disk: r.episodes_on_disk, total: r.episodes_total, path: r.path, next: r.next, url: r.play_url, notes: r.notes, options: r.candidates ?? r.did_you_mean, error: r.error ?? r.refused, more: r.tell_them ?? r.message }).slice(0, 900)}`)
    if (!ok) console.log("   whole answer:", JSON.stringify(r).slice(0, 1500))
  })
}
const there = [
  ["whole show in Sonarr, not requested", { title: "Fern Valley" }, yes], ["the same by TMDB id", { tmdb_id: 880005 }, yes], ["the same in small letters", { title: "fern valley" }, yes], ["the same with a typo: asks which", { title: "Fern Vally" }, unsure],
  ["a show Jellyseerr's search misses", { title: "Slate Harbor" }, yes], ["part of a show", { title: "Lantern Road" }, yes],
  ["film in Radarr, not requested", { title: "Harvest Bell" }, yes], ["the same by TMDB id", { tmdb_id: 770009 }, yes], ["the same with its year", { title: "Harvest Bell (2024)" }, yes],
  ["film only Jellyfin has", { title: "Night Tram" }, yes], ["another one, by TMDB id", { tmdb_id: 770010 }, yes], ["show only Jellyfin has", { title: "Twin Bells" }, yes],
  ["requested film", { title: "The Paper Harbour" }, yes], ["the same without The", { title: "Paper Harbour" }, yes], ["the same by request", { request_id: "770001" }, yes],
]
const absent = [["film Radarr has with no file", { title: "Quiet Orchard" }, no], ["the same by TMDB id", { tmdb_id: 770002 }, no], ["film nobody has", { title: "Marble Coast" }, no], ["a title that doesn't exist", { title: "Zephyr Umbrella Nine" }, no], ["like one that's there", { title: "Night Train Robbery" }, no]]
round("everything answers", [...there, ...absent])
sh("docker", ["stop", "jellyfin"]); round("Jellyfin is off", [there[0], there[6], ["film only Jellyfin has", { title: "Night Tram" }, unsure], there[12], ["film Radarr has with no file", { title: "Quiet Orchard" }, unsure]])
sh("docker", ["start", "jellyfin"]); await until("Jellyfin", () => http(`${J}/System/Info/Public`)); await sleep(10000)
sh("docker", ["stop", "radarr"]); round("Radarr is off", [there[0], there[6], there[9], ["film nobody has", { title: "Marble Coast" }, unsure]])
sh("docker", ["start", "radarr"]); await until("Radarr", () => radarr("/system/status"))
sh("docker", ["stop", "meta"]); round("Jellyseerr is off", [there[0], there[6], there[9], there[11]])
say("In short"); console.log(`${out.filter((x) => x.ok).length} of ${out.length} as wanted`); for (const x of out.filter((y) => !y.ok)) console.log("WRONG", x.round, "|", x.what)
fs.writeFileSync(`${W}/out/play.json`, JSON.stringify(out, null, 1))
