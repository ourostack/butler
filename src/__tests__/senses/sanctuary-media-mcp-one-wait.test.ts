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
  let takes: (host: string, path: string) => number
  let breaks: (host: string, path: string) => boolean
  let pages: Record<string, unknown> // what a service's page gives, by "host /path"
  let shows: any[]
  let onJellyfin: any[]
  let found: any[] // what Jellyseerr's search gives
  let requested: number | null
  let asked: string[]

  beforeEach(async () => {
    hangs = () => false; takes = () => 0; breaks = () => false; pages = {}; shows = [show]; onJellyfin = []; found = []; requested = null; asked = []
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
      asked.push(`${init.method === "POST" ? "POST " : ""}${host} ${at}`)
      if (hangs(host, at, searchParams)) return new Promise((_, no) => { init.signal.addEventListener("abort", () => no(init.signal.reason)) })
      const ms = takes(host, at)
      if (ms) await new Promise<void>((done, no) => { setTimeout(done, ms); init.signal.addEventListener("abort", () => no(init.signal.reason)) })
      if (breaks(host, at)) return json({}, 500)
      if (`${host} ${at}` in pages) return json(pages[`${host} ${at}`])
      if (host === "jellyfin") {
        if (at !== "/Items") return json([])
        const words = (searchParams.get("searchTerm") ?? "").toLowerCase()
        return json({ Items: onJellyfin.filter((j) => (searchParams.has("ParentId") ? j.ParentId === searchParams.get("ParentId") : searchParams.has("Ids") ? j.Id === searchParams.get("Ids") : j.Name.toLowerCase().includes(words))) })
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
    await vi.advanceTimersByTimeAsync(400_000)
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
        expect(took, title).toBeLessThan(21_000)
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
    expect(took).toBeLessThan(28_000)
    expect(answer.chain).toMatchObject({ healthy: null, problems: [{ service: "prowlarr", message: expect.stringContaining("did not respond") }] })
  })

  const fix = (more = {}) => mod.mediaDiagnoseAndFix({ title: "Slate Harbor", kind: "series", action: "rescan", ...more })
  const searches = () => asked.filter((x) => x.startsWith("POST "))
  describe("wanted episodes that have not aired (#419)", () => {
    const episode = { id: 101, seasonNumber: 1, episodeNumber: 1, monitored: true, hasFile: false, airDateUtc: "2099-02-20T20:00:00Z" }

    it.each([undefined, "rescan"])("reports the first air date and changes nothing for action %s", async (action) => {
      pages["sonarr /episode"] = [episode]
      const status = await mod.mediaRequestStatus({ title: "Slate Harbor", kind: "series" }, { language: false })
      expect(status.diagnosis).toMatchObject({ stuck_reason: "not_out_yet", likely_fix: null, human_action_required: false })
      expect(status.diagnosis.summary).toContain("it starts on 2099-02-20")
      expect(status.diagnosis.summary).not.toContain("fresh search")
      const { answer } = await timed(() => fix({ action }))
      expect(answer).toMatchObject({ result: "not_out_yet", not_out_yet: { air_date: "2099-02-20" } })
      expect(searches()).toEqual([])
    })

    it("says when Sonarr does not know the premiere date", async () => {
      pages["sonarr /series/1"] = { ...show, status: "upcoming" }
      pages["sonarr /episode"] = [{ ...episode, airDateUtc: undefined }]
      const { answer } = await timed(() => fix({ action: undefined }))
      expect(answer).toMatchObject({ result: "not_out_yet", not_out_yet: { air_date: null } })
      expect(answer.message).toContain("Sonarr has no air date")
      expect(searches()).toEqual([])
    })

    it("still searches for an aired missing episode beside future episodes and extras", async () => {
      pages["sonarr /episode"] = [
        episode,
        { ...episode, id: 102, episodeNumber: 2, airDateUtc: "2000-01-01T20:00:00Z" },
        { ...episode, id: 1, seasonNumber: 0, airDateUtc: "2099-01-01T20:00:00Z" },
      ]
      const { answer } = await timed(() => fix())
      expect(answer.result).not.toBe("not_out_yet")
      expect(searches()).toContain("POST sonarr /command")
    })

    it.each([["show", "2000-01-01T20:00:00Z"], ["show", "2099-02-20T20:00:00Z"], ["episodes", "2000-01-01T20:00:00Z"]])("does not offer or start a fresh search when the %s is not monitored (airing %s)", async (off, airDateUtc) => {
      pages["sonarr /series/1"] = { ...show, monitored: off !== "show" }
      pages["sonarr /episode"] = [{ ...episode, monitored: off !== "episodes", airDateUtc }]
      const { answer } = await timed(() => fix({ action: undefined }))
      expect(answer).toMatchObject({ result: "not_monitored", before: { diagnosis: { stuck_reason: "not_monitored" } } })
      expect(answer.message).toContain("Nothing is wanted in Sonarr")
      expect(answer.message).not.toContain("fresh search")
      expect(searches()).toEqual([])
    })

    it("does not search when Sonarr cannot read the episode dates", async () => {
      breaks = (host, at) => host === "sonarr" && at === "/episode"
      const { answer } = await timed(() => fix())
      expect(answer).toMatchObject({ result: "library_unreadable" })
      expect(answer.message).toContain("Sonarr couldn't say")
      expect(searches()).toEqual([])
    })

    it("explicitly enables monitoring without searching for future episodes", async () => {
      pages["sonarr /series/1"] = { ...show, monitored: false }
      pages["sonarr /episode"] = [episode]
      const { answer } = await timed(() => fix({ action: "enable_monitoring" }))
      expect(answer).toMatchObject({ result: "not_out_yet", not_out_yet: { air_date: "2099-02-20" } })
      expect(searches()).toEqual([])
    })
  })
  const OUTAGE = /Nothing can download|not syncing|zero indexers|currently failing|DOWN/u

  it.each([false, true])("reports switched-off indexers even when the status page is unread: %s", async (statusUnread) => {
    pages = { "prowlarr /indexer": [{ id: 1, name: "One", enable: false }, { id: 2, name: "Two", enable: false }] }
    breaks = (host, at) => statusUnread && host === "prowlarr" && at === "/indexerstatus"
    const message = "Prowlarr has indexers, but all are switched off. Searches will find nothing until one is switched on."
    const { answer } = await timed(() => mod.mediaChainHealth())
    expect(answer).toMatchObject({
      healthy: false,
      indexers: { total: 2, enabled: 0, failing: statusUnread ? null : [], ok: statusUnread ? null : [] },
      problems: [{ service: "prowlarr", message }],
      summary: expect.stringContaining(message),
    })
    if (statusUnread) expect(answer.not_known).toEqual([expect.stringContaining("which indexers are failing")])
    expect((await timed(() => mod.mediaRequestStatus({ title: "Slate Harbor" }))).answer.diagnosis)
      .toMatchObject({ stuck_reason: "acquisition_chain_down", summary: expect.stringContaining(message) })
    expect((await timed(() => fix())).answer.result).toBe("rejected_fix_unsafe")
    expect(searches()).toEqual([])
  })

  it.each([
    ["some fail", [{ id: 1, name: "One", enable: true }, { id: 2, name: "Two", enable: true }], [{ indexerId: 1 }], true, "1 of 2 enabled indexers responding, failing: One"],
    ["all enabled fail", [{ id: 1, name: "One", enable: true }, { id: 2, name: "Two", enable: false }], [{ indexerId: 1 }], false, "Every enabled indexer is currently failing. Searches will return nothing."],
    ["none configured", [], [], false, "Prowlarr has zero indexers configured. Nothing can ever be found or downloaded until indexers are added."],
  ])("keeps the distinct answer when %s", async (_case, indexers, status, healthy, message) => {
    pages = { "prowlarr /indexer": indexers, "prowlarr /indexerstatus": status }
    expect((await timed(() => mod.mediaChainHealth())).answer).toMatchObject({ healthy, summary: expect.stringContaining(message) })
  })

  describe.each(["jellyseerr", "sonarr", "radarr", "prowlarr", "jellyfin"])("%s takes 3.5 seconds over everything", (app) => {
    it.each(TOOLS)("%s answers as if it were fast", async (_name, ask) => {
      onJellyfin = [{ Id: "j7", Type: "Movie", Name: "Red Barn", ProductionYear: 2019, ProviderIds: { Tmdb: "3007" } }]
      for (const title of ["Slate Harbor", "Red Barn", "Copper Lane"]) {
        const fast = await timed(() => ask(title))
        takes = (host) => (host === app ? 3500 : 0)
        const slow = await timed(() => ask(title))
        takes = () => 0
        expect(slow.took, title).toBeLessThan(28_000)
        expect(slow.text, title).toBe(fast.text)
      }
    })
  })

  describe("what Prowlarr didn't say isn't an outage", () => {
    const PAGES = ["/indexer", "/indexerstatus", "/applications", "/health"]
    const cases: Array<[string, () => void]> = [
      ["slow", () => { takes = (host) => (host === "prowlarr" ? 3500 : 0) }],
      ["silent", () => { hangs = only("prowlarr") }],
      ["refusing", () => { breaks = only("prowlarr") }],
      ...PAGES.flatMap((page): Array<[string, () => void]> => [
        [`silent over ${page}`, () => { hangs = (host, at) => host === "prowlarr" && at === page }],
        [`refusing ${page}`, () => { breaks = (host, at) => host === "prowlarr" && at === page }],
      ]),
    ]
    it.each(cases)("when it is %s", async (_name, arrange) => {
      arrange()
      const { answer, text, took } = await timed(() => mod.mediaRequestStatus({ title: "Slate Harbor" }))
      expect(took).toBeLessThan(28_000)
      expect(text).not.toMatch(OUTAGE)
      expect(answer.diagnosis.human_action_required).toBe(false)
      if (answer.chain.healthy === null) expect(answer.diagnosis.summary).toContain("Prowlarr couldn't be asked")
      expect((await timed(() => mod.mediaChainHealth())).text).not.toMatch(OUTAGE)
      expect((await timed(() => fix())).answer.result).toBe("queued_for_search")
      expect(searches()).toEqual(["POST sonarr /command"])
    })

    it.each([
      ["/indexer", { total: null, enabled: null, failing: null, ok: null }],
      ["/indexerstatus", { total: 1, enabled: 1, failing: null, ok: null }],
      ["/applications", { total: 1, enabled: 1, failing: [], ok: ["Idx"] }],
    ])("and what %s would have said isn't counted as none (#485)", async (page, indexers) => {
      breaks = (host, at) => host === "prowlarr" && at === page
      const app_sync = page === "/applications" ? null : [{ name: "Sonarr", sync: "fullSync" }]
      expect((await timed(() => mod.mediaChainHealth())).answer).toMatchObject({ healthy: null, indexers, app_sync })
      expect((await timed(() => mod.mediaRequestStatus({ title: "Slate Harbor" }))).answer.chain).toMatchObject({ healthy: null, indexers, apps: app_sync })
    })

    it("and each page that wasn't read is named, whatever became of the others (#485)", async () => {
      const said: Record<string, RegExp> = { "/indexer": /which indexers there are and whether they work/u, "/indexerstatus": /which indexers are failing/u, "/applications": /connected to Sonarr and Radarr/u, "/health": /its own warnings/u }
      const none = { "/indexer": [], "/applications": [] } as Record<string, unknown[]>
      for (let which = 1; which < 16; which++) {
        const unread = PAGES.filter((_, i) => which & (1 << i))
        breaks = (host, at) => host === "prowlarr" && unread.includes(at)
        for (const { not_known } of [(await timed(() => mod.mediaChainHealth())).answer, (await timed(() => mod.mediaRequestStatus({ title: "Slate Harbor" }))).answer.chain]) {
          for (const page of PAGES) expect(said[page].test(not_known.join(" ")), `${unread} unread, ${page}`).toBe(unread.includes(page))
        }
      }
      // What did answer is still said, an outage included.
      for (const [read, failed, outage] of [["/applications", "/indexer", "not syncing"], ["/indexer", "/applications", "zero indexers"]]) {
        pages = { [`prowlarr ${read}`]: none[read] }; breaks = (host, at) => host === "prowlarr" && at === failed
        expect((await timed(() => mod.mediaChainHealth())).answer).toMatchObject({ healthy: false, summary: expect.stringContaining(outage) })
      }
      pages = { "prowlarr /indexerstatus": null }; breaks = () => false
      expect((await timed(() => mod.mediaChainHealth())).answer).toMatchObject({ healthy: null, indexers: { failing: null, ok: null } })
    }, 60_000)

    it.each([
      ["no indexers", { "prowlarr /indexer": [] }, "zero indexers"],
      ["every indexer failing", { "prowlarr /indexerstatus": [{ indexerId: 1 }] }, "currently failing"],
      ["no apps connected", { "prowlarr /applications": [] }, "not syncing"],
    ])("and %s still is one", async (_name, given, said) => {
      pages = given
      const { answer } = await timed(() => mod.mediaRequestStatus({ title: "Slate Harbor" }))
      expect(answer.diagnosis).toMatchObject({ stuck_reason: "acquisition_chain_down", human_action_required: true, summary: expect.stringContaining(said) })
      expect((await timed(() => fix())).answer.result).toBe("rejected_fix_unsafe")
      expect(searches()).toEqual([])
    })
  })

  it.each([["healthy", "answers"], ["healthy", "breaks"], ["none", "answers"], ["none", "breaks"], ["none", "hangs"]])("with indexers %s and a show's page that %s, a fix searches only when a search can find something", async (indexers, page) => {
    if (indexers === "none") pages = { "prowlarr /indexer": [] }
    const theirs = (host: string, at: string) => host === "sonarr" && at === "/series/1"
    if (page === "breaks") breaks = theirs
    if (page === "hangs") hangs = theirs
    pages["jellyseerr /request/11"] = { id: 11, status: 2, type: "tv", media: { tmdbId: 1001, tvdbId: 2001, externalServiceId: 1 } }
    const { answer } = await timed(() => fix({ title: undefined, request_id: "jellyseerr:11" }).catch((e: Error) => ({ result: e.message })))
    if (indexers === "none") {
      expect(answer.result).toBe("rejected_fix_unsafe")
      expect(searches()).toEqual([])
    } else if (page !== "answers") {
      expect(answer.result).toBe("library_unreadable")
      expect(searches()).toEqual([])
    } else expect(searches()).toEqual(["POST sonarr /command"])
  })

  it("a list that takes 16 seconds is still used", async () => {
    takes = (host, at) => (host === "sonarr" && at === "/series" ? 16_000 : 0)
    expect((await timed(() => mod.mediaSearch({ query: "Slate Harbor" }))).answer.library_matches).toMatchObject([{ title: "Slate Harbor" }])
    expect((await timed(() => fix())).answer.result).toBe("queued_for_search")
    takes = () => 0
    hangs = (host, at) => host === "sonarr" && at === "/series"
    const { answer, text } = await timed(() => fix())
    expect(text).toMatch(/sonarr did/iu)
    expect(answer.next ?? null).toBeNull()
  })

  it("browsing waits for a slow Jellyseerr, and names a silent one", async () => {
    pages = { "jellyseerr /discover/movies": { results: [{ id: 3007, title: "Red Barn", releaseDate: "2019-01-01" }], totalPages: 1 } }
    takes = (_host, at) => (at === "/discover/movies" ? 16_000 : 0)
    expect((await timed(() => mod.mediaSearch({ kind: "movie", genres: ["Drama"] }))).answer.items).toMatchObject([{ title: "Red Barn", on_shelf: true }])
    hangs = only("jellyseerr")
    expect((await timed(() => mod.mediaSearch({ kind: "movie", genres: ["Drama"] }).catch((e: Error) => e.message))).text).toContain("jellyseerr did not respond")
  })

  describe.each(TOOLS.slice(0, 2))("%s of a title only the lookup knows", (_name, ask) => {
    const lookup = (host: string, at: string) => host === "sonarr" && at === "/series/lookup"
    it("offers it when the lookup is slow", async () => {
      pages = { "sonarr /series/lookup": [{ title: "Copper Lane", year: 2020, tvdbId: 9001 }] }
      takes = (host, at) => (lookup(host, at) ? 17_000 : 0)
      const { answer, took } = await timed(() => ask("Copper Lane"))
      expect(answer.lookup_candidates).toMatchObject([{ title: "Copper Lane" }])
      expect(took).toBeLessThan(28_000)
    })
    it.each([["silent", () => { hangs = lookup }], ["broken", () => { breaks = lookup }]] as Array<[string, () => void]>)("says so when the lookup is %s", async (_state, arrange) => {
      arrange()
      const { text } = await timed(() => ask("Copper Lane"))
      expect(text).toContain("Sonarr couldn't look for titles")
      expect(text).not.toMatch(TELLS_TO_REQUEST)
      expect(text.toLowerCase()).not.toContain("submit it with media_request")
      expect(text).not.toContain("No matches for these filters")
    })
  })

  it("still warns about the language when Jellyfin's whole list takes longer than the first look allows", async () => {
    onJellyfin = [{ Id: "j7", Type: "Movie", Name: "La Grange", ProductionYear: 2019, ProviderIds: { Tmdb: "3007" }, Path: "/m/barn.mkv",
      MediaSources: [{ Path: "/m/barn.mkv", DefaultAudioStreamIndex: 1, DefaultSubtitleStreamIndex: -1, MediaStreams: [{ Type: "Audio", Index: 1, Language: "eng" }, { Type: "Audio", Index: 2, Language: "fra" }] }] }]
    const slowList = globalThis.fetch as any
    pages = { "jellyfin /Users": [{ Id: "u1", Name: "Alex" }], "radarr /movie/7": { ...film, originalLanguage: { name: "French" }, movieFile: { relativePath: "barn.mkv" } }, "jellyfin /Users/u1/Items": { Items: onJellyfin } }
    vi.stubGlobal("fetch", async (url: string, init: any) => {
      const u = new URL(url)
      if (u.host === "jellyfin" && u.pathname === "/Items" && !u.searchParams.has("searchTerm") && !u.searchParams.has("Ids")) await new Promise<void>((done, no) => { setTimeout(done, 6500); init.signal.addEventListener("abort", () => no(init.signal.reason)) })
      return slowList(url, init)
    })
    for (const ask of [TOOLS[1]![1], TOOLS[2]![1]]) {
      const { text, took } = await timed(() => ask("Red Barn"))
      expect(text).not.toContain("did not respond")
      expect(text).toMatch(/French/u)
      expect(took).toBeLessThan(28_000)
    }
    // And when Radarr takes 5 seconds a reply.
    vi.stubGlobal("fetch", slowList)
    takes = (host) => (host === "radarr" ? 5000 : 0)
    for (const [, ask] of TOOLS) expect((await timed(() => ask("Red Barn"))).text).toMatch(/French/u)
  }, 60_000)

  it.each([["series", "Slate Harbor", "sonarr", "/history/series"], ["movie", "Tin Orchard", "radarr", "/history/movie"]])("never says a %s was never grabbed when its history wasn't read", async (kind, title, app, path) => {
    pages = { "radarr /movie": [{ ...film, title: "Tin Orchard", hasFile: false }], "radarr /movie/7": { ...film, title: "Tin Orchard", hasFile: false } }
    const status = async () => (await timed(() => mod.mediaRequestStatus({ title, kind }))).answer
    const its = (host: string, at: string) => host === app && at === path
    expect((await status()).diagnosis.summary).toContain("nothing has ever been grabbed")
    pages[`${app} ${path}`] = [{ eventType: "grabbed", sourceTitle: "A.Release", date: "2024-01-01" }]
    expect((await status()).diagnosis.summary).toContain("It was grabbed (A.Release)")
    for (const arrange of [() => { hangs = its }, () => { hangs = () => false; breaks = its }]) {
      arrange()
      const answer = await status()
      expect(answer.search.grab_attempts).toBeNull()
      expect(answer.diagnosis).toMatchObject({ stuck_reason: "history_unreadable", summary: expect.stringContaining("history couldn't be read") })
    }
  })

  it.each([["sonarr", "silent"], ["sonarr", "refusing"], ["radarr", "silent"], ["radarr", "refusing"]])("browsing with %s %s doesn't say a title isn't on the shelf", async (app, how) => {
    if (how === "silent") hangs = only(app)
    else breaks = only(app)
    pages = { "jellyseerr /discover/movies": { results: [{ id: 3007, title: "Red Barn", releaseDate: "2019-01-01" }], totalPages: 1 }, "jellyseerr /discover/tv": { results: [{ id: 1001, name: "Slate Harbor", firstAirDate: "2021-01-01" }], totalPages: 1 } }
    const browse = async (more = {}) => (await timed(() => mod.mediaSearch({ genres: ["Drama"], ...more }))).answer
    const [theirs, other] = app === "sonarr" ? ["Slate Harbor", "Red Barn"] : ["Red Barn", "Slate Harbor"]
    const { items, notes } = await browse()
    expect(items.find((i: any) => i.title === theirs)).toMatchObject({ on_shelf: null, shelf_state: "unknown_library_unreadable" })
    expect(items.find((i: any) => i.title === other).on_shelf).toBe(other === "Red Barn")
    expect(notes.join()).toContain(app)
    const alone = await browse({ kind: app === "sonarr" ? "series" : "movie", on_shelf: true })
    expect(alone.notes.join()).toContain(app)
    expect(alone.note).not.toContain("No matches for these filters")
  })

  // A slow service isn't a silent one: however long each reply takes, up to what a fix can wait for, the answer is the same.
  describe.each([["sonarr", "Slate Harbor", "series"], ["radarr", "Red Barn", "movie"]])("%s answers slowly", (app, title, kind) => {
    const page = app === "sonarr" ? "/series" : "/movie"
    // Which language it starts in has a limit of its own, 8 seconds, and says so when that runs out.
    const but = (text: string) => ({ ...JSON.parse(text), before_saying_ready: undefined })
    const slowly = (ms: number, at?: string) => { takes = (host, path) => (host === app && (!at || at === path) ? ms : 0) }
    it.each(TOOLS)("%s says the same at 9 seconds a reply", async (_name, ask) => {
      const fast = (await timed(() => ask(title, { kind }))).text
      slowly(9000)
      expect(but((await timed(() => ask(title, { kind }))).text)).toEqual(but(fast))
    })
    it.each(TOOLS)("%s says the same when its list takes 22 seconds", async (_name, ask) => {
      const fast = (await timed(() => ask(title))).text
      slowly(22_000, page)
      expect(but((await timed(() => ask(title))).text)).toEqual(but(fast))
    })
    it.each(TOOLS)("%s says the same when only its status page is silent", async (_name, ask) => {
      const fast = (await timed(() => ask(title))).text
      slowly(9000)
      hangs = (host, at) => host === app && at === "/system/status"
      expect(but((await timed(() => ask(title))).text)).toEqual(but(fast))
    })
    it("a fix still searches at 20 seconds a reply, before the Butler stops waiting", async () => {
      if (kind === "movie") pages = { "radarr /movie": [{ ...film, hasFile: false }], "radarr /movie/7": { ...film, hasFile: false } }
      slowly(20_000)
      const { answer, took } = await timed(() => fix({ title, kind }))
      expect(answer.result).toBe("queued_for_search")
      expect(answer.after.diagnosis.stuck_reason).not.toBe("library_unreadable")
      expect(searches()).toEqual([`POST ${app} /command`])
      expect(took).toBeLessThan(mod.answerBy("media_diagnose_and_fix"))
    })
  })

  it.each([["prowlarr", () => true, 45_000], ["radarr", () => true, 45_000], ["sonarr", (at: string) => at === "/history/series", 45_000]] as Array<[string, (at: string) => boolean, number]>)("a fix waits once for what is silent before and after it (%s)", async (app, over, wait) => {
    hangs = (host, at) => host === app && over(at)
    const { answer, took } = await timed(() => fix())
    expect(answer.result).toBe("queued_for_search")
    expect(took).toBeLessThan(wait + 12_000 + 2000)
  })

  it.each([["tv", "Sonarr"], ["movie", "Radarr"]])("a %s whose number %s no longer knows isn't said to be unread", async (type, app) => {
    const was = globalThis.fetch as any
    pages["jellyseerr /request/11"] = { id: 11, status: 2, type, media: type === "tv" ? { tmdbId: 1001, tvdbId: 2001, externalServiceId: 5 } : { tmdbId: 3007, externalServiceId: 5 } }
    shows = []
    vi.stubGlobal("fetch", async (url: string, init: any) => (/\/(?:series|movie)\/5$/u.test(new URL(url).pathname) ? json({ message: "NotFound" }, 404) : was(url, init)))
    const { answer, text } = await timed(() => mod.mediaRequestStatus({ request_id: "jellyseerr:11" }))
    expect(answer.diagnosis.stuck_reason).not.toBe("library_unreadable")
    expect(text).not.toContain(`${app} couldn't be read`)
  })

  it("a fix never searches for a film while Radarr can't say whether it's out", async () => {
    const early = { ...film, hasFile: false, isAvailable: false, digitalRelease: "2099-01-01" }
    pages = { "radarr /movie": [early], "radarr /movie/7": early }
    const pagesHang = (host: string, at: string) => host === "radarr" && ["/history/movie", "/health"].includes(at)
    hangs = pagesHang
    expect((await timed(() => fix({ title: "Red Barn", kind: "movie" }))).answer.result).toBe("not_out_yet")
    let reads = 0
    hangs = (host, at) => pagesHang(host, at) || (host === "radarr" && at === "/movie/7" && (reads += 1) > 1)
    expect((await timed(() => fix({ title: "Red Barn", kind: "movie" }))).answer).toMatchObject({ result: "library_unreadable", message: expect.stringContaining("Nothing was changed") })
    expect(searches()).toEqual([])
  })

  // A fix that does less than it could helps nobody, so there a slow page gets all its time.
  it.each<[string, string, (at: string) => boolean, Record<string, number>]>([
    ["movie", "Red Barn", (at) => at === "/health", { "/movie/7": 12_000 }],
    ["movie", "Red Barn", (at) => at === "/history/movie", { "/movie/7": 12_000, "/movie": 12_000, "/health": 12_000, "/queue": 12_000, "/command": 12_000 }],
    ["movie", "Red Barn", () => false, { "/history/movie": 30_000, "/movie/7": 11_000 }],
    ["movie", "Red Barn", () => false, { "/movie": 30_000 }],
    ["series", "Slate Harbor", () => false, { "/series": 25_000 }],
  ])("a fix of a %s (%s) still searches when a page hangs or is slow", async (kind, title, over, slow) => {
    const app = kind === "movie" ? "radarr" : "sonarr", missing = { ...film, hasFile: false }
    pages = { "radarr /movie": [missing], "radarr /movie/7": missing }
    hangs = (host, at) => host === app && over(at)
    takes = (host, at) => (host === app ? slow[at] ?? 0 : 0)
    const { answer, took } = await timed(() => fix({ title, kind }))
    expect(answer.result).toBe("queued_for_search")
    expect(searches()).toEqual([`POST ${app} /command`])
    expect(took).toBeLessThan(mod.answerBy("media_diagnose_and_fix"))
  })

  it.each([["movie", 3007, "Rote Scheune"], ["series", 1001, "Le Marais"]])("a fix of a %s by its number and another name waits once for a silent Jellyseerr", async (kind, tmdb_id, title) => {
    hangs = only("jellyseerr")
    const { answer, took } = await timed(() => fix({ title, tmdb_id, kind }))
    expect(answer.result).toBe("which_title")
    expect(searches()).toEqual([])
    expect(took).toBeLessThan(47_000)
  })

  it("two slow pages don't make a service count as silent", async () => {
    hangs = (host, at) => host === "sonarr" && at === "/series"
    takes = (host, at) => (host === "sonarr" && at === "/series/lookup" ? 9500 : 0)
    pages = { "sonarr /series/lookup": [{ title: "Copper Lane", year: 2020, tvdbId: 9002 }] }
    expect((await timed(() => mod.mediaSearch({ query: "Copper Lane" }))).text).toContain("9002")
  })

  it.each(["jellyseerr", "sonarr", "radarr", "prowlarr", "jellyfin"])("still waits only once for %s when the others take a second and a half a reply", async (app) => {
    hangs = only(app)
    takes = () => 1500
    for (const [name, ask] of TOOLS) for (const title of ["Slate Harbor", "Copper Lane"]) { const { took } = await timed(() => ask(title)); expect(took, title).toBeLessThan(33_000) }
  }, 60_000)

  it.each([["sonarr", "Sonarr"], ["radarr", "Radarr"], ["prowlarr", "Prowlarr"]])("the chain isn't called healthy while %s's own health page is silent", async (app, name) => {
    hangs = (host, at) => host === app && at === "/health"
    const { answer, took } = await timed(() => mod.mediaChainHealth())
    expect(answer).toMatchObject({ healthy: null, not_known: [expect.stringContaining(`${name} couldn't be asked`)], summary: expect.stringContaining(name) })
    expect(took).toBeLessThan(32_000)
    hangs = () => false
    expect((await timed(() => mod.mediaChainHealth())).answer.healthy).toBe(true)
  })

  it.each(["sonarr", "radarr", "prowlarr"])("the chain is healthy when %s is there but slow, and a silent one is waited for once", async (app) => {
    for (const ms of [16_000, 20_000]) {
      takes = (host) => (host === app ? ms : 0)
      expect((await timed(() => mod.mediaChainHealth())).answer.healthy).toBe(true)
    }
    hangs = only(app)
    const { answer, took } = await timed(() => mod.mediaChainHealth())
    expect(answer.healthy).not.toBe(true)
    expect(JSON.stringify(answer).toLowerCase()).toContain(app)
    expect(took).toBeLessThan(32_000)
  })

  it.each([["Red Barn", "sonarr", "radarr"], ["Slate Harbor", "radarr", "sonarr"]])("a fix of %s by its name alone goes ahead while %s takes half a minute a reply", async (title, slow, app) => {
    const missing = { ...film, hasFile: false }
    pages = { "radarr /movie": [missing], "radarr /movie/7": missing }
    for (const ms of [23_000, 30_000]) {
      asked = []
      takes = (host) => (host === slow ? ms : 0)
      expect((await timed(() => fix({ title, kind: undefined }))).answer.result).toBe("queued_for_search")
      expect(searches()).toEqual([`POST ${app} /command`])
    }
  })

  it("a candidate one lookup gives can be requested though the other failed, and the answer says the list may be short", async () => {
    pages = { "radarr /movie/lookup": [{ title: "Copper Lane", year: 2020, tmdbId: 9002 }] }
    breaks = (host, at) => host === "sonarr" && at === "/series/lookup"
    const { answer } = await timed(() => mod.mediaRequestStatus({ title: "Copper Lane" }))
    expect(answer.lookup_candidates).toMatchObject([{ title: "Copper Lane", not_in_library: true }])
    expect(answer.diagnosis).toMatchObject({ stuck_reason: "never_requested", likely_fix: "Submit it with media_request." })
    expect(answer.notes.join()).toContain("one may be missing from this answer")
  })

  describe("play of a title Jellyseerr has already said nobody requested", () => {
    const FAILS: Array<[string, (when: (host: string, at: string) => boolean) => void]> = [["breaks", (when) => { breaks = when }], ["hangs", (when) => { hangs = when }]]
    const searches = () => asked.filter((x) => x === "jellyseerr /search").length

    it.each(FAILS)("still offers to request it when a later search %s", async (_how, fail) => {
      found = [{ id: 4100, mediaType: "movie", title: "Tin Orchard", releaseDate: "2001-01-01" }]
      asked = []
      fail((host, at) => host === "jellyseerr" && at === "/search")
      const { answer, text } = await timed(() => mod.mediaPlayOrResolve({ title: "Tin Orchard", tmdb_id: 4100, kind: "movie" }))
      expect(searches()).toBeGreaterThan(0)
      expect(answer).toMatchObject({ playable: false, next: "media_request", diagnosis: { stuck_reason: "never_requested" } })
      expect(text).not.toContain("requests_unavailable")
    })

    it("searches once for a title given without its number", async () => {
      found = [{ id: 4100, mediaType: "movie", title: "Tin Orchard", releaseDate: "2001-01-01" }]
      asked = []
      expect((await timed(() => mod.mediaPlayOrResolve({ title: "Tin Orchard" }))).answer).toMatchObject({ playable: false, next: "media_request" })
      expect(searches()).toBe(1)
    })

    it.each(FAILS)("says it isn't known when what would settle it %s", async (_how, fail) => {
      found = [{ id: 4100, mediaType: "movie", title: "Tin Orchard", releaseDate: "2001-01-01" }]
      fail((host, at) => host === "jellyseerr" && at !== "/status")
      for (const more of [{ tmdb_id: 4100, kind: "movie" }, {}]) {
        const { answer, text } = await timed(() => mod.mediaPlayOrResolve({ title: "Tin Orchard", ...more }))
        expect(answer.next).toBeNull()
        expect(text).not.toMatch(TELLS_TO_REQUEST)
      }
    })
  })

  it("a title nobody has can still be requested when everything answers", async () => {
    expect(await mod.mediaPlayOrResolve({ title: "Copper Lane" })).toMatchObject({ playable: false, next: "media_request" })
  })

  describe("whether a title is requested, when only some of it was answered (#425)", () => {
    const only = (host: string, at: string) => host === "jellyseerr" && at.startsWith("/") && at !== "/status"
    // Its search gives only what has the words, and each title with its own record.
    const jellyseerr = (titles: Array<{ id: number; mediaType: string; title: string; original?: string; year?: number; record?: boolean; asked?: boolean }>) => {
      const plain = globalThis.fetch, info = (t: any) => (t.record || t.asked ? { tmdbId: t.id, status: 2, requests: t.asked ? [{ id: 11, status: 2 }] : [] } : undefined)
      const name = (t: any) => (t.mediaType === "tv" ? { name: t.title, originalName: t.original, ...(t.year ? { firstAirDate: `${t.year}-01-01` } : {}) } : { title: t.title, originalTitle: t.original, ...(t.year ? { releaseDate: `${t.year}-01-01` } : {}) })
      vi.stubGlobal("fetch", async (url: string, init: any) => {
        const { host, pathname, searchParams } = new URL(url), at = pathname.replace("/api/v1", "")
        const answer = await plain(url, init)
        if (host !== "jellyseerr" || at === "/status" || (!answer.ok && answer.status === 500)) return answer
        if (at === "/search") return json({ results: titles.filter((t) => `${t.title} | ${t.original}`.toLowerCase().includes((searchParams.get("query") ?? "").toLowerCase())).map((t) => ({ id: t.id, mediaType: t.mediaType, ...name(t), mediaInfo: info(t) && { tmdbId: t.id, status: 2 } })) })
        const mine = titles.find((t) => at === `/${t.mediaType}/${t.id}`)
        return mine ? json({ ...name(mine), id: mine.id, mediaInfo: info(mine) }) : json({}, at.startsWith("/request/") ? 404 : 500)
      })
    }
    const play = (ask: object) => timed(() => mod.mediaPlayOrResolve(ask)).then((x) => x.answer)
    const NOT_SAID = /never_requested|nobody has requested|media_request (?:gets|asks)/iu

    it.each(["", "play ", "watch ", "the film "])("with \"%s\" before an episode's name, a film's number is never one to request", async (words) => {
      shows = []; let hung = 0
      const fails: Record<string, () => void> = {
        "nothing": () => {},
        "the show hanging once": () => { hangs = (host, at) => host === "jellyseerr" && at === "/tv/5" && hung++ === 0 },
        "the show hanging": () => { hangs = (host, at) => host === "jellyseerr" && at === "/tv/5" },
        "the show refused": () => { breaks = (host, at) => host === "jellyseerr" && at === "/tv/5" },
        "the searches hanging": () => { hangs = (host, at) => host === "jellyseerr" && at === "/search" },
      }
      const plain = globalThis.fetch
      for (const [state, film] of Object.entries({ requested: { asked: true }, "known, not requested": { record: true }, unknown: {} })) {
        for (const [what, arrange] of Object.entries(fails)) {
          hangs = () => false; breaks = () => false; hung = 0; arrange()
          vi.stubGlobal("fetch", plain); jellyseerr([{ id: 5, mediaType: "movie", title: "Misty", ...film }])
          const said = await play({ title: `${words}Misty S01E02`, tmdb_id: 5 }), by = `${state}, ${what}: ${JSON.stringify(said)}`
          expect(JSON.stringify(said), by).not.toMatch(NOT_SAID)
          expect(said.next, by).not.toBe("media_request")
          if (said.reason === "which_title") expect(said.candidates, by).toMatchObject([{ kind: "movie", tmdb_id: 5 }])
          else expect(said, by).toMatchObject({ next: null, diagnosis: { stuck_reason: "requests_unavailable" } })
          if (what === "nothing") expect(said.reason, by).toBe("which_title")
        }
      }
    }, 120_000)

    const FAILS: Record<string, (path: string) => void> = {
      "nothing fails": () => {},
      "the show hangs": (path) => { hangs = (host, at) => host === "jellyseerr" && at === path },
      "the show is refused": (path) => { breaks = (host, at) => host === "jellyseerr" && at === path },
      "the searches hang": () => { hangs = (host, at) => host === "jellyseerr" && at === "/search" },
      "both hang": (path) => { hangs = (host, at) => host === "jellyseerr" && ["/search", path].includes(at) },
      "the searches hang and the show is refused": (path) => { FAILS["the searches hang"](path); FAILS["the show is refused"](path) },
    }
    const failing = (what: string, path: string) => { hangs = () => false; breaks = () => false; FAILS[what](path) }

    it.each([["Open Season 2", "Jagdfieber 2"], ["Extreme 4x4", "Extremo"], ["Space 1x01", "Raum"]])("%s is that film's own name, not an episode of it (listed as %s)", async (original, title) => {
      shows = []; const plain = globalThis.fetch
      for (const record of [false, true]) for (const words of ["", "play "]) for (const what of Object.keys(FAILS)) {
        vi.stubGlobal("fetch", plain); jellyseerr([{ id: 5, mediaType: "movie", title, original, record }])
        failing(what, "/tv/5")
        const said = await play({ title: words + original, tmdb_id: 5 }), by = `${words}${what}: ${JSON.stringify(said)}`
        expect(JSON.stringify(said), by).not.toContain("they named an episode")
        if (!words && !what.includes("both")) expect(said.next, by).toBe("media_request")
      }
    }, 120_000)

    it.each(["", "play "])("a number that can be the show they named isn't said to be another film's (\"%s\")", async (words) => {
      shows = []; const plain = globalThis.fetch
      for (const known of [{ asked: true }, { record: true }, {}]) for (const what of Object.keys(FAILS).filter((x) => /the show|both/u.test(x))) {
        failing(what, "/tv/5")
        vi.stubGlobal("fetch", plain); jellyseerr([{ id: 5, mediaType: "tv", title: "Harbour Lights", ...known }, { id: 5, mediaType: "movie", title: "Misty" }])
        const said = await play({ title: `${words}Harbour Lights S01E02`, tmdb_id: 5 }), by = `${JSON.stringify(known)} ${what}: ${JSON.stringify(said)}`
        expect(JSON.stringify(said), by).not.toContain("Misty")
        expect(said, by).toMatchObject({ next: null, diagnosis: { stuck_reason: "requests_unavailable" } })
        const status = (await timed(() => mod.mediaRequestStatus({ title: `${words}Harbour Lights S01E02`, tmdb_id: 5 }))).answer
        if (status.reason === "which_title") expect(status.note, by).toContain("The show they named may have this number too")
      }
    }, 120_000)

    it("a number that is only a film's is said to be, whatever show they named", async () => {
      shows = []; jellyseerr([{ id: 5, mediaType: "movie", title: "Misty" }])
      expect(await play({ title: "Harbour Lights S01E02", tmdb_id: 5 })).toMatchObject({ reason: "which_title", candidates: [{ kind: "movie", tmdb_id: 5 }] })
    })

    const unreadable = (then: () => void, from = globalThis.fetch) => {
      vi.stubGlobal("fetch", from); then()
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", (url: string, init: any) => url.endsWith("/request/77") ? Promise.resolve(json({}, 503)) : answers(url, init))
    }

    it.each(["movie", "tv"])("an old request nobody can look up doesn't make the title given one nobody requested (the number is a %s's)", async (numbers) => {
      shows = []; const plain = globalThis.fetch
      const misty = { id: 5, mediaType: numbers, title: "Misty" }
      for (const kind of [undefined, "movie", "series"]) {
        const by = { tmdb_id: 5, request_id: "jellyseerr:77", ...(kind ? { kind } : {}) }, type = kind === "movie" ? "movie" : "tv"
        for (const theirs of [{ asked: true }, { record: true }, {}]) for (const fails of [false, true]) {
          unreadable(() => jellyseerr([misty, { id: 6, mediaType: type, title: "Harbour Lights", ...theirs }]), plain)
          const answers = globalThis.fetch
          if (fails) vi.stubGlobal("fetch", (url: string, init: any) => url.endsWith(`/${type}/6`) ? Promise.resolve(json({}, 503)) : answers(url, init))
          const said = await play({ title: "Harbour Lights", ...by }), at = `${kind} ${JSON.stringify(theirs)} ${fails}: ${JSON.stringify(said)}`
          if (theirs.asked || (theirs.record && fails)) {
            expect(JSON.stringify(said), at).not.toMatch(NOT_SAID)
            expect(said.next, at).not.toBe("media_request")
          }
          if (theirs.asked && !fails && (!kind || type === numbers)) {
            expect(said, at).toMatchObject({ reason: "which_title", candidates: [{ tmdb_id: 6, match: "request" }] })
            expect(JSON.stringify(said.notes), at).toContain("Misty")
          }
        }
        unreadable(() => jellyseerr([misty]), plain)
        if (!kind || (kind === "movie") === (numbers === "movie")) expect((await play({ title: "Misty", ...by })).next, String(kind)).toBe("media_request")
      }
    }, 120_000)

    it.each(["movie", "tv"])("a requested title given with another's number isn't one to request (the number is a %s's)", async (numbers) => {
      shows = []; const plain = globalThis.fetch
      for (const kind of [undefined, "movie", "series"]) for (const theirs of ["movie", "tv"]) {
        if (kind && (kind === "movie") !== (theirs === "movie")) continue
        vi.stubGlobal("fetch", plain)
        jellyseerr([{ id: 5, mediaType: numbers, title: "Misty" }, { id: 6, mediaType: theirs, title: "Harbour Lights", asked: true }])
        const ask = { title: "Harbour Lights", tmdb_id: 5, ...(kind ? { kind } : {}) }, said = await play(ask)
        expect(said, JSON.stringify([ask, theirs, said])).toMatchObject({ reason: "which_title", candidates: [{ tmdb_id: 6, match: "request" }] })
        expect(JSON.stringify(said)).not.toMatch(NOT_SAID)
      }
    }, 60_000)

    it.each([["Open Season", "Open", "Open Season 2"], ["Hunting Season", "Hunting", "Hunting Season 3"]])("the film %s isn't one to request for a season of %s", async (film, show, asks) => {
      shows = []; const plain = globalThis.fetch, series = { id: 5, mediaType: "tv", title: show, asked: true }
      for (const words of ["", "play "]) for (const both of [true, false]) for (const record of [true, false]) for (const what of Object.keys(FAILS)) {
        const movie = { id: 5, mediaType: "movie", title: film, record }
        failing(what, "/tv/5"); vi.stubGlobal("fetch", plain); jellyseerr(both ? [movie, series] : [movie])
        const said = await play({ title: words + asks, tmdb_id: 5 }), by = `${words}${both} ${record} ${what}: ${JSON.stringify(said)}`
        expect(JSON.stringify(said), by).not.toMatch(NOT_SAID)
        expect(said.next, by).not.toBe("media_request")
        if (what === "nothing fails" && both) expect(JSON.stringify(said), by).toContain(`"${show}"`)
        if (what === "nothing fails" && !both) expect(said.reason, by).toBe("which_title")
      }
    }, 120_000)

    it("an old request nobody can look up changes nothing about whose number it is", async () => {
      shows = []; const plain = globalThis.fetch
      for (const both of [true, false]) for (const what of Object.keys(FAILS)) {
        const titles = [{ id: 5, mediaType: "movie", title: "Misty" }, ...(both ? [{ id: 5, mediaType: "tv", title: "Harbour Lights", asked: true }] : [])]
        const ask = { title: "Harbour Lights S01E02", tmdb_id: 5 }
        failing(what, "/tv/5"); vi.stubGlobal("fetch", plain); jellyseerr(titles)
        const without = await play(ask)
        unreadable(() => jellyseerr(titles), plain)
        for (const request_id of ["jellyseerr:77", "jellyseerr:78"]) {
          const said = await play({ ...ask, request_id }), by = `${both} ${what} ${request_id}: ${JSON.stringify(said)}`
          expect([said.reason, said.next, said.candidates], by).toEqual([without.reason, without.next, without.candidates])
          expect(JSON.stringify(said).includes("the request id given"), by).toBe(request_id === "jellyseerr:77")
        }
      }
    }, 120_000)

    const OLD_IDS = [undefined, "jellyseerr:78", "jellyseerr:77"] // none, one that's gone, and one nobody can look up

    it.each(["movie", "tv"])("words around the name of the number's own title (%s) don't make it another title", async (mediaType) => {
      shows = []; const plain = globalThis.fetch, kind = mediaType === "tv" ? "series" : "movie", word = mediaType === "tv" ? "show" : "film"
      const all = ["play Harbour Lights", "watch Harbour Lights", "can you play Harbour Lights", `the ${word} Harbour Lights`, ...(mediaType === "tv" ? [] : ["Harbour Lights film", "Harbour Lights the movie"])]
      for (const other of ["movie", "tv"]) for (const own of ["Harbour Lights", "Misty"]) for (const request_id of OLD_IDS) for (const by of [{}, { kind }]) {
        const about = { tmdb_id: 5, request_id, ...by }, theirs = own === "Misty" && (other === mediaType || !("kind" in by))
        unreadable(() => jellyseerr([{ id: 5, mediaType, title: own, year: 2019 }, { id: 6, mediaType: other, title: "Harbour Lights", year: 2001, asked: true }]), plain)
        const bare = await play({ title: "Harbour Lights", ...about })
        expect(bare.reason, JSON.stringify([about, own, bare])).toBe(theirs ? "which_title" : bare.reason)
        if (own !== "Misty") expect(bare.next, JSON.stringify([about, bare])).toBe("media_request")
        for (const title of all) {
          if (own === "Misty" && title.includes(`the ${word}`) && other !== mediaType) continue // they said which kind they mean
          if (own === "Misty" && /film|movie/u.test(title) && other !== mediaType) continue
          const said = await play({ title, ...about }), what = JSON.stringify([title, about, own, other, said])
          expect([said.reason, said.next, said.candidates], what).toEqual([bare.reason, bare.next, bare.candidates])
          if (own !== "Misty") expect(what).not.toContain("The number 5 is for")
        }
      }
    }, 240_000)

    it("a fuller name, or another year, is still another title than the number's", async () => {
      shows = []; const plain = globalThis.fetch
      for (const [title, own, other] of [["Harbour Movie", "Harbour", "Harbour Movie"], ["play The Wren", "Wren", "The Wren"], ["play Harbour Lights 2001", "Harbour Lights", "Harbour Lights"]]) {
        vi.stubGlobal("fetch", plain); jellyseerr([{ id: 5, mediaType: "movie", title: own!, year: 2019 }, { id: 6, mediaType: "movie", title: other!, year: 2001, asked: true }])
        const said = await play({ title, tmdb_id: 5, kind: "movie" })
        expect(said, `${title}: ${JSON.stringify(said)}`).toMatchObject({ reason: "which_title", candidates: [{ tmdb_id: 6 }] })
      }
    }, 60_000)

    it("an episode given with another show's number is looked up by its show, as the show's name alone is", async () => {
      shows = []; const plain = globalThis.fetch
      const fails: Record<string, () => void> = {
        "nothing fails": () => {},
        "the searches fail": () => { hangs = (host, at) => host === "jellyseerr" && at === "/search" },
        "their show fails": () => { hangs = (host, at) => host === "jellyseerr" && at === "/tv/6" },
      }
      for (const asked of [true, false]) for (const [what, arrange] of Object.entries(fails)) for (const request_id of OLD_IDS) for (const by of [{}, { kind: "series" }]) {
        hangs = () => false; arrange()
        unreadable(() => jellyseerr([{ id: 5, mediaType: "tv", title: "Misty" }, { id: 6, mediaType: "tv", title: "Harbour Lights", asked }]), plain)
        const about = { tmdb_id: 5, request_id, ...by }, bare = await play({ title: "Harbour Lights", ...about })
        if (asked && what === "nothing fails") expect(bare, JSON.stringify([about, bare])).toMatchObject({ reason: "which_title", candidates: [{ tmdb_id: 6 }] })
        for (const title of ["Harbour Lights S01E02", "Harbour Lights season 1", "play Harbour Lights S01E02"]) {
          const said = await play({ title, ...about }), text = JSON.stringify([title, about, asked, what, said, bare])
          expect([said.reason, said.next, said.candidates], text).toEqual([bare.reason, bare.next, bare.candidates])
          if (asked) expect(text).not.toContain("Nobody has requested the title given")
        }
        const own = await play({ title: "Misty S01E02", ...about })
        expect(own.next, JSON.stringify([about, what, own])).toBe("media_request")
      }
    }, 240_000)

    it.each(["movie", "tv"])("a refused number says nothing about a request, whatever became of the old request (%s)", async (mediaType) => {
      shows = []; const plain = globalThis.fetch, kind = mediaType === "tv" ? "series" : "movie", other = mediaType === "tv" ? "movie" : "tv"
      const five = { id: 5, mediaType, title: "Harbour Lights", year: 2019, asked: true }, six = { id: 6, mediaType, title: "Harbour Lights", year: 2001, asked: true }
      const cases: Array<[string, any[], object[]]> = [
        ["Harbour Lights", [five, six], [{}, { kind }, { year: 2019 }, { kind, year: 2019 }]], ["Harbour Lights", [five, { ...six, mediaType: other }], [{}]],
        ["Harbour", [five, six], [{}, { kind }]], ["Harbour", [six], [{}, { kind }]],
        ["The Harbour", [{ ...six, title: "The Harbour" }], [{}, { kind }]], ["Harbour", [{ ...six, title: "The Harbour" }], [{}, { kind }]],
        ["Harbour Lights", [{ ...five, asked: false }], [{}, { kind }]],
      ]
      const full = (at: string) => (breaks = (host, path) => host === "jellyseerr" && path === at)
      for (const [n, [title, titles, ways]] of cases.entries()) for (const by of ways) {
        full(`/${mediaType}/5`)
        const answers = []
        for (const request_id of OLD_IDS) {
          unreadable(() => jellyseerr(titles), plain)
          const said = await play({ title, tmdb_id: 5, request_id, ...by })
          if (n < 6) expect(JSON.stringify(said), JSON.stringify([title, by, request_id])).not.toMatch(/nobody has requested|media_request (?:gets|asks)/iu)
          answers.push([said.reason, said.next, said.candidates])
        }
        const what = JSON.stringify([n, title, by, answers])
        expect(answers[1], what).toEqual(answers[0]); expect(answers[2], what).toEqual(answers[0])
        if (n < 4) expect(answers[0]![1], what).toBe(null)
        if (n === 4 || n === 5) expect(answers[0]!.slice(0, 1), what).toEqual(["which_title"])
        if (n === 6) expect(answers[0]![1], what).toBe("media_request")
      }
    }, 240_000)

    it.each(["Copper Lane", "The Copper Lane", "The Copper Lane 2019"])("silence after every question about %s was answered changes nothing", async (title) => {
      shows = []; jellyseerr([])
      for (const kind of [undefined, "movie", "series"]) {
        const ask = { title, ...(kind ? { kind } : {}) }; asked = []
        expect((await play(ask)).next).toBe("media_request")
        const questions = asked.filter((q) => q === "jellyseerr /search").length
        let n = 0
        hangs = (host, at) => host === "jellyseerr" && at === "/search" && n++ >= questions
        expect((await play(ask)).next, String(kind)).toBe("media_request")
        n = 0; hangs = (host, at) => host === "jellyseerr" && at === "/search" && n++ >= questions - 1
        expect((await play(ask)).next, String(kind)).toBe(null)
        hangs = () => false
      }
    }, 60_000)

    it.each([
      [{ title: "Misty S01E02", kind: "movie" }, { id: 5, mediaType: "movie", title: "Misty", asked: true }],
      [{ title: "watch the The Harbour Lights" }, { id: 6, mediaType: "tv", title: "The Harbour Lights", asked: true }],
      [{ title: "watch the The Harbour Lights", kind: "series" }, { id: 6, mediaType: "tv", title: "The Harbour Lights", asked: true }],
      [{ title: "watch the The Harbour Lights S01E02" }, { id: 6, mediaType: "tv", title: "The Harbour Lights", asked: true }],
      [{ title: "watch the The Harbour Lights S01E02", kind: "series" }, { id: 6, mediaType: "tv", title: "The Harbour Lights", asked: true }],
    ])("%j is never one to request while a question about it went unanswered", async (ask, title) => {
      shows = []; jellyseerr([title])
      const healthy = await play(ask), questions = asked.filter((q) => q.startsWith("jellyseerr ")).length
      expect(JSON.stringify(healthy)).not.toMatch(NOT_SAID)
      for (let nth = 0; nth < questions; nth++) {
        for (const lasts of [true, false]) {
          let n = 0
          hangs = (host, at) => only(host, at) && (lasts ? n++ >= nth : n++ === nth)
          const said = await play(ask), by = `question ${nth}${lasts ? " and after" : ""}: ${JSON.stringify(said)}`
          expect(JSON.stringify(said), by).not.toMatch(NOT_SAID)
          expect(said.next, by).not.toBe("media_request")
        }
      }
    }, 120_000)
  })

  describe("a show that is here with only its TVDB number (#451)", () => {
    beforeEach(() => {
      shows = []; onJellyfin = [{ Id: "j8", Type: "Series", Name: "Le Vent", ProductionYear: 2024, ProviderIds: { Tvdb: "7000" } }, { Id: "e1", ParentId: "j8", Type: "Episode", Name: "Pilot", Path: "/media/tv/Le Vent/1.mkv" }]
      pages = { "sonarr /series/lookup": [{ title: "Kite Wars: The Deep Wind", tmdbId: 4005, tvdbId: 7000, year: 2024 }] }
      found = [{ id: 4005, mediaType: "tv", name: "Kite Wars: The Deep Wind", firstAirDate: "2024-01-01" }]
    })
    const asks = [{ kind: "series", tmdb_id: 4005 }, { kind: "series", tmdb_id: 4005, title: "Kite Wars: The Deep Wind" }, { kind: "series", tmdb_id: 4005, request_id: "404" }]

    it.each([0, 5500, 7000, 9500])("is found when Jellyseerr takes %s ms a reply", async (ms) => {
      takes = (host) => (host === "jellyseerr" ? ms : 0)
      for (const ask of asks) {
        expect((await timed(() => mod.mediaPlayOrResolve(ask))).answer, JSON.stringify(ask)).toMatchObject({ playable: true, title: "Le Vent" })
        expect((await timed(() => mod.mediaRequestStatus(ask))).text, JSON.stringify(ask)).toContain("Le Vent")
      }
    }, 60_000)

    it("isn't said to be missing when Jellyseerr never answers", async () => {
      hangs = (host) => host === "jellyseerr"; takes = () => 1500
      for (const ask of asks) for (const tool of ["mediaPlayOrResolve", "mediaRequestStatus"]) {
        const { answer, took, text } = await timed(() => mod[tool](ask))
        expect(took, `${tool} ${JSON.stringify(ask)}`).toBeLessThan(33_000)
        expect(answer.reason, text).not.toBe("not_on_shelf")
        expect(text).toContain("it may be here under another one")
        expect(text).not.toMatch(TELLS_TO_REQUEST)
      }
    }, 60_000)
  })

  it.each([true, false])("waits once when a film's number comes with an episode (its file is here: %s)", async (here) => {
    hangs = only("jellyseerr"); takes = () => 1500
    if (!here) pages = { "radarr /movie": [{ ...film, hasFile: false, sizeOnDisk: 0 }], "radarr /movie/7": { ...film, hasFile: false, sizeOnDisk: 0 } }
    for (const by of [{}, { request_id: "9" }]) for (const [name, ask] of TOOLS.slice(1)) for (const title of ["S01E02", "latest episode", "Copper Lane S01E02"]) {
      const { took, text } = await timed(() => ask(title, { tmdb_id: film.tmdbId, ...by }))
      expect(took, `${name} ${title} ${JSON.stringify(by)}`).toBeLessThan(33_000)
      expect(text).not.toMatch(TELLS_TO_REQUEST)
      expect(text).toContain("Jellyseerr couldn't be asked")
    }
  }, 60_000)
})
