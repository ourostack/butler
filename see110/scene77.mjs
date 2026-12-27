// Issue 77, as reported: an English show whose new episode came in a file with Italian first, English second, neither marked default, and a
// forced Italian subtitle. Nobody in Jellyfin has a preferred audio language.
import fs from "node:fs"
import { addShow, command, http, say, setupArr, sh, sleep, sonarr, radarr, until, W } from "../see87/lib.mjs"
const cred = "/srv/see/creds.json", J = "http://jellyfin:8096", A = (t) => ({ Authorization: `MediaBrowser Client="see", Device="see", DeviceId="see", Version="1"${t ? `, Token="${t}"` : ""}` })
function make(file, audio, subs) {
  fs.mkdirSync(file.replace(/\/[^/]*$/, ""), { recursive: true }); const srt = `${W}/files/s.srt`; fs.writeFileSync(srt, "1\n00:00:01,000 --> 00:00:05,000\nun cartello\n")
  const a = ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=10:d=170"]; audio.forEach((l) => a.push("-f", "lavfi", "-i", `sine=f=${l === "ita" ? 200 : 440}:d=170`)); subs.forEach(() => a.push("-i", srt))
  for (let i = 0; i < 1 + audio.length + subs.length; i++) a.push("-map", String(i))
  a.push("-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-c:s", "srt", "-disposition:a", "0"); audio.forEach((l, i) => a.push(`-metadata:s:a:${i}`, `language=${l}`)); subs.forEach(([l, f], i) => a.push(`-metadata:s:s:${i}`, `language=${l}`, `-disposition:s:${i}`, f ? "forced" : "0")); sh("ffmpeg", [...a, file])
}
await setupArr(sonarr, "/tv"); await setupArr(radarr, "/movies")
// An indexer that answers, so his tools don't report a house where nothing can be downloaded.
fs.writeFileSync(`${W}/files/indexer.json`, JSON.stringify([{ title: "Amber.Signal.2024.1080p.WEB-DL.H264-SEE", cat: 2040, file: "none.torrent", size: 90000000 }, { title: "Strada.Lontana.S01E02.1080p.WEB-DL.H264-SEE", cat: 5040, file: "none2.torrent", size: 90000000 }]))
for (const [app, cats] of [[sonarr, [5000, 5040]], [radarr, [2000, 2040]]]) { const t = (await app("/indexer/schema")).find((x) => x.implementation === "Torznab"); for (const f of t.fields) { if (f.name === "baseUrl") f.value = "http://extra:5070/torznab"; if (f.name === "apiPath") f.value = "/api"; if (f.name === "categories") f.value = cats }
  await until("the indexer", () => app("/indexer", { method: "POST", body: { ...t, name: "See", enableRss: true, enableAutomaticSearch: true, enableInteractiveSearch: true, priority: 25 } }), { tries: 8 }) }
const show = await addShow(990002, "Copper Lane"); await until("episodes", async () => (await sonarr(`/episode?seriesId=${show.id}`)).length === 12)
fs.writeFileSync(`${W}/files/seerr.json`, JSON.stringify({ "tv/880002": { title: "Copper Lane", lang: "en", svc: show.id, tvdb: 990002 } }))
const dir = `${W}/media/tv/Copper Lane`, f = (e, c) => `${dir}/Season 1/Copper Lane - S01E0${e} - Chapter ${c} WEBDL-1080p.mkv`
make(f(1, "A"), ["eng"], []); make(f(2, "B"), ["eng"], []); make(f(3, "C"), ["ita", "eng"], [["ita", true], ["eng"]])
fs.writeFileSync(`${dir}/tvshow.nfo`, `<?xml version="1.0"?><tvshow><title>Copper Lane</title><uniqueid type="tvdb">990002</uniqueid><tvdbid>990002</tvdbid><uniqueid type="tmdb">880002</uniqueid><tmdbid>880002</tmdbid></tvshow>`)
sh("chmod", ["-R", "777", `${W}/media`]); await command(sonarr, { name: "RescanSeries", seriesId: show.id })
await until("Jellyfin", () => http(`${J}/Startup/Configuration`, { headers: A() }))
await http(`${J}/Startup/Configuration`, { method: "POST", body: { UICulture: "en-US", MetadataCountryCode: "US", PreferredMetadataLanguage: "en" }, headers: A() }); await http(`${J}/Startup/User`, { headers: A() })
await http(`${J}/Startup/User`, { method: "POST", body: { Name: "Robin", Password: "see" }, headers: A() }); await http(`${J}/Startup/Complete`, { method: "POST", headers: A() })
const login = await http(`${J}/Users/AuthenticateByName`, { method: "POST", body: { Username: "Robin", Pw: "see" }, headers: A() }), T = A(login.AccessToken)
await http(`${J}/Auth/Keys?app=see`, { method: "POST", headers: T }); const key = (await http(`${J}/Auth/Keys`, { headers: T })).Items[0].AccessToken
await http(`${J}/Users/New`, { method: "POST", body: { Name: "Fern", Password: "see" }, headers: T })
await http(`${J}/Library/VirtualFolders?name=TV&collectionType=tvshows&paths=${encodeURIComponent("/media/tv")}&refreshLibrary=false`, { method: "POST", body: { LibraryOptions: { EnableInternetProviders: false, EnableRealtimeMonitor: false, TypeOptions: [], PathInfos: [{ Path: "/media/tv" }] } }, headers: T })
for (let i = 0; i < 2; i++) { await http(`${J}/Library/Refresh`, { method: "POST", headers: T }); await sleep(5000); await until("Jellyfin's scan", async () => (await http(`${J}/ScheduledTasks`, { headers: T })).find((x) => x.Key === "RefreshLibrary").State === "Idle", { every: 2000 }) }
say("What Sonarr says"); for (const e of await sonarr(`/episodefile?seriesId=${show.id}`)) console.log(e.relativePath, JSON.stringify(e.languages.map((l) => l.name)), e.mediaInfo?.audioLanguages)
say("What Jellyfin itself starts each file with, asked as an app asks on play")
for (const u of await http(`${J}/Users`, { headers: T })) for (const it of (await http(`${J}/Items?userId=${u.Id}&recursive=true&includeItemTypes=Episode&fields=Path`, { headers: T })).Items) { const m = (await http(`${J}/Items/${it.Id}/PlaybackInfo?userId=${u.Id}`, { headers: T })).MediaSources[0], s = (i) => m.MediaStreams.find((x) => x.Index === i); console.log(u.Name, it.Path, "audio", s(m.DefaultAudioStreamIndex)?.Language, "subtitle", s(m.DefaultSubtitleStreamIndex)?.Language ?? "none") }
const X = { apiKey: "0123456789abcdef0123456789abcdef" }
fs.writeFileSync(cred, JSON.stringify({ sonarr: { url: "http://127.0.0.1:8989", ...X }, radarr: { url: "http://127.0.0.1:7878", ...X }, jellyseerr: { url: "http://127.0.0.1:5070/seerr", apiKey: "x" }, prowlarr: { url: "http://127.0.0.1:5070/prowlarr", apiKey: "x" }, jellyfin: { url: "http://127.0.0.1:8096", apiKey: key } }))
