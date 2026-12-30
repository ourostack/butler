import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const json = (body: unknown, status = 200) => ({ ok: status < 300, status, json: async () => structuredClone(body), text: async () => JSON.stringify(body) })
const KEY = "prowlarr-key-made-up"
const COPY = "Vale.Salt.Almanac.EPUB.PDF.Bundle-MADE"
const ISBN = "9780000000019"

// Bookshelf's ReportBookTitleRegex, in order through its author - book (something) pattern.
// https://github.com/pennydreadful/bookshelf/blob/c21c4134fdb710481ed69db05bf943b0acdbbf60/src/NzbDrone.Core/Parser/Parser.cs
const shelfPatterns = [
  /^(?:\(.+?\))(?:\W*(?:\[(?<source>.+?)\]))?\W*(?<author>.+?)(?: - )(?<discography>Discography|Discografia).+?(?<startyear>\d{4}).+?(?<endyear>\d{4})/iu,
  /^(?<author>.+?)(?: - )(?:.+?)?(?<discography>Discography|Discografia).+?(?<startyear>\d{4}).+?(?<endyear>\d{4})/iu,
  /^(?<author>.+?)(?: - )(?:.+?)?(?<discography>Discography|Discografia).+?(?<endyear>\d{4})/iu,
  /^(?<author>.+?)\W*(?<discography>Discography|Discografia).+?(?<startyear>\d{4}).+?(?<endyear>\d{4})/iu,
  /^(?<author>.+?)\W*(?<discography>Discografia|Discography).+?(?<endyear>\d{4})/iu,
  /^(?<author>.+?)\W*(?<discography>Discography|Discografia)/iu,
  /^(?<book>.+)\bby\b(?<author>.+?)(?:\[|\()/iu,
  /^(?:\(.+?\))(?:\W*(?:\[(?<source>.+?)\]))?\W*(?<author>.+?)(?: - )(?<book>.+?)(?: - )(?<releaseyear>\d{4})/iu,
  /^(?<author>.+?)[-](?<book>.+?)[-](?:[\(|\[]?)(?<version>.+?(?:Edition)?)(?:[\)|\]]?)[-](?<source>\d?CD|WEB).+?(?<releaseyear>\d{4})/iu,
  /^(?<author>.+?)[-](?<book>.+?)[-](?<source>\d?CD|WEB).+?(?<releaseyear>\d{4})/iu,
  /^(?:(?<author>.+?)(?: - )+)(?<book>.+?)\W*(?:\(|\[).+?(?<releaseyear>\d{4})/iu,
  /^(?:(?<author>.+?)(?: - )+)(?<book>.+?)\W*(?:\(|\[)(?<releaseyear>\d{4})/iu,
  /^(?:(?<author>.+?)(?: - )+)(?<book>.+?)\W*(?: - )(?<releaseyear>\d{4})\W*(?:\(|\[)/iu,
  /^(?:(?<author>.+?)(?: - )+)(?<book>.+?)\W*(?:\(|\[)/iu,
]
const shelfReads = (name: string) => {
  const groups = shelfPatterns.map((pattern) => pattern.exec(name)?.groups).find(Boolean)
  const clean = (s = "") => s.replace(/[._]/gu, " ").replace(/\[.+?\]/gu, "").trim()
  return groups && { title: groups.discography ? "Discography" : clean(groups.book), author: clean(groups.author) }
}

describe("media MCP: a book copy found on the indexers", () => {
  let mod: any, credentials: Record<string, unknown>, path: string
  let books: any[], authors: any[], posts: any[], puts: any[], queue: any[], known: Record<string, any[]>, library: any, answer: any, fetched: boolean, pushFails: boolean, terms: string[], refusals: number, copyName: string, pendingAfter: any, blocklist: string[]
  const author = { foreignAuthorId: "a1", authorName: "Mara Vale" }
  const almanac = { title: "The Salt Almanac", foreignBookId: "b1", author }

  const load = async () => {
    writeFileSync(path, JSON.stringify(credentials))
    vi.resetModules()
    // @ts-expect-error - untyped hand-written module deployed verbatim
    mod = await import("../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")
    mod.BOOK_LOOK.againMs = 0
  }

  beforeEach(async () => {
    books = []; authors = []; posts = []; puts = []; queue = []; fetched = true; pushFails = false; terms = []; refusals = 0; copyName = COPY; pendingAfter = null; blocklist = []
    known = { [`isbn:${ISBN}`]: [{ book: almanac }] }
    library = { docs: [{ title: "The Salt Almanac", author_name: ["Mara Vale"], isbn: ["0000000019", ISBN] }] }
    answer = { approved: true, temporarilyRejected: false, rejections: [] }
    credentials = Object.fromEntries(["sonarr", "radarr", "prowlarr", "jellyseerr", "jellyfin", "bookshelf"].map((app) => [app, { url: `http://${app}`, apiKey: "k" }]))
    path = join(mkdtempSync(join(tmpdir(), "book-copy-")), "c.json")
    process.env.SANCTUARY_MEDIA_CREDENTIALS = path
    process.env.OPEN_LIBRARY_URL = "http://openlibrary"
    vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
      const asked = new URL(url), at = asked.pathname.replace(/^\/api\/v\d/u, ""), body = init.body ? JSON.parse(init.body) : null
      if (asked.hostname === "openlibrary") return library ? json(library) : json({}, 503)
      if (asked.hostname === "prowlarr") return json(["g:1", "g:another"].map((guid) => ({ guid, indexerId: 4, indexer: "Tracker", title: copyName, size: 3e6, seeders: 12, age: 3, protocol: "torrent", publishDate: "2026-11-01T00:00:00Z", downloadUrl: `http://192.0.2.10:9696/4/download?apikey=${KEY}&link=abc` })))
      if (asked.hostname !== "bookshelf") return json({ records: [], totalRecords: 0 })
      if (init.method === "POST" && at === "/book") {
        authors.push({ id: 5, ...body.author }); books.push({ ...body, id: 9, authorId: 5 })
        posts.push({ at, body })
        return json(books.at(-1))
      }
      if (init.method === "POST") { posts.push({ at, body, authorOn: authors[0].monitored }); if (pendingAfter) queue = [pendingAfter]; return pushFails ? json({ message: "no" }, 500) : json([blocklist.some((held) => held.includes(body.title)) ? { approved: false, rejections: ["Release is blocklisted"] } : answer]) }
      if (init.method === "PUT" && at === "/book/monitor") { puts.push(body); books.find((b) => b.id === body.bookIds[0]).monitored = body.monitored; return json({}) }
      if (init.method === "PUT") { puts.push({ author: body.monitored }); authors[0] = body; return json(body) }
      if (at === "/search") {
        terms.push(asked.searchParams.get("term")!)
        if (refusals-- > 0) return json({}, 503)
      }
      if (at === "/search") return known.down ? json({}, 503) : json(known[asked.searchParams.get("term")!] ?? [])
      if (at === "/book") return json(books)
      if (at === "/author") return json(authors)
      if (at.startsWith("/author/")) return json(authors[0])
      if (at === "/rootfolder") return json([{ path: "/books", defaultQualityProfileId: 2, defaultMetadataProfileId: 3 }])
      if (at === "/indexer") return json([{ name: "Tracker (Prowlarr)", fields: [{ name: "baseUrl", value: "http://prowlarr:9696/4/" }] }])
      if (at === "/queue") return json({ records: queue, totalRecords: queue.length })
      if (at === "/history") return json({ records: fetched ? posts.filter((p) => p.at === "/release/push").map((_, n) => ({ id: 70 + n, bookId: 9, eventType: "grabbed", date: "2026-11-02T10:00:00Z", downloadId: `DL-${n}` })) : [] })
      return json({}, 404)
    })
    await load()
  })
  afterEach(() => { vi.unstubAllGlobals(); delete process.env.SANCTUARY_MEDIA_CREDENTIALS; delete process.env.OPEN_LIBRARY_URL })

  const take = async (over: Record<string, unknown> = {}) => {
    const found = await mod.mediaIndexerSearch({ query: "salt almanac" })
    const said = await mod.mediaReleaseGrab({ kind: "book", guid: "g:1", indexer_id: 4, title: "The Salt Almanac", author: "Mara Vale", ...over })
    expect(JSON.stringify([found, said])).not.toContain(KEY)
    return said
  }
  const shelve = (over: object = {}, by: object = {}) => {
    authors = [{ id: 5, ...author, monitored: true, ...by }]
    books = [{ id: 9, authorId: 5, title: "The Salt Almanac", monitored: true, statistics: { bookFileCount: 0 }, ...over }]
  }

  it("adds the book and only that book, and hands Bookshelf the copy under a name it can read", async () => {
    expect(await take()).toMatchObject({ result: "grabbed", book: "The Salt Almanac", author: "Mara Vale", title: COPY, download_id: "DL-0", changed: [expect.stringContaining("Added")] })
    expect(posts[0].body).toMatchObject({ title: "The Salt Almanac", monitored: true, addOptions: { searchForNewBook: false }, author: { rootFolderPath: "/books", qualityProfileId: 2, metadataProfileId: 3, monitorNewItems: "none", addOptions: { booksToMonitor: ["b1"], searchForMissingBooks: false } } })
    expect(posts[0].body.author.addOptions).not.toHaveProperty("monitor")
    expect(posts[1]).toMatchObject({ at: "/release/push", body: { title: expect.stringMatching(/^The Salt Almanac by Mara Vale \(EPUB, copy [b-t]{8}\)$/u), downloadUrl: `http://prowlarr:9696/4/download?apikey=${KEY}&link=abc`, protocol: "torrent", indexer: "Tracker (Prowlarr)" } })
  })

  it("takes one for a book already wanted there, and puts an author nobody follows back afterwards", async () => {
    shelve({ monitored: false }, { monitored: false })
    expect(await take()).toMatchObject({ result: "grabbed" })
    expect(posts).toEqual([expect.objectContaining({ at: "/release/push", authorOn: true })])
    expect(puts).toEqual([{ bookIds: [9], monitored: true }, { author: true }, { author: false }])
  })

  it("puts the author back when Bookshelf fails, and leaves them on while it holds the copy", async () => {
    shelve({}, { monitored: false }); pushFails = true
    await expect(take()).rejects.toThrow()
    expect(authors[0].monitored).toBe(false)
    pushFails = false; answer = { approved: false, temporarilyRejected: true, rejections: ["Waiting for a better copy"] }
    expect(await take()).toMatchObject({ result: "held", reasons: ["Waiting for a better copy"] })
    expect(authors[0].monitored).toBe(true)
  })

  it("asks for the large publishers' editions first, one at a time, and again after a refusal", async () => {
    library.docs[0] = { title: "The Salt Almanac: A Novel", author_name: ["Mara Vale"], isbn: ["9798000000011", "9781000000016", "9789000000018", "9780900000017", ISBN] }
    known = { "isbn:9780900000017": [{ book: almanac }] }; refusals = 2
    expect(await take()).toMatchObject({ result: "grabbed" })
    expect(terms).toEqual([`isbn:${ISBN}`, `isbn:${ISBN}`, `isbn:${ISBN}`, "isbn:9780900000017"])
  })

  it("looks past a longer title by the same author for the book that was asked for", async () => {
    const workbook = { title: "The Salt Almanac: The Workbook", foreignBookId: "b2", author }, other = "9780100000014"
    library.docs = [{ title: workbook.title, author_name: ["Mara Vale"], isbn: [other] }, { title: "The Salt Almanac", author_name: ["Mara Vale"], isbn: ["9781000000016"] }]
    known = { [`isbn:${other}`]: [{ book: workbook }], "isbn:9781000000016": [{ book: almanac }] }
    expect(await take()).toMatchObject({ result: "grabbed", book: "The Salt Almanac" })
    expect(terms).toEqual(["isbn:9781000000016"])
    books = []; authors = []; library.docs.pop(); known["The Salt Almanac Mara Vale"] = [{ book: almanac }]
    expect(await take()).toMatchObject({ result: "grabbed", book: "The Salt Almanac" })
    books = []; authors = []; delete known["The Salt Almanac Mara Vale"]; refusals = 1; mod.BOOK_LOOK.tries = 1; library.docs[0].isbn.push("9780100000021"); known["isbn:9780100000021"] = [{ book: workbook }]
    expect(await take()).toMatchObject({ result: "which_book", candidates: [{ title: workbook.title }], message: expect.stringContaining("didn't all answer") })
  })

  it.each([
    ["Salt by Star", "Mara Vale", "X.MP3.with.PDF", "Salt by Star by Mara Vale (MP3, copy "],
    ["Salt (A Novel)", "Mara Vale", "X", "Salt (A Novel) by Mara Vale (x, copy "],
    ["Salt", "Stand By Vale", "X.EPUB", "Salt by Stand_By Vale (EPUB, copy "],
    ["Salt (A Novel)", "Stand By Vale", "X.EPUB", "Salt (A Novel) by Stand_By Vale (EPUB, copy "],
    ["Salt", "By Vale", "X.EPUB", "Salt by By_Vale (EPUB, copy "],
    ["Salt (A Novel)", "By Vale", "X.EPUB", "Salt (A Novel) by By_Vale (EPUB, copy "],
    ["Salt (1984)", "By Vale", "X.EPUB", "Salt (1984) by By_Vale (EPUB, copy "],
    ["Salt - Star by Star", "By Vale", "X.EPUB", "Salt - Star by Star by By_Vale (EPUB, copy "],
    ["Salt", "By Vale - Star", "X.EPUB", "Salt by By_Vale - Star (EPUB, copy "],
    ["Salt", "Stand By By Vale", "X.EPUB", "Salt by Stand_By_By_Vale (EPUB, copy "],
    ["Salt", "By-Vale", "X.EPUB", "By-Vale - Salt (EPUB, copy "],
    ["Salt - Star", "By-Vale", "X.EPUB", "By-Vale - Salt - Star (EPUB, copy "],
    ["Salt", "By", "X.EPUB", "By - Salt (EPUB, copy "],
    ["Salt (A Novel)", "Éby Vale", "X.EPUB", "Salt (A Novel) by Éby Vale (EPUB, copy "],
    ["Salt", "Vale By", "X.EPUB", "Salt by Vale_By (EPUB, copy "],
    ["Salt", "By Vale By", "X.EPUB", "Salt by By_Vale_By (EPUB, copy "],
  ])("names %s so that Bookshelf reads it whole", async (title, name, copy, pushed) => {
    shelve({ title }, { authorName: name }); copyName = copy
    expect(await take({ title, author: name })).toMatchObject({ result: "grabbed" })
    expect(posts[0].body.title.slice(0, -9)).toBe(pushed)
    expect(shelfReads(posts[0].body.title)).toEqual({ title, author: name })
    // A year or a format in the mark would be read as the book's.
    expect(posts[0].body.title.slice(-9)).toMatch(/^[bcdfghjklmnpqrst]{8}\)$/u)
  })

  it("shows why the old name is misread, and refuses an author it cannot name safely", async () => {
    expect(shelfReads("Stand By Vale - Salt (EPUB, copy bcdfghjk)")).toEqual({ title: "Stand", author: "Vale - Salt" })
    shelve({ title: "Salt", monitored: false }, { authorName: "Stand-By-Vale", monitored: false })
    expect(await take({ title: "Salt", author: "Stand-By-Vale" })).toMatchObject({ result: "book_author_not_supported", message: expect.stringContaining("can't be grabbed") })
    expect([posts, puts]).toEqual([[], []])
    books = []; authors = []
    known = { [`isbn:${ISBN}`]: [{ book: { title: "Salt", foreignBookId: "b2", author: { foreignAuthorId: "a2", authorName: "Stand-By-Vale" } } }] }
    expect(await take({ title: "Salt", author: "Stand-By-Vale", isbn: ISBN })).toMatchObject({ result: "book_author_not_supported" })
    expect([posts, puts]).toEqual([[], []])
  })

  it.each([
    ["Salt (A Novel)", "By-Vale"],
    ["Salt (1984)", "By-Vale"],
    ["Salt - 1984", "By-Vale"],
    ["Salt by Star", "By-Vale"],
    ["Salt", "By-Vale - Star"],
    ["Salt", "Stand By-Vale"],
  ])("refuses %s by %s before anything is changed, as Bookshelf would read another book", async (title, name) => {
    shelve({ title, monitored: false }, { authorName: name, monitored: false })
    expect(await take({ title, author: name })).toMatchObject({ result: "book_author_not_supported" })
    expect([posts, puts]).toEqual([[], []])
  })

  // Bookshelf refuses a copy whose name is in a blocklisted one's, from the same indexer. Both copies here have the same name there too.
  it("takes another copy after one is blocklisted, and the blocklisted one stays refused", async () => {
    shelve()
    expect(await take()).toMatchObject({ result: "grabbed" })
    blocklist = [posts[0].body.title]
    expect(await take()).toMatchObject({ result: "rejected_by_bookshelf", reasons: ["Release is blocklisted"] })
    expect(await take({ guid: "g:another" })).toMatchObject({ result: "grabbed" })
  })

  it("says a copy is held while the download client is down, and keeps the author on for it", async () => {
    shelve({}, { monitored: false }); pendingAfter = { bookId: 9, title: "x", status: "downloadClientUnavailable" }
    expect(await take()).toMatchObject({ result: "held", reasons: [expect.stringContaining("download client")] })
    expect(authors[0].monitored).toBe(true)
    expect(await take()).toMatchObject({ result: "held" })
    expect(posts).toHaveLength(1)
  })

  it("says a refused book stays wanted only when its author is followed too", async () => {
    answer = { approved: false, temporarilyRejected: false, rejections: ["No"] }
    shelve({ monitored: false })
    expect((await take()).message).toContain("stays wanted")
    shelve({ monitored: false }, { monitored: false })
    expect((await take()).message).toContain("won't look for a copy by itself")
  })

  it("takes nothing when the book is there or on its way, and says how far it is", async () => {
    shelve({ statistics: { bookFileCount: 1 } })
    expect(await take()).toMatchObject({ result: "already_there" })
    shelve(); queue = [{ bookId: 9, title: "x", status: "downloading", downloadId: "D", size: 100, sizeleft: 40 }]
    expect(await take()).toMatchObject({ result: "already_downloading", size_bytes: 100, left_bytes: 40 })
    expect(posts).toEqual([])
  })

  it.each([
    ["another author", () => { library = { docs: [{ title: "The Salt Almanac", author_name: ["Someone Else"], isbn: [ISBN] }] } }, {}, "book_not_found"],
    ["Open Library down", () => { library = null }, {}, "book_lookup_unavailable"],
    ["Bookshelf's own lookup down", () => { known = { down: [] } }, {}, "book_lookup_unavailable"],
    ["an isbn of another book", () => {}, { title: "Fern Tables", isbn: ISBN }, "which_book"],
    ["no author", () => {}, { author: undefined }, "title_and_author_required"],
    ["a wrong isbn", () => {}, { isbn: "12" }, "isbn_not_valid"],
    ["another indexer", () => {}, { indexer_id: 5 }, "indexer_mismatch"],
    ["a copy nobody searched for", () => {}, { guid: "g:2" }, "search_first"],
  ])("changes nothing with %s", async (_, set, over, result) => {
    set()
    expect(await take(over)).toMatchObject({ result })
    expect([posts, puts]).toEqual([[], []])
  })

  it("says why when Bookshelf refuses the copy, has only just grabbed one, or shows no download", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] })
    try {
      answer = { approved: false, temporarilyRejected: false, rejections: ["PDF is not wanted in profile"] }
      expect(await take()).toMatchObject({ result: "rejected_by_bookshelf", reasons: ["PDF is not wanted in profile"] })
      answer = { approved: false, temporarilyRejected: false, rejections: ["Recent grab event in history already meets cutoff: EPUB v1"] }
      vi.setSystemTime("2026-11-02T10:01:00Z")
      const again = await take()
      expect(again).toMatchObject({ result: "already_grabbed", grabbed_at: "2026-11-02T10:00:00Z", message: expect.stringContaining("may not be the one you asked for") })
      expect(again).not.toHaveProperty("title")
      vi.setSystemTime("2026-11-02T13:00:00Z")
      expect(await take()).toMatchObject({ result: "already_grabbed", message: expect.stringContaining("isn't in the downloads now") })
      answer = { approved: true }; fetched = false
      const waiting = take()
      await vi.advanceTimersByTimeAsync(120_000)
      expect(await waiting).toMatchObject({ result: "not_seen" })
    } finally { vi.useRealTimers() }
  })

  it("says so when no book downloader is connected", async () => {
    delete credentials.bookshelf
    await load()
    expect(await take()).toMatchObject({ result: "bookshelf_not_connected", human_action_required: true })
  })
})
