import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const json = (body: unknown, status = 200) => ({ ok: status < 300, status, json: async () => structuredClone(body), text: async () => JSON.stringify(body) })
const KEY = "prowlarr-key-made-up"
const linkOf = (n: number) => `http://192.0.2.10:9696/${n}/download?apikey=${KEY}&link=abc&file=x`
const offer = (title: string, over: Record<string, unknown> = {}) => ({ guid: `g:${title}`, indexerId: 4, indexer: "Tracker", title, size: 2e9, seeders: 44, age: 3, protocol: "torrent", publishDate: "2026-11-01T00:00:00Z", downloadUrl: linkOf(4), ...over })

describe("media MCP: a film copy Radarr can't match", () => {
  let blocklist: any[], history: any[], removed: string[], mod: any, posts: any[], offers: any[], releases: any[], indexers: any[], films: Record<number, any>, turnDown: string[], puts: any[], later: boolean, fetched: boolean, clientDown: boolean
  beforeEach(async () => {
    blocklist = []; history = []; removed = []; posts = []; releases = []; turnDown = []; puts = []; later = false; fetched = true; clientDown = false
    offers = [offer("Fern Signal 2026 1080p WEB-DL x264-MADE")]
    indexers = [{ name: "Tracker (Prowlarr)", fields: [{ name: "apiKey", value: KEY }, { name: "baseUrl", value: "http://prowlarr:9696/4/" }] }]
    films = { 7: { id: 7, title: "Fern Signal", year: 0, hasFile: false }, 8: { id: 8, title: "Moth Parade", year: 2019, hasFile: false } }
    const path = join(mkdtempSync(join(tmpdir(), "film-copy-")), "c.json")
    writeFileSync(path, JSON.stringify(Object.fromEntries(["sonarr", "radarr", "prowlarr", "jellyseerr", "jellyfin"].map((app) => [app, { url: `http://${app}`, apiKey: "k" }]))))
    process.env.SANCTUARY_MEDIA_CREDENTIALS = path
    vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
      const at = url.replace(/^http:\/\/\w+\/api\/v\d/u, "").split("?")[0]!
      if (url.startsWith("http://prowlarr/")) return json(offers)
      if (init.method === "DELETE") { removed.push(at + new URL(url).search); return json({}) }
      if (init.method === "PUT") {
        const film = JSON.parse(init.body)
        puts.push({ monitored: film.monitored, minimumAvailability: film.minimumAvailability })
        films[film.id] = film
        return json(film)
      }
      if (init.method === "POST") {
        const body = JSON.parse(init.body)
        posts.push({ at, body })
        return json(at === "/release/push" ? [{ approved: turnDown.length === 0, temporarilyRejected: later, rejections: turnDown, downloadUrl: body.downloadUrl }] : { ...body, approved: true })
      }
      if (at === "/blocklist") return json({ records: blocklist, totalRecords: blocklist.length })
      if (at === "/release") return json(releases)
      if (at === "/indexer") return json(indexers)
      if (at.startsWith("/movie/")) { const film = films[Number(at.slice(7))]; return film ? json(film) : json({}, 404) }
      if (at === "/history/movie") return json(!fetched ? history : [...history, ...posts.map((p, n) => ({ id: 70 + n, eventType: "grabbed", downloadId: `DL-${n}`, date: new Date().toISOString(), data: { guid: p.at === "/release/push" ? `PUSH-${p.body.downloadUrl}` : p.body.guid } }))])
      if (at === "/queue" && clientDown) { const records = posts.map((p, n) => ({ id: 900 + n, title: p.body.title, movieId: 7, status: "downloadClientUnavailable" })); return json({ records, totalRecords: records.length }) }
      if (at === "/queue") { const records = posts.map((_, n) => ({ id: 800 + n, downloadId: `DL-${n}`, movieId: Number(new URL(url).searchParams.get("movieIds") ?? 7), status: "queued" })); return json({ records, totalRecords: records.length }) }
      return json({ records: [], totalRecords: 0 })
    })
    vi.resetModules()
    // @ts-expect-error - untyped hand-written module deployed verbatim
    mod = await import("../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")
  })
  afterEach(() => { vi.unstubAllGlobals(); delete process.env.SANCTUARY_MEDIA_CREDENTIALS })

  const look = () => mod.mediaIndexerSearch({ query: "film" })
  const take = (title: string, over: Record<string, unknown> = {}) => mod.mediaReleaseGrab({ kind: "movie", guid: `g:${title}`, indexer_id: 4, movie_id: 7, ...over })
  const FERN = "Fern Signal 2026 1080p WEB-DL x264-MADE"

  it("takes a copy of a film with no year, at the address Radarr itself uses, and shows nobody the key", async () => {
    const found = await look()
    const grab = await take(FERN)
    expect(posts).toEqual([{ at: "/release/push", body: { title: "Fern Signal [x] 1080p WEB-DL x264-MADE", downloadUrl: `http://prowlarr:9696/4/download?apikey=${KEY}&link=abc&file=x`, protocol: "torrent", publishDate: "2026-11-01T00:00:00Z", size: 2e9, indexer: "Tracker (Prowlarr)" } }])
    expect(grab).toMatchObject({ result: "grabbed", film: "Fern Signal", download_id: "DL-0", queue_id: 800, title: FERN, seeders: 44, waiting_for_seeders: false })
    expect(JSON.stringify([found, grab])).not.toContain(KEY)
  })

  it.each([
    ["Fern.Signal.2026.1080p.WEB", "Fern Signal [x] 1080p.WEB"],
    ["Fern Signal (2026) [1080p]", "Fern Signal [x] [1080p]"],
    ["Fern Signal 2049 2026 1080p", "Fern Signal [x] 1080p"],
    ["Fern_Signal_2026_1080p_WEB", "Fern Signal [x] 1080p WEB"],
    ["Fern Signal [2026, 1080p]", "Fern Signal [x] [1080p]"],
    ["Fern Signal 1080p WEB", "Fern Signal [x] 1080p WEB"],
    ["Farnsignal 2026 1080p", "Fern Signal [x] Farnsignal 1080p"],
  ])("reads the name %s", async (title, sent) => {
    offers = [offer(title)]
    await look()
    await take(title)
    expect(posts[0].body.title).toBe(sent)
  })

  it.each([
    ["Lantern Year 1984", "Lantern Year 1984 2026 1080p WEB", "Lantern Year 19 84 [x] 1080p WEB"],
    ["Fern Signal", "Fern Signal 2026 German DL 1080p BluRay x264-MADE", "Fern Signal German DL 1080p BluRay x264-MADE"],
    ["Fern Signal", "Fern.Signal.2026.Extended.TrueFrench.1080p.WEB", "Fern Signal TrueFrench Extended.1080p.WEB"],
  ])("names %s so Radarr reads it as that film with no year, from %s", async (film, title, sent) => {
    films[7] = { ...films[7], title: film }
    offers = [offer(title)]
    await look()
    await take(title)
    expect(posts[0].body.title).toBe(sent)
  })

  it("gives the film's own year when Radarr has one, and refuses a copy from another year", async () => {
    offers = [offer("Moth Parade Extended Cut 2020 1080p"), offer("Moth Parade 1974 1080p")]
    await look()
    expect(await take("Moth Parade 1974 1080p", { movie_id: 8 })).toMatchObject({ result: "other_year", film_year: 2019, release_year: 1974 })
    expect(posts).toEqual([])
    await take("Moth Parade Extended Cut 2020 1080p", { movie_id: 8 })
    expect(posts[0].body.title).toBe("Moth Parade 2019 Extended Cut 1080p")
  })

  it.each(["Moth_Parade_1974_1080p", "Moth-Parade-1974-1080p", "Moth Parade [1974, USA, DVDRip]", "Moth Parade 1974 1080p Remastered 2019", "[1974] Moth Parade 1080p"])("sees the other year in %s", async (title) => {
    offers = [offer(title)]
    await look()
    expect(await take(title, { movie_id: 8 })).toMatchObject({ result: "other_year", release_year: 1974 })
    expect(posts).toEqual([])
  })

  it.each([
    ["Lantern Year 1984", 2020, "Lantern Year 1984 1080p", "Lantern Year 1984 2020 1080p"],
    ["Lantern Year 1984", 2020, "Lantern.Year.1984.IMAX.2020.1080p", "Lantern Year 1984 2020 IMAX 1080p"],
    ["Lantern Year 2049", 2017, "Lantern Year 2049 (IMAX) (2017) 1080p", "Lantern Year 2049 2017 (IMAX) 1080p"],
    ["Lantern Year 2049", 2017, "Фонарь 2049 / Lantern Year 2049 (2017) BDRip 1080p", "Lantern Year 2049 2017 Фонарь / BDRip 1080p"],
    ["Moth Parade", 2019, "Moth Parade 2019 2023 Remaster", "Moth Parade 2019 Remaster"],
    ["Moth Parade", 2019, "Moth.Parade.German.DL.2019.1080p.BluRay", "Moth Parade 2019 German.DL 1080p.BluRay"],
    ["Moth Parade", 2019, "Moth Parade 2160p HDR (2019)", "Moth Parade 2019 2160p HDR"],
  ])("knows %s (%i) by its own title in %s", async (film, year, title, sent) => {
    films[8] = { id: 8, title: film, year }
    offers = [offer(title)]
    await look()
    await take(title, { movie_id: 8 })
    expect(posts[0]?.body.title).toBe(sent)
  })

  it("takes a copy picked by hand of a film that isn't out by Radarr's dates, and puts the film's settings back", async () => {
    films[7] = { ...films[7], monitored: false, isAvailable: false, minimumAvailability: "released" }
    await look()
    expect(await take(FERN)).toMatchObject({ result: "grabbed" })
    expect(puts).toEqual([{ monitored: true, minimumAvailability: "announced" }, { monitored: false, minimumAvailability: "released" }])
    turnDown = ["Not enough seeders: 0"]
    expect(await take(FERN)).toMatchObject({ result: "rejected_by_radarr" })
    expect(films[7]).toMatchObject({ monitored: false, minimumAvailability: "released" })
  })

  it("doesn't call a copy taken when no download followed, or refused when Radarr is holding it", async () => {
    vi.useFakeTimers()
    try {
      fetched = false
      await look()
      const grab = take(FERN)
      await vi.runAllTimersAsync()
      expect(await grab).toMatchObject({ result: "not_seen", not_shown_yet: expect.stringContaining("may have failed") })
    } finally { vi.useRealTimers() }
    turnDown = ["Waiting for better quality release"]
    later = true
    expect(await take(FERN)).toMatchObject({ result: "held", reasons: turnDown })
    expect(puts).toEqual([])
    films[7] = { ...films[7], isAvailable: false, monitored: true, minimumAvailability: "released" }
    expect(await take(FERN)).toMatchObject({ result: "held", settings_before: { monitored: true, minimumAvailability: "released" } })
    expect(films[7]).toMatchObject({ minimumAvailability: "announced" })
  })

  it("says Radarr is holding a copy it approved while its download client can't be reached, and keeps the settings that copy needs", async () => {
    clientDown = true
    fetched = false
    films[7] = { ...films[7], isAvailable: false, monitored: true, minimumAvailability: "released" }
    await look()
    expect(await take(FERN)).toMatchObject({ result: "held", reasons: ["Radarr can't reach its download client."], settings_before: { monitored: true, minimumAvailability: "released" } })
    expect(films[7]).toMatchObject({ minimumAvailability: "announced" })
  })

  it("sends a magnet, and an address Radarr doesn't know, as they came", async () => {
    offers = [offer(FERN, { downloadUrl: undefined, magnetUrl: "magnet:?xt=made-up" })]
    indexers = []
    await look()
    expect(await take(FERN)).toMatchObject({ result: "grabbed", download_id: "DL-0" })
    expect(posts[0].body).toMatchObject({ downloadUrl: "magnet:?xt=made-up" })
    offers = [offer(FERN)]
    await look()
    await take(FERN)
    expect(posts[1].body.downloadUrl).toBe(linkOf(4))
  })

  it("grabs nothing without the film, for another film's id, from another indexer, or with no link", async () => {
    await look()
    expect(await take(FERN, { movie_id: undefined })).toMatchObject({ result: "movie_id_required", title: FERN })
    expect(await take(FERN, { movie_id: 99 })).toMatchObject({ result: "movie_not_in_radarr" })
    expect(await take(FERN, { indexer_id: 5 })).toEqual({ result: "indexer_mismatch", expected_indexer_id: 4 })
    expect(await take(FERN, { kind: "series" })).toEqual({ result: "movie_id_is_for_a_film" })
    offers = [offer(FERN, { downloadUrl: undefined })]
    await look()
    expect(await take(FERN)).toMatchObject({ result: "no_download_link" })
    expect(posts).toEqual([])
  })

  it("takes a copy that a search for another film listed", async () => {
    releases = [{ ...offer(FERN), rejected: true, rejections: ["Unknown Movie"], quality: {}, languages: [] }]
    await mod.mediaReleaseSearch({ kind: "movie", service_id: 8 })
    expect(await take(FERN)).toMatchObject({ result: "movie_mismatch" })
    await look()
    expect(await take(FERN)).toMatchObject({ result: "grabbed", film: "Fern Signal" })
    expect(posts.map((p) => p.at)).toEqual(["/release/push"])
  })

  it("says why Radarr turned a copy down", async () => {
    turnDown = ["Not enough seeders: 0"]
    await look()
    const grab = await take(FERN)
    expect(grab).toMatchObject({ result: "rejected_by_radarr", reasons: ["Not enough seeders: 0"] })
    expect(JSON.stringify(grab)).not.toContain(KEY)
  })

  it("says how to get a copy that Radarr turned down for being on its blocklist", async () => {
    turnDown = ["Release is blocklisted"]
    await look()
    const grab = await take(FERN)
    expect(grab).toMatchObject({ result: "rejected_by_radarr" })
    expect(grab.message).toContain("turned_down_words")
  })

  it("names the film for a copy Radarr's own search found but couldn't match", async () => {
    const quality = { quality: { id: 3, name: "WEBDL-1080p" } }
    releases = [{ ...offer(FERN), rejected: true, rejections: ["Unknown Movie"], quality, languages: [{ id: 1 }] }]
    expect(await mod.mediaReleaseSearch({ kind: "movie", service_id: 7 })).toMatchObject({ no_year: expect.stringContaining("media_indexer_search") })
    expect(await take(FERN, { movie_id: undefined })).toMatchObject({ result: "movie_id_required" })
    expect(await take(FERN, { movie_id: 8 })).toMatchObject({ result: "movie_mismatch", searched_movie_id: 7 })
    expect(posts).toEqual([])
    expect(await take(FERN)).toMatchObject({ result: "grabbed", download_id: "DL-0" })
    expect(posts).toEqual([{ at: "/release", body: { guid: `g:${FERN}`, indexerId: 4, movieId: 7, shouldOverride: true, quality, languages: [{ id: 1 }] } }])
    expect(await mod.mediaReleaseSearch({ kind: "movie", service_id: 8 })).not.toHaveProperty("no_year")
    releases[0].rejections = ["Unable to parse release"]
    await mod.mediaReleaseSearch({ kind: "movie", service_id: 7 })
    expect(await take(FERN, { movie_id: undefined })).toMatchObject({ result: "movie_id_required" })
    await take(FERN)
    expect(posts[1].body).toMatchObject({ movieId: 7, shouldOverride: true })
  })

  describe("whose torrent somebody turned down under another name", () => {
    const quality = { quality: { id: 3, name: "WEBDL-1080p" } }
    beforeEach(() => {
      const audit = join(mkdtempSync(join(tmpdir(), "film-copy-audit-")), "audit.ndjson")
      process.env.SANCTUARY_MEDIA_AUDIT = audit
      writeFileSync(audit, `${JSON.stringify({ at: "2026-12-20T00:00:00Z", action: "turned_down", kind: "movie", download_ids: ["DL-0"] })}\n`)
      history = [{ id: 3, eventType: "grabbed", downloadId: "dl-0", date: "2026-12-19T00:00:00Z", sourceTitle: "Fern.Signal.2026-OLDNAME", data: { guid: "g:old" } }]
      blocklist = [{ id: 1, movieId: 7, sourceTitle: "Fern.Signal.2026-OLDNAME" }]
    })
    afterEach(() => { delete process.env.SANCTUARY_MEDIA_AUDIT })

    it.each(["Radarr's own search", "the indexers' search"])("isn't fetched from %s until somebody asks for that very one", async (from) => {
      const listed = { ...offer(FERN), infoHash: "dl-0" }
      if (from.startsWith("Radarr")) releases = [{ ...listed, mappedMovieId: 7, quality, languages: [{ id: 1 }] }]
      offers = [listed]
      if (from.startsWith("Radarr")) await mod.mediaReleaseSearch({ kind: "movie", service_id: 7 })
      else await look()
      expect(await take(FERN)).toMatchObject({ result: "turned_down_before", turned_down_as: "Fern.Signal.2026-OLDNAME", message: expect.stringContaining("Nothing was grabbed") })
      expect(posts).toEqual([])
      expect(await take(FERN, { turned_down_words: "yes, that very one" })).toMatchObject({ result: "grabbed" })
      expect(posts).toHaveLength(1)
      if (!from.startsWith("Radarr")) expect(posts[0].body.indexer).toMatch(/^Tracker \(Prowlarr\) \(asked for \d/u) // Radarr refuses it under the indexer's own name
      expect(removed).toEqual([])
    })

    it("is taken back when only the download shows which torrent it is", async () => {
      await look()
      expect(await take(FERN)).toMatchObject({ result: "turned_down_before", turned_down_as: "Fern.Signal.2026-OLDNAME", message: expect.stringContaining("removed again") })
      expect(removed).toEqual(["/queue/800?removeFromClient=true&blocklist=true&skipRedownload=true"])
    })

    it("stays, and he says which copy it is, when it was fetched again since", async () => {
      history.push({ id: 4, eventType: "grabbed", downloadId: "DL-0", date: "2026-12-21T00:00:00Z", sourceTitle: "Fern.Signal.2026-AGAIN", data: { guid: "g:again", releaseSource: "Search" } })
      await look()
      expect(await take(FERN)).toMatchObject({ result: "grabbed", turned_down_as: "Fern.Signal.2026-OLDNAME", turned_down_note: expect.stringContaining("ask whether they want it") })
      expect(removed).toEqual([])
    })

    it.each([
      ["it was turned down for another film", () => { history = []; blocklist = [{ id: 1, movieId: 7, sourceTitle: "Something else" }] }],
      ["its blocklist entry was taken off", () => { blocklist = [] }],
      ["somebody picked it since", () => { history.push({ id: 4, eventType: "grabbed", downloadId: "DL-0", date: "2026-12-21T00:00:00Z", sourceTitle: "Fern.Signal.2026-ASKED", data: { guid: "g:asked", releaseSource: "ReleasePush" } }) }],
    ])("is an ordinary copy when %s", async (_, change) => {
      change()
      offers = [{ ...offer(FERN), infoHash: "dl-0" }]
      await look()
      const out = await take(FERN)
      expect(out).toMatchObject({ result: "grabbed" })
      expect(out).not.toHaveProperty("turned_down_note")
      expect(removed).toEqual([])
    })

    it("gets past Radarr's blocklist when it only stalled before and somebody picks it", async () => {
      writeFileSync(process.env.SANCTUARY_MEDIA_AUDIT!, "")
      offers = [{ ...offer(FERN), infoHash: "dl-0" }]
      await look()
      expect(await take(FERN)).toMatchObject({ result: "grabbed" })
      expect(posts[0].body.indexer).toContain("asked for")
    })
  })
})
