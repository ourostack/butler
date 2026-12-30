// Throwaway check for issue 401: does a turned-down copy reach the shelf under another name? Released Butler or changed, real Sonarr and qBittorrent. Made-up show. Prints; judges nothing.
import fs from "node:fs"; import { spawn } from "node:child_process"; import readline from "node:readline"
import { addShow, command, env, HERE, http, say, setupArr, sh, sleep, sonarr, until, W } from "./lib.mjs"
const cut = (x, n = 2200) => JSON.stringify(x)?.slice(0, n), lines = []
const note = (s) => { lines.push(`>>> ${s}`); console.log(`>>> ${s}`) }
const step = async (label, fn) => { say(label); try { await fn() } catch (e) { note(`${label} DID NOT RUN: ${e.stack.slice(0, 900)}`) } }
const offers = [], hashes = {}
const offer = () => { fs.writeFileSync(`${W}/files/offers.json`, JSON.stringify(offers)); sh("chmod", ["-R", "777", `${W}/files`]) }
const make = (folder, seconds, freq) => { fs.mkdirSync(`${W}/files/${folder}`, { recursive: true })
  sh("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=s=1280x720:r=24:d=${seconds}`, "-f", "lavfi", "-i", `sine=f=${freq}:d=${seconds}`, "-c:v", "libx264", "-preset", "ultrafast", "-b:v", "3M", "-c:a", "aac", "-metadata:s:a:0", "language=eng", "-shortest", `${W}/files/${folder}/${folder}.mkv`])
  const [hash, size] = sh("python3", [`${HERE}/torrent.py`, `${W}/files/${folder}`, `${W}/files/${folder}.torrent`, "http://meta:5055/files/"]).trim().split(" "); hashes[folder] = hash.toUpperCase(); return +size }
const qbit = (p, body) => fetch(`http://qbit:8080/api/v2${p}`, body ? { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) } : {}).then((r) => r.json().catch(() => null))
await setupArr(sonarr, "/tv")
const dc = (await sonarr("/downloadclient/schema")).find((s) => s.implementation === "QBittorrent"); for (const f of dc.fields) { if (f.name === "host") f.value = "qbit"; if (f.name === "port") f.value = 8080; if (f.name === "tvCategory") f.value = "tv" }
await sonarr("/downloadclient", { method: "POST", body: { ...dc, name: "qbit", enable: true, priority: 1, tags: [], removeCompletedDownloads: false, removeFailedDownloads: true } })
offers.push(["5040", "Other.Show.S01E01.1080p.WEB-X", 1000]); offer()
sh("docker", ["run", "-d", "--name", "extra", "--network", "see", "-v", `${W}/files:/files:ro`, "-v", `${HERE}:/see229:ro`, "node:22-bookworm-slim", "node", "/see229/extra.mjs"]); await sleep(4000)
const prowlarr = (p, o = {}) => http(`http://prowlarr:9696/api/v1${p}`, { ...o, headers: { "X-Api-Key": "0123456789abcdef0123456789abcdef" } })
await until("prowlarr", () => prowlarr("/system/status")); console.log("Prowlarr", (await prowlarr("/system/status")).version)
const px = (await prowlarr("/indexer/schema")).find((s) => s.implementation === "Torznab" && /generic/i.test(s.name)); for (const f of px.fields) { if (f.name === "baseUrl") f.value = "http://extra:5070/torznab"; if (f.name === "apiPath") f.value = "/api" }
const pid = (await prowlarr("/indexer", { method: "POST", body: { ...px, name: "See", enable: true, appProfileId: 1, priority: 25, tags: [] } })).id; console.log("Prowlarr's indexer", pid)
const ix = (await sonarr("/indexer/schema")).find((s) => s.implementation === "Torznab"); for (const f of ix.fields) { if (f.name === "baseUrl") f.value = `http://prowlarr:9696/${pid}/`; if (f.name === "apiKey") f.value = "0123456789abcdef0123456789abcdef"; if (f.name === "apiPath") f.value = "/api"; if (f.name === "categories") f.value = [5030, 5040] }
await sonarr("/indexer", { method: "POST", body: { ...ix, name: "See", enableRss: false, enableAutomaticSearch: true, enableInteractiveSearch: true, priority: 25, tags: [] } })
const cdh = await sonarr("/config/downloadclient"); await sonarr(`/config/downloadclient/${cdh.id}`, { method: "PUT", body: { ...cdh, enableCompletedDownloadHandling: true, autoRedownloadFailed: false } })
const show = await addShow(990002, "Copper Lane"); await until("episodes", async () => (await sonarr(`/episode?seriesId=${show.id}`)).length > 5)
const eps = async () => (await sonarr(`/episode?seriesId=${show.id}`)).filter((e) => e.seasonNumber === 1)
const only = async (n) => { const all = await sonarr(`/episode?seriesId=${show.id}`); await sonarr("/episode/monitor", { method: "PUT", body: { episodeIds: all.map((e) => e.id), monitored: false } }); await sonarr("/episode/monitor", { method: "PUT", body: { episodeIds: all.filter((e) => e.seasonNumber === 1 && e.episodeNumber === n).map((e) => e.id), monitored: true } }) }

const c = spawn("docker", ["run", "--rm", "-i", "--name", "butler1", "--network", "see", "--user", "10001:10001", "--mount", `type=bind,src=${W}/bundle,dst=/home/ouro/AgentBundles/${env.AGENT}.ouro`, "--mount", `type=bind,src=${HERE},dst=/see229,ro`, "--entrypoint", "node", env.IMG, "/see229/session.cjs", env.AGENT], { stdio: ["pipe", "pipe", "inherit"] })
const it = readline.createInterface({ input: c.stdout })[Symbol.asyncIterator](), next = async () => { for (;;) { const { value, done } = await it.next(); if (done) throw new Error("ended"); if (value.startsWith("@@")) return JSON.parse(value.slice(2)) } }
await next()
const ask = async (tool, args) => { c.stdin.write(JSON.stringify({ tool, args }) + "\n"); const { result: r, seconds } = await next(); console.log(`[+${seconds}s]`, tool, cut(args, 300), "\n    ", cut(r, 4000)); return r }
const fill = async (more = {}) => { const r = await ask("media_fill_missing", { service_id: show.id, season_number: 1, ...more }); note(`fill ${cut(more, 120)}: ${(r.actions ?? []).map((a) => `${a.action}(${a.title ?? ""})`).join(", ") || "no action"} | ${r.summary ?? cut(r, 400)}`); return r }
const truth = async (n, why) => { await command(sonarr, { name: "RefreshMonitoredDownloads" }); await sleep(3000)
  const e = (await eps()).find((x) => x.episodeNumber === n), q = (await sonarr("/queue?pageSize=50&includeUnknownSeriesItems=true")).records, t = (await qbit("/torrents/info")) ?? []
  note(`${why} | on the shelf: ${e.hasFile} | Sonarr's queue: ${q.map((r) => `${r.title} ${r.trackedDownloadState} ${r.status}`).join("; ") || "empty"} | in the client: ${t.map((x) => `${x.name} ${x.state} ${Math.round(x.progress * 100)}%`).join("; ") || "nothing"}`); return e.hasFile }
const settle = async (n, why, tries = 12) => { for (let i = 0; i < tries; i++) { await command(sonarr, { name: "RefreshMonitoredDownloads" }); await sleep(5000); if ((await eps()).find((x) => x.episodeNumber === n).hasFile) break } return truth(n, why) }

// Episode 1: turned down once it is on the shelf, and its torrent then leaves the client. Episode 2: turned down while it downloads, with a second torrent listed too.
const inClient = async () => (await qbit("/torrents/info")) ?? []
for (const n of [1, 2]) {
  const T = `Copper.Lane.S01E0${n}.Chapter.${"AB"[n - 1]}1.1080p.WEB`, A = `${T}.H264-FERN`, B = `${T}.x264-MOSS`, D = `${T}.H264-REED`; let size
  await step(`episode ${n}: a copy comes, and somebody turns it down`, async () => {
    offers.length = 0; await only(n); size = make(A, 180, 300 + n); offers.push(["5040", A, size]); offer()
    if (n === 2) await qbit("/app/setPreferences", { json: JSON.stringify({ dl_limit: 20000 }) }).catch(() => null)
    await fill()
    if (n === 1) {
      if (!await settle(n, "after the first copy")) throw new Error("the first copy never reached the shelf")
      const e = (await eps()).find((x) => x.episodeNumber === n)
      note(`turned down: ${cut(await ask("media_blocklist", { kind: "series", service_id: show.id, action: "reject_file", episode_ids: [e.id], owner_words: "remove this copy, it is the wrong one" }), 500)}`)
      for (const t of await inClient()) await qbit("/torrents/delete", { hashes: t.hash, deleteFiles: "true" }); await sleep(3000)
    } else {
      await command(sonarr, { name: "RefreshMonitoredDownloads" }); await sleep(4000); const rows = (await sonarr("/queue?pageSize=50")).records
      note(`turned down while downloading: ${cut(await ask("media_blocklist_stalled", { kind: "series", service_id: show.id, queue_ids: rows.map((r) => r.id), go_ahead: "not that one, remove it", research: false }), 500)}`)
      await qbit("/app/setPreferences", { json: JSON.stringify({ dl_limit: 0 }) }).catch(() => null)
    }
    await truth(n, "after it was turned down, out of the client")
    offers.length = 0; offers.push(["5040", B, size, `http://meta:5055/files/${A}.torrent`])
    if (n === 2) { const s = make(D, 170, 900); offers.push(["5040", D, s]) }
    offer(); note(`now listed: ${offers.map((o) => o[1]).join(", ")} (${B} is the very same torrent)`)
  })
  await step(`episode ${n}: the same torrent under another name`, async () => {
    await fill(); await settle(n, "a minute after he looked", 12); await fill(); await settle(n, "after another look", 4)
    const files = (await sonarr(`/episodefile?seriesId=${show.id}`)).map((f) => `${f.relativePath} from ${f.sceneName}`); note(`files on the shelf: ${files.join("; ") || "none"}`)
    note(`blocklist: ${cut((await sonarr("/blocklist?pageSize=50")).records.map((r) => [r.id, r.sourceTitle]), 500)}`)
  })
  if (n === 1) await step("episode 1: Sonarr is restarted", async () => {
    sh("docker", ["restart", "sonarr"]); await sleep(5000); await until("sonarr", async () => (await sonarr("/system/status").catch(() => null))?.version); await settle(1, "after Sonarr was restarted", 14)
  })
  if (n === 1) await step("episode 1: somebody asks for that very copy", async () => {
    const r = await fill(), ids = (r.blocklisted_matches ?? []).flatMap((b) => b.blocklist_ids ?? []); note(`offered: ${cut(r.blocklisted_matches, 700)}`)
    await fill({ retry_blocklisted: "yes, get that very copy", retry_ids: ids }); await settle(1, "after somebody asked for it", 14); await fill(); await settle(1, "and a look later", 4)
  })
}
note(`history: ${cut((await sonarr("/history?pageSize=100&sortKey=date&sortDirection=ascending")).records.map((r) => `${r.eventType} ${r.sourceTitle} ${r.downloadId?.slice(0, 6)}`), 3000)}`)
c.stdin.end(); say("ALL"); console.log(lines.join("\n"))
