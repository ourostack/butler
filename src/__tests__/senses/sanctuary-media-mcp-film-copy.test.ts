import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const json = (body: unknown, status = 200) => ({ ok: status < 300, status, json: async () => structuredClone(body), text: async () => JSON.stringify(body) })
const KEY = "prowlarr-key-made-up"
const linkOf = (n: number) => `http://192.0.2.10:9696/${n}/download?apikey=${KEY}&link=abc&file=x`
const offer = (title: string, over: Record<string, unknown> = {}) => ({ guid: `g:${title}`, indexerId: 4, indexer: "Tracker", title, size: 2e9, seeders: 44, age: 3, protocol: "torrent", publishDate: "2026-11-01T00:00:00Z", downloadUrl: linkOf(4), ...over })

describe("media MCP: a film copy Radarr can't match", () => {
  let mod: any, posts: any[], offers: any[], releases: any[], indexers: any[], films: Record<number, any>, turnDown: string[]
  beforeEach(async () => {
    posts = []; releases = []; turnDown = []
    offers = [offer("Fern Signal 2026 1080p WEB-DL x264-MADE")]
    indexers = [{ name: "Tracker (Prowlarr)", fields: [{ name: "apiKey", value: KEY }, { name: "baseUrl", value: "http://prowlarr:9696/4/" }] }]
    films = { 7: { id: 7, title: "Fern Signal", year: 0, hasFile: false }, 8: { id: 8, title: "Moth Parade", year: 2019, hasFile: false } }
    const path = join(mkdtempSync(join(tmpdir(), "film-copy-")), "c.json")
    writeFileSync(path, JSON.stringify(Object.fromEntries(["sonarr", "radarr", "prowlarr", "jellyseerr", "jellyfin"].map((app) => [app, { url: `http://${app}`, apiKey: "k" }]))))
    process.env.SANCTUARY_MEDIA_CREDENTIALS = path
    vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
      const at = url.replace(/^http:\/\/\w+\/api\/v\d/u, "").split("?")[0]!
      if (url.startsWith("http://prowlarr/")) return json(offers)
      if (init.method === "POST") {
        const body = JSON.parse(init.body)
        posts.push({ at, body })
        return json(at === "/release/push" ? [{ approved: turnDown.length === 0, rejections: turnDown, downloadUrl: body.downloadUrl }] : { ...body, approved: true })
      }
      if (at === "/release") return json(releases)
      if (at === "/indexer") return json(indexers)
      if (at.startsWith("/movie/")) { const film = films[Number(at.slice(7))]; return film ? json(film) : json({}, 404) }
      if (at === "/history/movie") return json(posts.map((p, n) => ({ id: 70 + n, eventType: "grabbed", downloadId: `DL-${n}`, date: new Date().toISOString(), data: { guid: p.at === "/release/push" ? `PUSH-${p.body.downloadUrl}` : p.body.guid } })))
      if (at === "/queue") { const records = posts.map((_, n) => ({ id: 800 + n, downloadId: `DL-${n}`, movieId: 7, status: "queued" })); return json({ records, totalRecords: records.length }) }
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
    ["Fern Signal 1080p WEB", "Fern Signal [x] Fern Signal 1080p WEB"],
  ])("reads the name %s", async (title, sent) => {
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
    expect(posts[0].body.title).toBe("Moth Parade 2019 1080p")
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
    expect(grab).toMatchObject({ result: "refused", reasons: ["Not enough seeders: 0"] })
    expect(JSON.stringify(grab)).not.toContain(KEY)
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
  })
})
