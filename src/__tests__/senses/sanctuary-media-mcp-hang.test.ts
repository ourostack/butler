// When an app hangs or breaks off, the Butler hears which app it was, before he stops waiting, and is told to
// try again only when no app can have made a change.
import { mkdtempSync, writeFileSync } from "node:fs"
import { createServer, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

const APPS = ["jellyseerr", "sonarr", "radarr", "prowlarr", "jellyfin", "unmanic"] as const
const series = { id: 1, title: "Slate Harbor", year: 2021, tvdbId: 4, tmdbId: 5, monitored: true, seasons: [{ seasonNumber: 1, monitored: false }] }
const good: Record<string, unknown> = { "/api/v3/series": [series], "/api/v3/series/1": series, "/api/v3/movie": [], "/api/v3/qualityprofile": [], "/api/v3/qualitydefinition": [],
  "/api/v3/episode": [{ id: 9, seriesId: 1, seasonNumber: 1, episodeNumber: 1, monitored: false }], "/api/v3/queue": { records: [], totalRecords: 0 }, "/api/v3/command": { id: 3 } }

describe("media MCP: an app that hangs or breaks off is named", () => {
  let mod: any
  const servers: Server[] = []
  let writes: string[] = []
  let arrivals: Array<(app: string, method: string) => void> = []
  /** Resolves once the app has been asked. */
  const asked = (app: string, method = "GET") => new Promise<void>((done) => { arrivals.push((a, m) => { if (a === app && m === method) done() }) })
  let trouble: (app: string, method: string, path: string, res: ServerResponse) => boolean = () => false

  beforeAll(async () => {
    const cred: Record<string, unknown> = {}
    for (const app of APPS) {
      const server = createServer((request, res) => {
        const path = new URL(request.url!, "http://x").pathname
        if (request.method !== "GET") writes.push(`${request.method} ${app} ${path}`)
        for (const arrived of arrivals) arrived(app, request.method!)
        res.setHeader("connection", "close") // no socket is left over for the next test
        if (trouble(app, request.method!, path, res)) return
        res.setHeader("content-type", "application/json")
        res.end(JSON.stringify(good[path] ?? {}))
      })
      await new Promise<void>((done) => { server.listen(0, "127.0.0.1", done) })
      servers.push(server)
      cred[app] = { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, apiKey: "k" }
    }
    const path = join(mkdtempSync(join(tmpdir(), "media-hang-")), "c.json")
    writeFileSync(path, JSON.stringify(cred))
    process.env.SANCTUARY_MEDIA_CREDENTIALS = path
    vi.resetModules()
    // @ts-expect-error - untyped hand-written module deployed verbatim
    mod = await import("../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")
  })
  // The apps are real servers, but the call's time is the test's: it only runs out when a test says so, however slow the machine.
  beforeEach(() => { writes = []; arrivals = []; vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }) })
  afterEach(() => { vi.useRealTimers(); trouble = () => false; for (const server of servers) server.closeAllConnections() })
  afterAll(() => { delete process.env.SANCTUARY_MEDIA_CREDENTIALS; for (const server of servers) server.close() })

  /** Everything the call answered, by the time it had answered once. Its time runs out after `until`, or never. */
  const call = async (fn: (args: any) => Promise<unknown>, args: unknown, until?: Promise<unknown>, ms = 400) => {
    const replies: any[] = []
    let ended: Promise<void> = Promise.resolve()
    const answered = new Promise<void>((done) => { ended = mod.answerCall(fn, args, ms, (result: any) => { replies.push(JSON.parse(result.content[0].text)); done() }) })
    if (until) { await until; await vi.advanceTimersByTimeAsync(ms) }
    await answered
    return { payload: replies[0], replies, ended }
  }
  /** Resolves once that app has been asked. */
  const silent = (app: string, method = "GET", start = "") => { const hangs = asked(app, method); trouble = (a, m, _path, res) => { if (a !== app || m !== method) return false; if (start) res.write(start); return true }; return hangs }
  const cutOff = (app: string, method = "GET", text = '{"records": [{"title": "Sla') => { trouble = (a, m, _path, res) => { if (a !== app || m !== method) return false; res.end(text); return true } }

  it("answers before the Butler stops waiting, whatever a tool's own time is", () => {
    expect(mod.answerBy("media_queue")).toBe(28_500)
    for (const tool of mod.TOOLS) expect(mod.answerBy(tool.name), tool.name).toBeLessThanOrEqual((tool._meta?.["ouro.bot/timeoutMs"] ?? 30_000) - 1_000)
  })

  it.each([["says nothing", ""], ["starts a reply and never ends it", '{"records": [']])("names an app that %s", async (_what, start) => {
    for (const [app, kind] of [["sonarr", "series"], ["radarr", "movie"]]) {
      const { payload } = await call(mod.mediaQueue, { kind }, silent(app!, "GET", start))
      expect(payload).toMatchObject({ error: `${app}_unreachable`, retryable: true })
      expect(payload.message).toMatch(new RegExp(`^${app} did not respond: it was asked`, "u"))
    }
  })

  it("names an app whose reply is incomplete, and one that answers with a web page", async () => {
    cutOff("sonarr")
    expect((await call(mod.mediaQueue, { kind: "series" })).payload).toMatchObject({ error: "sonarr_unreachable", message: "sonarr started to answer and didn't finish: the reply ends after 27 characters", retryable: true })
    cutOff("sonarr", "GET", "<html>Sign in</html>")
    expect((await call(mod.mediaQueue, { kind: "series" })).payload).toMatchObject({ error: "sonarr_bad_reply", retryable: false })
  })

  const monitor = { service_id: 1, season_numbers: [1], monitored: true }
  it("a change whose answer never comes, or comes in half, isn't offered again", async () => {
    const hung = (await call(mod.mediaMonitor, monitor, silent("sonarr", "PUT"))).payload
    expect(hung).toMatchObject({ error: "sonarr_unreachable", retryable: false })
    expect(hung.message).toContain("A change may have been made already")
    cutOff("sonarr", "PUT")
    const half = (await call(mod.mediaMonitor, monitor)).payload
    expect(half).toMatchObject({ error: "sonarr_reply_cut_short", retryable: false })
    expect(half.message).toContain("A change may have been made already")
  })

  it("a change that breaks off with no answer isn't offered again, and one that was refused is", async () => {
    trouble = (_app, method, _path, res) => { if (method !== "PUT") return false; res.destroy(); return true }
    expect((await call(mod.mediaMonitor, monitor)).payload).toMatchObject({ error: "sonarr_no_reply", retryable: false })
    trouble = (_app, method, _path, res) => { if (method !== "PUT") return false; res.statusCode = 429; res.end("{}"); return true }
    expect((await call(mod.mediaMonitor, monitor)).payload).toMatchObject({ error: "sonarr_http_429", retryable: true })
  })

  it("a question that fails after a change was made isn't a reason to make the change again", async () => {
    trouble = (_app, method, path, res) => {
      if (method === "GET" && path === "/api/v3/episode") {
        res.end(JSON.stringify([{ id: 9, seriesId: 1, seasonNumber: 1, episodeNumber: 1, monitored: true, airDateUtc: "2000-01-01T00:00:00Z" }]))
        return true
      }
      if (method !== "POST" || path !== "/api/v3/command") return false
      res.statusCode = 503; res.end("{}"); return true
    }
    const { payload } = await call(async (a) => { await mod.mediaMonitor(a); return mod.mediaSearchNow({ kind: "series", service_id: 1 }) }, { ...monitor, search: false })
    expect(payload).toMatchObject({ error: "sonarr_http_503", retryable: false, message: expect.stringContaining("A change may have been made already") })
  })

  it("starts no change once it has said that nothing was changed, and answers once", async () => {
    let late: ServerResponse | undefined
    trouble = (_app, method, _path, res) => { if (method !== "GET" || late) return false; late = res; return true }
    const { payload, replies, ended } = await call(mod.mediaMonitor, monitor, asked("sonarr"))
    expect(payload).toMatchObject({ error: "sonarr_unreachable", retryable: true })
    late!.end(JSON.stringify(series))
    await ended
    expect(writes).toEqual([])
    expect(replies).toHaveLength(1)
  })

  const slowThen = (ms: number, next: (args: any) => Promise<unknown>) => {
    trouble = (app, _method, _path, res) => { if (app === "sonarr") void vi.advanceTimersByTimeAsync(ms).then(() => res.end("[]")); return true }
    return call(async () => { await mod.mediaEpisodes({ service_id: 1 }); return next({ kind: "movie" }) }, {}, asked("radarr"), 600)
  }
  it("names an app it still waits for, but not one it only just asked", async () => {
    expect((await slowThen(250, mod.mediaQueue)).payload.error).toBe("radarr_unreachable")
    expect((await slowThen(520, mod.mediaQueue)).payload).toMatchObject({ error: "sonarr_slow", retryable: true })
  })

  it("blames no app when none was slow", async () => {
    let idle = (): void => undefined
    const answered = new Promise<void>((done) => { idle = done })
    expect((await call(async () => { await mod.mediaEpisodes({ service_id: 1 }); idle(); return new Promise(() => undefined) }, {}, answered)).payload).toMatchObject({ error: "took_too_long", retryable: false })
  })

  it("an empty reply isn't an empty queue", async () => {
    cutOff("sonarr", "GET", "")
    expect((await call(mod.mediaQueue, { kind: "series" })).payload).toMatchObject({ error: "sonarr_unreachable", message: "sonarr started to answer and didn't finish: the reply is empty" })
  })

  it("reading the audio rule changes nothing, though Unmanic takes its questions as POSTs", async () => {
    trouble = (app, method, path, res) => {
      if (app === "sonarr") { res.destroy(); return true }
      if (app !== "unmanic") return false
      const libraries = [{ id: 1, name: "TV", path: "/library/tv" }]
      res.end(JSON.stringify(path.endsWith("/flow/types") ? { results: [] } : path.endsWith("/settings/libraries") ? { libraries } : path.endsWith("/library/read") ? { plugins: { enabled_plugins: [] } } : { results: [], recordsTotal: 0, success: method === "POST" }))
      return true
    }
    const { payload } = await call(mod.mediaAudioRule, { action: "read" })
    expect(payload).toMatchObject({ error: "sonarr_unreachable", retryable: true })
  })
})
