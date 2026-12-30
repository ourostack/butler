// The Butler fixes what he can and says so: a stuck download gets another copy with nobody asked, and a service that
// didn't answer is something to retry, not a job for a person.
import { spawnSync } from "node:child_process"
import { mkdtempSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const GB = 1073741824
const SOURCE = resolve("deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")
const json = (body: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body })

function credentials(base: (name: string) => string): string {
  const path = join(mkdtempSync(join(tmpdir(), "media-acts-")), "c.json")
  const service = (name: string) => ({ url: base(name), apiKey: "k" })
  writeFileSync(path, JSON.stringify({ jellyseerr: service("seerr"), sonarr: service("sonarr"), radarr: service("radarr"), prowlarr: service("prowlarr"), jellyfin: service("jellyfin") }))
  return path
}

describe("media MCP: a stuck partial download is replaced without asking", () => {
  let mod: any
  let calls: { method: string; url: string; body?: any }[]
  let queue: any[]
  let releases: any[]
  const movie = { id: 812, title: "The Trouble with Wally", year: 1955, tmdbId: 11219, hasFile: false, monitored: true, isAvailable: true, tags: [] }
  const series = { id: 191, title: "The Kite Show", year: 2019, tmdbId: 83867, tvdbId: 11, monitored: true, statistics: { episodeFileCount: 0, episodeCount: 1 } }
  const episode = { id: 14472, seriesId: 191, seasonNumber: 2, episodeNumber: 1, title: "Tartine", airDate: "2020-02-19", hasFile: false, monitored: true }
  const partial = (over: Record<string, unknown>) => ({ id: 5, downloadId: "D5", title: "Stuck.Release", status: "downloading", trackedDownloadState: "downloading", size: 8 * GB, sizeleft: 2 * GB, timeleft: "00:00:00",
    added: new Date(Date.now() - 100 * 3_600_000).toISOString(), ...over })
  const writes = () => calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.url.replace("/api/v3", "").split("?")[0]}`)

  beforeEach(async () => {
    calls = []
    releases = []
    process.env.SANCTUARY_MEDIA_CREDENTIALS = credentials((name) => `http://${name}`)
    process.env.SANCTUARY_MEDIA_STATE = join(mkdtempSync(join(tmpdir(), "media-acts-state-")), "progress.json")
    vi.useFakeTimers({ toFake: ["Date"] })
    const grabs: any[] = []
    vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
      const method = init.method ?? "GET"
      calls.push({ method, url, body: init.body ? JSON.parse(init.body) : undefined })
      const path = new URL(url).pathname.replace(/^\/api\/v\d/u, "")
      if (url.startsWith("http://seerr")) {
        const tv = Boolean(queue[0]?.seriesId)
        return json({ id: 9, status: 2, type: tv ? "tv" : "movie", createdAt: "2026-10-01T00:00:00Z", media: { tmdbId: tv ? series.tmdbId : movie.tmdbId, externalServiceId: tv ? 191 : 812 } })
      }
      if (path === "/indexer") return json([{ id: 1, name: "Idx", enable: true }])
      if (path === "/applications") return json([{ name: "Sonarr", syncLevel: "fullSync" }])
      if (path === "/release" && method === "GET") return json(releases)
      if (path === "/release") {
        const { guid, episodeIds } = JSON.parse(init.body)
        for (const episodeId of episodeIds ?? []) grabs.push({ id: grabs.length + 1, eventType: "grabbed", episodeId, date: new Date().toISOString(), downloadId: `DL-${guid}`, data: { guid } })
        return json({ approved: true })
      }
      if (path === "/history/series") return json(grabs)
      if (path.startsWith("/queue/")) return json({})
      if (path === "/queue") return json({ records: queue, totalRecords: queue.length })
      if (path === "/command") return json({ id: 1, name: JSON.parse(init.body).name })
      if (path === "/episode") return json([episode])
      if (path === "/movie/812") return json(movie)
      if (path === "/movie") return json([movie])
      if (path === "/series/191") return json(series)
      if (path === "/series") return json([series])
      return json([])
    })
    vi.resetModules()
    // @ts-expect-error - untyped hand-written module deployed verbatim
    mod = await import("../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")
  })
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); delete process.env.SANCTUARY_MEDIA_CREDENTIALS; delete process.env.SANCTUARY_MEDIA_STATE })

  it("a film: keeps the partial on the first look, clears it and searches again once it is measured dead", async () => {
    queue = [partial({ movieId: 812 })]
    const first = await mod.mediaDiagnoseAndFix({ request_id: "jellyseerr:9" })
    expect(first).toMatchObject({ action: "replace_stalled", result: "kept_downloads", human_action_required: false })
    expect(writes()).toEqual([])
    vi.setSystemTime(Date.now() + 31 * 60_000)
    const second = await mod.mediaDiagnoseAndFix({ request_id: "jellyseerr:9" })
    expect(second).toMatchObject({ action: "replace_stalled", result: "removed", outcome: { removed: [5] } })
    expect(writes()).toEqual(["DELETE http://radarr/queue/5", "POST http://radarr/command"])
  })

  it("names the app whose reply breaks off, and offers another try only for a question", async () => {
    queue = []
    const whole = (globalThis as any).fetch
    const breaksOff = (at: string, error: Error) => vi.stubGlobal("fetch", async (url: string, init: any) => (url.startsWith(at) ? { ok: true, status: 200, text: async () => { throw error } } : whole(url, init)))
    breaksOff("http://jellyfin/Users", new DOMException("The operation was aborted due to timeout", "TimeoutError"))
    await expect(mod.mediaWatchHistory({ user: "alex" })).rejects.toMatchObject({ code: "jellyfin_unreachable", message: "jellyfin started to answer and didn't finish: timeout" })
    breaksOff("http://radarr/api/v3/command", new Error("terminated"))
    await expect(mod.mediaSearchNow({ kind: "movie", service_id: 812 })).rejects.toMatchObject({ code: "radarr_reply_cut_short", message: "radarr started to answer and didn't finish: terminated" })
  })

  it("a series: leaves the partial in place while no seeded copy exists", async () => {
    queue = [partial({ seriesId: 191, episodeId: 14472, seasonNumber: 2 })]
    const out = await mod.mediaDiagnoseAndFix({ request_id: "jellyseerr:9" })
    expect(out).toMatchObject({ action: "replace_stalled", human_action_required: false, outcome: { series_id: 191 } })
    expect(out.result).toBe("kept_downloads")
    expect(writes().filter((w) => w.startsWith("DELETE"))).toEqual([])
  })

  const seededCopy = () => ({ guid: "g1", indexerId: 1, indexer: "Idx", title: "The.Kite.Show.S02E01.1080p.WEB", seeders: 40, size: 2 * GB, quality: { quality: { id: 3, name: "WEBDL-1080p" } }, languages: [{ id: 1, name: "English" }],
    approved: true, rejected: false, rejections: [], downloadAllowed: true, seriesId: 191, mappedSeriesId: 191, seasonNumber: 2, episodeNumbers: [1], mappedSeasonNumber: 2, mappedEpisodeNumbers: [1], mappedEpisodeInfo: [{ id: 14472, seasonNumber: 2, episodeNumber: 1 }], protocol: "torrent" })

  it.each(["downloading", "paused"])("a series: an old partial (%s) is not deleted on age alone, only once measured dead with a seeded copy grabbed", async (status) => {
    queue = [partial({ seriesId: 191, episodeId: 14472, seasonNumber: 2, status })]
    releases = [seededCopy()]
    const first = await mod.mediaDiagnoseAndFix({ request_id: "jellyseerr:9", action: "replace_stalled" })
    expect(first.result).toBe("kept_downloads")
    expect(writes()).toEqual([])
    vi.setSystemTime(Date.now() + 31 * 60_000)
    const second = await mod.mediaDiagnoseAndFix({ request_id: "jellyseerr:9", action: "replace_stalled" })
    if (status === "paused") {
      expect(writes().filter((w) => w.startsWith("DELETE"))).toEqual([])
    } else {
      expect(second.result).toBe("replaced")
      expect(writes()).toEqual(["POST http://sonarr/release", "DELETE http://sonarr/queue/5"])
    }
  })

  it.each([["movieId", "paused"], ["movieId", "queued"], ["movieId", "downloadClientUnavailable"], ["seriesId", "paused"]])("time spent unable to move is no proof that a download is dead (%s, %s)", async (field, status) => {
    const row = (over: Record<string, unknown>) => partial(field === "movieId" ? { movieId: 812, ...over } : { seriesId: 191, episodeId: 14472, seasonNumber: 2, ...over })
    releases = field === "movieId" ? [] : [seededCopy()]
    const look = () => mod.mediaDiagnoseAndFix({ request_id: "jellyseerr:9", action: "replace_stalled" })
    const start = Date.now()
    queue = [row({})]
    await look()
    queue = [row({ status })]
    for (const minutes of [20, 40]) { vi.setSystemTime(start + minutes * 60_000); await look() }
    queue = [row({})]
    vi.setSystemTime(start + 41 * 60_000)
    expect((await look()).result).toBe("kept_downloads")
    expect(writes()).toEqual([])
    vi.setSystemTime(start + 72 * 60_000)
    expect((await look()).result).toBe(field === "movieId" ? "removed" : "replaced")
  })

  it("says a seeded copy is waiting on the measure, and what an unmonitored or finished series is", async () => {
    queue = [partial({ seriesId: 191, episodeId: 14472, seasonNumber: 2 })]
    releases = [seededCopy()]
    const { outcome } = await mod.mediaDiagnoseAndFix({ request_id: "jellyseerr:9", action: "replace_stalled" })
    expect(outcome.summary).toContain("a seeded copy exists")
    expect(outcome.summary).not.toContain("no other usable release")
    expect(outcome.next_step).toContain("in 30 minutes to 6 hours")
    Object.assign(episode, { monitored: false })
    const unmonitored = await mod.mediaDiagnoseAndFix({ request_id: "jellyseerr:9", action: "replace_stalled" })
    expect(unmonitored).toMatchObject({ result: "not_monitored", outcome: { next_step: expect.stringContaining("not monitored") } })
    Object.assign(episode, { monitored: true, hasFile: true })
    expect((await mod.mediaDiagnoseAndFix({ request_id: "jellyseerr:9", action: "replace_stalled" })).result).toBe("already_on_shelf")
    Object.assign(episode, { hasFile: false })
  })

  it("reports without acting when asked only to report", async () => {
    queue = [partial({ movieId: 812 })]
    expect(await mod.mediaDiagnoseAndFix({ request_id: "jellyseerr:9", action: "report_only" })).toMatchObject({ result: "reported", human_action_required: false })
    expect(writes()).toEqual([])
  })

  it("a dry run says what it would do and changes nothing", async () => {
    queue = [partial({ movieId: 812 })]
    const out = await mod.mediaDiagnoseAndFix({ request_id: "jellyseerr:9", dry_run: true })
    expect(out).toMatchObject({ action: "replace_stalled", result: "would_apply", would_do: expect.stringContaining("Get another copy") })
    expect(writes()).toEqual([])
  })

  it("something not on the shelf points at the next step, not at a person", async () => {
    queue = []
    const base = (globalThis as any).fetch
    vi.stubGlobal("fetch", async (url: string, init: any) => (url.startsWith("http://seerr") ? json({ results: [] }) : base(url, init)))
    expect(await mod.mediaPlayOrResolve({ title: "nothing like this" })).toMatchObject({ playable: false, reason: "not_on_shelf", human_action_required: false, next: "media_request" })
    expect(await mod.mediaDiagnoseAndFix({ title: "nothing like this" })).toMatchObject({ result: "no_such_request", human_action_required: false, next: "media_request" })
    expect(await mod.mediaDiagnoseAndFix({ title: "trouble" })).toMatchObject({ result: "no_such_request", next: "media_diagnose_and_fix", before: { library_matches: [{ tmdb_id: 11219 }] } })
    expect(writes()).toEqual([])
  })

  it.each([["dry run", true], ["fix", false]])("a tracked film nobody requested gets its %s", async (_, dry_run) => {
    queue = []
    const base = (globalThis as any).fetch
    vi.stubGlobal("fetch", async (url: string, init: any) => (url.startsWith("http://seerr") ? json({ results: [] }) : base(url, init)))
    vi.stubGlobal("setTimeout", (fn: () => void) => { fn(); return 0 })
    const out = await mod.mediaDiagnoseAndFix({ title: "trouble with wally", action: "rescan", dry_run })
    if (dry_run) expect(out).toMatchObject({ result: "would_apply", before: { request: { id: null, radarr_id: 812 } } })
    else expect(out).toMatchObject({ result: "queued_for_search", command: { name: "MoviesSearch" }, after: { active_downloads: 0 } })
    expect(writes()).toEqual(dry_run ? [] : ["POST http://radarr/command"])
  })
})

describe("media MCP: what the caller reads", () => {
  it("advertises no argument the runtime fills in, and still accepts it", async () => {
    // @ts-expect-error - untyped hand-written module deployed verbatim
    const mod: any = await import("../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")
    for (const tool of mod.TOOLS) expect(Object.keys(tool.inputSchema.properties), tool.name).not.toEqual(expect.arrayContaining([expect.stringMatching(/^caller/u)]))
    expect(mod.unknownArguments("media_blocklist", { kind: "movie", caller: "rowan", caller_rung: "family" })).toBeNull()
    expect(mod.unknownArguments("media_queue", { caller: "rowan" })).toMatchObject({ unknown: ["caller"] })
  })

  it("accepts whatever the installed Ouroboros adds to a call on its way here", async () => {
    // @ts-expect-error - untyped hand-written module deployed verbatim
    const mod: any = await import("../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")
    const { guardMcpArgs } = createRequire(import.meta.url)(resolve("node_modules/@ouro.bot/cli/dist/repertoire/mcp-write-guard.js"))
    const added = Object.fromEntries(mod.TOOLS.map(({ name }: { name: string }) => {
      const { dry_run: _sent, ...rest } = guardMcpArgs({ toolName: name, declaresDryRun: true, args: { dry_run: true }, ctx: undefined }).args
      return [name, rest]
    }))
    expect(added.media_audio_rule).toHaveProperty("caller")
    expect(mod.TOOLS.map(({ name }: { name: string }) => mod.unknownArguments(name, added[name])).filter(Boolean)).toEqual([])
  })

  it("a service that didn't answer is retryable, not a job for a person", () => {
    const call = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "media_queue", arguments: { kind: "movie" } } })}\n`
    const out = spawnSync(process.execPath, [SOURCE], { input: call, encoding: "utf8", env: { ...process.env, SANCTUARY_MEDIA_CREDENTIALS: credentials(() => "http://127.0.0.1:1") } })
    const payload = JSON.parse(JSON.parse(out.stdout.trim()).result.content[0].text)
    expect(payload).toMatchObject({ error: expect.stringMatching(/_unreachable$/u), retryable: true })
    expect(payload).not.toHaveProperty("human_action_required")
  })
})
