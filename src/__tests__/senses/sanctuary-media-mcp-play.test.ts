// Asking to play something is about what is on the shelf, not about who requested it (#137): a show added straight in
// Sonarr, or a film put in the folder by hand, plays like any other, and "not on the shelf" is the libraries' word.
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const json = (body: unknown, status = 200) => ({ ok: status === 200, status, json: async () => body, text: async () => JSON.stringify(body) })

describe("media MCP: playing what is on the shelf", () => {
  let mod: any
  let shows: any[]
  let films: any[]
  let onJellyfin: any[]
  let requests: any[] // Jellyseerr's, with the title each one is for
  let down: string[]
  const show = (id: number, title: string, files: number, over = {}) => ({ id, title, tmdbId: 1000 + id, tvdbId: 2000 + id, path: `/media/tv/${title}`, monitored: true, statistics: { episodeFileCount: files, episodeCount: 3, sizeOnDisk: files * 100 }, ...over })
  const film = (id: number, title: string, hasFile: boolean, over = {}) => ({ id, title, tmdbId: 3000 + id, path: `/media/movies/${title}`, monitored: true, isAvailable: true, hasFile, sizeOnDisk: hasFile ? 700 : 0, ...over })
  const inJellyfin = (Id: string, Type: string, Name: string, Tmdb?: number, files = 1) => ({ Id, Type, Name, files, ProviderIds: Tmdb ? { Tmdb: String(Tmdb) } : {}, Path: `/media/${Name}`, MediaSources: [{ Size: 500 }] })

  beforeEach(async () => {
    shows = []; films = []; onJellyfin = []; requests = []; down = []
    const path = join(mkdtempSync(join(tmpdir(), "media-play-")), "c.json")
    const service = (name: string) => ({ url: `http://${name}`, apiKey: "k" })
    writeFileSync(path, JSON.stringify({ jellyseerr: service("seerr"), sonarr: service("sonarr"), radarr: service("radarr"), prowlarr: service("prowlarr"), jellyfin: service("jellyfin"), jellyfinWebUrl: "https://watch.example" }))
    process.env.SANCTUARY_MEDIA_CREDENTIALS = path
    process.env.SANCTUARY_MEDIA_STATE = join(mkdtempSync(join(tmpdir(), "media-play-state-")), "progress.json")
    vi.stubGlobal("fetch", async (url: string) => {
      const { host, pathname, searchParams: asked } = new URL(url)
      if (down.includes(host)) return json({}, 503)
      const at = pathname.replace(/^\/api\/v\d/u, "")
      if (host === "jellyfin") {
        if (at !== "/Items") return json([])
        if (asked.has("Ids")) return json({ Items: onJellyfin.filter((j) => j.Id === asked.get("Ids")) })
        if (asked.has("ParentId")) return json({ Items: Array.from({ length: onJellyfin.find((j) => j.Id === asked.get("ParentId")).files }, (_, n) => ({ Id: `e${n}`, Path: `/e${n}.mkv`, MediaSources: [{ Size: 50 }] })) })
        const words = (asked.get("searchTerm") ?? "").toLowerCase()
        return json({ Items: onJellyfin.filter((j) => asked.get("IncludeItemTypes")!.includes(j.Type) && j.Name.toLowerCase().includes(words)) })
      }
      if (host === "seerr") {
        if (at === "/search") return json({ results: requests.map((r) => ({ id: r.media.tmdbId, mediaType: r.type, mediaInfo: { status: 3 } })) })
        const [, type, id] = at.split("/")
        const mine = requests.find((r) => r.type === type && String(r.media.tmdbId) === id) ?? (type === "request" ? requests.find((r) => String(r.id) === id) : undefined)
        if (!mine) return json({}, 404)
        return json(type === "request" ? mine : { mediaInfo: { ...mine.media, requests: [{ id: mine.id, status: 2 }] } })
      }
      if (at === "/indexer") return json([{ id: 1, name: "Idx", enable: true }])
      if (at === "/queue") return json({ records: [], totalRecords: 0 })
      if (at === "/series") return json(shows)
      if (at === "/movie") return json(films)
      if (at.startsWith("/series/")) return json(shows.find((s) => at === `/series/${s.id}`))
      if (at.startsWith("/movie/") && at !== "/movie/lookup") return json(films.find((f) => at === `/movie/${f.id}`))
      return json([])
    })
    vi.resetModules()
    // @ts-expect-error - untyped hand-written module deployed verbatim
    mod = await import("../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")
  })
  afterEach(() => { vi.unstubAllGlobals(); delete process.env.SANCTUARY_MEDIA_CREDENTIALS; delete process.env.SANCTUARY_MEDIA_STATE })

  const play = (a: Record<string, unknown>) => mod.mediaPlayOrResolve(a)

  it("a show nobody requested plays, by title and by tmdb_id", async () => {
    shows = [show(1, "Paper Lantern", 3)]
    const there = { playable: true, kind: "series", title: "Paper Lantern", tmdb_id: 1001, episodes_on_disk: 3, episodes_total: 3, path: "/media/tv/Paper Lantern", size_bytes: 300, play_url: "https://watch.example/web/index.html#!/search.html?query=Paper%20Lantern" }
    expect(await play({ title: "paper lantern" })).toMatchObject(there)
    expect(await play({ tmdb_id: 1001 })).toMatchObject(there)
  })

  it("a film or show only Jellyfin has plays, and he says its language wasn't checked", async () => {
    onJellyfin = [inJellyfin("j1", "Movie", "Glass Orchard", 55), inJellyfin("j2", "Series", "Salt Road", undefined, 4)]
    const film = { playable: true, kind: "movie", title: "Glass Orchard", tmdb_id: 55, path: "/media/Glass Orchard", size_bytes: 500, starts_in: { not_known: expect.stringContaining("only Jellyfin does") } }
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
    for (const ask of [{ title: "glass orchard" }, { tmdb_id: 3007 }, { request_id: "jellyseerr:9" }]) expect(await play(ask), JSON.stringify(ask)).toMatchObject({ playable: true, title: "Glass Orchard", size_bytes: 500 })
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

  it("a match on what a film is about is offered, not played", async () => {
    films = [film(7, "Glass Orchard", true, { overview: "A lighthouse keeper grows apples." })]
    expect(await play({ title: "that lighthouse film" })).toMatchObject({ playable: false, reason: "which_title", candidates: [{ title: "Glass Orchard", match: "subject" }] })
  })

  it("says it couldn't check when a library didn't answer, and still plays what the others have", async () => {
    down = ["sonarr", "radarr"]
    onJellyfin = [inJellyfin("j1", "Movie", "Glass Orchard", 55)]
    expect(await play({ title: "glass orchard" })).toMatchObject({ playable: true, notes: [expect.stringContaining("library_unavailable")] })
    expect(await play({ title: "salt road" })).toMatchObject({ playable: false, reason: "unknown_library_unreadable", next: null })
    down = ["jellyfin"]
    shows = [show(1, "Paper Lantern", 3)]
    expect(await play({ title: "paper lantern" })).toMatchObject({ playable: true })
    expect(await play({ title: "salt road" })).toMatchObject({ playable: false, reason: "unknown_library_unreadable" })
    expect(await play({ tmdb_id: 4 })).toMatchObject({ playable: false, reason: "unknown_library_unreadable" })
  })

  it("plays with Jellyseerr down, unless a request id is all there is", async () => {
    down = ["seerr"]
    shows = [show(1, "Paper Lantern", 3)]
    expect(await play({ title: "paper lantern" })).toMatchObject({ playable: true, notes: [expect.stringContaining("requests_unavailable")] })
    expect(await play({ request_id: "jellyseerr:9" })).toMatchObject({ playable: false, reason: "no_matching_request" })
  })

  it("a title none of them has is not on the shelf", async () => {
    expect(await play({ title: "salt road" })).toMatchObject({ playable: false, reason: "not_on_shelf", next: "media_request", diagnosis: { stuck_reason: "never_requested" } })
    expect(await play({ tmdb_id: 4 })).toMatchObject({ playable: false, reason: "not_on_shelf" })
    requests = [{ id: 9, status: 1, type: "tv", media: { tmdbId: 4 } }]
    expect(await play({ tmdb_id: 4 })).toMatchObject({ playable: false, reason: "not_on_shelf", kind: "series", next: "media_diagnose_and_fix" })
  })
})
