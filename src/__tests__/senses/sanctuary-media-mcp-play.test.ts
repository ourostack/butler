// Asking to play something is about what is on the shelf, not about who requested it (#137): a show added straight in
// Sonarr, or a film put in the folder by hand, plays like any other, and "not on the shelf" is the libraries' word.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// Every test loads its own copy of the module, and each promise carries every storage still in use. Left on, those of a
// thousand earlier copies make the later tests many times slower.
const storages = vi.hoisted(() => [] as { disable: () => void }[])
vi.mock("node:async_hooks", async (original) => {
  const real = await original<typeof import("node:async_hooks")>()
  class Storage<T> extends real.AsyncLocalStorage<T> { constructor() { super(); storages.push(this) } }
  return { ...real, AsyncLocalStorage: Storage }
})

const json = (body: unknown, status = 200) => ({ ok: status === 200, status, json: async () => body, text: async () => JSON.stringify(body) })

describe("media MCP: playing what is on the shelf", () => {
  let mod: any
  let shows: any[]
  let films: any[]
  let onJellyfin: any[]
  let requests: any[] // Jellyseerr's, with the title each one is for
  let alsoFound: any[] // what else its search turns up, requested or not
  let down: string[]
  let episodes: any[]
  let changed: string[]
  let fetched: string[]
  let hangs: string[]
  let seerrNeedsWords: boolean
  const show = (id: number, title: string, files: number, over: object = {}) => ({ id, title, tmdbId: 1000 + id, tvdbId: 2000 + id, path: `/media/tv/${title}`, monitored: true, statistics: { episodeFileCount: files, episodeCount: 3, sizeOnDisk: files * 100 }, ...over })
  const film = (id: number, title: string, hasFile: boolean, over = {}) => ({ id, title, tmdbId: 3000 + id, path: `/media/movies/${title}`, monitored: true, isAvailable: true, hasFile, sizeOnDisk: hasFile ? 700 : 0, ...over })
  const inJellyfin = (Id: string, Type: string, Name: string, Tmdb?: number, files = 1, ProductionYear?: number) => ({ Id, Type, Name, files, ProductionYear, ProviderIds: Tmdb ? { Tmdb: String(Tmdb) } : {}, Path: `/media/${Name}`, MediaSources: [{ Size: 500 }] })

  beforeEach(async () => {
    shows = []; films = []; onJellyfin = []; requests = []; alsoFound = []; down = []; episodes = []; changed = []; fetched = []; hangs = []; seerrNeedsWords = false
    const path = join(mkdtempSync(join(tmpdir(), "media-play-")), "c.json")
    const service = (name: string) => ({ url: `http://${name}`, apiKey: "k" })
    writeFileSync(path, JSON.stringify({ jellyseerr: service("seerr"), sonarr: service("sonarr"), radarr: service("radarr"), prowlarr: service("prowlarr"), jellyfin: service("jellyfin"), jellyfinWebUrl: "https://watch.example" }))
    process.env.SANCTUARY_MEDIA_CREDENTIALS = path
    process.env.SANCTUARY_MEDIA_STATE = join(mkdtempSync(join(tmpdir(), "media-play-state-")), "progress.json")
    vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
      fetched.push(url)
      if ((init.method ?? "GET") !== "GET") changed.push(`${init.method} ${url}`)
      const { host, pathname, searchParams: asked } = new URL(url)
      if (down.includes(host)) return json({}, 503)
      if (hangs.includes(host)) return new Promise((_, no) => { setTimeout(() => no(new Error("timed out")), 5000) })
      const at = pathname.replace(/^\/api\/v\d/u, "")
      if (host === "jellyfin") {
        if (at !== "/Items") return json([])
        // As Jellyfin does: these come only when asked for.
        const given = ({ ProviderIds, Path, MediaSources, ...j }: any) => Object.assign(j, ...Object.entries({ ProviderIds, Path, MediaSources }).filter(([k]) => asked.get("Fields")?.split(",").includes(k)).map(([k, v]) => ({ [k]: v })))
        if (asked.has("Ids")) return json({ Items: onJellyfin.filter((j) => j.Id === asked.get("Ids")).map(given) })
        if (asked.has("ParentId")) return json({ Items: Array.from({ length: onJellyfin.find((j) => j.Id === asked.get("ParentId")).files }, (_, n) => ({ Id: `e${n}`, ParentIndexNumber: 1, IndexNumber: n + 1, Path: `/e${n}.mkv`, MediaSources: [{ Size: 50 }] })) })
        const words = (asked.get("searchTerm") ?? "").toLowerCase()
        return json({ Items: onJellyfin.filter((j) => asked.get("IncludeItemTypes")!.includes(j.Type) && j.Name.toLowerCase().includes(words)).map(given) })
      }
      if (host === "seerr") {
        if (at === "/search") return json({ results: requests.filter((r) => !seerrNeedsWords || (r.title ?? "").toLowerCase().includes((asked.get("query") ?? "").toLowerCase())).map((r) => ({ id: r.media.tmdbId, mediaType: r.type, mediaInfo: { status: 3, tvdbId: r.media.tvdbId }, title: r.title, releaseDate: r.releaseDate })).concat(alsoFound) })
        const [, type, id] = at.split("/")
        const mine = requests.find((r) => r.type === type && String(r.media.tmdbId) === id) ?? (type === "request" ? requests.find((r) => String(r.id) === id) : undefined)
        if (!mine) return json({}, type === "request" ? 404 : 200)
        return json(type === "request" ? mine : { title: mine.title, releaseDate: mine.releaseDate, mediaInfo: { ...mine.media, requests: [{ id: mine.id, status: mine.status ?? 2, createdAt: mine.createdAt }] } })
      }
      if (at === "/indexer") return json([{ id: 1, name: "Idx", enable: true }])
      if (at === "/applications") return json([{ name: "Sonarr", syncLevel: "fullSync" }]) // without one, nothing is ever changed
      if (at === "/queue") return json({ records: [], totalRecords: 0 })
      if (at === "/episode") return json(episodes)
      if (at === "/series") return json(shows)
      if (at === "/movie") return json(films)
      if (at.startsWith("/series/") && at !== "/series/lookup") return json(shows.find((s) => at === `/series/${s.id}`))
      if (at.startsWith("/movie/") && at !== "/movie/lookup") return json(films.find((f) => at === `/movie/${f.id}`))
      return json([])
    })
    vi.resetModules()
    // @ts-expect-error - untyped hand-written module deployed verbatim
    mod = await import("../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")
  })
  afterEach(() => { vi.unstubAllGlobals(); delete process.env.SANCTUARY_MEDIA_CREDENTIALS; delete process.env.SANCTUARY_MEDIA_STATE; for (const storage of storages.splice(0)) storage.disable() })

  const play = (a: Record<string, unknown>) => mod.mediaPlayOrResolve(a)

  it("uses a found request id before a shared or different TMDB number", async () => {
    shows = [show(1, "Paper Lantern", 3)]
    films = [{ ...film(1, "Glass Orchard", true), tmdbId: 1001 }, film(2, "Tin Compass", true)]
    requests = [
      { id: 9, type: "tv", status: 2, media: { tmdbId: 1001, externalServiceId: 1 } },
      { id: 7, type: "movie", status: 2, media: { tmdbId: 1001, externalServiceId: 1 } },
      { id: 8, type: "movie", status: 2, media: { tmdbId: 3002, externalServiceId: 2 } },
    ]
    for (const tmdb_id of [1001, 3002]) {
      const by = { request_id: "jellyseerr:9", tmdb_id }
      expect(await mod.mediaRequestStatus(by)).toMatchObject({ found: true, request: { id: "jellyseerr:9", kind: "series", title: "Paper Lantern" } })
      expect(await play(by)).toMatchObject({ playable: true, kind: "series", title: "Paper Lantern" })
    }
    expect(await mod.mediaRequestStatus({ tmdb_id: 3002 })).toMatchObject({ found: true, request: { id: "jellyseerr:8", title: "Tin Compass" } })
    expect(await mod.mediaRequestStatus({ request_id: "jellyseerr:404", tmdb_id: 3002 })).toMatchObject({ found: true, request: { id: "jellyseerr:8", title: "Tin Compass" } })
  })

  describe("a title's original name with its own id (#413)", () => {
    type Title = { name: string; original: string; id: number; kind: "movie" | "series"; year: number }
    const TITLES: Title[] = [
      { name: "Money Heist", original: "La casa de papel", id: 71446, kind: "series", year: 2017 },
      { name: "Spirited Away", original: "千と千尋の神隠し", id: 129, kind: "movie", year: 2001 },
      { name: "Come and See", original: "Иди и смотри", id: 25237, kind: "movie", year: 1985 },
      { name: "Attack on Titan", original: "進撃の巨人", id: 1429, kind: "series", year: 2013 },
      { name: "Breaking Bad", original: "Breaking Bad", id: 1396, kind: "series", year: 2008 },
    ]
    const [heist] = TITLES
    const typeOf = (t: Title) => (t.kind === "series" ? "tv" : "movie")
    const inLibrary = () => {
      shows = TITLES.filter((t) => t.kind === "series").map((t, n) => show(n + 1, t.name, 2, { tmdbId: t.id, year: t.year }))
      films = TITLES.filter((t) => t.kind === "movie").map((t, n) => film(n + 1, t.name, true, { tmdbId: t.id, year: t.year }))
    }
    let answersDetails: boolean
    beforeEach(() => {
      answersDetails = true
      requests = TITLES.map((t, n) => ({ id: 11 + n, type: typeOf(t), title: t.name, status: 2, media: { tmdbId: t.id } }))
      alsoFound = [{ id: 345514, mediaType: "tv", name: "La casa de papel", originalName: "La casa de papel", firstAirDate: "2017-12-20" }]
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", async (url: string, init: any) => {
        const [, type, id] = /^http:\/\/seerr\/api\/v1\/(tv|movie)\/(\d+)/u.exec(url) ?? []
        if (!type) return answers(url, init)
        fetched.push(url)
        const at = TITLES.findIndex((t) => typeOf(t) === type && String(t.id) === id), t = TITLES[at]
        if (!t || !answersDetails || down.includes("seerr")) return json({}, 500)
        const names = type === "tv" ? { name: t.name, originalName: t.original, firstAirDate: `${t.year}-05-02` } : { title: t.name, originalTitle: t.original, releaseDate: `${t.year}-05-02` }
        const asked = requests.filter((r) => r.id === 11 + at)
        return json({ ...names, mediaInfo: { ...asked[0]?.media, tmdbId: t.id, requests: asked.map((r) => ({ id: r.id, status: 2 })) } })
      })
    })
    // Every way these tools have of saying that the title and the id don't go together.
    const doubted = (said: any) => /which_title|which_kind|Ask which|The title given with it was/u.test(JSON.stringify(said))
    const askAll = async (a: Record<string, unknown>) => ({
      status: doubted(await mod.mediaRequestStatus(a)),
      play: doubted(await play(a)),
      look: doubted(await mod.mediaDiagnoseAndFix({ ...a, action: "report_only" })),
      repair: doubted(await mod.mediaDiagnoseAndFix(a)),
    })
    const NONE = { status: false, play: false, look: false, repair: false }
    const ALL = { status: true, play: true, look: true, repair: true }
    const waysToName = (t: Title) => [{ tmdb_id: t.id, kind: t.kind }, { tmdb_id: t.id }, { request_id: `jellyseerr:${11 + TITLES.indexOf(t)}` }]

    it.each(TITLES)("no note and no question for $original with $name's id", async (t) => {
      for (const here of [false, true]) {
        if (here) inLibrary()
        for (const by of waysToName(t)) for (const title of [t.original, `${t.original} (${t.year})`, t.name, `${t.name} (${t.year})`]) {
          expect(await askAll({ ...by, title }), `${JSON.stringify(by)} ${title}, in the library: ${here}`).toEqual(NONE)
        }
      }
    })

    it.each(TITLES)("another title's name with $name's id still gets one from each", async (t) => {
      const other = TITLES[(TITLES.indexOf(t) + 1) % TITLES.length]
      inLibrary()
      for (const by of [{ tmdb_id: t.id, kind: t.kind }, { request_id: `jellyseerr:${11 + TITLES.indexOf(t)}` }]) for (const title of new Set([other.name, other.original])) {
        expect(await askAll({ ...by, title }), `${JSON.stringify(by)} ${title}`).toEqual(ALL)
      }
      expect(changed).toEqual([])
    })

    it("plays the one the id is for while the other of that name is on the shelf too", async () => {
      inLibrary()
      shows.push(show(9, "La casa de papel", 2, { tmdbId: 345514, year: 2017 }))
      for (const by of waysToName(heist)) expect(await play({ ...by, title: heist.original })).toMatchObject({ playable: true, title: "Money Heist", tmdb_id: heist.id })
      shows = shows.filter((s) => s.tmdbId !== heist.id)
      for (const by of waysToName(heist)) {
        expect(await play({ ...by, title: heist.original }), JSON.stringify(by)).toMatchObject({ playable: false, title: "Money Heist", reason: "not_on_shelf" })
        expect(await askAll({ ...by, title: heist.original }), JSON.stringify(by)).toEqual(NONE)
      }
      requests = requests.filter((r) => r.media.tmdbId !== heist.id)
      expect(await play({ tmdb_id: heist.id, kind: "series", title: heist.original })).toMatchObject({ playable: false, reason: "which_title" })
    })

    it("reads an episode after the original name", async () => {
      inLibrary()
      for (const title of ["La casa de papel S01E02", "S01E02 of La casa de papel"]) {
        expect(await askAll({ tmdb_id: heist.id, kind: "series", title }), title).toEqual(NONE)
        expect(await mod.mediaRequestStatus({ tmdb_id: heist.id, kind: "series", title }), title).toHaveProperty("episode_asked")
      }
      expect(await askAll({ tmdb_id: heist.id, kind: "series", title: "Latest La casa de papel episode" })).toEqual(NONE)
    })

    it.each([["La casa de papel Season 2", "La casa de papel Season 2"], ["Latest La casa de papel", "Latest La casa de papel episode"], ["Latest Money Heist", "Latest Money Heist episode"]])("repairs nothing when the words also name another show here, %s", async (name, title) => {
      inLibrary()
      shows.push(show(9, name, 1, { tmdbId: 777, year: 2019 }))
      expect(await mod.mediaDiagnoseAndFix({ tmdb_id: heist.id, kind: "series", title })).toMatchObject({ result: "which_title" })
      expect(changed).toEqual([])
    })

    it("still plays a copy Jellyfin has under the original name without its number", async () => {
      onJellyfin = [inJellyfin("j1", "Series", heist.original, undefined, 2, heist.year)]
      expect(await play({ tmdb_id: heist.id, title: heist.original })).toMatchObject({ playable: true, title: heist.original })
    })

    const secondsOf = async (work: () => Promise<unknown>) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      try {
        let done = false, seconds = 0
        const working = work().finally(() => { done = true })
        working.catch(() => {})
        for (let n = 0; n < 20; n++) await new Promise((r) => setImmediate(r))
        while (!done) {
          await vi.advanceTimersByTimeAsync(500)
          seconds += 0.5
          for (let n = 0; n < 20; n++) await new Promise((r) => setImmediate(r))
        }
        await working
        return seconds
      } finally { vi.useRealTimers() }
    }
    it("waits no longer for Jellyseerr, when it hangs, than with the name it has now", async () => {
      inLibrary()
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", (url: string, init: any) => new URL(url).hostname === "seerr" ? new Promise((_, no) => { setTimeout(() => no(new Error("timed out")), 5000) }) : answers(url, init))
      const took = async (title: string) => [
        await secondsOf(() => mod.mediaRequestStatus({ tmdb_id: heist.id, kind: "series", title })),
        await secondsOf(() => mod.mediaDiagnoseAndFix({ tmdb_id: heist.id, kind: "series", title, action: "report_only" })),
      ]
      for (const episode of ["", " S01E02"]) {
        const [status, look] = await took(`Money Heist${episode}`)
        for (const name of ["La casa de papel", "Breaking Bad"]) {
          const [s, l] = await took(`${name}${episode}`)
          expect(s, `status, ${name}${episode}`).toBeLessThanOrEqual(status + 1)
          expect(l, `report_only, ${name}${episode}`).toBeLessThanOrEqual(look + 1)
        }
      }
    })

    it("still answers, with the note, when Jellyseerr can't say what the original name is", async () => {
      inLibrary()
      answersDetails = false
      expect(await play({ tmdb_id: heist.id, kind: "series", title: heist.original })).toMatchObject({ playable: true, title: "Money Heist" })
      expect(await mod.mediaDiagnoseAndFix({ tmdb_id: heist.id, kind: "series", title: "Breaking Bad" })).toMatchObject({ result: "which_title" })
      expect(changed).toEqual([])
    })
  })

  describe("a request id with a number, when Jellyseerr is asked what the request is for (#399)", () => {
    it.each([404, 503])("a request that can't be found (%s) leaves the number to decide what is played", async (status) => {
      films = [film(5, "Grey Heron", false), film(2, "Tin Compass", true)]
      requests = [{ id: 8, type: "movie", status: 2, title: "Tin Compass", media: { tmdbId: 3002, externalServiceId: 2 } },
        { id: 9, type: "movie", status: 2, title: "Copper Lane", media: { tmdbId: 3009 } }]
      onJellyfin = [inJellyfin("j2", "Movie", "Red Kettle", 3010)]
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", (url: string, init: any) => url.endsWith("/request/404") ? Promise.resolve(json({}, status)) : answers(url, init))
      for (const [title, tmdb_id, name] of [["Tin Compass", 3005, "Grey Heron"], ["Copper Lane", 3005, "Grey Heron"], ["Copper Lane", 3010, "Red Kettle"], ["Tin Compass", 3010, "Red Kettle"]] as const) {
        const without = await play({ tmdb_id, title }), played = await play({ request_id: "404", tmdb_id, title })
        expect([played.playable, played.reason, played.title], `${title} ${tmdb_id}`).toEqual([without.playable, without.reason, without.title])
        expect(played.playable && played.title !== name, `${title} ${tmdb_id}`).toBe(false)
        if (title === "Tin Compass") expect(JSON.stringify(played), `${title} ${tmdb_id}`).toContain(name)
      }
    })

    it.each([undefined, "Red Kettle", "Tin Compass"])("a gone request with the number of a film only Jellyfin has is answered as without it (%s)", async (title) => {
      onJellyfin = [inJellyfin("j2", "Movie", "Red Kettle", 3010)]
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", (url: string, init: any) => url.endsWith("/tv/3010") ? Promise.resolve(json({}, 500))
        : url.endsWith("/movie/3010") ? Promise.resolve(json({ id: 3010, title: "Red Kettle" })) : answers(url, init))
      const by = { tmdb_id: 3010, ...(title ? { title } : {}) }, gone = { request_id: "404", ...by }
      const status = await mod.mediaRequestStatus(by)
      expect(status).toMatchObject({ reason: "only_in_jellyfin" })
      expect(await mod.mediaRequestStatus(gone)).toEqual(status.searched ? { ...status, searched: { ...status.searched, request_id: "404" } } : status)
      const fixed = JSON.stringify(await mod.mediaDiagnoseAndFix({ ...gone, action: "rescan" }))
      expect(fixed).not.toContain("requests_unavailable")
      expect(fixed).toContain("Red Kettle")
    })

    const unreadId = (also = "none") => {
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", (url: string, init: any) => url.endsWith("/request/99") || url.endsWith(also) ? Promise.resolve(json({}, 503)) : answers(url, init))
    }
    it("a request nobody can look up leaves the same answer as without its id", async () => {
      shows = [show(1, "Paper Lantern", 3)]; films = [film(2, "Tin Compass", true)]
      requests = [{ id: 8, type: "movie", status: 2, title: "Tin Compass", media: { tmdbId: 3002, externalServiceId: 2 } }]
      onJellyfin = [inJellyfin("j2", "Movie", "Red Kettle", 3010)]
      unreadId()
      for (const by of [{ tmdb_id: 3010 }, { tmdb_id: 3010, kind: "movie" }, { tmdb_id: 3010, title: "Tin Compass" }, { tmdb_id: 3010, title: "Red Kettle" }, { tmdb_id: 3002 }, { jellyfin_id: "j2" }, { jellyfin_id: "j2", tmdb_id: 1001 }]) {
        const at = JSON.stringify(by), without = await play(by), played = await play({ ...by, request_id: "99" })
        expect([played.playable, played.reason, played.title], at).toEqual([without.playable, without.reason, without.title])
        expect(JSON.stringify(played.notes), at).toContain("the request id given")
        if (by.jellyfin_id && !by.tmdb_id) continue // the status isn't asked by Jellyfin's id
        const known = await mod.mediaRequestStatus({ ...by, jellyfin_id: undefined }), status = await mod.mediaRequestStatus({ ...by, jellyfin_id: undefined, request_id: "99" })
        const names = (x: any) => [x.request?.title, ...(x.library_matches ?? []).map((m: any) => m.title)]
        expect(names(status), at).toEqual(names(known))
        expect(JSON.stringify(status), at).toContain("the request id given")
        expect(JSON.stringify(status), at).not.toMatch(/never_requested|nobody has requested/iu)
      }
      expect(JSON.stringify(await mod.mediaRequestStatus({ request_id: "99", tmdb_id: 3010 }))).toContain("Red Kettle")
      expect(await play({ request_id: "99", jellyfin_id: "j2" })).toMatchObject({ playable: true, title: "Red Kettle" })
    })

    it("a title isn't played for a number nobody could look up either", async () => {
      films = [film(2, "Tin Compass", true)]
      requests = [{ id: 8, type: "movie", status: 2, title: "Tin Compass", media: { tmdbId: 3002, externalServiceId: 2 } }]
      unreadId("/movie/3020")
      expect(await play({ request_id: "99", tmdb_id: 3020, kind: "movie", title: "Tin Compass" })).toMatchObject({ playable: false, reason: "which_title" })
    })

    it("a gone request with a title Jellyfin has by its own id is no reason to request it", async () => {
      onJellyfin = [inJellyfin("j2", "Movie", "Red Kettle", 3010)]
      expect(await play({ request_id: "404", jellyfin_id: "j2" })).toMatchObject({ playable: true, title: "Red Kettle" })
    })

    let request: number, answersLeft: number
    beforeEach(() => {
      request = 200; answersLeft = 0
      shows = [show(1, "Paper Lantern", 3), show(4, "Kite", 3)]
      films = [film(2, "Tin Compass", true)]
      episodes = [1, 2, 3].map((n) => ({ id: n, seriesId: 1, seasonNumber: 1, episodeNumber: n, title: `Part ${n}`, hasFile: true, monitored: true, airDateUtc: "2020-01-01T00:00:00Z" }))
      requests = [
        { id: 9, type: "tv", status: 2, title: "Paper Lantern", media: { tmdbId: 1001, externalServiceId: 1 } },
        { id: 8, type: "movie", status: 2, title: "Tin Compass", media: { tmdbId: 3002, externalServiceId: 2 } },
        { id: 7, type: "tv", status: 2, title: "Kite", media: { tmdbId: 1004, externalServiceId: 4 } },
      ]
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", (url: string, init: any) => {
        if (url.includes("/request/9") && request !== 200 && answersLeft-- <= 0) return Promise.resolve(json({}, request))
        return answers(url, init)
      })
    })
    // After a change it waits twelve seconds before it looks again.
    const fix = async (by: object) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      try {
        let done = false
        const fixing = mod.mediaDiagnoseAndFix({ ...by, action: "rescan" }).finally(() => { done = true })
        fixing.catch(() => {})
        while (!done) { await vi.advanceTimersByTimeAsync(1000); await new Promise((r) => setImmediate(r)) }
        return await fixing
      } finally { vi.useRealTimers() }
    }

    const unread = "couldn't be asked about the request id given"
    it("answers by what else was given when the request can't be looked up, says so, and changes nothing on its word", async () => {
      request = 503
      for (const title of [undefined, "Tin Compass"]) {
        const asked = { request_id: "jellyseerr:9", tmdb_id: 3002, ...(title ? { title } : {}) }
        const status = await mod.mediaRequestStatus(asked), played = await play(asked), fixed = await fix(asked)
        expect(status, title).toMatchObject({ found: true, request: { id: "jellyseerr:8", title: "Tin Compass" } })
        expect(played, title).toMatchObject({ playable: true, title: "Tin Compass" })
        expect(fixed, title).toMatchObject({ result: "requests_unavailable", candidates: [{ kind: "movie", tmdb_id: 3002 }] })
        for (const answer of [status, fixed.before]) expect(JSON.stringify(answer.notes), title).toContain(unread)
      }
      expect(changed).toEqual([])
      expect(await fix({ kind: "movie", tmdb_id: 3002 })).toMatchObject({ action: "rescan", title: "Tin Compass" })
    })

    it("goes by the request, not the number, when the title leads to that very one", async () => {
      requests = requests.map((r) => ({ ...r, createdAt: "2026-12-01T00:00:00.000Z" }))
      const asked = { request_id: "9", tmdb_id: 3002, title: "Paper Lantern" }
      const healthy = [await mod.mediaRequestStatus(asked), await play(asked)]
      request = 503
      expect([await mod.mediaRequestStatus(asked), await play(asked)]).toEqual(healthy)
      expect(healthy).toMatchObject([{ request: { id: "jellyseerr:9", title: "Paper Lantern" } }, { playable: true, title: "Paper Lantern" }])
      expect(await fix(asked)).toMatchObject({ title: "Paper Lantern" })
      expect(changed.filter((c) => c.includes("radarr"))).toEqual([])
    })

    it("never says there's no such request when it couldn't be looked up", async () => {
      request = 503; films = []; requests = requests.filter((r) => r.id === 9)
      const asked = { request_id: "9", tmdb_id: 3002 }
      expect(await mod.mediaRequestStatus(asked)).toMatchObject({ found: false, reason: "requests_unavailable" })
      expect(await fix(asked)).toMatchObject({ result: "requests_unavailable" })
      expect(JSON.stringify((await play(asked)).notes)).toContain(unread)
    })

    it.each([undefined, "S01E02", "Paper Lantern", "Linterna de Papel"])("goes by the request when what else was given leads to that very one (%s)", async (title) => {
      request = 503
      const asked = { request_id: "9", tmdb_id: 1001, ...(title ? { title } : {}) }
      expect(await mod.mediaRequestStatus(asked)).toMatchObject({ found: true, request: { id: "jellyseerr:9", title: "Paper Lantern" } })
      expect(await play(asked)).toMatchObject({ playable: true, title: "Paper Lantern" })
      const fixed = await fix(asked)
      expect(fixed).toMatchObject(title === "Linterna de Papel" ? { result: "which_title" } : { action: "rescan", title: "Paper Lantern" })
      expect(changed.filter((c) => c.includes("radarr"))).toEqual([])
    })

    it.each([["movie", 3002], ["movie", undefined], ["series", 3002], ["series", 1001], ["series", undefined]] as const)("keeps to the kind given when a film and a show share the name (%s, %s)", async (kind, tmdb_id) => {
      shows = [show(1, "Kite", 3)]; films = [film(2, "Kite", true)]; request = 503
      requests = [{ ...requests[0], title: "Kite" }, { ...requests[1], id: 4, title: "Kite" }]
      const asked = { request_id: "9", kind, title: "Kite", ...(tmdb_id ? { tmdb_id } : {}) }
      expect(await mod.mediaRequestStatus(asked)).toMatchObject({ found: true, request: { kind, id: kind === "movie" ? "jellyseerr:4" : "jellyseerr:9" } })
      expect(await play(asked)).toMatchObject({ playable: true, kind })
    })

    it("plays a film that only Jellyfin has, whatever show shares its name", async () => {
      request = 503; shows = [show(1, "Kite", 3)]; films = []; requests = []
      onJellyfin = [inJellyfin("j1", "Movie", "Kite")]
      alsoFound = [{ id: 3002, mediaType: "movie", title: "Kite" }]
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", (url: string, init: any) => (url.endsWith("/movie/3002") ? Promise.resolve(json({ title: "Kite" })) : answers(url, init)))
      expect(await play({ request_id: "9", tmdb_id: 3002, title: "Kite" })).toMatchObject({ playable: true, kind: "movie" })
    })

    it.each(["series", "movie"] as const)("doesn't wait long for the name of a request that isn't in Sonarr or Radarr yet (%s)", async (kind) => {
      shows = []; films = []
      const type = kind === "series" ? "tv" : "movie"
      requests = [{ id: 9, type, status: 1, title: "Paper Lantern", media: { tmdbId: 1003 } }]
      const limits = new WeakMap<AbortSignal, number>(), timeout = AbortSignal.timeout.bind(AbortSignal), answers = globalThis.fetch
      vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => { const signal = timeout(60_000); limits.set(signal, ms); return signal })
      let silent = true, waited = 0
      vi.stubGlobal("fetch", (url: string, init: any) => {
        if (!silent || !url.endsWith(`/${type}/1003`)) return answers(url, init)
        waited += limits.get(init.signal) ?? Infinity
        return Promise.reject(new DOMException("too late", "TimeoutError"))
      })
      try {
        for (const by of [{}, { tmdb_id: 1003 }, { tmdb_id: 3002 }]) for (silent of [true, false]) {
          const asked = { request_id: "9", ...by }
          for (const ask of [() => mod.mediaRequestStatus(asked), () => play(asked), () => fix(asked)]) {
            waited = 0
            const answer: any = await ask(), about = answer.request ?? answer.before?.request ?? answer
            expect(about, JSON.stringify(asked)).toMatchObject({ kind, tmdb_id: 1003, ...(silent ? {} : { title: "Paper Lantern" }) })
            expect(JSON.stringify(answer)).not.toContain("requests_unavailable")
            expect(waited).toBeLessThanOrEqual(10_000)
          }
        }
        silent = true
        expect(await fix({ request_id: "9", title: "Paper Lantern" })).toMatchObject({ result: "which_title", candidates: [{ kind, tmdb_id: 1003 }] })
        expect(changed).toEqual([])
      } finally { vi.restoreAllMocks() }
    })

    it.each([undefined, "S01E02", "Paper Lantern S01E02"])("stays with what the request is for once that was answered, whatever fails after it (%s)", async (title) => {
      request = 503
      const asked = { request_id: "jellyseerr:9", tmdb_id: 3002, ...(title ? { title } : {}) }
      for (const times of [1, 2, 3]) {
        for (const answer of [() => mod.mediaRequestStatus(asked), () => play(asked), () => fix(asked)]) {
          answersLeft = times
          const said = await answer()
          expect(said.request?.title ?? said.title, `${times}`).toBe("Paper Lantern")
          expect(JSON.stringify(said), `${times}`).not.toMatch(/Tin Compass|couldn't be asked/u)
        }
      }
      expect(changed.filter((c) => c.includes("radarr"))).toEqual([])
    })

    it("plays the title named, whatever Jellyfin id came with a request that can't be looked up", async () => {
      onJellyfin = [inJellyfin("j1", "Movie", "Glass Orchard", 3001)]
      request = 503
      const played = await play({ request_id: "9", jellyfin_id: "j1", title: "Paper Lantern" })
      expect(played).toMatchObject({ playable: true, title: "Paper Lantern" })
      expect(JSON.stringify(played)).not.toContain("Glass Orchard")
      expect(await play({ jellyfin_id: "j1", title: "Paper Lantern" })).toMatchObject({ title: "Glass Orchard" })
    })

    it("changes nothing for a loose title just because the number agrees with it", async () => {
      request = 503
      expect(await fix({ request_id: "9", tmdb_id: 1001, title: "Lantern" })).not.toHaveProperty("outcome")
      expect(changed).toEqual([])
    })

    it.each([[{ tmdb_id: 1003 }], [{ tmdb_id: 1003, kind: "series" }], [{}], [{ tmdb_id: 3002 }]])("names what was requested before Sonarr has it (%o)", async (given) => {
      requests = [{ id: 9, type: "tv", status: 1, title: "Copper Lane", media: { tmdbId: 1003, externalServiceId: null } }, requests[1]]
      const asked = { request_id: "9", ...given }
      expect((await mod.mediaRequestStatus(asked)).request).toMatchObject({ id: "jellyseerr:9", title: "Copper Lane" })
      expect(await play(asked)).toMatchObject({ playable: false, title: "Copper Lane" })
      expect(await fix(asked)).toMatchObject({ title: "Copper Lane" })
    })

    it("names the requested film when an episode was asked for with it", async () => {
      requests = [{ id: 9, type: "movie", status: 1, title: "Glass Orchard", media: { tmdbId: 3009, externalServiceId: null } }]
      const asked = { request_id: "9", tmdb_id: 3009, title: "Kite S01E02" }
      for (const answer of [await mod.mediaRequestStatus(asked), await play(asked)]) expect(answer.note).toContain("the film Glass Orchard")
    })

    it.each([503, 404])("finds a requested show by the episode named, whatever became of the request id (%s)", async (status) => {
      request = status; shows = []
      for (const [title, there] of [["Paper Lantern", []], ["Kite", [film(2, "Kite", true)]]] as const) {
        films = [...there]
        requests = [{ id: 5, type: "tv", status: 1, title, media: { tmdbId: 1003, externalServiceId: null } }]
        const played = await play({ request_id: "9", title: `${title} S01E02` })
        expect(played).toMatchObject({ playable: false, title, next: "media_diagnose_and_fix" })
        expect(JSON.stringify(played.notes ?? []).includes(unread)).toBe(status === 503)
      }
    })

    it.each([503, 404])("says on the answer itself whether the request id went unchecked (%s)", async (status) => {
      request = status; films = [film(2, "Kite", true)]; requests = []
      alsoFound = [{ id: 3002, mediaType: "movie", title: "Kite" }, { id: 3009, mediaType: "movie", title: "Glass Orchard" }]
      shows = [show(1, "Paper Lantern", 3)]
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", (url: string, init: any) => (url.endsWith("/movie/3009") ? Promise.resolve(json({ title: "Glass Orchard" })) : url.endsWith("/movie/3002") ? Promise.resolve(json({ title: "Kite" })) : answers(url, init)))
      for (const given of [{ tmdb_id: 3009, title: "Kite S01E02" }, { tmdb_id: 3002, title: "Kite S01E02" }, { title: "Paper Lantern S01E02" }]) {
        const played = await play({ request_id: "9", ...given })
        expect(JSON.stringify(played.notes ?? []).includes(unread), JSON.stringify(given)).toBe(status === 503)
      }
    })

    it("goes by the request when it's found, and by the number when it's gone", async () => {
      for (const tmdb_id of [3002, 1004, 1001]) {
        const by = { request_id: "jellyseerr:9", tmdb_id }
        request = 200
        expect(await mod.mediaRequestStatus(by)).toMatchObject({ found: true, request: { id: "jellyseerr:9", title: "Paper Lantern" } })
        expect(await play(by)).toMatchObject({ playable: true, title: "Paper Lantern" })
        request = 404
        const title = { 3002: "Tin Compass", 1004: "Kite", 1001: "Paper Lantern" }[tmdb_id]
        for (const answer of [await mod.mediaRequestStatus(by), await play(by)]) {
          expect(answer.request?.title ?? answer.title).toBe(title)
          expect(JSON.stringify(answer)).not.toContain("couldn't be asked")
        }
      }
    })
  })

  describe("a partial film title beside a shorter show (#324)", () => {
    beforeEach(() => {
      shows = [show(1, "Kite", 2)]
      seerrNeedsWords = true
      alsoFound = [{ id: 4000, mediaType: "movie", title: "Kite Wars: The Long Wind" }]
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", async (url: string, init: any) => {
        const answer = await answers(url, init)
        const u = new URL(url)
        if (!answer.ok || u.host !== "seerr" || u.pathname !== "/api/v1/search") return answer
        const body = await answer.json()
        return json({ ...body, results: body.results.filter((r: any) => (r.title ?? r.name ?? "").toLowerCase().includes((u.searchParams.get("query") ?? "").toLowerCase())) })
      })
    })

    it("search names the film and the shorter library show", async () => {
      const result = await mod.mediaSearch({ query: "Kite Wars" })
      expect(result.items).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Kite Wars: The Long Wind" })]))
      expect(result.library_matches).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Kite" })]))
      expect(changed).toEqual([])
    })

    it("status names the film and the shorter library show", async () => {
      const result = await mod.mediaRequestStatus({ title: "Kite Wars" })
      expect(result.lookup_candidates).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Kite Wars: The Long Wind", in_library: false, not_in_library: true })]))
      expect(result.library_matches).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Kite" })]))
      expect(changed).toEqual([])
    })

    it("keeps the shorter show and leaves request status unknown when Jellyseerr is down", async () => {
      down = ["seerr"]
      const search = await mod.mediaSearch({ query: "Kite Wars" })
      expect(search.library_matches).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Kite" })]))
      expect(search.notes).toEqual(expect.arrayContaining([expect.stringContaining("requests_unavailable")]))
      const status = await mod.mediaRequestStatus({ title: "Kite Wars" })
      expect(status).toMatchObject({ found: false, reason: "requests_unavailable", diagnosis: { stuck_reason: "requests_unavailable" } })
      expect(status.library_matches).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Kite" })]))
      expect(status.lookup_candidates).toEqual([])
      expect(JSON.stringify(status)).not.toMatch(/never_requested|Submit it with media_request/u)
      expect(await play({ title: "Kite Wars" })).toMatchObject({ playable: false, reason: "which_title", candidates: [expect.objectContaining({ title: "Kite" })] })
      expect(changed).toEqual([])
    })

    it("play asks about the film and the shorter show without playing either", async () => {
      const result = await play({ title: "Kite Wars" })
      expect(result).toMatchObject({ playable: false, reason: "which_title" })
      expect(result.candidates).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Kite Wars: The Long Wind" }), expect.objectContaining({ title: "Kite" })]))
      expect(changed).toEqual([])
    })

    it("search keeps the film when the words include a season", async () => {
      const result = await mod.mediaSearch({ query: "Kite Wars season 1" })
      expect(result.items).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Kite Wars: The Long Wind" })]))
      expect(result.library_matches).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Kite" })]))
      expect(changed).toEqual([])
    })

    it("status and play keep the film when the words include a season", async () => {
      const status = await mod.mediaRequestStatus({ title: "Kite Wars season 1" })
      expect(status.lookup_candidates).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Kite Wars: The Long Wind" })]))
      expect(status.library_matches).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Kite" })]))
      const result = await play({ title: "Kite Wars season 1" })
      expect(result).toMatchObject({ playable: false, reason: "which_title" })
      expect(result.candidates).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Kite Wars: The Long Wind" }), expect.objectContaining({ title: "Kite" })]))
      expect(changed).toEqual([])
    })

    it("keeps the film beside an ambiguous existing request", async () => {
      shows = [show(1, "Kite Wars: The Short Wind", 2)]
      requests = [{ id: 9, title: "Kite Wars: The Quiet Wind", type: "movie", media: { tmdbId: 4003 } }]
      const result = await play({ title: "Kite Wars" })
      expect(result).toMatchObject({ playable: false, reason: "which_title" })
      expect(result.candidates).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Kite Wars: The Long Wind" }), expect.objectContaining({ title: "Kite Wars: The Quiet Wind" })]))
      expect(changed).toEqual([])
    })

    it("status names the film beside a show with a different Jellyfin name", async () => {
      shows = [show(1, "Silver Meadow", 2)]
      onJellyfin = [inJellyfin("j1", "Series", "Amber Cliff", 1001)]
      alsoFound = [{ id: 4001, mediaType: "movie", title: "Amber Wharf" }]
      const result = await mod.mediaRequestStatus({ title: "Amber" })
      expect(result.lookup_candidates).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Amber Wharf" })]))
      expect(result.library_matches).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Silver Meadow" })]))
      const playing = await play({ title: "Amber" })
      expect(playing).toMatchObject({ playable: false, reason: "which_title" })
      expect(playing.candidates).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Amber Wharf" }), expect.objectContaining({ title: "Silver Meadow" })]))
      expect(changed).toEqual([])
    })

    it("keeps the full title and a film already in the library", async () => {
      expect((await mod.mediaSearch({ query: "Kite Wars: The Long Wind" })).items).toEqual([expect.objectContaining({ title: "Kite Wars: The Long Wind" })])
      films = [film(7, "Kite Wars: The Long Wind", true, { tmdbId: 4000 })]
      expect(await play({ title: "Kite Wars: The Long Wind" })).toMatchObject({ playable: true, title: "Kite Wars: The Long Wind" })
      expect(await mod.mediaRequestStatus({ title: "Kite Wars: The Long Wind" })).toMatchObject({ found: true, request: { tmdb_id: 4000 } })
      expect(await play({ title: "Kite Wars" })).toMatchObject({ playable: false, candidates: [expect.objectContaining({ title: "Kite Wars: The Long Wind" })] })
      expect((await mod.mediaRequestStatus({ title: "Kite Wars" })).library_matches).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Kite Wars: The Long Wind" })]))
      expect((await mod.mediaSearch({ query: "Kite Wars" })).library_matches).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Kite Wars: The Long Wind" })]))
      expect(changed).toEqual([])
    })

    // What each tool offers, by title.
    const offered = async (title: string) => {
      const status = await mod.mediaRequestStatus({ title }), playing = await play({ title })
      expect(changed).toEqual([])
      return { status: [...(status.library_matches ?? []), ...(status.lookup_candidates ?? [])].map((c: any) => c.title), play: (playing.candidates ?? []).map((c: any) => c.title), said: { status, playing } }
    }
    const catalogued = (id: number, title: string, over = {}) => ({ id, mediaType: "movie", title, ...over })

    it("offers a title on the shelf once, though a number is missing on one side", async () => {
      shows = []
      onJellyfin = [inJellyfin("j1", "Movie", "Kite Wars: The Long Wind")]
      for (const list of Object.values(await offered("Kite Wars")).slice(0, 2)) expect(list).toEqual(["Kite Wars: The Long Wind"])
      onJellyfin = []
      shows = [show(1, "Kite Wars: The Deep Wind", 2, { tmdbId: undefined })]
      alsoFound = [{ id: 4005, mediaType: "tv", name: "Kite Wars: The Deep Wind", mediaInfo: { tvdbId: 2001 } }]
      for (const list of Object.values(await offered("Kite Wars")).slice(0, 2)) expect(list).toEqual(["Kite Wars: The Deep Wind"])
    })

    it("offers two films of one name from different years as two", async () => {
      shows = []
      onJellyfin = [inJellyfin("j1", "Movie", "Kite Wars: The Long Wind", undefined, 1, 1990)]
      alsoFound = [catalogued(4000, "Kite Wars: The Long Wind", { releaseDate: "2024-01-01" })]
      const { status, play: playing } = await offered("Kite Wars")
      for (const list of [status, playing]) expect(list).toEqual(["Kite Wars: The Long Wind", "Kite Wars: The Long Wind"])
    })

    it("search names each title once and adds none that lacks the words", async () => {
      const copper = { id: 4010, mediaType: "tv", name: "Copper Lane" }, harbour = { id: 4011, mediaType: "tv", name: "Harbour Lane" }
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", async (url: string, init: any) => {
        const u = new URL(url), asked = u.searchParams.get("query")
        if (u.host !== "seerr" || u.pathname !== "/api/v1/search") return answers(url, init)
        return json({ results: asked === "Watch Copper Lane" ? [copper, harbour] : asked === "Copper Lane" ? [copper] : [] })
      })
      for (const tracked of [[show(1, "Copper Lane", 2, { tmdbId: 4010 })], []]) {
        shows = tracked
        const result = await mod.mediaSearch({ query: "Watch Copper Lane season 1" })
        expect(result.items.map((i: any) => i.title)).toEqual(["Copper Lane"])
        expect(result.matched).toBe(1)
      }
    })

    it("adds nothing beside a title here that has the whole name", async () => {
      shows = [show(1, "The Last Harbour", 2), show(2, "New Kite", 2)]
      alsoFound = [{ id: 1001, mediaType: "tv", name: "The Last Harbour" }, catalogued(4020, "Pearl Harbour"), catalogued(4021, "Red Kite")]
      for (const title of ["The Last Harbour tv show", "all episodes of New Kite"]) {
        const { status, play: playing } = await offered(title)
        for (const list of [status, playing]) for (const other of ["Pearl Harbour", "Red Kite"]) expect(list).not.toContain(other)
      }
    })

    it.each(["all episodes of Kite Wars", "watch Kite Wars"])("%s names the film and the shorter show", async (title) => {
      const { status, play: playing } = await offered(title)
      for (const list of [status, playing]) expect(list).toEqual(expect.arrayContaining(["Kite", "Kite Wars: The Long Wind"]))
    })

    it("offers titles that have the words as words, not as letters inside others", async () => {
      shows = [show(1, "Teddy", 2)]
      alsoFound = ["United", "Committed", "Wanted Men", "Ted Again"].map((title, i) => catalogued(4030 + i, title))
      const { status, play: playing } = await offered("Ted")
      for (const list of [status, playing]) expect(list).toEqual(["Teddy", "Ted Again"])
    })

    it("says which are requested, and what is known of the library", async () => {
      shows = []
      alsoFound = []
      requests = ["One", "Two", "Three", "Four", "Five"].map((part, i) => ({ id: 20 + i, type: "movie", title: `Kite Wars: Part ${part}`, media: { tmdbId: 4040 + i } }))
      const { said } = await offered("Kite Wars")
      for (const c of [...said.status.library_matches, ...said.status.lookup_candidates, ...said.playing.candidates]) expect(c.match === "request" || c.request_state).toBeTruthy()
      requests = []
      shows = [show(1, "Kite", 2)]
      alsoFound = [catalogued(4000, "Kite Wars: The Long Wind")]
      expect((await play({ title: "Kite Wars" })).note).toContain("weren't found in the library")
      down = ["radarr"]
      expect((await play({ title: "Kite Wars" })).note).toContain("couldn't be read")
      const status = await mod.mediaRequestStatus({ title: "Kite Wars" })
      expect(status.note).toContain("couldn't be read")
      expect(status.lookup_candidates).toEqual([expect.objectContaining({ title: "Kite Wars: The Long Wind", in_library: null, not_in_library: null })])
    })

    it("names a show of the very name when a season is said", async () => {
      const exact = { id: 4050, mediaType: "tv", name: "Kite Wars" }
      for (const found of [[exact], [exact, ...alsoFound]]) {
        alsoFound = found
        const { status, play: playing } = await offered("Kite Wars season 1")
        for (const list of [status, playing]) expect(list).toEqual(expect.arrayContaining(found.map((r: any) => r.title ?? r.name)))
        expect((await mod.mediaSearch({ query: "Kite Wars season 1" })).items).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Kite Wars" })]))
      }
    })

    it("names what isn't here beside a library title that has the words, with a season or a year", async () => {
      shows = [show(1, "Kite Wars: The Short Wind", 2, { year: 2010 })]
      alsoFound = [{ id: 4060, mediaType: "tv", name: "Kite Wars: The Deep Wind" }]
      const season = await offered("Kite Wars season 1")
      for (const list of [season.status, season.play]) expect(list).toEqual(expect.arrayContaining(["Kite Wars: The Short Wind", "Kite Wars: The Deep Wind"]))
      alsoFound = [catalogued(4061, "Kite Wars: The Long Wind", { releaseDate: "2024-05-01" })]
      const year = await offered("Kite Wars 2024")
      for (const list of [year.status, year.play]) expect(list).toEqual(expect.arrayContaining(["Kite Wars: The Short Wind", "Kite Wars: The Long Wind"]))
    })

    it("keeps a place for both the library's titles and the others", async () => {
      const parts = Array.from({ length: 12 }, (_, i) => `Kite Wars: Part ${i + 1}`)
      shows = parts.map((title, i) => show(i + 1, title, 2))
      const many = (await offered("Kite Wars")).play
      expect(many).toHaveLength(11)
      expect(many.at(-1)).toBe("Kite Wars: The Long Wind")
      shows = [show(1, "Kite Wars: The Short Wind", 2)]
      alsoFound = parts.map((title, i) => catalogued(4070 + i, title))
      expect((await offered("Kite Wars")).play[0]).toBe("Kite Wars: The Short Wind")
    })

    it("names a title that has the words in its original name", async () => {
      alsoFound = [catalogued(4000, "The Long Wind", { originalTitle: "Kite Wars: Vent" })]
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", async (url: string, init: any) => (new URL(url).pathname === "/api/v1/search" ? json({ results: alsoFound }) : answers(url, init)))
      const { status, play: playing, said } = await offered("Kite Wars")
      for (const list of [status, playing]) expect(list).toEqual(["Kite", "The Long Wind"])
      expect(said.playing.candidates[1]).toMatchObject({ original_title: "Kite Wars: Vent" })
    })

    it("never calls a film missing that is here under another name", async () => {
      onJellyfin = [inJellyfin("j9", "Movie", "Le Vent", 4000)]
      const { said } = await offered("Kite Wars")
      expect(said.status.library_matches).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Le Vent", tmdb_id: 4000, in_jellyfin: true })]))
      expect(said.status.lookup_candidates).toEqual([])
      expect(said.playing.candidates).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Le Vent", tmdb_id: 4000 })]))
      expect(said.playing.note).not.toContain("weren't found")
      expect(await play({ tmdb_id: 4000, kind: "movie" })).toMatchObject({ playable: true, title: "Le Vent" })
    })

    it("gives both names of a title that is here under another", async () => {
      onJellyfin = [inJellyfin("j9", "Movie", "Le Vent", 4000)]
      const film = await offered("Kite Wars")
      for (const list of [film.said.status.library_matches, film.said.playing.candidates]) {
        expect(list.filter((c: any) => c.tmdb_id === 4000)).toEqual([expect.objectContaining({ title: "Le Vent", also_called: "Kite Wars: The Long Wind" })])
        expect(list.find((c: any) => c.title === "Kite")).not.toHaveProperty("also_called")
      }
      expect(film.said.playing.note).toContain("say both")
      shows = [show(1, "Amber", 2), show(2, "Silver Meadow", 2)]
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", async (url: string, init: any) => (new URL(url).pathname === "/api/v1/search" ? json({ results: [{ id: 1002, mediaType: "tv", name: "Amber Cliff" }] }) : answers(url, init)))
      for (const inJf of [[], [inJellyfin("j2", "Series", "Amber Cliff", 1002)]]) {
        onJellyfin = inJf
        for (const name of ["Amber Cliffs", "Amber Cliff", "Amber Cl"]) {
          const both = await offered(name)
          for (const list of [both.said.status.library_matches, both.said.playing.candidates]) {
            expect((list ?? []).filter((c: any) => c.tmdb_id === 1002 && c.also_called !== "Amber Cliff")).toEqual([])
          }
          if (name !== "Amber Cliff") expect(both.said.playing.candidates).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Silver Meadow", also_called: "Amber Cliff" })]))
        }
      }
    })

    describe("a title kept under another name (#349)", () => {
      const inEach = async (title: string) => {
        const { said } = await offered(title)
        return { search: await mod.mediaSearch({ query: title }), ...said }
      }
      const here = ({ search, status, playing }: any) => [search.library_matches, status.library_matches, playing.candidates]

      it.each(["Kite Wars", "Kite Wars: The Long Wind", "The Long Wind"])("every tool says it's here for %s", async (title) => {
        const kept: Array<() => void> = [
          () => { onJellyfin = [inJellyfin("j9", "Movie", "Le Vent", 4000)] },
          () => { onJellyfin = []; films = [film(7, "Le Vent", true, { tmdbId: 4000 })] },
        ]
        for (const [shelf, keep] of [[], ["Kite"]].flatMap((x) => kept.map((k) => [x, k] as const))) {
          films = []
          shows = shelf.map((name, i) => show(i + 1, name, 2))
          keep()
          const all = await inEach(title)
          for (const list of here(all)) expect(list.filter((c: any) => c.tmdb_id === 4000)).toEqual([expect.objectContaining({ title: "Le Vent", also_called: "Kite Wars: The Long Wind" })])
          for (const { note } of [all.search, all.status, all.playing]) expect(note).toContain("say both")
          expect(all.search.items).toEqual([expect.objectContaining({ tmdb_id: 4000, on_shelf: true })])
          expect(all.status.lookup_candidates).toEqual([])
          expect(all.status.diagnosis.stuck_reason).toBeNull()
          expect(all.playing).toMatchObject({ reason: "which_title" })
          expect(JSON.stringify(all)).not.toMatch(/isn't on the shelf|Submit it with media_request/u)
        }
      })

      it("still says a film that is nowhere is missing", async () => {
        shows = []
        onJellyfin = [inJellyfin("j9", "Movie", "Le Vent", 4001)]
        const { search, status, playing } = await inEach("Kite Wars: The Long Wind")
        expect(search).toMatchObject({ library_matches: [], items: [{ on_shelf: false }] })
        expect(status).toMatchObject({ library_matches: [], diagnosis: { stuck_reason: "never_requested" } })
        expect(playing).toMatchObject({ playable: false, reason: "not_on_shelf", next: "media_request" })
      })

      it("waits once for a Jellyfin that hangs", async () => {
        const answers = globalThis.fetch
        vi.stubGlobal("fetch", (url: string, init: any) => (new URL(url).host === "jellyfin" ? new Promise((_, no) => { init.signal.addEventListener("abort", () => no(init.signal.reason)) }) : answers(url, init)))
        vi.useFakeTimers()
        const limits = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
          const limit = new AbortController()
          setTimeout(() => limit.abort(Object.assign(new Error("late"), { name: "TimeoutError" })), ms)
          return limit.signal
        })
        try {
          for (const ask of [() => mod.mediaRequestStatus({ title: "Kite Wars season 1" }), () => play({ title: "Kite Wars season 1" }), () => mod.mediaSearch({ query: "Kite Wars season 1" })]) {
            const began = Date.now()
            let took = 0
            const answer = ask().then((x: any) => { took = Date.now() - began; return x })
            await vi.advanceTimersByTimeAsync(60_000)
            expect(JSON.stringify((await answer).notes)).toContain("jellyfin_unavailable")
            expect(took).toBeLessThan(9500)
          }
        } finally { limits.mockRestore(); vi.useRealTimers() }
      })

      it("keeps all ten that fit when one more is here under another name", async () => {
        const parts = Array.from({ length: 10 }, (_, i) => `Kite Wars: Part ${i + 1}`)
        shows = parts.map((title, i) => show(i + 1, title, 2))
        onJellyfin = [inJellyfin("j9", "Movie", "Le Vent", 4000)]
        for (const list of here(await inEach("Kite Wars"))) expect(list.map((c: any) => c.title).sort()).toEqual([...parts, "Le Vent"].sort())
      })

      // The two ways a film can be here under another name.
      const LE_VENT: Array<[string, () => void]> = [
        ["Radarr", () => { films = [...films, film(7, "Le Vent", true, { tmdbId: 4000, year: 2024 })] }],
        ["Jellyfin", () => { onJellyfin = [...onJellyfin, inJellyfin("j9", "Movie", "Le Vent", 4000, 1, 2024)] }],
      ]
      const longWind = catalogued(4000, "Kite Wars: The Long Wind", { releaseDate: "2024-05-01" })
      const finds = (results: any[]) => {
        const answers = globalThis.fetch
        vi.stubGlobal("fetch", async (url: string, init: any) => (new URL(url).pathname === "/api/v1/search" ? json({ results }) : answers(url, init)))
      }
      const only = (list: any[], id: number) => (list ?? []).filter((c: any) => c.tmdb_id === id)
      const NOT_HERE = /isn't on the shelf|"not_in_library":true|"on_shelf":false/u

      it.each(LE_VENT)("agrees on a year that is one off, kept by %s", async (_, keep) => {
        shows = []
        alsoFound = [longWind]
        keep()
        for (const name of ["Kite Wars", "Kite Wars: The Long Wind"]) {
          for (const year of ["", " 2024", " 2023", " (2023)"]) {
            const all = await inEach(name + year)
            for (const list of here(all)) expect([name + year, only(list, 4000).map((c: any) => c.title)]).toEqual([name + year, ["Le Vent"]])
            expect(JSON.stringify(all)).not.toMatch(NOT_HERE)
          }
          for (const list of here(await inEach(`${name} 1999`))) expect(only(list, 4000)).toEqual([])
        }
      })

      it("names the title of the same name that isn't here", async () => {
        const [old, late] = [catalogued(5001, "Amber Wharf", { releaseDate: "1990-01-01" }), catalogued(5002, "Amber Wharf", { releaseDate: "2020-01-01" })]
        const inRadarr = () => { films = [film(7, "Le Quai", true, { tmdbId: 5001, year: 1990 })]; onJellyfin = [] }
        const onlyJellyfin = () => { films = []; onJellyfin = [inJellyfin("j9", "Movie", "Le Quai", 5001, 1, 1990)] }
        shows = []
        for (const keep of [inRadarr, onlyJellyfin]) {
          for (const missing of [late, { id: 5002, mediaType: "tv", name: "Amber Wharf", firstAirDate: "2020-01-01" }]) {
            alsoFound = [old, missing]
            keep()
            const { said: { status, playing } } = await offered("Amber Wharf")
            for (const [list, answer] of [[status.library_matches, status], [playing.candidates, playing]]) {
              expect(only(list, 5001)).toEqual([expect.objectContaining({ title: "Le Quai", also_called: "Amber Wharf" })])
              expect(JSON.stringify(answer)).toMatch(/of its own \(2020, tmdb_id 5002\), and it isn't on the shelf/u)
              expect(JSON.stringify(answer)).not.toContain("tmdb_id 5001")
            }
          }
          alsoFound = [old, late]
          films = [...films, film(8, "Amber Wharf", true, { tmdbId: 5002, year: 2020 })]
          for (const title of ["Amber Wharf", "Amber Wharf 2020"]) expect(JSON.stringify(await offered(title))).not.toContain("isn't on the shelf")
        }
      })

      it("never calls a title both here and missing", async () => {
        shows = []
        const lookup = (path: string, results: any[]) => {
          const answers = globalThis.fetch
          vi.stubGlobal("fetch", async (url: string, init: any) => (new URL(url).pathname === `/api/v3${path}` ? json(results) : answers(url, init)))
        }
        const original = globalThis.fetch
        lookup("/movie/lookup", [{ title: "Kite Wars: The Long Wind", originalTitle: "Le Vent", tmdbId: 4000, year: 2024 }])
        finds([{ ...longWind, originalTitle: "Le Vent" }])
        for (const name of ["Le Vent", "Le Vent (2024)"]) {
          onJellyfin = [inJellyfin("j9", "Movie", name, undefined, 1, 2024)]
          for (const title of ["Kite Wars", "Kite Wars: The Long Wind"]) {
            const { search, status } = await inEach(title)
            for (const answer of [search, status]) {
              expect(answer.library_matches).toEqual([expect.objectContaining({ title: name })])
              expect(JSON.stringify(answer)).not.toMatch(NOT_HERE)
            }
          }
        }
        onJellyfin = []
        expect(JSON.stringify((await inEach("Kite Wars: The Long Wind")).search)).toMatch(NOT_HERE)
        vi.stubGlobal("fetch", original)
        lookup("/series/lookup", [{ title: "Kite Wars: The Deep Wind", tvdbId: 7000, year: 2024 }])
        finds([{ id: 4005, mediaType: "tv", name: "Kite Wars: The Deep Wind", firstAirDate: "2024-01-01", mediaInfo: { tvdbId: 7000 } }])
        onJellyfin = [{ ...inJellyfin("j8", "Series", "Le Vent", undefined, 1, 2024), ProviderIds: { Tvdb: "7000" } } as any]
        const { search, status } = await inEach("Kite Wars: The Deep Wind")
        for (const answer of [search, status]) {
          expect(answer.library_matches).toEqual([expect.objectContaining({ title: "Le Vent" })])
          expect(JSON.stringify(answer)).not.toMatch(NOT_HERE)
        }
      })

      describe("the title that is here, when another is told of first (#454)", () => {
        const keptAs = (name: string, id: number, year: number): Array<() => void> => [
          () => { films = [film(7, name, true, { tmdbId: id, year })]; onJellyfin = [] },
          () => { films = []; onJellyfin = [inJellyfin("j9", "Movie", name, id, 1, year)] },
        ]
        // Every title an answer names, wherever it names it.
        const told = (x: any) => [...(x.library_matches ?? []), ...(x.other_library_matches ?? []), ...(x.candidates ?? [])]

        it.each([
          ["of the same name", "Amber Wharf", 5002, () => [catalogued(5002, "Amber Wharf", { releaseDate: "2020-01-01" }), catalogued(5001, "Amber Wharf", { releaseDate: "1990-01-01" })], ["Le Quai", 5001, 1990]],
          ["of a longer name", "Kite", 5200, () => [catalogued(5200, "Kite", { releaseDate: "2020-01-01" }), longWind], ["Le Vent", 4000, 2024]],
        ] as const)("names one %s beside the requested title that hasn't come", async (_, title, wanted, known, [name, id, year]) => {
          shows = []
          requests = [{ id: 9, type: "movie", title, releaseDate: "2020-01-01", media: { tmdbId: wanted } }]
          for (const keep of keptAs(name, id, year)) {
            for (const tracked of [false, true]) {
              keep()
              if (tracked) films = [...films, film(8, title, false, { tmdbId: wanted, year: 2020 })]
              alsoFound = known()
              const all = await inEach(title)
              for (const answer of [all.search, all.status, all.playing]) expect([tracked, only(told(answer), id).map((c: any) => c.title)]).toEqual([tracked, [name]])
              expect(all.status).toMatchObject({ found: true, request: { tmdb_id: wanted } })
              expect(all.playing).toMatchObject({ playable: false, tmdb_id: wanted })
              for (const answer of [all.status, all.playing]) expect(answer.other_library_matches_note).toContain("ask which")
              if (title === "Amber Wharf") expect(await mod.mediaDiagnoseAndFix({ title })).toMatchObject({ result: "which_title" })
              expect(changed).toEqual([])
            }
          }
          // While Jellyfin can't be read, the requested one isn't said to be missing.
          films = [film(7, name, true, { tmdbId: id, year })]; onJellyfin = []; down = ["jellyfin"]
          const unsure = await inEach(title)
          for (const answer of [unsure.status, unsure.playing]) expect(answer.other_library_matches_note).toMatch(/^Whether the one above is on the shelf isn't known, but/u)
          films = []; down = []
          const { status, playing } = await inEach(title)
          for (const answer of [status, playing]) expect(answer.other_library_matches_note).toBeUndefined()
        })

        it("asks before it takes one of another year for the one they named", async () => {
          shows = []
          for (const keep of keptAs("Le Vent", 4000, 2015)) {
            for (const requested of [false, true]) {
              keep()
              requests = requested ? [{ id: 9, type: "movie", title: "Kite Wars: The Long Wind", releaseDate: "2015-05-01", media: { tmdbId: 4000 } }] : []
              finds([catalogued(4000, "Kite Wars: The Long Wind", { releaseDate: "2015-05-01", ...(requested ? { mediaInfo: { tmdbId: 4000, requests: [{ id: 9 }] } } : {}) })])
              const all = await inEach("Drachenkrieg 1980")
              expect(all.playing.playable).toBe(false)
              for (const answer of [all.search, all.status, all.playing]) {
                expect([requested, JSON.stringify(answer)]).toEqual([requested, expect.stringContaining("ask whether it's the one they mean")])
                expect(JSON.stringify(answer)).toContain("Le Vent")
              }
              for (const answer of [all.search, all.status, all.playing]) expect(JSON.stringify(answer)).toContain("It's from 2015, and they said 1980.")
            }
          }
        })

        it("looks past the first result for the one that is here", async () => {
          shows = []
          finds([catalogued(5400, "The Winter King", { releaseDate: "2015-01-01" }), longWind])
          for (const keep of keptAs("Le Vent", 4000, 2024)) {
            keep()
            const all = await inEach("Drachenkrieg")
            for (const answer of [all.search, all.status, all.playing]) {
              expect(JSON.stringify(answer)).toContain("Le Vent")
              expect(JSON.stringify(answer)).toContain("ask whether it's the one they mean")
            }
            expect(only(all.playing.candidates, 4000)).toHaveLength(1)
          }
        })
      })

      describe("a show here with only its TVDB number, which Jellyseerr doesn't name (#451)", () => {
        const deepWind = { id: 4005, mediaType: "tv", name: "Kite Wars: The Deep Wind", firstAirDate: "2024-01-01" }
        let lookup: () => any
        beforeEach(() => {
          shows = []
          finds([deepWind])
          onJellyfin = [{ ...inJellyfin("j8", "Series", "Le Vent", undefined, 2, 2024), ProviderIds: { Tvdb: "7000" } } as any]
          lookup = () => json([{ title: deepWind.name, tmdbId: 4005, tvdbId: 7000, year: 2024 }])
          const answers = globalThis.fetch
          vi.stubGlobal("fetch", async (url: string, init: any) => {
            const { pathname } = new URL(url)
            return pathname === "/api/v3/series/lookup" ? lookup() : pathname === "/api/v1/tv/4005" ? json({ id: 4005, name: deepWind.name, firstAirDate: "2024-01-01" }) : answers(url, init)
          })
        })

        it.each(["Kite Wars: The Deep Wind", "Kite Wars"])("every tool says %s is here, and gives both names", async (title) => {
          const all = await inEach(title)
          for (const list of here(all)) expect(list).toEqual([expect.objectContaining({ title: "Le Vent", also_called: deepWind.name, tmdb_id: 4005 })])
          expect(all.search.items).toEqual([expect.objectContaining({ tmdb_id: 4005, on_shelf: true })])
          expect(JSON.stringify(all)).not.toMatch(NOT_HERE)
          expect(all.status.diagnosis.stuck_reason).toBeNull()
        })

        it("and the number they hand on then plays it", async () => {
          expect(await play({ kind: "series", tmdb_id: 4005 })).toMatchObject({ playable: true, title: "Le Vent", episodes_on_disk: 2 })
          expect(await mod.mediaRequestStatus({ kind: "series", tmdb_id: 4005 })).toMatchObject({ reason: "only_in_jellyfin", library_matches: [{ title: "Le Vent" }] })
        })

        it("one with neither number in common is still missing", async () => {
          lookup = () => json([{ title: deepWind.name, tmdbId: 4005, tvdbId: 7001, year: 2024 }])
          const all = await inEach(deepWind.name)
          for (const list of here(all)) expect(list ?? []).toEqual([])
          expect(all.search.items).toEqual([expect.objectContaining({ on_shelf: false })])
          expect(all.status.diagnosis.stuck_reason).toBe("never_requested")
          expect(all.playing).toMatchObject({ reason: "not_on_shelf", next: "media_request" })
        })

        it("isn't called missing when Sonarr can't look", async () => {
          lookup = () => json({}, 503)
          const all = await inEach(deepWind.name)
          expect(all.search.items).toEqual([expect.objectContaining({ on_shelf: null })])
          expect(all.status.diagnosis.stuck_reason).toBe("library_unreadable")
          expect(all.playing).toMatchObject({ playable: false, reason: "unknown_library_unreadable", next: null })
          expect(JSON.stringify(all)).not.toMatch(NOT_HERE)
        })
      })

      it.each(LE_VENT)("offers what has the words beside a title of the very name that is nowhere, kept by %s", async (_, keep) => {
        shows = []
        alsoFound = [catalogued(5100, "Kite", { releaseDate: "2001-01-01" }), longWind]
        keep()
        const all = await inEach("Kite")
        for (const list of here(all)) expect(only(list, 4000)).toEqual([expect.objectContaining({ title: "Le Vent" })])
        for (const answer of [all.status, all.playing]) expect(JSON.stringify(answer)).toContain("tmdb_id 5100), and it isn't on the shelf")
        expect(all.search.items.map((i: any) => [i.tmdb_id, i.on_shelf])).toEqual([[5100, false], [4000, true]])
        films = [...films, film(8, "Kite", true, { tmdbId: 5100, year: 2001 })]
        expect(await play({ title: "Kite" })).toMatchObject({ playable: true, title: "Kite" })
      })

      it("search says what is here when a title of the very name comes first", async () => {
        alsoFound = [longWind, catalogued(5200, "Kite Again")]
        onJellyfin = [inJellyfin("j9", "Movie", "Le Vent", 4000, 1, 2024)]
        const search = await mod.mediaSearch({ query: "Kite" })
        expect(search.library_matches[0]).toMatchObject({ title: "Kite" })
        expect(search.items.map((i: any) => [i.tmdb_id, i.on_shelf])).toEqual([[4000, true], [5200, false]])
        down = ["jellyfin"]
        expect(JSON.stringify((await mod.mediaSearch({ query: "Kite" })).notes)).toContain("jellyfin_unavailable")
      })

      it("gives one verdict on a name only Jellyseerr's search knows", async () => {
        shows = []
        finds([longWind])
        const kept: Array<[string, () => void]> = [...LE_VENT, ["its own name", () => { onJellyfin = [inJellyfin("j9", "Movie", "Kite Wars: The Long Wind", 4000, 1, 2024)] }]]
        for (const [, keep] of kept) {
          films = []; onJellyfin = []
          keep()
          const all = await inEach("Drachenkrieg")
          expect(only(all.playing.candidates, 4000)).toHaveLength(1)
          for (const answer of [all.search, all.status]) expect(answer.library_matches).toEqual([])
          expect(all.status.diagnosis.stuck_reason).toBe("never_requested")
          for (const answer of [all.search, all.status, all.playing]) expect(JSON.stringify(answer)).toContain("ask whether it's the one they mean")
          expect(all.playing.playable).toBe(false)
        }
        films = []; onJellyfin = []
        const all = await inEach("Drachenkrieg")
        for (const list of here(all)) expect(list ?? []).toEqual([])
        expect(all.playing).toMatchObject({ playable: false, reason: "not_on_shelf" })
      })

      it("still offers to request a missing title when Jellyseerr's search gives an unrelated one that is here", async () => {
        shows = []
        films = [film(7, "The Winter King", true, { tmdbId: 5400, year: 2015 })]
        finds([catalogued(5400, "The Winter King", { releaseDate: "2015-01-01" })])
        for (const title of ["The Long Winter", "something funny for tonight"]) {
          const { search, status, playing } = await inEach(title)
          expect(status).toMatchObject({ library_matches: [], diagnosis: { stuck_reason: "never_requested" } })
          expect(JSON.stringify([search, status])).not.toContain('"match":"other_name"')
          for (const answer of [search, status, playing]) expect(JSON.stringify(answer)).toContain("or an unrelated title")
        }
      })

      it.each([["is slow", 4000], ["hangs", 5000]])("search doesn't wait for Jellyfin's whole list when the title is found, and it %s", async (_, ms) => {
        shows = []
        films = [film(7, "Red Barn", true, { tmdbId: 5500 })]
        onJellyfin = [inJellyfin("j7", "Movie", "Red Barn", 5500), inJellyfin("j9", "Movie", "Le Vent", 5502)]
        alsoFound = [catalogued(5500, "Red Barn"), catalogued(5501, "Red Barn Two"), catalogued(5502, "Red Barn Three")]
        const states = async () => { const search = await mod.mediaSearch({ query: "Red Barn" }); return { search, on: search.items.map((i: any) => i.on_shelf) } }
        expect((await states()).on).toEqual([true, false, true])
        const answers = globalThis.fetch
        vi.stubGlobal("fetch", (url: string, init: any) => {
          const u = new URL(url)
          return u.host === "jellyfin" && u.pathname === "/Items" && !u.searchParams.has("searchTerm")
            ? new Promise((done, no) => { setTimeout(() => (ms < 5000 ? done(answers(url, init)) : no(Object.assign(new Error("late"), { name: "TimeoutError" }))), ms) }) : answers(url, init)
        })
        vi.useFakeTimers()
        try {
          const began = Date.now()
          let took = 0
          const answer = states().then((x) => { took = Date.now() - began; return x })
          await vi.advanceTimersByTimeAsync(60_000)
          const { search, on } = await answer
          expect(took).toBeLessThan(2500)
          expect(on).toEqual([true, null, null])
          expect(JSON.stringify(search)).not.toContain("jellyfin_unavailable")
          expect(JSON.stringify(search)).toContain("may be here under another name")
        } finally { vi.useRealTimers() }
      })

      it("search doesn't call every title of a name here when Jellyfin has one it can't tell apart", async () => {
        shows = []
        alsoFound = [catalogued(5001, "Amber Wharf", { releaseDate: "1990-01-01" }), catalogued(5002, "Amber Wharf", { releaseDate: "2020-01-01" })]
        const on = async () => (await mod.mediaSearch({ query: "Amber Wharf" })).items.map((i: any) => i.on_shelf)
        onJellyfin = [inJellyfin("j9", "Movie", "Amber Wharf")]
        expect(await on()).toEqual([null, null])
        onJellyfin = [inJellyfin("j9", "Movie", "Amber Wharf", undefined, 1, 1990)]
        expect(await on()).toEqual([true, false])
      })

      it("doesn't count what only mentions the word as more that fit", async () => {
        films = Array.from({ length: 14 }, (_, i) => film(i + 20, `Film ${i}`, true, { overview: "All about heat." }))
        shows = [show(1, "Heat", 2)]
        alsoFound = []
        expect(JSON.stringify(await mod.mediaSearch({ query: "Heat" }))).not.toContain("aren't listed")
      })

      it.each([["La vita e chiara", "Life Is Sunny"], ["\u5343\u3068\u5343\u5c0b", "Spirited Kite"]])("gives both names when asked by the original one, %s", async (original, title) => {
        shows = []
        finds([catalogued(5300, title, { originalTitle: original, releaseDate: "1997-01-01" })])
        for (const name of [title, "Das Leben"]) {
          for (const keep of [() => { films = [film(7, name, true, { tmdbId: 5300, year: 1997 })]; onJellyfin = [] }, () => { films = []; onJellyfin = [inJellyfin("j9", "Movie", name, 5300, 1, 1997)] }]) {
            keep()
            const all = await inEach(original)
            for (const list of here(all)) expect(only(list, 5300)).toEqual([expect.objectContaining({ title: name, also_called: original })])
          }
        }
      })

      it("offers what is here beside a requested title that shares the words", async () => {
        shows = []
        requests = [{ id: 9, type: "movie", title: "Kite Wars: Quiet", media: { tmdbId: 4003 } }]
        for (const [name, keep] of [["Le Vent", LE_VENT[1][1]], ["Kite Wars: The Long Wind", () => { onJellyfin = [inJellyfin("j9", "Movie", "Kite Wars: The Long Wind", 4000, 1, 2024)] }]] as const) {
          onJellyfin = []
          alsoFound = [longWind]
          keep()
          const { said: { status, playing } } = await offered("Kite Wars")
          for (const list of [status.library_matches, playing.candidates]) {
            expect(only(list, 4000)).toEqual([expect.objectContaining({ title: name })])
            expect(only(list, 4003)).toHaveLength(1)
          }
        }
        onJellyfin = []
        alsoFound = []
        expect(await mod.mediaRequestStatus({ title: "Kite Wars" })).toMatchObject({ found: true, request: { tmdb_id: 4003 } })
      })

      it("says how many more fit than it lists", async () => {
        shows = Array.from({ length: 12 }, (_, i) => show(i + 1, `Kite Wars: Part ${i + 1}`, 2))
        alsoFound = []
        const all = await inEach("Kite Wars")
        for (const answer of [all.search, all.status, all.playing]) expect(JSON.stringify(answer)).toContain("2 more titles here fit these words and aren't listed")
        shows = shows.slice(0, 10)
        expect(JSON.stringify(await inEach("Kite Wars"))).not.toContain("aren't listed")
      })

      it("doesn't blame the library when only the look for other titles failed", async () => {
        const answers = globalThis.fetch
        let unread = (u: URL) => !u.searchParams.has("searchTerm")
        vi.stubGlobal("fetch", async (url: string, init: any) => { const u = new URL(url); return u.host === "jellyfin" && unread(u) ? json({}, 503) : answers(url, init) })
        const status = await mod.mediaRequestStatus({ title: "Kite Wars" })
        expect(status).toMatchObject({ library_matches: [{ title: "Kite" }], diagnosis: { stuck_reason: null } })
        expect(JSON.stringify(status)).not.toContain("isn't on the shelf")
        unread = () => true
        expect((await mod.mediaRequestStatus({ title: "Kite Wars" })).diagnosis.stuck_reason).toBe("library_unreadable")
      })

      it("gives the other name when that is what they misspelled", async () => {
        shows = [show(1, "Silver Meadow", 2)]
        onJellyfin = [inJellyfin("j1", "Series", "Amber Cliff", 1001)]
        alsoFound = []
        for (const list of here(await inEach("Ambr Cliff"))) expect(list).toEqual([expect.objectContaining({ title: "Silver Meadow", also_called: "Amber Cliff" })])
      })

      it("doesn't give the same name with its year as another", async () => {
        shows = [show(1, "Amber Cliff", 2, { year: 2019 })]
        onJellyfin = [inJellyfin("j1", "Series", "Amber Cliff (2019)", 1001, 2, 2019)]
        alsoFound = []
        expect((await mod.mediaSearch({ query: "Amber Cliff 2019" })).library_matches).toEqual([expect.not.objectContaining({ also_called: expect.anything() })])
        expect(JSON.stringify(await offered("Amber Cliff 2019"))).not.toContain("also_called\":")
      })
    })

    it("keeps Jellyfin's name for a show when only Jellyfin knows it by that", async () => {
      shows = [show(1, "Silver Meadow", 2)]
      onJellyfin = [inJellyfin("j1", "Series", "Amber Cliff", 1001)]
      alsoFound = []
      const { said } = await offered("Amber")
      for (const list of [said.status.library_matches, said.playing.candidates]) {
        expect(list).toEqual([expect.objectContaining({ title: "Silver Meadow", also_called: "Amber Cliff" })])
      }
      expect((await mod.mediaSearch({ query: "Silver Meadow" })).library_matches[0]).not.toHaveProperty("also_called")
    })

    it("says so when Jellyfin's whole list can't be read", async () => {
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", async (url: string, init: any) => {
        const u = new URL(url)
        return u.host === "jellyfin" && u.pathname === "/Items" && !u.searchParams.get("searchTerm") ? json({}, 503) : answers(url, init)
      })
      const { said } = await offered("Kite Wars")
      expect(said.status.lookup_candidates).toEqual([expect.objectContaining({ title: "Kite Wars: The Long Wind", in_library: null, not_in_library: null })])
      for (const { note } of [said.status, said.playing]) expect(note).toContain("couldn't be read")
    })

    it("only lets a title of the kind they said hold back the others", async () => {
      shows = [show(1, "Kite Wars", 2)]
      films = [film(7, "Kite", true)]
      const asFilm = await offered("watch Kite Wars movie")
      for (const list of [asFilm.status, asFilm.play]) expect(list).toEqual(expect.arrayContaining(["Kite", "Kite Wars: The Long Wind"]))
      shows = [show(1, "Kite", 2)]
      films = [film(7, "Kite Wars", true)]
      alsoFound = [{ id: 4080, mediaType: "tv", name: "Kite Wars: The Deep Wind" }]
      const asShow = await offered("watch Kite Wars tv show")
      for (const list of [asShow.status, asShow.play]) expect(list).toEqual(expect.arrayContaining(["Kite", "Kite Wars: The Deep Wind"]))
    })

    it.each([["Avenger Skyfall", "Avenger", "Avengers: Skyfall"], ["Kite War Long Wind", "Kite", "Kite Wars: The Long Wind"]])("%s names a title that differs by a plural", async (said, here, other) => {
      shows = [show(1, here, 2)]
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", async (url: string, init: any) => (new URL(url).pathname === "/api/v1/search" ? json({ results: [catalogued(4090, other)] }) : answers(url, init)))
      const { status, play: playing } = await offered(said)
      for (const list of [status, playing]) expect(list).toEqual([here, other])
    })

    it("says titles may be missing when only the further search fails", async () => {
      shows = [show(1, "Kite Wars: The Short Wind", 2)]
      alsoFound = []
      for (const failing of [true, false]) {
        const answers = globalThis.fetch
        vi.stubGlobal("fetch", async (url: string, init: any) => (failing && new URL(url).pathname === "/api/v1/search" && new URL(url).searchParams.get("query") === "Kite Wars" ? json({}, 503) : answers(url, init)))
        const { said } = await offered("Kite Wars season 1")
        for (const { notes } of [said.status, said.playing]) expect((notes ?? []).some((n: string) => n.startsWith("requests_unavailable"))).toBe(failing)
        vi.stubGlobal("fetch", answers)
      }
    })

    it.each(["Kite Wars 2024 season 1", "Kite Wars (2024) S01E02"])("%s names the show of that year beside one from another", async (title) => {
      shows = [show(1, "Kite Wars", 2, { year: 2010 })]
      alsoFound = [{ id: 4095, mediaType: "tv", name: "Kite Wars", firstAirDate: "2024-02-01" }]
      const { said } = await offered(title)
      for (const list of [[...said.status.library_matches, ...said.status.lookup_candidates], said.playing.candidates]) {
        expect(list).toEqual([expect.objectContaining({ tmdb_id: 1001 }), expect.objectContaining({ tmdb_id: 4095, year: 2024 })])
      }
    })

    it.each(["Elk Hunters", "Moon Harvest", "Misty Mountain", "Kids Again"])("keeps the exact Jellyseerr title %s", async (title) => {
      alsoFound = [{ id: 4002, mediaType: "movie", title }]
      shows = [show(1, title.split(" ")[0], 2)]
      expect((await mod.mediaSearch({ query: title })).items).toEqual([expect.objectContaining({ title })])
      expect((await mod.mediaRequestStatus({ title })).library_matches).toEqual([])
      expect(await play({ title })).toMatchObject({ playable: false, reason: "not_on_shelf" })
      expect(changed).toEqual([])
    })
  })

  describe("a title with a year (#211)", () => {
    beforeEach(() => {
      onJellyfin = [inJellyfin("show", "Series", "Moss Harbour", 51, 2, 2022), inJellyfin("film", "Movie", "Paper Moth", 52, 1, 2024)]
      films = [film(7, "The Glass Ferry", true, { year: 2024 }), film(8, "Tin Compass", true, { year: 2024 }), film(9, "Orbit 2024", true, { year: 2017 }), film(10, "Orbit", true, { year: 2024 })]
      shows = [show(1, "The Glass Ferry", 2, { year: 2025 }), show(2, "Copper Lane", 2, { year: 2025 })]
    })

    it.each([
      ["Moss Harbour", "Moss Harbour", "series"],
      ["Moss Harbour 2022", "Moss Harbour", "series"],
      ["Moss Harbour (2022)", "Moss Harbour", "series"],
      ["Moss Harbour from 2022", "Moss Harbour", "series"],
      ["Paper Moth 2024", "Paper Moth", "movie"],
      ["Paper Moth (2024)", "Paper Moth", "movie"],
    ])("%s is found on the Jellyfin shelf", async (title, name, kind) => {
      expect((await mod.mediaSearch({ query: title })).library_matches).toEqual(expect.arrayContaining([expect.objectContaining({ title: name })]))
      const status = await mod.mediaRequestStatus({ title })
      expect(status.library_matches).toEqual(expect.arrayContaining([expect.objectContaining({ title: name, in_jellyfin: true })]))
      expect(status.diagnosis.stuck_reason).not.toBe("never_requested")
      expect(status.diagnosis.likely_fix).not.toBe("Submit it with media_request.")
      expect(await play({ title })).toMatchObject({ playable: true, title: name, kind })
    })

    it.each(["The Glass Ferry 2024", "The Glass Ferry (2024)"])("%s selects the film, not the next year's show", async (title) => {
      expect((await mod.mediaSearch({ query: title })).library_matches).toEqual(expect.arrayContaining([expect.objectContaining({ title: "The Glass Ferry", kind: "movie" })]))
      expect(await mod.mediaRequestStatus({ title })).toMatchObject({ found: true, request: { kind: "movie", radarr_id: 7 }, file: { on_shelf: true } })
      expect(await play({ title })).toMatchObject({ playable: true, kind: "movie", tmdb_id: 3007 })
    })

    it.each(["Coper Lane 2025", "Coper Lane (2025)"])("%s offers the misspelled show without picking it", async (title) => {
      expect((await mod.mediaSearch({ query: title })).library_matches).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Copper Lane" })]))
      const status = await mod.mediaRequestStatus({ title })
      expect(status.library_matches).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Copper Lane", match: "fuzzy" })]))
      expect(status.diagnosis.stuck_reason).not.toBe("never_requested")
      expect(status.diagnosis.likely_fix).not.toBe("Submit it with media_request.")
      expect(await play({ title })).toMatchObject({ playable: false, reason: "which_title", candidates: [expect.objectContaining({ title: "Copper Lane", match: "fuzzy" })] })
    })

    it.each([
      ["Copper Lane 2025", "series", 1002],
      ["Tin Compass 2024", "movie", 3008],
      ["Orbit 2024", "movie", 3009],
      ["The Glass Ferry 2025", "series", 1001],
    ])("%s keeps its exact title and year", async (title, kind, id) => {
      expect(await mod.mediaRequestStatus({ title })).toMatchObject({ found: true, request: { kind, tmdb_id: id }, file: { on_shelf: true } })
      expect(await play({ title })).toMatchObject({ playable: true, kind, tmdb_id: id })
    })

    it("finds the existing request even when Jellyseerr's title search misses the year", async () => {
      seerrNeedsWords = true
      requests = [{ id: 9, title: "Tin Compass", status: 2, type: "movie", media: { tmdbId: 3008, externalServiceId: 8 } }]
      expect(await mod.mediaRequestStatus({ title: "Tin Compass (2024)" })).toMatchObject({ found: true, request: { id: "jellyseerr:9", radarr_id: 8 }, file: { on_shelf: true } })
    })

    it("treats a bracketed year as a qualifier when another title ends in that number", async () => {
      expect(await mod.mediaRequestStatus({ title: "Orbit (2024)" })).toMatchObject({ found: true, request: { radarr_id: 10 } })
      expect(await play({ title: "Orbit (2024)" })).toMatchObject({ playable: true, tmdb_id: 3010 })
    })

    it("does not mistake the next year's request for the one named", async () => {
      requests = [
        { id: 10, title: "The Glass Ferry", type: "tv", media: { tmdbId: 1001, externalServiceId: 1 } },
        { id: 9, title: "The Glass Ferry", type: "movie", media: { tmdbId: 3007, externalServiceId: 7 } },
      ]
      expect(await mod.mediaRequestStatus({ title: "The Glass Ferry 2024" })).toMatchObject({ found: true, request: { id: "jellyseerr:9", kind: "movie", radarr_id: 7 } })
    })

    it.each(["Fen 2017", "Fen (2017)"])("%s doesn't play a longer title that was requested", async (title) => {
      seerrNeedsWords = true
      films = [film(11, "Fen Follows", true, { year: 2014 })]
      requests = [{ id: 9, title: "Fen Follows", type: "movie", media: { tmdbId: 3011, externalServiceId: 11 } }]
      expect(await mod.mediaRequestStatus({ title })).toMatchObject({ found: false })
      expect(await play({ title })).toMatchObject({ playable: false, reason: "which_title", candidates: [expect.objectContaining({ title: "Fen Follows" })] })
    })

    it.each([
      ["2031 A Salt Odyssey", "2031: A Salt Odyssey", "movie", "1968-04-02"],
      ["Gull Street 1994", "Gull Street: 1994", "movie", "2021-07-02"],
      ["Glass Kite 2024", "Glass Kite", "movie", "2025-01-10"],
      ["Amber Lane 2025", "Amber Lane", "tv", "2023-03-01"],
    ])("finds the request for %s, which no library has yet", async (title, name, type, releaseDate) => {
      requests = [{ id: 9, title: name, type, releaseDate, media: { tmdbId: 4000 } }]
      expect(await mod.mediaRequestStatus({ title })).toMatchObject({ found: true, request: { id: "jellyseerr:9" } })
    })

    it("finds the one request when a film and a show have the same name and year", async () => {
      films = [film(7, "The Glass Ferry", false, { year: 2024 })]; shows = [show(1, "The Glass Ferry", 0, { year: 2024 })]
      requests = [{ id: 9, title: "The Glass Ferry", type: "movie", media: { tmdbId: 3007, externalServiceId: 7 } }]
      expect(await mod.mediaRequestStatus({ title: "The Glass Ferry 2024" })).toMatchObject({ found: true, request: { id: "jellyseerr:9", kind: "movie" } })
    })

    it("plays a film whose name has an episode's words before the year", async () => {
      films = [film(12, "Shut Season 2", true, { year: 2008 })]
      expect(await play({ title: "Shut Season 2 2008" })).toMatchObject({ playable: true, tmdb_id: 3012 })
    })

    it.each([
      ["Harbour Light 2049", ["Harbour Light", "tv", "2021-01-01"], ["Harbour Light 2049", "movie", "2017-10-04"]],
      ["Harbour Light 1984", ["Harbour Light", "tv", "1975-01-01"], ["Harbour Light 1984", "movie", "2020-12-16"]],
      ["Glass Kite 2024", ["The Glass Kite Murders", "movie", "2024-05-01"], ["Glass Kite", "movie", "2025-01-10"]],
    ])("%s goes by the name before the year", async (title, other, right) => {
      const of = (id: number, [name, type, releaseDate]: string[]) => ({ id, title: name, type, releaseDate, media: { tmdbId: 1000 + id, externalServiceId: id } })
      shows = [show(8, "Harbour Light", 3, { year: Number(other[2].slice(0, 4)) })]
      requests = [of(8, other), { ...of(9, right), media: { tmdbId: 4009 } }]
      expect(await mod.mediaRequestStatus({ title })).toMatchObject({ found: true, request: { id: "jellyseerr:9" } })
      expect(await play({ title })).not.toMatchObject({ playable: true })
    })

    it("goes by a longer name with the number in it before a show of the shorter name", async () => {
      shows = [show(15, "Reed Kite", 3, { year: 1997 })]; films = [film(16, "Reed Kite the Movie 2000", true, { year: 1999 })]
      requests = [{ id: 10, title: "Reed Kite", type: "tv", releaseDate: "1997-04-01", media: { tmdbId: 1015, externalServiceId: 15 } }, { id: 9, title: "Reed Kite the Movie 2000", type: "movie", releaseDate: "1999-07-17", media: { tmdbId: 3016, externalServiceId: 16 } }]
      expect(await mod.mediaRequestStatus({ title: "Reed Kite 2000" })).toMatchObject({ found: true, request: { id: "jellyseerr:9" } })
      expect(await play({ title: "Reed Kite 2000" })).toMatchObject({ playable: true, tmdb_id: 3016 })
    })

    it.each(["Copper Lane-2025", "Copper_Lane_2025", "Copper Lane/2025"])("%s still finds the show", async (title) => {
      expect(await play({ title })).toMatchObject({ playable: true, tmdb_id: 1002 })
    })

    it("says a title is requested when the film and the show of that name both are", async () => {
      films = [film(7, "The Glass Ferry", false, { year: 2024 })]; shows = [show(1, "The Glass Ferry", 0, { year: 2024 })]
      requests = [{ id: 9, title: "The Glass Ferry", type: "movie", media: { tmdbId: 3007, externalServiceId: 7 } }, { id: 10, title: "The Glass Ferry", type: "tv", media: { tmdbId: 1001, externalServiceId: 1 } }]
      expect((await mod.mediaRequestStatus({ title: "The Glass Ferry 2024" })).found).toBe(true)
      expect(await play({ title: "The Glass Ferry 2024" })).toMatchObject({ playable: false, next: "media_diagnose_and_fix" })
    })

    it("asks before playing the requested film of another year", async () => {
      films = [film(13, "Salt Plain", true, { year: 1984 })]
      requests = [{ id: 9, title: "Salt Plain", type: "movie", releaseDate: "1984-12-14", media: { tmdbId: 3013, externalServiceId: 13 } }]
      expect(await play({ title: "Salt Plain 2021" })).toMatchObject({ playable: false, reason: "which_title", candidates: [expect.objectContaining({ title: "Salt Plain", match: "other_year" })] })
    })

    it.each([
      ["Salt Plain (2024)", "Salt Plain", 2023, "Salt Plain", "2024-05-01"],
      ["Salt Plain 2024", "Salt Plain", 2023, "Salt Plain", "2024-05-01"],
      ["Salt Race 2000", "Salt Race", 1999, "Salt Race 2000", "1975-04-27"],
    ])("%s is the one requested, not the one a year off that only Jellyfin has", async (title, shelved, year, requested, releaseDate) => {
      onJellyfin = [inJellyfin("film", "Movie", shelved, 53, 1, year)]
      requests = [{ id: 9, title: requested, type: "movie", releaseDate, media: { tmdbId: 4000 } }]
      expect(await mod.mediaRequestStatus({ title })).toMatchObject({ found: true, request: { id: "jellyseerr:9" } })
      expect(await play({ title })).toMatchObject({ playable: false, reason: "not_on_shelf", tmdb_id: 4000, other_library_matches: [expect.objectContaining({ title: shelved })] })
      requests = []
      expect(await play({ title })).toMatchObject({ playable: true, title: shelved })
    })

    it("asks when the one a year off has no id to tell it from the one requested", async () => {
      onJellyfin = [inJellyfin("film", "Movie", "Salt Plain", undefined, 1, 2023)]
      requests = [{ id: 9, title: "Salt Plain", type: "movie", releaseDate: "2024-05-01", media: { tmdbId: 4000 } }]
      expect(await play({ title: "Salt Plain 2024" })).toMatchObject({ playable: false, reason: "which_title", candidates: [expect.objectContaining({ title: "Salt Plain", in_jellyfin: true }), expect.objectContaining({ tmdb_id: 4000 })] })
    })

    it("still plays a requested show when the year is a later season's", async () => {
      shows = [show(14, "Amber Lane", 3, { year: 2021 })]
      requests = [{ id: 9, title: "Amber Lane", type: "tv", releaseDate: "2021-03-01", media: { tmdbId: 1014, externalServiceId: 14 } }]
      expect(await play({ title: "Amber Lane 2025" })).toMatchObject({ playable: true, tmdb_id: 1014 })
    })

    it.each(["Moss Harbour, 2022", "Moss Harbour [2022]", "Moss.Harbour.2022"])("%s is found on the Jellyfin shelf too", async (title) => {
      expect(await play({ title })).toMatchObject({ playable: true, title: "Moss Harbour" })
    })

    it.each([
      "Moss Harbour - 2022", "Moss Harbour-2022", "Moss_Harbour_2022", "Moss Harbour ( 2022 )", "Moss Harbour {2022}", "Moss Harbour (2022-2023)", "Moss Harbour (2022-)",
      "2022 Moss Harbour", "(2022) Moss Harbour", "Moss Harbour released in 2022", "Moss Harbour (2022 TV series)", "Moss Harbour (TV series 2022)",
      "Paper Moth (2024 film)", "Paper Moth (film, 2024)", "Paper Moth (2024) {tmdb-52}",
    ])("%s is found on the Jellyfin shelf, however the year is written", async (title) => {
      const name = title.includes("Moth") ? "Paper Moth" : "Moss Harbour"
      expect(await play({ title })).toMatchObject({ playable: true, title: name })
      expect(await mod.mediaRequestStatus({ title })).toMatchObject({ library_matches: [{ title: name }], diagnosis: { stuck_reason: null } })
    })

    it.each(["the show Moss Harbour (2022)", "the movie Paper Moth (2024)", "the 2024 film Paper Moth"])("%s is asked about, since the first words can be the name's own", async (title) => {
      const name = title.includes("Moth") ? "Paper Moth" : "Moss Harbour"
      expect(await play({ title })).toMatchObject({ playable: false, reason: "which_title", candidates: [{ title: name }] })
      expect(await mod.mediaRequestStatus({ title })).toMatchObject({ library_matches: [{ title: name }], diagnosis: { stuck_reason: null } })
    })

    it("doesn't play the show when they said the film", async () => {
      expect(await play({ title: "Moss Harbour (2022 film)" })).toMatchObject({ playable: false, reason: "which_title", candidates: [{ title: "Moss Harbour", match: "other_kind" }] })
    })

    it("doesn't play the one with another id than they gave", async () => {
      expect(await play({ title: "Paper Moth (2024) {tmdb-770099}" })).toMatchObject({ playable: false, candidates: [{ title: "Paper Moth", match: "title_only" }] })
    })

    it("keeps a word like released or out in the name", async () => {
      films = [film(20, "Lantern", true, { year: 2015 })]
      expect(await play({ title: "Lantern Out 2015" })).toMatchObject({ playable: false, title: null })
      expect(await mod.mediaRequestStatus({ title: "Lantern Out 2015" })).toMatchObject({ found: false, diagnosis: { stuck_reason: "never_requested" } })
    })

    it("search says which one is of the kind they said", async () => {
      films = [film(21, "Glass Vale", true, { year: 2024 })]; shows = [show(22, "Glass Vale", 2, { year: 2024 })]
      const { library_matches } = await mod.mediaSearch({ query: "Glass Vale (2024 TV series)" })
      expect(library_matches).toEqual([expect.objectContaining({ kind: "series", match: "exact" }), expect.objectContaining({ kind: "movie", match: "other_kind" })])
    })

    describe("requested, and in no library yet, with a Jellyseerr that finds nothing by a year", () => {
      const asked = (title: string, type: string, releaseDate: string, over = {}) => ({ id: 9, title, type, releaseDate, media: { tmdbId: 4000 }, ...over })
      beforeEach(() => { films = []; shows = []; onJellyfin = []; seerrNeedsWords = true })

      it.each(["Tin Compass 1927", "Tin Compass (1927)", "Tin Compass from 1927", "Tin Compass - 1927", "Tin Compass (1927 film)"])("%s finds the request", async (title) => {
        requests = [asked("Tin Compass", "movie", "1927-01-10")]
        expect(await mod.mediaRequestStatus({ title })).toMatchObject({ found: true, request: { id: "jellyseerr:9" } })
        expect(await play({ title })).toMatchObject({ playable: false, reason: "not_on_shelf", tmdb_id: 4000, next: "media_diagnose_and_fix" })
      })

      it.each([
        ["one of another year", asked("Tin Compass", "movie", "2001-05-26"), "other_year"],
        ["one with a longer name", asked("Tin Compass Refound", "movie", "1927-05-26"), "request"],
      ])("offers %s, and doesn't say it's the one", async (_, request, match) => {
        requests = [request]
        expect(await mod.mediaRequestStatus({ title: "Tin Compass 1927" })).toMatchObject({ found: false, library_matches: [{ tmdb_id: 4000, match }], diagnosis: { stuck_reason: null } })
        expect(await play({ title: "Tin Compass 1927" })).toMatchObject({ playable: false, reason: "which_title", candidates: [{ tmdb_id: 4000, match }] })
      })

      it.each([["tv", "1978-09-17"], ["movie", "2005-01-10"]])("asks when only another %s of that name is requested, and Jellyseerr knows the one of that year", async (type, releaseDate) => {
        requests = [asked("Amber Fleet", type, releaseDate)]
        alsoFound = [{ id: 4100, mediaType: "tv", name: "Amber Fleet", firstAirDate: "2004-10-18" }]
        expect(await mod.mediaRequestStatus({ title: "Amber Fleet 2004" })).toMatchObject({ found: false, library_matches: [{ tmdb_id: 4000, match: "other_year" }] })
      })

      it("goes by a slip in a name with a year in it before a shorter name", async () => {
        requests = [asked("Harbor", "tv", "2010-01-10")]
        alsoFound = [{ id: 4200, mediaType: "movie", title: "Harbour 2049", releaseDate: "2017-10-04", mediaInfo: { status: 3 } }]
        const answers = globalThis.fetch
        vi.stubGlobal("fetch", async (url: string, init: any) => (url.includes("/movie/4200") ? json({ mediaInfo: { tmdbId: 4200, requests: [{ id: 12, status: 2 }] } }) : answers(url, init)))
        expect(await mod.mediaRequestStatus({ title: "Harbor 2049" })).toMatchObject({ found: true, request: { id: "jellyseerr:12" } })
        delete alsoFound[0].mediaInfo
        expect(await mod.mediaRequestStatus({ title: "Harbor 2049" })).toMatchObject({ found: false, library_matches: [{ title: "Harbor", match: "other_year" }] })
      })

      it("asks before a shorter name when a longer one has the number in it", async () => {
        requests = [asked("Reed Kite", "tv", "1997-01-10")]
        alsoFound = [{ id: 4300, mediaType: "movie", title: "Reed Kite the Movie 2000", releaseDate: "1999-07-17" }]
        expect(await mod.mediaRequestStatus({ title: "Reed Kite 2000" })).toMatchObject({ found: false, library_matches: [{ title: "Reed Kite", match: "other_year" }] })
      })

      it("asks when the TVDB id they gave is another show's", async () => {
        requests = [asked("Moss Harbour", "tv", "2022-01-10", { media: { tmdbId: 4000, tvdbId: 5051 } })]
        expect(await mod.mediaRequestStatus({ title: "Moss Harbour (2022) {tvdb-99}" })).toMatchObject({ found: false, library_matches: [{ tmdb_id: 4000, match: "request" }] })
        expect(await mod.mediaRequestStatus({ title: "Moss Harbour (2022) {tvdb-5051}" })).toMatchObject({ found: true, request: { id: "jellyseerr:9" } })
      })

      it("goes by the name a year off before another title Jellyseerr finds", async () => {
        requests = [asked("Tin Compass", "movie", "1927-01-10"), asked("Salt Odyssey", "movie", "2025-01-10", { id: 10, media: { tmdbId: 4001 } })]
        const answers = globalThis.fetch
        vi.stubGlobal("fetch", async (url: string, init: any) => answers(url.replace("query=Tin%20Compass%201928", "query=Salt"), init))
        expect(await mod.mediaRequestStatus({ title: "Tin Compass 1928" })).toMatchObject({ found: true, request: { id: "jellyseerr:9" } })
      })

      it("still offers what's on the shelf when the search without the year fails", async () => {
        onJellyfin = [inJellyfin("show", "Series", "Moss Harbour", undefined, 2, 2022)]
        const answers = globalThis.fetch
        vi.stubGlobal("fetch", async (url: string, init: any) => (url.includes("/search?query=Moss%20Harbour&") ? json({}, 500) : answers(url, init)))
        expect(await mod.mediaRequestStatus({ title: "Moss Harbour 2022" })).toMatchObject({ found: false, library_matches: [{ title: "Moss Harbour" }] })
      })

      it("doesn't offer a longer name of another year", async () => {
        requests = [asked("Tin Compass Refound", "movie", "2010-05-26")]
        expect(await mod.mediaRequestStatus({ title: "Tin Compass 1927" })).toMatchObject({ found: false, diagnosis: { stuck_reason: "never_requested" } })
      })

      it("doesn't say never requested when the search without the year fails", async () => {
        const answers = globalThis.fetch
        vi.stubGlobal("fetch", async (url: string, init: any) => (url.includes("/search?query=Tin%20Compass&") ? json({}, 500) : answers(url, init)))
        expect(await mod.mediaRequestStatus({ title: "Tin Compass 1927" })).toMatchObject({ found: false, reason: "requests_unavailable", diagnosis: { stuck_reason: "requests_unavailable" }, notes: [expect.stringContaining("500")] })
      })
    })

    it("doesn't call a title missing while Jellyfin is silent", async () => {
      down = ["jellyfin"]; films = []; shows = []
      const status = await mod.mediaRequestStatus({ title: "Moss Harbour (2022)" })
      expect(status.notes).toEqual(expect.arrayContaining([expect.stringContaining("jellyfin_unavailable")]))
      expect(status.lookup_candidates.every((c: any) => c.not_in_library === null)).toBe(true)
      expect(status.diagnosis).toMatchObject({ stuck_reason: "library_unreadable", likely_fix: expect.not.stringContaining("Submit it") })
    })

    it("checks Jellyseerr's year when neither release is in the library", async () => {
      films = []; shows = []; onJellyfin = []
      requests = [
        { id: 10, title: "The Glass Ferry", type: "movie", releaseDate: "2025-01-01", media: { tmdbId: 3010 } },
        { id: 9, title: "The Glass Ferry", type: "movie", releaseDate: "2024-01-01", media: { tmdbId: 3007 } },
      ]
      expect(await mod.mediaRequestStatus({ title: "The Glass Ferry 2024" })).toMatchObject({ found: true, request: { id: "jellyseerr:9" } })
    })
  })

  it("a show nobody requested plays, by title and by tmdb_id", async () => {
    shows = [show(1, "Paper Lantern", 3)]
    const there = { playable: true, kind: "series", title: "Paper Lantern", tmdb_id: 1001, episodes_on_disk: 3, episodes_total: 3, path: "/media/tv/Paper Lantern", size_bytes: 300, play_url: "https://watch.example/web/index.html#!/search.html?query=Paper%20Lantern" }
    expect(await play({ title: "paper lantern" })).toMatchObject(there)
    expect(await play({ tmdb_id: 1001 })).toMatchObject(there)
  })

  describe("regular episodes and extras", () => {
    it.each([
      { regularFiles: 3, extraFiles: 0, summary: "On the shelf and complete. Nothing is stuck." },
      { regularFiles: 3, extraFiles: 1, summary: "On the shelf and complete. Nothing is stuck." },
      { regularFiles: 2, extraFiles: 1, summary: "Partly here: 2 of 3 episodes. The rest still need grabbing." },
    ])("reports $regularFiles regular episodes on the shelf with $extraFiles extras", async ({ regularFiles, extraFiles, summary }) => {
      shows = [show(1, "Paper Lantern", regularFiles + extraFiles, {
        statistics: { episodeFileCount: regularFiles + extraFiles, episodeCount: 5, sizeOnDisk: 400 },
        seasons: [
          { seasonNumber: 0, statistics: { episodeFileCount: extraFiles, episodeCount: 2 } },
          { seasonNumber: 1, statistics: { episodeFileCount: regularFiles, episodeCount: 3 } },
        ],
      })]
      const fetchBefore = globalThis.fetch
      vi.stubGlobal("fetch", async (url: string, init: any) => new URL(url).pathname === "/api/v3/history/series"
        ? json([{ eventType: "grabbed", sourceTitle: "Paper Lantern" }])
        : fetchBefore(url, init))

      const expected = { episodes_on_disk: regularFiles, episodes_total: 3 }
      const status = await mod.mediaRequestStatus({ title: "paper lantern" })
      expect(status).toMatchObject({ file: expected, diagnosis: { summary: expect.stringContaining(summary) } })
      expect(await mod.mediaDiagnoseAndFix({ title: "paper lantern", action: "report_only" })).toMatchObject({ result: "reported", before: { file: expected, diagnosis: { summary } } })
      expect(await play({ title: "paper lantern" })).toMatchObject({ playable: true, ...expected, diagnosis: { summary: expect.stringContaining(summary) } })
      if (regularFiles === 3) {
        expect(await mod.mediaDiagnoseAndFix({ title: "paper lantern" })).toMatchObject({ action: null, result: "already_on_shelf", before: { diagnosis: { summary } } })
      }
      expect(changed).toEqual([])
    })

    it.each([0, 3])("reports an extras-only shelf with %i regular episodes due after a grab", async (total) => {
      shows = [show(1, "Paper Lantern", 1, {
        statistics: { episodeFileCount: 1, episodeCount: 2 + total },
        seasons: [{ seasonNumber: 0, statistics: { episodeFileCount: 1, episodeCount: 2 } }],
      })]
      const fetchBefore = globalThis.fetch
      vi.stubGlobal("fetch", async (url: string, init: any) => new URL(url).pathname === "/api/v3/history/series"
        ? json([{ eventType: "grabbed", sourceTitle: "Paper Lantern" }])
        : fetchBefore(url, init))
      const diagnosis = total === 0
        ? { stuck_reason: null, likely_fix: null, summary: "Only extras are on the shelf. No regular episodes are due. Nothing is stuck." }
        : { stuck_reason: "partially_imported", likely_fix: "rescan", summary: "Only extras are on the shelf: 0 of 3 regular episodes are here. The rest still need grabbing." }
      const status = await mod.mediaRequestStatus({ title: "paper lantern" })
      expect(status.file).toMatchObject({ on_shelf: true, episodes_on_disk: 0, episodes_total: total })
      expect(status.diagnosis).toMatchObject({ ...diagnosis, summary: expect.stringContaining(diagnosis.summary) })
      expect(await mod.mediaDiagnoseAndFix({ title: "paper lantern", action: "report_only" })).toMatchObject({ before: { diagnosis } })
      if (total === 0) {
        expect(await mod.mediaDiagnoseAndFix({ title: "paper lantern" })).toMatchObject({ action: null, result: "already_on_shelf", before: { diagnosis } })
      }
      expect(changed).toEqual([])
    })
  })

  it("a film or show only Jellyfin has plays, and he says its language wasn't checked", async () => {
    onJellyfin = [inJellyfin("j1", "Movie", "Glass Orchard", 55), inJellyfin("j2", "Series", "Salt Road", undefined, 4)]
    const film = { playable: true, kind: "movie", title: "Glass Orchard", tmdb_id: 55, path: "/media/Glass Orchard", size_bytes: 500, starts_in: { not_known: expect.stringContaining("read from Jellyfin and not Radarr") } }
    expect(await play({ title: "glass orchard" })).toMatchObject(film)
    expect(await play({ tmdb_id: 55 })).toMatchObject(film)
    expect(await play({ title: "salt road" })).toMatchObject({ playable: true, kind: "series", episodes_on_disk: 4, size_bytes: 200 })
  })

  it("a show Jellyfin still lists with no files left isn't on the shelf", async () => {
    onJellyfin = [inJellyfin("j2", "Series", "Salt Road", undefined, 0)]
    expect(await play({ title: "salt road" })).toMatchObject({ playable: false, reason: "not_on_shelf" })
  })

  it("a requested film Radarr hasn't got, put in the folder by hand, plays", async () => {
    films = [film(7, "Glass Orchard", false)]
    requests = [{ id: 9, status: 2, type: "movie", media: { tmdbId: 3007, externalServiceId: 7 } }]
    onJellyfin = [inJellyfin("j1", "Movie", "Orchard of Glass", 3007)]
    for (const ask of [{ title: "glass orchard" }, { tmdb_id: 3007 }, { request_id: "jellyseerr:9" }]) expect(await play(ask), JSON.stringify(ask)).toMatchObject({ playable: true, title: "Glass Orchard", size_bytes: 500, play_url: expect.stringContaining("Orchard%20of%20Glass") })
  })

  it("tracked but not downloaded isn't on the shelf, with the real reason and what to do next", async () => {
    films = [film(7, "Glass Orchard", false)]
    expect(await play({ title: "glass orchard" })).toMatchObject({ playable: false, reason: "not_on_shelf", title: "Glass Orchard", next: "media_search_now", diagnosis: { stuck_reason: expect.not.stringMatching("never_requested") } })
    requests = [{ id: 9, status: 2, type: "movie", media: { tmdbId: 3007, externalServiceId: 7 } }]
    expect(await play({ title: "glass orchard" })).toMatchObject({ playable: false, reason: "not_on_shelf", next: "media_diagnose_and_fix" })
  })

  it("a request for something with a similar name doesn't hide the title asked for", async () => {
    shows = [show(1, "Paper Lantern", 2)]
    films = [film(7, "Paper Lantern Rising", false)]
    requests = [{ id: 9, status: 2, type: "movie", media: { tmdbId: 3007, externalServiceId: 7 } }]
    expect(await play({ title: "paper lantern" })).toMatchObject({ playable: true, kind: "series", tmdb_id: 1001 })
    // Asked for by its own request, it is the one that counts.
    expect(await play({ request_id: "jellyseerr:9" })).toMatchObject({ playable: false, title: "Paper Lantern Rising" })
  })

  describe("search, fill and queue with a year (#317)", () => {
    const calls = async (kind: string, title: string) => [
      await mod.mediaSearchNow({ kind, title }),
      ...(kind === "series" ? [await mod.mediaFillMissing({ series: title })] : []),
      await mod.mediaQueue({ kind, title }),
    ]

    beforeEach(() => {
      shows = [show(1, "Quiet Ember Road", 1, { year: 2019 })]
      films = [film(2, "Red Amber Kite", false, { year: 2019 })]
    })

    it.each([
      ["series", "Quiet Ember Road 2019", "Quiet Ember Road", 1],
      ["series", "Quiet Ember Road (2019)", "Quiet Ember Road", 1],
      ["series", "Quiet Ember Road [2019]", "Quiet Ember Road", 1],
      ["series", "Quiet Ember Road 2019?", "Quiet Ember Road", 1],
      ["movie", "Red Amber Kite 2019", "Red Amber Kite", 2],
      ["movie", "Red Amber Kite (2019)", "Red Amber Kite", 2],
    ])("%s %s selects the exact name and year", async (kind, title, name, id) => {
      const answers = await calls(kind, title)
      expect(answers[0]).toMatchObject({ result: "search_started", title: name, service_id: id })
      if (kind === "series") expect(answers[1]).toMatchObject({ series: name })
      expect(answers.at(-1)).toMatchObject({ service_id: id })
    })

    it.each([
      "TITLE (2019-2021)", "TITLE (2019–2021)", "TITLE (2019–)", "TITLE 2019-2021",
      "TITLE ( 2019 )", "TITLE (2019 )", "TITLE (2019).",
      "TITLE from 2019", "2019 TITLE", "the 2019 TITLE",
      "TITLE （2019）", "TITLE {2019}", "TITLE /2019",
    ])("%s finds shows and films in each tool", async (format) => {
      for (const [kind, name, id] of [["series", "Quiet Ember Road", 1], ["movie", "Red Amber Kite", 2]] as const) {
        const answers = await calls(kind, format.replace("TITLE", name))
        expect(answers[0]).toMatchObject({ result: "search_started", title: name, service_id: id })
        if (kind === "series") expect(answers[1]).toMatchObject({ series: name })
        expect(answers.at(-1)).toMatchObject({ service_id: id })
      }
    })

    it("recognizes a year with a film label", async () => {
      const answers = await calls("movie", "Red Amber Kite (2019 film)")
      expect(answers[0]).toMatchObject({ result: "search_started", service_id: 2 })
      expect(answers.at(-1)).toMatchObject({ service_id: 2 })
    })

    it.each(["TITLE (2020–2021)", "TITLE ( 2020 )", "TITLE (2020).", "TITLE from 2020", "the 2020 TITLE", "TITLE /2020"])("%s asks for a wrong year", async (format) => {
      for (const [kind, name] of [["series", "Quiet Ember Road"], ["movie", "Red Amber Kite"]] as const) {
        for (const answer of await calls(kind, format.replace("TITLE", name))) {
          expect(answer).toMatchObject({ result: "ambiguous", candidates: expect.arrayContaining([expect.objectContaining({ title: name })]) })
        }
      }
      expect(changed).toEqual([])
    })

    it.each([
      ["series", "Quiet Ember 2019", "Quiet Ember Road"],
      ["series", "Quiet Ember (2019)", "Quiet Ember Road"],
      ["series", "Quiet Ember Road 2020", "Quiet Ember Road"],
      ["movie", "Red Amber 2019", "Red Amber Kite"],
      ["movie", "Red Amber Kite (2020)", "Red Amber Kite"],
    ])("%s %s asks rather than guessing", async (kind, title, name) => {
      for (const answer of await calls(kind, title)) {
        expect(answer).toMatchObject({ result: "ambiguous", candidates: expect.arrayContaining([expect.objectContaining({ title: name })]) })
      }
      expect(changed).toEqual([])
    })

    it.each(["series", "movie"])("asks when two %s titles share a name and year", async (kind) => {
      if (kind === "series") shows.push(show(3, "Quiet Ember Road", 1, { year: 2019 }))
      else films.push(film(3, "Red Amber Kite", false, { year: 2019 }))
      const title = kind === "series" ? "Quiet Ember Road 2019" : "Red Amber Kite 2019"
      for (const answer of await calls(kind, title)) {
        expect(answer).toMatchObject({ result: "ambiguous" })
        expect(answer.candidates.map((c: any) => c.service_id)).toEqual(expect.arrayContaining([kind === "series" ? 1 : 2, 3]))
      }
      expect(changed).toEqual([])
    })

    it("selects the exact year among same-name shows, but asks when another year is unknown", async () => {
      shows.push(show(3, "Quiet Ember Road", 1, { year: 2021 }))
      for (const answer of await calls("series", "Quiet Ember Road 2019")) expect(answer).not.toMatchObject({ result: "ambiguous" })
      expect((await calls("series", "Quiet Ember Road 2019"))[0]).toMatchObject({ result: "search_started", service_id: 1 })
      changed = []
      shows[1] = show(3, "Quiet Ember Road", 1)
      for (const answer of await calls("series", "Quiet Ember Road 2019")) {
        expect(answer).toMatchObject({ result: "ambiguous", candidates: expect.arrayContaining([expect.objectContaining({ service_id: 1 }), expect.objectContaining({ service_id: 3 })]) })
      }
      expect(changed).toEqual([])
    })

    it("offers both partial names even when only one has the year", async () => {
      shows = [show(1, "Watch Slate Cove", 1, { year: 2021 }), show(3, "Slate Cove Pilot", 1, { year: 2018 })]
      for (const title of ["Slate Cove 2021", "Slate Cove (2021–2023)", "the 2021 Slate Cove"]) {
        for (const answer of await calls("series", title)) {
          expect(answer).toMatchObject({ result: "ambiguous", candidates: expect.arrayContaining([expect.objectContaining({ service_id: 1 }), expect.objectContaining({ service_id: 3 })]) })
        }
      }
      expect(changed).toEqual([])
    })

    it("keeps a leading year that is part of the name when a year follows it", async () => {
      shows = [show(1, "2019 Tin Harbor", 1, { year: 2020 })]
      const answers = await calls("series", "2019 Tin Harbor 2020")
      expect(answers[0]).toMatchObject({ result: "search_started", service_id: 1 })
      expect(answers.at(-1)).toMatchObject({ service_id: 1 })
    })

    it("does not mistake a leading year in a title for another title's date", async () => {
      shows = [show(1, "2019 Tin Harbor", 1, { year: 2020 }), show(3, "Tin Harbor", 1, { year: 2019 })]
      for (const answer of await calls("series", "2019 Tin Harbor")) {
        expect(answer).toMatchObject({ result: "ambiguous", candidates: expect.arrayContaining([expect.objectContaining({ service_id: 1 }), expect.objectContaining({ service_id: 3 })]) })
      }
      expect(changed).toEqual([])
    })

    it("does not let a longer numbered title hide a wrong year or another partial match", async () => {
      shows = [show(1, "Quiet Ember Road", 1, { year: 2019 }), show(3, "Quiet Ember Road 2020 Returns", 1, { year: 2017 })]
      for (const title of ["Quiet Ember Road 2020", "Quiet Ember 2020"]) {
        for (const answer of await calls("series", title)) {
          expect(answer).toMatchObject({ result: "ambiguous", candidates: expect.arrayContaining([expect.objectContaining({ service_id: 1 }), expect.objectContaining({ service_id: 3 })]) })
        }
      }
      expect(changed).toEqual([])
    })

    it("does not overlook another title when its spacing differs", async () => {
      shows = [show(1, "Slate Cove", 1, { year: 2021 }), show(3, "SlateCove", 1)]
      for (const answer of await calls("series", "Slate Cove 2021")) {
        expect(answer).toMatchObject({ result: "ambiguous", candidates: expect.arrayContaining([expect.objectContaining({ service_id: 1 }), expect.objectContaining({ service_id: 3 })]) })
      }
      expect(changed).toEqual([])
    })

    it("recognizes a year written in a library title, and keeps a number that is the title", async () => {
      shows = [show(1, "Quiet Ember Road (2019)", 1), show(3, "Signal 42", 1)]
      for (const [title, id] of [["Quiet Ember Road 2019", 1], ["Signal 42", 3]] as const) {
        const answers = await calls("series", title)
        expect(answers[0]).toMatchObject({ result: "search_started", service_id: id })
        expect(answers.at(-1)).toMatchObject({ service_id: id })
      }
    })

    it("asks when the words are one title's whole name and another's name and year", async () => {
      films = [film(2, "Orbit 2024", false, { year: 2017 }), film(3, "Orbit", false, { year: 2024 })]
      for (const answer of await calls("movie", "Orbit 2024")) {
        expect(answer).toMatchObject({ result: "ambiguous" })
        expect(answer.candidates.map((c: any) => c.service_id)).toEqual([2, 3])
      }
      expect(changed).toEqual([])
      expect((await calls("movie", "Orbit (2024)"))[0]).toMatchObject({ result: "search_started", service_id: 3 })
    })

    const shelve = (kind: "series" | "movie", titles: [string, number][]) => {
      if (kind === "series") shows = titles.map(([title, year], i) => show(11 + i, title, 1, { year }))
      else films = titles.map(([title, year], i) => film(11 + i, title, false, { year }))
    }
    const goesOn = async (kind: "series" | "movie", title: string, id: number) => {
      const answers = await calls(kind, title)
      expect(answers[0]).toMatchObject({ result: "search_started", service_id: id })
      expect(answers.at(-1)).toMatchObject({ service_id: id })
      changed.length = 0
    }
    const asks = async (kind: "series" | "movie", title: string, ids: number[]) => {
      for (const answer of await calls(kind, title)) {
        expect(answer).toMatchObject({ result: "ambiguous", candidates: expect.arrayContaining(ids.map((service_id) => expect.objectContaining({ service_id }))) })
      }
      expect(changed).toEqual([])
    }

    // Name shelved, its year, and a shorter title from the year in that name.
    it.each([
      ["Road (1999-2005)", 2010, "Road", 1999], ["Road {2019}", 2021, "Road", 2019], ["Road ( 2019 )", 2020, "Road", 2019],
      ["The 1999 Ferry", 2005, "Ferry", 1999], ["Fall from 1999", 2003, "Fall", 1999], ["Road 1999-2005", 2010, "Road", 1999], ["9/2019", 2020, "9", 2019],
    ] as const)("%s, shelved just like that, goes on alone and asks beside a shorter title of that year", async (name, year, shorter, its) => {
      for (const kind of ["series", "movie"] as const) {
        shelve(kind, [[name, year]])
        await goesOn(kind, name, 11)
        await goesOn(kind, name.toUpperCase(), 11)
        shelve(kind, [[name, year], [shorter, its]])
        await asks(kind, name, [11, 12])
      }
    })

    it.each([
      ...["Road (1999–2005)", "Road (1999-2005)?", "Road (1999-2005).", "Road (1999 - 2005)", "Road(1999-2005)", "the Road (1999-2005)", "Road [1999-2005]"].map((said) => [said, "Road (1999-2005)", 2010, "Road", 1999] as const),
      ["Ada's Road {2019}", "Ada’s Road {2019}", 2021, "Ada’s Road", 2019], ["Road {2019}", "The Road {2019}", 2021, "The Road", 2019],
    ] as const)("%s is still %s, however it is typed", async (said, name, year, plain, its) => {
      for (const kind of ["series", "movie"] as const) {
        shelve(kind, [[name, year]])
        await goesOn(kind, said, 11)
        shelve(kind, [[name, year], [plain, 2015]])
        await goesOn(kind, said, 11)
        shelve(kind, [[name, year], [plain, its]])
        await asks(kind, said, [11, 12])
      }
    })

    it("takes an accent and a film label as they are typed", async () => {
      shelve("movie", [["Café Road (2019 film)", 2019], ["Café Road", 2019]])
      await asks("movie", "Cafe Road (2019 film)", [11, 12])
    })

    it.each([
      ...["Away From (1999)", "Away From 1999", "Away From [1999]", "Away From 1999-2001"].map((said) => [said, "Away From", 2005, "Away", 1999] as const),
      ["2017 Tin Hill 1999", "2017 Tin Hill", 2005, "Tin Hill 1999", 2017], ["2019 Tin Harbor 2020", "2019 Tin Harbor", 2021, "Tin Harbor 2020", 2019],
    ] as const)("%s asks when %s is here from another year", async (said, name, year, other, its) => {
      for (const kind of ["series", "movie"] as const) {
        shelve(kind, [[name, year], [other, its]])
        await asks(kind, said, [11, 12])
      }
    })

    it("keeps picking by the year where only one title fits", async () => {
      for (const kind of ["series", "movie"] as const) {
        shelve(kind, [["Tin Hill 1999", 2017], ["Tin Hill", 1999]])
        await goesOn(kind, "Tin Hill {1999}", 12)
        shelve(kind, [["2019 Tin Harbor", 2020], ["Tin Harbor", 2019]])
        await goesOn(kind, "2019 Tin Harbor 2020", 11)
        shelve(kind, [["Tin Hill 1999", 2017]])
        await goesOn(kind, "Tin Hill 1999 from 2017", 11)
        shelve(kind, [["Road (1999-2005)", 2010]])
        await goesOn(kind, "2010 Road (1999-2005)", 11)
      }
    })

    it.each(["Harbour {YEAR}", "Harbour (YEAR)", "Harbour from YEAR", "Harbour YEAR", "YEAR Harbour"])("%s finds a title shelved with a run of years", async (form) => {
      for (const kind of ["series", "movie"] as const) {
        shelve(kind, [["Harbour (2019-2021)", 2019]])
        await goesOn(kind, form.replace("YEAR", "2019"), 11)
        await asks(kind, form.replace("YEAR", "2015"), [11])
        shelve(kind, [["Harbour (2019-2021)", 2019], ["Harbour", 2019]])
        await asks(kind, form.replace("YEAR", "2019"), [11, 12])
      }
    })

    it("asks about a film shelved with a film label beside the plain title", async () => {
      shelve("movie", [["Road (2019 film)", 2019]])
      await goesOn("movie", "Road (2019 film)", 11)
      shelve("movie", [["Road (2019 film)", 2019], ["Road", 2019]])
      await asks("movie", "Road (2019 film)", [11, 12])
    })

    it.each([
      ["The 1999 Ferry", "The 1999 Ferry (2005)", 2005, "Ferry", 1999], ["Fall from 1999", "Fall from 1999 (2003)", 2003, "Fall", 1999],
      ["Road 1999-2005", "Road 1999-2005 (2010)", 2010, "Road", 1999], ["9/2019", "9/2019 (2020)", 2020, "9", 2019],
      ["2049 TinHarbour", "2049 Tin Harbour", 2005, "Tin Harbour", 2049], ["1999 Ferry", "1999 Ferry Disaster", 2005, "Ferry", 1999],
      ["The Road from 1999", "The Road from 1999 to 2005", 2006, "The Road", 1999], ["Orbit 2024", "Orbit 2024 (2017)", 2017, "Orbit", 2024],
      ["Orbit 2024", "Orbit 2024 Again", 2017, "Orbit", 2024], ["2049 Harbour", "Harbour 2049", 2017, "Harbour", 2049],
    ] as const)("%s asks when it is part of %s and another title's name and year", async (said, name, year, shorter, its) => {
      for (const kind of ["series", "movie"] as const) {
        shelve(kind, [[name, year], [shorter, its]])
        await asks(kind, said, [11, 12])
      }
    })

    it("goes on with the whole name when the shorter title is from another year", async () => {
      for (const kind of ["series", "movie"] as const) {
        shelve(kind, [["The 1999 Ferry (2005)", 2005], ["Ferry", 2015]])
        await goesOn(kind, "The 1999 Ferry", 11)
        shelve(kind, [["Harbour 2049", 2017]])
        await goesOn(kind, "2049 Harbour", 11)
        shelve(kind, [["Harbour 2049", 2017], ["Harbour", 2015]])
        await asks(kind, "2049 Harbour", [11, 12])
      }
    })

    it("doesn't take a general word after a year for a title", async () => {
      shelve("movie", [["1923", 2022], ["Glass Movie", 2010], ["Film Night", 2011]])
      for (const title of ["1923 movie", "1923 film"]) {
        for (const answer of await calls("movie", title)) {
          if (answer.candidates?.length) expect(answer.candidates).toEqual(expect.arrayContaining([expect.objectContaining({ service_id: 11 })]))
        }
      }
      shelve("series", [["1923", 2022], ["Open Season 1", 2010]])
      for (const answer of await calls("series", "1923 season 1")) {
        if (answer.candidates?.length) expect(answer.candidates).toEqual(expect.arrayContaining([expect.objectContaining({ service_id: 11 })]))
      }
      expect(changed).toEqual([])
      shelve("movie", [["2012 Movie", 2013]])
      await goesOn("movie", "2012 Movie", 11)
    })

    it.each(["the NAME from YEAR.", "NAME from YEAR.", "NAME YEAR.", "NAME /YEAR.", "NAME YEAR-2023.", "NAME from (YEAR)", "NAME (from YEAR)", "NAME from YEAR-2023", "NAME (YEAR}", "NAME （YEAR)"])(
      "%s goes on with the right year and asks about a wrong one", async (form) => {
        for (const kind of ["series", "movie"] as const) {
          shelve(kind, [["Copper Vale", 2019]])
          await goesOn(kind, form.replace("NAME", "Copper Vale").replace("YEAR", "2019"), 11)
          await asks(kind, form.replace("NAME", "Copper Vale").replace("YEAR", "2015"), [11])
        }
      })

    it("finds a name that ends in a year or in from, said with its own year", async () => {
      for (const kind of ["series", "movie"] as const) {
        for (const [name, year, said] of [["Tin Hill 1999", 2017, "2017 Tin Hill 1999"], ["Fall from 1999", 2010, "2010 Fall from 1999"], ["9/2019", 2010, "2010 9/2019"],
          ["Away From", 1999, "Away From (1999)"], ["Away From", 1999, "Away From 1999"]] as const) {
          shelve(kind, [[name, year]])
          await goesOn(kind, said, 11)
        }
        shelve(kind, [["Away From", 1999], ["Away", 1999]])
        await asks(kind, "Away from 1999", [11, 12])
      }
    })

    describe("words that are one title's whole name and another's name and year (#348)", () => {
      const both = ["series", "movie"] as const
      const outside = (kind: "series" | "movie", id: number, name: string) => ({ id, mediaType: kind === "series" ? "tv" : "movie", ...(kind === "series" ? { name } : { title: name }) })

      it.each([
        ["Road (1999-2005)", "Road 1999-2005", 2010, "Road", 1999],
        ["Road (1999-2005)", "Road (1999-2005) (US)", 2010, "Road", 1999],
        ["Road (1999-2005)", "Road (1999-2005) {tmdb-7}", 2010, "Road", 1999],
        ["Road 1999-2005", "Road (1999-2005) [tmdbid-7]", 2010, "Road", 1999],
        ["Road (2019)", "Road (2019) (US)", 2021, "Road", 2019],
        ["Fall (from 1999)", "Fall from 1999", 2003, "Fall", 1999],
        ["Fall from (1999)", "Fall from 1999", 2003, "Fall", 1999],
      ] as const)("%s asks beside %s from %s and %s from %s, and goes on when the shorter is from another year", async (said, name, year, shorter, its) => {
        for (const kind of both) {
          shelve(kind, [[name, year], [shorter, its]])
          await asks(kind, said, [11, 12])
          shelve(kind, [[name, year], [shorter, 2015]])
          await goesOn(kind, said, 11)
          // With no year known for it, the shorter one can still be the one they mean.
          shelve(kind, [[name, year], [shorter, 0]])
          await asks(kind, said, [11, 12])
        }
      })

      it.each([["Orbit 2024", "Orbit", 2024], ["The 1999 Ferry", "The Ferry", 1999], ["Fall (from 1999)", "Fall", 1999]] as const)("%s asks when that is a title outside the library", async (said, name, year) => {
        for (const kind of both) {
          shelve(kind, [[name, year]])
          await goesOn(kind, said, 11)
          const whole = said.replace(/[()]/gu, "")
          alsoFound = [outside(kind, 4900, whole), outside(kind, 4901, `${whole} Again`)]
          for (const answer of (await calls(kind, said)).slice(0, -1)) {
            expect(answer).toMatchObject({ result: "ambiguous", candidates: [{ service_id: 11 }, { title: whole, tmdb_id: 4900, not_in_library: true }] })
          }
          expect(changed).toEqual([])
          // Only what is here can be downloading, and Jellyseerr can have this name for the one that is here.
          expect(await mod.mediaQueue({ kind, title: said })).toMatchObject({ service_id: 11 })
          alsoFound = [outside(kind, kind === "series" ? 1011 : 3011, whole)]
          await goesOn(kind, said, 11)
          alsoFound = []
        }
      })

      it("offers a title here that has the whole words for its other name", async () => {
        for (const kind of both) {
          shelve(kind, [["Orbit", 2024], ["Silver Meadow", 2017]])
          alsoFound = [outside(kind, kind === "series" ? 1012 : 3012, "Orbit 2024")]
          for (const answer of await calls(kind, "Orbit 2024")) expect(answer).toMatchObject({ result: "ambiguous", candidates: [{ service_id: 11 }, { service_id: 12 }] })
          expect(changed).toEqual([])
        }
      })

      it("asks when Jellyseerr can't say whether the words are a title of their own, and not when the year is set apart", async () => {
        for (const kind of both) {
          down = ["seerr"]
          shelve(kind, [["Orbit", 2024]])
          for (const answer of (await calls(kind, "Orbit 2024")).slice(0, -1)) expect(answer).toMatchObject({ result: "ambiguous", candidates: [{ service_id: 11 }], message: expect.stringContaining("Jellyseerr couldn't say") })
          expect(changed).toEqual([])
          await goesOn(kind, "Orbit (2024)", 11)
        }
      })

      it.each([
        ["Road (2019-2021)", "Road", 2019], ["Road (from 1999)", "Road", 1999], ["2010 Road (1999-2005)", "Road (1999-2005)", 2010],
      ] as const)("%s goes on with %s from %s, whether Jellyseerr answers or not", async (said, name, year) => {
        for (const kind of both) {
          shelve(kind, [[name, year]])
          for (down of [[], ["seerr"]]) await goesOn(kind, said, 11)
          down = []
        }
      })

      it.each([["Orbit 2024", "Orbit2024", "Orbit", 2024], ["Volume Kite 2024", "Vol. Kite 2024", "Volume Kite", 2024]] as const)("%s asks about %s, spelled another way outside the library", async (said, name, here, year) => {
        for (const kind of both) {
          shelve(kind, [[here, year]])
          alsoFound = [outside(kind, 4900, name)]
          for (const answer of (await calls(kind, said)).slice(0, -1)) expect(answer).toMatchObject({ result: "ambiguous", candidates: [{ service_id: 11 }, { tmdb_id: 4900 }] })
          expect(changed).toEqual([])
          alsoFound = [outside(kind, 4900, `${name} Again`)]
          await goesOn(kind, said, 11)
          alsoFound = []
        }
      })

      it("asks about a label with no year while Jellyseerr can't say whether it is part of a name", async () => {
        for (const kind of both) {
          shelve(kind, [["Kite", 2012]])
          await goesOn(kind, `Kite (${kind})`, 11)
          down = ["seerr"]
          const answers = await calls(kind, `Kite (${kind})`)
          for (const answer of answers.slice(0, -1)) expect(answer).toMatchObject({ result: "ambiguous", candidates: [{ service_id: 11 }], message: expect.stringContaining("Jellyseerr couldn't say") })
          expect(answers.at(-1)).toMatchObject({ service_id: 11 })
          expect(changed).toEqual([])
          await goesOn(kind, `Kite (2012 ${kind})`, 11)
          down = []
        }
      })

      it("fills the season that the words and season_number both name, and asks about anything else", async () => {
        const fill = (series: string, season_number?: number) => mod.mediaFillMissing({ series, season_number })
        const asked = async (series: string, season_number?: number) => { expect(await fill(series, season_number)).toMatchObject({ result: "ambiguous" }); expect(changed).toEqual([]) }
        shelve("series", [["Copper Vale", 2019]])
        for (const said of ["Copper Vale season 1", "Copper Vale (2019) season 1", "season 1 of Copper Vale", "Copper Vale S01"]) expect(await fill(said, 1)).toMatchObject({ series: "Copper Vale" })
        changed.length = 0
        await asked("Copper Vale season 1")
        await asked("Copper Vale season 1", 2)
        await asked("Copper Vale season 1 episode 2", 1)
        await asked("Copper Vale S01E02", 1)
        alsoFound = [outside("series", 4900, "Copper Vale Season 1")]
        await asked("Copper Vale season 1", 1)
        alsoFound = []
        down = ["seerr"]
        await asked("Copper Vale season 1", 1)
        down = []
        shelve("series", [["Copper Vale", 2019], ["Copper Vale", 2005]])
        await asked("Copper Vale season 1", 1)
      })

      it.each([
        "last episode of season 1 of Copper Vale", "Copper Vale latest episode of season 1", "Copper Vale final episode of season 1", "Copper Vale new episode of season 1",
        "Copper Vale season finale season 1", "Copper Vale last two episodes of season 1", "Copper Vale episodes 3-5 season 1", "Copper Vale season 1 season 2", "last episode of Copper Vale's first season",
      ])("doesn't fill the whole season for %s", async (series) => {
        shelve("series", [["Copper Vale", 2019]])
        expect(await mod.mediaFillMissing({ series, season_number: 1 })).toMatchObject({ result: "ambiguous" })
        expect(changed).toEqual([])
      })

      it("goes on with Orbit from 2024 though Orbit 2024 Heard is outside the library, and asks when Orbit 2024 (IND) is", async () => {
        for (const kind of both) {
          shelve(kind, [["Orbit", 2024]])
          alsoFound = [outside(kind, 4900, "Orbit 2024 Heard")]
          await goesOn(kind, "Orbit 2024", 11)
          alsoFound = [outside(kind, 4900, "Orbit 2024 (IND)")]
          for (const answer of (await calls(kind, "Orbit 2024")).slice(0, -1)) expect(answer).toMatchObject({ result: "ambiguous", candidates: [{ service_id: 11 }, { tmdb_id: 4900 }] })
          expect(changed).toEqual([])
          alsoFound = []
        }
      })

      it.each(["Harbor Bob's first season", "Harbor Bob\u2019s first season"])("%s asks between Harbor Bob and Harbor Bob's, and fills the only one there is", async (series) => {
        const fill = () => mod.mediaFillMissing({ series, season_number: 1 })
        const offered = async () => ((await fill()) as { candidates: Array<{ title: string }> }).candidates.map((c) => c.title).sort()
        shelve("series", [["Harbor Bob's", 2019], ["Harbor Bob", 2015]])
        expect(await offered()).toEqual(["Harbor Bob", "Harbor Bob's"])
        for (const [here, there] of [["Harbor Bob", "Harbor Bob's"], ["Harbor Bob's", "Harbor Bob"]]) {
          shelve("series", [[here, 2019]])
          alsoFound = [outside("series", 4900, there)]
          expect(await offered()).toEqual(["Harbor Bob", "Harbor Bob's"])
          expect(changed).toEqual([])
          alsoFound = []
          expect(await fill()).toMatchObject({ series: here })
          changed.length = 0
        }
      })

      it("fills Copper Vale for Copper Vale's first season, though another show is called Copper Vales", async () => {
        const fill = () => mod.mediaFillMissing({ series: "Copper Vale's first season", season_number: 1 })
        for (const other of ["Copper Vales", "The Copper Vales"]) {
          shelve("series", [["Copper Vale", 2019]])
          alsoFound = [outside("series", 4900, other)]
          expect(await fill()).toMatchObject({ series: "Copper Vale" })
          alsoFound = []
          shelve("series", [[other, 2010], ["Copper Vale", 2019]])
          expect(await fill()).toMatchObject({ series: "Copper Vale" })
        }
        changed.length = 0
      })

      it.each(["Copper Vale's season 1", "Copper Vale\u2019s season one", "Copper Vale's s1", "season 1 of Copper Vale's", "Copper Vale's first season", "the first season of Copper Vale\u2019s", "Copper Vale\u2018s season 1", "Copper Vale\u0060s first season", "Copper Vale\u00B4s season 1"])("never fills Copper Vales for %s while the show that was said exists", async (said) => {
        const fill = () => mod.mediaFillMissing({ series: said, season_number: 1 })
        shelve("series", [["Copper Vales", 2010]])
        for (const name of ["Copper Vale", "Copper Vale's"]) {
          alsoFound = [outside("series", 4900, name)]
          expect(await fill()).toMatchObject({ result: "ambiguous" })
          expect(changed).toEqual([])
        }
        alsoFound = []
        expect(await fill()).toMatchObject({ series: "Copper Vales" })
        shelve("series", [["Copper Vales", 2010], ["Copper Vale", 2019]])
        expect((await fill()).series).not.toBe("Copper Vales")
        shelve("series", [["Copper Vale\u2018s", 2010], ["Copper Vale", 2019]])
        expect(await fill()).toMatchObject({ result: "ambiguous" })
        shelve("series", [["Copper Vale's", 2010]])
        expect(await fill()).toMatchObject({ series: "Copper Vale's" })
        changed.length = 0
      })

      it("fills Denny's for Denny's season 1, though a show called Denny is outside the library", async () => {
        shelve("series", [["Denny's", 2010]])
        alsoFound = [outside("series", 4900, "Denny")]
        expect(await mod.mediaFillMissing({ series: "Denny's season 1", season_number: 1 })).toMatchObject({ series: "Denny's" })
        changed.length = 0
      })

      it.each(["'", "\u2019", "\u2018", "\u201b", "\u02bc", "\u02b9", "\u2032", "`", "\u00b4", "\uff07"])("prefers Denny%ss when both apostrophe spellings are here", async (mark) => {
        shelve("series", [["Dennys", 2010], ["Denny's", 2011]])
        expect(await mod.mediaFillMissing({ series: `Denny${mark}s season 1`, season_number: 1 })).toMatchObject({ series: "Denny's" })
      })

      it("matches apostrophe variants without merging different names", () => {
        for (const mark of ["'", "\u2019", "\u2018", "\u201b", "\u02bc", "\u02b9", "\u2032", "`", "\u00b4", "\uff07"]) {
          expect(mod.normalizeTitle(`Denny${mark}s`)).toBe(mod.normalizeTitle("Dennys"))
        }
        expect(mod.normalizeTitle("Denny")).not.toBe(mod.normalizeTitle("Dennys"))
        expect(mod.normalizeTitle("Dennis")).not.toBe(mod.normalizeTitle("Dennys"))
      })

      it("asks between Dennys and Denny's when no apostrophe is given", async () => {
        shelve("series", [["Dennys", 2010], ["Denny's", 2011]])
        expect(await mod.mediaFillMissing({ series: "Dennys season 1", season_number: 1 })).toMatchObject({ result: "ambiguous" })
        expect(changed).toEqual([])
      })

      it("asks when more than one show has the apostrophe spelling", async () => {
        shelve("series", [["Dennys", 2010], ["Denny's", 2011], ["Denny\u2019s", 2012]])
        expect(await mod.mediaFillMissing({ series: "Denny's season 1", season_number: 1 })).toMatchObject({ result: "ambiguous" })
        expect(changed).toEqual([])
      })

      // What is shelved, what is said, and the one that is meant.
      it.each([
        [["Dennys", 2010], ["Denny's", 2011], ["Denny's", "Denny's?", " Denny's ", "The Denny's", "DENNY'S", "Denny's 2011"]],
        [["Dennys", 2010], ["Denny's (2011)", 2011], ["Denny's"]],
        [["Dennys", 2010], ["Denny's (UK)", 2011], ["Denny's"]],
        [["Dennys (2010)", 2010], ["Denny's (2011)", 2011], ["Denny's"]],
        [["Dennys {tvdb-1}", 2010], ["Denny's {tvdb-2}", 2011], ["Denny's"]],
        [["Dennys", 2011], ["Denny's", 2011], ["Denny's (2011)", "Denny's 2011"]],
        [["Dennys 2011", 2015], ["Denny's 2011", 2016], ["Denny's 2011"]],
        [["Dennys & Co", 2010], ["Denny's & Co", 2011], ["Denny's and Co"]],
        [["Dennys Cafe", 2010], ["Denny's: Caf\u00e9", 2011], ["Denny's Cafe"]],
        [["Harbor Bobs", 2010], ["Harbor Bobs'", 2011], ["Harbor Bobs'"]],
        // "Denny's (2011)" says when, and is no title called Denny's 2011.
        [["Denny's 2011", 2015], ["Dennys", 2011], ["Denny's (2011)"]],
        [["Dennys", 2011], ["Denny's (2011) (UK)", 2011], ["Denny's (2011)", "Denny's (2011 series)", "Denny's (2011 film)"]],
        [["Dennys", 2010], ["Denny's (IN)", 2011], ["Denny's"]],
        [["Dennys (Extended)", 2010], ["Denny's", 2011], ["Denny's"]],
        [["Dennys", 2011], ["Denny's 2011", 2011], ["Denny's (2011)", "Denny's (2011 series)", "Denny's (2011 film)"]],
        [["Dennys Vol 1", 2010], ["Denny's Volume 1", 2011], ["Denny's Vol 1"]],
        [["Dennys Night Owl", 2010], ["Denny's Nightowl", 2011], ["Denny's Night Owl"]],
      ] as [[string, number], [string, number], string[]][])("beside %j, goes on with %j for %j", async (other, meant, said) => {
        for (const kind of ["series", "movie"] as const) for (const known of [false, true]) {
          shelve(kind, [other, meant])
          alsoFound = known ? [other, meant].map(([title], i) => outside(kind, 4900 + i, title)) : []
          if (known) for (const [i, item] of (kind === "series" ? shows : films).entries()) item.tmdbId = 4900 + i
          for (const title of said) {
            if (title.endsWith(kind === "series" ? " film)" : " series)")) continue
            const [search, ...rest] = await calls(kind, title)
            expect(search, title).toMatchObject({ result: "search_started", service_id: 12 })
            if (kind === "series") expect(rest[0], title).toMatchObject({ series: meant[0] })
            expect(rest.at(-1), title).toMatchObject({ service_id: 12 })
          }
        }
        changed.length = 0
      })

      it.each([
        [["Dennys (2010)", 2010], ["Denny's", 2011], ["Dennys", "dennys?"]],
        [["Dennys (IN)", 2010], ["Denny's", 2011], ["Dennys"]],
        [["Dennys", 2010], ["Denny's (UK)", 2011], ["Dennys"]],
        // What is in the brackets can be the name's own, so the apostrophe alone doesn't choose.
        [["Bob's Kite (Part 1)", 2010], ["Bobs Kite (Part 2)", 2012], ["Bob's Kite", "Bob's Kite season 1"]],
        [["Bobs Kite", 2010], ["Bob's Kite (Part 2)", 2012], ["Bob's Kite", "Bob's Kite season 1"]],
        [["Dennys Night Owl", 2010], ["Denny's Nightowl", 2011], ["Dennys Night Owl"]],
        [["Harbor Bobs", 2010], ["Harbor Bobs'", 2011], ["Harbor Bobs' first season", "Harbor Bobs\u2019 season 1"]],
        [["Harbor Bob", 2010], ["Harbor Bob's", 2011], ["Harbor Bob's first season"]],
      ] as [[string, number], [string, number], string[]][])("asks between %j and %j for %j", async (one, two, said) => {
        shelve("series", [one, two])
        for (const title of said) await asks("series", title, [11, 12])
      })

      it.each(["Denny's {tvdb-101}", "Denny's [tvdbid-101]", "Denny's (IN)", "Denny's (Extended)"])("fills a season of %s for Denny's season 1", async (name) => {
        for (const others of (name.endsWith("(Extended)") ? [[]] : [[], [["Dennys", 2010]]]) as [string, number][][]) {
          shelve("series", [...others, [name, 2011]])
          expect(await mod.mediaFillMissing({ series: "Denny's season 1", season_number: 1 })).toMatchObject({ series: name })
        }
        changed.length = 0
      })

      it.each([
        ...["(Part 2)", "(Extended)", "(Part 2) (2011)", "(2011) (Part 2)"].map((after) => [2011, `Denny's ${after}`, ["Denny's (2011)", "Denny's 2011", "2011 Denny's"]]),
        ...["", " (UK)", " {tvdb-101}"].flatMap((after) => [2010, 2011].map((year) => [year, `Denny's 2011${after}`, ["Denny's"]])),
      ] as [number, string, string[]][])("asks between Dennys (%s) and %s from 2011 for %j", async (year, name, said) => {
        for (const kind of ["series", "movie"] as const) {
          shelve(kind, [["Dennys", year], [name, 2011]])
          for (const title of said) await asks(kind, title, [11, 12])
        }
      })

      it("says how to ask for the Denny's that isn't here", async () => {
        for (const kind of ["series", "movie"] as const) {
          shelve(kind, [["Dennys", 2011], ["Denny's (Part 2)", 2011]])
          alsoFound = [outside(kind, 4990, "Denny's")]
          const [search] = await calls(kind, "Denny's")
          expect(search).toMatchObject({ result: "ambiguous", message: expect.stringContaining("media_request") })
          expect(search.candidates).toHaveLength(3)
        }
        expect(changed).toEqual([])
      })

      it.each([
        [2011, "Denny's (Part 2)", "Denny's (2011)"], [2010, "Denny's 2011", "Denny's"],
      ] as const)("goes on with Dennys (%s) beside %s from 2015 for %s", async (year, name, said) => {
        for (const kind of ["series", "movie"] as const) {
          shelve(kind, [["Dennys", year], [name, 2015]])
          await goesOn(kind, said, 11)
        }
      })

      it("still asks between years and keeps to the year that was said", async () => {
        shelve("series", [["Dennys", 2010], ["Denny's (2011)", 2011], ["Denny's (2012)", 2012]])
        await asks("series", "Denny's", [12, 13])
        shelve("series", [["Dennys", 2010], ["Denny's", 2011]])
        await goesOn("series", "Denny's 2010", 11)
      })

      it("starts nothing for Copper Vale's first season finale", async () => {
        shelve("series", [["Copper Vale", 2019]])
        expect(await mod.mediaFillMissing({ series: "Copper Vale's first season finale", season_number: 1 })).toMatchObject({ result: expect.stringMatching(/^(?:ambiguous|not_found)$/u) })
        expect(changed).toEqual([])
      })

      it.each([
        ["Extreme 4x4", "Extreme 4x4 season 1", 1], ["Copper Vale", "Copper Vale season one", 1], ["Copper Vale", "first season of Copper Vale", 1], ["Copper Vale", "Copper Vale (2019 series) season 1", 1],
        ["Copper Vale", "the first season of Copper Vale", 1], ["Copper Vale", "Copper Vale, the first season", 1], ["Copper Vale", "the season 1 of Copper Vale", 1],
        ["Copper Vale", "Copper Vale's first season", 1], ["Copper Vale", "Copper Vale\u2019s 2nd season", 2], ["The Harbors", "The Harbors' first season", 1],
        ["Series 7", "Series 7 season 1", 1], ["Second Season", "Second Season season 1", 1], ["Open Season 2", "Open Season 2 season 1", 1], ["S.W.A.T.", "S.W.A.T. season 1", 1], ["The 100", "The 100 season 1", 1], ["9-1-1", "9-1-1 season 2", 2],
      ] as const)("fills that season of %s for %s", async (name, series, season_number) => {
        shelve("series", [[name, 2019]])
        expect(await mod.mediaFillMissing({ series, season_number })).toMatchObject({ series: name })
        expect(await mod.mediaFillMissing({ series: `${name} S0${season_number}E02`, season_number })).toMatchObject({ result: "ambiguous" })
      })

      it.each([
        ["Orbit 2024", "Orbit 2024 (Australia)", 2024], ["Orbit 2024", "Orbit 2024 (Australia)", 2019], ["Orbit 2024", "Orbit 2024 UK", 2024], ["Orbit 2024", "Orbit 2024 (US)", 2019],
        ["Orbit 2024", "Orbit 2024 (U.S.)", 2024], ["Orbit 2024", "Orbit 2024 U.K.", 2019], ["Orbit 2024", "Orbit 2024 Macau", 2019], ["Orbit 2024", "Orbit 2024 (Myanmar)", 2019],
        ["Orbit 2024", "Orbit 2024 (Palestine)", 2019], ["Orbit 2024", "Orbit 2024 Congo", 2019], ["Fall from 1999", "Fall from 1999 Georgia", 1999],
      ] as const)("%s asks between %s (%s) here and the title with no country, and goes on when there is none", async (said, shelved, year) => {
        for (const kind of both) {
          shelve(kind, [[shelved, year], ["Silver Meadow", 2017]])
          await goesOn(kind, said, 11)
          alsoFound = [outside(kind, 4900, said)]
          for (const answer of (await calls(kind, said)).slice(0, -1)) expect(answer).toMatchObject({ result: "ambiguous", candidates: [{ service_id: 11 }, { title: said, tmdb_id: 4900, not_in_library: true }] })
          expect(await mod.mediaQueue({ kind, title: said })).toMatchObject({ service_id: 11 })
          await goesOn(kind, shelved, 11)
          alsoFound = [outside(kind, kind === "series" ? 1012 : 3012, said)]
          for (const answer of (await calls(kind, said)).slice(0, -1)) expect(answer).toMatchObject({ result: "ambiguous", candidates: [{ service_id: 11 }, { service_id: 12 }] })
          alsoFound = []
          down = ["seerr"]
          for (const answer of (await calls(kind, said)).slice(0, -1)) expect(answer).toMatchObject({ result: "ambiguous", candidates: [{ service_id: 11 }], message: expect.stringContaining("Jellyseerr couldn't say") })
          down = []
          expect(changed).toEqual([])
          shelve(kind, [[shelved, year], [said, 2017]])
          await goesOn(kind, said, 12)
        }
      })

      it("asks which country's, and about one with its country outside the library", async () => {
        for (const kind of both) {
          shelve(kind, [["Orbit 2024 (US)", 2019], ["Orbit 2024 UK", 2020]])
          await asks(kind, "Orbit 2024", [11, 12])
          alsoFound = [outside(kind, 4900, "Orbit 2024")]
          for (const answer of (await calls(kind, "Orbit 2024")).slice(0, -1)) expect(answer).toMatchObject({ result: "ambiguous", candidates: [{ service_id: 11 }, { service_id: 12 }, { tmdb_id: 4900 }] })
          expect((await mod.mediaQueue({ kind, title: "Orbit 2024" })).candidates).toHaveLength(2)
          down = ["seerr"]
          await asks(kind, "Orbit 2024", [11, 12])
          down = []
          shelve(kind, [["Orbit 2024 (US)", 2019], ["Orbit 2024 UK", 2020], ["Silver Meadow", 2017]])
          alsoFound = [outside(kind, kind === "series" ? 1013 : 3013, "Orbit 2024")]
          for (const answer of await calls(kind, "Orbit 2024")) expect(answer).toMatchObject({ result: "ambiguous", candidates: [{ service_id: 11 }, { service_id: 12 }, { service_id: 13 }] })
          shelve(kind, [["Orbit", 2024]])
          for (const country of ["(Australia)", "(the UK)"]) {
            alsoFound = [outside(kind, 4900, `Orbit 2024 ${country}`)]
            for (const answer of (await calls(kind, "Orbit 2024")).slice(0, -1)) expect(answer).toMatchObject({ result: "ambiguous", candidates: [{ service_id: 11 }, { tmdb_id: 4900 }] })
          }
          expect(changed).toEqual([])
          alsoFound = []
        }
      })

      it.each([
        ["Kite 2012", ["Kite (2012) (US)", 2012], ["Kite (2012) (UK)", 2012], "Kite", 2012], ["Kite (2012)", ["Kite (2012) (US)", 2012], ["Kite (2012) (UK)", 2012], "Kite", 2012],
        ["Orbit 2024", ["Orbit 2024 (US)", 2019], ["Orbit 2024 UK", 2020], "Orbit", 2024],
      ] as const)("%s offers a third title that fits as name and year beside two countries' versions, %s and %s", async (said, us, uk, name, year) => {
        const dated = (kind: "series" | "movie", id: number, its: number) => ({ ...outside(kind, id, name), [kind === "series" ? "firstAirDate" : "releaseDate"]: `${its}-05-01` })
        for (const kind of both) {
          shelve(kind, [us, uk])
          alsoFound = [dated(kind, 4900, year), dated(kind, 4901, 2001)]
          for (const answer of (await calls(kind, said)).slice(0, -1)) {
            expect(answer).toMatchObject({ result: "ambiguous", candidates: [{ service_id: 11 }, { service_id: 12 }, { title: name, tmdb_id: 4900, not_in_library: true }] })
            expect(answer.candidates).toHaveLength(3)
          }
          expect((await mod.mediaQueue({ kind, title: said })).candidates).toHaveLength(2)
          shelve(kind, [us, uk, ["Silver Meadow", year]])
          alsoFound = [dated(kind, kind === "series" ? 1013 : 3013, year)]
          for (const answer of await calls(kind, said)) {
            expect(answer).toMatchObject({ result: "ambiguous", candidates: [{ service_id: 11 }, { service_id: 12 }, { service_id: 13 }] })
            expect(answer.candidates).toHaveLength(3)
          }
          alsoFound = []
          shelve(kind, [us, uk])
          for (down of [[], ["seerr"]]) await asks(kind, said, [11, 12])
          down = []
          shelve(kind, [us, uk, [said, year]])
          await goesOn(kind, said, 13)
        }
      })

      it.each(["(II)", "(III)", "(TV)", "(LA)", "(VI)", "(IT)", "(HD)", "(DVD)", "(BBC)", "CA", "IN", "(Redux)"])("Orbit 2024 asks about Orbit 2024 %s beside another Orbit", async (ending) => {
        for (const kind of both) {
          shelve(kind, [[`Orbit 2024 ${ending}`, 2010], ["Orbit", 2015]])
          await asks(kind, "Orbit 2024", [11, 12])
          shelve(kind, [[`Orbit 2024 ${ending}`, 2010], ["Orbit 2024", 2015]])
          await goesOn(kind, "Orbit 2024", 12)
        }
      })

      it.each(["CA", "IN", "LA", "IT", "(LA)", "(IT)"])("asks about a title that goes on with %s, which can be a country's", async (code) => {
        for (const kind of both) {
          shelve(kind, [[`Road (1999-2005) ${code}`, 2010], ["Road", 1999]])
          await asks(kind, "Road (1999-2005)", [11, 12])
          shelve(kind, [[`Orbit 2024 (US)`, 2019], [`Orbit 2024 ${code}`, 2010]])
          await asks(kind, "Orbit 2024", [11, 12])
          shelve(kind, [["Orbit", 2024]])
          alsoFound = [outside(kind, 4900, `Orbit 2024 ${code}`)]
          for (const answer of (await calls(kind, "Orbit 2024")).slice(0, -1)) expect(answer).toMatchObject({ result: "ambiguous", candidates: [{ service_id: 11 }, { tmdb_id: 4900 }] })
          expect(changed).toEqual([])
          await goesOn(kind, "Orbit (2024)", 11)
          alsoFound = []
        }
      })

      it.each(["L.A.", "M.D.", "LA", "IT", "Redux", "Heard", "Wallis", "Turks", "St. Vincent", "Saint Vincent", "St. Pierre", "South Georgia", "(MAC)", "(PER)", "(AND)", "(COM)", "(DVD)", "(BBC)", "(III)"])("Orbit 2024 asks about Orbit 2024 %s, whose ending is no country", async (ending) => {
        for (const kind of both) {
          shelve(kind, [[`Orbit 2024 ${ending}`, 2010], ["Orbit", 2015]])
          await asks(kind, "Orbit 2024", [11, 12])
        }
      })

      it.each(["{tmdb-7}", "[tmdb-7]"])("Orbit 2024 is the one tagged %s, not the one with a country", async (tag) => {
        for (const kind of both) {
          shelve(kind, [[`Orbit 2024 ${tag}`, 2017], ["Orbit 2024 (UK)", 2019]])
          await goesOn(kind, "Orbit 2024", 11)
        }
      })

      it.each(["(Australia)", "(United Kingdom)", "(the Netherlands)", "Australia", "US", "(Ireland) (GB)", "(the US)", "(The USA)", "(usa)", "us", "u.s.", "(Bosnia)", "(Saint Lucia)", "(Trinidad)", "(Russian Federation)", "(Viet Nam)",
        "(US)", "(UK)", "(AU)", "(NZ)", "(CA)", "(GBR)", "DE", "BR", "SE", "MX", "(US / UK)", "(UK & Ireland)", "(US/IT)", "(Antigua)", "(Antigua and Barbuda)", "(Cabo Verde)", "(IND)", "(NOR)", "(TUR)", "(BEL)", "(FIN)", "(PRT)", "(AUS)",
        "(St. Vincent & the Grenadines)", "(Saint Vincent and the Grenadines)"])("Road (1999-2005) asks beside one shelved with %s after it", async (country) => {
        for (const kind of both) {
          shelve(kind, [[`Road (1999-2005) ${country}`, 2010], ["Road", 1999]])
          await asks(kind, "Road (1999-2005)", [11, 12])
          shelve(kind, [[`Road (1999-2005) ${country}`, 2010], ["Road", 2015]])
          await goesOn(kind, "Road (1999-2005)", 11)
        }
      })

      it.each(["(MAC)", "(PER)", "(AND)", "(COM)", "(St. Pierre)", "(US & St. Vincent)"])("Road (1999-2005) asks beside one shelved with %s after it, which may be a country", async (ending) => {
        for (const kind of both) {
          shelve(kind, [[`Road (1999-2005) ${ending}`, 2010], ["Road", 1999]])
          await asks(kind, "Road (1999-2005)", [11, 12])
        }
      })

      it.each(["(Redux)", "Redux", "VI"])("Road (1999-2005) is Road from 1999 beside a title that goes on with %s", async (more) => {
        for (const kind of both) {
          shelve(kind, [[`Road (1999-2005) ${more}`, 2010], ["Road", 1999]])
          await goesOn(kind, "Road (1999-2005)", 12)
        }
      })

      it.each(["Orbit (2024)", "Orbit [2024]", "Orbit (2024–)"])("%s is Orbit from 2024, not a title called Orbit 2024", async (said) => {
        for (const kind of both) {
          shelve(kind, [["Orbit 2024", 2017], ["Orbit", 2024]])
          await goesOn(kind, said, 12)
          alsoFound = [outside(kind, 4900, "Orbit 2024")]
          await goesOn(kind, said, 12)
          alsoFound = []
        }
      })

      it.each([
        ["Away From 1999", "Away From", 1999, "Away", 2005], ["Away From (1999)", "Away From", 1999, "Away", 2005],
        ["2019 Tin Harbor 2020", "2019 Tin Harbor", 2020, "Tin Harbor 2020", 2015],
      ] as const)("%s is %s from %s, though %s from %s is here", async (said, name, year, other, its) => {
        for (const kind of both) {
          shelve(kind, [[name, year], [other, its]])
          await goesOn(kind, said, 11)
          shelve(kind, [[name, year], [other, 0]])
          await asks(kind, said, [11, 12])
        }
      })

      it("takes a label for the kind in brackets, and asks when it is the other kind", async () => {
        for (const kind of both) {
          const [mine, other] = kind === "series" ? ["series", "film"] : ["film", "TV series"]
          shelve(kind, [["Copper Vale", 2019]])
          for (const said of [`Copper Vale (2019 ${mine})`, `Copper Vale (${mine})`, `Copper Vale (2019-2021 ${mine})`]) await goesOn(kind, said, 11)
          for (const said of [`Copper Vale (2015 ${mine})`, `Copper Vale (2019 ${other})`, `Copper Vale (${other})`]) await asks(kind, said, [11])
        }
        shelve("series", [["Copper Vale", 2019]])
        await goesOn("series", "Copper Vale (2019 TV series)", 11)
      })

      it.each(["Copper Vale season 1", "Copper Vale (2019) season 1", "season 1 of Copper Vale", "Copper Vale season 1 (2019)"])("%s offers the show, and shows its queue", async (said) => {
        shelve("series", [["Copper Vale", 2019], ["Silver Meadow", 2018]])
        const [search, fill, queue] = await calls("series", said)
        for (const answer of [search, fill]) expect(answer).toMatchObject({ result: "ambiguous", candidates: [{ service_id: 11 }], message: expect.stringContaining("the whole show") })
        expect(fill.message).toContain("season_number")
        expect(queue).toMatchObject({ service_id: 11 })
        expect(changed).toEqual([])
        shelve("movie", [["Copper Vale", 2019]])
        await asks("movie", said, [11])
      })

      it("asks about a season of a show from another year, or of two shows, for the queue too", async () => {
        shelve("series", [["Copper Vale", 2019]])
        await asks("series", "Copper Vale (2015) season 1", [11])
        shelve("series", [["Copper Vale", 2019], ["Copper Vale", 2005]])
        await asks("series", "Copper Vale season 1", [11, 12])
      })

      it.each(["2015 British KIND", "2015, KIND", "2015 animated KIND", "2015 US TV KIND", "2015 limited KIND", "2015/16 KIND"])("takes the year out of the label (%s)", async (label) => {
        for (const kind of both) {
          const said = `Copper Vale (${label.replace("KIND", kind)})`
          shelve(kind, [["Copper Vale", 2019]])
          await asks(kind, said, [11])
          shelve(kind, [["Copper Vale", 2019], ["Copper Vale", 2015]])
          await goesOn(kind, said, 12)
        }
      })

      it.each([
        ["Road (2019)", "Road (2019) (US)", 2021, "Road", 2019],
        ["Road (1999-2005)", "Road (1999-2005) (US)", 2010, "Road", 1999], ["Road (1999-2005)", "Road 1999-2005", 2010, "Road", 1999],
        ["Road (1999-2005)", "Road (1999-2005) {tmdb-7}", 2010, "Road", 1999], ["Fall (from 1999)", "Fall from 1999", 2003, "Fall", 1999],
      ] as const)("%s asks between %s from %s here and %s from %s outside the library", async (said, shelved, its, name, year) => {
        for (const kind of both) {
          shelve(kind, [[shelved, its]])
          await goesOn(kind, said, 11)
          alsoFound = [{ ...outside(kind, 4900, name), [kind === "series" ? "firstAirDate" : "releaseDate"]: `${year}-03-04` }]
          for (const answer of (await calls(kind, said)).slice(0, -1)) {
            expect(answer).toMatchObject({ result: "ambiguous", candidates: [{ service_id: 11 }, { title: name, tmdb_id: 4900, not_in_library: true }] })
          }
          expect(changed).toEqual([])
          await goesOn(kind, shelved, 11)
          alsoFound = []
        }
      })

      it.each([
        ["Open Season 2", "Open", "Open Season 2"], ["Extreme 4x4", "Extreme", "Extreme 4x4"], ["Galaxy S8", "Galaxy", "Galaxy S8"], ["Harbour Episode 1", "Harbour", "Harbour Episode 1"],
        ["Kite (movie)", "Kite", "Kite Movie"], ["Kite (series)", "Kite", "Kite Series"],
      ] as const)("%s offers the title of that name outside the library, not only %s", async (said, here, name) => {
        for (const kind of both) {
          shelve(kind, [[here, 2012]])
          alsoFound = [outside(kind, 4900, name)]
          const answers = await calls(kind, said)
          for (const answer of name.startsWith("Kite") ? answers.slice(0, -1) : answers) {
            expect(answer).toMatchObject({ result: "ambiguous", candidates: expect.arrayContaining([expect.objectContaining({ title: name, tmdb_id: 4900, not_in_library: true })]), message: expect.stringContaining("media_request") })
          }
          expect(changed).toEqual([])
          shelve(kind, [[here, 2012], [name, 2014]])
          alsoFound = []
          if (said === name) await goesOn(kind, said, 12)
        }
      })

      it.each(["s01 ", "S01E01 ", "season "])("answers soon when the words are %s over and over", async (word) => {
        shelve("series", Array.from({ length: 1000 }, (_, i) => [`Harbor Tale ${i}`, 2000 + (i % 20)]))
        const before = process.cpuUsage()
        await mod.mediaQueue({ kind: "series", title: word.repeat(Math.ceil(2000 / word.length)).slice(0, 2000) })
        const { user, system } = process.cpuUsage(before)
        expect((user + system) / 1e6).toBeLessThan(3)
      })

      it("keeps the year said with a season", async () => {
        shelve("series", [["Copper Vale 2019", 2023], ["Copper Vale", 2019]])
        await asks("series", "Copper Vale 2019 season 1", [11, 12])
        const offered = async (said: string, id: number) => {
          const [search, fill, queue] = await calls("series", said)
          for (const answer of [search, fill]) expect(answer).toMatchObject({ result: "ambiguous", candidates: [{ service_id: id }] })
          expect(search.candidates).toHaveLength(1)
          expect(queue).toMatchObject({ service_id: id })
          expect(changed).toEqual([])
        }
        await offered("Copper Vale (2019) season 1", 12)
        shelve("series", [["Copper Vale", 2019], ["Copper Vale", 2005]])
        await offered("Copper Vale (2019) season 1", 11)
        shelve("series", [["Copper Vale", 2019]])
        for (const said of ["Copper Vale (2019 series) season 1", "Copper Vale season 1 (2019 series)", "Copper Vale (2019-2021) season 1"]) {
          await offered(said, 11)
          await asks("series", said.replace("2019", "2015"), [11])
        }
      })

      it.each([
        ["Road (1999-2005)", "Road (1999-2005) (IE)", "Road"], ["Road (1999-2005)", "Road (1999-2005) (DE)", "Road"], ["Road (1999-2005)", "Road (1999-2005) (USA)", "Road"],
        ["Road (1999-2005)", "Road {tmdb-7} (1999-2005)", "Road"], ["Fall (from 1999)", "Fall from 1999 (IE)", "Fall"],
      ] as const)("%s asks between %s and %s from 1999", async (said, dressed, name) => {
        for (const kind of both) {
          shelve(kind, [[dressed, 2010], [name, 1999]])
          await asks(kind, said, [11, 12])
        }
      })
    })

    it("asks when a show's name is another show's name and year", async () => {
      shows = [show(1, "Tin Hill 1999", 1, { year: 2017 }), show(3, "Tin Hill", 1, { year: 1999 })]
      for (const answer of await calls("series", "Tin Hill 1999")) {
        expect(answer).toMatchObject({ result: "ambiguous", candidates: expect.arrayContaining([expect.objectContaining({ service_id: 1 }), expect.objectContaining({ service_id: 3 })]) })
      }
      expect(changed).toEqual([])
    })

    it("goes on with a title said exactly as it is shelved, though its service has another year for it", async () => {
      shows = [show(1, "Quiet Ember Road (2019)", 1, { year: 2020 })]
      for (const title of ["Quiet Ember Road (2019)", "Quiet Ember Road 2019", "Quiet Ember Road (2020)"]) {
        const answers = await calls("series", title)
        expect(answers[0]).toMatchObject({ result: "search_started", service_id: 1 })
        expect(answers.at(-1)).toMatchObject({ service_id: 1 })
      }
    })

    it("keeps a number that ends a title's own name, with or without its year after it", async () => {
      films = [film(2, "Orbit 2024", false, { year: 2017 }), film(3, "Orbit", false, { year: 2010 })]
      for (const [title, id] of [["Orbit 2024", 2], ["Orbit 2024 (2017)", 2], ["Orbit 2010", 3]] as const) {
        const answers = await calls("movie", title)
        expect(answers[0]).toMatchObject({ result: "search_started", service_id: id })
        expect(answers.at(-1)).toMatchObject({ service_id: id })
      }
    })
  })

  describe("search and fill, by words two titles share (#305)", () => {
    beforeEach(() => {
      shows = [show(1, "Watch Slate Cove", 1), show(2, "Slate Cove Pilot", 1), show(3, "Copper Lane", 1)]
      films = [film(4, "Red Amber Kite", false), film(5, "Amber Kite Returns", false)]
    })
    const each = async (title: string, more = {}) => [await mod.mediaSearchNow({ kind: "series", title }), await mod.mediaFillMissing({ series: title, ...more })]
    const both = (...titles: string[]) => expect.arrayContaining(titles.map((title) => expect.objectContaining({ title, service_id: expect.any(Number) })))

    it.each(["Slate Cove", "slate cove", "Slate-Cove", "the Slate Cove", "Slate Cov"])("%s: starts nothing and offers both shows, in either order", async (title) => {
      for (let i = 0; i < 2; i++, shows.reverse()) {
        for (const answer of [...await each(title), (await each(title, { season_number: 1 }))[1]]) {
          expect(answer).toMatchObject({ result: "ambiguous", candidates: both("Watch Slate Cove", "Slate Cove Pilot"), message: expect.stringContaining("Nothing was started") })
          expect(answer.candidates).toHaveLength(2)
        }
      }
      expect(changed).toEqual([])
      expect(fetched.some((url) => /\/(?:episode|release)/u.test(url))).toBe(false)
    })

    it("asks about two films, and whose downloads are meant", async () => {
      expect(await mod.mediaSearchNow({ kind: "movie", title: "Amber Kite" })).toMatchObject({ result: "ambiguous", candidates: both("Red Amber Kite", "Amber Kite Returns") })
      expect(await mod.mediaQueue({ kind: "series", title: "Slate Cove" })).toMatchObject({ result: "ambiguous", candidates: both("Watch Slate Cove", "Slate Cove Pilot") })
      expect(changed).toEqual([])
    })

    it("asks which of the two when Jellyseerr is down", async () => {
      down = ["seerr"]
      for (const answer of await each("Slate Cove")) expect(answer).toMatchObject({ result: "ambiguous", message: expect.stringContaining("More than one title") })
      expect(changed).toEqual([])
    })

    it("offers the title that is only those words too, when it isn't here", async () => {
      alsoFound = [{ id: 77, mediaType: "tv", name: "Slate Cove", firstAirDate: "2010-03-04" }]
      for (const answer of await each("Slate Cove")) expect(answer).toMatchObject({ result: "ambiguous", candidates: expect.arrayContaining([expect.objectContaining({ tmdb_id: 77, not_in_library: true }), expect.objectContaining({ service_id: 1 }), expect.objectContaining({ service_id: 2 })]) })
    })

    it.each([[1, "Watch Slate Cove"], [2, "Slate Cove Pilot"]])("goes to show %i when the words are its other name, for its downloads too", async (id, title) => {
      alsoFound = [{ id: 1000 + id, mediaType: "tv", name: "Slate Cove" }]
      const [search, fill] = await each("Slate Cove")
      expect(search).toMatchObject({ result: "search_started", title })
      expect(fill).toMatchObject({ series: title })
      expect(await mod.mediaQueue({ kind: "series", title: "Slate Cove" })).toMatchObject({ service_id: id })
    })

    it("still asks whose downloads are meant when Jellyseerr is down", async () => {
      down = ["seerr"]
      expect(await mod.mediaQueue({ kind: "series", title: "Slate Cove" })).toMatchObject({ result: "ambiguous", candidates: both("Watch Slate Cove", "Slate Cove Pilot") })
    })

    it.each([[1, "Watch Slate Cove"], [2, "Slate Cove Pilot"]])("starts show %i once they have chosen it, asked as he was told to", async (id, title) => {
      expect((await mod.mediaSearchNow({ kind: "series", title: "Slate Cove" })).message).toContain("call again with its service_id and no title")
      expect((await mod.mediaFillMissing({ series: "Slate Cove" })).message).toContain("call again with its service_id and no series")
      expect(await mod.mediaSearchNow({ kind: "series", service_id: id })).toMatchObject({ result: "search_started", title })
      expect(await mod.mediaFillMissing({ service_id: id })).toMatchObject({ series: title })
    })

    it.each([["with", false], ["without", true]])("doesn't let spacing choose, %s Jellyseerr", async (_, without) => {
      if (without) {
        const path = process.env.SANCTUARY_MEDIA_CREDENTIALS!, { jellyseerr: _gone, ...others } = JSON.parse(readFileSync(path, "utf8"))
        writeFileSync(path, JSON.stringify(others))
        vi.resetModules()
        // @ts-expect-error - untyped hand-written module deployed verbatim
        mod = await import("../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")
      }
      shows = [show(1, "Watch SlateCove", 1), show(2, "Slate Cove Pilot", 1), show(3, "\u5287\u5834\u7248\u9280\u306e\u6ce2", 1), show(4, "\u9280\u306e\u6ce2 \u7121\u9650", 1)]
      for (const title of ["Slate Cove", "SlateCove", "\u9280\u306e\u6ce2"]) {
        for (const answer of [...await each(title), await mod.mediaQueue({ kind: "series", title })]) {
          expect(answer).toMatchObject({ result: "ambiguous" })
          expect(answer.candidates).toHaveLength(2)
        }
      }
      expect(changed).toEqual([])
      // One whose whole name it is, but for the space, is the one they mean.
      shows[0] = show(1, "SlateCove", 1)
      expect(await mod.mediaSearchNow({ kind: "series", title: "Slate Cove" })).toMatchObject({ result: "search_started", title: "SlateCove" })
      expect(await mod.mediaFillMissing({ series: "Slate Cove" })).toMatchObject({ series: "SlateCove" })
      expect(await mod.mediaQueue({ kind: "series", title: "Slate Cove" })).toMatchObject({ service_id: 1 })
    })

    it.each([
      ["two of a name, by year", [show(1, "Harbour Doctor (1963)", 1), show(2, "Harbour Doctor (2005)", 1)], ["Harbour Doctor"], [[1002, "Harbour Doctor"]]],
      ["two of a name, by country", [show(1, "Quay Office (UK)", 1), show(2, "Quay Office (US)", 1)], ["Quay Office"], [[1002, "Quay Office"]]],
      ["two of the very same name", [show(1, "Orbit", 1), show(2, "Orbit", 1)], ["Orbit"], [[1002, "Orbit"]]],
      ["one Sonarr has no TMDB number for", [show(1, "Harbour Doctor (1963)", 1, { tmdbId: undefined }), show(2, "Harbour Doctor (2005)", 1)], ["Harbour Doctor"], [[1001, "Harbour Doctor"], [1002, "Harbour Doctor"]]],
      ["one with the words apart, in another order", [show(1, "Harbour Doctor", 1), show(2, "Doc of Old Harbour", 1)], ["Harbour Doc"], []],
      ["one with the words together and one with them apart", [show(1, "Old Red Kite", 1), show(2, "Red Amber Kite", 1)], ["Red Kite"], []],
      ["one that begins with the words and one with them apart", [show(1, "Red Kite Returns", 1), show(2, "Red Amber Kite", 1)], ["Red Kite"], []],
      ["vol. and volume", [show(1, "Slate Volume 1: Dawn", 1), show(2, "Watch Slate Vol. 1", 1)], ["Slate Vol 1", "Slate Volume 1"], []],
    ] as [string, any[], string[], [number, string][]][])("asks between %s", async (_, here, titles, found) => {
      shows = here
      alsoFound = found.map(([id, name]) => ({ id, mediaType: "tv", name }))
      for (let i = 0; i < 2; i++, shows.reverse()) {
        for (const title of titles) {
          for (const answer of [...await each(title), await mod.mediaQueue({ kind: "series", title })]) {
            expect(answer).toMatchObject({ result: "ambiguous" })
            expect(answer.candidates.map((c: any) => c.service_id)).toEqual(expect.arrayContaining(here.map((s) => s.id)))
          }
        }
      }
      expect(changed).toEqual([])
    })

    it("offers the closest names first, and the one that isn't here, however many there are", async () => {
      shows = [...Array.from({ length: 12 }, (_, i) => show(20 + i, `Long Story ${i} of Slate Cove`, 1)), show(2, "Slate Cove Two", 1)]
      const [search] = await each("Slate Cove")
      expect(search.candidates).toHaveLength(10)
      expect(search.candidates[0]).toMatchObject({ title: "Slate Cove Two" })
      alsoFound = [{ id: 77, mediaType: "tv", name: "Slate Cove" }]
      expect((await mod.mediaSearchNow({ kind: "series", title: "Slate Cove" })).candidates.slice(0, 2)).toEqual([expect.objectContaining({ title: "Slate Cove Two" }), expect.objectContaining({ tmdb_id: 77, not_in_library: true })])
    })

    it("asks about a title that has the words only when they are spaced another way", async () => {
      shows = [show(1, "To Get Her Home", 1)]
      for (const answer of await each("Together")) expect(answer).toMatchObject({ result: "ambiguous", candidates: both("To Get Her Home"), message: expect.stringContaining("Nothing was started") })
      expect(changed).toEqual([])
    })

    it.each([["Watch Slate Cove", "Watch Slate Cove"], ["Slate Cove Pilot", "Slate Cove Pilot"], ["Slate Cove Pil", "Slate Cove Pilot"], ["Watch Slate", "Watch Slate Cove"], ["Copper", "Copper Lane"], ["Watch Cove", "Watch Slate Cove"]])("%s still goes straight to %s", async (title, here) => {
      const [search, fill] = await each(title)
      expect(search).toMatchObject({ result: "search_started", title: here })
      expect(fill).toMatchObject({ series: here })
    })

    it("goes straight to a show by its plain name, or by a word others have only inside longer ones", async () => {
      shows.push(show(6, "Harbour Doctor (2005)", 1), show(7, "The Old Harbour Doctor", 1), show(8, "Harbour Doctor Extra", 1), show(9, "Reed Song", 1), show(10, "Tall Reedling", 1), show(11, "Tall Fern", 1), show(12, "Fernery", 1))
      for (const [title, here] of [["Harbour Doctor", "Harbour Doctor (2005)"], ["Reed", "Reed Song"], ["Fern", "Tall Fern"]]) expect(await mod.mediaSearchNow({ kind: "series", title })).toMatchObject({ result: "search_started", title: here })
      shows.push(show(13, "Old Reed", 1))
      expect(await mod.mediaSearchNow({ kind: "series", title: "Reed" })).toMatchObject({ result: "ambiguous", candidates: both("Reed Song", "Old Reed") })
    })
  })

  describe("a title that isn't here, when a longer one with its words is (#266)", () => {
    const longer = (id: number, title: string, type: string, tmdbId: number) => ({ id, title, status: 2, type, media: { tmdbId, externalServiceId: 9 } })
    beforeEach(() => {
      films = [film(9, "Vive la Fra", true)]
      shows = [show(9, "The Finale of 2015", 3)]
      requests = [longer(31, "Vive la Fra", "movie", 3009), longer(32, "The Finale of 2015", "tv", 1009)]
      alsoFound = [
        { id: 77, mediaType: "movie", title: "Vive la", releaseDate: "2010-03-04" },
        { id: 78, mediaType: "tv", name: "The Finale", firstAirDate: "2019-03-04" },
        { id: 79, mediaType: "tv", name: "2015", firstAirDate: "2012-03-04" },
      ]
    })

    it.each([
      ["Vive la", "Vive la Fra", "tmdb_id 77"],
      ["vive la 2010", "Vive la Fra", "tmdb_id 77"],
      ["Vive la 2009", "Vive la Fra", "tmdb_id 77"],
      ["Vive la (2011)", "Vive la Fra", "tmdb_id 77"],
      ["The Finale (2018)", "The Finale of 2015", "tmdb_id 78"],
      ["The Finale", "The Finale of 2015", "tmdb_id 78"],
      ["2015", "The Finale of 2015", "tmdb_id 79"],
    ])("%s: asks, and doesn't answer for %s", async (title, near, id) => {
      const asks = await play({ title })
      expect(asks).toMatchObject({ playable: false, reason: "which_title", candidates: expect.arrayContaining([expect.objectContaining({ title: near })]) })
      expect(asks.notes.join(" ")).toContain(id)
      const status = await mod.mediaRequestStatus({ title })
      expect(status).toMatchObject({ found: false, library_matches: expect.arrayContaining([expect.objectContaining({ title: near })]) })
      expect(status.notes.join(" ")).toContain(id)
    })

    it.each([
      ["search", "movie", "Vive la", "Vive la Fra", 77],
      ["search", "series", "The Finale", "The Finale of 2015", 78],
      ["search", "series", "2015", "The Finale of 2015", 79],
      ["fill", "series", "The Finale", "The Finale of 2015", 78],
      ["fill", "series", "2015", "The Finale of 2015", 79],
    ])("does not %s %s %s when it is another title", async (operation, kind, title, near, id) => {
      const expected = { result: "ambiguous", candidates: expect.arrayContaining([
        expect.objectContaining({ title: near, in_library: true }),
        expect.objectContaining({ title, tmdb_id: id, not_in_library: true }),
      ]) }
      const result = operation === "search" ? await mod.mediaSearchNow({ kind, title }) : await mod.mediaFillMissing({ series: title })
      expect(result).toMatchObject(expected)
      expect(changed).toEqual([])
      expect(fetched.some((url) => /\/(?:episode|release|search\?[^/]*seriesId=)/u.test(url) && !url.includes("http://seerr/"))).toBe(false)
    })

    it("still searches an abbreviation that is no title and an exact library title", async () => {
      expect(await mod.mediaSearchNow({ kind: "series", title: "The Finale of 2015" })).toMatchObject({ result: "search_started", title: "The Finale of 2015" })
      expect(await mod.mediaSearchNow({ kind: "series", title: "The Finale of" })).toMatchObject({ result: "search_started", title: "The Finale of 2015" })
      expect(await mod.mediaFillMissing({ series: "The Finale of" })).toMatchObject({ series: "The Finale of 2015" })
    })

    it("does not mistake the library title's other name or another kind for a missing title", async () => {
      alsoFound = [
        { id: 1009, mediaType: "tv", name: "The Finale" },
        { id: 78, mediaType: "movie", title: "The Finale" },
      ]
      expect(await mod.mediaSearchNow({ kind: "series", title: "The Finale" })).toMatchObject({ result: "search_started", title: "The Finale of 2015" })
    })

    it("offers a title tracked under another name instead of calling it missing", async () => {
      shows.push(show(10, "Other Name", 2, { tmdbId: 78 }))
      const answer = await mod.mediaSearchNow({ kind: "series", title: "The Finale" })
      expect(answer).toMatchObject({ result: "ambiguous", candidates: expect.arrayContaining([
        expect.objectContaining({ title: "Other Name", service_id: 10, in_library: true, match: "other_name" }),
      ]) })
      expect(changed).toEqual([])
    })

    it.each(["The-Finale", "911"])("does not search or fill %s, another spelling of a title it doesn't have", async (title) => {
      shows.push(show(10, "911 Lone Star", 3))
      alsoFound.push({ id: 80, mediaType: "tv", name: "9-1-1" })
      for (const answer of [await mod.mediaSearchNow({ kind: "series", title }), await mod.mediaFillMissing({ series: title })]) expect(answer).toMatchObject({ result: "ambiguous", candidates: expect.arrayContaining([expect.objectContaining({ not_in_library: true })]) })
      expect(changed).toEqual([])
    })

    it("asks before starting anything if Jellyseerr cannot say whether that is a title", async () => {
      down = ["seerr"]
      for (const answer of [await mod.mediaSearchNow({ kind: "series", title: "The Finale" }), await mod.mediaFillMissing({ series: "The Finale" })]) {
        expect(answer).toMatchObject({ result: "ambiguous", candidates: [expect.objectContaining({ title: "The Finale of 2015", service_id: 9 })], message: expect.stringContaining("Nothing was started") })
      }
      expect(changed).toEqual([])
      expect(await mod.mediaSearchNow({ kind: "series", title: "The Finale of 2015" })).toMatchObject({ result: "search_started" })
    })

    it("takes the show here by its plain name, whatever else has that name", async () => {
      shows.push(show(10, "Harbour Doctor (2005)", 2), show(11, "Quay Office (US)", 2))
      alsoFound = [[1963, 81, "Harbour Doctor"], [2005, 1010, "Harbour Doctor"], [2001, 82, "Quay Office"]].map(([year, id, name]) => ({ id, mediaType: "tv", name, firstAirDate: `${year}-03-04` }))
      for (const [title, here] of [["Harbour Doctor", "Harbour Doctor (2005)"], ["Quay Office", "Quay Office (US)"]]) {
        expect(await mod.mediaSearchNow({ kind: "series", title })).toMatchObject({ result: "search_started", title: here })
        expect(await mod.mediaFillMissing({ series: title })).toMatchObject({ series: here })
      }
    })

    it("doesn't take a title of another year for one with a year in its name", async () => {
      films.push(film(12, "Gorgon 2000: Millennium", false))
      alsoFound = [[1954, 83, "Gorgon"], [1998, 84, "Gorgon"], [1999, 3012, "Gorgon 2000: Millennium"]].map(([year, id, title]) => ({ id, mediaType: "movie", title, releaseDate: `${year}-03-04` }))
      expect(await mod.mediaSearchNow({ kind: "movie", title: "Gorgon 2000" })).toMatchObject({ result: "search_started", title: "Gorgon 2000: Millennium" })
      alsoFound.push({ id: 85, mediaType: "movie", title: "Gorgon", releaseDate: "2000-03-04" })
      expect(await mod.mediaSearchNow({ kind: "movie", title: "Gorgon 2000" })).toMatchObject({ result: "ambiguous", candidates: expect.arrayContaining([expect.objectContaining({ tmdb_id: 85 })]) })
    })

    it("takes the only match in a house without Jellyseerr", async () => {
      const path = process.env.SANCTUARY_MEDIA_CREDENTIALS!, { jellyseerr, ...others } = JSON.parse(readFileSync(path, "utf8"))
      expect(jellyseerr).toBeDefined()
      writeFileSync(path, JSON.stringify(others))
      vi.resetModules()
      // @ts-expect-error - untyped hand-written module deployed verbatim
      mod = await import("../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")
      expect(await mod.mediaSearchNow({ kind: "series", title: "The Finale" })).toMatchObject({ result: "search_started", title: "The Finale of 2015" })
    })

    const notes = (x: any) => (x.notes ?? []).join(" ")

    describe("ordered readings and bounded searches (#266 review)", () => {
      let strict: boolean, queries: string[], failAfter: number
      beforeEach(() => {
        shows = []; films = []; requests = []; alsoFound = []
        strict = false; queries = []; failAfter = Infinity
        const real = globalThis.fetch
        vi.stubGlobal("fetch", async (url: string, init: any) => {
          const u = new URL(url)
          if (u.host !== "seerr" || !u.pathname.endsWith("/search")) return real(url, init)
          const q = u.searchParams.get("query") ?? ""
          queries.push(q)
          if (queries.length > failAfter) return json({}, 503)
          const results = [...requests.map((r) => ({ id: r.media.tmdbId, mediaType: r.type, title: r.title, releaseDate: r.releaseDate, mediaInfo: { status: 3 } })), ...alsoFound]
          const words = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
          return json({ results: results.filter((r) => strict
            ? (r.title ?? r.name).toLowerCase().includes(q.toLowerCase())
            : words(q).some((w) => words(r.title ?? r.name).includes(w))) })
        })
      })
      const shelf = (id: number, title: string, year: number) => {
        films.push(film(id, title, true, { year }))
        requests.push({ ...longer(id, title, "movie", 3000 + id), releaseDate: `${year}-01-01` })
      }
      const catalogue = (id: number, title: string, year: number) => alsoFound.push({ id, mediaType: "movie", title, releaseDate: `${year}-01-01` })

      it.each([false, true])("keeps the fuller Scary Movie reading (strict=%s)", async (picky) => {
        strict = picky; shelf(1, "Scary", 1998); shelf(2, "Scary Movie 2", 2001); catalogue(77, "Scary Movie", 2000)
        expect(await play({ title: "a Scary Movie" })).toMatchObject({ playable: false, reason: "which_title" })
        expect(await mod.mediaRequestStatus({ title: "a Scary Movie" })).toMatchObject({ found: false })
      })
      it("keeps My Girl before Girl when movie is conversational", async () => {
        shelf(1, "My Girl", 1991); catalogue(77, "Girl", 2018); catalogue(78, "The Girl", 2012)
        expect(await play({ title: "my girl movie" })).toMatchObject({ playable: true, title: "My Girl" })
      })
      it.each([["My Girl", "Girl Movie"], ["Girl Movie", "My Girl"]])("asks when %s and %s are equally complete readings", async (onShelf, elsewhere) => {
        shelf(1, onShelf, 1991); catalogue(77, elsewhere, 2000)
        expect(await play({ title: "my girl movie" })).toMatchObject({ playable: false, reason: "which_title" })
        expect(await mod.mediaRequestStatus({ title: "my girl movie" })).toMatchObject({ found: false })
      })
      it("keeps a short name when a subsequent search fails", async () => {
        shelf(1, "Copper Lane", 2001); failAfter = 1
        expect(await play({ title: "Copper" })).toMatchObject({ playable: true, title: "Copper Lane" })
        expect(queries).toEqual(["Copper"])
      })
      it("searches again on the next call when the catalogue changes", async () => {
        shelf(1, "Copper Lane", 2001)
        expect(await play({ title: "Copper" })).toMatchObject({ playable: true, title: "Copper Lane" })
        catalogue(77, "Copper", 2000)
        expect(await play({ title: "Copper" })).toMatchObject({ playable: false, reason: "which_title" })
      })
      it.each([["that Scary Movie", 5], ["Toy Story movie 1995", 6], ["American Tail 1986", 2]])("%s uses bounded searches without invented articles", async (title, max) => {
        shelf(1, "Scary Movie 2", 2001); shelf(2, "Toy Story 2", 1999); shelf(3, "An American Tail: Fievel Goes West", 1991)
        if (title.startsWith("that")) { shelf(4, "Scary", 1998); catalogue(77, "Scary Movie", 2000) }
        if (title.startsWith("Toy")) catalogue(78, "Toy Story", 1995)
        if (title.startsWith("American")) catalogue(79, "An American Tail", 1986)
        expect(await play({ title })).toMatchObject({ playable: false })
        expect(queries.length, JSON.stringify(queries)).toBeLessThanOrEqual(max)
        expect(queries.every((q) => !/^(?:a|an|the) /iu.test(q) || title.toLowerCase().startsWith(q.toLowerCase()))).toBe(true)
      })
      it.each([
        ["American Tail 1986", "An American Tail", "An American Tail: Fievel Goes West", 1986, 1991],
        ["the American Tail (1986)", "An American Tail", "An American Tail: Fievel Goes West", 1986, 1991],
        ["a Toy Story 1995", "Toy Story", "Toy Story 2", 1995, 1999],
        ["a Toy Story (1995)", "Toy Story", "Toy Story 2", 1995, 1999],
      ])("%s asks instead of playing the longer film", async (title, wanted, longerTitle, year, longerYear) => {
        shelf(1, longerTitle, longerYear); catalogue(77, wanted, year)
        expect(await play({ title })).toMatchObject({ playable: false, reason: "which_title" })
        expect(await mod.mediaRequestStatus({ title })).toMatchObject({ found: false })
      })
      it.each(["a", "an", "the", "my", "this", "that"])("%s alone is not a partial title", async (title) => {
        shelf(1, "La Torre Azul 2", 2000); shelf(2, "That Other Film", 2001)
        expect(await play({ title })).toMatchObject({ playable: false })
        films.push(film(3, title, true, { year: 2002 }))
        expect(await play({ title })).toMatchObject({ playable: true, title })
      })
      it("does not play an unrelated title sharing only the", async () => {
        shelf(1, "The Glass Ferry", 2000)
        expect(await play({ title: "the Quiet Plank" })).toMatchObject({ playable: false })
      })
      it.each([["a Copper Lane 2001", "Copper Lane"], ["my Copper Lane", "Copper Lane"], ["the Copper", "Copper Lane"], ["Quiet Place", "A Quiet Place"]])("%s plays %s", async (title, onShelf) => {
        shelf(1, onShelf, 2001)
        expect(await play({ title })).toMatchObject({ playable: true, title: onShelf })
      })
    })

    describe("whole names behind conversational wording (#266)", () => {
      const pairs = [
        ["Toy Story", "Toy Story 2"], ["Mad Max", "Mad Max 2"], ["Rocky", "Rocky 2"],
        ["An American Tail", "An American Tail: Fievel Goes West"], ["2015", "The Finale of 2015"],
        ["Brass Heron", "Brass Heron 2"], ["The Finale", "The Finale of 2015"],
        ["Spider-Wren", "Spider-Wren 2"],
      ]
      beforeEach(() => {
        shows = []
        films = pairs.map(([, title], n) => film(n + 1, title, true))
        requests = pairs.map(([, title], n) => longer(n + 1, title, "movie", 3001 + n))
        alsoFound = pairs.map(([title], n) => ({ id: 77 + n, mediaType: "movie", title, releaseDate: "2010-03-04" }))
        const real = globalThis.fetch
        vi.stubGlobal("fetch", async (url: string, init: any) => {
          const u = new URL(url), query = u.searchParams.get("query")
          if (u.host !== "seerr" || !u.pathname.endsWith("/search")) return real(url, init)
          // A strict search preserves a title's own article and punctuation.
          const results = alsoFound.filter((r) => r.title.toLowerCase().includes(query?.toLowerCase() ?? ""))
          const longer = requests.map((r) => ({ id: r.media.tmdbId, mediaType: r.type, title: r.title, mediaInfo: { status: 3 } }))
          return json({ results: [...longer, ...results, ...(query === "the 2015" ? [{ id: 99, mediaType: "person", name: "2015" }] : [])] })
        })
      })

      it.each([
        ["a Toy Story", 77], ["an Toy Story", 77], ["a Mad Max", 78], ["a Rocky", 79],
        ["the American Tail", 80], ["American Tail", 80], ["the 2015", 81],
        ["that Brass Heron", 82], ["my Brass Heron", 82], ["Brass Heron movie", 82],
        ["the The Finale", 83], ["the Spider-Wren", 84],
      ])("%s: asks rather than playing or reporting the longer title", async (title, id) => {
        expect(await play({ title })).toMatchObject({ playable: false, reason: "which_title" })
        const status = await mod.mediaRequestStatus({ title })
        expect(status).toMatchObject({ found: false })
        expect(notes(status)).toContain(`tmdb_id ${id}`)
        expect(changed).toEqual([])
      })

      it.each([
        ["a Copper Lane", "Copper Lane"], ["an Copper Lane", "Copper Lane"], ["the Copper Lane", "Copper Lane"],
        ["Copper", "Copper Lane"], ["Copper Lane", "Copper Lane"], ["a Vive la Fra", "Vive la Fra"], ["a Harbour", "Harbour"],
      ])("%s still plays a shelf title", async (title, onShelf) => {
        films.push(film(20, onShelf, true))
        requests.push(longer(20, onShelf, "movie", 3020))
        expect(await play({ title })).toMatchObject({ playable: true, title: onShelf })
      })

      it.each(["a Toy Story", "my Brass Heron", "the Spider-Wren"])("%s asks when the alternate lookup fails", async (title) => {
        const real = globalThis.fetch
        vi.stubGlobal("fetch", async (url: string, init: any) => {
          const u = new URL(url)
          return u.host === "seerr" && u.pathname.endsWith("/search") && u.searchParams.get("query") !== title ? json({}, 503) : real(url, init)
        })
        expect(await play({ title })).toMatchObject({ playable: false, reason: "which_title" })
        expect(await mod.mediaRequestStatus({ title })).toMatchObject({ found: false })
      })

      it("a title's own article is retained when both full names are on the shelf", async () => {
        films = [film(20, "A Copper Lane", true), film(21, "Copper Lane", true)]
        expect(await play({ title: "A Copper Lane" })).toMatchObject({ playable: true, title: "A Copper Lane" })
      })

      it("a title's own article isn't discarded when only the article-less title is here", async () => {
        films = [film(20, "Copper Lane", true)]
        requests = [longer(20, "Copper Lane", "movie", 3020)]
        alsoFound = [{ id: 97, mediaType: "movie", title: "A Copper Lane" }]
        expect(await play({ title: "A Copper Lane" })).toMatchObject({ playable: false, reason: "which_title" })
        expect(await mod.mediaRequestStatus({ title: "A Copper Lane" })).toMatchObject({ found: false })
      })

      it("another alphabet's letters still distinguish titles with the same number", async () => {
        films = [film(20, "Сестра 2", true)]
        requests = [longer(20, "Сестра 2", "movie", 3020)]
        alsoFound = [{ id: 97, mediaType: "movie", title: "Брат 2" }]
        expect(await play({ title: "a Брат 2" })).toMatchObject({ playable: false })
        expect(await mod.mediaRequestStatus({ title: "a Брат 2" })).toMatchObject({ found: false })
      })

      it("a failed check isn't proof that an article belongs to a shelf title", async () => {
        films = [film(20, "Copper Lane", true)]
        requests = [longer(20, "Copper Lane", "movie", 3020)]
        down = ["seerr"]
        const real = globalThis.fetch
        vi.stubGlobal("fetch", async (url: string, init: any) => new URL(url).host === "seerr" ? json({}, 503) : real(url, init))
        expect(await play({ title: "A Copper Lane" })).toMatchObject({ playable: false, reason: "which_title" })
      })

      it("a same-name remake doesn't prevent an article-less shelf match", async () => {
        films = [film(20, "Glass Orchard", true)]
        requests = [longer(20, "Glass Orchard", "movie", 3020)]
        alsoFound = [{ id: 97, mediaType: "movie", title: "Glass Orchard", releaseDate: "1990-03-04" }]
        expect(await play({ title: "a Glass Orchard" })).toMatchObject({ playable: true, title: "Glass Orchard" })
      })

      it("article variants retain a title's punctuation too", async () => {
        films = [film(20, "An American-Tail: Fievel Goes West", true)]
        requests = [longer(20, films[0].title, "movie", 3020)]
        alsoFound = [{ id: 97, mediaType: "movie", title: "An American-Tail" }]
        expect(await play({ title: "the American-Tail" })).toMatchObject({ playable: false, reason: "which_title" })
        expect(await mod.mediaRequestStatus({ title: "the American-Tail" })).toMatchObject({ found: false })
      })

      it.each(pairs)("%s plays by its exact name when both titles are here; %s keeps its full name", async (title, longerTitle) => {
        const n = pairs.findIndex(([name]) => name === title)
        films = [films[n]]
        requests = [requests[n]]
        alsoFound = [alsoFound[n]]
        films.push(film(30 + n, title, true, { tmdbId: 77 + n }))
        expect(await play({ title })).toMatchObject({ playable: true, title })
        expect(await play({ title: longerTitle })).toMatchObject({ playable: true, title: longerTitle })
      })
    })

    /** Jellyseerr finds only `marked` for words with punctuation in them, and what it has for bare ones, or `bare`'s own answer. */
    const picky = (marked: any[] = [], bare?: () => Response) => {
      const real = globalThis.fetch
      vi.stubGlobal("fetch", async (url: string, init: any) => {
        const at = new URL(url), query = at.searchParams.get("query")
        if (!query || !at.pathname.endsWith("/search")) return real(url, init)
        if (/[^\w\s'()]/u.test(query)) return new Response(JSON.stringify({ results: marked }), { headers: { "content-type": "application/json" } })
        return bare ? bare() : real(url, init)
      })
    }
    const unrelated = { id: 90, mediaType: "movie", title: "Winter Harbour", releaseDate: "2001-02-03", mediaInfo: { status: 3 } }

    it.each([["Vive la?", []], ["Vive-la", []], ["Vive.la", []], ["Vive.la", [unrelated]], ["Vive-la (2010)", []]])("%s: asks, when Jellyseerr finds it only without the punctuation", async (title, marked) => {
      picky(marked)
      const asks = await play({ title })
      expect(asks).toMatchObject({ playable: false, reason: "which_title", candidates: expect.arrayContaining([expect.objectContaining({ title: "Vive la Fra" })]) })
      expect(notes(asks)).toContain("tmdb_id 77")
      expect(await mod.mediaRequestStatus({ title })).toMatchObject({ found: false })
    })

    it.each(["the Vive la", "The Vive-la", "the Vive la 2010"])("%s: asks, when Jellyseerr finds it only without the article", async (title) => {
      const real = globalThis.fetch
      vi.stubGlobal("fetch", async (url: string, init: any) => /[?&]query=the\b/iu.test(url) ? new Response(JSON.stringify({ results: [unrelated] }), { headers: { "content-type": "application/json" } }) : real(url, init))
      const asks = await play({ title })
      expect(asks).toMatchObject({ playable: false, reason: "which_title" })
      expect(notes(asks)).toContain("tmdb_id 77")
      expect(await mod.mediaRequestStatus({ title })).toMatchObject({ found: false })
    })

    it("a name with an apostrophe in it is looked up with the apostrophe", async () => {
      films = [film(9, "L'Aria Alta", true)]; requests = [longer(31, "L'Aria Alta", "movie", 3009)]
      alsoFound = [{ id: 77, mediaType: "movie", title: "L'Aria", releaseDate: "2010-03-04" }]
      picky()
      expect(await play({ title: "L'Aria?" })).toMatchObject({ playable: false, reason: "which_title" })
    })

    it("another film that the bare words turn up isn't played", async () => {
      films = [film(9, "Winter Harbour", true)]; shows = []; alsoFound = []
      requests = [longer(31, "Winter Harbour", "movie", 3009)]
      picky()
      expect(await play({ title: "Salt-Kite" })).toMatchObject({ playable: false })
      expect(await mod.mediaRequestStatus({ title: "Salt-Kite" })).toMatchObject({ found: false })
    })

    describe("when the look without punctuation fails", () => {
      const failing = () => new Response("{}", { status: 500 })

      it.each([["finds nothing", []], ["finds only another film", [unrelated]], ["finds the longer one", [{ id: 3009, mediaType: "movie", title: "Vive la Fra", mediaInfo: { status: 3 } }]]])("and the first %s, the longer title is offered", async (_, marked) => {
        picky(marked as any[], failing)
        expect(await play({ title: "Vive-la" })).toMatchObject({ playable: false, reason: "which_title" })
        expect(await mod.mediaRequestStatus({ title: "Vive-la" })).toMatchObject({ found: false, library_matches: expect.arrayContaining([expect.objectContaining({ title: "Vive la Fra" })]) })
      })

      it("a title that is here still plays, and one nothing is known about isn't called never requested", async () => {
        films.push(film(10, "S.W.A.T.", true)); requests.push(longer(33, "S.W.A.T.", "movie", 3010))
        picky([], failing)
        expect(await play({ title: "S.W.A.T." })).toMatchObject({ playable: true, title: "S.W.A.T." })
        expect(await mod.mediaRequestStatus({ title: "Salt-Kite" })).toMatchObject({ found: false, reason: "requests_unavailable", notes: [expect.stringContaining("requests_unavailable")], diagnosis: { stuck_reason: "requests_unavailable" } })
      })
    })

    it("what the library has is still offered when the look without the article fails", async () => {
      shows.push(show(10, "Copper Lane", 3)); requests.push(longer(33, "Copper Lane", "tv", 1010))
      const real = globalThis.fetch
      vi.stubGlobal("fetch", async (url: string, init: any) => !url.includes("/search?") ? real(url, init) : /[?&]query=the\b/iu.test(url) ? new Response(JSON.stringify({ results: [] }), { headers: { "content-type": "application/json" } }) : new Response("{}", { status: 500 }))
      for (const title of ["the pilot of Copper Lane", "the Copper Lane show"]) {
        expect(await mod.mediaRequestStatus({ title })).toMatchObject({ library_matches: expect.arrayContaining([expect.objectContaining({ title: "Copper Lane" })]) })
      }
      expect(await play({ title: "the Copper Lane" })).toMatchObject({ playable: true, title: "Copper Lane" })
    })

    it.each([["a person", { id: 91, mediaType: "person", name: "Vive La" }, {}], ["a show, when a film is wanted", { id: 92, mediaType: "tv", name: "Vive la" }, { kind: "movie" }]])("%s of that name doesn't stop the look", async (_, hit, more) => {
      picky([hit])
      expect(await play({ title: "Vive-la", ...more })).toMatchObject({ playable: false, reason: "which_title" })
    })

    it("a title in other letters isn't taken for one that shares its number", async () => {
      films = []; shows = []; alsoFound = []; requests = [longer(31, "Сестра 2", "movie", 3009)]
      picky()
      expect(await mod.mediaRequestStatus({ title: "Брат-2" })).toMatchObject({ found: false })
    })

    it("a film with no release date is asked about too", async () => {
      delete alsoFound[0].releaseDate
      expect(await play({ title: "Vive la (2010)" })).toMatchObject({ playable: false, reason: "which_title" })
    })

    it("one the library has under another name is offered, and never said to be missing", async () => {
      shows.push(show(10, "Money Heist", 2, { tmdbId: 80 }), show(11, "Ghosts (DE)", 2, { tmdbId: 81 }))
      alsoFound.push({ id: 80, mediaType: "tv", name: "Money Heist", originalName: "The Finale", firstAirDate: "2017-05-02" }, { id: 81, mediaType: "tv", name: "Ghosts", firstAirDate: "2025-04-18" })
      alsoFound.splice(1, 1)
      for (const [title, tmdb_id] of [["The Finale", 80], ["Ghosts", 81]]) {
        const asks = await play({ title })
        expect(asks).toMatchObject({ playable: false, reason: "which_title", candidates: expect.arrayContaining([expect.objectContaining({ tmdb_id })]) })
        expect(notes(asks)).not.toContain("of its own")
        const status = await mod.mediaRequestStatus({ title })
        expect(status.library_matches).toEqual(expect.arrayContaining([expect.objectContaining({ tmdb_id })]))
        expect(notes(status)).not.toContain("of its own")
      }
    })

    it.each([["radarr", "Vive la"], ["sonarr", "The Finale"]])("with %s down, doesn't say %s isn't on the shelf", async (app, title) => {
      down = [app]
      for (const answer of [await play({ title }), await mod.mediaRequestStatus({ title })]) {
        expect(answer.playable ?? false).toBe(false)
        expect(notes(answer)).not.toContain("of its own")
      }
    })

    it("one already requested isn't said to need requesting", async () => {
      requests.push(longer(33, "Vive la", "movie", 77))
      Object.assign(requests[2], { releaseDate: "2010-03-04", media: { tmdbId: 77 } })
      alsoFound.shift()
      for (const title of ["the movie Vive la (2010)", "Vive la 2010"]) expect(notes(await play({ title }))).not.toContain("media_request gets it")
      expect(await play({ title: "Vive la 2010" })).toMatchObject({ playable: false, reason: "not_on_shelf", title: "Vive la" })
    })

    it("a fix changes nothing on the longer one", async () => {
      expect(await mod.mediaDiagnoseAndFix({ title: "Vive la", kind: "movie" })).not.toMatchObject({ result: "fixed" })
      expect(changed).toEqual([])
    })

    it("the longer one still plays by its own name, and by a short one that is nobody's", async () => {
      expect(await play({ title: "Vive la Fra" })).toMatchObject({ playable: true, title: "Vive la Fra" })
      expect(await play({ title: "Vive" })).toMatchObject({ playable: true, title: "Vive la Fra" })
      alsoFound = []
      expect(await play({ title: "Vive la" })).toMatchObject({ playable: true, title: "Vive la Fra" })
    })

    it("a title of that name that was requested is the one, whatever Jellyseerr lists first", async () => {
      requests.push({ id: 33, title: "Vive la", status: 2, type: "movie", media: { tmdbId: 77 } } as any)
      expect(await mod.mediaRequestStatus({ title: "Vive la" })).toMatchObject({ found: true, request: { id: "jellyseerr:33" } })
      expect(await play({ title: "Vive la" })).toMatchObject({ playable: false, title: "Vive la", reason: "not_on_shelf" })
    })

    it("a title of that name on the shelf plays, and one only in Radarr isn't said to be missing from it", async () => {
      films.push(film(10, "Vive la", false, { tmdbId: 77 }))
      const waiting = await play({ title: "Vive la" })
      expect(waiting).toMatchObject({ playable: false, reason: "not_on_shelf", next: "media_search_now" })
      expect((waiting.notes ?? []).join(" ")).not.toContain("of its own")
      films[1].hasFile = true
      expect(await play({ title: "Vive la" })).toMatchObject({ playable: true, title: "Vive la" })
    })
  })

  it("two titles that fit are named, never picked between, and tmdb_id with kind settles it", async () => {
    shows = [show(1, "Paper Lantern", 2, { tmdbId: 77 })]
    films = [film(7, "Paper Lantern", true, { tmdbId: 77 })]
    const which = await play({ title: "paper lantern" })
    expect(which).toMatchObject({ playable: false, reason: "which_title", next: "media_play_or_resolve" })
    expect(which.candidates.map((c: any) => [c.kind, c.tmdb_id])).toEqual([["series", 77], ["movie", 77]])
    expect(await play({ tmdb_id: 77 })).toMatchObject({ reason: "which_title" })
    expect(await play({ tmdb_id: 77, kind: "movie" })).toMatchObject({ playable: true, kind: "movie" })
    expect(await play({ title: "paper lantern", kind: "series" })).toMatchObject({ playable: true, kind: "series" })
  })

  it("two films of one name with different ids are two titles", async () => {
    films = [film(7, "Glass Orchard", false)]
    onJellyfin = [inJellyfin("j1", "Movie", "Glass Orchard", 55)]
    expect(await play({ title: "glass orchard" })).toMatchObject({ playable: true, tmdb_id: 55 })
    expect(await play({ tmdb_id: 3007 })).toMatchObject({ playable: false, reason: "not_on_shelf", tmdb_id: 3007 })
  })

  it("without an id in Jellyfin the years tell two films of one name apart, and jellyfin_id settles which", async () => {
    films = [film(7, "Glass Orchard", false, { year: 2021 })]
    onJellyfin = [inJellyfin("old", "Movie", "Glass Orchard", undefined, 1, 1984)]
    expect(await play({ title: "glass orchard" })).toMatchObject({ playable: true, tmdb_id: null, path: "/media/Glass Orchard" })
    expect(await play({ title: "glass orchard", tmdb_id: 3007 })).toMatchObject({ playable: false, reason: "not_on_shelf", tmdb_id: 3007 })
    onJellyfin.push(inJellyfin("older", "Movie", "Glass Orchard", undefined, 1, 1950))
    expect((await play({ title: "glass orchard" })).candidates.map((c: any) => c.jellyfin_id)).toEqual(["old", "older"])
    expect(await play({ jellyfin_id: "older" })).toMatchObject({ playable: true, kind: "movie", title: "Glass Orchard" })
  })

  it("a requested film that hasn't come doesn't hide one of the same name that's on the shelf", async () => {
    films = [film(7, "Glass Orchard", false, { year: 2021 }), film(8, "Glass Orchard", true, { year: 1984 })]
    requests = [{ id: 9, status: 2, type: "movie", media: { tmdbId: 3007, externalServiceId: 7 } }]
    expect(await play({ title: "glass orchard" })).toMatchObject({ playable: true, tmdb_id: 3008 })
  })

  it("a request Jellyseerr never linked to Radarr plays from Radarr's own copy", async () => {
    films = [film(7, "Glass Orchard", true)]
    requests = [{ id: 9, status: 1, type: "movie", media: { tmdbId: 3007 } }]
    for (const ask of [{ title: "glass orchard" }, { request_id: "jellyseerr:9" }]) expect(await play(ask)).toMatchObject({ playable: true, title: "Glass Orchard", size_bytes: 700 })
  })

  it("a title that only comes close, or fits by what it is about, is offered and not played", async () => {
    films = [film(7, "Glass Orchard", true, { overview: "A lighthouse keeper grows apples." })]
    for (const [title, match] of [["orchard", "token"], ["glass orchrad", "fuzzy"], ["that lighthouse film", "subject"]]) expect(await play({ title }), title).toMatchObject({ playable: false, reason: "which_title", candidates: [{ title: "Glass Orchard", match }] })
    films = [film(7, "Glass Orchard (2020)", true)]
    expect(await play({ title: "glass orchard" })).toMatchObject({ playable: true })
  })

  it("a title Jellyseerr knows by another name plays through its request", async () => {
    films = [film(7, "Glass Orchard", true)]
    requests = [{ id: 9, status: 2, type: "movie", media: { tmdbId: 3007, externalServiceId: 7 } }]
    expect(await play({ title: "le verger de verre" })).toMatchObject({ playable: true, title: "Glass Orchard" })
  })

  it("a film and a show with one id are told apart by the title", async () => {
    shows = [show(1, "Paper Lantern", 2, { tmdbId: 77 })]
    films = [film(7, "Glass Orchard", true, { tmdbId: 77 })]
    expect(await play({ title: "paper lantern", tmdb_id: 77 })).toMatchObject({ playable: true, kind: "series" })
  })

  it("says it couldn't check when a library didn't answer, and still plays what the others have", async () => {
    down = ["sonarr", "radarr"]
    onJellyfin = [inJellyfin("j1", "Movie", "Glass Orchard", 55)]
    expect(await play({ title: "glass orchard" })).toMatchObject({ playable: true, notes: ["sonarr", "radarr"].map((app) => expect.stringContaining(`library_unavailable: ${app}`)) })
    expect(await play({ title: "salt road" })).toMatchObject({ playable: false, reason: "unknown_library_unreadable", next: null })
    requests = [{ id: 9, status: 1, type: "movie", media: { tmdbId: 3007 } }]
    expect(await play({ request_id: "jellyseerr:9" })).toMatchObject({ playable: false, reason: "unknown_library_unreadable" })
    down = ["jellyfin"]
    requests = []
    shows = [show(1, "Paper Lantern", 3)]
    films = [film(7, "Glass Orchard", false)]
    expect(await play({ title: "paper lantern" })).toMatchObject({ playable: true })
    for (const ask of [{ title: "salt road" }, { tmdb_id: 4 }, { title: "glass orchard" }]) expect(await play(ask), JSON.stringify(ask)).toMatchObject({ playable: false, reason: "unknown_library_unreadable" })
  })

  it("plays with Jellyseerr down, and with only a request id says it is down, not that nothing was requested", async () => {
    down = ["seerr"]
    shows = [show(1, "Paper Lantern", 3)]
    expect(await play({ title: "paper lantern" })).toMatchObject({ playable: true })
    expect(await play({ title: "salt road" })).toMatchObject({ playable: false, reason: "not_on_shelf", notes: [expect.stringContaining("requests_unavailable")] })
    await expect(play({ request_id: "jellyseerr:9" })).rejects.toThrow("jellyseerr returned 503")
    down = []
    down = ["seerr"]
    expect(await play({ request_id: "jellyseerr:9", title: "paper lantern" })).toMatchObject({ playable: true })
    down = []
    expect(await play({ request_id: "jellyseerr:9" })).toMatchObject({ playable: false, reason: "no_matching_request" })
    expect(await play({ request_id: "jellyseerr:9", title: "paper lantern" })).toMatchObject({ playable: true })
  })

  it("a film Jellyfin named after its folder is the one Radarr has, and a show is the same by its TVDB id", async () => {
    films = [film(7, "Glass Orchard", true, { year: 2024 })]
    onJellyfin = [inJellyfin("j", "Movie", "Glass Orchard (2024)", undefined, 1, 2024)]
    expect(await play({ title: "glass orchard" })).toMatchObject({ playable: true, tmdb_id: 3007 })
    films = [film(7, "Glass Orchard", false, { year: 2024 })]
    onJellyfin = [inJellyfin("j", "Movie", "Glass Orchard (1984) [tmdbid-5]", 5, 1, 1984)]
    expect(await play({ title: "glass orchard" })).toMatchObject({ playable: true, tmdb_id: 5 })
    shows = [show(1, "Paper Lantern (2020)", 3, { tmdbId: 0, tvdbId: 61 })]
    onJellyfin = [{ ...inJellyfin("s", "Series", "The Lantern of Paper"), ProviderIds: { Tvdb: "61" } }, inJellyfin("t", "Series", "Paper Lantern")] as any
    onJellyfin[1]!.ProviderIds = { Tvdb: "61" } as any
    expect(await play({ title: "paper lantern" })).toMatchObject({ playable: true, episodes_on_disk: 3 })
  })

  it("a year after the title picks the film of that year", async () => {
    films = [film(7, "Glass Orchard", true, { year: 2021 }), film(8, "Glass Orchard", true, { year: 1984 }), film(9, "Salt Road 2049", true, { year: 2017 }), film(10, "Salt Road", true, { year: 1982 })]
    for (const title of ["Glass Orchard (1984)", "glass orchard 1984"]) expect(await play({ title }), title).toMatchObject({ playable: true, tmdb_id: 3008 })
    expect(await play({ title: "salt road 2049" })).toMatchObject({ playable: true, tmdb_id: 3009 })
    expect(await play({ title: "glass orchard 1950" })).toMatchObject({ playable: false, reason: "which_title" })
  })

  it("an id and a title that disagree play nothing, and offer what each one is", async () => {
    shows = [show(1, "Paper Lantern", 2, { tmdbId: 77 })]
    films = [film(8, "Glass Orchard", true)]
    requests = [{ id: 9, status: 5, type: "movie", media: { tmdbId: 3008, externalServiceId: 8 } }]
    const both = await play({ title: "glass orchard", tmdb_id: 77 })
    expect(both).toMatchObject({ playable: false, reason: "which_title" })
    expect(both.candidates.map((c: any) => [c.title, c.match])).toEqual([["Paper Lantern", "id_only"], ["Glass Orchard", "title_only"]])
    expect(await play({ title: "glass orchard", tmdb_id: 3007 })).toMatchObject({ playable: false, reason: "which_title", candidates: [{ tmdb_id: 3008 }] })
    requests.push({ id: 10, status: 5, type: "tv", media: { tmdbId: 77, externalServiceId: 1 } })
    expect(await play({ title: "glass orchard", tmdb_id: 77 })).toMatchObject({ playable: false, reason: "which_title" })
    expect(await play({ title: "lanterne de papier", tmdb_id: 77, kind: "series" })).toMatchObject({ playable: true, title: "Paper Lantern" })
    onJellyfin = [inJellyfin("j", "Movie", "Salt Road")]
    expect(await play({ title: "salt road", tmdb_id: 4 })).toMatchObject({ playable: true, title: "Salt Road" })
  })

  it.each([
    ["Amber Path", "The Amber Path Movie"],
    ["The Amber Path Movie", "Amber Path"],
    ["Cobalt Street", "Cobalt Street (UK)"],
    ["Beacon", "Beacon 1988"],
    ["Meteor Run", "Meteor Run 2000"],
    ["Norwick", "The Norwick Show"],
    ["The Stone Film", "The Stone Finch Film"],
    ["Estuary", "Estuary 2049"],
    ["Quill", "Quilt"],
    ["Silver Lake", "Silver Lane"],
  ])("an id for %s does not silently act on the close name %s", async (asked, actual) => {
    films = [film(7, actual, true)]
    requests = [{ id: 9, status: 5, type: "movie", media: { tmdbId: 3007, externalServiceId: 7 } }]
    for (const id of [{ tmdb_id: 3007, kind: "movie" }, { request_id: "jellyseerr:9" }]) {
      const answer = await play({ ...id, title: asked })
      expect(answer.reason === "which_title" || JSON.stringify(answer.notes ?? []).includes(asked), JSON.stringify(answer)).toBe(true)
      const status = await mod.mediaRequestStatus({ ...id, title: asked })
      expect(JSON.stringify(status.notes ?? []), JSON.stringify(status)).toContain(asked)
      const fix = await mod.mediaDiagnoseAndFix({ ...id, title: asked, action: "rescan" })
      expect(fix.result, JSON.stringify(fix)).toBe("which_title")
      expect(changed).toEqual([])
    }
    expect(await play({ tmdb_id: 3007, kind: "movie", title: actual })).toMatchObject({ playable: true, title: actual })
  })

  it("does not play a film when an episode is given with its id and movie kind", async () => {
    films = [film(7, "The Amber Path Movie", true)]
    expect(await play({ title: "S01E02", tmdb_id: 3007, kind: "movie" })).toMatchObject({ playable: false, reason: "which_title" })
    expect(await play({ title: "Amber Path S01E02", tmdb_id: 3007, kind: "movie" })).toMatchObject({ playable: false, reason: "which_title" })
  })

  it("reports different years and close show names with their ids, including episode and Jellyfin ids", async () => {
    shows = [show(1, "Harbour Glass", 2, { year: 2020 })]
    requests = [{ id: 9, status: 2, type: "tv", media: { tmdbId: 1001, externalServiceId: 1 } }]
    onJellyfin = [inJellyfin("j1", "Series", "Harbour Glass", 1001, 2, 2020)]
    for (const title of ["Harbour Glass (1984)", "Harbour Glass 1984", "Harbour Glass (UK)", "Harbour Glass 1984 S01E02"]) {
      for (const id of [{ tmdb_id: 1001, kind: "series" }, { request_id: "jellyseerr:9" }]) {
        const answer = await play({ ...id, title })
        expect(answer.reason === "which_title" || JSON.stringify(answer.notes ?? []).includes(title), JSON.stringify(answer)).toBe(true)
        const fixed = await mod.mediaDiagnoseAndFix({ ...id, title, action: "rescan" })
        expect(fixed.result, JSON.stringify(fixed)).toBe("which_title")
        expect(changed).toEqual([])
      }
    }
    expect(await play({ jellyfin_id: "j1", title: "Harbour Glass (UK)" })).toMatchObject({ notes: [expect.stringContaining("Harbour Glass (UK)")] })
    expect(await play({ tmdb_id: 1001, kind: "series", title: "Harbour Glass (2020)" })).not.toHaveProperty("notes")
  })

  it("recognizes a numeric show title after an episode", async () => {
    shows = [show(1, "1944", 2)]
    episodes = [{ seasonNumber: 1, episodeNumber: 1, hasFile: true, airDateUtc: "2020-01-01T00:00:00Z" }]
    expect(await play({ title: "S01E01 1944", tmdb_id: 1001, kind: "series" })).toMatchObject({ playable: true, episode_asked: "S01E01 of 1944 is on the shelf." })
    expect(await play({ title: "S01E01 1944", tmdb_id: 1001, kind: "series" })).not.toHaveProperty("notes")
  })

  describe("a slip in the name of something only Jellyfin has (#236)", () => {
    const harbour = { id: 9, status: 2, type: "movie", title: "Harbour 2049", media: { tmdbId: 3007, externalServiceId: 7 } }
    beforeEach(() => { onJellyfin = [inJellyfin("show", "Series", "Moss Harbour", 51, 2, 2022), inJellyfin("film", "Movie", "Paper Moth", 52, 1, 2024), inJellyfin("own", "Movie", "Lantern Picnic")] })

    it.each([
      ["Papr Moth", "Paper Moth"], ["Papr Moth 2024", "Paper Moth"], ["Moss Harbor", "Moss Harbour"], ["Mos Harbour", "Moss Harbour"], ["Lantrn Picnic", "Lantern Picnic"],
    ])("%s is offered as %s, also with a similar film requested", async (title, name) => {
      for (const also of [[], [harbour]]) {
        requests = also
        films = also.length ? [film(7, "Harbour 2049", true)] : []
        const status = await mod.mediaRequestStatus({ title })
        expect(status.found).toBe(false)
        expect(status.library_matches[0]).toMatchObject({ title: name, in_jellyfin: true })
        expect(status.diagnosis).toMatchObject({ stuck_reason: null, likely_fix: expect.stringContaining("Pick the one they mean") })
        const asks = await play({ title })
        expect(asks).toMatchObject({ playable: false, reason: "which_title" })
        expect(asks.candidates[0]).toMatchObject({ title: name })
        expect((await mod.mediaSearch({ query: title })).library_matches).toEqual(expect.arrayContaining([expect.objectContaining({ title: name })]))
      }
    })

    it("offers the show for an episode of it", async () => {
      expect(await play({ title: "Moss Harbor S01E01" })).toMatchObject({ playable: false, reason: "which_title", candidates: [{ title: "Moss Harbour" }] })
    })

    it("a requested title with another name says so when nothing here is closer", async () => {
      onJellyfin = []; requests = [harbour]; films = [film(7, "Harbour 2049", true)]
      const says = { notes: [expect.stringContaining('This is about Harbour 2049, which Jellyseerr\'s search gives for "Mos Harbour".')] }
      expect(await mod.mediaRequestStatus({ title: "Mos Harbour" })).toMatchObject({ found: true, ...says })
      expect(await play({ title: "Mos Harbour" })).toMatchObject({ title: "Harbour 2049", ...says })
      expect((await play({ title: "Harbour 2049" })).notes).toBeUndefined()
    })

    it("asks even when the title only Jellyfin has was requested once", async () => {
      requests = [{ id: 9, status: 2, type: "movie", title: "Paper Moth", media: { tmdbId: 52 } }]; seerrNeedsWords = true
      expect(await play({ title: "Papr Moth" })).toMatchObject({ playable: false, reason: "which_title", candidates: [{ title: "Paper Moth" }] })
      expect(await mod.mediaRequestStatus({ title: "Papr Moth" })).toMatchObject({ found: false, library_matches: [{ title: "Paper Moth" }] })
    })

    it("a requested title isn't lost behind a closer name", async () => {
      onJellyfin = [inJellyfin("two", "Movie", "Le Verger de Verre 2", 53)]
      films = [film(7, "Glass Orchard", true), film(8, "K*I*T*E", true), film(9, "Kitestring", true)]
      requests = [{ id: 9, status: 2, type: "movie", title: "Glass Orchard", media: { tmdbId: 3007, externalServiceId: 7 } }]
      const both = [{ title: "Le Verger de Verre 2" }, { title: "Glass Orchard", tmdb_id: 3007, match: "request" }]
      expect(await play({ title: "le verger de verre" })).toMatchObject({ reason: "which_title", candidates: both })
      expect(await mod.mediaRequestStatus({ title: "le verger de verre" })).toMatchObject({ found: false, library_matches: both })
      requests = [{ id: 10, status: 2, type: "movie", title: "K*I*T*E", media: { tmdbId: 3008, externalServiceId: 8 } }]
      const kite = await play({ title: "kite" })
      expect(kite).toMatchObject({ playable: true, title: "K*I*T*E" })
      expect(kite.notes).toBeUndefined()
    })

    it("offers every request set aside, and plays none of them", async () => {
      const asked = (id: number, title: string, tmdbId: number) => ({ id, status: 2, type: "movie", title, media: { tmdbId } })
      onJellyfin = [inJellyfin("two", "Movie", "Le Verger de Verre 2", 3010)]
      requests = [asked(8, "Harbour 2049", 3007), asked(9, "Glass Orchard", 3009), asked(10, "Glass Orchard 2", 3010)]
      const all = [{ title: "Le Verger de Verre 2", tmdb_id: 3010 }, { tmdb_id: 3007 }, { tmdb_id: 3009 }]
      expect(await play({ title: "le verger de verre" })).toMatchObject({ playable: false, reason: "which_title", candidates: all })
      expect(await mod.mediaRequestStatus({ title: "le verger de verre" })).toMatchObject({ found: false, library_matches: all })
    })

    it("offers the closer title too when it has no file yet", async () => {
      onJellyfin = []; requests = [harbour]; films = [film(7, "Harbour 2049", true), film(8, "Moss Harbour", false)]
      const both = [{ title: "Moss Harbour" }, { title: "Harbour 2049" }]
      expect(await play({ title: "Mos Harbour" })).toMatchObject({ playable: false, reason: "which_title", candidates: both })
      expect(await mod.mediaRequestStatus({ title: "Mos Harbour" })).toMatchObject({ found: false, library_matches: both })
    })

    describe("words that two titles share (#290)", () => {
      const asked = (id: number, title: string, tmdbId: number, over = {}) => ({ id, status: 2, type: "movie", title, media: { tmdbId }, ...over })
      const watch = asked(9, "Watch Slate Cove", 3007), pilot = asked(10, "Slate Cove Pilot", 3008)
      const both = expect.arrayContaining([expect.objectContaining({ title: "Watch Slate Cove" }), expect.objectContaining({ title: "Slate Cove Pilot" })])
      const asksWhich = async (title: string, names: unknown = both) => {
        const asks = await play({ title })
        expect(asks).toMatchObject({ playable: false, reason: "which_title", candidates: names })
        expect(new Set(asks.candidates.map((c: any) => c.tmdb_id)).size).toBe(asks.candidates.length)
        expect(await mod.mediaRequestStatus({ title })).toMatchObject({ found: false, library_matches: names })
      }
      beforeEach(() => { onJellyfin = []; requests = [watch, pilot]; films = [film(7, "Watch Slate Cove", true), film(8, "Slate Cove Pilot", true)] })

      it.each([true, false])("asks which when both are requested, whichever comes first, and plays the one named (its search needs the words: %s)", async (needsWords) => {
        seerrNeedsWords = needsWords
        for (const order of [[watch, pilot], [pilot, watch]]) { requests = order; await asksWhich("Slate Cove") }
        expect(await play({ title: "Slate Cove Pilot" })).toMatchObject({ playable: true, tmdb_id: 3008 })
        expect(await play({ kind: "movie", tmdb_id: 3007 })).toMatchObject({ playable: true, title: "Watch Slate Cove" })
      })

      it("asks when only one of them was requested, or its search misses it", async () => {
        requests = [watch]
        await asksWhich("Slate Cove")
        requests = [pilot]
        await asksWhich("Slate Cove")
        requests = [{ ...pilot, title: "Something Else" }]; seerrNeedsWords = true
        await asksWhich("Slate Cove")
      })

      it("asks when the other is a show, or is requested and hasn't come", async () => {
        films = [film(7, "Watch Slate Cove", true)]; shows = [show(1, "Slate Cove Pilot", 2)]
        requests = [watch, asked(10, "Slate Cove Pilot", 1001, { type: "tv" })]
        await asksWhich("Slate Cove")
        expect(await play({ title: "Slate Cove", kind: "movie" })).toMatchObject({ playable: true, title: "Watch Slate Cove" })
        shows = []; requests = [watch, pilot]
        await asksWhich("Slate Cove")
      })

      it("doesn't ask when only one fits, or fits by whole words, or is of the year they gave", async () => {
        expect(await play({ title: "Watch Slate" })).toMatchObject({ playable: true, title: "Watch Slate Cove" })
        films = [film(7, "Watch Slate Cove", true)]; requests = [watch]
        expect(await play({ title: "Slate Cove" })).toMatchObject({ playable: true, title: "Watch Slate Cove" })
        films.push(film(8, "Slate Covehead", true))
        expect(await play({ title: "Slate Cove" })).toMatchObject({ playable: true, title: "Watch Slate Cove" })
        films = [film(7, "Watch Slate Cove", true, { year: 2019 }), film(8, "Slate Cove Pilot", true, { year: 2005 })]
        const dated = [{ ...watch, releaseDate: "2019-03-01" }, { ...pilot, releaseDate: "2005-03-01" }]
        for (const order of [dated, [...dated].reverse()]) {
          requests = order
          for (const title of ["Slate Cove 2019", "Slate Cove (2019)"]) expect(await play({ title }), title).toMatchObject({ playable: true, title: "Watch Slate Cove" })
          await asksWhich("Slate Cove 1990")
        }
      })

      it("a show Sonarr has without a TMDB number, under a slightly different name, isn't a second title", async () => {
        films = []; shows = [show(1, "Slate Cove: Watchers", 2, { tmdbId: 0 })]
        requests = [{ id: 9, status: 2, type: "tv", title: "Slate Cove - The Watchers", media: { tmdbId: 1001, tvdbId: 2001, externalServiceId: 1 } }]
        expect(await play({ title: "Slate Cove" })).toMatchObject({ playable: true })
        shows.push(show(2, "Watch Slate Cove", 2))
        const asks = await play({ title: "Slate Cove" })
        expect(asks.candidates.map((c: any) => c.tmdb_id).sort()).toEqual([1001, 1002])
        expect((await mod.mediaRequestStatus({ title: "Slate Cove" })).library_matches).toHaveLength(2)
        expect(await play({ kind: "series", tmdb_id: 1001 })).toMatchObject({ playable: true })
      })
    })

    describe("a slip that fits another title too", () => {
      const road = { id: 9, status: 2, type: "movie", title: "Lantern Road", media: { tmdbId: 3007, externalServiceId: 7 } }
      beforeEach(() => { requests = [road]; films = [film(7, "Lantern Road", true)]; onJellyfin = [inJellyfin("reed", "Movie", "Reed Lantern", 53)] })

      it.each([true, false])("Read Lantern asks, with Reed Lantern first, and never plays Lantern Road (its search needs the words: %s)", async (needsWords) => {
        seerrNeedsWords = needsWords
        const both = [{ title: "Reed Lantern" }, { title: "Lantern Road" }]
        expect(await play({ title: "Read Lantern" })).toMatchObject({ playable: false, reason: "which_title", candidates: both })
        expect(await mod.mediaRequestStatus({ title: "Read Lantern" })).toMatchObject({ found: false, library_matches: both })
        expect(await play({ title: "Lantern Rood" })).toMatchObject({ playable: true, title: "Lantern Road" })
      })

      it.each([true, false])("Read Lantern asks when Lantern Road is all there is (its search needs the words: %s)", async (needsWords) => {
        seerrNeedsWords = needsWords; onJellyfin = []
        expect(await play({ title: "Read Lantern" })).toMatchObject({ playable: false, reason: "which_title", candidates: [{ title: "Lantern Road" }] })
        expect(await mod.mediaRequestStatus({ title: "Read Lantern" })).toMatchObject({ found: false, library_matches: [{ title: "Lantern Road" }] })
        expect((await play({ title: "Lantern Rood" })).notes).toBeUndefined()
      })

      it("a title that is exactly what they said comes before one a letter away", async () => {
        alsoFound = [{ id: 77, mediaType: "movie", title: "Lantern Toad" }]
        expect(await play({ title: "Lantern Toad" })).toMatchObject({ playable: false, reason: "which_title", candidates: [{ title: "Lantern Road" }] })
        alsoFound = []; requests = [road, { id: 10, status: 1, type: "movie", title: "Lantern Toad", media: { tmdbId: 77 } }]
        expect(await mod.mediaRequestStatus({ title: "Lantern Toad" })).toMatchObject({ found: true, request: { tmdb_id: 77 } })
      })

      it("asks when another requested title, or one on Jellyfin with a year in its name, is as close", async () => {
        const load = { id: 10, status: 2, type: "movie", title: "Lantern Load", media: { tmdbId: 77 } }
        requests = [road, load]
        const both = expect.arrayContaining([expect.objectContaining({ title: "Lantern Road" }), expect.objectContaining({ title: "Lantern Load" })])
        expect(await play({ title: "Lantern Rood" })).toMatchObject({ playable: true, title: "Lantern Road" })
        expect(await play({ title: "Lantern Goad" })).toMatchObject({ playable: false, reason: "which_title", candidates: both })
        requests = [road]; onJellyfin = [inJellyfin("load", "Movie", "Lantern Load (2024)", 77)]
        expect(await play({ title: "Lantern Goad" })).toMatchObject({ playable: false, reason: "which_title" })
      })

      it("asks when two equally close titles are both requested and neither is here", async () => {
        onJellyfin = []; seerrNeedsWords = true
        requests = [road, { id: 10, status: 2, type: "movie", title: "Lantern Load", media: { tmdbId: 3008, externalServiceId: 8 } }]
        films = [film(7, "Lantern Road", false), film(8, "Lantern Load", false)]
        const asks = await play({ title: "Lantern Goad" })
        expect(asks).toMatchObject({ playable: false, reason: "which_title" })
        expect(asks.candidates.map((c: any) => c.title).sort()).toEqual(["Lantern Load", "Lantern Road"])
      })

      it("offers the closer one that is requested beside the one that is here", async () => {
        onJellyfin = []; requests = [road, { id: 10, status: 2, type: "movie", title: "Reed Lantern", media: { tmdbId: 77 } }]
        expect(await play({ title: "Read Lantern" })).toMatchObject({ playable: false, reason: "which_title", candidates: [{ tmdb_id: 77 }, { title: "Lantern Road" }] })
      })

      it("the full name or the year they gave settles it", async () => {
        onJellyfin = []; films = [film(7, "Lantern Road 2049", true), film(8, "Lantern Road", true)]; requests = [{ ...road, title: "Lantern Road 2049" }]
        expect(await play({ title: "Lantrn Road 2049" })).toMatchObject({ playable: true, title: "Lantern Road 2049" })
        films = [film(7, "Lantern Road", true, { year: 2025 }), film(8, "Lantern Road", true, { year: 1990 })]; requests = [{ ...road, releaseDate: "2025-01-01" }]
        expect(await play({ title: "Lantrn Road 2025" })).toMatchObject({ playable: true, tmdb_id: 3007 })
        films = [films[1]]; requests = [{ ...road, media: { tmdbId: 3008, externalServiceId: 8 }, releaseDate: "1990-01-01" }]
        expect(await play({ title: "Lantrn Road 2025" })).toMatchObject({ playable: false, reason: "which_title", candidates: [{ tmdb_id: 3008 }] })
      })

      it("one that Jellyseerr knows and nobody requested doesn't make him ask", async () => {
        onJellyfin = []; alsoFound = [{ id: 77, mediaType: "movie", title: "Lantern Load", mediaInfo: { status: 1 } }]
        expect(await play({ title: "Lantern Goad" })).toMatchObject({ playable: true, title: "Lantern Road" })
      })

      it.each([["Papr Mth", "Paper Booth", "Paper Moth"], ["Oats", "Oaks", "Oatz"]])("%s asks when Jellyseerr's search gives %s and %s is here", async (title, given, name) => {
        requests = [{ ...road, title: given }]; films = [film(7, given, true)]; onJellyfin = [inJellyfin("near", "Movie", name, 53)]
        const both = expect.arrayContaining([expect.objectContaining({ title: given }), expect.objectContaining({ title: name })])
        expect(await play({ title })).toMatchObject({ playable: false, reason: "which_title", candidates: both })
        expect(await mod.mediaRequestStatus({ title })).toMatchObject({ found: false, library_matches: both })
      })

      it.each([["Mtarix", "The Matrix"], ["Balde Runner 2049", "Blade Runner 2049"], ["Keeper Lantrn Road", "The Keeper of Lantern Road"], ["Blodo Sand", "Blood and Sand"], ["Good the Bad the Ulgy", "The Good, the Bad and the Ugly"], ["Lantrn Road", "Lantern Road (2025)"], ["Lantrn Road", "Lantern Road (US)"]])("%s still goes straight to %s", async (title, name) => {
        onJellyfin = []; requests = [{ ...road, title: name }]; films = [film(7, name, true)]
        const plays = await play({ title })
        expect(plays).toMatchObject({ playable: true, title: name })
        expect(plays.notes).toBeUndefined()
      })

      it.each([
        ["Balde Runner", "Blade Runner 2049"], ["Jhon Wick", "John Wick: Chapter 2"], ["Btaman", "Batman Returns"], ["Mtarix", "The Matrix Reloaded"],
        ["Hmoe Alone", "Home Alone 2: Lost in New York"], ["Lantrn Road", "Lantern Road: The Long Way"],
      ])("%s asks whether they mean the longer %s (#266)", async (title, name) => {
        onJellyfin = []; requests = [{ ...road, title: name }]; films = [film(7, name, true)]
        for (const needsWords of [true, false]) {
          seerrNeedsWords = needsWords
          expect(await play({ title })).toMatchObject({ playable: false, reason: "which_title", candidates: [{ title: name, tmdb_id: 3007 }] })
          expect(await mod.mediaRequestStatus({ title })).toMatchObject({ found: false, library_matches: [{ title: name }] })
        }
        expect(await play({ kind: "movie", tmdb_id: 3007 })).toMatchObject({ playable: true, title: name })
      })
    })

    it.each([
      ["Papr Mth", "Paper Moth"], ["Paper Mth", "Paper Moth"], ["PaperMoth", "Paper Moth"], ["Papr Mth 2024", "Paper Moth"], ["Oats", "Oaks"], ["Ota", "Otar"], ["Copperlane", "Copper Lane"],
    ])("%s is offered as %s", async (title, name) => {
      onJellyfin.push(inJellyfin("oaks", "Movie", "Oaks", 54), inJellyfin("otar", "Movie", "Otar", 55))
      shows = [show(2, "Copper Lane", 2)]
      expect(await play({ title })).toMatchObject({ playable: false, reason: "which_title", candidates: [{ title: name }] })
      expect(await mod.mediaRequestStatus({ title })).toMatchObject({ found: false, library_matches: [{ title: name }], diagnosis: { stuck_reason: null } })
      expect((await mod.mediaSearch({ query: title })).library_matches).toMatchObject([{ title: name }])
      expect(changed).toEqual([])
    })

    it("offers no near name for a sequel, or for a title the catalogue has, however it is spaced", async () => {
      expect(await play({ title: "Paper Moth 2" })).toMatchObject({ reason: "not_on_shelf", next: "media_request" })
      onJellyfin.push(inJellyfin("oaks", "Movie", "Oaks", 54)); alsoFound = [{ id: 77, mediaType: "movie", title: "Oats" }]
      expect(await play({ title: "Oats" })).toMatchObject({ reason: "not_on_shelf", next: "media_request" })
      expect((await mod.mediaRequestStatus({ title: "Oats" })).library_matches).toEqual([])
      expect(await play({ title: "Paper Moth II" })).toMatchObject({ reason: "not_on_shelf", next: "media_request" })
      alsoFound = [{ id: 78, mediaType: "movie", title: "O.A.T.S." }, { id: 79, mediaType: "movie", title: "PaperMoth" }]
      expect(await play({ title: "OATS" })).toMatchObject({ reason: "not_on_shelf", next: "media_request" })
      expect(await play({ title: "PaperMoth" })).toMatchObject({ reason: "not_on_shelf", next: "media_request" })
    })

    it("a new title can still be requested when reading the whole shelf fails", async () => {
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", (url: string, init: any) => (url.startsWith("http://jellyfin/Items") && !new URL(url).searchParams.has("searchTerm") ? Promise.reject(new Error("timed out")) : answers(url, init)))
      const unchecked = { notes: [expect.stringContaining("jellyfin_spelling_unchecked")] }
      expect(await play({ title: "salt road" })).toMatchObject({ reason: "not_on_shelf", next: "media_request", ...unchecked })
      expect(await mod.mediaRequestStatus({ title: "salt road" })).toMatchObject({ diagnosis: { stuck_reason: "never_requested" }, ...unchecked })
    })

    it("reads Jellyfin's whole shelf once for an answer, and only when its search finds nothing", async () => {
      const answers = globalThis.fetch
      let whole = 0
      vi.stubGlobal("fetch", (url: string, init: any) => {
        const asked = new URL(url).searchParams
        if (url.startsWith("http://jellyfin/Items") && !["searchTerm", "Ids", "ParentId"].some((k) => asked.has(k))) whole += 1
        return answers(url, init)
      })
      await mod.mediaRequestStatus({ title: "first season of Papr Moth from 2024" })
      expect(whole).toBe(1)
      await mod.mediaRequestStatus({ title: "Paper Moth" })
      expect(whole).toBe(1)
    })
  })

  it("a title in another alphabet plays", async () => {
    films = [film(7, "硝子の果樹園。", true)]
    expect(await play({ title: "硝子の果樹園" })).toMatchObject({ playable: true, tmdb_id: 3007 })
  })

  it("a title that Jellyseerr knows by another name is offered when nobody requested it", async () => {
    films = [film(7, "Glass Orchard", true)]
    alsoFound = [{ id: 3007, mediaType: "movie" }]
    expect(await play({ title: "le verger de verre" })).toMatchObject({ playable: false, reason: "which_title", candidates: [{ tmdb_id: 3007, match: "search" }], notes: [expect.stringContaining('gives "Glass Orchard" for "le verger de verre", and that is here (movie, tmdb_id 3007).')] })
  })

  describe("a title that isn't on the shelf while Jellyseerr is silent (#425)", () => {
    const unsure = { playable: false, reason: "not_on_shelf", next: null, notes: expect.arrayContaining([expect.stringContaining("requests_unavailable")]), diagnosis: { stuck_reason: "requests_unavailable", likely_fix: expect.stringContaining("may already be requested") } }

    it.each([{ title: "Harbour Lights" }, { title: "Harbour Lights", kind: "movie" }, { title: "Harbour Lights 2019" }, { title: "Harbour Lights S01E02" }, { tmdb_id: 4 }, { tmdb_id: 4, kind: "movie" }, { title: "Harbour Lights", tmdb_id: 4 }, { title: "Harbour Lights", request_id: "jellyseerr:9" }])("%j isn't to be requested until it answers", async (ask) => {
      down = ["seerr"]
      expect(await play(ask)).toMatchObject(unsure)
      down = []
      expect(await play(ask)).toMatchObject({ playable: false, reason: "not_on_shelf", next: "media_request", diagnosis: { stuck_reason: "never_requested" } })
    })

    // Jellyseerr answers everything but these: a search for exactly those words, or a path.
    const failing = (what: { search?: string; at?: string }, status = 503) => {
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", (url: string, init: any) => {
        const { host, pathname, searchParams } = new URL(url), at = pathname.replace("/api/v1", "")
        return host === "seerr" && (at === "/search" ? searchParams.get("query") === what.search : at === what.at) ? json({}, status) : answers(url, init)
      })
    }
    const hit = (id: number, title: string, over: object = {}) => ({ id, mediaType: "movie", title, ...over })
    const known = { mediaInfo: { status: 1 } }
    const requested = (id: number, title: string, type = "movie") => ({ id, type, status: 2, title, media: { tmdbId: id } })
    const toRequest = { playable: false, reason: "not_on_shelf", next: "media_request", diagnosis: { stuck_reason: "never_requested" } }
    const saysUnknown = (found: any) => JSON.stringify(found).match(/may already be requested|request status is unknown|nobody can tell/u)

    it.each([
      [{ title: "Open Season 2" }, hit(4, "Open Season 2"), { search: "Open" }],
      [{ title: "Harbour Movie" }, hit(4, "Harbour Movie"), { search: "Harbour" }],
      [{ title: "Watch Harbour Lights" }, hit(4, "Watch Harbour Lights"), { search: "Harbour Lights" }],
      [{ title: "Harbour Lights 2019" }, hit(4, "Harbour Lights", { releaseDate: "2019-05-01" }), { search: "Harbour Lights" }],
    ])("%j is to be requested when it answered for that title and another question failed", async (ask, itself, what) => {
      alsoFound = [itself, hit(5, "Harbour Lights Returns", known)]
      failing(what)
      const found = await play(ask)
      expect(found).toMatchObject(toRequest)
      expect(saysUnknown(found)).toBeNull()
    })

    it.each([hit(4, "Harbour Lights"), hit(4, "Harbour Lights", known)])("asks which is meant when a similar title that may be requested went unanswered (%#)", async (itself) => {
      alsoFound = [itself, hit(5, "Harbour Lights Returns", known)]
      failing({ at: "/movie/5" })
      const found = await play({ title: "Harbour Lights" })
      expect(found).toMatchObject({ playable: false, reason: "which_title", candidates: [{ title: "Harbour Lights Returns", tmdb_id: 5, request_state: "unknown" }],
        notes: [expect.stringMatching(/"Harbour Lights" is a film of its own \(tmdb_id 4\).*media_request gets it/u)] })
      expect(saysUnknown(found)).toBeNull()
    })

    it("isn't to be requested when the question that failed was about a show of that name", async () => {
      requests = [requested(7, "Harbour Lights", "tv")]
      alsoFound = [hit(4, "Harbour Lights", known)]
      failing({ at: "/tv/7" })
      expect(await play({ title: "Harbour Lights" })).toMatchObject(unsure)
      expect(await play({ title: "Harbour Lights", kind: "movie" })).toMatchObject(toRequest)
    })

    it.each([{ tmdb_id: 4 }, { tmdb_id: 4, kind: "movie" }, { tmdb_id: 4, title: "Harbour Lights", kind: "movie" }, { title: "Harbour Lights" }, { title: "Harbour Lights S01E02" }])("%j with an old request id that couldn't be read goes by what Jellyseerr said about the title", async (ask) => {
      alsoFound = [hit(4, "Harbour Lights")]
      failing({ at: "/request/9" })
      const found = await play({ ...ask, request_id: "jellyseerr:9" })
      expect(found).toMatchObject({ playable: false, next: "media_request", diagnosis: { stuck_reason: "requests_unavailable", likely_fix: expect.stringContaining("Nobody has requested the title given with it") }, notes: [expect.stringContaining("the request id given")] })
      expect(saysUnknown(found)).toBeNull()
      down = ["seerr"]
      expect(await play({ ...ask, request_id: "jellyseerr:9" })).toMatchObject({ next: null, diagnosis: { stuck_reason: "requests_unavailable" } })
    })

    it.each([["please play Harbour Lights", "movie"], ["watch Harbour Lights", "movie"], ["please play Harbour Lights", "tv"], ["please play Harbour Lights season 2", "tv"]])("%s isn't to be requested when whether that %s is requested went unanswered", async (title, type) => {
      requests = [requested(7, "Harbour Lights", type)]
      seerrNeedsWords = true
      failing({ at: `/${type}/7` })
      const found = await play({ title })
      expect(found).toMatchObject({ playable: false, next: null, diagnosis: { stuck_reason: "requests_unavailable" } })
      onJellyfin = [inJellyfin("near", "Movie", "Harbour Light", 54)]
      expect((await play({ title })).next ?? null).not.toBe("media_request")
    })

    describe.each(["", "play ", "watch ", "the film "])("with \"%s\" before the title", (words) => {
      const asks = [{ title: `${words}Harbour Lights` }, { title: `${words}Harbour Lights`, request_id: "77" }]
      beforeEach(() => { seerrNeedsWords = true })

      it.each([500, 503, "late"] as const)("isn't to be requested when that title's own lookup fails (%s)", async (how) => {
        requests = [requested(4, "Harbour Lights")]
        failing({ at: "/request/77" })
        if (how === "late") late("/movie/4")
        else failing({ at: "/movie/4" }, how)
        for (const ask of asks) expect(await play(ask), JSON.stringify(ask)).toMatchObject({ playable: false, next: null, diagnosis: { stuck_reason: "requests_unavailable" } })
      })

      it("goes by what that title's lookup says when it answers", async () => {
        failing({ at: "/request/77" })
        alsoFound = [hit(4, "Harbour Lights", known)]
        for (const ask of asks) expect(await play(ask), JSON.stringify(ask)).toMatchObject({ next: "media_request" })
        alsoFound = []
        requests = [requested(4, "Harbour Lights")]
        for (const ask of asks) expect(JSON.stringify(await play(ask)), JSON.stringify(ask)).toMatch(/"tmdb_id":4\b/u)
      })
    })

    it("an old request id that couldn't be read doesn't hide that a search went unanswered too", async () => {
      failing({ at: "/request/9" })
      failing({ search: "Harbour Lights" })
      for (const title of ["Harbour Lights", "please watch Harbour Lights", "Harbour Lights S01E02"]) {
        expect(await play({ title, request_id: "9" }), title).toMatchObject({ next: null, diagnosis: { stuck_reason: "requests_unavailable" } })
      }
    })

    const late = (what: string) => {
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", (url: string, init: any) => {
        const { host, pathname } = new URL(url)
        return host === "seerr" && pathname === `/api/v1${what}` ? Promise.reject(Object.assign(new Error("timeout"), { name: "TimeoutError" })) : answers(url, init)
      })
    }

    it.each([[503, {}], [503, { kind: "movie" }], ["late", {}], ["late", { kind: "movie" }]])("an old request id that couldn't be read doesn't hide what was said about the number, with the search failing (%s, %j)", async (how, by) => {
      const ask = { title: "Harbour Lights", tmdb_id: 4, request_id: "9", ...by }
      failing({ at: "/request/9" })
      if (how === "late") late("/search")
      else failing({ search: "Harbour Lights" })
      expect(await play(ask)).toMatchObject({ next: "media_request", notes: expect.arrayContaining([expect.stringContaining("the request id given")]) })
      failing({ at: "/movie/4" })
      failing({ at: "/tv/4" })
      expect(await play(ask)).toMatchObject({ next: null, diagnosis: { stuck_reason: "requests_unavailable" } })
    })

    it.each(["play the Spider-Wren film from 2019", "please play the Spider-Wren film from 2019", "can we watch the Spider-Wren movie from 2019"])("%s is looked up by its bare name before he says nobody requested it", async (title) => {
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", async (url: string, init: any) => {
        const { host, pathname, searchParams } = new URL(url), found = await answers(url, init)
        if (host !== "seerr" || !pathname.endsWith("/search")) return found
        const { results } = await found.json()
        return json({ results: results.filter((x: any) => String(x.title ?? x.name).toLowerCase().includes((searchParams.get("query") ?? "").toLowerCase())) })
      })
      alsoFound = [hit(4, "Spider-Wren", { releaseDate: "2019-05-01" })]
      const found = await play({ title })
      expect(found).toMatchObject(toRequest)
      expect(saysUnknown(found)).toBeNull()
      alsoFound = []
      requests = [{ ...requested(4, "Spider-Wren"), releaseDate: "2019-05-01" }]
      expect(await play({ title })).toMatchObject({ reason: "which_title", candidates: [{ tmdb_id: 4, match: "request" }] })
    })

    describe("a title that differs from another only by its article", () => {
      // Jellyseerr's search gives the titles that have the words asked for.
      const byWords = () => {
        const answers = globalThis.fetch
        vi.stubGlobal("fetch", async (url: string, init: any) => {
          const { host, pathname, searchParams } = new URL(url), found = await answers(url, init)
          if (host !== "seerr" || !pathname.endsWith("/search")) return found
          const { results } = await found.json()
          return json({ results: results.filter((x: any) => String(x.title ?? x.name).toLowerCase().includes((searchParams.get("query") ?? "").toLowerCase())) })
        })
      }
      const pairs = [["The Wren", "Wren"], ["The Spider-Wren", "Spider-Wren"]]
      const asks = pairs.flatMap(([the, bare]) => [{ title: the }, { title: the, kind: "movie" }, { title: `play ${the}` }, { title: `can we watch ${the}` }].map((ask) => ({ ask, the, bare })))

      it.each(asks)("$ask is about $the, not $bare", async ({ ask, the, bare }) => {
        byWords()
        alsoFound = [hit(4, the, { releaseDate: "2019-05-01" })]
        requests = [{ ...requested(6, bare), releaseDate: "1999-05-01" }]
        for (const silent of [false, true]) {
          if (silent) failing({ at: "/movie/6" })
          const found = await play(ask)
          expect(found, `${silent}`).toMatchObject(toRequest)
          expect(saysUnknown(found)).toBeNull()
          expect(found.candidates).toBeUndefined()
        }
      })

      it.each(asks)("$ask is requested when $the is", async ({ ask, the, bare }) => {
        byWords()
        alsoFound = [hit(6, bare, { releaseDate: "1999-05-01" })]
        requests = [{ ...requested(4, the), releaseDate: "2019-05-01" }]
        const found = await play(ask)
        expect(found.next).not.toBe("media_request")
        expect(JSON.stringify(found)).toMatch(/"tmdb_id":4\b|jellyseerr:4/u)
        expect(saysUnknown(found)).toBeNull()
      })
    })

    it.each([[{}, true], [{ at: "/movie/4" }, false]])("says media_request gets a title of its own only when its request could be checked (%j)", async (what, gets) => {
      films = [film(1, "Harbour Light", true)]
      alsoFound = [hit(4, "Harbour Lights", known)]
      failing(what)
      const status = JSON.stringify(await mod.mediaRequestStatus({ title: "Harbour Lights" })), played = JSON.stringify(await play({ title: "Harbour Lights" }))
      expect(status).toContain("is a film of its own")
      expect(played).toContain(gets ? "is a film of its own" : "requests_unavailable")
      for (const said of [status, played]) expect(said.includes("media_request gets it")).toBe(gets)
    })

    it("never says media_request gets a title that is requested, or that nobody could look up", async () => {
      films = [film(1, "Harbour Light", true)]
      requests = [{ ...requested(4, "Harbour Lights"), releaseDate: "2019-05-01" }]
      const about = async (ask: object) => ((await mod.mediaRequestStatus(ask)).notes ?? []).filter((n: string) => n.includes("of its own"))
      expect(await about({ title: "Harbour Lights", tmdb_id: 77 })).toEqual([expect.stringMatching(/tmdb_id 4\).*It's already requested/u)])
      const older = { ...requested(6, "Harbour Lights"), releaseDate: "1999-05-01" }
      requests.push(older)
      failing({ at: "/movie/4" })
      const both = await about({ title: "Harbour Lights" })
      expect(both).toHaveLength(2)
      expect(both.join()).not.toContain("media_request gets it")
      requests.pop()
      alsoFound = [hit(6, "Harbour Lights", { releaseDate: "1999-05-01" })]
      const one = await about({ title: "Harbour Lights" })
      expect(one.find((n: string) => n.includes("tmdb_id 6)"))).toContain("media_request gets it")
      expect(one.find((n: string) => n.includes("tmdb_id 4)"))).toContain("when Jellyseerr answers")
    })

    it.each([[200, true], [503, false], [500, false]])("says media_request gets what they asked for only when that number could be checked (%s)", async (status, gets) => {
      films = [{ ...film(1, "Paper Lantern", true), tmdbId: 5 }]
      alsoFound = [hit(5, "Paper Lantern", known)]
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", async (url: string, init: any) => {
        const { host, pathname } = new URL(url)
        if (host !== "seerr") return answers(url, init)
        if (pathname.endsWith("/movie/4")) return json({ id: 4, title: "Harbour Lights" }, status)
        if (pathname.endsWith("/search")) return json({ results: [hit(5, "Paper Lantern", known)] })
        return answers(url, init)
      })
      const said = JSON.stringify(await play({ title: "Harbour Lights", tmdb_id: 4, kind: "movie" }))
      expect(said).toContain("It can be another name for it or an unrelated title")
      expect(said.includes("media_request gets what they asked for")).toBe(gets)
    })

    describe("with a number", () => {
      const lost = (id: number, status: number) => { failing({ at: `/movie/${id}` }, status); failing({ at: `/tv/${id}` }, 500) }

      it.each([[503, {}], [503, { kind: "movie" }], [500, {}], [500, { kind: "movie" }], ["late", {}], ["late", { kind: "movie" }]])("goes by the search's word on that number when its details come to %s (%j)", async (status, by) => {
        const ask = { title: "Harbour Lights", tmdb_id: 4, ...by }
        alsoFound = [hit(4, "Harbour Lights")]
        if (typeof status === "number") lost(4, status)
        else for (const at of ["/movie/4", "/tv/4"]) late(at)
        expect(await play(ask)).toMatchObject(toRequest)
        requests = [requested(6, "Harbour Lights")]
        expect(await play(ask)).toMatchObject(toRequest)
        alsoFound = [hit(4, "Harbour Lights", known)]
        expect(await play(ask)).toMatchObject({ next: null, diagnosis: { stuck_reason: "requests_unavailable" } })
      })

      it("one it refuses is said with every title of that name", async () => {
        alsoFound = [hit(4, "Harbour Lights", { releaseDate: "2019-05-01" })]
        requests = [{ ...requested(6, "Harbour Lights"), releaseDate: "1999-05-01" }]
        for (const at of ["/movie/77", "/tv/77"]) failing({ at }, 500)
        const { notes } = await play({ title: "Harbour Lights", tmdb_id: 77 })
        for (const id of [4, 6]) expect(notes).toEqual([expect.stringContaining(`tmdb_id ${id}`)])
      })

      it("another title of that name says nothing about a number that went unanswered", async () => {
        alsoFound = [hit(6, "Harbour Lights")]
        lost(4, 503)
        expect(await play({ title: "Harbour Lights", tmdb_id: 4, kind: "movie" })).toMatchObject({ next: null, diagnosis: { stuck_reason: "requests_unavailable" } })
      })

      it.each([{ tmdb_id: 77 }, { tmdb_id: 77, kind: "movie" }, { tmdb_id: 4, kind: "series" }])("one it refuses (%j) is said, and the title it does have is gone by", async (by) => {
        const ask = { title: "Harbour Lights", ...by }
        alsoFound = [hit(4, "Harbour Lights")]
        failing({ at: `/tv/${by.tmdb_id}` }, 500)
        failing({ at: "/movie/77" }, 500)
        expect(await play(ask)).toMatchObject({ ...toRequest, notes: [expect.stringContaining('"Harbour Lights" as the film with tmdb_id 4')] })
        alsoFound = []
        requests = [requested(4, "Harbour Lights")]
        expect(await play(ask)).toMatchObject({ reason: "which_title", candidates: [{ tmdb_id: 4, kind: "movie", match: "request" }], notes: [expect.stringContaining("tmdb_id 4")] })
        requests = []
        const { next, diagnosis } = await play(by)
        expect({ next, fix: diagnosis.likely_fix }).toEqual({ next: null, fix: expect.stringContaining("Check the number and the kind") })
        down = ["seerr"]
        expect(await play(ask)).toMatchObject(unsure)
      })
    })

    it.each(["the Harbour Lights film from 2019", "the Harbour Lights movie from 2019", "The Harbour Lights film, 2019"])("%s has more readings than are searched for, and Jellyseerr isn't blamed for it", async (title) => {
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", (url: string, init: any) => {
        const { host, pathname, searchParams } = new URL(url)
        return host === "seerr" && pathname.endsWith("/search") && !/^harbour lights$/iu.test(searchParams.get("query") ?? "") ? json({ results: [] }, down.includes(host) ? 503 : 200) : answers(url, init)
      })
      alsoFound = [hit(4, "Harbour Lights", { releaseDate: "2019-05-01" })]
      const found = await play({ title })
      expect(found).toMatchObject(toRequest)
      expect(found).not.toHaveProperty("notes")
      alsoFound = []
      requests = [{ ...requested(4, "Harbour Lights"), releaseDate: "2019-05-01" }]
      expect(await play({ title })).toMatchObject({ reason: "which_title", candidates: [{ tmdb_id: 4, match: "request" }] })
      down = ["seerr"]
      expect(await play({ title })).toMatchObject(unsure)
    })

    it("says so when it plays the one a year off and the year they want couldn't be asked about", async () => {
      films = [film(1, "Harbour Lights", true, { year: 2018 })]
      down = ["seerr"]
      expect(await play({ title: "Harbour Lights 2019" })).toMatchObject({ playable: true, notes: [expect.stringContaining("requests_unavailable")] })
    })

    it.each([500, 503])("a close title without a file is asked about, whatever else is unknown (%i)", async (status) => {
      films = [film(1, "Paper Moth", false)]
      failing({ search: "Papr Moth" }, status)
      const found = await play({ title: "Papr Moth" })
      expect(found).toMatchObject({ next: "media_search_now", other_library_matches: [{ title: "Paper Moth" }], diagnosis: { likely_fix: expect.stringContaining("mean one of other_library_matches") } })
    })

    it("an episode asked for with a film's number is still asked about while it's silent", async () => {
      down = ["seerr"]
      const { candidates } = await play({ title: "Harbour Lights S01E02", tmdb_id: 4, kind: "movie" })
      expect(candidates[0]).toMatchObject({ kind: "movie", tmdb_id: 4, in_library: false })
      expect(candidates[0]).not.toHaveProperty("playable")
    })

    it("a near name is asked about without offering to request theirs", async () => {
      onJellyfin = [inJellyfin("oaks", "Movie", "Paper Moth", 54)]
      expect(await play({ title: "please play Paper Moth" })).toMatchObject({ reason: "which_title", note: expect.stringContaining("media_request asks for theirs") })
      down = ["seerr"]
      const { reason, note } = await play({ title: "please play Paper Moth" })
      expect({ reason, note }).toEqual({ reason: "which_title", note: expect.stringContaining("nobody can tell whether theirs is already requested until Jellyseerr answers") })
      expect(note).not.toContain("media_request")
    })

    it("one that Sonarr has can still be searched for", async () => {
      down = ["seerr"]
      shows = [show(1, "Harbour Lights", 0)]
      expect(await play({ title: "Harbour Lights" })).toMatchObject({ playable: false, reason: "not_on_shelf", next: "media_search_now" })
    })
  })

  it("a title none of them has is not on the shelf", async () => {
    expect(await play({ title: "salt road" })).toMatchObject({ playable: false, reason: "not_on_shelf", next: "media_request", diagnosis: { stuck_reason: "never_requested" } })
    expect(await play({ tmdb_id: 4 })).toMatchObject({ playable: false, reason: "not_on_shelf" })
    requests = [{ id: 9, status: 1, type: "tv", media: { tmdbId: 4 } }]
    expect(await play({ tmdb_id: 4 })).toMatchObject({ playable: false, reason: "not_on_shelf", kind: "series", next: "media_diagnose_and_fix" })
  })

  it("a status or fix is for the very title asked for, not for another one that was requested", async () => {
    films = [film(7, "Glass Orchard", false), film(8, "Glass Orchard Runner", false)]
    requests = [{ id: 9, status: 2, type: "movie", media: { tmdbId: 3008, externalServiceId: 8 } }]
    for (const ask of [{ title: "glass orchard" }, { title: "glass orchard", tmdb_id: 3007, kind: "movie" }]) {
      expect(await mod.mediaDiagnoseAndFix({ ...ask, action: "report_only" }), JSON.stringify(ask)).toMatchObject({ result: "reported", before: { request: { id: null, radarr_id: 7, jellyseerr_status: "never_requested" } } })
    }
    expect(await mod.mediaRequestStatus({ title: "orchard runner" })).toMatchObject({ found: true, request: { id: "jellyseerr:9", radarr_id: 8 } })
  })

  it("a fix by name changes nothing unless that is the title's name, and names what it is about", async () => {
    films = [film(7, "Glass Orchard Runner", false)]
    shows = [show(7, "Glass Orchard", 0)]
    requests = [{ id: 9, status: 2, type: "movie", media: { tmdbId: 3007, externalServiceId: 7 } }]
    expect(await mod.mediaDiagnoseAndFix({ title: "glass orchard", action: "report_only" })).toMatchObject({ title: "Glass Orchard", kind: "series" })
    down = ["sonarr"]
    expect(await mod.mediaDiagnoseAndFix({ title: "glass orchard", action: "rescan" })).toMatchObject({ result: "which_title", candidates: [{ title: "Glass Orchard Runner", kind: "movie", tmdb_id: 3007 }], next: "media_diagnose_and_fix" })
    down = []
    films = [film(7, "Glass Orchard", false)]
    expect(await mod.mediaDiagnoseAndFix({ title: "glass orchard", action: "rescan" })).toMatchObject({ result: "which_title", candidates: [{ kind: "movie" }, { kind: "series" }] })
    expect(await mod.mediaDiagnoseAndFix({ tmdb_id: 4 })).toMatchObject({ result: "no_such_request", next: "media_request" })
  })

  it("a status doesn't call a title unrequested when Jellyseerr or the library didn't answer", async () => {
    films = [film(7, "Glass Orchard", false)]
    down = ["seerr"]
    expect(await mod.mediaRequestStatus({ tmdb_id: 3007 })).toMatchObject({ found: true, request: { jellyseerr_status: "unknown" } })
    expect(await mod.mediaRequestStatus({ tmdb_id: 4 })).toMatchObject({ found: false, reason: "requests_unavailable", diagnosis: { stuck_reason: "requests_unavailable" }, notes: [expect.stringContaining("503")] })
    down = ["radarr"]
    expect(await mod.mediaDiagnoseAndFix({ tmdb_id: 3007 })).toMatchObject({ result: "no_such_request", next: null, before: { diagnosis: { stuck_reason: "library_unreadable" }, notes: [expect.stringContaining("library_unavailable")] } })
    down = ["sonarr"]
    expect(await mod.mediaDiagnoseAndFix({ title: "glass orchard" })).toMatchObject({ result: "no_such_request", before: { library_matches: [{ tmdb_id: 3007 }] } })
    expect(await mod.mediaDiagnoseAndFix({ title: "glass orchard", kind: "movie", action: "report_only" })).toMatchObject({ result: "reported" })
  })

  describe("a requested title that only Jellyfin has (#452)", () => {
    const status = (more: object = {}) => mod.mediaRequestStatus({ title: "Kite Wars: The Long Wind", ...more })
    const fix = (more: object = {}) => mod.mediaDiagnoseAndFix({ title: "Kite Wars: The Long Wind", kind: "movie", ...more })
    beforeEach(() => {
      requests = [{ id: 9, type: "movie", title: "Kite Wars: The Long Wind", media: { tmdbId: 4000 } }]
      onJellyfin = [inJellyfin("j9", "Movie", "Le Vent", 4000)]
    })

    it.each([["by title", {}], ["by number", { title: undefined, tmdb_id: 4000, kind: "movie" }], ["when Radarr no longer knows its number", { gone: true }]])("status says it's ready, %s", async (_how, { gone, ...more }: any) => {
      if (gone) {
        requests[0].media.externalServiceId = 77
        const answers = globalThis.fetch
        vi.stubGlobal("fetch", (url: string, init: any) => (url.includes("/movie/77") ? Promise.resolve(json({}, 404)) : answers(url, init)))
      }
      const said = await status(more)
      expect(said).toMatchObject({ found: true, request: { tmdb_id: 4000, shelf_state: "available" }, file: { on_shelf: true, title_in_jellyfin: "Le Vent", size_bytes: 500 }, diagnosis: { stuck_reason: null, likely_fix: null, human_action_required: false } })
      expect(said.diagnosis.summary).toContain('as "Le Vent"')
      expect(said.diagnosis.summary).toContain("language it starts in wasn't checked")
    })

    it("a show gives its episodes, and says the total isn't known", async () => {
      requests = [{ id: 9, type: "tv", title: "Kite Wars", media: { tmdbId: 4005, tvdbId: 7000 } }]
      onJellyfin = [{ ...inJellyfin("j8", "Series", "Le Vent", undefined, 3), ProviderIds: { Tvdb: "7000" } } as any]
      const { file, diagnosis } = await mod.mediaRequestStatus({ tmdb_id: 4005, kind: "series" })
      expect(file).toMatchObject({ on_shelf: true, episodes_on_disk: 3 })
      expect(diagnosis.stuck_reason).toBeNull()
      expect(diagnosis.summary).toMatch(/3 episodes are there. Whether that's all of them isn't known/u)
    })

    it("a show Jellyfin has by a TVDB number only Sonarr knows is ready too", async () => {
      requests = [{ id: 9, type: "tv", title: "Kite Wars", media: { tmdbId: 4005 } }]
      onJellyfin = [{ ...inJellyfin("j8", "Series", "Le Vent", undefined, 3), ProviderIds: { Tvdb: "7000" } } as any]
      const answers = globalThis.fetch
      let lookup: () => any = () => json([{ title: "Kite Wars", tmdbId: 4005, tvdbId: 7000 }])
      vi.stubGlobal("fetch", (url: string, init: any) => (new URL(url).pathname.endsWith("/series/lookup") ? Promise.resolve(lookup()) : answers(url, init)))
      for (const ask of [{ tmdb_id: 4005, kind: "series" }, { title: "Kite Wars" }]) {
        expect(await mod.mediaRequestStatus(ask)).toMatchObject({ request: { shelf_state: "available" }, file: { title_in_jellyfin: "Le Vent", episodes_on_disk: 3 } })
        expect(await play(ask)).toMatchObject({ playable: true })
      }
      // An entry left without its files, under the other number, doesn't hide the one that has them.
      onJellyfin.unshift(inJellyfin("j7", "Series", "Kite Wars", 4005, 0))
      for (const tvdbId of [undefined, 7000]) {
        requests[0].media.tvdbId = tvdbId
        expect(await mod.mediaRequestStatus({ tmdb_id: 4005, kind: "series" })).toMatchObject({ file: { title_in_jellyfin: "Le Vent", episodes_on_disk: 3 } })
      }
      delete requests[0].media.tvdbId
      onJellyfin.shift()
      lookup = () => json({}, 503)
      const unsure = await mod.mediaRequestStatus({ tmdb_id: 4005, kind: "series" })
      expect(unsure).toMatchObject({ request: { shelf_state: "unknown_library_unreadable" }, diagnosis: { stuck_reason: "library_unreadable" } })
      expect(unsure.diagnosis.summary).toContain("Sonarr couldn't say which show this is")
      lookup = () => json([])
      expect(await mod.mediaRequestStatus({ tmdb_id: 4005, kind: "series" })).toMatchObject({ request: { shelf_state: "not_on_shelf" }, file: null })
    })

    it.each([["", undefined], [", when a search is asked for", "rescan"]])("a fix changes nothing and doesn't call for a person%s", async (_how, action) => {
      expect(await fix({ action })).toMatchObject({ result: "already_on_shelf", human_action_required: false, message: expect.stringContaining("Nothing was changed. Ready to watch") })
      expect(changed).toEqual([])
    })

    it("play opens it by Jellyfin's name", async () => {
      const said = await play({ title: "Kite Wars: The Long Wind" })
      expect(said).toMatchObject({ playable: true, title: "Kite Wars: The Long Wind" })
      expect(said.play_url).toContain("query=Le%20Vent")
    })

    it("one that is nowhere is still stuck, and one Radarr has without a file is Radarr's to tell", async () => {
      onJellyfin = []
      expect(await status()).toMatchObject({ file: null, request: { shelf_state: "not_on_shelf" }, diagnosis: { stuck_reason: expect.any(String) } })
      expect((await fix()).result).toBe("manual_required")
      onJellyfin = [inJellyfin("j9", "Movie", "Le Vent", 4000)]
      films = [film(7, "Kite Wars: The Long Wind", false, { tmdbId: 4000 })]
      requests[0].media.externalServiceId = 7
      expect((await status()).file).toMatchObject({ on_shelf: false })
    })

    it("isn't called stuck while Jellyfin can't say", async () => {
      down = ["jellyfin"]
      const said = await status()
      expect(said).toMatchObject({ request: { shelf_state: "unknown_library_unreadable" }, diagnosis: { stuck_reason: "library_unreadable", human_action_required: false } })
      expect(said.diagnosis.summary).toContain("may be on the shelf already")
      expect(JSON.stringify(said.notes)).toContain("jellyfin_unavailable")
      expect(await fix()).toMatchObject({ result: "library_unreadable", human_action_required: false, next: null })
      // Nor is anything offered for a number Radarr no longer has.
      requests[0].media.externalServiceId = 77
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", (url: string, init: any) => (url.includes("/movie/77") ? Promise.resolve(json({}, 404)) : answers(url, init)))
      for (const how of [{}, { dry_run: true }, { action: "rescan" }]) expect(await fix(how)).toMatchObject({ result: "library_unreadable", next: null })
      down = []; onJellyfin = []
      for (const how of [{}, { dry_run: true }, { action: "rescan" }]) expect(await fix(how)).toMatchObject({ result: "manual_required", before: { request: { shelf_state: "not_on_shelf" } } })
      expect(await play({ title: "Kite Wars: The Long Wind" })).toMatchObject({ playable: false, reason: "not_on_shelf" })
      expect(changed).toEqual([])
    })
  })

  describe("a title given with an episode or season (#188)", () => {
    const status = (title: string, more = {}) => mod.mediaRequestStatus({ title, ...more })
    const soon = new Date(Date.now() + 5 * 864e5).toISOString()
    beforeEach(() => {
      shows = [show(1, "Paper Lantern", 2)]
      episodes = [[1, 1, true], [1, 2, true], [1, 3, false], [1, 4, false, soon]].map(([seasonNumber, episodeNumber, hasFile, airDateUtc = "2020-01-01T00:00:00Z"]) => ({ seasonNumber, episodeNumber, hasFile, airDateUtc }))
    })

    it.each(["Paper Lantern S01E02", "paper lantern s1e2", "Paper Lantern 1x02", "Paper Lantern season 1 episode 2", "season one episode two of Paper Lantern"])("%s is found by both tools, and is there", async (title) => {
      expect(await play({ title })).toMatchObject({ playable: true, title: "Paper Lantern", tmdb_id: 1001, episode_asked: "S01E02 of Paper Lantern is on the shelf." })
      const answer = await status(title)
      expect(answer).toMatchObject({ found: true, episode_asked: "S01E02 of Paper Lantern is on the shelf." })
      expect(answer.diagnosis.summary).toMatch(/^S01E02 of Paper Lantern is on the shelf\. /u)
    })

    it.each([
      ["Paper Lantern S01E03", "S01E03 of Paper Lantern isn't on the shelf.", "media_search_now"],
      ["Paper Lantern S01E04", `S01E04 of Paper Lantern isn't on the shelf: it airs on ${soon.slice(0, 10)}.`, null],
      ["Paper Lantern S01E09", "Nothing here lists S01E09 of Paper Lantern.", null],
      ["Paper Lantern season 7", "Nothing here lists a season 7 of Paper Lantern.", null],
    ])("having the show doesn't make %s playable", async (title, said, next) => {
      expect(await play({ title })).toMatchObject({ playable: false, play_url: null, reason: "episode_not_on_shelf", next, episode_asked: said })
      expect((await status(title)).episode_asked).toBe(said)
    })

    it.each([
      ["Ekl season 1", "Elk", "Season 1 of Elk: 2 of 3 aired episodes are on the shelf."],
      ["Ekl series 1", "Elk", "Season 1 of Elk: 2 of 3 aired episodes are on the shelf."],
      ["Mistyy season 1", "Misty", "Season 1 of Misty: 2 of 3 aired episodes are on the shelf."],
      ["Mistyy S01E03", "Misty", "S01E03 of Misty isn't on the shelf."],
      ["season 1 episode 2 of Mistyy", "Misty", "S01E02 of Misty is on the shelf."],
      ["pilot of Mistyy", "Misty", "This is about Misty as a whole. It doesn't say whether the episode they named is on the shelf."],
    ])("a search for %s, with a slip in %s, still says whether the season or episode is there", async (query, title, said) => {
      shows = [show(1, title, 2)]
      expect(await mod.mediaSearch({ query })).toMatchObject({ episode_asked: said, library_matches: [{ title }] })
      expect(await play({ title: query })).toMatchObject({ playable: false, reason: "which_title", candidates: [{ title }] })
    })

    it.each([["Ekl season 1", "Elk", "Kel"], ["watch Ekl season 1", "Elk", "Kel"], ["Ekl season 1", "Elk: Red Moon", "Elk: Blue Sun"], ["Mistyy season 1", "Misty", "Mistry"]])("a search for %s gives no one show's season when it may be %s or %s", async (query, ...titles) => {
      shows = titles.map((title, i) => show(i + 1, title, 2))
      const answer = await mod.mediaSearch({ query })
      expect(answer.episode_asked).toBe("Whether the episode they named is on the shelf isn't known yet.")
      expect(answer.library_matches.map((c: any) => c.title).sort()).toEqual([...titles].sort())
    })

    it("counts a season, and doesn't guess at a range or an episode with no season", async () => {
      expect(await play({ title: "Paper Lantern season 1" })).toMatchObject({ playable: true, episode_asked: "Season 1 of Paper Lantern: 2 of 3 aired episodes are on the shelf." })
      for (const title of ["Paper Lantern episode 3", "Paper Lantern S01E02-E03", "Paper Lantern S01E02-03", "Paper Lantern S01E01-S01E02", "Paper Lantern S01E02 E03", "Paper Lantern S01E02 S01E03", "Paper Lantern S01-S03"]) {
        expect((await play({ title })).episode_asked, title).toBe("This is about Paper Lantern as a whole. It doesn't say whether the episode they named is on the shelf.")
      }
    })

    it.each([
      ["Paper Lantern first season", "Season 1 of Paper Lantern: 2 of 3 aired episodes are on the shelf."],
      ["the 1st season of Paper Lantern", "Season 1 of Paper Lantern: 2 of 3 aired episodes are on the shelf."],
      ["Paper Lantern's first season", "Season 1 of Paper Lantern: 2 of 3 aired episodes are on the shelf."],
      ["second episode of the first season of Paper Lantern", "S01E02 of Paper Lantern is on the shelf."],
      ["Paper Lantern first season second episode", "S01E02 of Paper Lantern is on the shelf."],
      ["Paper.Lantern.S01E02.1080p.WEB.h264", "S01E02 of Paper Lantern is on the shelf."],
      ["Paper.Lantern.S01E02.The.Long.Road.720p.WEB-DL.h264-GRP", "S01E02 of Paper Lantern is on the shelf."],
      ["Paper Lantern - S01E02 - The Long Road.mkv", "S01E02 of Paper Lantern is on the shelf."],
      ["[NONE] Paper Lantern - S01E02 [1080p]", "S01E02 of Paper Lantern is on the shelf."],
      ["/tv/Paper Lantern/Season 1/Paper Lantern - S01E02 WEBDL-1080p.mkv", "S01E02 of Paper Lantern is on the shelf."],
      ["Paper.Lantern.Season.1.1080p", "Season 1 of Paper Lantern: 2 of 3 aired episodes are on the shelf."],
      ["Paper.Lantern.Season.1.Episode.2.1080p.WEB", "S01E02 of Paper Lantern is on the shelf."],
      ["[NONE]_Paper_Lantern_S01E02_[1080p].mkv", "S01E02 of Paper Lantern is on the shelf."],
      ["/tv/Paper Lantern/Season 1/Paper Lantern - S01E02 WEBDL-1080p.en.srt", "S01E02 of Paper Lantern is on the shelf."],
      ["/downloads/Paper.Lantern.S01E02.1080p.WEB.h264-NONE/abc123.mkv", "S01E02 of Paper Lantern is on the shelf."],
      ["/tv/Paper Lantern/Season 1/S01E02.mkv", "S01E02 of Paper Lantern is on the shelf."],
      ["/tv/Paper Lantern/Season 1/abc123.mkv", "Season 1 of Paper Lantern: 2 of 3 aired episodes are on the shelf."],
      ["/tv/Paper Lantern/Season 1", "Season 1 of Paper Lantern: 2 of 3 aired episodes are on the shelf."],
    ])("%s is found by both tools", async (title, said) => {
      expect(await play({ title })).toMatchObject({ playable: true, title: "Paper Lantern", episode_asked: said })
      expect(await status(title)).toMatchObject({ found: true, episode_asked: said })
    })

    it.each(["latest episode of Paper Lantern", "last season of Paper Lantern", "the last two episodes of Paper Lantern", "first and second season of Paper Lantern", "second to last episode of Paper Lantern",
      "Paper Lantern's last episode", "Paper Lantern final episode", "Paper Lantern season 1 last episode", "new episode of Paper Lantern", "Paper Lantern season finale", "season 1 finale of Paper Lantern", "[NONE] Paper Lantern - 03 [1080p].mkv",
      "Paper Lantern first and second episodes", "Paper Lantern latest episode", "last episode of season 1 of Paper Lantern", "Paper.Lantern.Season.1-2.1080p", "Paper Lantern Season 1 & 2 1080p", "Paper Lantern Season 1 Season 2 1080p", "Paper Lantern Season 1 & S02 1080p", "Paper.Lantern.Season.1.Episode.2.Episode.3.1080p", "Paper.Lantern.Season.1.Episode.2.E03.1080p", "Paper.Lantern.Season.1.to.3.1080p.WEB", "Paper.Lantern.Seasons.1-3.1080p", "Paper Lantern Season 1 Episode 2 and 3 1080p", "third episode of Paper Lantern", "Paper Lantern episodes 1 and 2", "Paper Lantern season 1 episodes 1, 2 and 3", "Paper Lantern seasons 1 and 2",
      "first two episodes of Paper Lantern", "Paper.Lantern.S01E01E02.1080p.WEB", "Paper.Lantern.S01-S03.1080p.WEB",
      "Paper.Lantern.S01E02-S01E03", "Paper.Lantern.S01E02,E03", "Paper.Lantern.1x02-1x03", "Paper.Lantern.S01E02.and.E03.720p", "Paper.Lantern.S01.S02.1080p", "Paper.Lantern.S01+S02.1080p", "Paper.Lantern.S01E02+E03.1080p", "Paper.Lantern.S01E02\u2013E03.1080p", "Paper.Lantern.S01E02,03.1080p", "Paper Lantern S01E02 & 03 1080p",
      "Paper.Lantern.S01E02.through.S01E03.1080p", "Paper.Lantern.S01E02.or.E03", "Paper.Lantern.1x02-1x03.1080p", "Paper Lantern S01E01 and S01E02", "Paper.Lantern.2025.03.05.1080p.WEB"])("finds the show for %s, and doesn't guess at the episode", async (title) => {
      const unsaid = "This is about Paper Lantern as a whole. It doesn't say whether the episode they named is on the shelf."
      expect(await play({ title })).toMatchObject({ title: "Paper Lantern", episode_asked: unsaid })
      expect((await status(title)).episode_asked).toBe(unsaid)
    })

    it.each(["Football: The Last Season", "Football Final Season", "Football: The New Season", "Football Finale"])("%s may be a title of its own, so Football is only asked about", async (title) => {
      shows = [show(1, "Football", 2)]
      expect(await play({ title })).toMatchObject({ playable: false, reason: "which_title", candidates: [{ title: "Football" }], note: expect.stringContaining("media_request") })
      expect(await status(title)).toMatchObject({ found: false, library_matches: [{ title: "Football" }] })
      shows = [show(1, "Football", 2), show(2, title, 2)]
      expect(await play({ title })).toMatchObject({ playable: true, title })
    })

    describe("words around a title that no other reading knows (#185, #188)", () => {
      const wordings = ["last Copper Lane episode", "new Copper Lane episode", "the new Copper Lane", "Copper Lane new season", "Copper Lane last season", "Copper Lane S01 finale", "Copper Lane finale", "Copper Lane - last episode",
        "Copper Lane season premiere", "premiere of Copper Lane", "pilot of Copper Lane", "Copper Lane's pilot episode", "all episodes of Copper Lane", "an episode of Copper Lane", "Copper Lane episodes", "the show Copper Lane", "Copper Lane tv show",
        "the 2025 Copper Lane series", "/tv/Copper Lane {tvdb-990002}/Season 1/S01E03.mkv", "[NONE] Copper Lane [1080p]", "/tv/Copper Lane/x.mkv",
        "pilot of Coper Lane", "season opener of Copper Lane", "Copper Lane miniseries", "Copper Lane Christmas special", "the original Copper Lane", "Copper Lane 4k", "Copper Lane in Italian", "[NONE] Copper Lane [BD 1080p][x265]",
        "watch the pilot of Copper Lane", "Copper Lane from the start", "episodio pilota di Copper Lane"]

      it.each([
        ["Ekl reunion", "Elk"], ["reunion of Ekl", "Elk"], ["Elk's Christmas reunion", "Elk"], ["Ekl HDR", "Elk"], ["Ekl in 4k HDR", "Elk"], ["Ekl 1080p", "Elk"], ["Ekl Blu-ray", "Elk"], ["Reunion Christmas special", "Reunion"],
        ["Coper Lane Blu-Ray", "Copper Lane"], ["Coper Lane WEB-DL", "Copper Lane"], ["watch Coper-Lane", "Copper-Lane"], ["watch Coper-Lane 4k", "Copper-Lane"], ["Coper-Lane Christmas special", "Copper-Lane"],
      ])("finds the show in %s (#363)", async (query, title) => {
        shows = [show(1, title, 2)]; seerrNeedsWords = true
        expect((await mod.mediaSearch({ query })).library_matches).toEqual([expect.objectContaining({ title })])
        expect(await play({ title: query })).toMatchObject({ playable: false, reason: "which_title", candidates: [expect.objectContaining({ title })] })
        expect(changed).toEqual([])
      })

      it.each(["let's watch Elk's Christmas special", "Elk's Christmas special of 2019", "Elk's New Year special", "Elk's New Year's special", "Elk's New Year's Eve special"])("finds the possessive title in %s (#363)", async (query) => {
        shows = [show(1, "Elk", 2)]; seerrNeedsWords = true
        expect((await mod.mediaSearch({ query })).library_matches).toEqual([expect.objectContaining({ title: "Elk" })])
        expect(await play({ title: query })).toMatchObject({ playable: false, reason: "which_title", candidates: [expect.objectContaining({ title: "Elk" })] })
        expect(changed).toEqual([])
      })

      it.each(["Lark's Diner Christmas special", "Lark’s Diner season 1", "the Lark`s Diner season 1", "Lark'S favourite Elk episode", "La\u0301rk's Diner Christmas special"])("does not mistake %s for the possessive owner (#432)", async (query) => {
        shows = [show(1, "Lark", 2)]; seerrNeedsWords = true
        expect((await mod.mediaSearch({ query })).library_matches).toEqual([])
        expect(await play({ title: query })).toMatchObject({ playable: false, reason: "not_on_shelf" })
      })

      it.each(["Lark's Christmas special", "Lark’s season 1", "Lark`s Christmas special", "Lark'S Christmas special", "Larks Christmas special", "La\u0301rk's Christmas special"])("still finds the short title in %s (#432)", async (query) => {
        shows = [show(1, "Lark", 2)]; seerrNeedsWords = true
        expect((await mod.mediaSearch({ query })).library_matches).toEqual([expect.objectContaining({ title: "Lark" })])
        expect(await play({ title: query })).toMatchObject({ playable: false, reason: "which_title", candidates: [expect.objectContaining({ title: "Lark" })] })
      })

      it.each(["Lark's Diner Christmas special", "Lark’s Diner season 1"])("finds the full possessive title in %s (#432)", async (query) => {
        shows = [show(1, "Lark", 2), show(2, "Lark's Diner", 2)]; seerrNeedsWords = true
        expect((await mod.mediaSearch({ query })).library_matches).toEqual([expect.objectContaining({ title: "Lark's Diner" })])
      })

      it.each(["Lark's favourite Elk episode", "watch Lark’s favorite Elk episode"])("finds the named show rather than the possessive owner in %s (#432)", async (query) => {
        shows = [show(1, "Lark", 2), show(2, "Elk", 2)]; seerrNeedsWords = true
        expect((await mod.mediaSearch({ query })).library_matches).toEqual([expect.objectContaining({ title: "Elk" })])
        expect(await play({ title: query })).toMatchObject({ playable: false, reason: "which_title", candidates: [expect.objectContaining({ title: "Elk" })] })
      })

      it("does not mistake another favourite show for a near name (#432)", async () => {
        shows = [show(1, "Lark", 2), show(2, "Elk", 2)]; seerrNeedsWords = true
        expect((await mod.mediaSearch({ query: "Lark's favourite Elm episode" })).library_matches).toEqual([])
      })

      it.each([["watch Ekl season 1", "Elk"], ["all of Ekl season 1", "Elk"], ["Ekl season 1 in Italian", "Elk"], ["Misty y season 1", "Misty"], ["let's watch all of Ekl season 1 in Italian", "Elk"], ["season 1 of Ekl in Italian", "Elk"], ["watch Elk season 1", "Elk"], ["all of Elk season 1", "Elk"], ["Elk season 1 in Italian", "Elk"]])("counts the season in %s (#363)", async (query, title) => {
        shows = [show(1, title, 2)]; seerrNeedsWords = true
        expect(await mod.mediaSearch({ query })).toMatchObject({ episode_asked: `Season 1 of ${title}: 2 of 3 aired episodes are on the shelf.`, library_matches: [{ title }] })
        expect(await play({ title: query })).toMatchObject({ playable: false, reason: "which_title", candidates: [expect.objectContaining({ title })] })
        expect(changed).toEqual([])
      })

      it.each(["watch Watch Copper Lane 4k", "watch Watch Copper Lane", "please watch Watch Copper Lane 4k", "can you please play Watch Copper Lane"])("finds the title that starts with watch in %s (#363)", async (query) => {
        shows = [show(1, "Copper Lane", 2), show(2, "Watch Copper Lane", 2)]; seerrNeedsWords = true
        expect((await mod.mediaSearch({ query })).library_matches[0]).toMatchObject({ title: "Watch Copper Lane" })
        expect(await play({ title: query })).toMatchObject({ playable: false, reason: "which_title", candidates: [{ title: "Watch Copper Lane" }] })
        expect(changed).toEqual([])
      })

      it.each(["Copper Lane-Red Moon", "Copper Lane - Red Moon 4k", "Copper Lane - Red Moon S01E01", "Copper Lane - Red Moon S01E01 4k", "Copper Lane - Red Moon season 1 episode 2", "watch Copper Lane-Red Moon", "Copper Lane: Reunion", "Copper Lane-Red Moon - Blue Sun"])("does not mistake the missing spin-off %s for its parent (#363)", async (title) => {
        shows = [show(1, "Copper Lane", 2)]; seerrNeedsWords = true
        expect(await play({ title })).toMatchObject({ playable: false, reason: "not_on_shelf", next: "media_request" })
        expect(await status(title)).toMatchObject({ found: false, library_matches: [] })
        expect(changed).toEqual([])
      })

      describe("the same wordings with more said around them (#363)", () => {
        const known = (title: string) => ({ id: 77, mediaType: "tv", name: title, title })
        const finds = async (query: string, title: string) => {
          shows = [show(1, title, 2)]; seerrNeedsWords = true
          const answer = await mod.mediaSearch({ query })
          expect(answer.library_matches).toEqual([expect.objectContaining({ title })])
          expect(await play({ title: query })).toMatchObject({ playable: false, reason: "which_title", candidates: [expect.objectContaining({ title })] })
          expect(changed).toEqual([])
          return answer.episode_asked
        }
        const findsNothing = async (query: string, title: string) => {
          shows = [show(1, title, 2)]; seerrNeedsWords = true
          expect((await mod.mediaSearch({ query })).library_matches).toEqual([])
          expect(await play({ title: query })).toMatchObject({ playable: false, reason: "not_on_shelf" })
        }

        it.each(["please watch The Last Harbour tv show all episodes", "please watch The Last Harbour tv show all episodes in Italian", "can you please play The Last Harbour season 1 all episodes in 4k please",
          "please can you put on The Last Harbour tv show season 1 all episodes in Italian", "The Last Harbour on Blu-ray with subtitles", "watch The Last Harbour season 1", "The Last Harbour tv show all episodes"])("knows the longer title in %s", async (query) => {
          shows = [show(1, "Harbour", 2)]; alsoFound = [known("The Last Harbour")]
          // As Jellyseerr does: words that aren't in a name find nothing.
          const found = alsoFound, fetchAll = fetch
          vi.stubGlobal("fetch", async (url: string, init: any) => {
            const { host, pathname, searchParams } = new URL(url)
            if (host === "seerr" && pathname.endsWith("/search")) alsoFound = found.filter((r) => r.title.toLowerCase().includes((searchParams.get("query") ?? "").toLowerCase()))
            return fetchAll(url, init)
          })
          const answer = await mod.mediaSearch({ query })
          expect(answer.library_matches).toEqual([])
          expect(JSON.stringify(answer)).toContain("The Last Harbour\"")
          expect(await play({ title: query })).toMatchObject({ playable: false, reason: "not_on_shelf" })
          shows = [show(1, "Harbour", 2), show(2, "The Last Harbour", 2)]
          expect((await mod.mediaSearch({ query })).library_matches).toEqual([expect.objectContaining({ title: "The Last Harbour" })])
        })

        it.each(["Coper Lane - Complete season 1", "Coper Lane - The Complete Season 1", "Coper Lane: all of season 1", "Copper Lane - Italian season 1", "Copper Lane - Christmas season 1", "Copper Lane-Complete season 1", "Copper Lane - Complete 4k",
          "Copper Lane - Complete in Italian", "Copper Lane - Italian 4k", "Copper Lane: English with subtitles", "Copper Lane: everything in 4k", "Copper Lane - The whole thing in 4k", "Copper Lane-Italian", "Copper Lane - Dubbed", "Copper Lane - English Audio",
          "Copper Lane - The Original", "Copper Lane - Uncut 4k", "Copper Lane - Anniversary Edition", "Copper Lane - the Christmas special", "Copper Lane - with the garden", "copper lane - my wife wants it", "tonight - copper lane 4k"])("takes %s for the show, not a spin-off", (query) => finds(query, "Copper Lane"))

        it.each(["copper lane: red moon", "Copper Lane: Red Moon season 1", "Copper Lane - Red Moon first season", "Copper Lane - Red Moon seasons 1 and 2", "Copper Lane - Red Moon pilot", "Copper Lane - Red Moon Christmas special",
          "Copper Lane - Red Moon tv show", "Copper Lane - Red Moon S01E01 1080p WEB-DL", "Copper Lane -Red Moon", "Copper Lane- Red Moon", "Copper Lane:Red Moon", "watch copper lane - Red Moon in Italian"])("takes %s for a spin-off, here or not", async (query) => {
          await findsNothing(query, "Copper Lane")
          shows = [show(1, "Copper Lane", 2), show(2, "Copper Lane: Red Moon", 2)]
          expect((await mod.mediaSearch({ query })).library_matches).toEqual([expect.objectContaining({ title: "Copper Lane: Red Moon" })])
        })

        // Asking about a show that's here costs less than hiding it, so in small letters only a colon makes a name of what follows.
        it.each(["tonight", "tonight please", "asap", "living room", "on netflix", "no subtitles", "italian subs", "ideally in 4k", "police drama", "the bbc drama", "both seasons", "part 2", "christmas", "dad's favourite", "reunion", "red moon", "Tonight please", "Living room please", "French subtitles", "Both seasons"]
          .map((after) => `Copper Lane - ${after}`).concat("Copper Lane-thanks", "copper lane \u2014 thanks!", "Copper Lane-style shows", "quick one - copper lane tonight", "for mum - copper lane tonight", "Hey - Watch Copper Lane 4k"))("asks about the show in %s", (query) => finds(query, "Copper Lane"))
        it.each(["no way home", "the way back", "made for love", "still here", "it begins", "home"])("takes copper lane: %s for a spin-off", (after) => findsNothing(`copper lane: ${after}`, "Copper Lane"))

        // Once a season, a kind or a copy is named, only two words of a name in capitals make it another show's.
        it.each(["copper lane: start season 1", "copper lane: mum wants season 1", "copper lane: resume s01e02", "copper lane: unwatched episodes", "copper lane: Just season 1", "copper lane: ideally in 4k", "Copper Lane - 4K for Mum", "Copper Lane - Netflix please",
          "Copper Lane - The 2019 BBC show", "Copper Lane - Continue season 1", "Copper Lane - Random episode", "Copper Lane - Italian dub with English subs", "Copper Lane - Grandma Jean wants season 1", "Copper Lane - Continue Watching Season 1"])("asks about the show in %s", (query) => finds(query, "Copper Lane"))
        it.each(["Elk-for mum", "elk-like shows", "elk-mum wants season 1", "Elk-on netflix", "Elk-bbc drama", "Elk-dad's favourite show"])("asks about the show in %s", (query) => finds(query, "Elk"))
        it.each([["Tomorrow: Red Moon", "Tomorrow"], ["Good Time - Red Moon", "Good Time"], ["Copper Lane: Italian Moon", "Copper Lane"], ["Copper Lane: Everything", "Copper Lane"]])("takes %s for a spin-off", findsNothing)

        it.each([["please watch Copper Lane", "Copper Lane", "Watch Copper Lane"], ["can we watch copper lane 4k", "Copper Lane", "Watch Copper Lane"], ["let's watch Copper Lane season 1", "Copper Lane", "Watch Copper Lane"], ["can you play dirty", "Dirty", "Play Dirty"]])("takes the request off %s", async (query, title, other) => {
          shows = [show(1, title, 2), show(2, other, 2)]; seerrNeedsWords = true
          expect((await mod.mediaSearch({ query })).library_matches).toEqual([expect.objectContaining({ title })])
          alsoFound = [known(other)]
          await finds(query, title)
        })
        it.each(["first and second season of Ekl", "first and second season of Elk in 4k", "the first and second episode of Ekl season 1", "Ekl season 1 2", "watch Ekl season 1 - 2"])("doesn't answer about one season or episode in %s", async (query) => {
          expect(await finds(query, "Elk")).toMatch(/as a whole/u)
        })
        it.each(["Copper Lane 4k remux Dolby Vision", "Copper Lane 4k WEB-DL Dolby Vision", "Copper Lane 4k remux in Italian"])("knows the longer title in %s", async (query) => {
          alsoFound = [known("Copper Lane")]
          await findsNothing(query, "Copper")
        })

        it.each([["class reunion", "Glass"], ["Class Reunion 4k", "Glass"], ["the class reunion", "Glass"], ["reunion of the class", "Glass"], ["cast reunion", "Cats"], ["the cast's reunion", "Cats"], ["Misty's Burgers reunion", "Misty"], ["Dad's reunion", "Dead"], ["house reunion", "Mouse"], ["Brian's episode", "Brain"], ["Madea's Family Reunion", "Madea"], ["Bob's Burgers Christmas special of 2019", "Bob"], ["last week's special of 2019", "Weak"], ["Elm on Blu-ray", "Elk"], ["my Dune HDR", "June"], ["watch spider-man season 1", "Spider"]])("doesn't take %s for %s", findsNothing)
        it.each(["the Ekl reunion", "Elk's reunion"])("finds the show in %s", (query) => finds(query, "Elk"))
        it.each([["Wern reunion", "Wren"], ["Wrne reunion", "Wren"], ["Fenr reunion", "Fern"], ["Fren reunion", "Fern"], ["Mitsy reunion", "Misty"], ["Mistyy reunion", "Misty"], ["Carne reunion", "Crane"], ["Cranee reunion", "Crane"],
          ["watch Wern reunion", "Wren"], ["the Wern reunion", "Wren"], ["Wern reunion 4k", "Wren"], ["Wern's reunion", "Wren"], ["the reunion of Wern", "Wren"], ["Wern reunion for mum", "Wren"], ["Wern cast reunion", "Wren"], ["Ekl reunion for mum", "Elk"]])("finds the show in %s, a name misspelt", finds)

        it.each(["Elk's Christmas special of 2019 in Italian", "Elk's Christmas special of 2019 4k", "let's watch Elk's Christmas special of 2019 please", "Elk's 2019 Christmas special", "Elk's New Year's Day special", "Elk's Christmas Day special",
          "Ekl Blu ray", "Ekl on Blu-ray", "Ekl full hd", "Ekl ultra hd", "Ekl DV", "Ekl SDR", "Ekl Atmos"])("finds the show in %s", (query) => finds(query, "Elk"))

        const seasons = ["season 1", "s1"].flatMap((s) => [`watch X ${s}`, `all X ${s}`, `the whole of X ${s}`, `X ${s} in Italian`, `X ${s} 4k`])
        it.each([["Ekl", "Elk"], ["Coper Lane", "Copper Lane"]].flatMap(([said, title]) => [...seasons, "the whole first season of X", "X's first season", "all of X's first season", "watch X's season 1", "X complete season 1", "X season 1 complete", "all episodes of X season 1"].map((q) => [q.replace("X", said), title])))("counts the season in %s", async (query, title) => {
          expect(await finds(query, title)).toBe(`Season 1 of ${title}: 2 of 3 aired episodes are on the shelf.`)
        })
        it("counts the season of a title with its last letter apart", async () => {
          expect(await finds("Mist y season 1", "Misty")).toBe("Season 1 of Misty: 2 of 3 aired episodes are on the shelf.")
        })
        it.each(["watch Ekl S01E02", "Ekl S01E02 in Italian", "play S01E02 of Ekl"])("knows the episode in %s", async (query) => {
          expect(await finds(query, "Elk")).toBe("S01E02 of Elk is on the shelf.")
          shows = [show(1, "Elk", 2), show(2, "Kel", 2)]
          expect((await mod.mediaSearch({ query })).episode_asked).toBe("Whether the episode they named is on the shelf isn't known yet.")
        })
        it.each(["watch Ekl season 1 last episode", "watch Ekl S01E02-03", "watch Ekl season 1 and 2"])("doesn't guess at the episode in %s", async (query) => {
          expect(await finds(query, "Elk")).toBe("This is about Elk as a whole. It doesn't say whether the episode they named is on the shelf.")
        })
      })

      it("does not mistake the spin-off of a hyphenated show for the show (#363)", async () => {
        shows = [show(1, "Copper-Lane", 2)]; seerrNeedsWords = true
        for (const title of ["Copper-Lane - Red Moon", "Copper-Lane-Red Moon"]) expect(await play({ title })).toMatchObject({ playable: false, reason: "not_on_shelf" })
      })

      it("does not use a different extra word as a slip when counting a season (#363)", async () => {
        shows = [show(1, "Misty", 2)]; seerrNeedsWords = true
        expect((await mod.mediaSearch({ query: "Misty x season 1" })).episode_asked).toBe("This is about Misty as a whole. It doesn't say whether the episode they named is on the shelf.")
      })

      it.each([["Misty Christmas special", "Misty"], ["Mistyy Christmas special", "Misty"], ["episodio pilota di Misty", "Misty"], ["Kite Christmas special", "Kite"], ["Ktie Christmas special", "Kite"], ["Elk Christmas special", "Elk"], ["Ekl Christmas special", "Elk"], ["the Ekl Christmas special", "Elk"], ["Christmas special of Elk", "Elk"], ["Misty Christmas special 2024", "Misty"], ["Misty (2024) Christmas special", "Misty"], ["show me the Misty Christmas special", "Misty"],
        ...["watch Ekl", "play Ekl 4k", "Ekl 4k", "Ekl box set", "Ekl dubbed", "Ekl in Italian", "Ekl with subtitles", "the new Ekl", "Elk's Christmas special", "Ekl\u2019s Christmas special", "the finale of Elk's season 1"].map((q) => [q, "Elk"]), ["watch Mistyy", "Misty"]])("finds the one-word title in %s", async (query, title) => {
        shows = [show(1, title, 2)]; seerrNeedsWords = true
        expect((await mod.mediaSearch({ query })).library_matches).toEqual(expect.arrayContaining([expect.objectContaining({ title })]))
        expect(await play({ title: query })).toMatchObject({ playable: false, reason: "which_title", candidates: [expect.objectContaining({ title })] })
      })

      it.each([["some Christmas comedies", "Home"], ["Christmas comedies like that", "Them"], ["Christmas comedies for her", "Her"], ["Christmas elf comedies", "Elk"], ["Elm Christmas special", "Elk"], ["Kle Christmas special", "Elk"], ["watch Elm", "Elk"], ["Elm 4k", "Elk"], ["Elm's Christmas special", "Elk"], ["watch Ekl comedies", "Elk"], ["my Dune", "June"], ["the last Dune", "June"], ["watch my Dune 4k", "June"], ["New Year's Eve special", "The Bear"], ["last week's episode", "Weak"], ["Bob's Burgers Christmas special", "Bob"], ["Tom's favourite Elk episode", "Tom"], ["Tom's episode of Copper Lane", "Tom"], ["let's find a Christmas special", "Let"], ["Elk's comedies", "Elk"], ["play art", "Rat"], ["Christmas ekl comedies", "Elk"], ["now Christmas special", "Own"], ["sci-fi series", "CSI"], ["the best sci-fi shows", "CSI: Miami"], ["art shows", "Rat"], ["May shows", "Amy"], ["the live Christmas comedies", "They Live"], ["Christmas comedies for kids", "Kids"], ["Christmas comedy picks", "Packs"], ["Copper Lane: Red Moon", "Moon"], ["Copper Lane: Red Blue Moon", "Blue Moon"], ["Copper Lane: Red Moon", "Lane Red"]])("doesn't take %s for the title %s", async (query, title) => {
        shows = [show(1, title, 2)]; seerrNeedsWords = true
        expect((await mod.mediaSearch({ query })).library_matches).toEqual([])
      })

      it("compares a large shelf only where a name fits", async () => {
        const tracked = Object.assign(Array.from({ length: 1500 }, (_, i) => ({ kind: "movie", title: `Quiet Harbor ${i}`, year: 2000, tmdb_id: i + 1 })), { notes: [] })
        let read = 0
        const shelf = Array.from({ length: 1500 }, (_, i) => ({ Type: "Movie", Id: `j${i}`, Name: i === 7 ? "Amber Field" : `Silver Orchard ${i}`, get ProviderIds() { read += 1; return {} } }))
        expect((await mod.findLibraryCandidates("Amber Field", "any", tracked, { shelf })).map((c: any) => c.title)).toEqual(["Amber Field"])
        expect(read).toBeLessThan(10)
      })

      it.each(["pilot of Birc Point", "Birc Point Christmas special"])("finds a short-word slip in %s", async (query) => {
        shows = [show(1, "Birch Point", 2), show(2, "Point Christmas", 2)]; seerrNeedsWords = true
        const matches = (await mod.mediaSearch({ query })).library_matches
        expect(matches).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Birch Point" })]))
        if (query.startsWith("Birc")) expect(matches.map((c: any) => c.title).sort()).toEqual(["Birch Point", "Point Christmas"])
        expect((await play({ title: query })).candidates).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Birch Point" })]))
      })

      it("still finds the show in a sci-fi request when several CSI shows are here", async () => {
        shows = [...["CSI: Miami", "CSI: NY", "CSI: Cyber", "CSI: Vegas", "CSI: Crime Scene Investigation"].map((title, i) => show(i + 1, title, 2)), show(6, "Black Mirror", 2)]; seerrNeedsWords = true
        expect((await mod.mediaSearch({ query: "sci-fi show Blak Mirror" })).library_matches.map((c: any) => c.title)).toEqual(["Black Mirror"])
      })

      it("preserves the longer title and does not mistake a spin-off for its show in search", async () => {
        shows = [show(1, "Watch Slate Cove", 2), show(2, "Slate Cove Pilot", 2)]; seerrNeedsWords = true
        expect((await mod.mediaSearch({ query: "Watch Slate Cove pilot" })).library_matches.map((c: any) => c.title)).toEqual(["Watch Slate Cove"])
        shows = [show(1, "Copper Lane", 2)]
        expect((await mod.mediaSearch({ query: "Copper Lane: Red Moon" })).library_matches).toEqual([])
      })

      it("finds a Jellyfin name different from the tracked name inside extra words", async () => {
        shows = [show(1, "Silver Meadow", 2)]; onJellyfin = [inJellyfin("j1", "Series", "Birch Point", 1001)]; seerrNeedsWords = true
        expect((await mod.mediaSearch({ query: "Birch Point Christmas special" })).library_matches).toEqual(expect.arrayContaining([expect.objectContaining({ tmdb_id: 1001 })]))
        expect(await play({ title: "Birch Point Christmas special" })).toMatchObject({ playable: false, reason: "which_title", candidates: [expect.objectContaining({ tmdb_id: 1001 })] })
      })

      it.each([[["Birch Point", "Birch Points"]], [["Birch Points", "Birch Point"]]])("keeps the Jellyfin name that was said when two items share an id: %j", async (names) => {
        shows = [show(1, "Silver Meadow", 2)]; seerrNeedsWords = true
        onJellyfin = names.map((name) => inJellyfin(name, "Series", name, 1001))
        expect((await mod.mediaSearch({ query: "Birch Point Christmas special" })).library_matches).toEqual([expect.objectContaining({ tmdb_id: 1001, jellyfin_id: "Birch Point" })])
      })

      it("ranks misspelled Jellyfin names by the names that matched", async () => {
        shows = [show(1, "Very Long Different Name", 2), show(2, "Moth", 2)]
        onJellyfin = [inJellyfin("j1", "Series", "Birch Point", 1001), inJellyfin("j2", "Series", "Burch Count", 1002)]
        expect((await mod.findLibraryCandidates("Birch Pount")).map((c: any) => c.tmdb_id)).toEqual([1001, 1002])
      })

      it("keeps both Jellyfin titles already listed when subsequent title searches time out", async () => {
        shows = []; films = []; onJellyfin = [inJellyfin("j1", "Series", "Birch Point", 1001), inJellyfin("j2", "Series", "Point Christmas", 1002)]; seerrNeedsWords = true
        const answers = fetch
        vi.stubGlobal("fetch", (url: string, init: any) => {
          const u = new URL(url)
          if (u.host === "jellyfin" && ["Birch Point", "Point Christmas"].includes(u.searchParams.get("searchTerm") ?? "")) { fetched.push(url); return Promise.reject(new Error("timed out")) }
          return answers(url, init)
        })
        const result = await mod.mediaSearch({ query: "Birch Point Christmas special" })
        expect(result.library_matches.map((c: any) => c.title).sort()).toEqual(["Birch Point", "Point Christmas"])
        expect(fetched.filter((url) => new URL(url).host === "jellyfin" && ["Birch Point", "Point Christmas"].includes(new URL(url).searchParams.get("searchTerm") ?? ""))).toEqual([])
      })

      it("a name that is a number isn't only a year", async () => {
        shows = [show(1, "1931", 2)]
        expect(await play({ title: "pilot of 1931" })).toMatchObject({ reason: "which_title", candidates: [{ title: "1931" }] })
      })

      it.each(wordings)("%s asks about Copper Lane, and plays and changes nothing", async (title) => {
        shows = [show(1, "Copper Lane", 2, { year: 2025 })]; seerrNeedsWords = true
        expect((await mod.mediaSearch({ query: title })).library_matches).toEqual([expect.objectContaining({ title: "Copper Lane" })])
        expect(await play({ title })).toMatchObject({ playable: false, reason: "which_title", candidates: [{ title: "Copper Lane", tmdb_id: 1001 }] })
        expect(await status(title)).toMatchObject({ found: false, library_matches: [{ title: "Copper Lane" }] })
        expect(changed).toEqual([])
      })

      it.each(["pilot of Copper Lane", "Copper Lane tv show"])("%s finds what only Jellyfin has, and what is only requested", async (title) => {
        shows = []; seerrNeedsWords = true
        onJellyfin = [inJellyfin("j1", "Series", "Copper Lane", 1001)]
        expect(await play({ title })).toMatchObject({ reason: "which_title", candidates: [{ title: "Copper Lane" }] })
        onJellyfin = []; requests = [{ id: 9, title: "Copper Lane", type: "tv", media: { tmdbId: 1001 } }]
        expect(await status(title)).toMatchObject({ found: false, library_matches: [{ title: "Copper Lane", match: "request" }] })
      })

      it.each([["New Girl pilot", "New Girl", "Girl"], ["The Last of Us finale", "The Last of Us", "Us"], ["all episodes of The Last of Us", "The Last of Us", "Us"], ["Lanterns of Copper finale", "Lanterns of Copper", "Copper"]])("%s is about %s, not %s", async (title, whole, short) => {
        shows = [show(1, short, 2), show(2, whole, 2)]
        expect((await play({ title })).candidates).toMatchObject([{ title: whole }])
      })

      it("lists a film once when its overview has its name too", async () => {
        shows = []; films = [film(7, "Tin Compass", true, { overview: "Tin Compass follows a sailor." })]; seerrNeedsWords = true
        for (const title of ["the new Tin Compass", "Tin Compass movie"]) {
          expect((await mod.mediaSearch({ query: title })).library_matches).toEqual([expect.objectContaining({ title: "Tin Compass", match: "token" })])
          expect((await status(title)).library_matches).toEqual([expect.objectContaining({ title: "Tin Compass", match: "token" })])
        }
      })

      it("knows a show without its subtitle, and one with a single word in a whole request", async () => {
        shows = [show(1, "Kite Wars: The Long Wind", 2), show(2, "Misty", 2)]
        expect((await play({ title: "pilot of Kite Wars" })).candidates).toMatchObject([{ title: "Kite Wars: The Long Wind" }])
        expect((await play({ title: "watch Misty in Italian" })).candidates).toMatchObject([{ title: "Misty" }])
      })

      it("asks about each title the words can mean, and the longest reading first", async () => {
        shows = [show(1, "Watch Copper Lane", 2), show(2, "Copper Lane Pilot", 2)]
        expect((await play({ title: "Watch Copper Lane pilot" })).candidates).toMatchObject([{ title: "Watch Copper Lane" }])
        shows = [show(1, "Copper Lane", 2), show(2, "Lane Christmas", 2)]
        expect((await play({ title: "Coper Lane Christmas special" })).candidates.map((c: any) => c.title).sort()).toEqual(["Copper Lane", "Lane Christmas"])
        shows = [show(1, "Copper Lane", 2), show(2, "Copper Lane Christmass", 2)]
        expect((await play({ title: "Copper Lane Christmas special" })).candidates.map((c: any) => c.title)).toContain("Copper Lane")
        for (const title of ["episodio pilota di Copper Lane: S01E02", "episodio pilota di Copper Lane: 4k"]) expect((await play({ title })).candidates).toMatchObject([{ title: "Copper Lane" }])
      })

      it.each(["Watch Copper Lane 4k", "Watch Copper Lane box set", "Watch Copper Lane pilot in Italian"])("%s is about Watch Copper Lane when that is here, and about Copper Lane when it isn't", async (title) => {
        seerrNeedsWords = true
        for (const [here, meant] of [[["Copper Lane", "Watch Copper Lane"], "Watch Copper Lane"], [["Copper Lane"], "Copper Lane"]] as const) {
          shows = here.map((name, i) => show(i + 1, name, 2))
          expect((await mod.mediaSearch({ query: title })).library_matches[0]).toMatchObject({ title: meant })
          expect(await play({ title })).toMatchObject({ playable: false, reason: "which_title", candidates: [{ title: meant }] })
        }
      })

      it.each(["Copper Lane - the Christmas special", "Copper Lane - Dubbed", "Copper Lane - Christmas one", "Copper Lane - English Audio", "Copper Lane - The Original", "Copper Lane - with the garden"])("%s is still about Copper Lane", async (title) => {
        shows = [show(1, "Copper Lane", 2)]; seerrNeedsWords = true
        expect((await play({ title })).candidates).toMatchObject([{ title: "Copper Lane" }])
      })

      it("play lists a show once when it has no TMDB id and its overview has its name", async () => {
        shows = [show(1, "Copper Lane", 2, { tmdbId: undefined, overview: "Copper Lane is a quiet village." })]
        expect((await play({ title: "the new Copper Lane" })).candidates).toHaveLength(1)
      })

      it.each(["Copper Lane Christmas movie", "Tin Compass 2", "Copper Lane: Red Moon", "Copper Lane - Red Moon", "Copper Lane \u2013 Red Moon", "Copper Lane\u2014Red Moon", "Zinc Meadow season finale", "The Last of Us 4k", "Brass Lane"])("%s isn't taken for a title that shares some of its words", async (title) => {
        shows = [show(1, "Copper Lane", 2), show(2, "Season Finale", 2), show(3, "Us", 2)]; films = [film(7, "Tin Compass", true)]
        expect(await play({ title })).toMatchObject({ playable: false, reason: "not_on_shelf", next: "media_request" })
        expect(await status(title)).toMatchObject({ found: false, library_matches: [] })
      })

      it("a path's folder is the film, and not what is in it", async () => {
        shows = [show(1, "Extras", 2)]; films = [film(7, "The Glass Ferry", true)]
        expect((await play({ title: "/movies/The Glass Ferry/Extras/trailer.mkv" })).candidates).toMatchObject([{ title: "The Glass Ferry" }])
        expect((await play({ title: "/tv/Extras/x.mkv" })).candidates).toMatchObject([{ title: "Extras" }])
        shows = [show(1, "Copper Lane", 2), show(2, "Complete", 2)]
        expect((await play({ title: "/downloads/complete/Copper Lane/x.mkv" })).candidates).toMatchObject([{ title: "Copper Lane" }])
        films = [film(7, "Kite Collection", true), film(8, "Tin Compass", true)]
        expect((await play({ title: "/movies/Kite Collection/Tin Compass/x.mkv" })).candidates).toMatchObject([{ title: "Tin Compass" }])
      })

      it("a title of another kind isn't offered", async () => {
        films = [film(7, "Copper Lane", true)]; shows = [show(1, "Copper Lane", 2)]
        expect((await play({ title: "pilot of Copper Lane" })).candidates).toMatchObject([{ kind: "series" }])
        films = []
        expect(await play({ title: "Copper Lane movie" })).toMatchObject({ reason: "not_on_shelf", next: "media_request" })
        films = [film(7, "Paper Moth", true)]
        expect((await play({ title: "the tv movie Paper Moth" })).candidates).toMatchObject([{ title: "Paper Moth" }])
      })

      it("asks Jellyseerr about the likeliest name, so a longer title it knows isn't taken for a shorter one here", async () => {
        shows = [show(1, "Harbour", 2)]; seerrNeedsWords = true
        requests = [{ id: 9, title: "The Last Harbour", type: "tv", media: { tmdbId: 1002 } }]
        expect(await status("The Last Harbour tv show all episodes")).toMatchObject({ found: false, library_matches: [{ title: "The Last Harbour", match: "request" }] })
      })

      it("a whole title Jellyseerr knows is requested, not taken for a shorter one", async () => {
        shows = []; films = [film(7, "Mutants", true)]
        expect(await play({ title: "The New Mutants" })).toMatchObject({ reason: "which_title" })
        alsoFound = [{ id: 4000, mediaType: "movie", title: "The New Mutants" }]
        expect(await play({ title: "The New Mutants" })).toMatchObject({ reason: "not_on_shelf", next: "media_request" })
        expect(await status("The New Mutants")).toMatchObject({ found: false, library_matches: [] })
      })

      it("keeps a film whose overview has the name, and says when Jellyseerr didn't answer", async () => {
        shows = [show(1, "Holmes", 2)]; films = [film(7, "Paper Wings", true, { overview: "Holmes solves it." })]
        expect((await play({ title: "the new Holmes movie" })).candidates).toMatchObject([{ title: "Paper Wings", match: "subject" }])
        const answers = fetch
        vi.stubGlobal("fetch", (url: string, init: any) => (url.includes("query=Zinc") ? json({}, 503) : answers(url, init)))
        expect(await status("pilot of Zinc Meadow")).toMatchObject({ notes: [expect.stringContaining("requests_unavailable")], diagnosis: { stuck_reason: "requests_unavailable" } })
      })
    })

    describe("names with a finale, a language or two years in them (#185)", () => {
      const found = async (title: string) => [(await play({ title })).title, (await status(title)).request?.title, (await mod.mediaSearch({ query: title })).library_matches[0]?.title]

      it.each([["the 2015 Season Finale", "Season Finale"], ["Season Finale of 2015", "Season Finale"], ["The Finale of 2015 season finale", "The Finale of 2015"], ["the 2019 Finale of 2015", "The Finale of 2015"]])("%s is %s in all three tools", async (title, name) => {
        shows = [show(1, "Season Finale", 2, { year: 2015 }), show(2, "The Finale of 2015", 2, { year: 2019 })]
        expect(await found(title)).toEqual([name, name, name])
      })

      it.each(["Vive la Fra.srt", "Vive.la.Fra.srt", "Vive.la.Fra.forced.srt"])("%s is Vive la Fra, not Vive la", async (title) => {
        shows = []; films = [film(7, "Vive la Fra", true), film(8, "Vive la", true)]
        expect(await found(title)).toEqual(["Vive la Fra", "Vive la Fra", "Vive la Fra"])
      })

      it("Vive la.fra.srt is Vive la in French", async () => {
        shows = []; films = [film(7, "Vive la Fra", true), film(8, "Vive la", true)]
        expect(await found("Vive la.fra.srt")).toEqual(["Vive la", "Vive la", "Vive la"])
      })

      it("all three tools offer both when finale of 2015 can be either", async () => {
        shows = [show(1, "2015", 2, { year: 2015 }), show(2, "Finale", 2, { year: 2015 })]
        const both = [{ title: "Finale" }, { title: "2015" }], title = "finale of 2015"
        expect((await play({ title })).candidates).toMatchObject(both)
        expect(await status(title)).toMatchObject({ found: false, library_matches: both })
        expect((await mod.mediaSearch({ query: title })).library_matches).toMatchObject(both)
      })

      it("a range from 1x1 is episodes, not the title's own number", async () => {
        shows = [show(1, "Copper Lane", 2, { year: 2025 })]
        expect(await play({ title: "the 2025 Copper Lane 1x1-1x2" })).toMatchObject({ title: "Copper Lane" })
        shows = [show(1, "Extreme", 2, { year: 2015 })]
        for (const title of ["the 2015 Extreme 4x4 - 1x02", "the 2015 Extreme 4x4-4x5", "the 2015 Extreme 4x4 1x1-1x2"]) expect(await play({ title })).toMatchObject({ playable: false, reason: "which_title" })
      })
    })

    it.each(["Paper Lantern from 2019", "Paper Lantern '19", "Paper.Lantern.2019.1080p.WEB.h264", "Paper-Lantern-2019", "Paper Lantern2019", "Paper.Lantern.2019.BluRay.x264", "Paper.Lantern.2019.mkv",
      "Paper Lantern of 2019", "Paper Lantern in 2019", "the 2019 Paper Lantern", "Paper Lantern from the year 2019", "Paper Lantern of '19", "2019's Paper Lantern", "the 2019 version of Paper Lantern", "/films/Paper Lantern (2019)", "/films/Paper Lantern (2019)/abc123.mkv", "/films/Paper Lantern (2019)/Paper Lantern (2019) WEBDL-1080p.mkv"])("%s is the one of that year", async (title) => {
      shows = []
      films = [film(7, "Paper Lantern", true, { year: 2019 }), film(8, "Paper Lantern", true, { year: 1984 })]
      expect(await play({ title })).toMatchObject({ playable: true, tmdb_id: 3007 })
      expect(await status(title)).toMatchObject({ found: true, request: { radarr_id: 7 } })
    })

    // Each has a shorter title on the shelf that a word cut too many would play.
    it.each([
      ["The Last Kingdom episode", "The Last Kingdom", "Kingdom"],
      ["The Last Kingdom latest episode", "The Last Kingdom", "Kingdom"],
      ["New Girl latest episode", "New Girl", "Girl"],
      ["New Girl episode", "New Girl", "Girl"],
      ["Inside.Out.srt", "Inside Out", "Inside"],
      ["Let.Me.In.en.srt", "Let Me In", "Let Me"],
      ["the 1975 Film Club", "Film Club", "Club"],
    ])("%s is %s, never %s", async (title, whole, short) => {
      const both = [show(1, whole, 2, { year: 1975 }), show(2, short, 2, { year: 1975 })]
      shows = both
      expect(await play({ title })).toMatchObject({ playable: true, title: whole })
      shows = [both[1]]
      if (!title.startsWith("the 1975")) expect((await play({ title })).playable).toBe(false)
    })

    it.each([
      ["Football: The Final Episode", "Football: The Final Episode", "Football"],
      ["the 2015 Football: The Final Episode", "Football: The Final Episode", "Football"],
      ["the 2015 Extreme 4x4 S01E02", "Extreme 4x4", "Extreme"],
      ["Day.Spa.srt", "Day Spa", "Day"],
    ])("%s plays %s, though %s is there too", async (title, whole, short) => {
      shows = [show(1, whole, 2, { year: 2015 }), show(2, short, 2, { year: 2015 })]
      expect(await play({ title })).toMatchObject({ playable: true, title: whole })
      if (title.includes("S01E02")) return
      shows = [show(2, short, 2, { year: 2015 })]
      expect((await play({ title })).playable).toBe(false)
    })

    it.each([
      ["the 2015 Film Club", "Club"],
      ["The Latest Buzz episode", "Buzz"],
      ["latest Paper Lantern episode", "Paper Lantern"],
      ["the 2015 film Paper Lantern", "Paper Lantern"],
    ])("%s asks whether they mean %s, and plays nothing", async (title, short) => {
      shows = [show(1, short, 2, { year: 2015 })]
      expect(await play({ title })).toMatchObject({ playable: false, reason: "which_title", candidates: [{ title: short }] })
      expect(await status(title)).toMatchObject({ found: false, library_matches: [{ title: short }] })
    })

    it.each([
      ["the 2015 Extreme 4x4", "Extreme 4x4", "Extreme"],
      ["2015's Extreme 4x4", "Extreme 4x4", "Extreme"],
      ["/tv/Extreme 4x4", "Extreme 4x4", "Extreme"],
      ["Extreme 4x4 season finale", "Extreme 4x4", "Extreme"],
      ["finale of Extreme 4x4", "Extreme 4x4", "Extreme"],
      ["Vive.la.Fra.srt", "Vive la Fra", "Vive la"],
      ["The Finale of 2015", "The Finale", "Finale Road"],
      ["the 2015 Season Finale", "Season Finale", "Season"],
      ["Season Finale of 2015", "Season Finale", "Season"],
      ["latest episode of 1923", "1923", "Latest"],
    ])("%s is %s, whether or not %s is there", async (title, whole, short) => {
      shows = [show(1, whole, 2, { year: 2015 }), show(2, short, 2, { year: 2015 })]
      expect(await play({ title })).toMatchObject({ playable: true, title: whole })
      expect(await status(title)).toMatchObject({ found: true, request: { title: whole } })
    })

    it.each(["Extreme 4x4 season finale", "finale of Extreme 4x4", "the 2015 Extreme 4x4 S01E02"])("%s never plays Extreme", async (title) => {
      shows = [show(2, "Extreme", 2, { year: 2015 })]
      expect((await play({ title })).playable).toBe(false)
    })

    it.each(["the 2015 Copper Lane 1x01-1x02", "the 2015 Copper Lane season 1 1x02", "Copper Lane 1x02 season finale", "finale of Copper Lane 1x02"])("%s is Copper Lane", async (title) => {
      shows = [show(1, "Copper Lane", 2, { year: 2015 })]
      expect(await play({ title })).toMatchObject({ playable: true, title: "Copper Lane" })
    })

    it.each([["finale of 1923", "The Finale"], ["season finale of 1923", "Season Finale"], ["last episode of 1923", "The Last Episode"]])("%s is of the show 1923, though %s is there", async (title, other) => {
      shows = [show(1, "1923", 2, { year: 2022 }), show(2, other, 2, { year: 2015 })]
      expect(await play({ title })).toMatchObject({ playable: true, title: "1923" })
    })

    it("a finale of a year that is also a show's name is asked about when the Finale is requested too", async () => {
      shows = [show(1, "2015", 2, { year: 2020 }), show(2, "Finale", 2, { year: 2015 })]
      seerrNeedsWords = true
      requests = [{ id: 9, title: "Finale", type: "tv", releaseDate: "2015-03-01", media: { tmdbId: 1002, externalServiceId: 2 } }]
      const answer = await play({ title: "finale of 2015" })
      expect(answer).toMatchObject({ playable: false, reason: "which_title" })
      expect(answer.candidates.map((c: { title: string }) => c.title).sort()).toEqual(["2015", "Finale"])
    })

    it("a finale of a show named after a year is that show's, though a film called The Finale is requested", async () => {
      shows = [show(1, "1923", 2, { year: 2022 })]; seerrNeedsWords = true
      requests = [
        { id: 8, title: "1923", type: "tv", releaseDate: "2022-12-18", media: { tmdbId: 1001, externalServiceId: 1 } },
        { id: 9, title: "The Finale", type: "movie", releaseDate: "1923-03-01", media: { tmdbId: 4000 } },
      ]
      expect(await play({ title: "The Finale of 1923" })).toMatchObject({ playable: true, title: "1923" })
      expect(await status("The Finale of 1923")).toMatchObject({ found: true, request: { id: "jellyseerr:8" } })
    })

    it("a finale of a year is asked about when the show and The Finale are both only requested", async () => {
      shows = []; seerrNeedsWords = true
      requests = [
        { id: 8, title: "1923", type: "tv", releaseDate: "2022-12-18", media: { tmdbId: 1001 } },
        { id: 9, title: "The Finale", type: "movie", releaseDate: "1923-03-01", media: { tmdbId: 4000 } },
      ]
      expect(await status("The Finale of 1923")).not.toMatchObject({ request: { id: "jellyseerr:9" } })
    })

    it("a requested Finale is still found by its year", async () => {
      shows = []; seerrNeedsWords = true
      requests = [{ id: 9, title: "The Finale", type: "movie", releaseDate: "2015-03-01", media: { tmdbId: 4000 } }]
      expect(await status("The Finale of 2015")).toMatchObject({ found: true, request: { id: "jellyseerr:9" } })
    })

    it("a finale of a year that is also a show's name is asked about", async () => {
      shows = [show(1, "2015", 2, { year: 2020 }), show(2, "Finale", 2, { year: 2015 })]
      const answer = await play({ title: "finale of 2015" })
      expect(answer).toMatchObject({ playable: false, reason: "which_title" })
      expect(answer.candidates.map((c: { title: string }) => c.title).sort()).toEqual(["2015", "Finale"])
    })

    it("a film named like an episode is found by its path", async () => {
      shows = []
      films = [film(7, "4x4", true, { year: 2015 })]
      expect(await play({ title: "/films/4x4 (2015)/4x4.mkv" })).toMatchObject({ playable: true, tmdb_id: 3007 })
    })

    it("a word that may be the title's own doesn't show that an id is for the shorter title", async () => {
      shows = [show(1, "Kingdom", 2), show(2, "Club", 2, { year: 1975 })]
      for (const [title, tmdb_id] of [["The Last Kingdom episode", 1001], ["the 1975 Film Club", 1002]] as const) {
        expect((await play({ title, kind: "series", tmdb_id })).notes?.join(" ")).toContain("which the id is for")
      }
    })

    it.each(["File: Zero", "~x", "~", "file:"])("%s, which only starts like a path, is looked up as a title", async (title) => {
      expect(await play({ title })).toMatchObject({ playable: false })
    })

    it("a film whose description has a word they said is not taken for the show they named", async () => {
      shows = [show(1, "Hollow Bay", 2)]
      films = [film(7, "Glass Orchard", true, { overview: "A hollow tree." })]
      requests = [{ id: 9, status: 5, type: "movie", media: { tmdbId: 3007, externalServiceId: 7 }, title: "Glass Orchard" }]
      seerrNeedsWords = true
      for (const title of ["latest episode of Hollow Bay", "Hollow Bay season finale"]) {
        expect(await play({ title })).toMatchObject({ playable: true, title: "Hollow Bay" })
        expect((await status(title)).request).toMatchObject({ kind: "series" })
      }
      expect(await status("latest episode of Hollow Cove")).toMatchObject({ found: false })
    })

    // The other show is what is left when a word or number of the title is taken for part of the episode.
    it.each([
      ["Locked In S01E02", "Locked In", "Locked"],
      ["S01E02 In the Dark", "In the Dark", "Dark"],
      ["Where To S01E02", "Where To", "Where"],
      ["S01E02 And Just Like That", "And Just Like That", "Just Like That"],
      ["S01E02, 30 Rock", "30 Rock", "Rock"],
      ["season 1 episode 2, 30 Rock", "30 Rock", "Rock"],
      ["Extreme.4x4.S01E02", "Extreme 4x4", "Extreme"],
      ["Extreme.4x4.Trails.S01E02.1080p.WEB", "Extreme 4x4 Trails", "Extreme"],
      ["Extreme.4x4.Trails.1x02.1080p", "Extreme 4x4 Trails", "Extreme 4x4"],
      ["Galaxy.S8.Unboxed.1x02", "Galaxy S8 Unboxed", "Galaxy"],
      ["season 1 episode 2, One of Us Is Lying", "One of Us Is Lying", "Us Is Lying"],
      ["season 1 episode 2, 24", "24", "Season"],
      ["S01E02 of Football: The Last Season", "Football: The Last Season", "Football"],
      ["S01E02 Class of '09", "Class of '09", "Class of"],
      ["second episode of the first season of Extreme 4x4", "Extreme 4x4", "Extreme"],
      ["second episode of season 1 of The Fifth Season", "The Fifth Season", "Fifth"],
      ["S01E02 The Fifth Season", "The Fifth Season", "Fifth"],
      ["The Fifth Season S01E02", "The Fifth Season", "Fifth"],
    ])("%s is an episode of %s, not of %s", async (title, right, wrong) => {
      shows = [show(1, right, 2), show(2, wrong, 0)]
      const said = `S01E02 of ${right} is on the shelf.`
      expect(await play({ title })).toMatchObject({ playable: true, title: right, episode_asked: said })
      expect(await status(title)).toMatchObject({ found: true, episode_asked: said })
    })

    it.each(["Season 1 - 30 Rock", "season 1, 30 Rock", "S01-30 Rock"])("%s is a season of 30 Rock", async (title) => {
      shows = [show(1, "30 Rock", 2), show(2, "Rock", 0)]
      expect((await play({ title })).episode_asked).toBe("Season 1 of 30 Rock: 2 of 3 aired episodes are on the shelf.")
    })

    it.each([
      ["Locked In 2023", film(7, "Locked In", true, { year: 2023 }), film(8, "Locked", true, { year: 2024 })],
      ["Away From 2023", film(7, "Away From", true, { year: 2023 }), film(8, "Away", true, { year: 2023 })],
      ["Extreme.4x4.2019.1080p", film(7, "Extreme 4x4", true, { year: 2019 }), film(8, "Extreme", true, { year: 2019 })],
      ["Salt.Road.2049.1080p.WEB", film(7, "Salt Road 2049", true, { year: 2017 }), film(8, "Salt Road", true, { year: 1982 })],
    ])("%s is the film with the fuller name", async (title, right, wrong) => {
      shows = []
      films = [wrong, right]
      expect(await play({ title })).toMatchObject({ playable: true, tmdb_id: 3007 })
      expect(await status(title)).toMatchObject({ found: true, request: { radarr_id: 7 } })
    })

    it.each(["Paper.Lantern.1080p.WEB.h264", "Paper Lantern.mkv"])("%s, a file name with no year, is the film", async (title) => {
      shows = []
      films = [film(7, "Paper Lantern", true, { year: 2019 })]
      expect(await play({ title })).toMatchObject({ playable: true, tmdb_id: 3007 })
      expect(await status(title)).toMatchObject({ found: true, request: { radarr_id: 7 } })
    })

    it.each([
      ["The Last Season of Football", "Football"],
      ["Winter of 2019", "Winter"],
      ["The 2019 Winter", "Winter"],
      ["[REC] Winter", "Winter"],
      ["Open.Season.3.1080p", "Open"],
    ])("%s is a film's whole name, not %s", async (title, wrong) => {
      shows = [show(1, wrong, 2, { year: 2019 })]
      films = [film(7, title.replace(".1080p", "").replaceAll(".", " "), true, { year: 2021 })]
      expect(await play({ title })).toMatchObject({ playable: true, tmdb_id: 3007 })
    })

    // A bracket can be a release group's or the title's own, so the rest of the name is asked about.
    it.each([["[REC] Winter", "Winter", "which_title"], ["[REC] Winter 1080p", "Winter", "which_title"], ["Face/Off.mkv", "Off", "not_on_shelf"]])("%s isn't taken for %s", async (title, other, reason) => {
      shows = []
      films = [film(7, other, true, { year: 2019 })]
      expect(await play({ title })).toMatchObject({ playable: false, reason })
      expect(await status(title)).toMatchObject({ found: false })
    })

    it("a long run of tags and seasons adds few lookups", async () => {
      shows = []
      films = []
      const answers = fetch
      let lookups = 0
      vi.stubGlobal("fetch", (url: string, init: any) => { lookups += 1; return answers(url, init) })
      await mod.mediaSearch({ query: `${"[a]".repeat(40)}${"season 1 ".repeat(14)}!` })
      expect(lookups).toBeLessThan(100)
    })

    it("a name that ends like a season isn't cut to nothing", async () => {
      shows = [show(1, "The Theory", 2)]
      expect(await play({ title: "The Fifth Season" })).toMatchObject({ playable: false, reason: "not_on_shelf" })
    })

    it("reads the episode, not a number in the name", async () => {
      shows = [show(1, "3x3 Eyes", 2)]
      expect((await play({ title: "3x3 Eyes S01E02" })).episode_asked).toBe("S01E02 of 3x3 Eyes is on the shelf.")
    })

    it("when only a similar show fits, asks instead of answering for it", async () => {
      shows = [show(1, "Star Wars: The Clone Wars", 2)]
      films = [film(1, "Star Wars", true)]
      const both = [{ title: "Star Wars", match: "other_kind" }, { title: "Star Wars: The Clone Wars", match: "prefix" }]
      const played = await play({ title: "Star Wars Episode 1" })
      expect(played).toMatchObject({ playable: false, reason: "which_title", candidates: both })
      expect(played.note).toMatch(/^Nothing on the shelf is exactly that/u)
      expect(await status("Star Wars Episode 1")).toMatchObject({ found: false, library_matches: both })
      expect(await mod.mediaSearch({ query: "Star Wars Episode 1" })).toMatchObject({ episode_asked: "Whether the episode they named is on the shelf isn't known yet." })
      shows = [show(1, "Paper Lantern: The Last Light", 2)]
      expect(await play({ title: "Paper Lantern S01E02" })).toMatchObject({ reason: "which_title", candidates: [{ title: "Paper Lantern: The Last Light" }] })
    })

    it("a show of another year is asked about, not answered for", async () => {
      shows = [show(1, "Paper Lantern", 2, { year: 1978 })]
      alsoFound = [{ id: 9, mediaType: "tv", name: "Paper Lantern", firstAirDate: "2004-01-01" }]
      expect(await play({ title: "Paper Lantern 2004 S01E02" })).toMatchObject({ reason: "which_title", candidates: [{ year: 1978, match: "other_year" }, { year: 2004, tmdb_id: 9, source: "jellyseerr_search" }] }) // the one they named is offered too (#324)
      expect((await mod.mediaSearch({ query: "Paper Lantern 2004 S01E02" })).episode_asked).toBe("Whether the episode they named is on the shelf isn't known yet.")
      expect((await play({ title: "Paper Lantern 1978 S01E02" })).episode_asked).toBe("S01E02 of Paper Lantern (1978) is on the shelf.")
    })

    it("an episode only Jellyfin has is on the shelf", async () => {
      shows = [show(1, "Paper Lantern", 0)]
      episodes = episodes.map((e) => ({ ...e, hasFile: false }))
      onJellyfin = [inJellyfin("j1", "Series", "Paper Lantern", 1001, 2)]
      expect(await play({ title: "Paper Lantern S01E02" })).toMatchObject({ playable: true, episode_asked: "S01E02 of Paper Lantern is on the shelf." })
      expect((await status("Paper Lantern S01E02")).episode_asked).toBe("S01E02 of Paper Lantern is on the shelf.")
      expect((await mod.mediaSearch({ query: "Paper Lantern S01E02" })).episode_asked).toBe("S01E02 of Paper Lantern is on the shelf.")
      expect((await play({ title: "Paper Lantern season 1" })).episode_asked).toBe("Season 1 of Paper Lantern: 2 of 3 aired episodes are on the shelf.")
      expect(await play({ title: "Paper Lantern S01E03" })).toMatchObject({ playable: false, reason: "episode_not_on_shelf" })
      shows = []
      expect(await play({ title: "Paper Lantern S01E02" })).toMatchObject({ playable: true, episode_asked: "S01E02 of Paper Lantern is on the shelf." })
      onJellyfin.push(inJellyfin("j2", "Series", "Kite", undefined, 2))
      shows = [show(2, "Kite Runners", 1)]
      expect((await mod.mediaSearch({ query: "Kite S01E02" })).episode_asked).toBe("S01E02 of Kite is on the shelf.")
    })

    it("with Jellyfin down, never says an episode isn't there", async () => {
      down = ["jellyfin"]
      expect(await play({ title: "Paper Lantern S01E03" })).toMatchObject({ playable: true, episode_asked: "Sonarr doesn't have S01E03 of Paper Lantern, and Jellyfin couldn't be asked." })
      expect((await play({ title: "Paper Lantern S01E02" })).episode_asked).toBe("S01E02 of Paper Lantern is on the shelf.")
    })

    it("reads the numbers releases use, and Sonarr's own air date", async () => {
      episodes = [{ seasonNumber: 1, episodeNumber: 13, sceneSeasonNumber: 2, sceneEpisodeNumber: 1, hasFile: true, airDateUtc: "2020-01-01T00:00:00Z" }, { seasonNumber: 1, episodeNumber: 14, hasFile: false, airDate: "2999-03-03", airDateUtc: "2999-03-04T01:00:00Z" }, { seasonNumber: 1, episodeNumber: 15, hasFile: false }]
      expect(await play({ title: "Paper Lantern S02E01" })).toMatchObject({ playable: true, episode_asked: "S02E01 (S01E13 in Sonarr) of Paper Lantern is on the shelf." })
      expect((await play({ title: "Paper Lantern S01E14" })).episode_asked).toBe("S01E14 of Paper Lantern isn't on the shelf: it airs on 2999-03-03.")
      expect(await play({ title: "Paper Lantern S01E15" })).toMatchObject({ next: null, episode_asked: "S01E15 of Paper Lantern isn't on the shelf, and Sonarr has no air date for it." })
    })

    it("finds a request that isn't in Sonarr yet", async () => {
      shows = []
      requests = [{ id: 9, type: "tv", status: 1, media: { tmdbId: 77 } }]
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", (url: string, init: any) => (url.startsWith("http://seerr/") && url.includes("/search") ? Promise.resolve(json({ results: new URL(url).searchParams.get("query") === "Paper Lantern" ? [{ id: 77, mediaType: "tv", name: "Paper Lantern", mediaInfo: { status: 2 } }] : [] })) : answers(url, init)))
      expect(await status("Paper Lantern S01E02")).toMatchObject({ found: true, request: { id: "jellyseerr:9" } })
    })

    it("a show Jellyseerr knows by another name is asked about in Sonarr", async () => {
      shows = [show(1, "Money Heist", 2)]
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", (url: string, init: any) => (url.startsWith("http://seerr/") && url.includes("/search") ? Promise.resolve(json({ results: new URL(url).searchParams.get("query") === "La Casa de Papel" ? [{ id: 1001, mediaType: "tv", name: "La Casa de Papel", mediaInfo: { status: 4 } }] : [] })) : answers(url, init)))
      for (const silent of [[], ["jellyfin"]]) {
        down = silent
        expect(await play({ title: "La Casa de Papel S01E02" })).toMatchObject({ playable: true, episode_asked: "S01E02 of Money Heist is on the shelf." })
        expect((await mod.mediaSearch({ query: "La Casa de Papel S01E02" })).episode_asked).toBe("S01E02 of Money Heist is on the shelf.")
      }
      down = []
      expect(await play({ title: "La Casa de Papel S01E03" })).toMatchObject({ playable: false, next: "media_search_now" })
    })

    it("with Sonarr down, only a yes from Jellyfin counts", async () => {
      onJellyfin = [inJellyfin("j1", "Series", "Paper Lantern", 1001, 2)]
      down = ["sonarr"]
      expect(await play({ title: "Paper Lantern S01E02" })).toMatchObject({ playable: true, episode_asked: "S01E02 of Paper Lantern is on the shelf." })
      for (const title of ["Paper Lantern S01E03", "Paper Lantern season 7"]) {
        const say = "Sonarr couldn't be asked. This is about Paper Lantern as a whole. It doesn't say whether the episode they named is on the shelf."
        expect(await play({ title }), title).toMatchObject({ playable: true, episode_asked: say })
        expect((await mod.mediaSearch({ query: title })).episode_asked).toBe(say)
      }
    })

    it("after 'which one?', the id and the same title still check the episode", async () => {
      shows = [show(1, "Paper Lantern: The Last Light", 2)]
      const asked = await play({ title: "Paper Lantern S01E03" })
      expect(asked.note).toContain("and the same title, so the episode is checked too")
      expect((await status("Paper Lantern S01E03")).note).toContain("Call again with the same title and the kind and tmdb_id")
      const { tmdb_id } = asked.candidates[0]
      for (const more of [{}, { kind: "series" }]) {
        expect(await play({ title: "Paper Lantern S01E03", tmdb_id, ...more })).toMatchObject({ playable: false, reason: "episode_not_on_shelf", episode_asked: "S01E03 of Paper Lantern: The Last Light isn't on the shelf." })
        expect(await play({ title: "Paper Lantern season 1 episode 2", tmdb_id, ...more })).toMatchObject({ playable: true, episode_asked: "S01E02 of Paper Lantern: The Last Light is on the shelf." })
        expect(await status("Paper Lantern S01E03", { tmdb_id, ...more })).toMatchObject({ found: true, episode_asked: "S01E03 of Paper Lantern: The Last Light isn't on the shelf." })
      }
      films = [film(1, "Star Wars: Episode I", true)]
      const played = await play({ title: "Star Wars Episode 1", tmdb_id: 3001 })
      expect(played).toMatchObject({ playable: true, title: "Star Wars: Episode I" })
      expect(played).not.toHaveProperty("episode_asked")
    })

    it("keeps a bracket at the end of the name", async () => {
      shows = [show(1, "Paper Lantern (US)", 2), show(2, "Paper Lantern", 1)]
      expect((await play({ title: "Paper Lantern (US) S01E02" })).episode_asked).toBe("S01E02 of Paper Lantern (US) is on the shelf.")
      shows = [show(1, "Ghosts (2021)", 2, { year: 2021 })]
      expect((await play({ title: "Ghosts (2021) S01E02" })).episode_asked).toBe("S01E02 of Ghosts (2021) is on the shelf.")
      expect((await status("Ghosts (2021) S01E02")).found).toBe(true)
    })

    it("a plain name that fits two versions of a show asks which, or plays the one that's there", async () => {
      shows = [show(1, "Paper Lantern", 2, { year: 2001 }), show(2, "Paper Lantern (US)", 2, { year: 2005 })]
      for (const title of ["Paper Lantern S01E02", "Paper Lantern S07E01"]) {
        expect(await play({ title }), title).toMatchObject({ playable: false, reason: "which_title", candidates: [{ year: 2001 }, { year: 2005 }] })
        expect(await status(title), title).toMatchObject({ found: false, library_matches: [{ year: 2001 }, { year: 2005 }] })
      }
      shows = [show(1, "Paper Lantern", 0, { year: 1963 }), show(2, "Paper Lantern (2005)", 2, { year: 2005 })]
      expect(await play({ title: "Paper Lantern S01E02" })).toMatchObject({ playable: true, tmdb_id: 1002 })
      expect(await status("Paper Lantern S01E02")).toMatchObject({ found: false })
    })

    it("a show only Jellyfin has isn't said to need requesting", async () => {
      shows = []
      onJellyfin = [inJellyfin("j1", "Series", "Paper Lantern", 1001, 2)]
      const answer = await status("Paper Lantern S01E02")
      expect(answer).toMatchObject({ episode_asked: "S01E02 of Paper Lantern is on the shelf.", library_matches: [{ title: "Paper Lantern", in_jellyfin: true }] })
      expect(answer).toMatchObject({ reason: "only_in_jellyfin", diagnosis: { likely_fix: null } })
    })

    it("when only films fit an episode with no season, lists them", async () => {
      shows = []
      films = [film(1, "Star Wars", true), film(2, "Star Wars: Episode I", true)]
      expect(await play({ title: "Star Wars Episode 1" })).toMatchObject({ reason: "which_title", candidates: [{ kind: "movie" }, { kind: "movie" }] })
      expect(await play({ title: "Star Wars S01E02" })).toMatchObject({ reason: "not_on_shelf" })
    })

    it("of two shows with one name, plays the one that's there", async () => {
      shows.push(show(2, "Paper Lantern", 0))
      expect(await play({ title: "Paper Lantern S01E02" })).toMatchObject({ playable: true, tmdb_id: 1001 })
    })

    it("a film's id with an episode in the title asks, even with the film kind", async () => {
      films = [film(1, "Glass Orchard", true)]
      requests = [{ id: 7, type: "movie", status: 2, media: { tmdbId: 3001, externalServiceId: 1 } }]
      for (const by of [{ tmdb_id: 3001 }, { request_id: "jellyseerr:7" }]) {
        const played = await play({ title: "Kite S01E02", ...by })
        expect(played).toMatchObject({ playable: false, reason: "which_title", candidates: [{ kind: "movie", title: "Glass Orchard" }] })
        expect(played.note).toContain("The id is for the film Glass Orchard, and they named an episode.")
        expect(await status("Kite S01E02", by)).toMatchObject({ found: false, library_matches: [{ title: "Glass Orchard" }], note: played.note })
        expect(await mod.mediaDiagnoseAndFix({ title: "Kite S01E02", ...by })).toMatchObject({ result: "which_title", after: null, next: "media_diagnose_and_fix" })
      }
      expect(changed).toEqual([])
      expect(await play({ title: "Kite S01E02", tmdb_id: 3001, kind: "movie" })).toMatchObject({ playable: false, reason: "which_title" })
    })

    it("an id that is both a film and a show means the show", async () => {
      films = [{ ...film(1, "Glass Orchard", true), tmdbId: 1001 }]
      expect(await play({ title: "Paper Lantern S01E02", tmdb_id: 1001 })).toMatchObject({ playable: true, kind: "series", episode_asked: "S01E02 of Paper Lantern is on the shelf." })
      expect(await status("Paper Lantern S01E02", { tmdb_id: 1001 })).toMatchObject({ found: true, request: { kind: "series" } })
    })

    it("a request's id with an episode in the title checks the episode", async () => {
      requests = [{ id: 9, type: "tv", status: 2, media: { tmdbId: 1001, externalServiceId: 1 } }]
      const by = { request_id: "jellyseerr:9" }
      expect(await play({ title: "Paper Lantern S01E02", ...by })).toMatchObject({ playable: true, episode_asked: "S01E02 of Paper Lantern is on the shelf." })
      expect(await play({ title: "Paper Lantern S01E03", ...by })).toMatchObject({ playable: false, reason: "episode_not_on_shelf" })
      expect(await status("Paper Lantern S01E03", by)).toMatchObject({ found: true, episode_asked: "S01E03 of Paper Lantern isn't on the shelf." })
      expect(await play({ title: "Paper Lantern S01E02", request_id: "jellyseerr:404" })).toMatchObject({ playable: true, episode_asked: "S01E02 of Paper Lantern is on the shelf." })
    })

    it("says so when the id and the title name different shows", async () => {
      const told = 'This is about Paper Lantern, which the id is for. The title given with it was "Kite S01E02".'
      expect((await play({ title: "Kite S01E02", tmdb_id: 1001 })).notes).toContain(told)
      expect((await status("Kite S01E02", { tmdb_id: 1001 })).notes).toContain(told)
      expect(await play({ title: "Paper Lantern S01E02", tmdb_id: 1001 })).not.toHaveProperty("notes")
    })

    it.each([
      "latest episode of Copper Lane", "last season of Copper Lane", "first and second season of Copper Lane",
      "second to last episode of Copper Lane", "Copper.Lane.Season.1.1080p", "Copper Lane first season",
      "Copper Lane last episode", "Copper Lane season finale", "new episode of Copper Lane",
      "latest Copper Lane episode", "[NONE] Copper Lane - 03", "Copper Lane S01E02", "Copper Lane",
    ])("rescans the identified show for %s", async (title) => {
      shows = [show(1, "Copper Lane", 2)]
      const commands: any[] = []
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
        if (url.includes("/command") && init.method === "POST") commands.push(JSON.parse(init.body))
        return answers(url, init)
      })
      vi.useFakeTimers()
      try {
        const fixing = mod.mediaDiagnoseAndFix({ title, tmdb_id: 1001, action: "rescan" })
        await vi.advanceTimersByTimeAsync(20_000)
        expect(await fixing).toMatchObject({ title: "Copper Lane", result: "queued_for_search" })
        expect(commands).toEqual([{ name: "SeriesSearch", seriesId: 1 }])
      } finally { vi.useRealTimers() }
    })

    describe("spoken episode titles with an id (#308)", () => {
      const wordings = [
        ["last Copper Lane episode", "last episode of Copper Lane", "Copper Lane"],
        ["new Copper Lane episode", "new episode of Copper Lane", "Copper Lane"],
        ["first Copper Lane episode", "first episode of Copper Lane", "Copper Lane"],
        ["latest Copper Lane season", "latest season of Copper Lane", "Copper Lane"],
        ["latest Coper Lane episode", "latest episode of Coper Lane", "Copper Lane"],
        ["latest The Glass Ferry episode", "latest episode of The Glass Ferry", "The Glass Ferry"],
      ].flatMap(([before, after, name]) => [before, after].flatMap((title) => [title, `${title} please`].map((title) => ({ title, name }))))
      const tools = ["mediaDiagnoseAndFix", "mediaSearchNow", "mediaFillMissing"]
      const call = (tool: string, title: string, id = 1, kind = "series") => tool === "mediaFillMissing"
        ? mod[tool]({ series: title, service_id: id })
        : mod[tool]({ title, tmdb_id: (kind === "movie" ? 3000 : 1000) + id, kind, action: "rescan" })

      it.each(wordings)("uses the show's id for $title", async ({ title, name }) => {
        shows = [show(1, name, 2)]
        films = [film(1, name, true)]
        const commands: any[] = []
        const answers = globalThis.fetch
        vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
          if (url.includes("/command") && init.method === "POST") commands.push(JSON.parse(init.body))
          return answers(url, init)
        })
        vi.useFakeTimers()
        try {
          for (const tool of tools) {
            commands.length = 0
            const result = call(tool, title)
            await vi.advanceTimersByTimeAsync(20_000)
            const answer = await result
            expect(answer.result ?? "", tool).not.toMatch(/which_title|ambiguous|no_such_request/u)
            if (tool === "mediaFillMissing") {
              expect(answer.series_id).toBe(1)
            } else {
              expect(answer).toMatchObject({ title: name, result: tool === "mediaSearchNow" ? "search_started" : "queued_for_search" })
              expect(commands).toEqual([{ name: "SeriesSearch", seriesId: 1 }])
            }
          }
          commands.length = 0
          const withoutKind = mod.mediaDiagnoseAndFix({ title, tmdb_id: 1001, action: "rescan" })
          await vi.advanceTimersByTimeAsync(20_000)
          expect(await withoutKind).toMatchObject({ title: name, result: "queued_for_search" })
          expect(commands).toEqual([{ name: "SeriesSearch", seriesId: 1 }])
        } finally { vi.useRealTimers() }
      })

      it.each(wordings)("does not act on another show's id for $title", async ({ title, name }) => {
        shows = [show(1, name, 2), show(2, "Copper Hill", 2)]
        for (const tool of tools) {
          expect(await call(tool, title, 2)).toMatchObject({ result: tool === "mediaDiagnoseAndFix" ? "which_title" : "ambiguous" })
        }
        expect(changed).toEqual([])
      })

      it("does not discard title words in another script when allowing a slip", async () => {
        shows = [show(1, "Сапер Copper Lane", 2)]
        for (const tool of tools) {
          expect(await call(tool, "latest Супер Coper Lane episode")).toMatchObject({ result: tool === "mediaDiagnoseAndFix" ? "which_title" : "ambiguous" })
        }
        expect(changed).toEqual([])
      })

      it.each(["Latest Copper Lane", "Latest Copper Lane Episode"])("preserves the real title %s", async (name) => {
        shows = [show(1, "Copper Lane", 2), show(2, name, 2)]
        for (const title of ["latest Copper Lane episode", "latest Copper Lane episode please"]) {
          for (const tool of tools) {
            expect(await call(tool, title)).toMatchObject({ result: tool === "mediaDiagnoseAndFix" ? "which_title" : "ambiguous" })
          }
        }
        expect(changed).toEqual([])
        vi.useFakeTimers()
        try {
          for (const tool of tools) {
            const result = call(tool, "latest Copper Lane episode", 2)
            await vi.advanceTimersByTimeAsync(20_000)
            const answer = await result
            if (tool === "mediaFillMissing") expect(answer.series_id).toBe(2)
            else expect(answer).toMatchObject({ title: name, result: tool === "mediaSearchNow" ? "search_started" : "queued_for_search" })
          }
        } finally { vi.useRealTimers() }
      })

      const failing = (service: string) => {
        const answers = globalThis.fetch
        vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
          if (new URL(url).host === service && (service !== "sonarr" || new URL(url).pathname.endsWith("/series"))) return json({}, 503)
          return answers(url, init)
        })
      }
      const searchesFor = async (seriesId: number, titles: string[], over: object = {}, tool = "mediaDiagnoseAndFix") => {
        const commands: any[] = [], answers = globalThis.fetch
        vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
          if (url.includes("/command") && init.method === "POST") commands.push(JSON.parse(init.body))
          return answers(url, init)
        })
        vi.useFakeTimers()
        try {
          for (const title of titles) {
            commands.length = 0
            const result = mod[tool]({ title, tmdb_id: 1000 + seriesId, kind: "series", action: "rescan", ...over })
            await vi.advanceTimersByTimeAsync(60_000)
            expect((await result).result, title).not.toMatch(/which_title|ambiguous|no_such_request/u)
            expect(commands, title).toEqual([{ name: "SeriesSearch", seriesId }])
          }
        } finally { vi.useRealTimers() }
      }
      const asks = async (title: string, id: number) => {
        changed.length = 0
        for (const tool of tools) expect((await call(tool, title, id)).result, `${tool}: ${title}`).toMatch(/which_title|ambiguous|no_such_request/u)
        expect(changed, title).toEqual([])
      }
      const plain = ["Copper Lane S01E02", "Copper Lane last episode", "latest season of Copper Lane", "latest episode of Copper Lane", "last episode of Copper Lane", "first episode of Copper Lane"]
      const said = ["latest", "last", "first", "new"]

      it.each(["seerr", "jellyfin", "sonarr"])("needs no answer from %s when the words can only mean the id's show", async (service) => {
        shows = [show(1, "Copper Lane", 2), show(2, "Copper Hill", 2)]
        requests = [{ id: 1, status: 2, type: "tv", media: { tmdbId: 1001, tvdbId: 2001, externalServiceId: 1, status: 3 }, title: "Copper Lane" }]
        failing(service)
        await searchesFor(1, plain)
        if (service !== "sonarr") await searchesFor(1, plain, {}, "mediaSearchNow")
      })

      it.each(["seerr", "jellyfin", "sonarr"])("still asks when %s cannot be read and the words may mean another show", async (service) => {
        shows = [show(1, "Copper Lane", 2), show(2, "The Ninth Season", 2)]
        failing(service)
        for (const { title } of wordings.filter((x) => x.name === "Copper Lane" && !/ of /u.test(x.title))) await asks(title, 1)
        for (const title of [...plain, "last Copper Lane episode"]) await asks(title, 2)
        for (const title of ["last episode of The Ninth Season", "last The Ninth Season episode"]) await asks(title, 1)
      })

      it.each([["The Ninth Season", "Ninth"], ["Signal 1988", "Signal"]])("uses the id of %s, also with a show called %s", async (name, shorter) => {
        shows = [show(1, name, 2), show(2, shorter, 2, { year: 1988 })]
        const titles = said.flatMap((word) => [`${word} episode of ${name}`, `${word} ${name} episode`, `please ${word} ${name} episode`, `the ${word} ${name} episode please`])
        await searchesFor(1, titles)
        await searchesFor(1, titles, {}, "mediaSearchNow")
      })

      it.each([["The Ninth Season", 0], ["Signal 1988", 0], ["Signal 1988", 1988]])("asks when the words name %s and the id is another show's", async (name, year) => {
        shows = [show(1, name as string, 2), show(2, "Signal", 2, year ? { year } : {}), show(3, "Copper Lane", 2)]
        for (const word of said) for (const title of [`${word} episode of ${name}`, `${word} ${name} episode`]) for (const id of [2, 3]) await asks(title, id)
      })

      it.each([["Last Copper Lane", "last"], ["New Copper Lane", "new"], ["First Copper Lane", "first"], ["First Copper Lane Episode", "first"]])("asks when a show is called %s, and uses its own id", async (name, word) => {
        shows = [show(1, "Copper Lane", 2), show(2, name, 2)]
        await asks(`${word} Copper Lane episode`, 1)
        await searchesFor(2, [`${word} Copper Lane episode`])
      })

      it("takes the id's word for it when the title names only an episode or a season", async () => {
        shows = [show(1, "Copper Lane", 2)]
        await searchesFor(1, ["S01E02", "s01 e02", "season 2 episode 3", "latest episode of season 2", "last episode of the second season"])
        shows.push(show(2, "The Second Season", 2))
        await asks("last episode of the second season", 1)
        await searchesFor(2, ["last episode of the second season"])
      })

      it("asks when a year in the words can be a name's, and there is a show with that name", async () => {
        shows = [show(1, "Signal", 2, { year: 1988 })]
        await searchesFor(1, ["Signal 1988 S01E02", "Signal (1988) S01E02"])
        shows.push(show(2, "Signal 1988", 2))
        await asks("Signal 1988 S01E02", 1)
        shows[0].title = "Signal (1988)"
        for (const title of ["Signal 1988 S01E02", "first episode of Signal 1988"]) await asks(title, 1)
        await searchesFor(1, ["Signal (1988) S01E02"])
      })

      it.each([
        ["Copper Lane Season 2", ["Copper Lane Season 2", "Copper Lane Season 2 episode 3", "S01E03 of Copper Lane Season 2", "Copper Lane Season 2 finale", "Copper Lane Season 2-episode 3", "Copper Lane Season 2's last episode"]],
        ["Copper Lane The Final Season", ["Copper Lane The Final Season"]],
        ["The Last Season of Copper Lane", ["The Last Season of Copper Lane"]],
        ["The First Season of Copper Lane", ["last episode of The First Season of Copper Lane"]],
      ])("asks when the words are the name of %s, a longer one than the id's show has", async (name, titles) => {
        shows = [show(1, "Copper Lane", 2)]
        await searchesFor(1, titles)
        shows.push(show(2, name, 2))
        for (const title of titles) await asks(title, 1)
        await searchesFor(2, titles)
      })

      it.each(["seerr", "jellyfin", "sonarr"])("asks about a longer name while %s cannot be read", async (service) => {
        shows = [show(1, "Copper Lane", 2), show(2, "Copper Lane Season 2", 2)]
        failing(service)
        for (const title of ["Copper Lane Season 2", "Copper Lane Season 2 episode 3"]) await asks(title, 1)
      })

      it("asks about a longer name that is only requested, or has no TMDB id", async () => {
        shows = [show(1, "Copper Lane", 2)]
        const answers = globalThis.fetch
        vi.stubGlobal("fetch", async (url: string, init: any = {}) => new URL(url).host === "seerr" && new URL(url).pathname.endsWith("/search")
          ? json({ results: [{ id: 1002, mediaType: "tv", name: "Copper Lane Season 2", mediaInfo: { status: 2 } }] }) : answers(url, init))
        await asks("Copper Lane Season 2", 1)
        vi.stubGlobal("fetch", answers)
        shows = [show(1, "Copper Lane", 2, { tmdbId: 0 }), show(2, "Copper Lane Season 2", 2, { tmdbId: 0 })]
        for (const tool of ["mediaSearchNow", "mediaFillMissing"]) {
          const answer = await mod[tool]({ title: "Copper Lane Season 2", series: "Copper Lane Season 2", kind: "series", service_id: 1 })
          expect(answer.result, tool).toBe("ambiguous")
        }
      })

      it.each([["9-1-1", "9-1-1 Season 2", "911 Season 2"], ["S.W.A.T.", "S.W.A.T. Season 2", "SWAT Season 2 episode 3"], ["Copper Lane", "Copper Lane Season 2", "CopperLane Season 2"], ["Брат", "Брат Season 2", "Брат Season 2"]])("asks with the id of %s when the words name %s, spelled %s", async (name, other, title) => {
        shows = [show(1, name, 2), show(2, other, 2)]
        await asks(title, 1)
      })

      it("does not take an episode's own name, or a name that only shares a number, for another show", async () => {
        shows = [show(1, "Copper Lane", 2), show(2, "Copper Lane Heist", 2), show(3, "Return to Copper Lane", 2)]
        await searchesFor(1, ["Copper.Lane.S01E05.Copper.Lane.Heist.1080p", "Copper Lane S01E05 Return to Copper Lane"])
        shows = [show(1, "Брат 2", 2), show(2, "Сваты 2", 2)]
        await searchesFor(1, ["Брат 2 S01E02"])
      })

      it("still finds the other show in Sonarr while Radarr cannot be read", async () => {
        shows = [show(1, "Copper Lane", 2), show(2, "The Last Season of Copper Lane", 2)]
        const answers = globalThis.fetch
        vi.stubGlobal("fetch", async (url: string, init: any = {}) => (new URL(url).host === "radarr" ? json({}, 503) : answers(url, init)))
        await asks("The Last Season of Copper Lane", 1)
        await searchesFor(1, plain)
      })

      it.each(["seerr", "jellyfin"])("asks about a longer name while %s, which alone may know it, cannot be read", async (service) => {
        shows = [show(1, "Copper Lane", 2)]
        failing(service)
        await asks("Copper Lane Season 2", 1)
      })

      it("asks about the id of Ninth when the words name The Ninth Season", async () => {
        shows = [show(1, "Ninth", 2), show(2, "The Ninth Season", 2)]
        await asks("last The Ninth Season episode", 1)
      })

      it.each(wordings)("does not act on a film's id for $title", async ({ title, name }) => {
        shows = [show(1, name, 2)]
        films = [film(1, name, true)]
        for (const tool of tools.slice(0, 2)) {
          const answer = await call(tool, title, 1, "movie")
          expect(answer.result).toMatch(/which_title|ambiguous|no_such_request/u)
        }
        expect(changed).toEqual([])
      })
    })

    it("looks for a show whose own name starts with latest, and asks when there is one or it can't tell", async () => {
      shows = [show(1, "Copper Lane", 2)]
      const answers = globalThis.fetch
      for (const answer of [{ results: [{ id: 1002, mediaType: "tv", name: "Latest Copper Lane" }] }, {}]) {
        const looked: string[] = []
        vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
          const query = url.includes("/search") ? new URL(url).searchParams.get("query") ?? "" : ""
          if (!/latest/iu.test(query)) return answers(url, init)
          looked.push(query)
          return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } })
        })
        expect(await mod.mediaDiagnoseAndFix({ title: "latest Copper Lane episode", tmdb_id: 1001, action: "rescan" })).toMatchObject({ result: "which_title", title: "Copper Lane" })
        expect(looked).toEqual(expect.arrayContaining(["latest Copper Lane"]))
      }
      expect(changed).toEqual([])
    })

    it.each([["Extreme 4x4 season finale", "Extreme"], ["the 2019 Movie Night S01E02", "Night"]])("still asks for %s with the id of %s", async (title, name) => {
      shows = [show(1, name, 2, { year: 2019 })]
      expect(await mod.mediaDiagnoseAndFix({ title, tmdb_id: 1001, action: "rescan" })).toMatchObject({ result: "which_title", title: name })
      expect(changed).toEqual([])
    })

    it("does not change another show for an uncertain latest-episode reading", async () => {
      shows = [show(1, "Copper Lane", 2), show(2, "Copper Hill", 2)]
      expect(await mod.mediaDiagnoseAndFix({ title: "latest Copper Lane episode", tmdb_id: 1002, action: "rescan" })).toMatchObject({ result: "which_title", title: "Copper Hill" })
      shows = [show(1, "Copper Lane", 2), show(2, "Latest Copper Lane", 2)]
      expect(await mod.mediaDiagnoseAndFix({ title: "latest Copper Lane episode", tmdb_id: 1001, action: "rescan" })).toMatchObject({ result: "which_title", title: "Copper Lane" })
      shows = [show(1, "Copper Lane", 2)]
      alsoFound = [{ id: 1002, mediaType: "tv", name: "Latest Copper Lane" }]
      expect(await mod.mediaDiagnoseAndFix({ title: "latest Copper Lane episode", tmdb_id: 1001, action: "rescan" })).toMatchObject({ result: "which_title", title: "Copper Lane" })
      alsoFound = []
      down = ["seerr"]
      expect(await mod.mediaDiagnoseAndFix({ title: "latest Copper Lane episode", tmdb_id: 1001, action: "rescan" })).toMatchObject({ result: "which_title", title: "Copper Lane" })
      expect(changed).toEqual([])
    })

    it.each(["latest episode of Kite", "Kite last episode", "Kite season finale", "last season of Kite", "Kite S01E02", "[NONE] Kite - 03"])("asks which to play when %s is a show here, and the id is another's", async (title) => {
      for (const only of ["sonarr", "jellyfin"]) {
        shows = [show(1, "Paper Lantern", 2), ...(only === "sonarr" ? [show(2, "Kite", 2)] : [])]
        onJellyfin = only === "jellyfin" ? [inJellyfin("k", "Series", "Kite", 1002, 2)] : []
        expect(await play({ title, tmdb_id: 1001 })).toMatchObject({ playable: false, reason: "which_title", candidates: [{ title: "Paper Lantern", tmdb_id: 1001 }, { title: "Kite", tmdb_id: 1002 }], note: expect.stringContaining(`The id is for "Paper Lantern", and the title given with it was "${title}".`) })
        // With the kind, as that answer says to ask again, either one is answered for.
        expect(await play({ title, tmdb_id: 1001, kind: "series" })).toMatchObject({ title: "Paper Lantern" })
        expect(await play({ title, tmdb_id: 1002, kind: "series" })).toMatchObject({ title: "Kite" })
      }
    })

    it("names the show a request is for before Sonarr has it", async () => {
      shows = []
      requests = [{ id: 9, type: "tv", title: "Paper Lantern", status: 2, media: { tmdbId: 1001 } }]
      const by = { request_id: "jellyseerr:9" }
      for (const title of ["Kite", "Kite S01E02"]) {
        const told = `This is about Paper Lantern, which the id is for. The title given with it was "${title}".`
        expect(await status(title, by)).toMatchObject({ found: true, request: { title: "Paper Lantern" }, notes: expect.arrayContaining([told]) })
        expect(await play({ title, ...by })).toMatchObject({ playable: false, title: "Paper Lantern", notes: expect.arrayContaining([told]) })
      }
      expect(await status("Paper Lantern", by)).not.toHaveProperty("notes")
    })

    it("takes the year of a request's show before Sonarr has it", async () => {
      shows = []
      requests = [{ id: 9, type: "tv", status: 2, media: { tmdbId: 1001 } }]
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", async (url: string, init: any) => (url.includes("/tv/1001") ? json({ name: "Paper Lantern", firstAirDate: "2019-03-01", mediaInfo: { requests } }) : answers(url, init)))
      const by = { request_id: "jellyseerr:9" }
      const told = (title: string) => `This is about Paper Lantern, which the id is for. The title given with it was "${title}".`
      for (const title of ["Paper Lantern (2019)", "Paper Lantern (2019) S01E02"]) {
        expect((await status(title, by)).notes ?? [], title).not.toContain(told(title))
        expect((await play({ title, ...by })).notes ?? [], title).not.toContain(told(title))
        expect(await mod.mediaDiagnoseAndFix({ title, ...by, action: "rescan" }), title).not.toMatchObject({ result: "which_title" })
      }
      expect((await status("Paper Lantern (2004)", by)).notes).toContain(told("Paper Lantern (2004)"))
    })

    it("asks which show when the other one has a year in its name, or neither has a TMDB id", async () => {
      shows = [show(1, "Paper Lantern", 2), show(2, "Kite (2012)", 2)]
      expect(await play({ title: "latest episode of Kite", tmdb_id: 1001 })).toMatchObject({ playable: false, reason: "which_title", candidates: [{ title: "Paper Lantern" }, { title: "Kite (2012)" }] })
      shows = []
      onJellyfin = [inJellyfin("p", "Series", "Paper Lantern", undefined, 2), inJellyfin("k", "Series", "Kite", undefined, 2)]
      expect(await play({ title: "Kite S01E01", jellyfin_id: "p" })).toMatchObject({ playable: false, reason: "which_title", candidates: [{ title: "Paper Lantern" }, { title: "Kite" }] })
      expect(await play({ title: "Paper Lantern S01E01", jellyfin_id: "p" })).toMatchObject({ playable: true, title: "Paper Lantern" })
    })

    it("reads the shows once before it asks about something named another way", async () => {
      shows = [show(1, "Copper Lantern", 2)]
      let reads = 0
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", async (url: string, init: any) => { if (/\/v3\/series(\?|$)/u.test(url)) reads++; return answers(url, init) })
      alsoFound = [{ id: 70, mediaType: "tv", name: "Cooper Lantern" }]
      expect(await mod.mediaDiagnoseAndFix({ title: "Coper Lantern", tmdb_id: 1001, kind: "series", action: "rescan" })).toMatchObject({ result: "which_title" })
      expect(reads).toBe(1)
    })

    it("changes nothing for another show's request while Sonarr can't say which it is", async () => {
      requests = [{ id: 9, type: "tv", title: "Paper Lantern", status: 2, media: { tmdbId: 1001, externalServiceId: 1 } }]
      const answers = globalThis.fetch
      const fix = (title: string) => mod.mediaDiagnoseAndFix({ title, request_id: "9", action: "rescan" })
      vi.stubGlobal("fetch", async (url: string, init: any = {}) => (url.startsWith("http://sonarr/") && (init.method ?? "GET") === "GET" ? json({}, 500) : answers(url, init)))
      for (const title of ["Kite S01E02", "Kite"]) expect(await fix(title), title).toMatchObject({ result: "which_title", candidates: [{ title: "Paper Lantern" }] })
      vi.stubGlobal("fetch", async (url: string, init: any = {}) => (url.includes("/tv/1001") ? json({}, 500) : url.startsWith("http://sonarr/") && (init.method ?? "GET") === "GET" ? json({}, 500) : answers(url, init)))
      expect(await fix("Kite S01E02")).toMatchObject({ result: "which_title" })
      expect(changed).toEqual([])
    })

    it("searches for no film when the title names an episode", async () => {
      films = [film(1, "Glass Orchard", true), film(2, "Extreme 4x4", true)]
      for (const title of ["S01E02", "Glass Orchard S01E01", "latest episode", "latest episode of Glass Orchard", "Glass Orchard season finale", "Glass Orchard second season"]) {
        for (const by of [{ tmdb_id: 3001 }, { service_id: 1 }]) {
          expect(await mod.mediaSearchNow({ kind: "movie", title, ...by }), title).toMatchObject({ result: "ambiguous", message: expect.stringContaining(`The id is for the film "Glass Orchard", and the title given with it, "${title}", names an episode.`) })
        }
        if (title.includes("Orchard")) {
          expect(await mod.mediaDiagnoseAndFix({ kind: "movie", title, tmdb_id: 3001, action: "rescan" }), title).toMatchObject({ before: { found: false, reason: "which_title" } })
          expect(await play({ kind: "movie", title, tmdb_id: 3001 }), title).toMatchObject({ playable: false, reason: "which_title" })
        }
      }
      expect(changed).toEqual([])
      for (const title of ["Extreme 4x4", "Extreme 4x4 1080p"]) expect(await mod.mediaSearchNow({ kind: "movie", title, tmdb_id: 3002 }), title).not.toMatchObject({ result: "ambiguous" })
      films[0].year = 2010
      for (const title of ["Glass.Orchard.2010.1080p.BluRay.DTS5.1.x264", "Glass.Orchard.2010.1080p.AMZN.WEB-DL.DDP5.1.H.264-GRPS1", "Glass Orchard 2010 1920x1080 BluRay"]) {
        expect(await mod.mediaSearchNow({ kind: "movie", title, tmdb_id: 3001 }), title).not.toMatchObject({ result: "ambiguous" })
      }
    })

    describe("another name for what the id is for", () => {
      const act = async (title: string, id: number) => (await mod.mediaSearchNow({ kind: "series", title, tmdb_id: 1000 + id })).result === "ambiguous"
      beforeEach(() => {
        shows = [show(1, "Copper Lantern", 2), show(2, "Kite Wars: The Long Wind", 2), show(3, "Money Heist", 2), show(4, "1944", 2), show(5, "Quarry Row (UK)", 2), show(6, "Harbour 2049", 2)]
        requests = [{ id: 9, type: "tv", title: "Money Heist", status: 2, media: { tmdbId: 1003, externalServiceId: 3 } }]
        const answers = globalThis.fetch
        vi.stubGlobal("fetch", async (url: string, init: any) => (url.includes("/tv/1003") ? json({ name: "Money Heist", originalName: "La Casa de Papel" }) : answers(url, init)))
      })

      it.each([["Coper Lantern", 1], ["Coper Lantern S01E02", 1], ["Kite Wars", 2], ["Kite Wars S01E02", 2], ["La Casa de Papel", 3], ["La Casa de Papel S01E02", 3], ["S01E05 1944", 4]])("%s goes ahead with its own id", async (title, id) => {
        expect(await act(title, id)).toBe(false)
        expect(changed).not.toEqual([])
      })

      it.each([["Quarry Row", 5], ["Harbour", 6], ["Kite", 2], ["Copper Meadow", 1], ["Copper", 1]])("%s still asks", async (title, id) => {
        expect(await act(title, id)).toBe(true)
        expect(changed).toEqual([])
      })

      it.each([["Kite Wars", 2, "Kite Wars: Lost Island"], ["Coper Lantern", 1, "Cooper Lantern"], ["Kite Wars", 2, "Kite Wars"]])("asks for %s when it fits %s's title and %s as well", async (title, id, second) => {
        alsoFound = [{ id: 70, mediaType: "tv", name: second }]
        expect(await act(title, id)).toBe(true)
        alsoFound = []
        films = [film(1, second, true)]
        expect(await act(title, id)).toBe(true)
        films = []
        onJellyfin = [inJellyfin("j", "Series", second, undefined, 2)]
        expect(await act(title, id)).toBe(true)
        expect(changed).toEqual([])
      })

      it.each([["Coper Lantern", 1, "Copper Lantern: Behind the Scenes"], ["La Casa de Papel", 3, "La Casa de Papel: The Making Of"]])("%s goes ahead with id %s beside %s", async (title, id, about) => {
        alsoFound = [{ id: 70, mediaType: "movie", title: about }]
        expect(await act(title, id)).toBe(false)
      })

      it("asks when something else has that very name, or nobody can say", async () => {
        const names: [string, number][] = [["Coper Lantern", 1], ["Kite Wars", 2], ["La Casa de Papel", 3]]
        alsoFound = names.map(([name], n) => ({ id: 70 + n, mediaType: "movie", title: name }))
        for (const [title, id] of names) expect(await act(title, id), title).toBe(true)
        alsoFound = []
        films = names.map(([name], n) => film(n + 1, name, true))
        for (const [title, id] of names) expect(await act(title, id), title).toBe(true)
        films = []
        down = ["seerr"]
        for (const [title, id] of names) expect(await act(title, id), title).toBe(true)
        expect(changed).toEqual([])
      })
    })

    it("says so with no episode named too", async () => {
      shows[0].year = 2025
      requests = [{ id: 9, type: "tv", status: 2, media: { tmdbId: 1001, externalServiceId: 1 } }]
      const told = 'This is about Paper Lantern, which the id is for. The title given with it was "Kite".'
      for (const by of [{ tmdb_id: 1001, kind: "series" }, { request_id: "jellyseerr:9" }]) {
        expect(await play({ title: "Kite", ...by })).toMatchObject({ playable: true, title: "Paper Lantern", notes: [told] })
        expect(await status("Kite", by)).toMatchObject({ found: true, notes: [told] })
        for (const title of ["Paper Lantern", "Paper Lantern (2025)", "Paper Lantern 1080p"]) {
          expect(await play({ title, ...by }), title).not.toHaveProperty("notes")
          expect(await status(title, by), title).not.toHaveProperty("notes")
        }
        expect(await play({ title: "paper lantrn", ...by })).toMatchObject({ notes: [expect.stringContaining("paper lantrn")] })
        expect(await status("paper lantrn", by)).toMatchObject({ notes: [expect.stringContaining("paper lantrn")] })
      }
      shows = []
      onJellyfin = [inJellyfin("j1", "Series", "Paper Lantern", 1001, 2)]
      requests = []
      expect(await play({ title: "Kite", jellyfin_id: "j1" })).toMatchObject({ playable: true, notes: [told] })
      expect(await status("Kite", { tmdb_id: 1001 })).toMatchObject({ reason: "only_in_jellyfin", notes: [told] })
      expect(await status("Paper Lantern", { tmdb_id: 1001 })).not.toHaveProperty("notes")
    })

    it("the title says which, when only Jellyfin has both a film and a show with that number", async () => {
      shows = []
      onJellyfin = [inJellyfin("f1", "Movie", "Glass Orchard", 77), inJellyfin("j1", "Series", "Paper Lantern", 77, 2)]
      const found = await status("Paper Lantern", { tmdb_id: 77 })
      expect(found).toMatchObject({ reason: "only_in_jellyfin", library_matches: [{ title: "Paper Lantern" }] })
      expect(found).not.toHaveProperty("notes")
    })

    it("takes an episode's own name after its number for no other title", async () => {
      expect(await play({ title: "Paper Lantern S01E02 The Long Road", tmdb_id: 1001, kind: "series" })).not.toHaveProperty("notes")
      // With the code first, what follows can as well be another show.
      for (const title of ["S01E02 Kite", "S01E02 of Kite", "S01E02 - Kite"]) {
        expect(await play({ title, tmdb_id: 1001, kind: "series" }), title).toMatchObject({ notes: [expect.stringContaining("This is about Paper Lantern")] })
      }
    })

    it("reads a long run of seasons at once", async () => {
      expect(await play({ title: "s1-".repeat(60) + "x", tmdb_id: 1001, kind: "series" })).toMatchObject({ title: "Paper Lantern" })
    })

    it("doesn't say so for a title found by name after an old request id", async () => {
      requests = [{ id: 9, type: "tv", status: 2, media: { tmdbId: 1001, externalServiceId: 1 } }]
      alsoFound = [{ id: 1001, mediaType: "tv", name: "Paper Lantern", originalName: "Kite", mediaInfo: { status: 4 } }]
      expect(await play({ title: "Kite", request_id: "jellyseerr:404" })).not.toHaveProperty("notes")
      expect(await status("Kite", { request_id: "jellyseerr:404" })).not.toHaveProperty("notes")
    })

    it.each([
      ["S01E03", "S01E03 of Paper Lantern isn't on the shelf."],
      ["1x03", "S01E03 of Paper Lantern isn't on the shelf."],
      ["season 1 episode 3", "S01E03 of Paper Lantern isn't on the shelf."],
      ["third episode of the first season", "S01E03 of Paper Lantern isn't on the shelf."],
      ["S01", "Season 1 of Paper Lantern: 2 of 3 aired episodes are on the shelf."],
    ])("with an id, %s alone is that show's episode", async (title, said) => {
      requests = [{ id: 9, type: "tv", status: 2, media: { tmdbId: 1001, externalServiceId: 1 } }]
      for (const by of [{ tmdb_id: 1001 }, { tmdb_id: 1001, kind: "series" }, { request_id: "jellyseerr:9" }]) {
        const played = await play({ title, ...by })
        expect(played, JSON.stringify(by)).toMatchObject({ playable: title === "S01", episode_asked: said })
        expect(played).not.toHaveProperty("notes")
        expect(await status(title, by)).toMatchObject({ found: true, episode_asked: said })
      }
      shows = []; requests = []
      onJellyfin = [inJellyfin("j1", "Series", "Paper Lantern", 1001, 2)]
      expect(await play({ title: "S01E03", jellyfin_id: "j1" })).toMatchObject({ playable: false, episode_asked: "Nothing here lists S01E03 of Paper Lantern." })
      expect(await status("S01E02", { tmdb_id: 1001 })).toMatchObject({ reason: "only_in_jellyfin", episode_asked: "S01E02 of Paper Lantern is on the shelf." })
    })

    it("a film's id with only an episode asks, unless that is the film's name", async () => {
      films = [film(1, "Glass Orchard", true), film(2, "4x4 (2019)", true)]
      requests = [{ id: 7, type: "movie", status: 2, media: { tmdbId: 3001, externalServiceId: 1 } }, { id: 8, type: "movie", status: 2, media: { tmdbId: 3002, externalServiceId: 2 } }]
      for (const by of [{ tmdb_id: 3001 }, { request_id: "jellyseerr:7" }]) expect(await play({ title: "S01E02", ...by })).toMatchObject({ playable: false, reason: "which_title" })
      for (const by of [{ tmdb_id: 3002 }, { request_id: "jellyseerr:8" }]) expect(await play({ title: "4x4", ...by })).toMatchObject({ playable: true, title: "4x4 (2019)" })
    })

    it("a show only Jellyfin has is found by its ids too", async () => {
      shows = []
      onJellyfin = [inJellyfin("j1", "Series", "Paper Lantern", 1001, 2)]
      expect(await status(undefined as any, { tmdb_id: 1001 })).toMatchObject({ found: false, reason: "only_in_jellyfin", library_matches: [{ title: "Paper Lantern" }], diagnosis: { likely_fix: null } })
      expect(await status("Paper Lantern S01E02", { tmdb_id: 1001 })).toMatchObject({ reason: "only_in_jellyfin", episode_asked: "S01E02 of Paper Lantern is on the shelf." })
      expect(await mod.mediaDiagnoseAndFix({ tmdb_id: 1001 })).toMatchObject({ result: "no_such_request", next: null })
      expect(await play({ title: "Paper Lantern S01E03", jellyfin_id: "j1" })).toMatchObject({ playable: false, episode_asked: "Nothing here lists S01E03 of Paper Lantern." })
      expect(await play({ title: "Paper Lantern S01E02", jellyfin_id: "j1" })).toMatchObject({ playable: true, episode_asked: "S01E02 of Paper Lantern is on the shelf." })
    })

    it("names a requested show that isn't in Sonarr yet", async () => {
      shows = []
      requests = [{ id: 9, type: "tv", status: 1, media: { tmdbId: 77 } }]
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", async (url: string, init: any) => { const reply = await answers(url, init); return new URL(url).pathname.endsWith("/tv/77") ? json({ ...await reply.json(), name: "Kite" }) : reply })
      for (const by of [{ tmdb_id: 77 }, { request_id: "jellyseerr:9" }]) expect((await status("Kite S01E03", by)).episode_asked).toBe("Nothing here lists S01E03 of Kite.")
    })

    it("a film whose name ends like a season is still that film", async () => {
      films = [film(1, "Open Season 2", true)]
      requests = [{ id: 7, type: "movie", status: 2, media: { tmdbId: 3001, externalServiceId: 1 } }]
      const askAll = async () => { for (const by of [{ tmdb_id: 3001 }, { request_id: "jellyseerr:7" }]) expect(await play({ title: "Open Season 2", ...by }), JSON.stringify(by)).toMatchObject({ playable: true, kind: "movie", title: "Open Season 2" }) }
      await askAll()
      shows = [{ ...show(1, "Paper Lantern", 2), tmdbId: 3001 }]
      await askAll()
    })

    it("finds a requested show by its original name", async () => {
      shows = [show(1, "Money Heist", 2)]
      alsoFound = [{ id: 1001, mediaType: "tv", name: "Money Heist", originalName: "La Casa de Papel", mediaInfo: { status: 4 } }]
      expect(await play({ title: "La Casa de Papel S01E02" })).toMatchObject({ playable: true, title: "Money Heist", episode_asked: "S01E02 of Money Heist is on the shelf." })
      expect(await status("La Casa de Papel S01E02")).toMatchObject({ found: true, episode_asked: "S01E02 of Money Heist is on the shelf." })
    })

    describe("a request that isn't the one named", () => {
      const hill = { id: 5, type: "tv", status: 2, media: { tmdbId: 1002, externalServiceId: 2, title: "Copper Hill" } }

      describe("never leads to changing another show", () => {
        const lanes = () => [[], [show(1, "Copper Lane", 2)]].map((lane) => [...lane, show(2, "Copper Hill", 1)])
        let underway: Promise<unknown>
        let timedOut: AbortSignal
        const fix = (a: Record<string, unknown>) => {
          timedOut.throwIfAborted()
          const asked = (async () => {
            changed.length = 0
            const answer = mod.mediaDiagnoseAndFix({ action: "enable_monitoring", ...a })
            await vi.advanceTimersByTimeAsync(20_000)
            return { answer: await answer, touched: changed.filter((c) => c.startsWith("PUT")).map((c) => c.split("/").pop()) }
          })()
          underway = asked
          return asked
        }
        beforeEach(({ signal }) => { requests = [hill]; underway = Promise.resolve(); timedOut = signal; vi.useFakeTimers() })
        // A test that times out goes on running. It asks nothing more, and its last ask ends here, before the next test has a clock and a Sonarr of its own.
        afterEach(async () => { await underway.catch(() => {}); vi.useRealTimers() })

        it("for the request's id alone", async () => {
          for (shows of lanes()) expect((await fix({ request_id: "jellyseerr:5" })).touched).toEqual(["2"])
        })

        it.each(["Copper Lane S01E03", "Copper Lane", "Copper Lane S01E03 The Heist", "S01E03 Copper Lane", "S01E03 of Copper Lane", "latest episode of Copper Lane", "Copper Hill 2049", "Copper Hill (US)", "Copper Hill series", "the show Copper Hill", "The Copper Hill Movie", "Copper Show", "copper hil"])("for another title, %s", async (title) => {
          for (shows of lanes()) for (const by of [{ request_id: "5" }, { tmdb_id: 1002, kind: "series" }]) {
            const { answer, touched } = await fix({ title, ...by })
            expect(touched).toEqual([])
            expect(answer).toMatchObject({ result: "which_title", candidates: [{ title: "Copper Hill", tmdb_id: 1002 }], message: expect.stringContaining(`The id is for "Copper Hill", and the title given with it was "${title}".`) })
          }
        })

        it.each(["Copper Hill S01E03", "S01E03", "Copper Hill S01E03 The Heist", "S01E03 of Copper Hill", "CopperHill", "Copper Hill latest episode", "latest episode of Copper Hill", "latest episode", "Copper Hill season finale", "S01E05 Copper Hill 1080p"])("for its own title, %s", async (title) => {
          for (shows of lanes()) expect((await fix({ title, request_id: "5" })).touched).toEqual(["2"])
        })

        it.each([{}, { tmdb_id: 1001 }, { tmdb_id: 12 }])("for an old request id with %j", async (more) => {
          for (shows of lanes()) for (const title of ["Copper Lane S01E03", "Copper Lane"]) {
            expect((await fix({ title, request_id: "jellyseerr:404", ...more })).touched, JSON.stringify({ title, shows: shows.length })).not.toContain("2")
          }
        })

        it("for an old request id with the number of the show that was named", async () => {
          shows = lanes()[1]
          expect((await fix({ title: "Copper Lane", request_id: "jellyseerr:404", tmdb_id: 1001 })).touched).toEqual(["1"])
        })
      })

      it("an old request id still finds the show that was named", async () => {
        requests = [hill]
        shows = [show(1, "Copper Lane", 2), show(2, "Copper Hill", 1)]
        expect(await status("Copper Lane S01E02", { request_id: "jellyseerr:404" })).toMatchObject({ found: true, episode_asked: "S01E02 of Copper Lane is on the shelf." })
      })

      it("asks about a loose match instead of answering for it", async () => {
        requests = [hill]
        shows = [show(2, "Copper Hill", 1)]
        expect(await play({ title: "Copper Lane S01E02" })).toMatchObject({ playable: false, reason: "which_title", candidates: [{ kind: "series", tmdb_id: 1002 }] })
        expect(await status("Copper Lane S01E02")).toMatchObject({ found: false, library_matches: [{ kind: "series", tmdb_id: 1002 }] })
      })

      it("a requested film never plays for an episode", async () => {
        requests = [{ id: 6, type: "movie", status: 2, media: { tmdbId: 3001, externalServiceId: 1 } }]
        films = [film(1, "Paper Lantern", true)]
        expect(await play({ title: "Paper Lantern S01E02" })).toMatchObject({ playable: true, kind: "series" })
        shows = []
        expect(await play({ title: "Paper Lantern S01E02" })).toMatchObject({ playable: false })
      })
    })

    it("says only Jellyfin has it only when the others answered and have nothing", async () => {
      onJellyfin = [inJellyfin("j1", "Series", "Paper Lantern", 1001, 2)]
      down = ["sonarr"]
      expect(await status(undefined as any, { tmdb_id: 1001 })).toMatchObject({ found: false, reason: "in_jellyfin", library_matches: [{ title: "Paper Lantern" }], notes: [expect.stringContaining("library_unavailable")] })
      expect((await status("Paper Lantern S01E02")).reason).not.toBe("only_in_jellyfin")
      down = ["seerr"]; shows = []
      expect(await status(undefined as any, { tmdb_id: 1001 })).toMatchObject({ found: false, reason: "only_in_jellyfin", library_matches: [{ title: "Paper Lantern" }], notes: [expect.stringContaining("Jellyseerr")] })
      expect(await status("Paper Lantern S01E02")).toMatchObject({ found: false, reason: "requests_unavailable", library_matches: [{ title: "Paper Lantern", in_jellyfin: true }], episode_asked: "S01E02 of Paper Lantern is on the shelf.", notes: [expect.stringContaining("Jellyseerr")] })
      down = []
      requests = [{ id: 5, type: "tv", status: 1, media: { tmdbId: 1001 } }]
      expect(await status("Paper Lantern S01E02")).toMatchObject({ found: true, request: { id: "jellyseerr:5" }, episode_asked: "S01E02 of Paper Lantern is on the shelf." })
    })

    it.each([
      ["series", "Series", "Paper Lantern", 1001],
      ["movie", "Movie", "Glass Orchard", 3001],
    ])("recognizes a Jellyfin-only %s by its number even when Jellyseerr is unavailable", async (kind, type, title, id) => {
      shows = []; films = []
      onJellyfin = [inJellyfin("j1", type, title, id)]
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", (url: string, init: any) => new URL(url).host === "seerr" && down.includes("seerr") ? Promise.resolve(json({}, 500)) : answers(url, init))
      vi.useFakeTimers()
      try {
        for (const outage of ["healthy", "500", "hang"]) {
          down = outage === "500" ? ["seerr"] : []
          hangs = outage === "hang" ? ["seerr"] : []
          for (const named of [false, true]) {
            const ask = (number: number) => mod.mediaRequestStatus({ kind, tmdb_id: number, ...(named ? { title } : {}) })
            const pending = ask(id)
            await vi.advanceTimersByTimeAsync(120_000)
            const found = await pending
            expect(found, `${outage}, named=${named}`).toMatchObject({
              found: false, reason: "only_in_jellyfin",
              library_matches: [{ kind, tmdb_id: id, title, in_jellyfin: true, has_file: true }],
              diagnosis: { likely_fix: null },
            })
            const fixing = mod.mediaDiagnoseAndFix({ kind, tmdb_id: id, action: "rescan", ...(named ? { title } : {}) })
            await vi.advanceTimersByTimeAsync(120_000)
            // With Jellyseerr silent, "no such request" would be a guess.
            expect(await fixing, `${outage}, named=${named}, fixing`).toMatchObject({ result: outage === "healthy" ? "no_such_request" : "requests_unavailable", after: null, next: null })
            expect(found.note).toContain("on the shelf")
            if (outage === "healthy") {
              expect(found.note).toContain("no request")
              expect(found.notes ?? []).not.toEqual(expect.arrayContaining([expect.stringContaining("requests_unavailable")]))
            } else {
              expect(found.note).not.toContain("no request")
              expect(found.notes).toEqual(expect.arrayContaining([expect.stringContaining("request status is unknown")]))
            }
            const wrong = ask(id + 1)
            await vi.advanceTimersByTimeAsync(120_000)
            expect((await wrong).reason, `${outage}, named=${named}, wrong id`).not.toBe("only_in_jellyfin")
          }
        }
      } finally { vi.useRealTimers() }
    })

    it.each(["500", "hang"])("with Jellyseerr unavailable (%s), a number that is a film and a show still needs a choice", async (outage) => {
      shows = []; films = []
      const film = inJellyfin("f1", "Movie", "Glass Orchard", 1001), show = inJellyfin("j1", "Series", "Paper Lantern", 1001, 2)
      onJellyfin = [film, show]
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", (url: string, init: any) => new URL(url).host === "seerr" && outage === "500" ? Promise.resolve(json({}, 500)) : answers(url, init))
      if (outage === "hang") hangs = ["seerr"]
      vi.useFakeTimers()
      try {
        const done = async (work: Promise<any>) => { await vi.advanceTimersByTimeAsync(120_000); return work }
        const asked = (title?: string, kind?: string) => ({ tmdb_id: 1001, ...(title ? { title } : {}), ...(kind ? { kind } : {}) })
        for (const title of [undefined, "Kite", "latest episode of Paper Lantern"]) {
          const found = await done(mod.mediaRequestStatus(asked(title)))
          expect(found.reason, title).toBe("which_title")
          expect(found.library_matches.map((c: any) => c.title).sort(), title).toEqual(["Glass Orchard", "Paper Lantern"])
          expect(found.note, title).toContain("This number is both")
          expect(JSON.stringify(found.notes), title).toContain("Jellyseerr couldn't be asked")
          expect(JSON.stringify(found.notes), title).not.toContain("This is about")
          expect(await done(mod.mediaDiagnoseAndFix(asked(title))), title).toMatchObject({ result: "which_title", after: null, next: "media_diagnose_and_fix" })
        }
        for (const [title, kind, only] of [["Paper Lantern", undefined, "Paper Lantern"], ["Glass Orchard", undefined, "Glass Orchard"], [undefined, "series", "Paper Lantern"], [undefined, "movie", "Glass Orchard"]]) {
          const found = await done(mod.mediaRequestStatus(asked(title, kind)))
          expect(found.reason, only).toBe("only_in_jellyfin")
          expect(found.library_matches.map((c: any) => c.title)).toEqual([only])
        }
        expect(await done(mod.mediaRequestStatus(asked("Paper Lantern S01E02")))).toMatchObject({ library_matches: [{ title: "Paper Lantern" }], episode_asked: "S01E02 of Paper Lantern is on the shelf." })
        onJellyfin = [film]
        expect(await done(mod.mediaRequestStatus(asked("Paper Lantern S01E02")))).toMatchObject({ reason: "which_title", library_matches: [{ title: "Glass Orchard" }] })
        expect(await done(mod.mediaDiagnoseAndFix(asked("Paper Lantern S01E02")))).toMatchObject({ result: "which_title", next: "media_diagnose_and_fix" })
      } finally { vi.useRealTimers() }
    })

    it.each(["healthy", "500", "hang"])("a film's number with a show's episode asks which to fix, then fixes the film (Jellyseerr: %s)", async (outage) => {
      shows = []; onJellyfin = []; films = [film(1, "Glass Orchard", false)]
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", (url: string, init: any) => {
        const { host, pathname } = new URL(url)
        // As Jellyseerr does: 500 for a number TMDB doesn't have as that kind.
        return host === "seerr" && (outage === "500" || pathname.endsWith("/tv/3001")) ? Promise.resolve(json({}, 500)) : answers(url, init)
      })
      if (outage === "hang") hangs = ["seerr"]
      vi.useFakeTimers()
      try {
        const done = async (work: Promise<any>) => { await vi.advanceTimersByTimeAsync(120_000); return work }
        for (const title of ["Paper Lantern S01E02", "S01E02"]) for (const kind of [undefined, "movie"]) {
          const asks = await done(mod.mediaDiagnoseAndFix({ title, tmdb_id: 3001, ...(kind ? { kind } : {}) }))
          expect(asks, title).toMatchObject({ result: "which_title", after: null, candidates: [{ title: "Glass Orchard" }], message: expect.stringContaining("Ask which they mean"), next: "media_diagnose_and_fix" })
        }
        expect(changed).toEqual([])
        await done(mod.mediaDiagnoseAndFix({ tmdb_id: 3001, kind: "movie", action: "rescan" }))
        expect(changed).toEqual([expect.stringMatching(/^POST http:\/\/radarr\/.*\/command$/u)])
      } finally { vi.useRealTimers() }
    })

    describe("a number that is a film and a show, or that only Jellyfin has (#342, #344)", () => {
      it.each([["movie", 8, "Tin Compass"], ["tv", 9, "Paper Lantern"]])("goes by the request id when the film and the show of that number are both requested (%s)", async (_type, id, title) => {
        shows = [show(1, "Paper Lantern", 3)]; films = [{ ...film(2, "Tin Compass", true), tmdbId: 1001 }]
        requests = [{ id: 9, type: "tv", status: 2, title: "Paper Lantern", media: { tmdbId: 1001, externalServiceId: 1 } }, { id: 8, type: "movie", status: 2, title: "Tin Compass", media: { tmdbId: 1001, externalServiceId: 2 } }]
        for (const more of [{}, { title }]) {
          const by = { request_id: `jellyseerr:${id}`, tmdb_id: 1001, ...more }
          expect(await mod.mediaRequestStatus(by), JSON.stringify(by)).toMatchObject({ found: true, request: { id: `jellyseerr:${id}`, title } })
          expect(await play(by), JSON.stringify(by)).toMatchObject({ playable: true, title })
        }
        expect(await mod.mediaRequestStatus({ tmdb_id: 1001 })).toMatchObject({ found: false, reason: "which_title" })
      })

      it.each(["Sonarr", "Jellyfin"])("an episode of a show nobody requested doesn't make Jellyseerr silent, when it has no film of that number (%s)", async (where) => {
        shows = where === "Sonarr" ? [show(1, "Paper Lantern", 3)] : []; films = []; requests = []
        onJellyfin = [inJellyfin("j1", "Series", "Paper Lantern", 1001, 3)]
        const answers = globalThis.fetch
        vi.stubGlobal("fetch", (url: string, init: any) => url.endsWith("/movie/1001") ? Promise.resolve(json({}, 500)) : url.endsWith("/tv/1001") ? Promise.resolve(json({ id: 1001, name: "Paper Lantern" })) : answers(url, init))
        for (const title of ["S01E02", "Paper Lantern S01E02", "latest episode"]) for (const ask of [mod.mediaRequestStatus, play, (a: object) => mod.mediaDiagnoseAndFix({ ...a, action: "report_only" })]) {
          expect(JSON.stringify(await ask({ tmdb_id: 1001, title })), title).not.toMatch(/requests_unavailable|couldn't be asked/u)
        }
      })

      const theShow = inJellyfin("j1", "Series", "Paper Lantern", 1001, 2), theFilm = inJellyfin("f1", "Movie", "Glass Orchard", 1001)
      const about = (by: object) => mod.mediaRequestStatus({ tmdb_id: 1001, ...by })
      const fixing = (by: object) => mod.mediaDiagnoseAndFix({ tmdb_id: 1001, ...by, action: "report_only" })
      const titlesOf = (answer: any) => (answer.library_matches ?? []).map((c: any) => c.title).sort()
      beforeEach(() => { shows = []; films = [] })

      it.each([
        ["Jellyfin", () => { onJellyfin = [theShow, theFilm] }],
        ["Sonarr and Radarr", () => { shows = [show(1, "Paper Lantern", 0)]; films = [{ ...film(1, "Glass Orchard", false), tmdbId: 1001 }] }],
        ["Sonarr or Jellyfin", () => { shows = [show(1, "Paper Lantern", 2)]; onJellyfin = [theFilm] }], // #385
        ["Radarr or Jellyfin", () => { films = [{ ...film(1, "Glass Orchard", false), tmdbId: 1001 }]; onJellyfin = [theShow] }],
      ])("asks which when %s has both and nothing settles it", async (_, shelve) => {
        shelve()
        for (const by of [{}, { title: "Kite" }, { title: "latest episode of Paper Lantern" }]) {
          const found = await about(by)
          expect(found, JSON.stringify(by)).toMatchObject({ found: false, reason: "which_title", note: expect.stringMatching(/both the .* and the .*Ask which they mean/u) })
          expect(titlesOf(found), JSON.stringify(by)).toEqual(["Glass Orchard", "Paper Lantern"])
          expect(JSON.stringify(found), JSON.stringify(by)).not.toMatch(/This is about|media_request\b/u)
          expect(await fixing(by), JSON.stringify(by)).toMatchObject({ result: "which_title", next: "media_diagnose_and_fix" })
        }
        for (const [by, one] of [[{ kind: "movie" }, "Glass Orchard"], [{ title: "Glass Orchard" }, "Glass Orchard"], [{ kind: "series" }, "Paper Lantern"], [{ title: "Paper Lantern" }, "Paper Lantern"], [{ title: "Paper Lantern S01E02" }, "Paper Lantern"]] as const) {
          const found = await about(by)
          expect(found.request?.title ?? titlesOf(found).join(), JSON.stringify(by)).toBe(one)
        }
      })

      it("a repair changes nothing while it isn't settled which is meant", async () => {
        shows = [show(1, "Paper Lantern", 0)]
        onJellyfin = [inJellyfin("f1", "Movie", "Paper Lantern", 1001)]
        for (down of [[], ["radarr"]]) expect(await mod.mediaDiagnoseAndFix({ tmdb_id: 1001, title: "Paper Lantern" }), down.join()).toMatchObject({ result: "which_title" })
        expect(changed).toEqual([])
      })

      it.each([
        ["series", ["sonarr"], {}], ["movie", ["radarr"], {}],
        ["series", ["sonarr"], { kind: "series" }], ["movie", ["radarr"], { kind: "movie" }],
        ["series", ["seerr", "sonarr"], {}], ["movie", ["seerr", "radarr"], {}],
        ["series", ["seerr", "sonarr", "radarr"], { request_id: "404" }],
      ])("a %s in Jellyfin is said to be there with %j down, asked %j", async (kind, silent, by) => {
        onJellyfin = [kind === "series" ? theShow : theFilm]
        down = silent
        const found = await about(by)
        expect(found).toMatchObject({ reason: "in_jellyfin", note: expect.stringContaining("on the shelf in Jellyfin"), diagnosis: { stuck_reason: null, likely_fix: null } })
        expect(found.note).not.toMatch(/only Jellyfin|no request|[Cc]all again/u)
        const names: Record<string, string> = { seerr: "jellyseerr returned 503", sonarr: "sonarr returned 503", radarr: "radarr returned 503" }
        for (const [service, said] of Object.entries(names)) expect(JSON.stringify(found.notes).includes(said), service).toBe(silent.includes(service))
        expect((await fixing(by)).next).toBeNull()
      })

      it("answers the episode with Jellyseerr and Sonarr down", async () => {
        onJellyfin = [theShow]
        down = ["seerr", "sonarr"]
        expect(await about({ title: "Paper Lantern S01E02" })).toMatchObject({ reason: "in_jellyfin", episode_asked: "S01E02 of Paper Lantern is on the shelf." })
      })

      it("an old request id leaves the number to go by, and one that finds a request wins", async () => {
        onJellyfin = [theShow]
        for (down of [[], ["seerr"]]) expect(await about({ request_id: "404" }), down.join()).toMatchObject({ reason: "only_in_jellyfin", library_matches: [{ title: "Paper Lantern" }] })
        down = []
        requests = [{ id: 9, type: "tv", status: 2, media: { tmdbId: 1001 } }]
        expect(await about({ request_id: "9" })).toMatchObject({ found: true, request: { id: "jellyseerr:9" } })
      })

      it("names what one library has when the other can't be read", async () => {
        shows = [show(1, "Paper Lantern", 0)]
        down = ["radarr"]
        expect(await about({})).toMatchObject({ reason: "which_title", library_matches: [{ title: "Paper Lantern" }], note: expect.stringContaining('kind "series"') })
        down = ["radarr", "jellyfin"]
        expect((await about({})).notes).toEqual([expect.stringContaining("library_unavailable"), expect.stringContaining("jellyfin_unavailable")])
        for (const by of [{ kind: "series" }, { title: "Paper Lantern" }]) expect(await about(by), JSON.stringify(by)).toMatchObject({ found: true, request: { title: "Paper Lantern" } })
        // The title fits, so it goes ahead, but a film of that name and number could still be in what wasn't read.
        for (const found of [await about({ title: "Paper Lantern" }), (await fixing({ title: "Paper Lantern" })).before]) {
          expect(JSON.stringify(found.notes)).toMatch(/radarr returned 503/u)
          expect(JSON.stringify(found.notes)).toMatch(/jellyfin_unavailable/u)
        }
      })

      const orchard = (hasFile = false) => ({ ...film(1, "Glass Orchard", hasFile), tmdbId: 1001 })
      const says: Record<string, RegExp> = { sonarr: /sonarr returned 503/u, radarr: /radarr returned 503/u, seerr: /jellyseerr returned 503/u }
      const names = (answer: any, silent: string[], by: string) => { for (const [app, said] of Object.entries(says)) expect(said.test(JSON.stringify(answer)), `${by}: ${app}`).toBe(silent.includes(app)) }

      it.each([[["sonarr"]], [["sonarr", "radarr"]], [["sonarr", "seerr"]]])("an episode asked with a film's number names every app that couldn't be asked (%j)", async (silent) => {
        shows = [show(1, "Paper Lantern", 2)]; onJellyfin = [theFilm]
        down = silent
        for (const title of ["Paper Lantern S01E02", "S01E02", "latest episode of Paper Lantern"]) {
          const found = await about({ title }), fix = await fixing({ title })
          expect(found, title).toMatchObject({ found: false, reason: "which_title" })
          expect(fix, title).toMatchObject({ result: "which_title" })
          names(found, silent, title); names(fix, silent, title)
        }
      })

      it.each([
        ["radarr", "Paper Lantern", "Glass Orchard", () => { onJellyfin = [theShow]; films = [orchard()] }],
        ["sonarr", "Glass Orchard", "Paper Lantern", () => { onJellyfin = [theFilm]; shows = [show(1, "Paper Lantern", 0)] }],
      ])("asks when the title isn't the one in Jellyfin and %s can't be read", async (app, there, title, shelve) => {
        shelve()
        down = [app]
        for (const by of [{ title }, { title: "Kite" }, { title, request_id: "404" }]) {
          const found = await about(by)
          expect(found, JSON.stringify(by)).toMatchObject({ found: false, reason: "which_title", library_matches: [{ title: there }] })
          expect(JSON.stringify(found), JSON.stringify(by)).not.toContain("which the id is for")
          names(found, [app], JSON.stringify(by))
          expect(await fixing(by), JSON.stringify(by)).toMatchObject({ result: "which_title" })
        }
        for (const by of [{}, { title: there }, { kind: app === "radarr" ? "series" : "movie" }]) expect(await about(by), JSON.stringify(by)).toMatchObject({ library_matches: [{ title: there }], note: expect.stringContaining("It's on the shelf") })
      })

      it.each([["radarr", "movie", "Paper Lantern"], ["sonarr", "tv", "Glass Orchard"]])("Jellyseerr having no other title of the number isn't silence, with %s down", async (app, none, title) => {
        shows = app === "radarr" ? [show(1, title, 0)] : []; films = app === "sonarr" ? [orchard()] : []
        const answers = globalThis.fetch
        let silent = false
        vi.stubGlobal("fetch", (url: string, init: any) => url.endsWith(`/${none}/1001`) || (silent && /\/(?:tv|movie)\/1001$/u.test(url) && url.includes("//seerr")) ? Promise.resolve(json({}, 500))
          : /\/\/seerr.*\/(?:tv|movie)\/1001$/u.test(url) ? Promise.resolve(json({ id: 1001, title })) : answers(url, init))
        down = [app]
        for (silent of [false, true]) for (const by of [{}, { title: "Kite" }, { request_id: "404" }]) for (const ask of [about, fixing]) {
          const found = JSON.stringify(await ask(by))
          expect(found, JSON.stringify(by)).toContain("which_title")
          expect(/Jellyseerr couldn't be asked/u.test(found), `${JSON.stringify(by)} ${silent}`).toBe(silent)
        }
      })

      const wanted = (type: "tv" | "movie") => ({ id: type === "tv" ? 9 : 8, type, status: 2, title: type === "tv" ? "Paper Lantern" : "Glass Orchard", media: { tmdbId: 1001 } })
      it.each([
        ["the film requested, the show in Sonarr", () => { requests = [wanted("movie")]; shows = [show(1, "Paper Lantern", 2)] }],
        ["the film requested, the show in Jellyfin", () => { requests = [wanted("movie")]; onJellyfin = [theShow] }],
        ["the show requested, the film in Radarr", () => { requests = [wanted("tv")]; films = [orchard(true)] }],
        ["the show requested, the film in Jellyfin", () => { requests = [wanted("tv")]; onJellyfin = [theFilm] }],
        ["both requested, the show in Sonarr", () => { requests = [wanted("tv"), wanted("movie")]; shows = [show(1, "Paper Lantern", 2)] }],
        ["both requested, neither here", () => { requests = [wanted("tv"), wanted("movie")] }],
        ["the film in Radarr, the show in Jellyfin", () => { films = [orchard(true)]; onJellyfin = [theShow] }],
        ["the show in Sonarr without a file, the film in Radarr", () => { shows = [show(1, "Paper Lantern", 0)]; films = [orchard(true)] }],
      ])("counts what is requested as well as what is here: %s", async (_, set) => {
        set()
        const both = ["Glass Orchard", "Paper Lantern"]
        for (const by of [{}, { title: "Kite" }, { title: "latest episode of Paper Lantern" }]) {
          const said = JSON.stringify(by), found = await about(by), played = await play({ tmdb_id: 1001, ...by })
          expect(found, said).toMatchObject({ found: false, reason: "which_title" })
          expect(titlesOf(found), said).toEqual(both)
          expect(await mod.mediaDiagnoseAndFix({ tmdb_id: 1001, ...by }), said).toMatchObject({ result: "which_title" })
          expect(played, said).toMatchObject({ playable: false, reason: "which_title" })
          expect(played.candidates.map((c: any) => c.title).sort(), said).toEqual(both)
        }
        expect(changed).toEqual([])
        for (const [by, one] of [[{ kind: "movie" }, both[0]], [{ title: both[0] }, both[0]], [{ kind: "series" }, both[1]], [{ title: both[1] }, both[1]], [{ title: "S01E02" }, both[1]]] as const) {
          const said = JSON.stringify(by), found = await about(by), fix = await fixing(by), played = await play({ tmdb_id: 1001, ...by })
          expect(found.request?.title ?? titlesOf(found).join(), said).toBe(one)
          expect(fix.before.request?.title ?? titlesOf(fix.before).join(), said).toBe(one)
          expect(played.title, said).toBe(one)
        }
        for (const { id, title } of requests) expect(await about({ request_id: String(id) }), title).toMatchObject({ found: true, request: { id: `jellyseerr:${id}` } })
      })

      it.each([["sonarr", /whether Sonarr has it too/u, /Radarr/u], ["radarr", /whether Radarr has a film with this number/u, /Sonarr|downloading/u]])("calls only what %s could say unknown", async (app, unknown, known) => {
        onJellyfin = [theShow]
        down = [app]
        const { note } = await about({})
        expect(note).toMatch(unknown)
        expect(note).not.toMatch(known)
      })

      const refused = (type: "tv" | "movie") => ({ ...wanted(type), status: 3 })
      it.each([
        ["movie", "Paper Lantern", "Glass Orchard", (files: boolean) => { shows = [show(1, "Paper Lantern", files ? 2 : 0)] }],
        ["tv", "Glass Orchard", "Paper Lantern", (files: boolean) => { films = [orchard(files)] }],
      ] as const)("a declined request doesn't make the number two titles (%s)", async (type, here, declined, shelve) => {
        for (const files of [true, false]) {
          shelve(files); requests = [refused(type)]
          for (const by of [{}, { title: here }]) {
            const said = `${JSON.stringify(by)} ${files}`, played = await play({ tmdb_id: 1001, ...by }), found = await about(by), fix = await fixing(by)
            expect(played, said).toMatchObject({ playable: files, title: here })
            expect(found.request?.title ?? titlesOf(found).join(), said).toBe(here)
            expect(fix.before.request?.title ?? titlesOf(fix.before).join(), said).toBe(here)
            for (const answer of [played, found, fix]) expect(JSON.stringify(answer), said).not.toContain(declined)
          }
          for (const by of [{ title: declined }, { kind: type === "tv" ? "series" : "movie" }, { request_id: String(refused(type).id) }]) {
            expect(await about(by), JSON.stringify(by)).toMatchObject({ found: true, request: { title: declined, jellyseerr_status: "declined" } })
            expect(JSON.stringify(await play({ tmdb_id: 1001, ...by })), JSON.stringify(by)).toContain(declined)
          }
          requests = [wanted(type)]
          for (const answer of [await play({ tmdb_id: 1001 }), await about({})]) expect(answer).toMatchObject({ reason: "which_title" })
        }
      })

      it("a live request counts beside a declined one of the other kind", async () => {
        requests = [refused("movie"), wanted("tv")]
        expect(await about({})).toMatchObject({ found: true, request: { title: "Paper Lantern" } })
        expect(await play({ tmdb_id: 1001 })).toMatchObject({ playable: false, title: "Paper Lantern" })
        expect(await about({ title: "Glass Orchard" })).toMatchObject({ found: true, request: { title: "Glass Orchard" } })
        requests = [wanted("movie"), refused("tv")]
        expect(await about({ title: "Paper Lantern" })).toMatchObject({ found: true, request: { title: "Paper Lantern" } })
      })

      it("doesn't say whose number it is with Jellyfin or the other library unread, when the title isn't the one found", async () => {
        requests = [wanted("tv")]; shows = [show(1, "Paper Lantern", 0)]
        down = ["jellyfin"]
        for (const answer of [await about({ title: "Glass Orchard" }), (await fixing({ title: "Glass Orchard" })), await play({ tmdb_id: 1001, title: "Glass Orchard" })]) {
          const said = JSON.stringify(answer)
          expect(said).toContain("which_title")
          expect(said).toContain("jellyfin_unavailable")
          expect(said).not.toContain("which the id is for")
        }
        requests = [wanted("movie")]
        down = ["sonarr"]
        const played = await play({ tmdb_id: 1001, title: "Paper Lantern" })
        expect(played).toMatchObject({ reason: "which_title", candidates: [{ title: "Glass Orchard" }] })
        names(played, down, "play")
        requests = [wanted("tv")]
        down = ["jellyfin"]
        for (const by of [{}, { title: "Paper Lantern" }, { kind: "series" }]) expect(await about(by), JSON.stringify(by)).toMatchObject({ found: true, request: { title: "Paper Lantern" } })
      })

      it("a request Jellyseerr can't open but still lists is the one its id names", async () => {
        const answers = globalThis.fetch
        vi.stubGlobal("fetch", (url: string, init: any) => /\/request\/9$/u.test(url) ? Promise.resolve(json({}, 503)) : answers(url, init))
        films = [orchard(true)]
        for (requests of [[wanted("tv")], [wanted("tv"), wanted("movie")]]) for (const ask of [about, fixing, (by: object) => play({ tmdb_id: 1001, ...by })]) {
          const answer: any = await ask({ request_id: "9" })
          expect((answer.before ?? answer).request?.title ?? answer.title, JSON.stringify(answer)).toBe("Paper Lantern")
        }
      })

      it("a name Jellyseerr knows it by settles the number in all three", async () => {
        shows = [show(1, "Paper Lantern", 2)]; films = [orchard(true)]
        const answers = globalThis.fetch
        vi.stubGlobal("fetch", (url: string, init: any) => url.endsWith("/tv/1001") ? Promise.resolve(json({ id: 1001, name: "Paper Lantern", originalName: "Papierlaterne" })) : answers(url, init))
        const by = { title: "Papierlaterne" }, found = await about(by), fix = await fixing(by)
        expect(found.request?.title ?? titlesOf(found).join()).toBe("Paper Lantern")
        expect(fix.before.request?.title ?? titlesOf(fix.before).join()).toBe("Paper Lantern")
        expect(await play({ tmdb_id: 1001, ...by })).toMatchObject({ playable: true, title: "Paper Lantern" })
        expect(await play({ tmdb_id: 1001, title: "Kite" })).toMatchObject({ reason: "which_title" })
      })

      const lantern = { type: "tv", title: "Paper Lantern", releaseDate: "2019-03-01" } as const, glass = { type: "movie", title: "Glass Orchard", releaseDate: "2015-03-01" } as const
      const all = { status: about, fix: (by: object) => mod.mediaDiagnoseAndFix({ tmdb_id: 1001, ...by, action: "rescan" }), play: (by: object) => play({ tmdb_id: 1001, ...by }) }
      const nameIn = (answer: any) => { const said = answer.before ?? answer; return answer.title ?? said.request?.title ?? titlesOf(said).join() }
      const asksWith = (answer: any, apps: string[], said: string) => {
        const text = JSON.stringify(answer)
        expect(text, said).toContain("which_title")
        expect(text, said).not.toContain("which the id is for")
        for (const app of apps) expect(text, said).toMatch({ sonarr: /Sonarr|sonarr/u, radarr: /Radarr|radarr/u, jellyfin: /jellyfin_unavailable/u, seerr: /requests_unavailable/u }[app]!)
      }

      it.each([[glass, lantern, 2], [glass, lantern, 3], [lantern, glass, 2], [lantern, glass, 3]] as const)("a title given with its year is the one it is without it, requested or declined ($title, %#)", async (theirs, other, status) => {
        const year = theirs.releaseDate.slice(0, 4)
        for (down of [[], ["jellyfin"], [other.type === "tv" ? "sonarr" : "radarr"]]) {
          shows = other.type === "tv" && status === 3 ? [show(1, "Paper Lantern", 2)] : []; films = other.type === "movie" && status === 3 ? [orchard(true)] : []
          requests = [{ ...wanted(theirs.type), ...theirs, status }]
          for (const [tool, ask] of Object.entries(all)) for (const title of [theirs.title, `${theirs.title} ${year}`, `${theirs.title} (${year})`]) {
            const answer: any = await ask({ title }), said = `${tool} ${title} ${status} ${down}`
            expect(JSON.stringify(answer), said).not.toContain("which_title")
            expect(nameIn(answer), said).toBe(theirs.title)
          }
        }
        down = []; shows = [show(1, "Paper Lantern", 2)]; films = [orchard(true)]
        requests = [{ ...wanted(theirs.type), ...theirs, status }]
        for (const [tool, ask] of Object.entries(all)) asksWith(await ask({ title: `${theirs.title} 1950` }), [], tool)
      })

      it.each([
        [glass, "radarr", "Paper Lantern", () => { shows = [show(1, "Paper Lantern", 0)] }],
        [lantern, "sonarr", "Glass Orchard", () => { films = [orchard(false)] }],
      ] as const)("a declined request makes nobody surer while the other library is unread ($title)", async (declined, app, here, shelve) => {
        shelve(); requests = [{ ...wanted(declined.type), ...declined, status: 3 }]
        down = [app]
        for (const tool of ["status", "fix"] as const) asksWith(await all[tool]({}), down, tool)
        for (const [tool, ask] of Object.entries(all)) asksWith(await ask({ title: "Kite" }), down, tool)
        expect(changed).toEqual([])
        expect(JSON.stringify(await all.play({}))).toMatch(app === "radarr" ? /Radarr|radarr/u : /Sonarr|sonarr/u)
        for (const by of [{ title: here }, { kind: declined.type === "tv" ? "movie" : "series" }]) for (const tool of ["status", "play"] as const) expect(nameIn(await all[tool](by)), `${tool} ${JSON.stringify(by)}`).toBe(here)
        down = ["jellyfin"]
        for (const [tool, ask] of Object.entries(all)) asksWith(await ask({ title: "Kite" }), down, tool)
        down = []
        for (const [tool, ask] of Object.entries({ ...all, fix: fixing })) expect(nameIn(await ask({})), tool).toBe(here)
      })

      it.each([[glass, "sonarr", "Paper Lantern"], [lantern, "radarr", "Glass Orchard"]] as const)("doesn't say the number is a declined title's while the library of the one named is unread ($title)", async (declined, app, named) => {
        requests = [{ ...wanted(declined.type), ...declined, status: 3 }]
        down = [app]
        for (const [tool, ask] of Object.entries(all)) {
          asksWith(await ask({ title: named }), down, tool)
          expect(nameIn(await ask({ title: declined.title })), tool).toBe(declined.title)
        }
        expect(changed).toEqual([])
      })

      // Each kind with its own request, in its own library, and the library the other one would be in.
      const sides = [
        { mine: glass, other: lantern, own: "radarr", theirs: "sonarr", shelve: () => { films = [orchard(false)] }, shelveOther: () => { shows = [show(1, "Paper Lantern", 0)] } },
        { mine: lantern, other: glass, own: "sonarr", theirs: "radarr", shelve: () => { shows = [show(1, "Paper Lantern", 0)] }, shelveOther: () => { films = [orchard(false)] } },
      ]
      const requestOf = (x: typeof glass | typeof lantern, status: number, linked = false) => ({ ...wanted(x.type), ...x, status, media: { tmdbId: 1001, ...(linked ? { externalServiceId: 1 } : {}) } })

      it.each(sides)("a declined request for what its own library has settles nothing while the other is unread ($own)", async ({ mine, other, theirs, shelve, shelveOther }) => {
        shelve(); shelveOther()
        for (requests of [[], [requestOf(mine, 3, true)], [requestOf(mine, 3)], [requestOf(mine, 3, true), requestOf(other, 3, true)]]) {
          down = [theirs]
          for (const tool of ["status", "fix"] as const) asksWith(await all[tool]({}), down, `${tool} ${JSON.stringify(requests)}`)
          for (const by of [{ title: mine.title }, { kind: mine.type === "tv" ? "series" : "movie" }]) expect(nameIn(await about(by)), JSON.stringify(by)).toBe(mine.title)
        }
        expect(changed).toEqual([])
        films = []; shows = []; requests = [requestOf(mine, 3)]
        for (const tool of ["status", "fix"] as const) asksWith(await all[tool]({}), down, `${tool}, on no shelf`)
        shelve(); down = []
        expect(nameIn(await about({}))).toBe(mine.title)
      })

      it.each(sides)("a declined request hides no library that couldn't be read ($own)", async ({ mine, other, own, shelve, shelveOther }) => {
        const unreadIn = (answer: any) => Object.entries({ sonarr: /Sonarr|sonarr/u, radarr: /Radarr|radarr/u, jellyfin: /jellyfin_unavailable/u }).filter(([, said]) => (answer.notes ?? answer.before?.notes ?? []).some((n: string) => said.test(n))).map(([app]) => app)
        const inJelly = { [glass.title]: theFilm, [lantern.title]: theShow }
        const worlds: [string, () => void, object[], string][] = [
          ["approved beside declined", () => { shelve() }, [requestOf(other, 2)], own],
          ["the declined one only in Jellyfin", () => { shelveOther(); onJellyfin = [inJelly[mine.title]] }, [], "jellyfin"],
          ["both declined", () => { onJellyfin = [inJelly[other.title]] }, [requestOf(other, 3)], own],
        ]
        for (const [world, shelveIt, rest, app] of worlds) {
          films = []; shows = []; onJellyfin = []; shelveIt(); down = [app]
          for (const [tool, ask] of [["status", about], ["fix", fixing]] as const) {
            requests = [...rest, requestOf(mine, 3)]
            expect(unreadIn(await ask({})), `${tool}: ${world}`).toContain(app)
          }
        }
      })

      it.each([[glass, "movie", "2016", false], [glass, "movie", "2016", true], [lantern, "series", "2020", false], [lantern, "series", "2020", true]] as const)("the year the shelf gives it and the one Jellyseerr gives it both fit ($title, %#)", async (mine, kind, shelfs, linked) => {
        films = kind === "movie" ? [{ ...orchard(false), year: Number(shelfs) }] : []; shows = kind === "series" ? [show(1, "Paper Lantern", 0, { year: Number(shelfs) })] : []
        requests = [requestOf(mine, 2, linked)]
        for (const [tool, ask] of Object.entries({ ...all, fix: fixing })) for (const by of [{}, { kind }]) {
          for (const year of [shelfs, mine.releaseDate.slice(0, 4)]) {
            const answer = await ask({ ...by, title: `${mine.title} ${year}` }), said = `${tool} ${year} ${JSON.stringify(by)}`
            expect(JSON.stringify(answer), said).not.toMatch(/which the id is for|which_title/u)
            expect(nameIn(answer), said).toBe(mine.title)
          }
          expect(JSON.stringify(await ask({ ...by, title: `${mine.title} 1950` })), `${tool} 1950`).toMatch(/which the id is for|which_title/u)
        }
        const repair = await mod.mediaDiagnoseAndFix({ tmdb_id: 1001, title: `${mine.title} 1950`, action: "rescan" })
        expect(repair).toMatchObject({ result: "which_title" })
        expect(changed).toEqual([])
      })

      it.each([glass, lantern])("a title with its year fits a request that can't be opened ($title)", async (mine) => {
        requests = [requestOf(mine, 2)]
        const answers = globalThis.fetch, { id } = requests[0]
        vi.stubGlobal("fetch", (url: string, init: any) => url.endsWith(`/request/${id}`) ? Promise.resolve(json({}, 503)) : answers(url, init))
        for (const [tool, ask] of Object.entries(all)) {
          const by = { request_id: String(id), title: mine.title }, plain = await ask(by), dated = await ask({ ...by, title: `${mine.title} ${mine.releaseDate.slice(0, 4)}` })
          expect(JSON.stringify(dated), tool).not.toMatch(/which the id is for|which_title/u)
          expect([nameIn(dated), (dated as any).result, (dated as any).reason], tool).toEqual([nameIn(plain), (plain as any).result, (plain as any).reason])
        }
      })

      it("asks which when both were declined and nothing settles it", async () => {
        requests = [{ ...wanted("tv"), ...lantern, status: 3 }, { ...wanted("movie"), ...glass, status: 3 }]
        for (const [tool, ask] of Object.entries(all)) {
          for (const by of [{}, { title: "Kite" }]) asksWith(await ask(by), [], tool)
          for (const { title } of requests) expect(nameIn(await ask({ title })), tool).toBe(title)
        }
      })

      it("playing says Jellyseerr couldn't be asked only when its names could have settled it", async () => {
        for (const app of ["sonarr", "jellyfin"]) {
          films = [orchard(true)]; down = ["seerr", app]
          for (const title of ["Paper Lantern", "Kite"]) asksWith(await all.play({ title }), down, `${title} ${app}`)
        }
        shows = [show(1, "Paper Lantern", 2)]; down = ["seerr"]
        asksWith(await all.play({ title: "Papierlaterne" }), down, "both here")
        const alone = await all.play({})
        asksWith(alone, [], "number alone")
        expect(JSON.stringify(alone)).not.toContain("requests_unavailable")
      })

      it("playing names every library that couldn't be read, and still plays", async () => {
        onJellyfin = [theFilm]
        down = ["sonarr", "radarr"]
        const played = await play({ tmdb_id: 1001 })
        expect(played).toMatchObject({ playable: true, title: "Glass Orchard" })
        names(played, down, "play")
      })
    })

    describe("a title Jellyseerr answered about, though a similar one's details failed (#351)", () => {
      // Paper Lantern Tales was requested, and its details fail. Paper Lantern is the one asked about.
      let refuses: (path: string) => boolean, refusal: number | "hang" = 500, own: any, more: Record<string, any> = {}
      const requested = (id: number, tmdbId: number) => ({ mediaInfo: { tmdbId, status: 2, requests: [{ id, status: 2 }] } })
      const silence = /requests_unavailable|couldn't be asked/u, offersIt = /never_requested|Submit it with|nobody has requested/u
      const others = (path: string) => path === "/tv/1002"
      const words = ["Paper Lantern", "Paper Lantern S01E02", "latest episode of Paper Lantern"]
      beforeEach(() => {
        shows = []; films = []; refuses = others; refusal = 500; own = {}; more = {}
        const answers = globalThis.fetch
        vi.stubGlobal("fetch", (url: string, init: any) => {
          const { host, pathname, searchParams } = new URL(url), path = pathname.replace("/api/v1", "")
          if (host !== "seerr") return answers(url, init)
          if (refuses(path)) return refusal === "hang" ? Promise.reject(new DOMException("late", "TimeoutError")) : Promise.resolve(json({}, refusal))
          const known: Record<string, any> = { "/tv/1002": { name: "Paper Lantern Tales", ...requested(8, 1002) }, "/tv/1001": { name: "Paper Lantern", ...own }, ...more }
          if (path !== "/search") return Promise.resolve(known[path] ? json(known[path]) : json({}, path.startsWith("/request/") ? 404 : 500))
          const asked = searchParams.get("query")!.toLowerCase()
          return Promise.resolve(json({ results: Object.entries(known).filter(([, x]) => (x.name ?? x.title).toLowerCase().split(" ").some((w: string) => asked.includes(w))).map(([p, x]) => ({ id: Number(p.split("/")[2]), mediaType: p.split("/")[1], ...x })) }))
        })
      })
      const shelve = (where: string) => {
        if (where === "jellyfin") onJellyfin = [inJellyfin("j1", "Series", "Paper Lantern", 1001, 2)]
        if (where === "arr") shows = [show(1, "Paper Lantern", 2)]
      }

      it.each(["arr", "jellyfin", "nowhere"])("says nobody requested it (%s)", async (where) => {
        shelve(where)
        for (refusal of [500, 503]) for (own of [{}, { mediaInfo: { status: 5, requests: [] } }]) for (const title of words) {
          const by = `${title} ${refusal} ${JSON.stringify(own)}`, found = await mod.mediaRequestStatus({ title })
          if (where === "arr") expect(found, by).toMatchObject({ found: true, request: { title: "Paper Lantern", jellyseerr_status: "never_requested" } })
          else expect(found, by).toMatchObject({ found: false, reason: where === "jellyfin" && title !== "Paper Lantern" ? "only_in_jellyfin" : "no_matching_request" })
          for (const answer of [found, await mod.mediaDiagnoseAndFix({ title, action: "report_only" }), await play({ title })]) expect(JSON.stringify(answer), by).not.toMatch(silence)
        }
      })

      it.each(["arr", "jellyfin", "nowhere"])("still finds its own request (%s)", async (where) => {
        shelve(where)
        own = requested(9, 1001)
        for (refusal of [500, 503]) for (const title of words) {
          const found = await mod.mediaRequestStatus({ title })
          expect(found, `${title} ${refusal}`).toMatchObject({ found: true, request: { id: "jellyseerr:9", tmdb_id: 1001 } })
          expect(JSON.stringify(found), `${title} ${refusal}`).not.toMatch(silence)
          expect(JSON.stringify(await play({ title })), `${title} ${refusal}`).not.toMatch(offersIt)
        }
      })

      it.each(["arr", "jellyfin", "nowhere"])("still says Jellyseerr couldn't be asked when the search or its own details fail (%s)", async (where) => {
        shelve(where)
        own = requested(9, 1001)
        const outages: ((path: string) => boolean)[] = [(path) => path === "/search", (path) => path === "/tv/1001", (path) => path.startsWith("/tv/"), () => true]
        for (refusal of [500, 503]) for (const [i, outage] of outages.entries()) for (const title of words) {
          refuses = outage
          const found = JSON.stringify(await mod.mediaRequestStatus({ title }))
          expect(found, `${title} ${refusal} ${i}`).toMatch(silence)
          expect(found, `${title} ${refusal} ${i}`).not.toMatch(offersIt)
          expect(JSON.stringify(await play({ title })), `${title} ${refusal} ${i}`).not.toMatch(offersIt)
        }
      })

      it.each(["arr", "jellyfin", "nowhere"])("a similar title that hangs doesn't hide it either (%s)", async (where) => {
        shelve(where)
        refusal = "hang"
        own = { mediaInfo: { status: 5, requests: [] } }
        expect(JSON.stringify(await mod.mediaRequestStatus({ title: "Paper Lantern" }))).not.toMatch(silence)
        own = requested(9, 1001)
        // Nowhere on the shelf, a show named with an episode takes another search, and after a hang nothing more is asked.
        for (const title of where === "nowhere" ? ["Paper Lantern"] : words) expect(await mod.mediaRequestStatus({ title }), title).toMatchObject({ found: true, request: { id: "jellyseerr:9" } })
      })

      it("still offers the similar title when the one named is nowhere", async () => {
        for (refusal of [500, 503, "hang"] as const) for (const title of refusal === "hang" ? words.slice(0, 1) : words) {
          const by = `${title} ${refusal}`, tales = expect.objectContaining({ title: "Paper Lantern Tales", tmdb_id: 1002, request_state: "unknown" })
          const found = await mod.mediaRequestStatus({ title }), fix = await mod.mediaDiagnoseAndFix({ title, action: "report_only" }), played = await play({ title })
          expect(found, by).toMatchObject({ found: false, reason: "no_matching_request", library_matches: [tales] })
          expect(fix, by).toMatchObject({ result: "no_such_request", next: "media_diagnose_and_fix" })
          expect(played, by).toMatchObject({ reason: "which_title" })
          // The show they named may be offered beside it, as one the library doesn't have.
          expect(played.candidates[0], by).toEqual(tales)
          for (const other of played.candidates.slice(1)) expect(other, by).toMatchObject({ tmdb_id: 1001, match: "exact", source: "jellyseerr_search" })
          for (const answer of [found, fix, played]) {
            expect(JSON.stringify(answer), by).not.toMatch(silence)
            expect(JSON.stringify(answer), by).not.toMatch(offersIt)
          }
        }
      })

      it("says it couldn't be asked when a later search fails, for that one may list the requested one", async () => {
        const answers = globalThis.fetch, newer = { id: 2024, mediaType: "tv", name: "Paper Lantern", firstAirDate: "2024-01-01", ...requested(9, 2024) }
        let failing = true
        vi.stubGlobal("fetch", async (url: string, init: any) => {
          const { host, pathname, searchParams } = new URL(url)
          if (host === "seerr" && pathname.endsWith("/tv/2024")) return json(newer)
          if (host !== "seerr" || searchParams.get("query") !== "Paper Lantern") return answers(url, init)
          return failing ? json({}, 503) : json({ results: [newer, ...(await (await answers(url, init)).json()).results] })
        })
        for (refusal of [500, 503, "hang"] as const) for (const title of [...words.slice(1), "Paper Lantern season 1"]) {
          // Jellyseerr is still there after one hung question, so it is asked again (#450): when that answers, every tool finds the request.
          for (failing of refusal === "hang" ? [false, true] : [true]) for (const [tool, answer] of Object.entries({ status: await mod.mediaRequestStatus({ title }), fix: await mod.mediaDiagnoseAndFix({ title, action: "report_only" }), play: await play({ title }) }) as [string, any][]) {
            const by = `${tool} ${title} ${refusal} ${failing}`
            if (failing) expect(JSON.stringify(answer), by).toMatch(silence)
            else expect(answer, by).toMatchObject(tool === "status" ? { found: true, request: { id: "jellyseerr:9", tmdb_id: 2024 } } : tool === "fix" ? { before: { found: true, request: { id: "jellyseerr:9" } } } : { tmdb_id: 2024, next: "media_diagnose_and_fix" })
            expect(JSON.stringify(answer), by).not.toMatch(offersIt)
            expect(answer.next, by).not.toBe("media_request")
          }
        }
      })

      it("with nothing else to offer, playing doesn't lead to requesting what may be requested already", async () => {
        refuses = () => true
        for (refusal of [500, 503]) expect(await play({ title: "Paper Lantern" }), String(refusal)).toMatchObject({ reason: "not_on_shelf", next: null, diagnosis: { stuck_reason: "requests_unavailable" } })
      })

      // The other one of that name was requested, and only its details fail.
      const unsure = async (title: string, by: string) => {
        const found = await mod.mediaRequestStatus({ title }), fix = await mod.mediaDiagnoseAndFix({ title, action: "report_only" })
        for (const answer of [found, fix]) {
          expect(JSON.stringify(answer), by).toMatch(silence)
          expect(JSON.stringify(answer), by).not.toMatch(offersIt)
        }
        expect(fix.next, by).not.toBe("media_request")
        expect(JSON.stringify(await play({ title })), by).not.toMatch(offersIt)
      }

      it("a failed lookup of the very title and year isn't answered by the shelf's one from a year before", async () => {
        for (const kind of ["movie", "tv"]) for (const where of ["arr", "jellyfin"]) for (refusal of [500, 503, "hang"] as const) for (const title of ["Paper Lantern (2024)", "Paper Lantern 2024"]) {
          const isFilm = kind === "movie", names = (year: number) => isFilm ? { title: "Paper Lantern", releaseDate: `${year}-01-01` } : { name: "Paper Lantern", firstAirDate: `${year}-01-01` }
          more = { "/tv/1001": { name: "Quiet Plank" }, [`/${kind}/2023`]: names(2023), [`/${kind}/2024`]: { ...names(2024), ...requested(9, 2024) } }
          refuses = (path) => path === `/${kind}/2024`
          shows = where === "arr" && !isFilm ? [{ ...show(1, "Paper Lantern", 2), tmdbId: 2023, year: 2023 }] : []
          films = where === "arr" && isFilm ? [{ ...film(1, "Paper Lantern", false), tmdbId: 2023, year: 2023 }] : []
          onJellyfin = where === "jellyfin" ? [{ ...inJellyfin("j1", isFilm ? "Movie" : "Series", "Paper Lantern", 2023, 2), ProductionYear: 2023 }] : []
          await unsure(title, `${kind} ${where} ${refusal} ${title}`)
        }
      })

      it("with two shows of one name, one doesn't answer for the other", async () => {
        more = { "/tv/1001": { name: "Paper Lantern", firstAirDate: "2010-01-01", mediaInfo: { status: 5, requests: [] } }, "/tv/2024": { name: "Paper Lantern", firstAirDate: "2024-01-01", ...requested(9, 2024) } }
        refuses = (path) => path === "/tv/2024"
        for (const where of ["nowhere", "arr", "jellyfin"]) for (refusal of [500, 503]) for (const title of words) {
          shows = []; onJellyfin = []
          shelve(where)
          await unsure(title, `${where} ${refusal} ${title}`)
        }
      })

      it("a number written another way is the same name, so one doesn't answer for the other", async () => {
        more = { "/tv/1001": { name: "Paper Lantern 2" }, "/tv/1002": { name: "Quiet Plank" }, "/tv/2024": { name: "Paper Lantern II", ...requested(9, 2024) } }
        refuses = (path) => path === "/tv/2024"
        for (refusal of [500, 503, "hang"] as const) for (const title of ["Paper Lantern 2", "Paper Lantern 2 S01E02"]) await unsure(title, `${title} ${refusal}`)
      })

      it.each([["my Paper Lantern 2", "Paper Lantern II"], ["Paper Lantern 2 movie", "Paper Lantern II"], ["Paper Lantern 2", "Paper Lantern II (2024)"]])("%s may be %s, so another film doesn't answer for it", async (title, name) => {
        more = { "/movie/3001": { title: "Paper Lantern 2" }, "/movie/3002": { title: name, ...requested(9, 3002) } }
        refuses = (path) => path === "/movie/3002"
        for (films of [[], [film(1, "Paper Lantern 2", false)]]) for (refusal of [500, 503]) await unsure(title, `${title} ${refusal} ${films.length}`)
      })

      it("asks about the shelf's film by its number when Jellyseerr has it under another name", async () => {
        films = [film(2, "Paper Lantern", false)]
        more = { "/tv/1001": { name: "Quiet Plank" }, "/tv/1002": { name: "Quiet Plank" }, "/movie/3002": { title: "Paper Lantern: Dawn", ...requested(9, 3002) }, "/movie/3003": { title: "Paper Lantern", ...requested(10, 3003) } }
        expect(await mod.mediaRequestStatus({ title: "Paper Lantern" })).toMatchObject({ found: true, request: { id: "jellyseerr:9", tmdb_id: 3002 } })
        refuses = (path) => path === "/movie/3002"
        for (refusal of [500, 503, "hang"] as const) await unsure("Paper Lantern", String(refusal))
      })

      it("a show Sonarr has no number for isn't called never requested, whether or not a lookup failed", async () => {
        shows = [show(52, "Paper Lantern", 0, { tmdbId: 0 })]
        more = { "/tv/1001": { name: "Paper Lantern: Dawn", ...requested(9, 1001) }, "/tv/1002": { name: "Paper Lantern", ...requested(10, 1002) } }
        for (refuses of [() => false, (path: string) => path === "/tv/1001"]) await unsure("Paper Lantern", String(refuses))
      })

      it("two of one name on the shelf aren't settled by a third's request when one's own lookup failed", async () => {
        shows = [show(4, "Paper Lantern", 0)]; films = [film(2, "Paper Lantern", false)]
        more = { "/tv/1001": { name: "Quiet Plank" }, "/tv/1002": { name: "Quiet Plank" }, "/movie/3002": { title: "Paper Lantern: Dawn", ...requested(9, 3002) }, "/movie/3003": { title: "Paper Lantern", ...requested(10, 3003) } }
        refuses = (path) => path === "/movie/3002"
        for (refusal of [500, 503]) await unsure("Paper Lantern", String(refusal))
      })

      it("a similar title's request doesn't answer for the one named when that one's lookup failed", async () => {
        shows = [show(1, "Paper Lantern 2 Tales", 2)]
        // Its search lists the one named first, so that lookup fails before the other's request is found.
        more = { "/tv/1002": { name: "Paper Lantern II", ...requested(10, 1002) }, "/tv/1001": { name: "Paper Lantern 2 Tales", ...requested(9, 1001) } }
        refusal = 503
        for (const answer of [await mod.mediaRequestStatus({ title: "Paper Lantern 2" }), await play({ title: "Paper Lantern 2" })]) expect(JSON.stringify(answer)).toMatch(silence)
      })

      it("says so too when Jellyfin can't be read, or the title given is only close", async () => {
        shelve("arr")
        const close = JSON.stringify(await mod.mediaRequestStatus({ title: "Paper Lantrn" }))
        expect(close).toMatch(silence)
        expect(close).not.toMatch(offersIt)
        shows = []
        down = ["jellyfin"]
        const found = JSON.stringify(await mod.mediaRequestStatus({ title: "Paper Lantern" }))
        expect(found).toMatch(silence)
        expect(found).not.toMatch(offersIt)
      })
    })

    describe("a number Jellyseerr answered for, though another question failed (#343)", () => {
      // As Jellyseerr does: 500 for a number TMDB doesn't have as that kind. `refuses` is what else fails.
      let refuses: (path: string) => boolean, refusal = 500
      const known: Record<string, any> = { "/tv/1001": { name: "Paper Lantern" }, "/movie/3001": { title: "Glass Orchard" } }
      beforeEach(() => {
        shows = []; films = []; refuses = () => false; refusal = 500
        const answers = globalThis.fetch
        vi.stubGlobal("fetch", (url: string, init: any) => {
          const { host, pathname } = new URL(url), path = pathname.replace("/api/v1", "")
          if (host !== "seerr") return answers(url, init)
          if (refuses(path)) return Promise.resolve(json({}, refusal))
          if (!/^\/(tv|movie)\//u.test(path) || requests.some((r) => path === `/${r.type}/${r.media.tmdbId}`)) return answers(url, init)
          return Promise.resolve(known[path] ? json(known[path]) : json({}, 500))
        })
      })
      const titles: [string, string, number][] = [["series", "Paper Lantern", 1001], ["movie", "Glass Orchard", 3001]]
      const shelve = (where: string) => {
        if (where === "jellyfin") onJellyfin = [inJellyfin("j1", "Series", "Paper Lantern", 1001, 2), inJellyfin("f1", "Movie", "Glass Orchard", 3001)]
        if (where === "arr") { shows = [show(1, "Paper Lantern", 2)]; films = [film(1, "Glass Orchard", false)] }
      }
      const silence = /requests_unavailable|couldn't be asked/u

      it.each(titles)("says nobody requested a %s only Jellyfin has, with or without its kind", async (kind, title, tmdb_id) => {
        shelve("jellyfin")
        for (const by of [{}, { title }, { title: "Kite" }, { kind }, { kind, title }]) {
          const found = await mod.mediaRequestStatus({ tmdb_id, ...by }), said = JSON.stringify(by)
          expect(found, said).toMatchObject({ reason: "only_in_jellyfin", library_matches: [{ kind, title }], note: expect.stringContaining("there is no request") })
          expect(JSON.stringify(found), said).not.toMatch(silence)
          expect(await mod.mediaDiagnoseAndFix({ tmdb_id, ...by, action: "report_only" }), said).toMatchObject({ result: "no_such_request", next: null })
        }
      })

      it.each(titles)("says nobody requested a %s that is in Sonarr or Radarr", async (kind, title, tmdb_id) => {
        shelve("arr")
        for (const by of [{}, { title }, { kind }]) {
          const found = await mod.mediaRequestStatus({ tmdb_id, ...by })
          expect(found, JSON.stringify(by)).toMatchObject({ found: true, request: { kind, title, jellyseerr_status: "never_requested" } })
          expect(JSON.stringify(found)).not.toMatch(silence)
        }
      })

      it.each(titles)("says nobody requested a %s that is nowhere yet, and what it is", async (kind, title, tmdb_id) => {
        const found = await mod.mediaRequestStatus({ tmdb_id })
        expect(found).toMatchObject({ found: false, reason: "no_matching_request", notes: [`Jellyseerr has this number as the ${kind === "series" ? "show" : "film"} "${title}", and nobody has requested it.`], diagnosis: { stuck_reason: "never_requested", likely_fix: "Submit it with media_request." } })
        expect(await mod.mediaDiagnoseAndFix({ tmdb_id })).toMatchObject({ result: "no_such_request", next: "media_request" })
        expect(JSON.stringify(await play({ tmdb_id }))).not.toMatch(silence)
      })

      it.each(["jellyfin", "arr", "nowhere"])("with only the search failing, the number's own answer counts (%s)", async (where) => {
        shelve(where)
        refuses = (path) => path === "/search"
        for (const [kind, title, tmdb_id] of titles) for (const by of [{ kind, title }, { title }]) {
          const found = await mod.mediaRequestStatus({ tmdb_id, ...by })
          expect(JSON.stringify(found), `${title} ${JSON.stringify(by)}`).not.toMatch(silence)
          expect(found.reason ?? found.request.jellyseerr_status).toBe({ jellyfin: "only_in_jellyfin", arr: "never_requested", nowhere: "no_matching_request" }[where])
        }
      })

      it.each(["jellyfin", "arr", "nowhere"])("still says Jellyseerr couldn't be asked when it didn't answer for the title (%s)", async (where) => {
        shelve(where)
        const outages: ((path: string) => boolean)[] = [() => true, (path) => path === "/tv/1001" || path === "/movie/3001"]
        for (const outage of outages) for (const [kind, title, tmdb_id] of titles) for (const by of [{}, { title }, { kind }]) {
          refuses = outage
          expect(JSON.stringify(await mod.mediaRequestStatus({ tmdb_id, ...by })), `${title} ${JSON.stringify(by)}`).toMatch(silence)
        }
      })

      it.each(["jellyfin", "arr", "nowhere"])("a film's number with an episode is no silence when Jellyseerr answered for the film (%s)", async (where) => {
        shelve(where)
        known["/movie/3001"] = { title: "Glass Orchard: The Return", originalTitle: "Le Verger" }
        if (where === "jellyfin") onJellyfin[1].Name = "Glass Orchard: The Return"
        if (where === "arr") films[0].title = "Glass Orchard: The Return"
        try {
          for (const requested of [false, true]) {
            requests = requested ? [{ id: 7, type: "movie", status: 2, title: "Glass Orchard: The Return", media: { tmdbId: 3001, externalServiceId: 1 } }] : []
            for (const title of ["Glass Orchard: The Return S01E02", "Glass Orchard S01E02", "Glas Orchard S01E02", "The Return S01E02", "Le Verger S01E02", "Paper Lantern S01E02", "S01E02", "latest episode"]) {
              refuses = () => false; refusal = 500
              for (const answer of [await mod.mediaRequestStatus({ tmdb_id: 3001, title }), await play({ tmdb_id: 3001, title })]) expect(JSON.stringify(answer), title).not.toMatch(silence)
            }
            for (refusal of [500, 503]) {
              refuses = (path) => path === "/movie/3001"
              const by = { tmdb_id: 3001, title: "Glass Orchard: The Return S01E02" }
              for (const answer of [await mod.mediaRequestStatus(by), await play(by)]) expect(JSON.stringify(answer), `${refusal}`).toMatch(silence)
            }
          }
        } finally { known["/movie/3001"] = { title: "Glass Orchard" } }
      })

      it("somebody who named an episode isn't told to request the film with that number", async () => {
        shelve("nowhere")
        requests = []; refuses = () => false; refusal = 500
        for (const title of ["Paper Lantern S01E02", "Glass Orchard S01E02", "S01E02"]) for (const kind of [undefined, "movie"]) {
          const by = { tmdb_id: 3001, title, ...(kind ? { kind } : {}) }, status = await mod.mediaRequestStatus(by), played = await play(by), fixed = await mod.mediaDiagnoseAndFix({ ...by, action: "rescan" })
          expect(status, title).toMatchObject({ found: false, reason: "which_title" })
          expect(status.note, title).toContain("The id is for the film Glass Orchard, and they named an episode")
          expect(played, title).toMatchObject({ playable: false, reason: "which_title", note: status.note, candidates: [{ kind: "movie", title: "Glass Orchard", tmdb_id: 3001 }] })
          expect(fixed, title).toMatchObject({ result: "which_title" })
          for (const answer of [status, played, fixed]) expect(JSON.stringify(answer), title).not.toMatch(/Submit it|"next":"media_request"|couldn't be asked/u)
        }
        expect((await mod.mediaRequestStatus({ tmdb_id: 3001 })).diagnosis.likely_fix).toBe("Submit it with media_request.")
      })

      // Number 5001 is both the show Copper Lane and the film Tin Compass.
      const both = (failing: string, status: number, requested: string) => {
        const answers = globalThis.fetch, detail = (path: string, names: any) => ({ ...names, mediaInfo: requested === path ? { tmdbId: 5001, status: 2, requests: [{ id: 7, status: 2 }] } : undefined })
        const lanes = { id: 5001, mediaType: "tv", ...detail("/tv/5001", { name: "Copper Lane" }) }, compass = { id: 5001, mediaType: "movie", ...detail("/movie/5001", { title: "Tin Compass" }) }
        vi.stubGlobal("fetch", (url: string, init: any) => {
          const { host, pathname, searchParams } = new URL(url), path = pathname.replace("/api/v1", "")
          if (host !== "seerr") return answers(url, init)
          if (path === failing) return Promise.resolve(json({}, status))
          if (path === "/search") return Promise.resolve(json({ results: [lanes, compass].filter((r: any) => (r.name ?? r.title).toLowerCase().split(" ").some((w: string) => searchParams.get("query")!.toLowerCase().includes(w))) }))
          return Promise.resolve(path === "/tv/5001" ? json(lanes) : path === "/movie/5001" ? json(compass) : json({}, 500))
        })
      }
      const unknown = async (a: any) => {
        for (const answer of [await mod.mediaRequestStatus(a), await play(a)]) {
          expect(JSON.stringify(answer), JSON.stringify(a)).toMatch(silence)
          expect(JSON.stringify(answer), JSON.stringify(a)).not.toMatch(/never_requested|nobody has requested|Submit it with/u)
        }
        expect((await mod.mediaDiagnoseAndFix({ ...a, action: "report_only" })).result, JSON.stringify(a)).not.toBe("no_such_request")
      }

      it.each([500, 503])("says it couldn't be asked when the title given is the one that failed (%s)", async (code) => {
        both("/movie/5001", code, "/movie/5001")
        await unknown({ tmdb_id: 5001, title: "Tin Compass" })
      })

      it.each([500, 503])("an episode in the title points to the show, not to a film with its number (%s)", async (code) => {
        both("/tv/5001", code, "/tv/5001")
        for (const title of ["Copper Lane S01E02", "latest episode of Copper Lane"]) await unknown({ tmdb_id: 5001, title })
      })

      it.each(["jellyfin", "arr", "nowhere"])("a show that wasn't answered for is said, unless the film with its number is the one named (%s)", async (where) => {
        onJellyfin = where === "jellyfin" ? [inJellyfin("f1", "Movie", "Tin Compass", 5001)] : []
        films = where === "arr" ? [{ ...film(1, "Tin Compass", false), tmdbId: 5001 }] : []
        for (const requested of ["/tv/5001", "/movie/5001"]) for (const code of [503, 500]) {
          both("/tv/5001", code, requested)
          // A refusal is what it gives for a film's number too, so with no show named there is nothing to tell it by.
          // A film can have "latest episode" in its name, so for one that was answered for he only asks which they mean.
          for (const title of ["Copper Lane S01E02", ...(code === 503 ? ["S01E02", ...(requested === "/tv/5001" ? ["latest episode"] : [])] : [])]) {
            for (const answer of [await mod.mediaRequestStatus({ tmdb_id: 5001, title }), await play({ tmdb_id: 5001, title })]) expect(JSON.stringify(answer), `${requested} ${code} ${title}`).toMatch(silence)
          }
          for (const answer of [await mod.mediaRequestStatus({ tmdb_id: 5001, title: "Tin Compass S01E02" }), await play({ tmdb_id: 5001, title: "Tin Compass S01E02" })]) expect(JSON.stringify(answer), `${requested} ${code}`).not.toMatch(silence)
        }
      })

      it("a film on the shelf doesn't hide that the show with its number wasn't answered for", async () => {
        for (const where of ["jellyfin", "arr"]) {
          onJellyfin = where === "jellyfin" ? [inJellyfin("f1", "Movie", "Tin Compass", 5001)] : []
          films = where === "arr" ? [{ ...film(1, "Tin Compass", false), tmdbId: 5001 }] : []
          both("/tv/5001", 503, "/tv/5001")
          for (const title of [undefined, "Copper Lane", "latest episode of Copper Lane"]) expect(JSON.stringify(await mod.mediaRequestStatus({ tmdb_id: 5001, ...(title ? { title } : {}) })), `${where} ${title}`).toMatch(silence)
          both("/tv/5001", 500, "/tv/5001")
          expect(JSON.stringify(await mod.mediaRequestStatus({ tmdb_id: 5001, title: "Copper Lane" })), where).toMatch(silence)
          // The film is the one they named, so its own answer is enough.
          expect(JSON.stringify(await mod.mediaRequestStatus({ tmdb_id: 5001, title: "Tin Compass" })), where).not.toMatch(silence)
        }
      })

      it("with only the number and one refusal, speaks only for the title Jellyseerr named", async () => {
        both("/movie/5001", 500, "/movie/5001")
        for (const answer of [await mod.mediaRequestStatus({ tmdb_id: 5001 }), await play({ tmdb_id: 5001 })]) expect(answer.notes).toEqual(['Jellyseerr has this number as the show "Copper Lane", and nobody has requested it.'])
      })

      it("a title that isn't the number's is named as another, or as one nobody could look for", async () => {
        const by = { tmdb_id: 3001, kind: "movie", title: "Harbour Lights" }
        expect((await mod.mediaRequestStatus(by)).notes).toEqual(['Jellyseerr has this number as the film "Glass Orchard", and nobody has requested it. The title given with it was "Harbour Lights".'])
        refuses = (path) => path === "/search"
        for (refusal of [500, 400]) {
          await unknown(by)
          await unknown({ tmdb_id: 3001, title: "Harbour Lights" })
        }
      })

      it.each(["arr", "nowhere"])("playing agrees with the status when only the search fails (%s)", async (where) => {
        shelve(where)
        refuses = (path) => path === "/search"
        for (refuses of [(path: string) => path === "/search", () => true]) {
          const by = { tmdb_id: 3001, kind: "movie", title: "Glass Orchard" }
          const said = (answer: any) => silence.test(JSON.stringify(answer))
          expect(said(await play(by))).toBe(said(await mod.mediaRequestStatus(by)))
          expect(said(await play(by))).toBe(refuses("/movie/3001"))
        }
      })

      it("an old request id doesn't change what is known about the number", async () => {
        for (const where of ["arr", "nowhere"]) {
          shows = []; films = []
          shelve(where)
          refuses = () => false
          expect(JSON.stringify(await mod.mediaRequestStatus({ tmdb_id: 1001, request_id: "404" })), where).not.toMatch(silence)
          refuses = (path) => path.startsWith("/request/")
          expect(JSON.stringify(await mod.mediaRequestStatus({ tmdb_id: 1001, request_id: "404" })), where).toMatch(silence)
        }
        shows = []; films = []
        shelve("jellyfin")
        refuses = () => false
        const shelved = await mod.mediaRequestStatus({ tmdb_id: 1001, request_id: "404" })
        expect(shelved).toMatchObject({ found: false, reason: "only_in_jellyfin", library_matches: [{ title: "Paper Lantern" }] })
        expect(JSON.stringify(shelved)).not.toContain("Submit it with")
      })

      it("a request id that couldn't be looked up is said, and one that is gone changes nothing", async () => {
        for (const by of [{}, { kind: "series" }]) {
          refuses = (path) => path.startsWith("/request/")
          for (const answer of [await mod.mediaRequestStatus({ tmdb_id: 1001, request_id: "9", ...by }), await play({ tmdb_id: 1001, request_id: "9", ...by })]) {
            expect(JSON.stringify(answer), JSON.stringify(by)).toMatch(silence)
            expect(JSON.stringify(answer), JSON.stringify(by)).not.toMatch(/never_requested|Submit it with|nobody has requested/u)
          }
          expect((await mod.mediaDiagnoseAndFix({ tmdb_id: 1001, request_id: "9", ...by })).result).toBe("requests_unavailable")
          refuses = () => false
          expect(JSON.stringify(await play({ tmdb_id: 1001, request_id: "9", ...by }))).not.toMatch(silence)
        }
        shelve("arr")
        refuses = (path) => path.startsWith("/request/")
        const by = { tmdb_id: 1001, request_id: "9", title: "Paper Lantern S01E02" }
        for (const answer of [await play(by), await mod.mediaRequestStatus(by)]) expect(JSON.stringify(answer)).toMatch(silence)
        // Only the search fails, so the request is known to be gone.
        refuses = (path) => path === "/search"
        const played = await play({ title: "Paper Lantern", request_id: "404" })
        expect(played).toMatchObject({ playable: true })
        for (const answer of [played, await play({ tmdb_id: 3001, kind: "movie", title: "Harbour Lights", request_id: "404" })]) expect(JSON.stringify(answer)).not.toContain("about the request id given")
      })

      it("with Jellyfin down, an old request id doesn't lead to requesting what may be on its shelf", async () => {
        shelve("jellyfin")
        down = ["jellyfin"]
        for (const by of [{}, { kind: "series" }]) {
          const found = await mod.mediaRequestStatus({ tmdb_id: 1001, request_id: "404", ...by })
          expect(found.notes, JSON.stringify(by)).toEqual(expect.arrayContaining([expect.stringContaining("jellyfin_unavailable")]))
          expect(JSON.stringify(found)).not.toContain("Submit it with")
          expect((await mod.mediaDiagnoseAndFix({ tmdb_id: 1001, request_id: "404", ...by })).next).toBeNull()
        }
        for (const by of [{}, { request_id: "404" }]) {
          const found = JSON.stringify(await mod.mediaRequestStatus({ tmdb_id: 1001, ...by }))
          expect(found, JSON.stringify(by)).toMatch(silence)
          expect(found, JSON.stringify(by)).not.toContain("nobody has requested")
        }
      })

      it("with Sonarr or Radarr down, nothing is called unrequested or offered for requesting", async () => {
        shelve("jellyfin")
        for (const [kind, title, tmdb_id] of titles) {
          down = [kind === "series" ? "sonarr" : "radarr"]
          for (const by of [{}, { title }]) {
            const found = JSON.stringify(await mod.mediaRequestStatus({ tmdb_id, ...by }))
            expect(found, title).toContain("library_unavailable")
            expect(found, title).not.toMatch(silence)
            expect(found, title).not.toMatch(/never_requested|Submit it with|nobody has requested/iu)
          }
        }
      })

      it("doesn't take the other kind's answer for a title that is here", async () => {
        // Number 1001 is also a film, and Jellyseerr answers only for the show.
        for (const where of ["jellyfin", "arr"]) {
          onJellyfin = where === "jellyfin" ? [inJellyfin("f1", "Movie", "Glass Orchard", 1001)] : []
          films = where === "arr" ? [{ ...film(1, "Glass Orchard", false), tmdbId: 1001 }] : []
          expect(JSON.stringify(await mod.mediaRequestStatus({ tmdb_id: 1001 })), where).toMatch(silence)
          expect(JSON.stringify(await mod.mediaRequestStatus({ tmdb_id: 1001 })), where).not.toContain("never_requested")
        }
      })

      it("a request it does have is still found without the kind", async () => {
        shelve("arr")
        requests = [{ id: 9, type: "tv", status: 2, media: { tmdbId: 1001, externalServiceId: 1 } }]
        expect(await mod.mediaRequestStatus({ tmdb_id: 1001 })).toMatchObject({ found: true, request: { id: "jellyseerr:9" } })
      })
    })

    it("reads the library once for a status with an id", async () => {
      const read: string[] = [], answers = globalThis.fetch
      vi.stubGlobal("fetch", (url: string, init: any) => { if (new URL(url).pathname.endsWith("/v3/series")) read.push(url); return answers(url, init) })
      expect((await status("Paper Lantern S01E02", { tmdb_id: 1001 })).found).toBe(true)
      expect(read).toHaveLength(1)
    })

    it("reads the library once for a status", async () => {
      const read: string[] = [], answers = globalThis.fetch
      vi.stubGlobal("fetch", (url: string, init: any) => { if (new URL(url).pathname.endsWith("/v3/series")) read.push(url); return answers(url, init) })
      expect((await status("Paper Lantern S01E02")).found).toBe(true)
      expect(read).toHaveLength(1)
    })

    it("with Jellyseerr down, still finds what Sonarr has", async () => {
      down = ["seerr"]
      expect(await status("Paper Lantern S01E02")).toMatchObject({ found: true, episode_asked: "S01E02 of Paper Lantern is on the shelf." })
    })

    it.each(["Paper Lantern season 1 episode 2", "Paper Lantern 2025 season 1 episode 2"])("a hanging Jellyfin leaves time to answer: %s", async (title) => {
      shows = [show(1, "Paper Lantern", 2, { year: 2025 })]
      hangs = ["jellyfin"]
      vi.useFakeTimers()
      try {
        for (const ask of [() => status(title), () => play({ title })]) {
          const began = Date.now()
          let took = 0
          const answer = ask().then((x: any) => { took = Date.now() - began; return x })
          await vi.advanceTimersByTimeAsync(120_000)
          expect((await answer).episode_asked).toBe("S01E02 of Paper Lantern (2025) is on the shelf.")
          expect(took).toBeLessThan(20_000)
        }
      } finally { vi.useRealTimers() }
    })

    it("two shows of that name: asks which one", async () => {
      shows.push(show(2, "Paper Lantern", 1, { year: 1990 }))
      expect(await play({ title: "Paper Lantern S01E02" })).toMatchObject({ playable: false, reason: "which_title", candidates: [{ title: "Paper Lantern" }, { title: "Paper Lantern" }] })
      expect(await status("Paper Lantern S01E02")).toMatchObject({ found: false, library_matches: [{ title: "Paper Lantern" }, { title: "Paper Lantern" }] })
    })

    it("a misspelled name: asks, as it does without the episode", async () => {
      expect(await play({ title: "Paper Lantren S01E02" })).toMatchObject({ playable: false, reason: "which_title", candidates: [{ title: "Paper Lantern", tmdb_id: 1001 }] })
    })

    it("answers at once for a file name with a long run of episodes", async () => {
      expect(await play({ title: `Paper Lantern ${"s01e01".repeat(38)}x 1080p` })).toMatchObject({ playable: false })
    })

    it("a show nobody has is still not there", async () => {
      expect(await play({ title: "Glass Orchard S01E02" })).toMatchObject({ playable: false, reason: "not_on_shelf", next: "media_request" })
      expect(await status("Glass Orchard S01E02")).toMatchObject({ found: false, library_matches: [] })
    })

    it("a fix changes nothing on a title that had an episode in it, and asks", async () => {
      for (const title of ["Paper Lantern S01E03", "Paper Lantern first season", "Paper.Lantern.S01E03.1080p.WEB.h264", "latest episode of Paper Lantern", "Paper Lantern first and second episodes", "/tv/Paper Lantern/Season 1/Paper Lantern - S01E03 WEBDL-1080p.mkv"]) expect(await mod.mediaDiagnoseAndFix({ title, action: "search" }), title).toMatchObject({ result: "which_title", title: "Paper Lantern" })
      expect(changed).toEqual([])
    })

    it("media_search says it too", async () => {
      expect(await mod.mediaSearch({ query: "Paper Lantern S01E03" })).toMatchObject({ episode_asked: "S01E03 of Paper Lantern isn't on the shelf.", library_matches: [{ title: "Paper Lantern" }] })
      expect(await mod.mediaSearch({ query: "last season of Paper Lantern" })).toMatchObject({ library_matches: [{ title: "Paper Lantern" }] })
      expect(await mod.mediaSearch({ query: "[NONE] Paper Lantern - S01E03 [1080p]" })).toMatchObject({ episode_asked: "S01E03 of Paper Lantern isn't on the shelf.", library_matches: [{ title: "Paper Lantern" }] })
      expect(await mod.mediaSearch({ query: "Paper Lantern" })).not.toHaveProperty("episode_asked")
    })
  })
})
