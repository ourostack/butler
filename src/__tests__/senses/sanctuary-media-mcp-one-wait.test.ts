// A person asks about a title while one service says nothing (#450). The answer waits for that service once, comes before
// the Butler stops waiting for the tool, says which service it was, and never tells them to request the title over it.
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) })
const show = { id: 1, title: "Slate Harbor", year: 2021, tmdbId: 1001, tvdbId: 2001, path: "/media/tv/Slate Harbor", monitored: true, seasons: [], statistics: { episodeFileCount: 0, episodeCount: 3, sizeOnDisk: 0 } }
const film = { id: 7, title: "Red Barn", year: 2019, tmdbId: 3007, path: "/media/movies/Red Barn", monitored: true, isAvailable: true, hasFile: true, sizeOnDisk: 700 }

describe("media MCP: one answer waits for each service once (#450)", () => {
  let mod: any
  let hangs: (host: string, path: string, asked: URLSearchParams) => boolean
  let shows: any[]
  let onJellyfin: any[]
  let found: any[] // what Jellyseerr's search gives
  let requested: number | null
  let asked: string[]

  beforeEach(async () => {
    hangs = () => false; shows = [show]; onJellyfin = []; found = []; requested = null; asked = []
    const path = join(mkdtempSync(join(tmpdir(), "media-one-wait-")), "c.json")
    const service = (name: string) => ({ url: `http://${name}`, apiKey: "k" })
    writeFileSync(path, JSON.stringify(Object.fromEntries(["jellyseerr", "sonarr", "radarr", "prowlarr", "jellyfin"].map((name) => [name, service(name)]))))
    process.env.SANCTUARY_MEDIA_CREDENTIALS = path
    vi.useFakeTimers()
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const stop = new AbortController()
      setTimeout(() => stop.abort(new DOMException("late", "TimeoutError")), ms)
      return stop.signal
    })
    vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
      const { host, pathname, searchParams } = new URL(url), at = pathname.replace(/^\/api\/v\d/u, "")
      asked.push(`${host} ${at}`)
      if (hangs(host, at, searchParams)) return new Promise((_, no) => { init.signal.addEventListener("abort", () => no(init.signal.reason)) })
      if (host === "jellyfin") {
        if (at !== "/Items") return json([])
        const words = (searchParams.get("searchTerm") ?? "").toLowerCase()
        return json({ Items: onJellyfin.filter((j) => (searchParams.has("Ids") ? j.Id === searchParams.get("Ids") : j.Name.toLowerCase().includes(words))) })
      }
      if (host === "jellyseerr") {
        if (at === "/search") return json({ results: found })
        const known = found.find((r) => at === `/${r.mediaType}/${r.id}`)
        return known ? json({ ...known, mediaInfo: requested === known.id ? { tmdbId: known.id, requests: [{ id: 11, status: 2 }] } : undefined }) : json({}, 404)
      }
      if (at === "/indexer") return json([{ id: 1, name: "Idx", enable: true }])
      if (at === "/applications") return json([{ name: "Sonarr", syncLevel: "fullSync" }])
      if (at === "/queue") return json({ records: [], totalRecords: 0 })
      if (at === "/series") return json(shows)
      if (at === "/movie") return json([film])
      if (at === "/series/1") return json(show)
      if (at === "/movie/7") return json(film)
      return json([])
    })
    vi.resetModules()
    // @ts-expect-error - untyped hand-written module deployed verbatim
    mod = await import("../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")
  })
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); delete process.env.SANCTUARY_MEDIA_CREDENTIALS })

  const timed = async (ask: () => Promise<any>) => {
    const began = Date.now()
    let took = Infinity
    const answer = ask().then((x) => { took = Date.now() - began; return x })
    await vi.advanceTimersByTimeAsync(200_000)
    return { answer: await answer, took, text: JSON.stringify(await answer) }
  }
  const TOOLS: Array<[string, (title: string, more?: object) => Promise<any>]> = [
    ["search", (query, more = {}) => mod.mediaSearch({ query, ...more })],
    ["status", (title, more = {}) => mod.mediaRequestStatus({ title, ...more })],
    ["play", (title, more = {}) => mod.mediaPlayOrResolve({ title, ...more })],
  ]
  const TELLS_TO_REQUEST = /"next":"media_request"|media_request asks|submit it with media_request|never_requested/u
  const only = (app: string) => (host: string) => host === app

  describe.each(TOOLS)("%s", (_name, ask) => {
    it.each([["jellyseerr"], ["sonarr"], ["jellyfin"]])("waits once for %s when it says nothing", async (app) => {
      hangs = only(app)
      for (const [title, more] of [["Copper Lane", {}], ["Copper Lane", { kind: "series" }], ["Copper Lane 2019", {}]] as const) {
        const { took, text } = await timed(() => ask(title, more))
        expect(took, title).toBeLessThan(12_000)
        expect(text.toLowerCase(), title).toContain(`${app} did`)
        expect(text, title).not.toMatch(TELLS_TO_REQUEST)
      }
    })

    it("still answers in time when everything is silent", async () => {
      hangs = () => true
      expect((await timed(() => ask("Copper Lane").catch((e) => e.message))).took).toBeLessThan(28_000)
    })

    it("still names what the others have when Sonarr is slow over only its list", async () => {
      hangs = (host, at) => host === "sonarr" && at === "/series"
      const { answer, took, text } = await timed(() => ask("Red Barn"))
      expect(took).toBeLessThan(28_000)
      expect(text).toContain("Red Barn")
      if ("playable" in answer) expect(answer.playable).toBe(true)
      expect(text).not.toMatch(TELLS_TO_REQUEST)
    })

    it("waits once for Jellyfin's whole list, and its other answers still count", async () => {
      hangs = (host, at, q) => host === "jellyfin" && at === "/Items" && !q.has("searchTerm") && !q.has("Ids")
      onJellyfin = [{ Id: "j1", Type: "Movie", Name: "Tin Orchard", ProductionYear: 2001, ProviderIds: { Tmdb: "4100" }, Path: "/media/Tin Orchard.mkv", MediaSources: [{ Size: 5 }] }]
      found = [{ id: 4000, mediaType: "movie", title: "Kite Wars: The Long Wind", releaseDate: "2024-05-01" }]
      requested = 4000
      expect((await timed(() => ask("Kite Wars"))).took).toBeLessThan(8000)
      const { answer, text } = await timed(() => ask("Tin Orchard"))
      expect(text).toContain("Tin Orchard")
      if ("playable" in answer) expect(answer.playable).toBe(true)
    })
  })

  it("a service that is slow over one question is still asked the others, and not that one again", async () => {
    hangs = (host, at) => host === "sonarr" && at === "/series/1"
    const { answer } = await timed(() => mod.mediaRequestStatus({ title: "Slate Harbor" }))
    expect(answer.request).toMatchObject({ kind: "series", sonarr_id: 1, shelf_state: "unknown_library_unreadable" })
    expect(asked.filter((x) => x === "sonarr /series/1")).toHaveLength(1)
    expect(asked).toContain("sonarr /health")
  })

  it("a title Sonarr couldn't be asked about isn't called stuck, or never found", async () => {
    hangs = (host, at) => host === "sonarr" && at === "/series/1"
    const { answer, text } = await timed(() => mod.mediaRequestStatus({ title: "Slate Harbor" }))
    expect(answer.diagnosis).toMatchObject({ stuck_stage: null, stuck_reason: "library_unreadable", summary: expect.stringContaining("Sonarr couldn't be read") })
    expect(text).not.toContain("nothing has ever been grabbed")
  })

  it("a Prowlarr that says nothing isn't said to have no indexers", async () => {
    hangs = only("prowlarr")
    const { answer, took } = await timed(() => mod.mediaRequestStatus({ title: "Slate Harbor" }))
    expect(took).toBeLessThan(12_000)
    expect(answer.chain).toMatchObject({ healthy: false, problems: [{ service: "prowlarr", message: expect.stringContaining("did not respond") }] })
  })

  it("a title nobody has can still be requested when everything answers", async () => {
    expect(await mod.mediaPlayOrResolve({ title: "Copper Lane" })).toMatchObject({ playable: false, next: "media_request" })
  })
})
