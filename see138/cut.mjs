// Issue 141: an app starts to answer and never finishes. As reported (watch history, Jellyfin), then other ways a reply can break,
// the other apps, and a change whose reply is cut. Real Jellyfin, Sonarr, Radarr and Unmanic; Jellyseerr is a stand-in.
import fs from "node:fs"
import { addFilm, addShow, ask, env, HERE, http, radarr, say, setupArr, sh, sleep, sonarr, until, W } from "./lib.mjs"
const clip = `${W}/media/movies/The Paper Harbour (2024)/The Paper Harbour (2024).mkv`; fs.mkdirSync(clip.replace(/\/[^/]*$/, ""), { recursive: true })
sh("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=5:d=60", "-f", "lavfi", "-i", "sine=f=300:d=60", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", clip]); sh("chmod", ["-R", "777", `${W}/media`])
await setupArr(sonarr, "/tv"); await setupArr(radarr, "/movies"); const harbour = await addFilm(770001, "The Paper Harbour"), slate = await addShow(990004, "Slate Harbor")
await until("episodes", async () => (await sonarr(`/episode?seriesId=${slate.id}`)).length === 3); await until("Unmanic", () => http("http://unmanic:8888/unmanic/api/v2/version/read"), { tries: 80 })
const J = "http://jellyfin:8096", A = (t) => ({ Authorization: `MediaBrowser Client="see", Device="see", DeviceId="see", Version="1"${t ? `, Token="${t}"` : ""}` })
await until("Jellyfin", () => http(`${J}/Startup/Configuration`, { headers: A() }), { tries: 60 })
await http(`${J}/Startup/Configuration`, { method: "POST", body: { UICulture: "en-US", MetadataCountryCode: "US", PreferredMetadataLanguage: "en" }, headers: A() })
await http(`${J}/Startup/User`, { headers: A() }); await http(`${J}/Startup/User`, { method: "POST", body: { Name: "see", Password: "see" }, headers: A() }); await http(`${J}/Startup/Complete`, { method: "POST", headers: A() })
const login = await http(`${J}/Users/AuthenticateByName`, { method: "POST", body: { Username: "see", Pw: "see" }, headers: A() }), T = A(login.AccessToken)
await http(`${J}/Auth/Keys?app=see`, { method: "POST", headers: T }); const key = (await http(`${J}/Auth/Keys`, { headers: T })).Items[0].AccessToken
await http(`${J}/Library/VirtualFolders?name=Films&collectionType=movies&paths=${encodeURIComponent("/media/movies")}&refreshLibrary=true`, { method: "POST", body: { LibraryOptions: { EnableInternetProviders: false, TypeOptions: [], PathInfos: [{ Path: "/media/movies" }] } }, headers: T })
const items = async () => (await http(`${J}/Items?userId=${login.User.Id}&recursive=true&includeItemTypes=Movie`, { headers: T })).Items
await until("Jellyfin to know the film", async () => (await items()).length === 1); await http(`${J}/UserPlayedItems/${(await items())[0].Id}?userId=${login.User.Id}`, { method: "POST", headers: T })
const cred = `${W}/bundle/mcp/media-credentials.json`, c = JSON.parse(fs.readFileSync(cred, "utf8"))
for (const a of ["sonarr", "radarr", "unmanic"]) c[a].url = c[a].url.replace(`//${a}`, "//relay"); c.jellyseerr.url = "http://relay:5055"; fs.writeFileSync(cred, JSON.stringify({ ...c, jellyfin: { url: "http://relay:8096", apiKey: key } }))
const cut = (o) => fs.writeFileSync(`${W}/files/cut.json`, JSON.stringify(o)); cut({})
sh("docker", ["run", "-d", "--name", "relay", "--network", "see", "-v", `${W}/files:/files:ro`, "-v", `${HERE}:/see138:ro`, "node:22-bookworm-slim", "node", "/see138/cut-relay.mjs"]); await sleep(3000)
const rows = [], name = { jellyfin: /jellyfin/i, sonarr: /sonarr/i, radarr: /radarr/i, unmanic: /unmanic/i, meta: /jellyseerr/i }
function one(app, how, tool, args) {
  cut({ [app]: how }); const [a] = ask([{ who: "family", tool, args }]), t = JSON.stringify(a.result)
  const x = { app, how, tool, ms: a.ms, "names the app": name[app].test(t), "bare timeout or parse error": /"error":\s*"?(23|SyntaxError)|operation was aborted|Unexpected end|in JSON at|"terminated"/.test(t), "says retry": /"retryable":true/.test(t) ? "yes" : /"retryable":false/.test(t) ? "NO" : "-", said: t.slice(0, 420) }
  rows.push(x); console.log(JSON.stringify(x)); cut({}); return a.result
}
const H = ["media_watch_history", { user: "see" }]
say("as reported"); for (const how of ["ok", "headers", "hold", "late", "refuse"]) one("jellyfin", how, ...H)
say("a reply that breaks another way"); for (const how of ["drop", "short"]) one("jellyfin", how, ...H)
say("asked another way"); one("jellyfin", "hold", "media_watch_history", { title: "The Paper Harbour" }); one("jellyfin", "hold", "media_watch_history", { user: "see", state: "played" }); one("jellyfin", "hold", "media_play_or_resolve", { title: "The Paper Harbour" })
say("other apps"); const other = [["sonarr", "media_episodes", { service_id: slate.id }], ["sonarr", "media_queue", { kind: "series" }], ["radarr", "media_queue", { kind: "movie" }], ["radarr", "media_quality_profile", { kind: "movie", action: "read" }], ["meta", "media_search", { query: "The Paper Harbour" }], ["unmanic", "media_audio_rule", { action: "read" }]]
for (const how of ["ok", "silent", "hold", "drop", "short"]) for (const [app, ...x] of other) one(app, how, ...x)
say("a change, whose reply never ends"); const on = async () => (await sonarr(`/episode?seriesId=${slate.id}`)).filter((e) => e.monitored).length
for (const how of ["write-silent", "write-hold", "write-drop", "write-short"]) { const b = await on(); one("sonarr", how, "media_monitor", { service_id: slate.id, season_numbers: [1], monitored: b === 0 }); console.log("   episodes Sonarr watches:", b, ">", await on()) }
for (const how of ["write-hold", "write-drop", "write-short"]) { const n = (await radarr("/command")).filter((x) => /MoviesSearch/.test(x.name)).length; one("radarr", how, "media_search_now", { kind: "movie", service_id: harbour.id }); console.log("   searches Radarr has started:", n, ">", (await radarr("/command")).filter((x) => /MoviesSearch/.test(x.name)).length) }
say("the audio rule set on the real Unmanic"); { cut({}); const [a, b] = ask([{ who: "self", tool: "media_audio_rule", args: { action: "set", dry_run: false, owner_words: "Start them in English and lose the dubs" } }, { who: "self", tool: "media_audio_rule", args: { action: "read" } }]); console.log("   set:", JSON.stringify(a.result).slice(0, 700)); console.log("   read:", JSON.stringify(b.result).slice(0, 700)) }
say("and well again afterwards"); one("jellyfin", "ok", ...H)
fs.writeFileSync(`${W}/out/cut.json`, JSON.stringify(rows, null, 1)); say("In short"); console.log(env.IMG)
for (const x of rows) console.log(`${x.app} | ${x.how} | ${x.tool} | ${x.ms} ms | names the app: ${x["names the app"]} | bare error: ${x["bare timeout or parse error"]} | retry: ${x["says retry"]} | ${x.said.slice(0, 200)}`)
