// A real Sonarr and a real Deluge, two made-up indexers, and the media tool and daily sweep inside a released Butler image.
import fs from "node:fs"
import web from "node:http"
import crypto from "node:crypto"
import { execFileSync, spawn } from "node:child_process"
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export const say = (s = "") => { console.log(s); fs.appendFileSync("/tmp/result.md", `${s}\n`) }
export async function until(what, fn, tries = 90) { let last = "no"; for (let i = 0; i < tries; i++) { try { const v = await fn(); if (v) return v } catch (e) { last = e } await sleep(2000) } throw new Error(`${what}: ${last}`) }
export async function http(url, { method = "GET", body, headers = {} } = {}) {
  const r = await fetch(url, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers }, body: body && JSON.stringify(body) })
  const t = await r.text(); if (!r.ok) throw new Error(`${method} ${url} ${r.status} ${t.slice(0, 400)}`)
  try { return t ? JSON.parse(t) : true } catch { return t }
}
const run = (...a) => execFileSync(a[0], a.slice(1), { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim()
export { run }
export const KEY = "0123456789abcdef0123456789abcdef", SONARR = "http://127.0.0.1:8989", X = { url: "http://127.0.0.1:9", apiKey: "x" }
export const IMAGE = `ghcr.io/ourostack/butler:${process.env.VERSION}`
const HOME = "/tmp/home", IN = "/home/ouro/AgentBundles/butler.ouro", TOOL = "/opt/ouro/deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs"

export function butler(credentials) {
  for (const d of ["mcp", "state/media", "state/house-sweep"]) fs.mkdirSync(`${HOME}/${d}`, { recursive: true })
  run("chmod", "-R", "777", HOME)
  fs.writeFileSync(`${HOME}/mcp/media-credentials.json`, JSON.stringify(credentials), { mode: 0o644 })
  fs.writeFileSync(`${HOME}/mcp/media-mcp.mjs`, fs.readFileSync("deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs"), { mode: 0o644 })
  fs.writeFileSync("/tmp/later.cjs", "const n = Date.now.bind(Date); Date.now = () => n() + Number(process.env.LATER_MS || 0)\n")
  fs.writeFileSync("/tmp/sweep.mjs", `const m = await import("/opt/ouro/dist/repertoire/tools-house-care.js"); const t = m.houseSweepToolDefinition ?? m.default.houseSweepToolDefinition
const out = await t.handler({}, { agentRoot: "${IN}" }); process.stdout.write("\\n@@SWEEP@@" + out + "\\n", () => process.exit(0))\n`)
  say(`Butler ${run("docker", "run", "--rm", "--entrypoint", "node", IMAGE, "-p", 'require("/opt/ouro/package.json").version')}, image ${run("docker", "inspect", "-f", "{{index .RepoDigests 0}}", IMAGE)}`)
  say("THE MEDIA TOOL IS THIS BRANCH'S, IN THAT IMAGE")
  say(`media tool ${run("docker", "run", "--rm", "--entrypoint", "sha256sum", IMAGE, TOOL).split(" ")[0]}`)
  const args = (hours) => ["run", "--rm", "-i", "--network", "host", "-v", `${HOME}:${IN}`, "-v", "/tmp/later.cjs:/later.cjs:ro", "-v", "/tmp/sweep.mjs:/sweep.mjs:ro", "-e", `SANCTUARY_MEDIA_CREDENTIALS=${IN}/mcp/media-credentials.json`, "-e", `SANCTUARY_MEDIA_STATE=${IN}/state/media/download-progress.json`, "-e", `LATER_MS=${Math.round(hours * 36e5)}`, "--entrypoint", "node", IMAGE, "--require", "/later.cjs"]
  const ask = (name, input, hours = 0) => new Promise((ok, no) => {
    const p = spawn("docker", [...args(hours), `${IN}/mcp/media-mcp.mjs`], { stdio: ["pipe", "pipe", "inherit"] })
    let buf = ""; const timer = setTimeout(() => { p.kill(); no(new Error("the tool never answered")) }, 280_000)
    p.on("exit", (c) => { clearTimeout(timer); no(new Error(`the tool ended with ${c}`)) })
    p.stdout.on("data", (d) => { buf += d; const lines = buf.split("\n"); buf = lines.pop()
      for (const line of lines) { let m; try { m = JSON.parse(line) } catch { continue }
        if (m.id !== 2) continue
        const text = m.result?.content?.[0]?.text; let v; try { v = JSON.parse(text) } catch { v = { said: text ?? m.error } }
        ok(v); p.stdin.end(); p.kill() } })
    const send = (m) => p.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`)
    send({ id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "probe", version: "1" } } })
    send({ method: "notifications/initialized" })
    send({ id: 2, method: "tools/call", params: { name, arguments: input } })
  })
  const sweep = async (title, hours = 0) => {
    say(`\n== ${title}: the daily sweep, ${hours} h later`)
    let r; try { r = JSON.parse(run("docker", ...args(hours), "/sweep.mjs").split("@@SWEEP@@")[1]) } catch (e) { say(`  SWEEP FAILED: ${String(e.message).slice(0, 1500)}`); return { findings: [] } }
    const mine = r.findings.filter((f) => !/^source|unavailable/u.test(f.id) && !["host", "policy", "grants"].includes(f.area))
    say(`  sources: ${JSON.stringify(r.sources)}`)
    for (const f of mine) say(`  finding ${f.id} [${f.fingerprint}] next=${f.next} fix=${JSON.stringify(f.fix ?? null)}\n    "${f.summary}"`)
    if (!mine.length) say("  no finding about a show")
    say(`  house: ${JSON.stringify(r.house).slice(0, 1200)}`)
    return { ...r, findings: mine }
  }
  return { ask, sweep }
}

// ---- made-up torrents and the two indexers that list them
const PIECE = 1024 * 1024
const b = (v) => Buffer.isBuffer(v) ? Buffer.concat([Buffer.from(`${v.length}:`), v]) : typeof v === "number" ? Buffer.from(`i${v}e`) : typeof v === "string" ? b(Buffer.from(v))
  : Array.isArray(v) ? Buffer.concat([Buffer.from("l"), ...v.map(b), Buffer.from("e")])
  : Buffer.concat([Buffer.from("d"), ...Object.keys(v).sort().flatMap((k) => [b(k), b(v[k])]), Buffer.from("e")])
export const T = {}
const sha = (x) => crypto.createHash("sha1").update(x).digest()
/** `holds` = file names it really has (each the same 15-minute test clip); without it, a torrent nobody seeds. */
export function make(k, release, holds) {
  let info
  if (holds) {
    const clip = fs.readFileSync("/tmp/clip/clip.mkv"), all = Buffer.concat(holds.map(() => clip)), pieces = []
    for (let i = 0; i < all.length; i += PIECE) pieces.push(sha(all.subarray(i, i + PIECE)))
    info = { name: release, "piece length": PIECE, pieces: Buffer.concat(pieces), files: holds.map((f) => ({ length: clip.length, path: [f] })), source: k }
  } else info = { length: 1_300_000_000, name: `${release}.mkv`, "piece length": 4 * PIECE, pieces: crypto.randomBytes(20 * Math.ceil(1_300_000_000 / (4 * PIECE))), source: k }
  T[k] = { info, release, seeded: Boolean(holds), hash: sha(b(info)).toString("hex").toUpperCase() }
}
export const nameOf = (h) => Object.keys(T).find((k) => T[k].hash === String(h).toUpperCase()) ?? h
const listings = []
export const list = (site, t, seeders, size = 1_300_000_000) => listings.push({ site, t, seeders, size, title: T[t].release.replace(/\./g, " ") })
export const seeding = { on: true }
const xml = (s) => `<?xml version="1.0" encoding="UTF-8"?>${s}`
export function indexers() {
  web.createServer((q, r) => {
    const u = new URL(q.url, "http://127.0.0.1:9700"), [, site, what, file] = u.pathname.split("/")
    if (site === "seed") {
      if (!seeding.on) { r.statusCode = 503; return r.end() }
      const clip = fs.readFileSync("/tmp/clip/clip.mkv"), m = /bytes=(\d+)-(\d*)/u.exec(q.headers.range ?? "")
      if (!m) { r.setHeader("content-length", clip.length); return r.end(clip) }
      const from = Number(m[1]), to = Math.min(m[2] ? Number(m[2]) : clip.length - 1, clip.length - 1)
      r.writeHead(206, { "content-range": `bytes ${from}-${to}/${clip.length}`, "content-length": to - from + 1, "accept-ranges": "bytes" }); return r.end(clip.subarray(from, to + 1))
    }
    if (what === "get") { const t = T[file.replace(".torrent", "")]; r.setHeader("content-type", "application/x-bittorrent"); return r.end(b({ announce: `http://127.0.0.1:1/announce`, info: t.info, ...(t.seeded ? { "url-list": ["http://127.0.0.1:9700/seed/"] } : {}) })) }
    r.setHeader("content-type", "application/xml")
    if (u.searchParams.get("t") === "caps") return r.end(xml(`<caps><server title="${site}"/><limits max="100" default="100"/><searching><search available="yes" supportedParams="q"/><tv-search available="yes" supportedParams="q,season,ep"/></searching><categories><category id="5000" name="TV"><subcat id="5030" name="SD"/><subcat id="5040" name="HD"/></category></categories></caps>`))
    const items = [{ site, t: Object.keys(T)[0], title: "Copper Lane S01E01 720p WEB-DL x264-X", seeders: 3, size: 1e9 }, ...listings].filter((l) => l.site === site).map((l) => { const at = `http://127.0.0.1:9700/${site}/get/${l.t}.torrent`
      return `<item><title>${l.title}</title><guid>${at}?x=${encodeURIComponent(l.title)}</guid><link>${at}</link><pubDate>${new Date(Date.now() - 864e5 * 3).toUTCString()}</pubDate><size>${l.size}</size><category>5040</category><enclosure url="${at}" length="${l.size}" type="application/x-bittorrent"/><torznab:attr name="category" value="5040"/><torznab:attr name="seeders" value="${l.seeders}"/><torznab:attr name="peers" value="${l.seeders}"/><torznab:attr name="infohash" value="${T[l.t].hash}"/></item>` })
    r.end(xml(`<rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel><title>${site}</title>${items.join("")}</channel></rss>`))
  }).listen(9700, "127.0.0.1")
}

// ---- Sonarr and Deluge
export const sonarr = (path, method = "GET", body) => http(`${SONARR}/api/v3${path}`, { method, body, headers: { "X-Api-Key": KEY } })
let cookie = ""
export async function deluge(method, params = []) {
  const r = await fetch("http://127.0.0.1:8112/json", { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify({ id: 1, method, params }) })
  const c = r.headers.get("set-cookie"); if (c) cookie = c.split(";")[0]
  const j = await r.json(); if (j.error) throw new Error(JSON.stringify(j.error)); return j.result
}
export const inDeluge = async () => Object.entries(await deluge("core.get_torrents_status", [{}, ["name", "progress", "state"]])).map(([h, s]) => `${nameOf(h)} ${Math.round(s.progress)}% ${s.state}`).sort()
export const command = async (body) => { const c = await sonarr("/command", "POST", body); await until(body.name, async () => ["completed", "failed"].includes((await sonarr(`/command/${c.id}`)).status)) }
export async function house(tvdb, title) {
  indexers()
  await until("Sonarr", () => sonarr("/system/status")); await until("Deluge", () => deluge("auth.login", ["deluge"]))
  if (!(await deluge("web.connected"))) await until("Deluge's daemon", async () => { await deluge("web.connect", [(await deluge("web.get_hosts"))[0][0]]); await sleep(2000); return deluge("web.connected") })
  await deluge("core.set_config", [{ download_location: "/downloads", move_completed: false }])
  say(`Sonarr ${(await sonarr("/system/status")).version}, Deluge ${await deluge("daemon.get_version").catch(() => "?")}`)
  await sonarr("/rootfolder", "POST", { path: "/tv" })
  const add = async (kind, implementation, name, values, more) => {
    const s = (await sonarr(`/${kind}/schema`)).find((x) => x.implementation === implementation)
    s.fields = s.fields.map((f) => (f.name in values ? { ...f, value: values[f.name] } : f)); delete s.presets
    return sonarr(`/${kind}?forceSave=true`, "POST", { ...s, name, ...more })
  }
  await add("downloadclient", "Deluge", "Deluge", { host: "127.0.0.1", port: 8112, password: "deluge", tvCategory: "" }, { enable: true, priority: 1, removeCompletedDownloads: false, removeFailedDownloads: true })
  await sonarr("/config/downloadclient", "PUT", { ...(await sonarr("/config/downloadclient")), autoRedownloadFailed: false, autoRedownloadFailedFromInteractiveSearch: false })
  for (const site of ["alpha", "beta"]) await add("indexer", "Torznab", `Site ${site}`, { baseUrl: `http://127.0.0.1:9700/${site}`, apiPath: "/api", categories: [5030, 5040], minimumSeeders: 1 }, { enableRss: false, enableAutomaticSearch: true, enableInteractiveSearch: true, priority: 25 })
  const found = await until("lookup", async () => (await sonarr(`/series/lookup?term=tvdb:${tvdb}`))[0])
  if (!found.title.startsWith(title)) throw new Error(`that number is ${found.title}`)
  const any = (await sonarr("/qualityprofile")).find((p) => p.name === "Any")
  const show = await sonarr("/series", "POST", { ...found, qualityProfileId: any.id, rootFolderPath: "/tv", monitored: true, seasonFolder: true, addOptions: { monitor: "none", searchForMissingEpisodes: false } })
  await until("episodes", async () => (await sonarr(`/episode?seriesId=${show.id}`)).length > 20); await sleep(8000)
  await sonarr(`/series/${show.id}`, "PUT", { ...(await sonarr(`/series/${show.id}`)), monitored: true })
  const all = await sonarr(`/episode?seriesId=${show.id}`)
  await sonarr("/episode/monitor", "PUT", { episodeIds: all.map((e) => e.id), monitored: false })
  const ids = (s, n) => all.filter((e) => e.seasonNumber === s && (!n || n.includes(e.episodeNumber))).map((e) => e.id)
  const watch = (episodeIds, monitored = true) => sonarr("/episode/monitor", "PUT", { episodeIds, monitored })
  const rows = async () => { await command({ name: "RefreshMonitoredDownloads" }); await sleep(3000); return (await sonarr("/queue?pageSize=200&includeUnknownSeriesItems=true")).records }
  const grabs = async () => { const c = {}; for (const h of await sonarr(`/history/series?seriesId=${show.id}&eventType=1`)) { const k = `${nameOf(h.downloadId)}@${h.date.slice(0, 19)}`; c[k] = true } const n = {}; for (const k of Object.keys(c)) { const t = k.split("@")[0]; n[t] = (n[t] ?? 0) + 1 } return n }
  const shelf = async (s) => (await sonarr(`/episode?seriesId=${show.id}`)).filter((e) => e.seasonNumber === s && e.hasFile).map((e) => e.episodeNumber).sort((x, y) => x - y)
  const state = async (s = 1) => say(`  -> Sonarr has S${s} episodes ${await shelf(s)}; queue: ${[...new Set((await rows()).map((r) => `${nameOf(r.downloadId)} (${r.status}/${r.trackedDownloadState})`))]}; Deluge: ${await inDeluge()}; times grabbed: ${JSON.stringify(await grabs())}; blocklist: ${(await sonarr("/blocklist?pageSize=50")).records.map((x) => x.sourceTitle)}`)
  const grab = async (t, where) => {
    const l = await sonarr(`/release?${where}`), r = l.find((x) => x.guid.includes(`/get/${t}.`)); if (!r) throw new Error(`no listing of ${t}: ${JSON.stringify(l).slice(0, 900)}`)
    await sonarr("/release", "POST", { guid: r.guid, indexerId: r.indexerId })
    return until(`${t} in the queue`, async () => { const m = (await rows()).filter((x) => nameOf(x.downloadId) === t); return m.length && m }, 30)
  }
  /** As an owner does it in Sonarr: Remove from the queue, with "Blocklist release". */
  const failAndBlock = async (t) => {
    const q = (await rows()).filter((x) => nameOf(x.downloadId) === t); if (!q.length) throw new Error(`${t} is not in the queue`)
    await http(`${SONARR}/api/v3/queue/bulk?removeFromClient=true&blocklist=true&skipRedownload=true`, { method: "DELETE", headers: { "X-Api-Key": KEY }, body: { ids: q.map((x) => x.id) } })
    await until(`${t} gone`, async () => !(await rows()).some((x) => nameOf(x.downloadId) === t) && !(await inDeluge()).some((x) => x.startsWith(`${t} `)), 30)
    say(`(${t} was removed from Sonarr's queue with "Blocklist release")`)
  }
  /** The torrent is done with: it goes from Deluge, files and all. */
  const clearDeluge = async (t) => { await deluge("core.remove_torrent", [T[t].hash.toLowerCase(), true]).catch((e) => say(`(${t} was not in Deluge: ${e.message.slice(0, 80)})`)); await until(`${t} gone`, async () => !(await rows()).some((x) => nameOf(x.downloadId) === t), 30) }
  const putFiles = async (season, numbers) => {
    const dir = `${show.path}/Season ${String(season).padStart(2, "0")}`
    run("docker", "exec", "sonarr", "sh", "-c", `mkdir -p "${dir}"; for n in ${numbers.join(" ")}; do cp /clip/clip.mkv "${dir}/${title} - S${String(season).padStart(2, "0")}E$(printf %02d $n) - WEBDL-720p.mkv"; done; chmod -R 777 "${show.path}"`)
    await command({ name: "RescanSeries", seriesId: show.id }); await until("files seen", async () => numbers.every((n) => true) && (await shelf(season)).filter((n) => numbers.includes(n)).length === numbers.length)
  }
  return { show, all, ids, watch, rows, grabs, shelf, state, grab, failAndBlock, clearDeluge, putFiles }
}
const hide = (v) => { let s = JSON.stringify(v); for (const k of Object.keys(T)) s = s.replaceAll(T[k].hash, `<${k}>`).replaceAll(T[k].hash.toLowerCase(), `<${k}>`); return s }
export function filler(ask, h, season = 1) {
  return async (title, args = {}, hours = 0) => {
    say(`\n== ${title}: media_fill_missing ${JSON.stringify(args)}, ${hours} h later`)
    let out; try { out = await ask("media_fill_missing", { service_id: h.show.id, ...args }, hours) } catch (e) { out = { threw: e.message } }
    for (const k of ["threw", "said", "error", "goal_met", "summary", "next_step", "actions", "in_flight", "not_found", "blocklisted_matches", "rejected_releases"]) if (out[k] !== undefined) say(`  ${k}: ${hide(out[k]).slice(0, 1800)}`)
    await h.state(season); return out
  }
}
export { hide }
