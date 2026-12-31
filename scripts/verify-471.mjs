import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs"
import { createInterface } from "node:readline"

const pkg = JSON.parse(readFileSync("/opt/ouro/package.json", "utf8"))
assert.equal(pkg.version, process.env.EXPECTED_VERSION)
console.log(JSON.stringify({ version: pkg.version, harness: pkg.dependencies["@ouro.bot/cli"] }))
let scenario = ""
let writes = []
let cleared = false
const film = { id: 11, tmdbId: 1001, title: "Glass Orchard", year: 2025, hasFile: false, monitored: true, alternateTitles: [] }
const show = { id: 22, tmdbId: 1001, tvdbId: 2001, title: "Paper Lantern", year: 2025, monitored: true, seasons: [], statistics: { episodeFileCount: 0 }, alternateTitles: [] }
const request = (id, type, status = 2) => ({
  id, status, type, media: { id: id + 100, tmdbId: id === 44 ? 1002 : 1001, tvdbId: type === "tv" ? 2001 : undefined, externalServiceId: type === "tv" ? 22 : 11, mediaType: type, status: 2 },
  requestedBy: { displayName: "Test owner" }, seasons: [],
})
const server = createServer(async (req, res) => {
  const u = new URL(req.url, "http://localhost")
  const path = u.pathname
  const app = path.split("/")[1]
  const route = "/" + path.split("/").slice(2).join("/")
  const method = req.method
  let text = ""
  for await (const part of req) text += part
  if (method !== "GET") writes.push({ app, route, method, query: Object.fromEntries(u.searchParams), body: text ? JSON.parse(text) : null })
  if (app === "sonarr" && route === "/api/v3/queue/31" && method === "DELETE") cleared = true
  let status = 200
  let data = []
  const completed = scenario.startsWith("completed")
  const unknown = scenario.startsWith("unknown")
  const fresh = scenario.includes("submit")
  const shelf = scenario.endsWith("-shelf")
  if (app === "jellyseerr") {
    if (scenario === "unavailable") { status = 503; data = { error: "test outage" } }
    else if (route.startsWith("/api/v1/request/")) {
      const id = Number(route.split("/").at(-1))
      if (id === 999) { status = 404; data = {} }
      else data = request(id, id === 42 ? "tv" : "movie", completed ? 5 : unknown ? 77 : 2)
    } else if (route === "/api/v1/request") {
      data = method === "POST" ? request(43, "movie", completed ? 5 : unknown ? 77 : 2) : { results: scenario === "empty" || fresh ? [] : scenario === "similar-failure" ? [request(44, "tv")] : [request(41, "movie", completed ? 5 : unknown ? 77 : 2), ...(scenario === "shared" ? [request(42, "tv")] : [])], pageInfo: { pages: 1, results: 1 } }
    } else if (route === "/api/v1/search") {
      data = { results: scenario === "similar-failure" ? [{ id: 1001, mediaType: "tv", name: show.title }, { id: 1002, mediaType: "tv", name: "Paper Lantern Tales", mediaInfo: { status: 2, requests: [{ ...request(44, "tv"), media: { tmdbId: 1002, mediaType: "tv", status: 2 } }] } }] : [{ id: 1001, mediaType: "movie", title: film.title, mediaInfo: { status: 2, requests: fresh ? [] : [request(41, "movie", completed ? 5 : unknown ? 77 : 2)] } }], totalPages: 1 }
    } else if (route === "/api/v1/movie/1001") {
      if (scenario === "similar-failure") { status = 500; data = {} }
      else data = { id: 1001, title: film.title, releaseDate: "2025-01-01", mediaInfo: { tmdbId: 1001, externalServiceId: 11, status: fresh ? 1 : 2, requests: fresh ? [] : [request(41, "movie", completed ? 5 : unknown ? 77 : 2)] } }
    } else if (route === "/api/v1/tv/1001" && ["shared", "similar-failure"].includes(scenario)) {
      data = { id: 1001, name: show.title, externalIds: { tvdbId: 2001 }, ...(scenario === "shared" ? { mediaInfo: { tmdbId: 1001, externalServiceId: 22, status: 2, requests: [request(42, "tv")] } } : {}) }
    } else if (route.startsWith("/api/v1/tv/")) { status = 500; data = { error: "wrong or unrelated kind" } }
  } else if (app === "radarr") {
    if (route === "/api/v3/movie") data = scenario === "similar-failure" ? [] : [{ ...film, hasFile: shelf || scenario === "shared" }]
    else if (route === "/api/v3/movie/11") data = { ...film, hasFile: shelf || scenario === "shared" }
    else if (route === "/api/v3/queue") data = { records: [] }
    else if (route === "/api/v3/system/status") data = { version: "6.0.4" }
  } else if (app === "sonarr") {
    if (route === "/api/v3/series") data = ["shared", "similar-failure"].includes(scenario) || scenario.startsWith("sample") ? [{ ...show, statistics: { episodeFileCount: scenario === "shared" ? 1 : 0 } }] : []
    else if (route === "/api/v3/series/22") data = { ...show, statistics: { episodeFileCount: scenario === "shared" ? 1 : 0 } }
    else if (route === "/api/v3/queue") data = { records: scenario.startsWith("sample") && !cleared ? [{
      id: 31, seriesId: 22, episodeId: 51, downloadId: "FAKE-SAMPLE", title: "Paper.Lantern.S01E01",
      status: "completed", trackedDownloadState: "importPending", trackedDownloadStatus: "warning",
      outputPath: "/test-download", size: 300000000, sizeleft: 0, statusMessages: [{ title: "Paper.Lantern.S01E01", messages: ["Sample"] }],
      episode: { id: 51, seriesId: 22, seasonNumber: 1, episodeNumber: 1, hasFile: false, monitored: true, airDateUtc: scenario === "sample-aired" ? "2020-01-01T00:00:00Z" : scenario === "sample-no-date" ? undefined : "2099-01-01T00:00:00Z" },
    }] : [] }
    else if (route === "/api/v3/episode" || route === "/api/v3/episode/51") {
      const episode = { id: 51, seriesId: 22, seasonNumber: 1, episodeNumber: 1, hasFile: scenario === "shared", episodeFile: scenario === "shared" ? { size: 900000000 } : undefined, monitored: true, airDateUtc: scenario === "sample-aired" ? "2020-01-01T00:00:00Z" : scenario === "sample-no-date" ? undefined : "2099-01-01T00:00:00Z" }
      data = route === "/api/v3/episode" ? [episode] : episode
    }
    else if (route === "/api/v3/manualimport") data = [
      { id: 71, downloadId: "FAKE-SAMPLE", path: "/test-download/readme.mkv", relativePath: "readme.mkv", size: 293000000, series: show, episodes: [{ id: 51 }], rejections: scenario === "sample-real-early" ? [] : [{ reason: "Sample" }] },
      ...(scenario === "sample-full-length" ? [{ id: 72, downloadId: "FAKE-SAMPLE", path: "/test-download/episode.mkv", relativePath: "episode.mkv", size: 900000000, series: show, episodes: [{ id: 51 }], rejections: [{ reason: "Unable to import" }] }] : []),
    ]
    else if (route === "/api/v3/filesystem") data = { directories: [], files: [
      { type: "file", name: "readme.mkv", path: "/test-download/readme.mkv", size: 293000000 },
      { type: "file", name: "readme.zip", path: "/test-download/readme.zip", size: 4000000000 },
      ...(scenario === "sample-full-length" ? [{ type: "file", name: "episode.mkv", path: "/test-download/episode.mkv", size: 900000000 }] : []),
    ] }
    else if (route === "/api/v3/system/status") data = { version: "4.0.16" }
  } else if (app === "jellyfin") {
    if (route === "/Items") data = { Items: shelf ? [{ Id: "film-file", Name: film.title, Type: "Movie", ProviderIds: { Tmdb: "1001" }, MediaSources: [{ Id: "source", Path: "/test-library/film.mkv" }] }] : [], TotalRecordCount: shelf ? 1 : 0 }
    else if (route === "/System/Info/Public") data = { Id: "test-server", Version: "10.11.0" }
  } else if (app === "prowlarr") {
    if (route === "/api/v1/indexer") data = [{ id: 1, name: "Test indexer", enable: true }]
    else if (route === "/api/v1/applications") data = [{ name: "Sonarr", syncLevel: "fullSync" }, { name: "Radarr", syncLevel: "fullSync" }]
  }
  res.writeHead(status, { "Content-Type": "application/json" })
  res.end(JSON.stringify(data))
})
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
const root = mkdtempSync("/tmp/verify-471-")
const base = `http://127.0.0.1:${server.address().port}`
writeFileSync(`${root}/credentials.json`, JSON.stringify(Object.fromEntries(["jellyseerr", "sonarr", "radarr", "jellyfin", "prowlarr"].map(app => [app, { url: `${base}/${app}`, apiKey: "throwaway-test-key" }]))))
const child = spawn(process.execPath, ["/opt/ouro/deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs"], {
  env: { ...process.env, SANCTUARY_MEDIA_CREDENTIALS: `${root}/credentials.json`, SANCTUARY_MEDIA_STATE: `${root}/progress.json`, SANCTUARY_MEDIA_AUDIT: `${root}/audit.ndjson` },
  stdio: ["pipe", "pipe", "inherit"],
})
let id = 0
const pending = new Map()
createInterface({ input: child.stdout }).on("line", line => {
  const message = JSON.parse(line)
  const wait = pending.get(message.id)
  if (wait) { pending.delete(message.id); wait(message) }
})
async function rpc(method, params) {
  const n = ++id
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(n); reject(new Error(`No MCP answer for ${method}`)) }, 65000)
    pending.set(n, result => { clearTimeout(timer); resolve(result) })
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n")
  })
}
async function call(label, name, args) {
  writes = []
  const answer = await rpc("tools/call", { name, arguments: args })
  console.log(JSON.stringify({ version: pkg.version, scenario, label, tool: name, args, answer, writes }))
}
try {
  await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "release-verification", version: "1" } })
  const list = await rpc("tools/list", {})
  console.log(JSON.stringify({ tools: list.result.tools.filter(t => ["media_queue", "media_request_status", "media_request", "media_play_or_resolve"].includes(t.name)) }))
  scenario = "shared"
  await call("shared request id status", "media_request_status", { request_id: "jellyseerr:42", tmdb_id: 1001 })
  await call("shared request id play", "media_play_or_resolve", { request_id: "jellyseerr:42", tmdb_id: 1001 })
  await call("missing request id", "media_request_status", { request_id: "jellyseerr:999", tmdb_id: 1001, kind: "movie" })
  scenario = "film"
  await call("film number episode hint", "media_request_status", { tmdb_id: 1001, title: "Glass Orchard S01E02" })
  await call("film number only", "media_request_status", { tmdb_id: 1001 })
  scenario = "similar-failure"
  await call("similar title details fail", "media_request_status", { title: "Paper Lantern" })
  await call("similar title details fail with episode", "media_request_status", { title: "Paper Lantern S01E02" })
  await call("similar title details fail with latest", "media_request_status", { title: "latest episode of Paper Lantern" })
  scenario = "unavailable"
  await call("request services genuinely down", "media_request_status", { title: "Glass Orchard" })
  for (scenario of ["completed-empty", "completed-shelf", "unknown-empty"]) {
    await call("request status", "media_request_status", { request_id: "jellyseerr:41" })
    await call("request status by number", "media_request_status", { tmdb_id: 1001, kind: "movie" })
    await call("request search", "media_search", { query: "Glass Orchard", kind: "movie" })
    await call("request submission", "media_request", { tmdb_id: 1001, kind: "movie" })
  }
  for (scenario of ["completed-submit-empty", "unknown-submit-empty"]) {
    await call("fresh request submission", "media_request", { tmdb_id: 1001, kind: "movie" })
  }
  const { runHouseSweep } = await import("/opt/ouro/dist/repertoire/house-sweep.js")
  for (scenario of ["sample-unaired", "sample-full-length", "sample-aired", "sample-no-date", "sample-real-early"]) {
    cleared = false
    const agentRoot = mkdtempSync("/tmp/verify-471-sweep-")
    writes = []
    const before = await runHouseSweep({ agentRoot, credentialsPath: `${root}/credentials.json`, now: () => Date.now(), replay: true, butlerVersion: pkg.version })
    console.log(JSON.stringify({ version: pkg.version, scenario, label: "daily sweep before", answer: before, writes }))
    await call("finished sample queue", "media_queue", { kind: "series" })
    await call("repeat queue", "media_queue", { kind: "series" })
    writes = []
    const after = await runHouseSweep({ agentRoot, credentialsPath: `${root}/credentials.json`, now: () => Date.now() + 10000, replay: true, butlerVersion: pkg.version })
    console.log(JSON.stringify({ version: pkg.version, scenario, label: "daily sweep after", answer: after, writes }))
  }
} finally {
  child.stdin.end()
  child.kill()
  await new Promise(resolve => server.close(resolve))
}
