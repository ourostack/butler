// Throwaway check for issue 514: does a turned-down film copy reach the shelf under another name? Real Radarr, Prowlarr and qBittorrent. Made-up films. Prints; judges nothing.
import fs from "node:fs"; import { spawn } from "node:child_process"; import readline from "node:readline"
import { addFilm, command, env, HERE, http, radarr, say, setupArr, sh, sleep, until, W } from "./lib.mjs"
const cut = (x, n = 2200) => JSON.stringify(x)?.slice(0, n), lines = [], X = "0123456789abcdef0123456789abcdef"
const note = (s) => { lines.push(`>>> ${s}`); console.log(`>>> ${s}`) }
const step = async (label, fn) => { say(label); lines.push(`--- ${label}`); try { await fn() } catch (e) { note(`${label} DID NOT RUN: ${e.stack.slice(0, 900)}`) } }
const offers = [["2040", "Other.Film.2024.1080p.WEB-X", 1000]]
const offer = (...o) => { offers.length = 0; offers.push(...o); fs.writeFileSync(`${W}/files/offers.json`, JSON.stringify(offers)); sh("chmod", ["-R", "777", `${W}/files`]); note(`now listed: ${o.map((x) => x[1]).join(", ")}`) }
const make = (folder, seconds, freq) => { fs.mkdirSync(`${W}/files/${folder}`, { recursive: true })
  sh("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=s=1920x1080:r=12:d=${seconds}`, "-f", "lavfi", "-i", `sine=f=${freq}:d=${seconds}`, "-c:v", "libx264", "-preset", "ultrafast", "-b:v", "2M", "-c:a", "aac", "-metadata:s:a:0", "language=eng", "-shortest", `${W}/files/${folder}/${folder}.mkv`])
  return +sh("python3", [`${HERE}/torrent.py`, `${W}/files/${folder}`, `${W}/files/${folder}.torrent`, "http://meta:5055/files/"]).trim().split(" ")[1] }
const qbit = (p, body) => fetch(`http://qbit:8080/api/v2${p}`, body ? { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) } : {}).then((r) => r.json().catch(() => null))
const prowlarr = (p, o = {}) => http(`http://prowlarr:9696/api/v1${p}`, { ...o, headers: { "X-Api-Key": X } })
await setupArr(radarr, "/movies")
const dc = (await radarr("/downloadclient/schema")).find((s) => s.implementation === "QBittorrent"); for (const f of dc.fields) { if (f.name === "host") f.value = "qbit"; if (f.name === "port") f.value = 8080; if (f.name === "movieCategory") f.value = "movies" }
await radarr("/downloadclient", { method: "POST", body: { ...dc, name: "qbit", enable: true, priority: 1, tags: [], removeCompletedDownloads: false, removeFailedDownloads: true } })
offer(...offers)
sh("docker", ["run", "-d", "--name", "extra", "--network", "see", "-v", `${W}/files:/files:ro`, "-v", `${HERE}:/see229:ro`, "node:22-bookworm-slim", "node", "/see229/extra.mjs"]); await sleep(4000)
await until("prowlarr", () => prowlarr("/system/status")); console.log("Prowlarr", (await prowlarr("/system/status")).version)
const px = (await prowlarr("/indexer/schema")).find((s) => s.implementation === "Torznab" && /generic/i.test(s.name)); for (const f of px.fields) { if (f.name === "baseUrl") f.value = "http://extra:5070/torznab"; if (f.name === "apiPath") f.value = "/api"; if (f.name === "apiKey") f.value = "indexersecret" }
await prowlarr("/indexer", { method: "POST", body: { ...px, name: "See", enable: true, appProfileId: 1, priority: 25, tags: [] } })
const ap = (await prowlarr("/applications/schema")).find((s) => s.implementation === "Radarr"); for (const f of ap.fields) { if (f.name === "prowlarrUrl") f.value = "http://prowlarr:9696"; if (f.name === "baseUrl") f.value = "http://radarr:7878"; if (f.name === "apiKey") f.value = X }
await prowlarr("/applications", { method: "POST", body: { ...ap, name: "Radarr", syncLevel: "fullSync", tags: [] } })
await until("Prowlarr's indexer in Radarr", async () => (await radarr("/indexer")).length)
const cdh = await radarr("/config/downloadclient"); await radarr(`/config/downloadclient/${cdh.id}`, { method: "PUT", body: { ...cdh, enableCompletedDownloadHandling: true, autoRedownloadFailed: false } })
const lamp = await addFilm(770043, "Plain Lamp"), tin = await addFilm(770003, "Tin Compass"); await sleep(6000)
const c = spawn("docker", ["run", "--rm", "-i", "--name", "butler1", "--network", "see", "--user", "10001:10001", "--mount", `type=bind,src=${W}/bundle,dst=/home/ouro/AgentBundles/${env.AGENT}.ouro`, "--mount", `type=bind,src=${HERE},dst=/see229,ro`, "--entrypoint", "node", env.IMG, "/see229/session.cjs", env.AGENT], { stdio: ["pipe", "pipe", "inherit"] })
const it = readline.createInterface({ input: c.stdout })[Symbol.asyncIterator](), next = async () => { for (;;) { const { value, done } = await it.next(); if (done) throw new Error("ended"); if (value.startsWith("@@")) return JSON.parse(value.slice(2)) } }
await next()
const ask = async (tool, args) => { c.stdin.write(JSON.stringify({ tool, args }) + "\n"); const { result: r, seconds } = await next(); console.log(`[+${seconds}s]`, tool, cut(args, 300), "\n    ", cut(r, 4000)); if (cut(r, 1e6).includes(X)) note("!! A KEY IS IN THE ANSWER"); return r }
const setting = async (why) => { const f = (x, n) => x.fields.find((y) => y.name === n)?.value
  note(`${why}: Radarr ${(await radarr("/indexer")).map((i) => `${i.name}=${f(i, "rejectBlocklistedTorrentHashesWhileGrabbing")}`)}; Prowlarr ${(await prowlarr("/applications")).map((i) => `${i.name}=${f(i, "syncRejectBlocklistedTorrentHashesWhileGrabbing")}`)}`) }
const truth = async (id, why) => { await command(radarr, { name: "RefreshMonitoredDownloads" }); await sleep(3000)
  const f = await radarr(`/movie/${id}`), q = (await radarr("/queue?pageSize=50&includeUnknownMovieItems=true")).records, t = (await qbit("/torrents/info")) ?? []
  note(`${why} | on the shelf: ${f.hasFile ? `${f.movieFile?.sceneName}` : "no"} | queue: ${q.map((r) => `${r.title} ${r.trackedDownloadState} ${r.status}`).join("; ") || "empty"} | in the client: ${t.map((x) => `${x.name} ${x.state}`).join("; ") || "nothing"}`); return f.hasFile }
const settle = async (id, why, tries = 14) => { for (let i = 0; i < tries; i++) { await command(radarr, { name: "RefreshMonitoredDownloads" }); await sleep(5000); if ((await radarr(`/movie/${id}`)).hasFile) break } return truth(id, why) }
const look = async (id, why, tries) => { const r = await ask("media_search_now", { kind: "movie", service_id: id }); note(`search: ${r.summary ?? cut(r, 400)} ${r.same_torrent_setting ? cut(r.same_torrent_setting) : ""}`); return settle(id, why, tries) }
const reject = async (id, words) => { const r = await ask("media_blocklist", { kind: "movie", service_id: id, action: "reject_file", owner_words: words }); note(`turned down: ${r.result} | ${cut(r.same_torrent_setting) ?? "nothing said of the setting"}`)
  for (const t of (await qbit("/torrents/info")) ?? []) await qbit("/torrents/delete", { hashes: t.hash, deleteFiles: "true" }); await sleep(3000) }
const guid = (n) => `http://extra:5070/${n}`
const T = "Plain.Lamp.2024.1080p.WEB-DL", A = `${T}.AAC2.0.H.264-FERN`, B = `${T}.DDP5.1.H.264-MOSS`
await step("a film's copy is turned down, then its torrent is listed under another name", async () => {
  const size = make(A, 175, 301); offer(["2040", A, size]); await setting("before")
  if (!await look(lamp.id, "the first copy")) throw new Error("the first copy never reached the shelf")
  await reject(lamp.id, "remove this copy, it is the wrong one"); await setting("after")
  offer(["2040", B, size, `http://meta:5055/files/${A}.torrent`])
  await look(lamp.id, "Radarr searched by itself, a minute ago", 12)
})
await step("Prowlarr syncs its indexers to Radarr", async () => { const x = await prowlarr("/command", { method: "POST", body: { name: "ApplicationIndexerSync", forceSync: true } }); await until("the sync", async () => (await prowlarr(`/command/${x.id}`)).status === "completed"); await setting("after the sync") })
await step("he fetches that copy from Radarr's search, unasked and then asked", async () => {
  const s = await ask("media_release_search", { kind: "movie", service_id: lamp.id }); if (!cut(s, 1e5).includes(B)) note(`${B} isn't in the search`)
  const g = (more = {}) => ask("media_release_grab", { kind: "movie", guid: guid(B), indexer_id: 1, ...more })
  note(`unasked: ${cut(await g(), 900)}`); await settle(lamp.id, "a while later", 8)
  note(`asked: ${cut(await g({ turned_down_words: "yes, that very one" }), 900)}`); await settle(lamp.id, "a while later")
})
await step("it is turned down again, and he fetches it from the indexers' search, unasked and then asked", async () => {
  await reject(lamp.id, "no, take it off after all")
  const s = await ask("media_indexer_search", { query: "Plain Lamp" }); if (!cut(s, 1e5).includes(B)) note(`${B} isn't in the search`)
  const g = (more = {}) => ask("media_release_grab", { kind: "movie", guid: guid(B), indexer_id: 1, movie_id: lamp.id, ...more })
  note(`unasked: ${cut(await g(), 900)}`); await settle(lamp.id, "a while later", 8)
  note(`asked: ${cut(await g({ turned_down_words: "yes, that very one" }), 900)}`); await settle(lamp.id, "a while later")
})
await step("the asked-for copy is turned down once more, and somebody asks for it again from the indexers' search", async () => {
  await reject(lamp.id, "no, off again"); await ask("media_indexer_search", { query: "Plain Lamp" })
  note(`asked again: ${cut(await ask("media_release_grab", { kind: "movie", guid: guid(B), indexer_id: 1, movie_id: lamp.id, turned_down_words: "yes, that one again" }), 900)}`); await settle(lamp.id, "a while later")
})
await step("it is turned down, its blocklist entries are taken off, and he fetches it unasked", async () => {
  await reject(lamp.id, "no, off"); const l = await ask("media_blocklist", { kind: "movie", service_id: lamp.id }); note(`listed: ${cut(l.entries?.map((e) => [e.title, e.indexer]), 700)}`)
  await ask("media_blocklist", { kind: "movie", service_id: lamp.id, remove_ids: l.entries.map((e) => e.blocklist_id) }); await ask("media_indexer_search", { query: "Plain Lamp" })
  note(`unasked: ${cut(await ask("media_release_grab", { kind: "movie", guid: guid(B), indexer_id: 1, movie_id: lamp.id }), 900)}`); await settle(lamp.id, "a while later")
})
await step("another film: the turned-down torrent and a different copy are both listed", async () => {
  const P = "Tin.Compass.2024.1080p.WEB-DL", a = `${P}.AAC2.0.H.264-FERN`, b = `${P}.DDP5.1.H.264-MOSS`, d = `${P}.x264-REED`, size = make(a, 172, 500)
  offer(["2040", a, size]); if (!await look(tin.id, "the first copy")) throw new Error("the first copy never reached the shelf")
  await reject(tin.id, "wrong one, remove it"); const other = make(d, 168, 900)
  offer(["2040", b, size, `http://meta:5055/files/${a}.torrent`], ["2040", d, other]); await look(tin.id, "Radarr searched by itself")
})
note(`blocklist: ${cut((await radarr("/blocklist?pageSize=50")).records.map((r) => r.sourceTitle), 900)}`)
note(`history: ${cut((await radarr("/history?pageSize=100&sortKey=date&sortDirection=ascending")).records.map((r) => `${r.eventType} ${r.sourceTitle} ${r.downloadId?.slice(0, 6)}`), 3000)}`)
c.stdin.end(); say("ALL"); console.log(lines.join("\n"))
