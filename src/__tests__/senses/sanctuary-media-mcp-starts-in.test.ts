// A dub can play first though the file has the original language too (#77): he sees a release's languages when he picks
// it, and once it's on the shelf he reads what Jellyfin starts it with, so nobody is surprised after pressing play.
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const json = (body: unknown, status = 200) => ({ ok: status === 200, status, json: async () => body, text: async () => JSON.stringify(body) })
const audio = (Index: number, Language?: string) => ({ Type: "Audio", Index, Language })
const subtitle = (Index: number, Language: string, IsForced = false) => ({ Type: "Subtitle", Index, Language, IsForced })
const nameOf = (n: number) => `Kite - S02E0${n}.mkv`
const media = (file: string, MediaStreams: unknown[], DefaultAudioStreamIndex: number, DefaultSubtitleStreamIndex = -1) => [{ Path: `/data/tv/Kite/${file}`, MediaStreams, DefaultAudioStreamIndex, DefaultSubtitleStreamIndex }]
const episodeOf = (n: number, streams: unknown[], starts: number, sub?: number) => ({ Id: `e${n}`, MediaSources: media(nameOf(n), streams, starts, sub) })
const DUB_FIRST = [audio(1, "ita"), audio(2, "eng"), subtitle(3, "ita", true)]

describe("media MCP: the language a title starts in", () => {
  let mod: any
  let calls: string[]
  let show: any
  let release: any
  let tmdb: unknown
  let users: any[]
  let jellyfinTitles: any[]
  let filesFor: (user: string) => unknown[]
  let jellyfinStatus: number
  let imported: number[]
  let listed: number[]
  let film: any
  let shows: any[]
  let films: any[]
  let found: any[]

  beforeEach(async () => {
    calls = []
    show = { id: 191, title: "The Kite Show", year: 2019, tmdbId: 83867, tvdbId: 11, monitored: true, originalLanguage: { id: 1, name: "English" }, statistics: { episodeFileCount: 2, episodeCount: 2 } }
    release = { guid: "g1", indexerId: 5, title: "The Kite Show S02E02 ENG ITA 1080p", seeders: 9, size: 2e9, quality: { quality: { name: "WEBDL-1080p" } }, languages: [{ id: 5, name: "Italian" }, { id: 1, name: "English" }], rejections: [], seasonNumber: 2, episodeNumbers: [2] }
    tmdb = { originalLanguage: "en" }
    users = [{ Id: "u1", Name: "Alex", Configuration: {} }, { Id: "u2", Name: "Jordan", Configuration: {} }]
    jellyfinTitles = [{ Id: "other", Name: "The Kite Show", ProviderIds: { Tmdb: "1" } }, { Id: "j1", Name: "Kite Show, The", ProviderIds: { Tmdb: "83867" } }]
    filesFor = () => [episodeOf(2, DUB_FIRST, 1, 3), episodeOf(1, [audio(1, "eng")], 1)]
    imported = [1, 2]
    listed = [1, 2]
    film = { id: 7, title: "A Kite Film", year: 2020, tmdbId: 83867, hasFile: true, monitored: true, isAvailable: true, originalLanguage: { name: "French" }, movieFile: { relativePath: "film.mkv" } }
    shows = [show]
    films = []
    found = [{ id: 83867, mediaType: "tv", name: "The Kite Show", mediaInfo: { tvdbId: 11 } }]
    jellyfinStatus = 200
    const path = join(mkdtempSync(join(tmpdir(), "media-starts-")), "c.json")
    const service = (name: string) => ({ url: `http://${name}`, apiKey: "k" })
    writeFileSync(path, JSON.stringify({ jellyseerr: service("seerr"), sonarr: service("sonarr"), radarr: service("radarr"), prowlarr: service("prowlarr"), jellyfin: service("jellyfin") }))
    process.env.SANCTUARY_MEDIA_CREDENTIALS = path
    process.env.SANCTUARY_MEDIA_STATE = join(mkdtempSync(join(tmpdir(), "media-starts-state-")), "progress.json")
    vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
      calls.push(url)
      const { host, pathname } = new URL(url)
      const at = pathname.replace(/^\/api\/v\d/u, "")
      if (host === "jellyfin") {
        if (jellyfinStatus !== 200) return json({}, jellyfinStatus)
        const asked = new URL(url).searchParams
        if (asked.has("ParentId")) return json({ Items: listed.map((n) => ({ Id: `e${n}`, Path: `/data/tv/Kite/${nameOf(n)}` })) })
        // As Jellyfin does: a search finds only names that hold the words.
        if (at === "/Items") return json({ Items: jellyfinTitles.filter((t) => t.Name.includes(asked.get("searchTerm") ?? "")) })
        if (at === "/Library/VirtualFolders") return json([{ ItemId: "tv", Locations: ["/data/tv"] }])
        if (at === "/Users") return json(users)
        return json({ Items: filesFor(at.split("/")[2]) })
      }
      if (host === "seerr") {
        if (at === "/search" || at.startsWith("/discover")) return json({ results: found, totalPages: 1 })
        if (at.startsWith("/tv/") || at.startsWith("/movie/")) return tmdb ? json(tmdb) : json({}, 500)
        const movie = at.endsWith("/8")
        return json({ id: 9, status: 2, type: movie ? "movie" : "tv", createdAt: "2026-12-25T00:00:00Z", media: { tmdbId: 83867, externalServiceId: movie ? 7 : 191 } })
      }
      if (at === "/indexer") return json([{ id: 1, name: "Idx", enable: true }])
      if (at === "/applications") return json([{ name: "Sonarr", syncLevel: "fullSync" }])
      if (at === "/release") return json((init.method ?? "GET") === "GET" ? [release] : { approved: true })
      if (at === "/queue") return json({ records: [], totalRecords: 0 })
      if (at === "/series") return json(shows)
      if (at === "/movie") return json(films)
      if (at === "/series/191") return json(show)
      if (/^\/series\/\d+$/u.test(at)) return json(shows.find((x) => x.id === Number(at.split("/")[2])))
      if (at === "/episodefile") return json(imported.map((n) => ({ id: 100 + n, relativePath: `Season 02/${nameOf(n)}`, dateAdded: `2026-12-2${n}T00:00:00Z` })))
      if (at === "/episode") return json([1, 2, 3].map((n) => ({ id: n, seasonNumber: 2, episodeNumber: n, episodeFileId: 100 + n })))
      if (at === "/movie/7") return json(film)
      return json([])
    })
    vi.resetModules()
    // @ts-expect-error - untyped hand-written module deployed verbatim
    mod = await import("../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")
    // Its queue never shows a grab, so a grab looks once instead of waiting.
    Object.assign(mod.GRAB_LOOK, { forMs: 0 })
  })
  afterEach(() => { vi.unstubAllGlobals(); delete process.env.SANCTUARY_MEDIA_CREDENTIALS; delete process.env.SANCTUARY_MEDIA_STATE })

  const search = () => mod.mediaReleaseSearch({ kind: "series", service_id: 191, season_number: 2 })
  const grab = () => mod.mediaReleaseGrab({ kind: "series", guid: "g1", indexer_id: 5 })
  const status = (id = 9) => mod.mediaRequestStatus({ request_id: `jellyseerr:${id}` })

  it("a release with a dub first is grabbed, and he is told before anyone presses play", async () => {
    const found = await search()
    expect(found).toMatchObject({ original_language: "English", releases: [{ languages: ["Italian", "English"] }] })
    expect((await grab()).language_note).toMatch(/lists Italian and English, and may start in a dub: the original language is English/u)
    const now = await status()
    expect(now.file.starts_in).toMatchObject({ original_language: "English", files_checked: 2, starts: [
      { audio: "Italian", subtitle: "Italian (forced)", is_original: false, original_in_file: true, files: ["S02E02"], for: "everyone" },
      { audio: "English", subtitle: null, is_original: true, files: ["S02E01"], for: "everyone" },
    ] })
    const said = "Say this before they press play: S02E02 starts in Italian with Italian (forced) subtitles, not English, the original language. They can pick English under Audio while it plays."
    expect(now.file.starts_in.tell_them).toBe(said)
    expect(now.diagnosis.summary).toContain(said)
    expect((await mod.mediaPlayOrResolve({ request_id: "jellyseerr:9" })).starts_in.tell_them).toBe(said)
  })

  it("says nothing extra when the original language starts", async () => {
    release.languages = [{ id: 1, name: "English" }]
    filesFor = () => [1, 2].map((n) => episodeOf(n, [audio(1, "eng"), audio(2, "ita")], 1))
    await search()
    expect((await grab()).language_note).toBeUndefined()
    const { file, diagnosis } = await status()
    expect(file.starts_in).toEqual({ original_language: "English", files_checked: 2, starts: [{ audio: "English", subtitle: null, is_original: true, original_in_file: true, files: ["S02E02", "S02E01"], for: "everyone" }] })
    expect(diagnosis.summary).not.toContain("press play")
  })

  it("a release without the original language says so, and an unlabelled track may be it", async () => {
    release.languages = [{ id: 5, name: "Italian" }]
    await search()
    expect((await grab()).language_note).toMatch(/lists only Italian, not English/u)
    imported = [2]
    filesFor = () => [episodeOf(2, [audio(1, "ita")], 1)]
    expect((await status()).file.starts_in.tell_them).toContain("There is no English audio in the file.")
    filesFor = () => [episodeOf(2, [audio(1, "ita"), audio(2)], 1)]
    expect((await status()).file.starts_in.tell_them).toContain("Another audio track has no language label, so it may be the original.")
  })

  it("asks each person, because Jellyfin remembers the track each of them last played", async () => {
    // Alex once switched to English. Jordan has the same settings, and still gets the dub.
    imported = [2]
    filesFor = (user) => [episodeOf(2, DUB_FIRST, user === "u1" ? 2 : 1)]
    expect((await status()).file.starts_in.tell_them).toContain("S02E02 starts in Italian for Jordan, not English")
  })

  it("asks once for people with the same settings and no remembered tracks, and skips those who can't open it", async () => {
    const forgets = { RememberAudioSelections: false, RememberSubtitleSelections: false }
    users = [{ Id: "u1", Name: "Alex", Configuration: forgets }, { Id: "u2", Name: "Jordan", Configuration: { ...forgets, AudioLanguagePreference: "eng" } }, { Id: "u3", Name: "Sam", Configuration: forgets },
      { Id: "u4", Name: "Gone", Policy: { IsDisabled: true } }, { Id: "u5", Name: "Films only", Policy: { EnableAllFolders: false, EnabledFolders: ["films"] } }]
    imported = [2]
    filesFor = (user) => [episodeOf(2, DUB_FIRST, user === "u2" ? 2 : 1)]
    expect((await status()).file.starts_in.starts.map((w: any) => [w.audio, w.for])).toEqual([["Italian", ["Alex", "Sam"]], ["English", ["Jordan"]]])
    expect(["u3", "u4", "u5"].filter((id) => calls.some((url) => url.includes(`/Users/${id}/`)))).toEqual([])
  })

  it("never puts one person's files on another", async () => {
    // The first file starts in Italian for both, the second only for Jordan.
    filesFor = (user) => [episodeOf(1, DUB_FIRST, 1), episodeOf(2, DUB_FIRST, user === "u2" ? 1 : 2)]
    const said = (await status()).file.starts_in.tell_them
    expect(said).toContain("S02E01 starts in Italian, not English")
    expect(said).toContain("S02E02 starts in Italian for Jordan, not English")
  })

  it("says when Jellyfin hasn't read the newest import, though it has the older ones", async () => {
    imported = [1, 2, 3]
    const now = await status()
    expect(now.file.starts_in).toMatchObject({ files_checked: 2, not_known: expect.stringContaining("hasn't read S02E03 yet") })
    expect(now.diagnosis.summary).toContain("Look again before saying it's ready.")
    // A film whose file was replaced: Jellyfin still has the old one.
    jellyfinTitles = [{ Id: "m1", Name: "A Kite Film", ProviderIds: { Tmdb: "83867" } }]
    filesFor = () => [{ Id: "m1", MediaSources: media("old.mkv", [audio(1, "fre")], 1) }]
    expect((await status(8)).file.starts_in).toMatchObject({ files_checked: 0, not_known: expect.stringContaining("hasn't read the newest file") })
  })

  it("finds the title by its id when Jellyfin spells it another way", async () => {
    jellyfinTitles = [{ Id: "other", Name: "The Kite Show", ProviderIds: { Tmdb: "1" } }, { Id: "j1", Name: "Kites", ProviderIds: { Tvdb: "11" } }]
    expect((await status()).file.starts_in.tell_them).toContain("S02E02 starts in Italian")
    jellyfinTitles = []
    expect((await status()).file.starts_in.not_known).toContain("doesn't list this title")
  })

  it.each([["Norwegian", "nob"], ["Bengali", "ben"], ["Tagalog", "tgl"], ["Chinese", "yue"], ["Flemish", "dut"], ["Portuguese (Brazil)", "por"]])("%s is the original when the track says %s", async (name, code) => {
    show.originalLanguage = { name }
    filesFor = () => [1, 2].map((n) => episodeOf(n, [audio(1, code)], 1))
    const { starts, tell_them: told } = (await status()).file.starts_in
    expect(starts).toMatchObject([{ is_original: true, original_in_file: true }])
    expect(told).toBeUndefined()
  })

  it("claims nothing it can't know: an unsure original language, an unlabelled first track, a Jellyfin that is down", async () => {
    tmdb = { originalLanguage: "ko" }
    expect(await search()).toMatchObject({ original_language: "unclear, TMDB says ko" })
    expect((await grab()).language_note).toBeUndefined()
    expect((await status()).file.starts_in.tell_them).toBeUndefined()
    tmdb = { originalLanguage: "en" }
    imported = [2]
    filesFor = () => [episodeOf(2, [audio(1, "und"), audio(2, "eng")], 1)]
    const unlabelled = (await status()).file.starts_in
    expect(unlabelled.starts[0]).toMatchObject({ audio: null, is_original: null })
    expect(unlabelled.tell_them).toBeUndefined()
    jellyfinStatus = 503
    const down = await status()
    expect(down.file.starts_in.not_known).toContain("couldn't be read")
    expect(down.found).toBe(true)
  })

  it("a Jellyfin that hangs costs the answer 8 seconds, not the whole answer", async () => {
    const answers = globalThis.fetch
    vi.stubGlobal("fetch", (url: string, init: any) => (url.startsWith("http://jellyfin/") ? new Promise(() => {}) : answers(url, init)))
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      const asked = status()
      await vi.advanceTimersByTimeAsync(8000)
      expect(await asked).toMatchObject({ found: true, file: { starts_in: { not_known: expect.stringContaining("took too long") } } })
    } finally { vi.useRealTimers() }
  })

  it("a film made in French that starts in French is fine, and in English is not", async () => {
    jellyfinTitles = [{ Id: "m1", Name: "A Kite Film", ProviderIds: { Tmdb: "83867" } }]
    filesFor = () => [{ Id: "m1", MediaSources: media("film.mkv", [audio(1, "fre"), audio(2, "eng")], 1) }]
    expect((await status(8)).file.starts_in).toMatchObject({ original_language: "French", starts: [{ audio: "French", is_original: true }] })
    filesFor = () => [{ Id: "m1", MediaSources: media("film.mkv", [audio(1, "eng"), audio(2, "fre")], 1) }]
    expect((await status(8)).file.starts_in.tell_them).toContain("It starts in English, not French, the original language. They can pick French under Audio while it plays.")
  })

  it("asks Jellyfin nothing about a title that isn't on the shelf, or while it fixes a download", async () => {
    await mod.mediaDiagnoseAndFix({ request_id: "jellyseerr:9", action: "report_only" })
    show.statistics.episodeFileCount = 0
    expect((await status()).file.starts_in).toBeUndefined()
    expect(calls.some((url) => url.startsWith("http://jellyfin/Users"))).toBe(false)
  })

  describe("searching for a title by name (#182)", () => {
    const find = (a: Record<string, unknown> = {}) => mod.mediaSearch({ query: "the kite show", ...a })
    const SAID = "Say this before they press play: S02E02 starts in Italian with Italian (forced) subtitles, not English, the original language. They can pick English under Audio while it plays."

    it("says it starts in a dub, and not only that it's on the shelf", async () => {
      const answer = await find()
      expect(answer.items[0]).toMatchObject({ title: "The Kite Show", on_shelf: true })
      expect(answer.before_saying_ready).toBe(`The Kite Show (2019): ${SAID}`)
    })

    it("says it for a title found by another of its names", async () => {
      const answer = await find({ query: "Drachenserie" })
      expect(answer.library_matches).toEqual([])
      expect(answer.before_saying_ready).toContain(SAID)
    })

    it("says it for a film", async () => {
      jellyfinTitles = [{ Id: "f1", Name: "A Kite Film", ProviderIds: { Tmdb: "83867" } }]
      films = [film]
      shows = []
      found = []
      filesFor = () => [{ Id: "f1", MediaSources: [{ Path: "/data/films/film.mkv", MediaStreams: [audio(1, "eng"), audio(2, "fre")], DefaultAudioStreamIndex: 1, DefaultSubtitleStreamIndex: -1 }] }]
      expect((await find({ query: "a kite film" })).before_saying_ready).toBe("A Kite Film (2020): Say this before they press play: It starts in English, not French, the original language. They can pick French under Audio while it plays.")
    })

    it("adds nothing when it starts in the original language", async () => {
      filesFor = () => [1, 2].map((n) => episodeOf(n, [audio(1, "eng"), audio(2, "ita")], 1))
      expect(await find()).not.toHaveProperty("before_saying_ready")
    })

    it("with several titles they could mean, says where to look and reads none of them", async () => {
      shows = [1, 2, 3].map((n) => ({ ...show, id: 190 + n, tmdbId: 83866 + n, title: `Kite Story ${n}` }))
      jellyfinTitles = []
      const answer = await find({ query: "kite" })
      expect(answer.library_matches).toHaveLength(3)
      expect(answer.before_saying_ready).toMatch(/Once you know which one they mean, media_request_status does/u)
      expect(calls.some((url) => url.includes("/Users"))).toBe(false)
    })

    it("browsing, a title that isn't on the shelf, and a search for missing ones ask Jellyfin nothing about languages", async () => {
      expect(await mod.mediaSearch({ genres: ["Drama"] })).not.toHaveProperty("before_saying_ready")
      expect(await find({ on_shelf: false })).not.toHaveProperty("before_saying_ready")
      show.statistics = { episodeFileCount: 0, episodeCount: 2 }
      jellyfinTitles = []
      expect(await find()).not.toHaveProperty("before_saying_ready")
      expect(calls.some((url) => url.includes("/Users"))).toBe(false)
    })

    it("still answers when Jellyfin is down, and says the language wasn't read", async () => {
      jellyfinStatus = 500
      const answer = await find()
      expect(answer.items[0].on_shelf).toBe(true)
      expect(answer.before_saying_ready).toMatch(/What it starts with couldn't be read/u)
    })

    const HINT = /Once you know which one they mean, media_request_status does/u

    it("checks both shows when a remake has the same name", async () => {
      shows = [{ ...show, id: 190, year: 1978, tmdbId: 5, tvdbId: 5 }, { ...show, title: "The Kite Show (2019)" }]
      jellyfinTitles = [{ Id: "j0", Name: "The Kite Show", ProductionYear: 1978, ProviderIds: { Tmdb: "5" } }, jellyfinTitles[1]]
      const { before_saying_ready: said } = await find()
      expect(said).toContain("The Kite Show (1978): ")
      expect(said).toContain(`The Kite Show (2019): ${SAID}`)
      expect(said).not.toContain("(2019) (2019)")
    })

    it("doesn't warn about another show when the one they named isn't on the shelf", async () => {
      shows = [{ ...show, id: 190, title: "Kite", tmdbId: 5, tvdbId: 5, statistics: { episodeFileCount: 0 } }, show]
      jellyfinTitles = []
      expect((await find({ query: "kite" })).before_saying_ready).toMatch(HINT)
    })

    it("says a title only Jellyfin has wasn't checked", async () => {
      jellyfinTitles = [{ Id: "j9", Type: "Series", Name: "Kite", ProviderIds: { Tmdb: "5" } }]
      found = []
      expect((await find({ query: "Kite" })).before_saying_ready).toBe("Kite: It was read from Jellyfin and not Sonarr, so the language it starts in wasn't checked.")
    })

    it("a similar name doesn't hide the show they know by another name", async () => {
      shows = [show, { ...show, id: 190, title: "Drachenserie Extra", tmdbId: 5, tvdbId: 5 }]
      expect((await find({ query: "Drachenserie" })).before_saying_ready).toContain(`The Kite Show (2019): ${SAID}`)
    })

    it("says so when the original language isn't certain, or the first track has no label", async () => {
      tmdb = null
      expect((await find()).before_saying_ready).toContain("S02E02 starts in Italian, and the original language isn't certain (unclear, TMDB says no answer).")
      tmdb = { originalLanguage: "en" }
      filesFor = () => [1, 2].map((n) => episodeOf(n, [audio(1), audio(2, "eng")], 1))
      expect((await find()).before_saying_ready).toBe("The Kite Show (2019): Jellyfin doesn't say which language S02E02, S02E01 start in.")
    })

    it("keeps to the years they asked for", async () => {
      shows = [1, 2, 3].map((n) => ({ ...show, id: 188 + n, year: 1999 + 10 * (n - 1), tmdbId: n === 3 ? 83867 : n, tvdbId: n === 3 ? 11 : n + 100 }))
      expect((await find({ year_range: [2015, 2024] })).before_saying_ready).toBe(`The Kite Show (2019): ${SAID}`)
      expect(await find({ year_range: [1950, 1960] })).not.toHaveProperty("before_saying_ready")
    })

    it("doesn't warn about another show when the library has never had the one they named", async () => {
      jellyfinTitles = []
      found = [{ id: 5, mediaType: "movie", title: "Kite", releaseDate: "2001-01-01" }]
      expect((await find({ query: "kite" })).before_saying_ready).toMatch(HINT)
      const onlyOnShelf = await find({ query: "kite", on_shelf: true })
      expect(onlyOnShelf.items).toEqual([])
      expect(onlyOnShelf.before_saying_ready).toMatch(HINT)
    })

    it("a year they gave has to fit", async () => {
      shows = [{ ...show, id: 190, year: 1978, tmdbId: 5, tvdbId: 5, statistics: { episodeFileCount: 0 } }, show]
      expect((await find({ query: "The Kite Show (1978)" })).before_saying_ready).toMatch(HINT)
      shows = [show] // and when nobody has the 1978 one
      expect((await find({ query: "The Kite Show (1978)" })).before_saying_ready).toMatch(HINT)
      expect((await find({ query: "The Kite Show (2019)" })).before_saying_ready).toBe(`The Kite Show (2019): ${SAID}`)
    })

    it("a show found only by its description is a guess, and one Jellyseerr finds too is warned about once", async () => {
      show.overview = "A dragonfly learns to fly."
      jellyfinTitles = [{ Id: "j1", Name: "Kite Show, The", ProviderIds: { Tmdb: "83867" } }]
      expect((await find({ query: "dragonfly documentary" })).before_saying_ready).toBe(`The Kite Show (2019): ${SAID}`)
      found = [{ id: 5, mediaType: "movie", title: "Dragonfly", releaseDate: "2002-01-01" }]
      expect((await find({ query: "dragonfly" })).before_saying_ready).toMatch(HINT)
    })

    it("still answers when Jellyfin hangs", async () => {
      const answers = globalThis.fetch
      const within = AbortSignal.timeout.bind(AbortSignal)
      vi.spyOn(AbortSignal, "timeout").mockImplementation(() => within(20))
      vi.stubGlobal("fetch", (url: string, init: any) => (url.startsWith("http://jellyfin/") ? new Promise((_, no) => init.signal.addEventListener("abort", () => no(init.signal.reason))) : answers(url, init)))
      try {
        const answer = await find()
        expect(answer.items[0].on_shelf).toBe(true)
        expect(answer.before_saying_ready).toMatch(/^The Kite Show \(2019\): (?:What it starts with couldn't be read|Jellyfin took too long to answer, so what it starts with wasn't checked)/u)
      } finally { vi.restoreAllMocks() }
    })
  })

  describe("a title searched with its episode or year (#185)", () => {
    const search = (query: string, a: Record<string, unknown> = {}) => mod.mediaSearch({ query, ...a })
    // As Jellyseerr does: a search finds only titles that hold every word.
    beforeEach(() => {
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", async (url: string, init: any) => {
        const { host, pathname, searchParams } = new URL(url)
        if (host !== "seerr" || !pathname.endsWith("/search")) return answers(url, init)
        calls.push(url)
        const words = searchParams.get("query")!.toLowerCase().split(" ")
        return json({ results: found.filter((f) => words.every((w) => (f.name ?? f.title).toLowerCase().includes(w))) })
      })
    })

    it.each(["The Kite Show S02E02", "the kite show s2e2", "The Kite Show 2x02", "The Kite Show season 2", "The Kite Show, season 2, episode 2", "The Kite Show season two episode two", "The Kite Show - S02",
      "episode 2 of The Kite Show", "season 2 episode 2 of the kite show", "The Kite Show 2019", "The Kite Show (2019) S02E02", "Kite Shwo S02E02",
      "The Kite Show (S02E02)", "The Kite Show [S02E02]", "The Kite Show S02E02?", "The Kite Show [2019]", "2019 The Kite Show", "The.Kite.Show.S02E02",
      "The Kite Show second season", "2nd season of The Kite Show", "second episode of The Kite Show", "The Kite Show episodes 1 and 2", "The Kite Show from 2019", "The Kite Show '19", "The.Kite.Show.S02E02.1080p.WEB.h264"])("finds it for %s", async (query) => {
      // Two shows of one name both fit a slip, so only this one is there.
      if (query.includes("Shwo")) jellyfinTitles = [{ Id: "j1", Type: "Series", Name: "The Kite Show", ProviderIds: { Tmdb: "83867" } }]
      const answer = await search(query)
      expect(answer.library_matches[0]).toMatchObject({ title: "The Kite Show", service_id: 191, has_file: true })
      expect(answer.before_saying_ready).toContain("S02E02 starts in Italian")
      if (!query.includes("Shwo")) expect(answer.items[0]).toMatchObject({ title: "The Kite Show", on_shelf: true })
    })

    it("finds a show by the year of a later season", async () => {
      const answer = await search("The Kite Show 2025")
      expect(answer.library_matches[0]).toMatchObject({ title: "The Kite Show", match: "exact" })
      expect(answer.before_saying_ready).toContain("The Kite Show (2019): Say this")
    })

    it("lists a title of another year as that, and never answers for it", async () => {
      jellyfinTitles = [jellyfinTitles[1]]
      const answer = await search("The Kite Show 1978")
      expect(answer.library_matches[0]).toMatchObject({ title: "The Kite Show", year: 2019, match: "other_year" })
      expect(answer.before_saying_ready).toMatch(/Once you know which one they mean/u)
    })

    it("never answers for an older show when the one of that year isn't on the shelf", async () => {
      found.push({ id: 9, mediaType: "tv", name: "The Kite Show", firstAirDate: "2025-01-01" })
      expect((await search("The Kite Show 2025")).before_saying_ready).toMatch(/Once you know which one they mean/u)
    })

    it("a title that ends in a number of its own stays whole", async () => {
      films = [{ ...film, title: "Kite Runner 2049", year: 2017 }, { ...film, id: 8, tmdbId: 6, title: "Kite Runner", year: 1982 }]
      expect((await search("Kite Runner 2049")).library_matches.map((m: any) => m.title)).toEqual(["Kite Runner 2049"])
      films = [films[1]]
      found = [{ id: 5, mediaType: "movie", title: "Kite Runner 2049", releaseDate: "2017-01-01" }]
      const missing = await search("Kite Runner 2049")
      expect(missing.library_matches).toEqual([])
      expect(missing.items.map((i: any) => i.title)).toEqual(["Kite Runner 2049"])
      expect((await search("1917")).library_matches).toEqual([])
    })

    const AGAIN = /Once you know which one they mean/u
    const other = (more: object) => ({ ...show, id: 192, tmdbId: 77, tvdbId: 77, ...more })

    it("a film is never the answer when they named an episode or season", async () => {
      jellyfinTitles = []
      films = [{ ...film, title: "The Kite Show", year: 2001, tmdbId: 5 }]
      shows = []
      const answer = await search("The Kite Show season 2")
      expect(answer.library_matches[0]).toMatchObject({ kind: "movie", match: "other_kind" })
      expect(answer.before_saying_ready).toMatch(AGAIN)
      shows = [show]
      expect((await search("The Kite Show season 2")).library_matches.map((m: any) => [m.kind, m.match])).toEqual([["series", "exact"], ["movie", "other_kind"]])
    })

    it.each([["Reply 1988 S01E03", "Reply 1988", "Reply"], ["Space: 1999 S01E03", "Space: 1999", "Space"], ["3x3 Eyes S01E02", "3x3 Eyes", "Eyes Wide Shut"]])("%s loses only its episode", async (query, title, similar) => {
      jellyfinTitles = [{ Id: "j1", Name: title, ProviderIds: { Tmdb: "83867" }, Type: "Series" }]
      shows = [other({ title: similar, year: 1988 }), { ...show, title, year: 2015 }]
      const answer = await search(query)
      expect(answer.library_matches.map((m: any) => [m.title, m.match])).toEqual([[title, "exact"]])
      expect(answer.before_saying_ready).toContain(`${title} (2015): Say this`)
      // and when only Jellyseerr knows it, the similar one isn't the answer
      shows = [shows[0]]
      jellyfinTitles = []
      found = [{ id: 5, mediaType: "tv", name: title, firstAirDate: "2015-01-01" }]
      const missing = await search(query)
      expect(missing.library_matches).toEqual([])
      expect(missing).not.toHaveProperty("before_saying_ready")
    })

    it("another number is another title, not a typo", async () => {
      jellyfinTitles = []
      shows = []
      films = [{ ...film, title: "Death Race", year: 2008 }, { ...film, id: 8, tmdbId: 6, title: "Death Race 2000", year: 1975 }]
      for (const query of ["Death Race 2008", "Death Race (2008)"]) {
        const answer = await search(query)
        expect(answer.library_matches[0]).toMatchObject({ title: "Death Race", year: 2008, match: "exact" })
        expect(answer.before_saying_ready).toMatch(/^Death Race \(2008\): /u)
        expect(answer.before_saying_ready).not.toContain("2000")
      }
    })

    it.each([["Seven", "Se7en"], ["Se7en", "Seven"], ["Numbers S01E03", "Numb3rs"]])("%s still finds %s", async (query, title) => {
      jellyfinTitles = []
      shows = [{ ...show, title }]
      expect((await search(query)).library_matches[0]).toMatchObject({ title, match: "fuzzy" })
    })

    it("a show that only comes close isn't the answer when a film fits too", async () => {
      jellyfinTitles = []
      found = []
      shows = [{ ...show, title: "Star Wars: The Clone Wars", year: 2008 }]
      expect((await search("Star Wars Episode 1")).before_saying_ready).toMatch(/^Star Wars: The Clone Wars \(2008\): /u) // no film in sight
      films = [{ ...film, title: "Star Wars", year: 1977, tmdbId: 5 }]
      expect((await search("Star Wars Episode 1")).before_saying_ready).toMatch(AGAIN)
      films = []
      found = [{ id: 6, mediaType: "movie", title: "Star Wars: Episode III", releaseDate: "2005-01-01" }]
      expect((await search("Star Wars Episode 3")).before_saying_ready).toMatch(AGAIN)
    })

    it("only a film that comes close isn't the answer to an episode", async () => {
      jellyfinTitles = []
      found = []
      shows = []
      films = [{ ...film, title: "The Kite Show Movie", year: 2001, tmdbId: 5 }]
      expect((await search("The Kite Show S02E02")).before_saying_ready).toMatch(AGAIN)
    })

    it("a film with the year in its name doesn't hide the show", async () => {
      found.push({ id: 5, mediaType: "movie", title: "The Kite Show 2019" })
      expect((await search("The Kite Show 2019 S02E02")).library_matches[0]).toMatchObject({ service_id: 191 })
    })

    it("a film on the shelf with the year in its name doesn't hide the show either (#188)", async () => {
      films = [{ ...film, title: "The Kite Show 2019", tmdbId: 5 }]
      expect((await search("The Kite Show 2019 S02E02")).library_matches[0]).toMatchObject({ service_id: 191 })
    })

    it("a show that only comes close isn't the answer when Jellyseerr couldn't say what else there is (#188)", async () => {
      jellyfinTitles = []
      shows = [{ ...show, title: "Star Wars: The Clone Wars", year: 2008 }]
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", (url: string, init: any) => (url.startsWith("http://seerr/") && new URL(url).searchParams.get("query") === "Star Wars" ? Promise.reject(new Error("slow")) : answers(url, init)))
      expect((await search("Star Wars Episode 3")).before_saying_ready).toMatch(AGAIN)
    })

    it("gives the extra Jellyseerr search 5 seconds, not 45", async () => {
      const waits = new Map<AbortSignal, number>()
      const within = AbortSignal.timeout.bind(AbortSignal)
      vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => { const s = within(ms); waits.set(s, ms); return s })
      const answers = globalThis.fetch, seen: any[] = []
      vi.stubGlobal("fetch", (url: string, init: any) => { if (url.startsWith("http://seerr/") && url.includes("/search?")) seen.push(waits.get(init.signal)); return answers(url, init) })
      try { await search("The Kite Show S02E02") } finally { vi.restoreAllMocks() }
      expect(seen).toEqual([expect.any(Number), 5000])
    })

    it("of two shows with one name, answers for the one of that year", async () => {
      shows = [other({ title: "The Kite Show", year: 1978 }), show]
      const { before_saying_ready: said } = await search("The Kite Show 2019")
      expect(said).toMatch(/^The Kite Show \(2019\): Say this/u)
      expect(said).not.toContain("1978")
    })

    it("a film Jellyseerr knows by the whole words doesn't hide a show that was asked for", async () => {
      found.push({ id: 5, mediaType: "movie", title: "The Kite Show 2019" })
      expect((await search("The Kite Show 2019", { kind: "series" })).library_matches[0]).toMatchObject({ service_id: 191 })
    })

    it("leaves out Jellyseerr's titles of another year", async () => {
      found.push({ id: 5, mediaType: "movie", title: "The Kite Show", releaseDate: "1950-01-01" })
      expect((await search("The Kite Show 2019")).items.map((i: any) => i.tmdb_id)).toEqual([83867])
    })

    it("when Jellyseerr answers only the first search, still finds the show, says so, and doesn't guess the year", async () => {
      jellyfinTitles = [jellyfinTitles[1]]
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", (url: string, init: any) => {
        const { host, searchParams } = new URL(url)
        return host === "seerr" && searchParams.get("query") === "The Kite Show" ? Promise.reject(new Error("slow")) : answers(url, init)
      })
      const answer = await search("The Kite Show 2025")
      expect(answer.library_matches[0]).toMatchObject({ service_id: 191 })
      expect(answer.notes.join()).toContain("jellyseerr_unavailable")
      expect(answer.before_saying_ready).toMatch(AGAIN)
      expect((await search("The Kite Show S02E02")).before_saying_ready).toContain("The Kite Show (2019): Say this")
    })

    it("asks a silent Jellyfin for the title only once, and keeps the note about it", async () => {
      jellyfinStatus = 500
      const answer = await search("The Kite Show 2019 S02E02")
      expect(answer.library_matches[0]).toMatchObject({ service_id: 191 })
      expect(answer.notes.join()).toContain("jellyfin_unavailable")
      const terms = calls.filter((c) => c.startsWith("http://jellyfin/")).map((c) => new URL(c).searchParams).filter((q) => q.get("Limit") === "25" && q.get("IncludeItemTypes") === "Series,Movie")
      expect(terms).toHaveLength(1)
    })

    it("still says when nothing has that name", async () => {
      expect(await search("Glass Orchard S01E03")).toMatchObject({ matched: 0, library_matches: [], lookup_candidates: [] })
    })
  })

  describe("a Jellyfin that is slow (#349)", () => {
    const slowest = async (ask: () => Promise<any>, wait: (url: URL, nth: number) => number) => {
      vi.useFakeTimers()
      const answers = globalThis.fetch
      let nth = 0
      const limits = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
        const limit = new AbortController()
        setTimeout(() => limit.abort(Object.assign(new Error("late"), { name: "TimeoutError" })), ms)
        return limit.signal
      })
      try {
        vi.stubGlobal("fetch", (url: string, init: any) => {
          const u = new URL(url)
          if (u.host !== "jellyfin") return answers(url, init)
          const ms = wait(u, nth++)
          return new Promise((done, no) => {
            const answer = setTimeout(() => done(answers(url, init)), ms)
            init.signal.addEventListener("abort", () => { clearTimeout(answer); no(init.signal.reason) })
          })
        })
        const began = start = Date.now()
        let took = 0
        const asked = ask().then((x) => { took = Date.now() - began; return x })
        await vi.advanceTimersByTimeAsync(90_000)
        return { answer: JSON.stringify(await asked), took }
      } finally { limits.mockRestore(); vi.useRealTimers(); vi.stubGlobal("fetch", answers) }
    }
    const title = (u: URL) => u.searchParams.has("searchTerm")
    let start = 0

    it.each([
      ["answers at once", () => 0, true],
      ["misses only the first question", (_: URL, nth: number) => (nth === 0 ? 1e6 : 0), true],
      ["takes six seconds over a title", (u: URL) => (title(u) ? 6000 : 0), true],
      ["wakes after six seconds", () => Math.max(0, 6000 - (Date.now() - start)), true],
      ["wakes after seven and a half", () => Math.max(0, 7500 - (Date.now() - start)), true],
      ["takes over two seconds each time and misses the first", (_: URL, nth: number) => (nth === 0 ? 1e6 : 2200), true],
      ["never answers", () => 1e6, false],
    ] as Array<[string, (u: URL, nth: number) => number, boolean]>)("still says what the title starts in when it %s", async (_, wait, warned) => {
      films = [{ ...film, title: "Red Barn" }]
      shows = []
      found = [{ id: 83867, mediaType: "movie", title: "Red Barn" }]
      jellyfinTitles = [{ Id: "j1", Name: "Red Barn", Type: "Movie", ProviderIds: { Tmdb: "83867" } }]
      filesFor = () => [{ Id: "j1", MediaSources: [{ Path: "/data/movies/film.mkv", MediaStreams: [audio(1, "eng"), audio(2, "fra")], DefaultAudioStreamIndex: 1, DefaultSubtitleStreamIndex: -1 }] }]
      for (const ask of [() => mod.mediaPlayOrResolve({ title: "Red Barn" }), () => mod.mediaRequestStatus({ title: "Red Barn" }), () => mod.mediaSearch({ query: "Red Barn" })]) {
        const { answer, took } = await slowest(ask, wait)
        if (warned) expect(answer).toMatch(/French[^"]*English|English[^"]*French/u)
        else {
          expect(answer).toContain("Jellyfin took too long to answer, so what it starts with wasn't checked.")
          expect(took).toBeLessThan(9500)
        }
        expect(answer).not.toContain("did not respond: timeout\"")
      }
    })
  })

  it.each([["/episodefile", "Sonarr"], ["/Users", "Jellyfin"], ["/tv/83867", "Jellyseerr"]])("when %s never answers, says it was %s (#186)", async (path, app) => {
    vi.useFakeTimers()
    try {
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", (url: string, init: any) => (new URL(url).pathname.endsWith(path) ? new Promise(() => {}) : answers(url, init)))
      const asked = mod.mediaSearch({ query: "the kite show" })
      await vi.advanceTimersByTimeAsync(60_000)
      expect((await asked).before_saying_ready).toBe(`The Kite Show (2019): ${app} took too long to answer, so what it starts with wasn't checked.`)
    } finally { vi.useRealTimers() }
  })

  it("names Radarr for a film", async () => {
    films = [film]; shows = []; found = []; jellyfinTitles = [{ Id: "f1", Name: "A Kite Film", ProviderIds: { Tmdb: "83867" }, Type: "Movie" }]
    const answers = globalThis.fetch
    vi.stubGlobal("fetch", (url: string, init: any) => (new URL(url).host === "radarr" ? Promise.resolve(json({}, 500)) : answers(url, init)))
    jellyfinTitles[0].Name = "a kite film"
    expect((await mod.mediaSearch({ query: "a kite film" })).before_saying_ready).toContain("It was read from Jellyfin and not Radarr")
  })

  it("for a film, names Jellyfin when that is the slow one (#186)", async () => {
    films = [film]; shows = []; found = []
    jellyfinTitles = [{ Id: "f1", Name: "A Kite Film", ProviderIds: { Tmdb: "83867" }, Type: "Movie" }]
    vi.useFakeTimers()
    try {
      const answers = globalThis.fetch
      vi.stubGlobal("fetch", (url: string, init: any) => (url.startsWith("http://jellyfin/") && url.includes("/Users") ? new Promise(() => {}) : answers(url, init)))
      const asked = mod.mediaSearch({ query: "a kite film" })
      await vi.advanceTimersByTimeAsync(60_000)
      expect((await asked).before_saying_ready).toContain("Jellyfin took too long to answer") // Radarr's file came with the film, so it's never the slow one
    } finally { vi.useRealTimers() }
  })

  it("names the app that took most of the time, not the one asked last (#186)", async () => {
    vi.useFakeTimers()
    try {
      const answers = globalThis.fetch
      const after = (ms: number, url: string, init: any) => new Promise((done) => { setTimeout(() => done(answers(url, init)), ms) })
      vi.stubGlobal("fetch", (url: string, init: any) => (url.includes("/episodefile") ? after(7700, url, init) : url.startsWith("http://jellyfin/") ? after(250, url, init) : answers(url, init)))
      const asked = mod.mediaSearch({ query: "the kite show" })
      await vi.advanceTimersByTimeAsync(60_000)
      expect((await asked).before_saying_ready).toContain("Sonarr took too long to answer")
    } finally { vi.useRealTimers() }
  })

  it("when Sonarr is down, doesn't say it lacks what Jellyfin has (#186)", async () => {
    jellyfinTitles = [{ ...jellyfinTitles[1], Name: "The Kite Show", Type: "Series" }]
    const answers = globalThis.fetch
    vi.stubGlobal("fetch", (url: string, init: any) => (new URL(url).host === "sonarr" ? Promise.resolve(json({}, 500)) : answers(url, init)))
    expect((await mod.mediaSearch({ query: "The Kite Show" })).before_saying_ready).toContain("It was read from Jellyfin and not Sonarr")
  })
})
