// #422: a season that is partly here. #423: the tag of who asked, on a show put back in Sonarr.
import { butler, house, make, list, http, until, say, sonarr, sleep, deluge, T, nameOf, KEY, SONARR, X } from "./lib.mjs"
const J = "http://127.0.0.1:8096", A = { Authorization: `MediaBrowser Client="see", Device="see", DeviceId="see", Version="1"` }
await until("Jellyfin", () => http(`${J}/Startup/Configuration`, { headers: A }))
await http(`${J}/Startup/Configuration`, { method: "POST", body: { UICulture: "en-US", MetadataCountryCode: "US", PreferredMetadataLanguage: "en" }, headers: A })
await http(`${J}/Startup/User`, { headers: A }); await http(`${J}/Startup/User`, { method: "POST", body: { Name: "Robin", Password: "see" }, headers: A }); await http(`${J}/Startup/Complete`, { method: "POST", headers: A })
const token = (await http(`${J}/Users/AuthenticateByName`, { method: "POST", body: { Username: "Robin", Pw: "see" }, headers: A })).AccessToken
const JH = { Authorization: `${A.Authorization}, Token="${token}"` }
await http(`${J}/Auth/Keys?app=see`, { method: "POST", headers: JH }); const jkey = (await http(`${J}/Auth/Keys`, { headers: JH })).Items[0].AccessToken
await http(`${J}/Library/VirtualFolders?name=Shows&collectionType=tvshows&paths=/media/shows&refreshLibrary=false`, { method: "POST", headers: JH, body: { LibraryOptions: {} } })

for (const n of [1, 6, 7]) make(`e${n}`, `Breaking.Bad.S01E0${n}.720p.WEB-DL.x264-X`)
list("alpha", "e6", 5); list("alpha", "e7", 5)
const h = await house(81189, "Breaking Bad")
await h.putFiles(1, [1, 2, 3, 4, 5])

const K = "probe422probe422", H = { "X-Api-Key": K }, L = "http://127.0.0.1:5055/api/v1"
const seerr = (p, method = "GET", body) => http(`${L}${p}`, { method, body, headers: H })
const { version } = await until("Jellyseerr", () => http(`${L}/status`))
await http(`${L}/auth/jellyfin`, { method: "POST", body: { username: "Robin", password: "see", email: "robin@example.invalid", hostname: "127.0.0.1", port: 8096, useSsl: false, urlBase: "", serverType: 2 } })
await http(`${J}/Library/Refresh`, { method: "POST", headers: JH })
await until("Jellyfin's first scan", async () => (await http(`${J}/Items?Recursive=true&IncludeItemTypes=Episode&IsMissing=false`, { headers: JH })).Items.length === 5)
const libraries = await until("Jellyseerr sees the library", () => seerr("/settings/jellyfin/library?sync=true")); await seerr(`/settings/jellyfin/library?enable=${libraries.map((l) => l.id).join()}`)
await seerr("/settings/initialize", "POST")
const profile = (await sonarr("/qualityprofile")).find((p) => p.name === "Any")
const server = { name: "Sonarr", hostname: "127.0.0.1", port: 8989, apiKey: KEY, useSsl: false, baseUrl: "", activeProfileId: profile.id, activeProfileName: profile.name, activeDirectory: "/tv", activeLanguageProfileId: 1, seriesType: "standard", animeSeriesType: "anime", tags: [], animeTags: [], is4k: false, isDefault: true, enableSeasonFolders: true, syncEnabled: true, preventSearch: false, tagRequests: true }
const made = await seerr("/settings/sonarr", "POST", server)
await seerr("/user/1/settings/main", "POST", { ...(await seerr("/user/1/settings/main")), username: "Robin Öst" }).catch((e) => say(`(the name was not changed: ${e.message})`))
say(`Jellyseerr ${version}; user 1 is called "${(await seerr("/user/1")).displayName}"; Jellyfin ${(await http(`${J}/System/Info/Public`)).Version}`)
const { ask } = butler({ jellyseerr: { url: "http://127.0.0.1:5055", apiKey: K }, sonarr: { url: SONARR, apiKey: KEY }, radarr: X, prowlarr: X, jellyfin: { url: J, apiKey: jkey } })

const inJellyfin = async () => (await http(`${J}/Items?Recursive=true&IncludeItemTypes=Episode&IsMissing=false`, { headers: JH })).Items.length
const scan = async (want) => {
  await http(`${J}/Library/Refresh`, { method: "POST", headers: JH }); await until(`${want} episodes in Jellyfin`, async () => (await inJellyfin()) === want)
  await until("Jellyfin knows the show", async () => (await http(`${J}/Items?Recursive=true&IncludeItemTypes=Series&Fields=ProviderIds`, { headers: JH })).Items.some((i) => i.ProviderIds?.Tmdb === "1396"))
  const jobs = (await seerr("/settings/jobs")).map((j) => j.id)
  for (const job of ["jellyfin-full-scan", "sonarr-scan", "availability-sync"].filter((j) => j !== "availability-sync" && jobs.includes(j))) { await seerr(`/settings/jobs/${job}/run`, "POST"); await sleep(3000); await until(job, async () => !(await seerr("/settings/jobs")).find((j) => j.id === job).running) }
  const m = (await seerr("/tv/1396")).mediaInfo
  say(`\nJellyfin has ${await inJellyfin()} episodes. Jellyseerr's season 1: ${m?.seasons?.find((s) => s.seasonNumber === 1)?.status ?? "not listed"} (4 is partly here, 5 is all here), show ${m?.status}`)
}
const numbers = async (ids) => { const all = await sonarr(`/episode?seriesId=${h.show.id}`); return ids.map((id) => { const e = all.find((x) => x.id === id); return e ? `S${e.seasonNumber}E${e.episodeNumber}` : id }) }
const searches = async (since) => Promise.all((await sonarr("/command")).filter((c) => /Search/u.test(c.name) && c.id > since).map(async (c) => `${c.name} ${c.body.episodeIds?.length ? await numbers(c.body.episodeIds) : `season ${c.body.seasonNumber}`}`))
const newest = async () => Math.max(0, ...(await sonarr("/command")).map((c) => c.id))
async function season(title, n) {
  const since = await newest(), before = JSON.stringify(await h.grabs())
  const r = await ask("media_request", { tmdb_id: 1396, kind: "series", title: "Breaking Bad", season_number: n }).catch((e) => ({ threw: e.message }))
  await sleep(30_000)
  say(`\n== ${title}\n  approval_state: ${r.approval_state ?? r.reason ?? r.threw ?? r.said}; shelf_state: ${r.shelf_state}\n  season_asked: ${r.season_asked}\n  note: ${r.note ?? r.human_action_reason}`)
  say(`  Sonarr was told to search: ${(await searches(since)).join("; ") || "nothing"}\n  grabbed before: ${before}, after: ${JSON.stringify(await h.grabs())}\n  in Sonarr's queue: ${[...new Set((await h.rows()).map((x) => nameOf(x.downloadId)))].join(", ") || "nothing"}`)
  const all = (await sonarr(`/episode?seriesId=${h.show.id}`)).filter((e) => e.seasonNumber === n)
  say(`  season ${n} in Sonarr: on ${all.filter((e) => e.monitored).map((e) => e.episodeNumber)}; with files ${all.filter((e) => e.hasFile).map((e) => e.episodeNumber)}`)
}
const off = async () => { const s = await sonarr(`/series/${h.show.id}`); s.seasons = s.seasons.map((x) => ({ ...x, monitored: false })); await sonarr(`/series/${h.show.id}`, "PUT", s); await h.watch(h.all.map((e) => e.id), false) }
const clear = async () => { for (const q of await h.rows()) await sonarr(`/queue/${q.id}?removeFromClient=true&blocklist=false&skipRedownload=true`, "DELETE").catch(() => {}); await until("an empty queue", async () => !(await h.rows()).length); await sleep(3000) }

say("\n######## #422")
await off(); await scan(5)
await season("Episodes 1 to 5 of 7 are here, and nothing is getting 6 and 7", 1)
await season("The same, asked again at once", 1)
await clear(); await h.grab("e6", `episodeId=${h.ids(1, [6])[0]}`)
await season("Episode 6 is downloading already, and nothing is getting 7", 1)
await clear(); await off(); await h.putFiles(1, [6, 7]); await scan(7)
await season("All 7 are here", 1)
for (const f of await sonarr(`/episodefile?seriesId=${h.show.id}`)) if ((await sonarr(`/episode?episodeFileId=${f.id}`)).some((e) => e.seasonNumber === 1 && e.episodeNumber > 5)) await sonarr(`/episodefile/${f.id}`, "DELETE")
const rescan = async (want) => { await http(`${J}/Library/Refresh`, { method: "POST", headers: JH }); await until(`${want} episodes in Jellyfin`, async () => (await inJellyfin()) === want); const m = (await seerr("/tv/1396")).mediaInfo; say(`\nJellyfin has ${want} episodes. Jellyseerr's season 1: ${m.seasons.find((x) => x.seasonNumber === 1)?.status}, show ${m.status}`) }
await rescan(5)
await season("6 and 7 were deleted, and Jellyseerr still holds the season to be all here", 1)
await clear(); await off()
await season("None of season 2 is here", 2)

say("\n######## #423")
const FARGO = 60622, find = async () => (await sonarr("/series")).find((s) => s.title.startsWith("Fargo"))
const labels = async (s) => { const tags = await sonarr("/tag"); return JSON.stringify(s.tags.map((t) => tags.find((x) => x.id === t)?.label)) }
const all = async () => JSON.stringify((await sonarr("/tag")).map((t) => t.label))
const gone = async (tagToo) => { const s = await find(); await sonarr(`/series/${s.id}?deleteFiles=true`, "DELETE"); await until("the show gone", async () => !(await find())); if (tagToo) { for (const x of await sonarr("/series")) if (x.tags.length) await sonarr(`/series/${x.id}`, "PUT", { ...x, tags: [] }); for (const t of await sonarr("/tag")) await sonarr(`/tag/${t.id}`, "DELETE") } }
const back = async (title) => {
  const r = await ask("media_request", { tmdb_id: FARGO, kind: "series", title: "Fargo", season_number: 1 }).catch((e) => ({ threw: e.message })), s = await find()
  say(`\n== ${title}\n  ${r.approval_state ?? r.reason ?? r.threw ?? r.said}: ${r.note ?? r.human_action_reason}\n  in Sonarr: ${s ? `yes, with the tags ${await labels(s)}` : "no"}; every tag Sonarr has: ${await all()}`)
}
await seerr("/request", "POST", { mediaType: "tv", mediaId: FARGO, seasons: [1], is4k: false })
const first = await until("Jellyseerr sends the show", find); await sleep(10_000)
say(`Jellyseerr itself sent the show with the tags ${await labels(await sonarr(`/series/${first.id}`))}`)
await gone(true); await back("The show and the tag are gone from Sonarr")
if (await find()) { await sleep(20_000); await gone(false) } await back("The show is gone, and the tag is still there")
if (await find()) { await sleep(20_000); await gone(true) }
await seerr(`/settings/sonarr/${made.id}`, "PUT", { ...server, tagRequests: false }); await back("The setting is off")

say("\n######## #422, a show only Jellyfin has")
await clear(); await sonarr(`/series/${h.show.id}?deleteFiles=false`, "DELETE"); await until("Breaking Bad gone", async () => !(await sonarr("/series")).some((s) => s.id === h.show.id)); await rescan(5)
for (const again of ["", ", asked again at once", ", and Jellyseerr knows nothing about it"]) {
  if (again.includes("nothing")) {
    for (const q of (await sonarr("/queue?pageSize=100")).records) await sonarr(`/queue/${q.id}?removeFromClient=true&blocklist=false&skipRedownload=true`, "DELETE").catch(() => {})
    await sleep(5000); const s = (await sonarr("/series")).find((x) => x.tvdbId === 81189); await sonarr(`/series/${s.id}?deleteFiles=false`, "DELETE"); await until("gone again", async () => !(await sonarr("/series")).some((x) => x.tvdbId === 81189))
    const m = (await seerr("/tv/1396")).mediaInfo; if (m) await seerr(`/media/${m.id}`, "DELETE"); say(`\nJellyseerr now says of the show: ${JSON.stringify((await seerr("/tv/1396")).mediaInfo ?? null)}`)
  }
  const since = await newest(), t0 = Date.now(), r = await ask("media_request", { tmdb_id: 1396, kind: "series", title: "Breaking Bad", season_number: 1 }).catch((e) => ({ threw: e.message })), took = Date.now() - t0; await sleep(30_000)
  const s = (await sonarr("/series")).find((x) => x.tvdbId === 81189), eps = s ? (await sonarr(`/episode?seriesId=${s.id}`)) : []
  const cmds = (await sonarr("/command")).filter((c) => c.id > since && /Search/u.test(c.name)).map((c) => `${c.name} ${(c.body.episodeIds ?? []).map((id) => { const e = eps.find((x) => x.id === id); return e ? `S${e.seasonNumber}E${e.episodeNumber}` : id })}`)
  say(`\n== Episodes 1 to 5 of 7 are here, and Sonarr didn't have the show${again} (${took} ms)\n${JSON.stringify(r, null, 1)}\n  Sonarr has the show: ${Boolean(s)}, seasons on: ${s?.seasons.filter((x) => x.monitored).map((x) => x.seasonNumber)}; tags ${s && await labels(s)}\n  season 1: on ${eps.filter((e) => e.seasonNumber === 1 && e.monitored).map((e) => e.episodeNumber)}; with files ${eps.filter((e) => e.seasonNumber === 1 && e.hasFile).map((e) => e.episodeNumber)}\n  searches: ${cmds.join("; ") || "none"}\n  queue: ${[...new Set((await sonarr("/queue?pageSize=200")).records.map((x) => nameOf(x.downloadId)))]}`)
}
process.exit(0)
