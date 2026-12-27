// Issue 71's queue, as reported: Lantern Road S01E02 finished, not importable, and another copy of the same episode on the shelf.
import fs from "node:fs"
import { addShow, command, HERE, http, say, setupArr, sh, sleep, sonarr, radarr, until, W } from "../see87/lib.mjs"
const clip = (f, src) => sh("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", src, "-f", "lavfi", "-i", "sine=f=300:d=120", "-c:v", "libx264", "-preset", "veryfast", "-c:a", "aac", "-metadata:s:a:0", "language=eng", f])
const video = `${W}/files/clip.mkv`, shelf = `${W}/files/shelf.mkv`; clip(video, "testsrc2=s=1280x720:r=24:d=120"); clip(shelf, "color=c=blue:s=1920x1080:r=5:d=120")
await setupArr(sonarr, "/tv"); await setupArr(radarr, "/movies"); await until("qBittorrent", () => http("http://qbit:8080/api/v2/app/version"))
// An indexer that answers, so his tools don't report a house where nothing can be downloaded.
fs.writeFileSync(`${W}/files/indexer.json`, JSON.stringify([{ title: "Amber.Signal.2024.1080p.WEB-DL.H264-SEE", cat: 2040, file: "none.torrent", size: 90000000 }, { title: "Strada.Lontana.S01E02.1080p.WEB-DL.H264-SEE", cat: 5040, file: "none2.torrent", size: 90000000 }]))
for (const [app, cats] of [[sonarr, [5000, 5040]], [radarr, [2000, 2040]]]) { const t = (await app("/indexer/schema")).find((x) => x.implementation === "Torznab"); for (const f of t.fields) { if (f.name === "baseUrl") f.value = "http://extra:5070/torznab"; if (f.name === "apiPath") f.value = "/api"; if (f.name === "categories") f.value = cats }
  await until("the indexer", () => app("/indexer", { method: "POST", body: { ...t, name: "See", enableRss: true, enableAutomaticSearch: true, enableInteractiveSearch: true, priority: 25 } }), { tries: 8 }) }
const s = (await sonarr("/downloadclient/schema")).find((x) => x.implementation === "QBittorrent"); for (const f of s.fields) { if (f.name === "host") f.value = "qbit"; if (f.name === "port") f.value = 8080; if (f.name === "tvCategory") f.value = "tvCategory" }
await until("the download client", () => sonarr("/downloadclient", { method: "POST", body: { ...s, name: "qBittorrent", enable: true } }), { tries: 10 })
const show = await addShow(990001, "Lantern Road"); await until("episodes", async () => (await sonarr(`/episode?seriesId=${show.id}`)).length === 10)
fs.writeFileSync(`${W}/files/seerr.json`, JSON.stringify({ "tv/880001": { title: "Lantern Road", lang: "en", svc: show.id, tvdb: 990001 } }))
const importing = async (on) => { const c = await sonarr("/config/downloadclient"); await sonarr(`/config/downloadclient/${c.id}`, { method: "PUT", body: { ...c, enableCompletedDownloadHandling: on, autoRedownloadFailed: false } }) }
await importing(false)
const name = "Lantern.Road.and.the.First.Winter.S01E02.1080p.WEB-DL.H264-SEE", dir = `${W}/files/seed/${name}`; fs.mkdirSync(dir, { recursive: true }); fs.copyFileSync(video, `${dir}/${name}.mkv`)
const [, size] = sh("python3", ["-I", `${HERE}/torrent.py`, dir, `${W}/files/1.torrent`]).trim().split(" "); fs.cpSync(dir, `${W}/downloads/${name}`, { recursive: true }); sh("chmod", ["-R", "777", `${W}/downloads/${name}`])
const [x] = [await sonarr("/release/push", { method: "POST", body: { title: name, downloadUrl: "http://meta:5055/files/1.torrent", protocol: "torrent", publishDate: new Date().toISOString(), size: +size, seeders: 5, tvdbId: 990001 } })].flat(); console.log("pushed", x.approved, JSON.stringify(x.rejections)); if (!x.approved) process.exit(1)
await sleep(8000); const f = `${W}/media/tv/Lantern Road/Season 1/Lantern Road - S01E02 - The Frost WEBDL-1080p.mkv`; fs.mkdirSync(f.replace(/\/[^/]*$/, ""), { recursive: true }); fs.copyFileSync(shelf, f); sh("chmod", ["-R", "777", `${W}/media`])
await command(sonarr, { name: "RescanSeries", seriesId: show.id }); await importing(true)
const queue = async () => { await command(sonarr, { name: "RefreshMonitoredDownloads" }); return (await sonarr("/queue?pageSize=200&includeUnknownSeriesItems=true")).records }
await until("Sonarr to refuse it", async () => (await queue())[0]?.trackedDownloadState === "importBlocked", { tries: 40 })
say("What Sonarr says"); for (const q of await queue()) console.log(q.title, `${q.status}/${q.trackedDownloadState}`, JSON.stringify(q.statusMessages)); console.log("on the shelf:", (await sonarr(`/episode?seriesId=${show.id}`)).filter((e) => e.hasFile).map((e) => `S${e.seasonNumber}E${e.episodeNumber}`).join(", "))
