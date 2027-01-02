import { createHash } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// The media MCP is a hand-written standalone .mjs deployed into the bundle as-is;
// it has no TypeScript types. It is imported here for its two pure exports, which
// are the deterministic core the agent must never have to reason out itself.
// @ts-expect-error - untyped hand-written module deployed verbatim
import { classifyStall, computeDownloadState, diagnose, queueRowView, shelfItem } from "../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs"

const GB = 1073741824
const hoursAgo = (now: number, h: number) => new Date(now - h * 3_600_000).toISOString()

function baseResult(over: Record<string, unknown> = {}) {
  return {
    file: { on_shelf: false },
    search: { grab_attempts: 1, last_grab_title: "Some Release", monitored: true },
    download: { active_downloads: 0, active_items: 0, states: [], tracked_states: [], errors: [], size_left_bytes: 0, size_total_bytes: 0, percent_complete: null, stalled: false, stalled_items: [] },
    ...over,
  }
}
const healthyChain = { healthy: true, problems: [] }

// What was turned down is written to the audit file, which by default is in the bundle itself.
beforeEach(() => { process.env.SANCTUARY_MEDIA_AUDIT = join(mkdtempSync(join(tmpdir(), "media-audit-")), "audit.ndjson") })
afterEach(() => { delete process.env.SANCTUARY_MEDIA_AUDIT })

// What Sonarr 4 answers on /manualimport: with a seriesId it ignores the download and lists what is on that show's shelf;
// by the download alone it lists the download's files, each carrying its id.
const SHELF_FILE = { path: "/media/Kite/Season 02/Kite.S02E01.mkv", name: "Kite.S02E01", seasonNumber: 2, episodes: [], downloadId: null, rejections: [] }
const manualImportAnswer = (url: string, files: any[]) => {
  const query = new URL(url).searchParams
  return query.has("seriesId") ? [SHELF_FILE] : files.map((f) => ({ downloadId: query.get("downloadId"), ...f }))
}

describe("media MCP — computeDownloadState", () => {
  const now = Date.parse("2026-09-22T00:00:00.000Z")

  it("counts a season pack once per download, not once per queue row", () => {
    // Three episode rows sharing one downloadId: summing rows would report the
    // pack at 3x its real size. Progressing, so not stalled.
    const rows = [1, 2, 3].map((n) => ({ id: n, downloadId: "pack-1", status: "downloading", trackedDownloadState: "downloading", size: 15 * GB, sizeleft: 5 * GB, added: hoursAgo(now, 1) }))
    const d = computeDownloadState(rows, now)
    expect(d.active_downloads).toBe(1)
    expect(d.active_items).toBe(3)
    expect(d.size_total_bytes).toBe(15 * GB)
    expect(d.stalled).toBe(false)
  })

  it("reports a release at zero bytes past the stall window as stalled", () => {
    // The exact production shape from 2026-09-21: 2.17 GB, nothing downloaded, 30h old.
    const rows = [{ id: 1356738359, downloadId: "abc", status: "downloading", trackedDownloadState: "downloading", title: "Autumn.in.Old.Harbour.2000.1080p.BluRay", size: 2166264964, sizeleft: 2166264964, added: hoursAgo(now, 30) }]
    const d = computeDownloadState(rows, now)
    expect(d.stalled).toBe(true)
    expect(d.percent_complete).toBe(0)
    expect(d.stalled_items).toHaveLength(1)
    expect(d.stalled_items[0]).toMatchObject({ age_hours: 30, size_gb: 2.02, queue_id: 1356738359 })
  })

  it("does not call a fresh zero-byte grab stalled inside the window", () => {
    const rows = [{ id: 1, downloadId: "x", status: "queued", size: 2 * GB, sizeleft: 2 * GB, added: hoursAgo(now, 2) }]
    expect(computeDownloadState(rows, now).stalled).toBe(false)
  })

  it("does not call a download stalled while it is making progress, however old", () => {
    const rows = [{ id: 1, downloadId: "x", status: "downloading", size: 4 * GB, sizeleft: 1 * GB, added: hoursAgo(now, 48) }]
    expect(computeDownloadState(rows, now).stalled).toBe(false)
  })

  it("computes percent complete from deduplicated totals", () => {
    const rows = [{ id: 1, downloadId: "x", status: "downloading", size: 100, sizeleft: 25, added: hoursAgo(now, 1) }]
    expect(computeDownloadState(rows, now).percent_complete).toBe(75)
  })

  it("is empty and quiet with no queue rows", () => {
    const d = computeDownloadState([], now)
    expect(d.active_downloads).toBe(0)
    expect(d.stalled).toBe(false)
    expect(d.percent_complete).toBeNull()
  })
})

describe("media MCP — one stall classification", () => {
  const now = Date.parse("2026-10-08T03:02:00Z")
  const kite = { id: 1, seriesId: 191, size: 5914587502, sizeleft: 1426063360, title: "The Kite Show [Season 2] (2020) [WEB-DL 1080p]", estimatedCompletionTime: "2026-10-08T03:02:00Z", added: "2026-10-05T12:38:51Z", status: "downloading", trackedDownloadStatus: "ok", trackedDownloadState: "downloading", statusMessages: [], downloadId: "0A1B2C3D4E5F60718293A4B5C6D7E8F901234567", protocol: "torrent", downloadClient: "Deluge", timeleft: "00:00:00" }
  const seen = { sizeleft: 1426063360, at: Date.parse("2026-10-06T00:00:00Z"), seen: now - 60_000 }
  const moved = { sizeleft: 1426063360 + 50_000_000, at: now - 31 * 60_000, seen: now - 60_000 }
  const status = (rows: any[], previous?: any) => {
    const download = computeDownloadState(rows, now, () => previous)
    return { download, dx: diagnose({ shelf: {}, result: baseResult({ download }), chain: healthyChain, entity: { monitored: true }, kind: "series" }) }
  }

  it("gets another copy of a confirmed no-ETA partial, asking nobody and keeping the partial meanwhile", () => {
    const { download, dx } = status([kite], seen)
    expect(download.stalled).toBe(true)
    expect(download.stalled_items[0]).toMatchObject({ kind: "no_peers", percent_complete: 76, no_eta: true, age_hours: 62, unchanged_since: "2026-10-06T00:00:00.000Z" })
    expect(dx).toMatchObject({ stuck_reason: "stalled_partial_download", likely_fix: "replace_stalled", human_action_required: false })
    expect(dx).not.toHaveProperty("choices")
    expect(dx.summary).toContain("stuck at 76% with no download activity since 2026-10-06T00:00:00.000Z (51 hours)")
    expect(dx.summary).toContain("no seeders are serving the rest")
    expect(dx.summary).toContain("the partial stays until it has moved under 1 MB in 30 minutes and a seeded one is grabbed")
    expect(dx.summary).not.toMatch(/single byte|blocklist the release|household to choose/iu)
    expect(diagnose({ result: baseResult({ download }), chain: healthyChain, entity: { monitored: true }, kind: "movie" }).summary).toContain("cleared once it has moved under 1 MB in 30 minutes")
  })

  it("media_queue names the tool that fixes a confirmed stall", () => {
    const view = queueRowView(kite, now, seen)
    expect(view.stall).toMatchObject({ kind: "no_peers", state: "stalled", fix_with: "media_fill_missing" })
    expect(queueRowView({ ...kite, seriesId: undefined, movieId: 3 }, now, seen).stall.fix_with).toBe("media_blocklist_stalled")
    expect(queueRowView({ ...kite, sizeleft: kite.size, added: "2026-10-07T00:00:00Z" }, now, undefined).stall).toMatchObject({ kind: "never_started", fix_with: "media_fill_missing" })
    expect(queueRowView({ ...kite, added: "2026-10-01T00:00:00Z" }, now, undefined).stall).toMatchObject({ kind: "unfinished_for_days", fix_with: "media_fill_missing" })
  })

  it("media_queue names no fix for a suspected or moving download", () => {
    const suspected = queueRowView(kite, now, undefined)
    expect(suspected.stall).toMatchObject({ state: "suspected" })
    expect(suspected.stall).not.toHaveProperty("fix_with")
    expect(queueRowView({ ...kite, timeleft: "01:20:00" }, now, moved)).not.toHaveProperty("stall")
  })

  it("reports a first sighting with no ETA as suspected only", () => {
    const { download, dx } = status([kite])
    expect(download.stalled).toBe(false)
    expect(download.suspected_items[0]).toMatchObject({ kind: "no_peers", state: "suspected", unchanged_since: null })
    expect(dx).toMatchObject({ stuck_stage: null, human_action_required: false, stall_suspected: true })
    expect(dx.summary).toContain("may be stalled")
  })

  it("does not call a moving torrent with a real timeleft stalled", () => {
    const { download } = status([{ ...kite, timeleft: "01:20:00" }], moved)
    expect(download.stalled).toBe(false)
    expect(download.suspected_items).toEqual([])
    expect(classifyStall({ ...kite, timeleft: "01:20:00" }, now, moved)).toBeNull()
  })

  it("trusts measured bytes over an ETA: flat for hours is stalled even while the client shows one", () => {
    // Deluge shows an ETA whenever a trickle blips; on 2026-12-19 Wally's flickered on and off while flat.
    expect(classifyStall({ ...kite, timeleft: "01:20:00" }, now, seen)).toMatchObject({ kind: "no_peers", confirmed: true, unchanged_since: "2026-10-06T00:00:00.000Z" })
  })

  it("keeps blocklist-and-research for a download that never started", () => {
    const { download, dx } = status([{ ...kite, sizeleft: kite.size, added: "2026-10-07T00:00:00Z" }])
    expect(download.stalled_items[0]).toMatchObject({ kind: "never_started", percent_complete: 0 })
    expect(dx).toMatchObject({ likely_fix: "blocklist_and_research", human_action_required: false })
    expect(dx.summary).not.toContain("single byte")
    expect(dx.summary).toContain("27 hours")
  })

  it("classifies an old partial with no ETA as unfinished_for_days and replaces it", () => {
    const { download, dx } = status([{ ...kite, added: "2026-10-01T00:00:00Z" }])
    expect(download.stalled_items[0]).toMatchObject({ kind: "unfinished_for_days" })
    expect(dx.likely_fix).toBe("replace_stalled")
  })

  it("calls a 73 hour partial with a real ETA slow but moving, not stalled", () => {
    const { download, dx } = status([{ ...kite, added: "2026-10-05T01:00:00Z", timeleft: "03:00:00" }])
    expect(download.stalled).toBe(false)
    expect(download.slow_items[0]).toMatchObject({ percent_complete: 76, timeleft: "03:00:00" })
    expect(dx).toMatchObject({ stuck_stage: null, human_action_required: false })
    expect(dx.summary).toContain("Slow but still moving: The Kite Show [Season 2] (2020) [WEB-DL 1080p] is 76% done after 74 hours with an ETA of 03:00:00")
    expect(dx.summary).not.toContain("no seeders")
  })

  it("replaces a never-started download along with a stalled partial", () => {
    const dead = { id: 2, downloadId: "DEAD", status: "downloading", title: "Dead.Release", size: 2 * GB, sizeleft: 2 * GB, added: "2026-10-07T00:00:00Z", timeleft: "00:00:00" }
    const { dx } = status([kite, dead], seen)
    expect(dx).toMatchObject({ likely_fix: "replace_stalled", human_action_required: false, never_started: { likely_fix: "blocklist_and_research", items: [{ title: "Dead.Release", kind: "never_started" }] } })
    expect(dx.summary).toContain("The same call looks for another copy of 1 that never started: Dead.Release.")
  })
})

describe("media MCP — diagnose", () => {
  it("calls a stalled download stuck, with the blocklist-and-research fix", () => {
    const download = computeDownloadState(
      [{ id: 9, downloadId: "d", status: "downloading", title: "Dead.Release", size: 2 * GB, sizeleft: 2 * GB, added: hoursAgo(Date.parse("2026-09-22T00:00:00.000Z"), 30) }],
      Date.parse("2026-09-22T00:00:00.000Z"),
    )
    const dx = diagnose({ shelf: {}, result: baseResult({ download }), chain: healthyChain, entity: { monitored: true }, kind: "movie" })
    expect(dx.stuck_stage).toBe("download")
    expect(dx.stuck_reason).toBe("stalled_no_progress")
    expect(dx.likely_fix).toBe("blocklist_and_research")
    expect(dx.summary).toContain("Stalled, not slow")
    expect(dx.summary).toContain("30 hours")
  })

  it("calls a genuinely progressing download downloading, not stuck", () => {
    const download = { active_downloads: 1, active_items: 1, states: ["downloading"], tracked_states: ["downloading"], errors: [], size_left_bytes: 1 * GB, size_total_bytes: 4 * GB, percent_complete: 75, stalled: false, stalled_items: [] }
    const dx = diagnose({ shelf: {}, result: baseResult({ download }), chain: healthyChain, entity: { monitored: true }, kind: "movie" })
    expect(dx.stuck_stage).toBeNull()
    expect(dx.summary).toContain("Downloading now")
  })

  it("says nothing is stuck when the movie is on the shelf", () => {
    const dx = diagnose({ shelf: {}, result: baseResult({ file: { on_shelf: true } }), chain: healthyChain, entity: { monitored: true }, kind: "movie" })
    expect(dx.stuck_reason).toBeNull()
    expect(dx.summary).toContain("Nothing is stuck")
  })

  it("blames the acquisition chain, not the title, when the chain is down", () => {
    const chain = { healthy: false, problems: [{ service: "prowlarr", message: "Prowlarr has zero indexers configured." }] }
    const dx = diagnose({ shelf: {}, result: baseResult({ search: { grab_attempts: 0, monitored: true } }), chain, entity: { monitored: true }, kind: "movie" })
    expect(dx.stuck_reason).toBe("acquisition_chain_down")
    expect(dx.human_action_required).toBe(true)
  })

  it("names an unmonitored request rather than searching forever", () => {
    const dx = diagnose({ shelf: {}, result: baseResult(), chain: healthyChain, entity: { monitored: false }, kind: "movie" })
    expect(dx.stuck_reason).toBe("not_monitored")
  })

  it("points a never-grabbed title at a rescan", () => {
    const dx = diagnose({ shelf: {}, result: baseResult({ search: { grab_attempts: 0, monitored: true } }), chain: healthyChain, entity: { monitored: true }, kind: "movie" })
    expect(dx.stuck_reason).toBe("no_search_run_or_no_acceptable_release")
  })

  it.each([0, 3])("keeps problems ahead of an extras-only shelf with %i regular episodes due", (total) => {
    const result = baseResult({ file: { on_shelf: true, episodes_on_disk: 0, episodes_total: total } })
    const check = (over: object, chain = healthyChain, entity = { monitored: true }) => diagnose({ result: { ...result, ...over }, chain, entity, kind: "series" })
    expect(check({ download: { ...result.download, active_downloads: 1 } }).summary).toContain("Downloading now")
    expect(check({ download: { ...result.download, stalled: true, stalled_items: [{ age_hours: 30, kind: "never_started" }] } }).stuck_reason).toBe("stalled_no_progress")
    expect(check({}, { healthy: false, problems: [{ message: "Indexers are down." }] }).stuck_reason).toBe("acquisition_chain_down")
    expect(check({}, healthyChain, { monitored: false }).stuck_reason).toBe("not_monitored")
  })

  it("names a blocked download even when the shelf is full, and hands on the call that can import it", () => {
    const blocked = { queue_id: 4, download_id: "D4", title: "Show.S01E02.1080p", hours_since_added: 7, episode: "S01E02", import_blocked: true, reasons: ["Matched to series by ID."], on_shelf: true }
    const download = { active_downloads: 1, active_items: 1, errors: [], size_left_bytes: 0, size_total_bytes: GB, stalled: false, stalled_items: [], import_blocked: [blocked] }
    const full = baseResult({ request: { sonarr_id: 7 }, file: { episodes_on_disk: 10, episodes_total: 10 }, download })
    const dx = diagnose({ result: full, chain: healthyChain, entity: { monitored: true }, kind: "series" })
    expect(dx).toMatchObject({ stuck_stage: "import", stuck_reason: "import_blocked", likely_fix: "media_manual_import", detail: [blocked], next: { tool: "media_manual_import", arguments: { mode: "preview", service_id: 7, download_id: "D4" } } })
    expect(dx.summary).toBe("S01E02 is already on the shelf and can be watched now; the finished download in the queue is another copy that Sonarr won't import. Sonarr's reason: Matched to series by ID. Compare the languages, quality and size of the two copies before choosing one; how long this one runs isn't known until it's imported. media_manual_import puts it on the shelf: preview it first, with the arguments in next. It was added 7 hours ago. Settle it now: a server that clears out old downloads takes this copy too.")
    // A film has no import tool here, and the age and reason may be missing.
    const film = diagnose({ result: baseResult({ request: { radarr_id: 3 }, download: { ...download, import_blocked: [{ ...blocked, episode: undefined, film: "Autumn", hours_since_added: null, reasons: [], on_shelf: false }] } }), chain: healthyChain, entity: { monitored: true }, kind: "movie" })
    expect(film).toMatchObject({ stuck_reason: "import_blocked", likely_fix: null })
    expect(film).not.toHaveProperty("next")
    expect(film.summary).toBe("Autumn has finished downloading but Radarr won't put it on the shelf, and no other copy is there. No tool here imports it by hand; Radarr does, under Activity, Manual Import. Settle it now: a server that clears out old downloads takes this copy too.")
    // Another download of the same show has stalled: both are named, and the stall keeps its own fix.
    const stalled = { kind: "never_started", confirmed: true, title: "Other", age_hours: 30 }
    const both = diagnose({ result: baseResult({ request: { sonarr_id: 7 }, file: { episodes_on_disk: 4, episodes_total: 10 }, download: { ...download, stalled: true, stalled_items: [stalled] } }), chain: healthyChain, entity: { monitored: true }, kind: "series" })
    expect(both).toMatchObject({ stuck_reason: "stalled_no_progress", likely_fix: "blocklist_and_research", import_blocked: { stuck_reason: "import_blocked" } })
    expect(both.summary).toMatch(/Stalled, not slow.*Sonarr won't import/u)
  })

  it("distinguishes grabbed-but-not-imported from a partial series", () => {
    const grabbed = diagnose({ shelf: {}, result: baseResult({ search: { grab_attempts: 1, last_grab_title: "The Grab", monitored: true } }), chain: healthyChain, entity: { monitored: true }, kind: "movie" })
    expect(grabbed).toMatchObject({ stuck_reason: "grabbed_but_not_imported", likely_fix: "rescan" })

    const partial = diagnose({ shelf: {}, result: baseResult({ file: { episodes_on_disk: 4, episodes_total: 10 } }), chain: healthyChain, entity: { monitored: true }, kind: "series" })
    expect(partial.stuck_reason).toBe("partially_imported")
  })
})

describe("media MCP — search_now and blocklist_stalled", () => {
  type Call = { method: string; url: string; body?: unknown }
  const now = Date.now()
  let calls: Call[]
  let mod: any
  let series: any[]
  let movies: any[]
  let queues: { sonarr: any[]; radarr: any[] }
  let lookups: { series: any[]; movie: any[] }
  let jellyfinItems: any[]
  let deleteStatus: Record<number, number>
  let radarrDown: boolean

  const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) })

  beforeEach(async () => {
    calls = []
    series = [
      { id: 7, title: "Tidewater", year: 2022, tmdbId: 95396 },
      { id: 8, title: "Marlo", year: 2014, tmdbId: 1 },
      { id: 9, title: "Marlo", year: 2024, tmdbId: 2 },
    ]
    movies = [{ id: 3, title: "Autumn in Old Harbour", year: 2000, tmdbId: 5 }]
    queues = { sonarr: [], radarr: [] }
    lookups = { series: [], movie: [] }
    jellyfinItems = []
    deleteStatus = {}
    radarrDown = false
    const dir = mkdtempSync(join(tmpdir(), "media-cred-"))
    const credPath = join(dir, "c.json")
    writeFileSync(credPath, JSON.stringify({
      jellyseerr: { url: "http://seerr", apiKey: "k" }, sonarr: { url: "http://sonarr", apiKey: "k" },
      radarr: { url: "http://radarr", apiKey: "k" }, prowlarr: { url: "http://prowlarr", apiKey: "k" },
      jellyfin: { url: "http://jellyfin", apiKey: "jk" },
    }))
    process.env.SANCTUARY_MEDIA_CREDENTIALS = credPath
    process.env.SANCTUARY_MEDIA_STATE = join(dir, "state", "download-progress.json")
    vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
      const method = init.method ?? "GET"
      calls.push({ method, url, body: init.body ? JSON.parse(init.body) : undefined })
      const isSonarr = url.startsWith("http://sonarr")
      if (radarrDown && url.startsWith("http://radarr")) throw new Error("connect ECONNREFUSED")
      if (url.includes("/series/lookup")) return json(lookups.series)
      if (url.includes("/movie/lookup")) return json(lookups.movie)
      if (url.startsWith("http://jellyfin/Items")) return json({ Items: jellyfinItems })
      if (url.includes("/api/v3/episode")) return json([])
      if (url.includes("/api/v3/history/series")) return json([])
      const oneSeries = /\/api\/v3\/series\/(\d+)$/u.exec(url)
      if (oneSeries) return json(series.find((s) => s.id === Number(oneSeries[1])))
      if (url.includes("/api/v3/series")) return json(series)
      const oneMovie = /\/api\/v3\/movie\/(\d+)$/u.exec(url)
      if (oneMovie) return json(movies.find((m) => m.id === Number(oneMovie[1])))
      if (url.includes("/api/v3/movie")) return json(movies)
      if (url.includes("/api/v3/queue/") && method === "DELETE") {
        const status = deleteStatus[Number(url.split("/queue/")[1].split("?")[0])] ?? 204
        return { ok: status < 300, status, json: async () => { throw new SyntaxError("Unexpected end of JSON input") }, text: async () => (status < 300 ? "" : "gone") }
      }
      if (url.includes("/api/v3/queue")) {
        const all = isSonarr ? queues.sonarr : queues.radarr
        const page = Number(new URL(url).searchParams.get("page") ?? 1)
        return json({ records: all.slice((page - 1) * 200, page * 200), totalRecords: all.length })
      }
      if (url.includes("/api/v3/command")) return json({ id: 99, name: JSON.parse(init.body).name, status: "queued" })
      throw new Error(`unexpected ${method} ${url}`)
    })
    vi.resetModules()
    mod = await import("../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")
  })
  afterEach(() => { vi.unstubAllGlobals(); delete process.env.SANCTUARY_MEDIA_CREDENTIALS; delete process.env.SANCTUARY_MEDIA_STATE })

  const commands = () => calls.filter((c) => c.url.includes("/command"))
  const deletes = () => calls.filter((c) => c.method === "DELETE")
  const stalledRow = (id: number, extra: Record<string, unknown> = {}) => ({ id, seriesId: 7, movieId: 3, downloadId: `d${id}`, title: `Rel.${id}`, status: "downloading", size: 2 * GB, sizeleft: 2 * GB, added: hoursAgo(now, 30), ...extra })

  describe("a sample-only film not yet released", () => {
    const date = (days: number) => new Date(now + days * 86_400_000).toISOString()
    const film = { id: 3, title: "A Film", hasFile: false, inCinemas: date(10), digitalRelease: date(20), physicalRelease: date(30) }
    const row = { id: 1, movieId: 3, downloadId: "FILM", title: "A.Film", outputPath: "/downloads/x", sizeleft: 0,
      statusMessages: [{ messages: ["Sample"] }] }
    const sample = { path: "/downloads/x/sample.mkv", name: "sample.mkv", size: 1000 }
    const video = { path: sample.path, downloadId: "FILM", rejections: [{ reason: "Sample" }] }
    const setup = (movie: unknown = film, inside: unknown = [video], files: unknown[] = [sample]) => {
      const base = globalThis.fetch
      vi.stubGlobal("fetch", async (url: string, init: any) => {
        if ((init?.method ?? "GET") === "GET" && url.includes("/api/v3/movie/3")) return movie === "unreadable" ? { ok: false, status: 500, text: async () => "no" } : json(movie)
        if (url.includes("/api/v3/manualimport")) return json(inside)
        if (url.includes("/api/v3/filesystem")) return json({ directories: [], files })
        return base(url, init)
      })
    }

    it("blocklists and removes it without starting another search", async () => {
      setup()
      const out = await mod.clearFakeReleases("movie", [row])
      expect(out.kept).toEqual([])
      expect(out.cleared).toHaveLength(1)
      expect(Object.fromEntries(new URL(deletes()[0]!.url).searchParams)).toMatchObject({ removeFromClient: "true", blocklist: "true", skipRedownload: "true" })
      expect(commands()).toHaveLength(0)
    })

    it.each([
      ["in cinemas", { ...film, inCinemas: date(-1) }, [video], [sample]],
      ["released today", { ...film, inCinemas: date(0) }, [video], [sample]],
      ["released digitally", { ...film, digitalRelease: date(-1) }, [video], [sample]],
      ["released on disc", { ...film, physicalRelease: date(-1) }, [video], [sample]],
      ["missing a release date", { ...film, physicalRelease: undefined }, [video], [sample]],
      ["an invalid release date", { ...film, inCinemas: "bad" }, [video], [sample]],
      ["an impossible release date", { ...film, inCinemas: "2026-02-31" }, [video], [sample]],
      ["unreadable dates", "unreadable", [video], [sample]],
      ["a full-length video", film, [video, { path: "/downloads/x/film.mkv", rejections: [] }], [sample]],
      ["a packed film", film, [video], [sample, { path: "/downloads/x/film.zip", name: "film.zip", size: 10 }]],
      ["a split archive", film, [video], [sample, { path: "/downloads/x/film.r00", name: "film.r00", size: 10 }]],
    ])("keeps a download with %s", async (_why, movie, inside, files) => {
      setup(movie, inside, files)
      expect((await mod.clearFakeReleases("movie", [row])).kept).toEqual([row])
      expect(deletes()).toHaveLength(0)
    })

    it("keeps the sample when the rest of the queue could not be read", async () => {
      setup()
      expect((await mod.clearFakeReleases("movie", [row], { unread: true })).kept).toEqual([row])
      expect(deletes()).toHaveLength(0)
    })

    it.each([
      ["released", { ...film, inCinemas: date(-1) }],
      ["unreadable", "unreadable"],
    ])("still clears an executable fake when release dates are %s", async (_why, movie) => {
      setup(movie)
      const executable = { ...row, statusMessages: [{ messages: ["Sample", "Executable file detected"] }] }
      expect((await mod.clearFakeReleases("movie", [executable])).kept).toEqual([])
      expect(deletes()).toHaveLength(1)
      expect(Object.fromEntries(new URL(deletes()[0]!.url).searchParams)).toMatchObject({ removeFromClient: "true", blocklist: "true" })
    })

    it("keeps a possible packed film even when its archive is named in a sample warning", async () => {
      setup(film, [video], [sample, { path: "/downloads/x/film.zip", name: "film.zip", size: 10 }])
      const packed = { ...row, statusMessages: [{ messages: ["Sample", "film.zip"] }] }
      expect((await mod.clearFakeReleases("movie", [packed])).kept).toEqual([packed])
      expect(deletes()).toHaveLength(0)
    })

    it("starts no search for a proven unreleased sample that also names an executable", async () => {
      setup()
      const executable = { ...row, title: "film.exe" }
      const out = await mod.clearFakeReleases("movie", [executable])
      expect(out.kept).toEqual([])
      expect(out.cleared).toEqual([expect.objectContaining({ not_released: true })])
      expect(Object.fromEntries(new URL(deletes()[0]!.url).searchParams)).toMatchObject({ skipRedownload: "true" })
      expect(commands()).toHaveLength(0)
    })
  })

  it("searches a series by service_id", async () => {
    const out = await mod.mediaSearchNow({ kind: "series", service_id: 7 })
    expect(commands()[0]).toMatchObject({ method: "POST", url: "http://sonarr/api/v3/command", body: { name: "SeriesSearch", seriesId: 7 } })
    expect(out).toMatchObject({ kind: "series", service_id: 7, title: "Tidewater", command: { id: 99, name: "SeriesSearch", status: "queued" }, queue: [] })
  })

  it.each([
    { airDateUtc: "2099-02-20T20:00:00Z" },
    { airDateUtc: "", airDate: "2099-02-20" },
    { airDateUtc: "2099-02-20T20:00:00Z", airDate: "" },
  ])("does not start a search for unaired episodes with dates %j (#419)", async (dates) => {
    const base = globalThis.fetch
    vi.stubGlobal("fetch", async (url: string, init: any) => url.includes("/api/v3/episode")
      ? json([{ id: 71, seasonNumber: 1, episodeNumber: 1, monitored: true, hasFile: false, ...dates }])
      : base(url, init))
    const out = await mod.mediaSearchNow({ kind: "series", service_id: 7 })
    expect(out).toMatchObject({ result: "not_out_yet", air_date: "2099-02-20", queue: [] })
    expect(out.summary).toContain("The show hasn't aired yet")
    expect(out.summary).toContain("It stays wanted")
    expect(calls.filter((c) => c.method !== "GET")).toEqual([])
  })

  it.each(["show", "episodes"])("does not search when the %s is not monitored (#419)", async (off) => {
    series[0].monitored = off !== "show"
    const base = globalThis.fetch
    vi.stubGlobal("fetch", async (url: string, init: any) => url.includes("/api/v3/episode")
      ? json([{ id: 71, seasonNumber: 1, episodeNumber: 1, monitored: off !== "episodes", hasFile: false, airDateUtc: "2099-02-20T20:00:00Z" }])
      : base(url, init))
    expect(await mod.mediaSearchNow({ kind: "series", service_id: 7 })).toMatchObject({ result: "not_monitored" })
    expect(calls.filter((c) => c.method !== "GET")).toEqual([])
  })

  it("resolves by case-insensitive title and by tmdb_id", async () => {
    expect((await mod.mediaSearchNow({ kind: "series", title: "tidewater" })).service_id).toBe(7)
    expect((await mod.mediaSearchNow({ kind: "series", tmdb_id: 95396 })).service_id).toBe(7)
  })

  it("does not search an id's series when a different close name accompanies it", async () => {
    series[0].title = "Tidewater (UK)"
    for (const id of [{ service_id: 7 }, { tmdb_id: 95396 }]) {
      expect(await mod.mediaSearchNow({ kind: "series", title: "Tidewater", ...id })).toMatchObject({ result: "ambiguous", message: expect.stringContaining('The id is for "Tidewater (UK)", and the title given with it was "Tidewater".') })
      expect(calls.filter((c) => c.method !== "GET")).toHaveLength(0)
    }
    expect((await mod.mediaSearchNow({ kind: "series", title: "Tidewater (UK)", service_id: 7 })).service_id).toBe(7)
    expect(commands()).toHaveLength(1)
  })

  it("does not treat a one-letter different word as an identity match", async () => {
    series[0].title = "Silver Lane"
    expect(await mod.mediaSearchNow({ kind: "series", title: "Silver Lake", service_id: 7 })).toMatchObject({ result: "ambiguous" })
    expect(calls.filter((c) => c.method !== "GET")).toHaveLength(0)
  })

  it("refuses an ambiguous title without searching", async () => {
    const out = await mod.mediaSearchNow({ kind: "series", title: "Marlo" })
    expect(out.result).toBe("ambiguous")
    expect(out.candidates.map((c: any) => c.service_id)).toEqual([8, 9])
    expect(commands()).toHaveLength(0)
  })

  it("reports not_found with near candidates and never adds anything", async () => {
    lookups.series = [{ title: "Zebra Show", year: 2020, tvdbId: 5, tmdbId: 6 }]
    const out = await mod.mediaSearchNow({ kind: "series", title: "Zebra" })
    expect(out.result).toBe("not_found")
    expect(out.candidates[0]).toMatchObject({ title: "Zebra Show", not_in_library: true })
    expect(calls.filter((c) => c.method !== "GET")).toHaveLength(0)
    expect((await mod.mediaSearchNow({ kind: "series" })).result).toBe("not_found")
  })

  it("searches a movie through Radarr", async () => {
    const out = await mod.mediaSearchNow({ kind: "movie", title: "Autumn in Old Harbour" })
    expect(commands()[0]).toMatchObject({ url: "http://radarr/api/v3/command", body: { name: "MoviesSearch", movieIds: [3] } })
    expect(out.service_id).toBe(3)
  })

  // Live 2026-12-17 to 22: Radarr skips Minimum Availability for a search started over its API, so a daily search
  // kept grabbing a fake of a film that was only in cinemas.
  describe("a film that is not out on digital yet", () => {
    beforeEach(() => { movies = [{ id: 3, title: "Harbour: Midnight", year: 2026, tmdbId: 5, isAvailable: false, inCinemas: "2026-12-15T00:00:00Z" }] })

    it("is not searched for, and the reply says why", async () => {
      const out = await mod.mediaSearchNow({ kind: "movie", service_id: 3 })
      expect(out).toMatchObject({ result: "not_out_yet", service_id: 3, in_cinemas: "2026-12-15", digital_release: null, queue: [] })
      expect(out.summary).toMatch(/not out on digital yet.*Radarr grabs it when it is/u)
      expect(commands()).toEqual([])
    })

    it("gives the digital date when Radarr has one", async () => {
      movies[0].digitalRelease = "2027-02-20T00:00:00Z"
      const out = await mod.mediaSearchNow({ kind: "movie", service_id: 3 })
      expect(out).toMatchObject({ digital_release: "2027-02-20" })
      expect(out.summary).toContain("(digital release 2027-02-20)")
    })

    it("still has a stalled download cleared, without a new search", async () => {
      queues.radarr = [stalledRow(1)]
      const out = await mod.mediaBlocklistStalled({ kind: "movie", service_id: 3 })
      expect(out).toMatchObject({ result: "removed", removed: [1], command: null, not_out_yet: { in_cinemas: "2026-12-15" } })
      expect(out.summary).toMatch(/not out on digital yet/u)
      expect(commands()).toEqual([])
    })

    it("is flagged in a release search, whose results can only be fakes or cinema recordings", async () => {
      const base = (globalThis as any).fetch
      vi.stubGlobal("fetch", async (url: string, init: any) => (url.includes("/api/v3/release") ? json([{ guid: "g", indexerId: 1, title: "Harbour Midnight 2026 1080p WEB h264 GRP" }]) : base(url, init)))
      const out = await mod.mediaReleaseSearch({ kind: "movie", service_id: 3 })
      expect(out).toMatchObject({ total_found: 1, not_out_yet: { in_cinemas: "2026-12-15", message: expect.stringMatching(/fake/u) } })
    })
  })

  describe("media_queue (read-only)", () => {
    it("shows an item's torrent row with percent, timeleft and trackedDownloadState, and sends no write", async () => {
      queues.sonarr = [stalledRow(1, { size: 100, sizeleft: 24, status: "downloading", trackedDownloadState: "downloading", trackedDownloadStatus: "warning", timeleft: "02:10:00", protocol: "torrent", downloadClient: "Deluge", indexer: "idx", errorMessage: "slow".padEnd(500, "x"), added: hoursAgo(now, 24 * 36) }), stalledRow(3, { seriesId: 99 })]
      const out = await mod.mediaQueue({ kind: "series", title: "tidewater" })
      expect(out).toMatchObject({ kind: "series", service_id: 7, title: "Tidewater", count: 1, summary: "1 queue row; 0 stalled." })
      expect(out.queue[0]).toMatchObject({ queue_id: 1, status: "downloading", tracked_download_state: "downloading", tracked_download_status: "warning", percent: 76, timeleft: "02:10:00", protocol: "torrent", download_client: "Deluge" })
      expect(out.queue[0].error_message).toHaveLength(300)
      expect(out.note).toMatch(/seeders or peers/u)
      expect(calls.filter((c) => c.method !== "GET")).toEqual([])
    })

    it("reports an empty queue, a missing title, a bad kind and null fields without throwing", async () => {
      expect((await mod.mediaQueue({ kind: "series", service_id: 7 })).summary).toBe("Nothing for this is in the Sonarr/Radarr queue.")
      expect((await mod.mediaQueue({ kind: "series", title: "Zebra" })).result).toBe("not_found")
      expect((await mod.mediaQueue({ kind: "show" })).result).toBe("invalid_kind")
      queues.sonarr = [{ id: 5, seriesId: 7 }]
      const out = await mod.mediaQueue({ kind: "series", service_id: 7 })
      expect(out.queue[0]).toMatchObject({ title: null, status: null, percent: null, timeleft: null, stalled: false, size_left_bytes: 0 })
      expect(out.queue[0]).not.toHaveProperty("error_message")
    })

    // 2026-12-25: a friend was told family had to agree to clear a download, when the episode could already be watched.
    describe("a finished download that isn't on the shelf", () => {
      const blocked = (extra: Record<string, unknown> = {}) => stalledRow(1, { episodeId: 71, seasonNumber: 1, size: 3 * GB, sizeleft: 0, status: "completed", trackedDownloadState: "importBlocked", trackedDownloadStatus: "warning", title: "Tidewater.and.the.First.Winter.S01E02.1080p",
        statusMessages: [{ title: "x", messages: ["Found matching series via grab history, but release was matched to series by ID.", null] }, null], languages: [{ id: 1, name: "English" }], quality: { quality: { name: "WEBDL-1080p" } }, series: { originalLanguage: { id: 1, name: "English" } }, ...extra })
      const file = (audio: string) => ({ size: GB, languages: [{ id: 5, name: "Italian" }, { id: 1, name: "English" }], quality: { quality: { name: "HDTV-1080p" } }, mediaInfo: { audioLanguages: audio, runTime: "42:10" } })
      const answer = (match: string, body: unknown) => {
        const base = (globalThis as any).fetch
        vi.stubGlobal("fetch", async (url: string, init: any) => { if (!url.includes(match)) return base(url, init); calls.push({ method: "GET", url } as any); return json(body) })
      }

      it("says which episode it is, why it is stuck, and that another copy can be watched now", async () => {
        queues.sonarr = [blocked(), blocked({ id: 2, episodeId: 72, downloadId: "d2" })]
        answer("/api/v3/episode", [{ id: 71, seasonNumber: 1, episodeNumber: 2, title: "First Winter", hasFile: true, episodeFile: file("eng/ita") }, { id: 72, seasonNumber: 1, episodeNumber: 3, hasFile: false }])
        const out = await mod.mediaQueue({ kind: "series", service_id: 7 })
        expect(out.queue[0].finished).toEqual({ episode: 'S01E02 "First Winter"', import_blocked: true, reasons: ["Found matching series via grab history, but release was matched to series by ID."], on_shelf: true, original_language: "English",
          this_copy: { languages: ["English"], quality: "WEBDL-1080p", size_bytes: 3 * GB }, shelf_copy: { languages: ["Italian", "English"], audio_tracks: ["English", "Italian"], quality: "HDTV-1080p", size_bytes: GB, runtime_minutes: 42 } })
        expect(out.queue[1].finished).toMatchObject({ episode: "S01E03", on_shelf: false })
        expect(out.summary).toBe('2 queue rows; 0 stalled. S01E02 "First Winter" is already on the shelf and can be watched now; the finished download in the queue is another copy that Sonarr won\'t import. S01E03 has finished downloading but Sonarr won\'t put it on the shelf, and no other copy is there.')
        const asked = calls.filter((c) => c.url.includes("/api/v3/episode"))
        expect(asked).toHaveLength(1)
        expect(asked[0].url).toContain("includeEpisodeFile=true")
        expect(calls.filter((c) => c.method !== "GET")).toEqual([])
      })

      // 2026-12-27, ourostack/butler#124: a pack was described by its first episode, so the only copy of another could be cleared.
      describe("a season pack", () => {
        const pack = (n: number, extra: Record<string, unknown> = {}) => blocked({ id: n, episodeId: 80 + n, seasonNumber: 2, downloadId: "PACK", title: "Tidewater.and.the.First.Winter.S02", ...extra })
        const episode = (n: number, audio?: string) => ({ id: 80 + n, seasonNumber: 2, episodeNumber: n, title: `Tide ${n}`, hasFile: audio !== undefined, ...(audio ? { episodeFile: file(audio) } : {}) })

        it("names each episode that isn't on the shelf, once in its rows and once in the summary", async () => {
          queues.sonarr = [pack(1), pack(2), pack(3)]
          answer("/api/v3/episode", [episode(1, "eng"), episode(2), episode(3)])
          const out = await mod.mediaQueue({ kind: "series", service_id: 7 })
          expect(out.summary).toBe('3 queue rows; 0 stalled. A download of 3 episodes has finished but Sonarr hasn\'t put it on the shelf. S02E02 "Tide 2" and S02E03 "Tide 3" are in it with no other copy on the shelf, so don\'t clear it as a leftover. S02E01 "Tide 1" is already on the shelf and can be watched now.')
          for (const row of out.queue) expect(row.finished.whole_download).toMatchObject({ episodes: 3, on_shelf: false, note: expect.stringContaining("clears the whole download") })
          expect(out.queue[0].finished.whole_download.not_on_shelf).toEqual(['S02E02 "Tide 2"', 'S02E03 "Tide 3"'])
          expect(out.queue[1].finished.whole_download).toMatchObject({ not_on_shelf_count: 2, named_on_queue_id: 1 })
          expect(out.queue[0].finished).toMatchObject({ episode: 'S02E01 "Tide 1"', on_shelf: true })
        })

        it("is another copy only when all of its episodes are on the shelf", async () => {
          queues.sonarr = [pack(1), pack(2), pack(3)]
          answer("/api/v3/episode", [episode(1, "eng"), episode(2, "eng"), episode(3, "ita/eng")])
          const out = await mod.mediaQueue({ kind: "series", service_id: 7 })
          expect(out.summary).toBe('3 queue rows; 0 stalled. S02E01 "Tide 1", S02E02 "Tide 2" and S02E03 "Tide 3" are already on the shelf and can be watched now; the finished download in the queue is another copy of them that Sonarr won\'t import. For S02E03 "Tide 3": The copy on the shelf lists Italian audio first and this one is English; the original language is English. Don\'t clear this one as a leftover.')
          expect(out.queue[0].finished.whole_download).toMatchObject({ on_shelf: true, not_on_shelf: [] })
        })

        it("says so when the shelf can't be read for some or all of its episodes", async () => {
          queues.sonarr = [pack(1), pack(2)]
          answer("/api/v3/episode", [episode(1, "eng")])
          const some = await mod.mediaQueue({ kind: "series", service_id: 7 })
          expect(some.summary).toContain('hasn\'t put it on the shelf. Whether 1 of its episodes is on the shelf could not be read. S02E01 "Tide 1" is already on the shelf')
          expect(some.queue[0].finished.whole_download.on_shelf).toBeNull()
          queues.sonarr = [pack(4), pack(5)]
          expect((await mod.mediaQueue({ kind: "series", service_id: 7 })).summary).toContain("Whether its episodes are on the shelf could not be read.")
          queues.sonarr = [pack(1), pack(4), pack(5)]
          expect((await mod.mediaQueue({ kind: "series", service_id: 7 })).summary).toContain("Whether 2 of its episodes are on the shelf could not be read.")
        })

        it("counts the episodes whose rows are past the ones shown, on another page too", async () => {
          queues.sonarr = [pack(1), ...Array.from({ length: 220 }, (_, i) => ({ id: 1000 + i, seriesId: 7, title: `R${i}` })), pack(2)]
          answer("/api/v3/episode", [episode(1, "eng"), episode(2)])
          const out = await mod.mediaQueue({ kind: "series" })
          expect(out).toMatchObject({ count: 222, shown: 100, truncated: true })
          expect(out.queue[0].finished.whole_download.not_on_shelf).toEqual(['S02E02 "Tide 2"'])
          expect(out.summary).toContain('S02E02 "Tide 2" is in it with no other copy on the shelf')
        })

        it("mentions one whose rows are all past the ones shown", async () => {
          queues.sonarr = [...Array.from({ length: 220 }, (_, i) => ({ id: 1000 + i, seriesId: 7, title: `R${i}` })), pack(1), pack(2)]
          answer("/api/v3/episode", [episode(1, "eng"), episode(2)])
          expect((await mod.mediaQueue({ kind: "series" })).summary).toContain('S02E02 "Tide 2" is in it with no other copy on the shelf')
        })

        it("still answers when a later page can't be read, and says a download may hold more", async () => {
          queues.sonarr = [pack(1), ...Array.from({ length: 220 }, (_, i) => ({ id: 1000 + i, seriesId: 7, title: `R${i}` })), pack(2)]
          answer("/api/v3/episode", [episode(1, "eng"), episode(2)])
          const base = (globalThis as any).fetch
          vi.stubGlobal("fetch", async (url: string, init: any) => (url.includes("/queue") && /[?&]page=2(&|$)/u.test(url) ? new Response("no", { status: 500 }) : base(url, init)))
          const out = await mod.mediaQueue({ kind: "series" })
          expect(out).toMatchObject({ count: 222, shown: 100 })
          expect(out.summary).toMatch(/The rest of the queue could not be read, so a download may hold more than is named here; don't clear one as a leftover on this answer\.$/u)
        })
      })

      it("leaves only spare copies out of a long summary, and says how many", async () => {
        queues.sonarr = Array.from({ length: 7 }, (_, i) => blocked({ id: i + 1, downloadId: `d${i}`, episodeId: i === 6 ? 72 : 71 }))
        answer("/api/v3/episode", [{ id: 71, seasonNumber: 1, episodeNumber: 2, hasFile: true, episodeFile: file("eng") }, { id: 72, seasonNumber: 1, episodeNumber: 3, hasFile: false }])
        const { summary } = await mod.mediaQueue({ kind: "series", service_id: 7 })
        expect(summary).toContain("S01E03 has finished downloading but Sonarr won't put it on the shelf, and no other copy is there.")
        expect(summary).toMatch(/ Also finished: 1 more, each another copy of what is already on the shelf\.$/u)
      })

      it("says not to clear the copy in the original language when the one on the shelf starts with a dub", async () => {
        queues.sonarr = [blocked()]
        answer("/api/v3/episode", [{ id: 71, seasonNumber: 1, episodeNumber: 2, title: "First Winter", hasFile: true, episodeFile: file("ita/eng") }])
        const out = await mod.mediaQueue({ kind: "series", service_id: 7 })
        expect(out.queue[0].finished.may_be_better).toBe("The copy on the shelf lists Italian audio first and this one is English; the original language is English. Don't clear this one as a leftover.")
        expect(out.summary).toContain("Don't clear this one as a leftover.")
      })

      it("does the same for a film", async () => {
        queues.radarr = [blocked({ id: 4, episodeId: undefined, series: undefined, trackedDownloadState: "importPending", trackedDownloadStatus: "ok", statusMessages: undefined, languages: undefined, quality: undefined })]
        answer("/api/v3/movie/3", { id: 3, title: "Autumn in Old Harbour", hasFile: true, originalLanguage: { name: "Japanese" }, movieFile: { mediaInfo: { audioLanguages: "und" } } })
        const out = await mod.mediaQueue({ kind: "movie" })
        expect(out.queue[0].finished).toMatchObject({ film: "Autumn in Old Harbour", import_blocked: false, reasons: [], on_shelf: true, original_language: "Japanese", shelf_copy: { audio_tracks: [], size_bytes: null, runtime_minutes: null } })
        expect(out.summary).toBe("1 queue row; 0 stalled.")
      })

      it("still shows the queue when the shelf can't be read or the row names nothing, and leaves one being imported alone", async () => {
        queues.sonarr = [blocked(), blocked({ id: 2, downloadId: "d2", episodeId: undefined }), blocked({ id: 3, downloadId: "d3", trackedDownloadState: "importing" })]
        const base = (globalThis as any).fetch
        vi.stubGlobal("fetch", async (url: string, init: any) => { if (url.includes("/api/v3/episode")) throw new Error("down"); return base(url, init) })
        const out = await mod.mediaQueue({ kind: "series", service_id: 7 })
        expect(out.queue[0].finished).toMatchObject({ episode: null, on_shelf: null })
        expect(out.queue[1].finished).toMatchObject({ episode: null, on_shelf: null })
        expect(out.queue[2]).not.toHaveProperty("finished")
        expect(out.summary).toContain("A download has finished downloading but Sonarr hasn't put it on the shelf; whether another copy is there could not be read.")
      })
    })

    it("media_diagnose_and_fix names a blocked download of a show with a full shelf, changes nothing, and says the next call", async () => {
      queues.sonarr = [stalledRow(1, { episodeId: 71, seasonNumber: 1, downloadId: "D1", size: 3 * GB, sizeleft: 0, status: "completed", trackedDownloadState: "importBlocked", trackedDownloadStatus: "warning", title: "Tidewater.S01E02",
        statusMessages: [{ title: "x", messages: ["Release was matched to series by ID"] }] }), stalledRow(2, { episodeId: 71, seasonNumber: 1, downloadId: "D1", size: 3 * GB, sizeleft: 0, status: "completed", trackedDownloadState: "importBlocked" })]
      const base = (globalThis as any).fetch
      const show = { id: 7, title: "Tidewater", tmdbId: 95396, monitored: true, statistics: { episodeFileCount: 2, episodeCount: 2 } }
      vi.stubGlobal("fetch", async (url: string, init: any) => {
        if (url.startsWith("http://seerr") && url.includes("/tv/95396")) return json({ name: "Tidewater", mediaInfo: { status: 5, tmdbId: 95396, externalServiceId: 7, requests: [{ id: 9, status: 2 }] } })
        if (url.startsWith("http://seerr") && url.includes("/request/9")) return json({ id: 9, status: 2, type: "tv", media: { status: 5, tmdbId: 95396, externalServiceId: 7 } })
        if (url.startsWith("http://seerr")) return json({})
        if (url.startsWith("http://sonarr/api/v3/series/7")) return json(show)
        if (url.includes("/api/v3/episode")) return json([{ id: 71, seasonNumber: 1, episodeNumber: 2, title: "Slack Water", hasFile: true, episodeFile: { size: GB, languages: [{ name: "English" }] } }])
        if (url.includes("/history") || url.includes("/health") || url.startsWith("http://prowlarr")) return json([])
        return base(url, init)
      })
      const out = await mod.mediaDiagnoseAndFix({ tmdb_id: 95396 })
      expect(out).toMatchObject({ action: null, result: "import_blocked", next: { tool: "media_manual_import", arguments: { mode: "preview", service_id: 7, download_id: "D1" } } })
      expect(out.message).toMatch(/^Nothing was changed\. S01E02 "Slack Water" is already on the shelf/u)
      expect(out.before.download.import_blocked).toHaveLength(1)
      expect(calls.filter((c) => c.method !== "GET")).toEqual([])
    })

    it("media_request_status and media_diagnose_and_fix name the episode a blocked pack holds the only copy of", async () => {
      queues.sonarr = [81, 82].map((episodeId) => stalledRow(episodeId, { episodeId, seasonNumber: 2, downloadId: "PACK", size: 3 * GB, sizeleft: 0, status: "completed", trackedDownloadState: "importBlocked", trackedDownloadStatus: "warning", title: "Tidewater.S02",
        statusMessages: [{ title: "x", messages: ["Release was matched to series by ID"] }] }))
      const base = (globalThis as any).fetch
      vi.stubGlobal("fetch", async (url: string, init: any) => {
        if (url.startsWith("http://seerr") && url.includes("/tv/95396")) return json({ name: "Tidewater", mediaInfo: { status: 4, tmdbId: 95396, externalServiceId: 7, requests: [{ id: 9, status: 2 }] } })
        if (url.startsWith("http://seerr")) return json({ id: 9, status: 2, type: "tv", media: { status: 4, tmdbId: 95396, externalServiceId: 7 } })
        if (url.startsWith("http://sonarr/api/v3/series/7")) return json({ id: 7, title: "Tidewater", tmdbId: 95396, monitored: true, statistics: { episodeFileCount: 9, episodeCount: 10 } })
        if (url.includes("/api/v3/episode")) return json([{ id: 81, seasonNumber: 2, episodeNumber: 1, title: "The Return", hasFile: true, episodeFile: { size: GB, languages: [{ name: "English" }] } }, { id: 82, seasonNumber: 2, episodeNumber: 2, title: "The Quarry", hasFile: false }])
        if (url.includes("/history") || url.includes("/health") || url.startsWith("http://prowlarr")) return json([])
        return base(url, init)
      })
      const fix = await mod.mediaDiagnoseAndFix({ tmdb_id: 95396 })
      expect(fix.message).toMatch(/^Nothing was changed\. A download of 2 episodes has finished but Sonarr hasn't put it on the shelf\. S02E02 "The Quarry" is in it with no other copy on the shelf, so don't clear it as a leftover\. S02E01 "The Return" is already on the shelf/u)
      expect(fix.message).toContain("Compare the languages")
      const status = await mod.mediaRequestStatus({ tmdb_id: 95396 }, { language: false })
      expect(status.download.import_blocked).toEqual([expect.objectContaining({ download_id: "PACK", on_shelf: false, not_on_shelf: ['S02E02 "The Quarry"'], this_copy_is: "the whole download, 2 episodes" })])
    })

    it("clears and blocklists a fake release on sight, so the app looks for a real copy, and shows only the real rows", async () => {
      // The Nov 2026 shape: the indexer title looked like a film; the download client's name ended in .exe.
      queues.radarr = [
        { id: 11, movieId: 3, downloadId: "fake", title: "You Can Hear Everything 2026 1080p WEB ETHE", outputPath: "/downloads/You.Can.Hear.Everything.2026.1080p.exe", status: "completed" },
        { id: 12, movieId: 3, downloadId: "real", title: "Autumn.in.Old.Harbour.2000.1080p.BluRay", status: "downloading" },
      ]
      const out = await mod.mediaQueue({ kind: "movie" })
      expect(deletes()).toEqual([expect.objectContaining({ url: expect.stringContaining("/api/v3/queue/11?") })])
      const query = new URL(deletes()[0].url).searchParams
      expect(Object.fromEntries(query)).toMatchObject({ removeFromClient: "true", blocklist: "true", skipRedownload: "false" })
      expect(out.cleared_fakes).toEqual([{ title: "You Can Hear Everything 2026 1080p WEB ETHE", reason: "its name ends in .exe, a program or archive, not a video" }])
      expect(out.cleared_note).toMatch(/no decision is needed/u)
      expect(out).toMatchObject({ count: 1, shown: 1, summary: "1 queue row; 0 stalled." })
      expect(out.queue.map((r: any) => r.queue_id)).toEqual([12])
      expect(out).not.toHaveProperty("fakes_not_cleared")
      expect(JSON.parse(readFileSync(process.env.SANCTUARY_MEDIA_AUDIT!, "utf8"))).toMatchObject({ action: "turned_down", kind: "movie", download_ids: ["fake"] })
    })

    it("knows a fake by the app's executable warning or a program in its status, removes a season pack once, and reports a delete that fails", async () => {
      queues.sonarr = [
        stalledRow(21, { downloadId: "pack", title: "Show.S01.1080p", statusMessages: [{ title: "Show.S01E01.scr", messages: [] }] }),
        stalledRow(22, { downloadId: "pack", title: "Show.S01.1080p" }),
        stalledRow(23, { downloadId: "warn", title: "Other.S02", statusMessages: [{ title: "x", messages: [null, "Caution: Found executable file with extension: '.exe'"] }] }),
        stalledRow(24, { downloadId: "keep", title: "Movie.Comedy.Night.2024", statusMessages: [{ messages: ["One or more episodes expected"] }, null] }),
      ]
      deleteStatus[23] = 500
      const out = await mod.mediaQueue({ kind: "series", service_id: 7 })
      expect(deletes().map((c) => Number(c.url.split("/queue/")[1].split("?")[0]))).toEqual([21, 23])
      expect(out.cleared_fakes).toEqual([{ title: "Show.S01.1080p", reason: "it holds Show.S01E01.scr, a program or archive, not a video", air_date_unknown: true }])
      expect(out.fakes_not_cleared).toEqual([expect.objectContaining({ queue_id: 23, title: "Other.S02", reason: "Sonarr flagged it: Caution: Found executable file with extension: '.exe'" })])
      // The pack's sibling row went with it; the failed fake and the real row stay on view.
      expect(out.queue.map((r: any) => r.queue_id)).toEqual([23, 24])
    })

    // ourostack/butler#447: one 293 MB readme.mkv beside a .zip was sold as two episodes that were weeks from airing.
    describe("a finished download of an episode that hasn't aired", () => {
      const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString()
      const row = (id: number, extra: Record<string, unknown> = {}) => stalledRow(id, { episodeId: 70 + id, seasonNumber: 2, downloadId: "UNAIRED", title: "Tidewater.S02E01.1080p", outputPath: "/downloads/readme", size: 5 * GB, sizeleft: 0, status: "completed",
        trackedDownloadState: "importPending", trackedDownloadStatus: "warning", statusMessages: [{ title: "readme.mkv", messages: ["Sample"] }], ...extra })
      const episode = (id: number, airDateUtc: string | undefined, hasFile = false) => ({ id: 70 + id, seasonNumber: 2, episodeNumber: id, title: `Tide ${id}`, hasFile, airDateUtc })
      const video = (path: string, ...reasons: string[]) => ({ path, name: path, downloadId: "UNAIRED", series: { id: 7, title: "Tidewater" }, seasonNumber: 2, episodes: [], rejections: reasons.map((reason) => ({ reason, type: "permanent" })) })
      const readme = video("/downloads/readme/readme.mkv", "Sample")
      const file = (path: string, size: number) => ({ type: "file", name: path.split("/").at(-1), path, size })
      const sample = file(readme.path, 293e6)
      type Folders = Record<string, { directories: unknown[]; files: unknown[] }>
      const only: Folders = { "/downloads/readme/": { directories: [], files: [sample, file("/downloads/readme/readme.zip", 4 * GB), file("/downloads/readme/readme.nfo", 2000)] } }
      const unread = { ok: false, status: 500, json: async () => ({}), text: async () => "no" }
      const sonarrHas = (episodes: unknown[] | "unreadable", inside: unknown[] | "unreadable", folders: Folders | "unreadable" = only) => {
        const base = (globalThis as any).fetch
        const show = { id: 7, title: "Tidewater", tmdbId: 95396, monitored: true, statistics: { episodeFileCount: 0, episodeCount: 0 } }
        vi.stubGlobal("fetch", async (url: string, init: any) => {
          if ((init?.method ?? "GET") !== "GET") return base(url, init)
          if (url.includes("/manualimport")) return inside === "unreadable" ? unread : json(inside)
          if (url.includes("/api/v3/filesystem")) return folders === "unreadable" ? unread : json(folders[new URL(url).searchParams.get("path")!] ?? { parent: "/", directories: [], files: [] })
          if (url.includes("/api/v3/episode")) return episodes === "unreadable" ? unread : json(episodes)
          if (url.startsWith("http://seerr") && url.includes("/tv/95396")) return json({ name: "Tidewater", mediaInfo: { status: 3, tmdbId: 95396, externalServiceId: 7, requests: [{ id: 9, status: 2 }] } })
          if (url.startsWith("http://seerr")) return json({ id: 9, status: 2, type: "tv", media: { status: 3, tmdbId: 95396, externalServiceId: 7 } })
          if (url.startsWith("http://sonarr/api/v3/series/7")) return json(show)
          if (url.includes("/history") || url.includes("/health") || url.startsWith("http://prowlarr")) return json([])
          return base(url, init)
        })
      }
      const changes = () => calls.filter((c) => c.method !== "GET")

      it("is cleared and blocklisted when it holds only a sample, with no search, and nobody is asked", async () => {
        queues.sonarr = [row(1)]
        sonarrHas([episode(1, inDays(25))], [readme])
        const out = await mod.mediaQueue({ kind: "series" })
        expect(changes()).toEqual([expect.objectContaining({ method: "DELETE", url: expect.stringContaining("/api/v3/queue/1?") })])
        expect(Object.fromEntries(new URL(deletes()[0].url).searchParams)).toMatchObject({ removeFromClient: "true", blocklist: "true", skipRedownload: "true" })
        expect(out.cleared_fakes).toEqual([{ title: "Tidewater.S02E01.1080p", not_aired: true, still_wanted: ["S02E01"], reason: `Sonarr finds only a sample in it, and S02E01 hasn't aired (it airs ${inDays(25).slice(0, 10)})` }])
        expect(out.cleared_note).toMatch(/no search was started.*still_wanted the ones that stay wanted.*no decision is needed/u)
        expect(out.cleared_note).not.toContain("will look for a real copy")
        expect(out.queue).toEqual([])
      })

      it("clears a whole pack once when none of it has aired", async () => {
        queues.sonarr = [row(1), row(2)]
        sonarrHas([episode(1, inDays(25)), episode(2, inDays(32))], [readme])
        const out = await mod.mediaQueue({ kind: "series" })
        expect(deletes()).toHaveLength(1)
        expect(out.cleared_fakes).toHaveLength(1)
        expect(out.queue).toEqual([])
      })

      it.each<[string, Record<string, unknown>[], unknown[], unknown[] | "unreadable"]>([
        ["a full-length video is in it: real episodes do come out early", [row(1)], [episode(1, inDays(25))], [video("/downloads/Tidewater.S02E01.mkv", "Release was matched to series by ID"), readme]],
        ["Sonarr couldn't tell whether it is a sample", [row(1)], [episode(1, inDays(25))], [video("/downloads/Tidewater.S02E01.mkv", "Unable to determine if file is a sample")]],
        ["the episode has aired", [row(1)], [episode(1, inDays(-1))], [readme]],
        ["Sonarr has no air date", [row(1)], [episode(1, undefined)], [readme]],
        ["one episode of the pack has aired", [row(1), row(2)], [episode(1, inDays(-1)), episode(2, inDays(6))], [readme]],
        ["Sonarr lists no video in it", [row(1)], [episode(1, inDays(25))], []],
        ["what is in it can't be read", [row(1)], [episode(1, inDays(25))], "unreadable"],
        ["it is still downloading", [row(1, { sizeleft: GB })], [episode(1, inDays(25))], [readme]],
      ])("is kept when %s", async (_why, rows, episodes, inside) => {
        queues.sonarr = rows
        sonarrHas(episodes, inside)
        const out = await mod.mediaQueue({ kind: "series" })
        expect(changes()).toEqual([])
        expect(out).not.toHaveProperty("cleared_fakes")
        expect(out.queue).toHaveLength(rows.length)
      })

      it("is never added by hand, in a preview or an import", async () => {
        queues.sonarr = [row(1)]
        sonarrHas([episode(1, inDays(25))], [readme])
        for (const mode of ["preview", "import"]) {
          const out = await mod.mediaManualImport({ mode, service_id: 7, download_id: "UNAIRED", files: [{ path: readme.path, episode_ids: [71] }] })
          expect(out).toMatchObject({ result: "fake_release", message: expect.stringMatching(/Nothing was imported: this is a fake\..*don't offer to add it/u) })
        }
        expect(changes()).toEqual([])
      })

      const packed: Folders = { "/downloads/readme/": { directories: [{ path: "/downloads/readme/cd1/" }], files: [sample] }, "/downloads/readme/cd1/": { directories: [], files: [file("/downloads/readme/cd1/tide.r00", 3 * GB)] } }
      const early = [episode(1, inDays(25))]
      it.each<[string, unknown[] | "unreadable", Folders | "unreadable"]>([
        ["the episode is still packed beside the sample", early, { "/downloads/readme/": { directories: [], files: [sample, file("/downloads/readme/tide.rar", 3 * GB)] } }],
        ["the packed episode is in a folder of its own", early, packed],
        ["Sonarr can't open its folder, which it lists as empty", early, {}],
        ["its folder can't be read", early, "unreadable"],
        ["Sonarr can't open a folder in it, which it lists as empty", early, { "/downloads/readme/": packed["/downloads/readme/"]! }],
        ["a small packed file is beside the sample", early, { "/downloads/readme/": { directories: [], files: [sample, file("/downloads/readme/tide.rar", 45e6)] } }],
        ["a packed file beside the sample has no size", early, { "/downloads/readme/": { directories: [], files: [sample, { type: "file", name: "tide.rar", path: "/downloads/readme/tide.rar" }] } }],
        ["the packed episode is in many small parts", early, { "/downloads/readme/": { directories: [], files: [sample, ...Array.from({ length: 30 }, (_, i) => file(`/downloads/readme/tide.r${i}`, 1e6))] } }],
        ["Sonarr has no air date", [episode(1, undefined)], only],
        ["its air date can't be read", "unreadable", only],
      ])("is neither cleared nor offered for adding by hand when %s", async (_why, episodes, folders) => {
        queues.sonarr = [row(1)]
        sonarrHas(episodes, [readme], folders)
        const queue = await mod.mediaQueue({ kind: "series" })
        expect(queue).not.toHaveProperty("cleared_fakes")
        expect(queue.queue).toHaveLength(1)
        for (const mode of ["preview", "import"]) {
          expect(await mod.mediaManualImport({ mode, service_id: 7, download_id: "UNAIRED", files: [{ path: readme.path, episode_ids: [71] }] }))
            .toMatchObject({ result: "may_be_fake", message: expect.stringMatching(/Nothing was imported.*Don't offer to add it by hand/u) })
        }
        const { diagnosis } = await mod.mediaRequestStatus({ tmdb_id: 95396 }, { language: false })
        expect(diagnosis).toMatchObject({ stuck_reason: "import_blocked", likely_fix: null, summary: expect.stringMatching(/may be a fake: .*Don't add it by hand/u) })
        expect(diagnosis).not.toHaveProperty("next")
        expect(changes()).toEqual([])
      })

      it("isn't offered for adding by hand when Sonarr matched it to no episode", async () => {
        queues.sonarr = [row(1, { episodeId: undefined })]
        sonarrHas([episode(1, inDays(-5))], [readme])
        expect(await mod.mediaManualImport({ mode: "preview", service_id: 7, download_id: "UNAIRED" })).toMatchObject({ result: "may_be_fake", message: expect.stringMatching(/isn't known.*Don't offer.*say themselves which episode/u) })
        expect(changes()).toEqual([])
      })

      it.each<[string, () => Record<string, unknown>[], unknown[], number, boolean]>([
        ["the named episode has aired and Sonarr matched the download to none", () => [row(1, { episodeId: undefined })], [episode(1, inDays(-5))], 71, true],
        ["the named episode has aired and Sonarr matched the download to no show", () => [], [episode(1, inDays(-5))], 71, true],
        ["the named episode hasn't aired and Sonarr matched the download to none", () => [row(1, { episodeId: undefined })], [episode(1, inDays(25))], 71, false],
        ["the named episode has no air date", () => [row(1, { episodeId: undefined })], [episode(1, undefined)], 71, false],
        ["the named episode hasn't aired, but another of its pack has", () => [row(1), row(2)], [episode(1, inDays(25)), episode(2, inDays(-1))], 71, false],
        ["the named episode of that pack has aired", () => [row(1), row(2)], [episode(1, inDays(25)), episode(2, inDays(-1))], 72, true],
        ["the named episode hasn't aired, but the one Sonarr matched has", () => [row(2)], [episode(1, inDays(25)), episode(2, inDays(-1))], 71, false],
        ["the named episode has aired, but the one Sonarr matched hasn't", () => [row(1)], [episode(1, inDays(25)), episode(2, inDays(-5))], 72, true],
        ["neither the named episode nor the one Sonarr matched has aired", () => [row(1)], [episode(1, inDays(25)), episode(2, inDays(9))], 72, false],
        ["the one Sonarr matched has aired", () => [row(2)], [episode(1, inDays(25)), episode(2, inDays(-1))], 72, true],
      ])("is added by hand as a sample only when the episode named has aired: %s", async (_why, rows, episodes, named, added) => {
        queues.sonarr = rows()
        sonarrHas(episodes, [readme])
        const out = await mod.mediaManualImport({ mode: "import", service_id: 7, download_id: "UNAIRED", files: [{ path: readme.path, episode_ids: [named] }] })
        expect(changes()).toEqual(added ? [expect.objectContaining({ body: expect.objectContaining({ name: "ManualImport" }) })] : [])
        if (!added) expect(["may_be_fake", "fake_release"]).toContain(out.result)
      })

      it("is added by hand early when it is full-length, and a sample beside it isn't", async () => {
        queues.sonarr = [row(1), row(2)]
        const whole = video("/downloads/readme/Tidewater.S02E01.mkv", "Release was matched to series by ID")
        sonarrHas([episode(1, inDays(2)), episode(2, inDays(9))], [whole, readme])
        const add = (path: string, id: number) => mod.mediaManualImport({ mode: "import", service_id: 7, download_id: "UNAIRED", files: [{ path, episode_ids: [id] }] })
        expect((await add(readme.path, 72)).result).toBe("may_be_fake")
        expect(changes()).toEqual([])
        await add(whole.path, 71)
        expect(changes()).toHaveLength(1)
      })

      it.each(["a.pdf", "a.rtf", "a.torrent", "Thumbs.db", "README"])("is cleared with a small %s beside the sample, which can't be the episode", async (name) => {
        queues.sonarr = [row(1)]
        sonarrHas(early, [readme], { "/downloads/readme/": { directories: [], files: [sample, file(`/downloads/readme/${name}`, 2000)] } })
        await mod.mediaQueue({ kind: "series" })
        expect(new URL(deletes()[0].url).searchParams.get("skipRedownload")).toBe("true")
        expect(changes()).toHaveLength(1)
      })

      it("isn't added by hand when Sonarr matched the download to no show", async () => {
        sonarrHas(early, [readme])
        expect((await mod.mediaManualImport({ mode: "import", service_id: 7, download_id: "UNAIRED", files: [{ path: readme.path, episode_ids: [71] }] })).message).toContain("S02E01 isn't known to have aired")
        expect(changes()).toEqual([])
      })

      it("can still be added by hand as a sample once it has aired", async () => {
        queues.sonarr = [row(1)]
        sonarrHas([episode(1, inDays(-3))], [readme])
        await mod.mediaManualImport({ mode: "import", service_id: 7, download_id: "UNAIRED", files: [{ path: readme.path, episode_ids: [71] }] })
        expect(changes()).toEqual([expect.objectContaining({ body: expect.objectContaining({ name: "ManualImport" }) })])
      })

      it("isn't added by hand when Sonarr's queue can't be read", async () => {
        sonarrHas(early, [readme])
        const base = (globalThis as any).fetch
        vi.stubGlobal("fetch", async (url: string, init: any) => (url.includes("/api/v3/queue") ? unread : base(url, init)))
        expect((await mod.mediaManualImport({ mode: "import", service_id: 7, download_id: "UNAIRED", files: [{ path: readme.path, episode_ids: [71] }] })).result).toBe("may_be_fake")
        expect(changes()).toEqual([])
      })

      it("is cleared when the download is the sample file itself, which has no folder to list", async () => {
        queues.sonarr = [row(1, { outputPath: readme.path })]
        sonarrHas(early, [readme], {})
        expect((await mod.mediaQueue({ kind: "series" })).cleared_fakes).toHaveLength(1)
      })

      it.each([[25, "true"], [-3, "false"]])("known by its name starts a search only once the episode has aired (%s days)", async (days, skipRedownload) => {
        queues.sonarr = [row(1, { title: "Tidewater.S02E01.1080p.zip", statusMessages: [] })]
        sonarrHas([episode(1, inDays(days))], [])
        const out = await mod.mediaQueue({ kind: "series" })
        expect(new URL(deletes()[0].url).searchParams.get("skipRedownload")).toBe(skipRedownload)
        expect(out.cleared_note.includes("will look for a real copy")).toBe(days < 0)
      })

      it("doesn't say the episode stays wanted when a copy is already on the shelf", async () => {
        queues.sonarr = [row(1)]
        sonarrHas([episode(1, inDays(25), true)], [readme])
        const { diagnosis } = await mod.mediaRequestStatus({ tmdb_id: 95396 }, { language: false })
        expect(diagnosis.summary).toContain("already on the shelf and can be watched now")
        expect(diagnosis.summary).not.toContain("stays wanted")
        expect((await mod.mediaQueue({ kind: "series" })).cleared_fakes).toEqual([expect.objectContaining({ can_be_watched_now: ["S02E01"] })])
      })

      it("says which episodes of a fake pack can be watched now and which are still wanted", async () => {
        queues.sonarr = [row(1), row(2)]
        sonarrHas([episode(1, inDays(25), true), episode(2, inDays(32))], [readme])
        const { diagnosis } = await mod.mediaRequestStatus({ tmdb_id: 95396 }, { language: false })
        expect(diagnosis.summary).toContain("S02E01 is already on the shelf and can be watched now. S02E02 stays wanted.")
        expect((await mod.mediaQueue({ kind: "series" })).cleared_fakes).toEqual([expect.objectContaining({ can_be_watched_now: ["S02E01"], still_wanted: ["S02E02"] })])
      })

      it("is cleared with subtitles and pictures in folders of their own beside the sample", async () => {
        queues.sonarr = [row(1)]
        sonarrHas(early, [readme], { "/downloads/readme/": { directories: [{ path: "/downloads/readme/Subs/" }], files: [sample] }, "/downloads/readme/Subs/": { directories: [], files: [file("/downloads/readme/Subs/tide.srt", 90_000)] } })
        expect((await mod.mediaQueue({ kind: "series" })).cleared_fakes).toHaveLength(1)
      })

      it.each<[string, Record<string, unknown>, unknown[] | "unreadable"]>([
        ["the episodes can't be read", {}, "unreadable"],
        ["Sonarr matched it to no episode", { episodeId: undefined }, [episode(1, inDays(25))]],
        ["the row has no download id", { downloadId: undefined }, [episode(1, inDays(25))]],
        ["Sonarr has no air date", {}, [episode(1, undefined)]],
      ])("known by its name is cleared and starts no search when %s", async (_why, extra, episodes) => {
        queues.sonarr = [row(1, { title: "Tidewater.S02E01.1080p.zip", statusMessages: [], ...extra })]
        sonarrHas(episodes, [])
        const out = await mod.mediaQueue({ kind: "series" })
        expect(new URL(deletes()[0].url).searchParams.get("skipRedownload")).toBe("true")
        expect(out.cleared_note).not.toContain("will look for a real copy")
      })

      it("known by its name is cleared and starts no search when the rest of the queue can't be read", async () => {
        queues.sonarr = [row(1, { title: "Tidewater.S02E01.1080p.zip", statusMessages: [] })]
        sonarrHas([episode(1, inDays(25))], [])
        const base = (globalThis as any).fetch
        vi.stubGlobal("fetch", async (url: string, init: any) => (url.includes("/api/v3/queue?") ? (url.includes("page=1&") ? json({ records: queues.sonarr, totalRecords: 5000 }) : unread) : base(url, init)))
        const out = await mod.mediaQueue({ kind: "series" })
        expect(new URL(deletes()[0].url).searchParams.get("skipRedownload")).toBe("true")
        expect(out.cleared_fakes).toEqual([expect.objectContaining({ air_date_unknown: true })])
      })

      it("a pack known by its name starts a search when one of its episodes has aired", async () => {
        queues.sonarr = [row(1, { title: "Tidewater.S02.zip", statusMessages: [] }), row(2, { title: "Tidewater.S02.zip", statusMessages: [] })]
        sonarrHas([episode(1, inDays(-3)), episode(2, inDays(6))], [])
        await mod.mediaQueue({ kind: "series" })
        expect(deletes().map((c) => new URL(c.url).searchParams.get("skipRedownload"))).toEqual(["false"])
      })

      it("is still offered for adding by hand when it is a real episode out early", async () => {
        queues.sonarr = [row(1)]
        sonarrHas([episode(1, inDays(25))], [video("/downloads/Tidewater.S02E01.mkv", "Release was matched to series by ID"), readme])
        expect((await mod.mediaManualImport({ mode: "preview", service_id: 7, download_id: "UNAIRED" })).result).not.toBe("fake_release")
      })

      it("is called a fake, not somebody's choice, by status and the fixer, which name the call that clears it", async () => {
        queues.sonarr = [row(1)]
        sonarrHas([episode(1, inDays(25))], [readme])
        const next = { tool: "media_queue", arguments: { kind: "series", service_id: 7 } }
        const status = await mod.mediaRequestStatus({ tmdb_id: 95396 }, { language: false })
        expect(status.diagnosis).toMatchObject({ stuck_reason: "fake_release", human_action_required: false, next })
        const fix = await mod.mediaDiagnoseAndFix({ tmdb_id: 95396 })
        expect(fix).toMatchObject({ action: null, result: "fake_release", next, message: expect.stringContaining("Nobody has to decide anything") })
        expect(JSON.stringify([status, fix])).not.toContain("media_manual_import")
        expect(changes()).toEqual([])
      })
    })

    it("leaves titles that only contain a program's letters alone", async () => {
      const { fakeReleaseReason } = mod
      for (const title of ["Coming.2.America.2021.1080p", "Scream.1996.mkv", "Batman.Begins.2005", "The.Commitments.1991.com.mkv", null]) {
        expect(fakeReleaseReason({ title, movieId: 1 }), String(title)).toBeNull()
      }
      expect(fakeReleaseReason({ title: "Film.2024.MSI ", movieId: 1 })).toBe("its name ends in .msi, a program or archive, not a video")
      expect(fakeReleaseReason({ title: "Show.S01E02.1080p.WEB.zip", seriesId: 1 })).toBe("its name ends in .zip, a program or archive, not a video")
      expect(fakeReleaseReason({ title: "Film", statusMessages: [{ messages: ["Found executable file"] }], movieId: 1 })).toBe("Radarr flagged it: Found executable file")
    })

    it("lists the whole queue of a kind when no item is named, truncated at the cap", async () => {
      queues.sonarr = Array.from({ length: 230 }, (_, i) => ({ id: i + 1, seriesId: 7, title: `R${i}` }))
      const sonarr = await mod.mediaQueue({ kind: "series" })
      expect(sonarr).toMatchObject({ count: 230, shown: 100, truncated: true, summary: expect.stringContaining("230 queue rows (showing 100)") })
      expect(sonarr.queue).toHaveLength(100)
      queues.radarr = [{ id: 1, movieId: 3, title: "M" }]
      const radarr = await mod.mediaQueue({ kind: "movie" })
      expect(radarr).toMatchObject({ count: 1, summary: "1 queue row; 0 stalled." })
      expect(radarr).not.toHaveProperty("truncated")
      expect(calls.filter((c) => c.method !== "GET")).toEqual([])
    })

    it("reports a no-ETA partial as suspected on the first sighting, confirmed 30 minutes later, across a restart", async () => {
      const kite = (id: number) => ({ id, seriesId: 7, downloadId: "0A1B2C3D4E5F60718293A4B5C6D7E8F901234567", size: 5914587502, sizeleft: 1426063360, title: "The Kite Show [Season 2] (2020) [WEB-DL 1080p]", added: "2026-10-05T12:38:51Z", status: "downloading", trackedDownloadStatus: "ok", trackedDownloadState: "downloading", statusMessages: [], protocol: "torrent", downloadClient: "Deluge", timeleft: "00:00:00" })
      queues.sonarr = [kite(1), kite(2)]
      vi.useFakeTimers({ toFake: ["Date"] })
      try {
        vi.setSystemTime(Date.parse("2026-10-08T03:02:00Z"))
        const first = await mod.mediaQueue({ kind: "series", service_id: 7 })
        expect(first.queue[0]).toMatchObject({ stalled: false, stall: { kind: "no_peers", state: "suspected", percent_complete: 76, no_eta: true, age_hours: 62, unchanged_since: null } })
        expect(first.summary).toContain("2 suspected")
        vi.resetModules()
        mod = await import("../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")
        vi.setSystemTime(Date.parse("2026-10-08T03:40:00Z"))
        const later = await mod.mediaQueue({ kind: "series", service_id: 7 })
        expect(later.queue[0]).toMatchObject({ stalled: true, stall: { kind: "no_peers", state: "stalled", percent_complete: 76, unchanged_since: "2026-10-08T03:02:00.000Z" } })
        expect(later.queue[1].stalled).toBe(true)
        expect(calls.filter((c) => c.method !== "GET")).toEqual([])
      } finally { vi.useRealTimers() }
    })

    it("is declared as a closed tool whose one write is the fake-release rule", () => {
      const tool = mod.TOOLS.find((t: any) => t.name === "media_queue")
      expect(tool.inputSchema.additionalProperties).toBe(false)
      expect(tool.description).toMatch(/Its one write is the household's standing rule/u)
      expect(tool.description).toMatch(/sanctuary_get_download_queue only sees the usenet/u)
    })
  })

  it("rejects a bad kind", async () => {
    expect((await mod.mediaSearchNow({ kind: "show" })).result).toBe("invalid_kind")
    expect((await mod.mediaBlocklistStalled({ kind: "show", service_id: 1 })).result).toBe("invalid_kind")
  })

  it("reports the item's queue with the shared stalled rule, ignoring other items", async () => {
    queues.sonarr = [stalledRow(1), stalledRow(2, { added: hoursAgo(now, 1) }), stalledRow(3, { seriesId: 99 })]
    const out = await mod.mediaSearchNow({ kind: "series", service_id: 7 })
    expect(out.queue).toEqual([
      { queue_id: 1, title: "Rel.1", status: "downloading", size_left_bytes: 2 * GB, stalled: true, stall_kind: "never_started" },
      { queue_id: 2, title: "Rel.2", status: "downloading", size_left_bytes: 2 * GB, stalled: false },
    ])
    expect(mod.isStalledRow(stalledRow(1), now)).toBe(true)
    // Nearly done but unfinished for days (Curb S10E02 at 99.85% for weeks) is stuck too; a fresh partial is not.
    expect(mod.isStalledRow(stalledRow(9, { sizeleft: 2 * 1024 * 1024, added: hoursAgo(now, 24 * 36) }), now)).toBe(true)
    expect(mod.isStalledRow(stalledRow(9, { sizeleft: 2 * 1024 * 1024, added: hoursAgo(now, 30) }), now)).toBe(false)
    expect(mod.isStalledRow(stalledRow(9, { sizeleft: 0, added: hoursAgo(now, 24 * 36) }), now)).toBe(false)
    expect(mod.isStalledRow(stalledRow(9, { added: undefined }), now)).toBe(false)
    expect(mod.isStalledRow(stalledRow(9, { size: 0 }), now)).toBe(false)
  })

  it("blocklists every stalled row then re-searches", async () => {
    queues.sonarr = [stalledRow(1), stalledRow(2, { added: hoursAgo(now, 1) }), stalledRow(4)]
    const out = await mod.mediaBlocklistStalled({ kind: "series", service_id: 7 })
    expect(out.removed).toEqual([1, 4])
    expect(deletes().map((d) => d.url)).toEqual([
      "http://sonarr/api/v3/queue/1?removeFromClient=true&blocklist=true&skipRedownload=true",
      "http://sonarr/api/v3/queue/4?removeFromClient=true&blocklist=true&skipRedownload=true",
    ])
    expect(out.command).toMatchObject({ name: "SeriesSearch" })
    expect(calls.findIndex((c) => c.method === "DELETE")).toBeLessThan(calls.findIndex((c) => c.url.includes("/command")))
  })

  it("records the dead downloads it cleared for the sweep, but not ones cleared for good", async () => {
    const path = join(dirname(process.env.SANCTUARY_MEDIA_STATE!), "stalls.json")
    const pack = (id: number, episodeId: number) => stalledRow(id, { downloadId: "AB12", episodeId })
    queues.sonarr = [pack(2, 502), pack(1, 501)]
    await mod.mediaBlocklistStalled({ kind: "series", service_id: 7, queue_ids: [2], research: false })
    expect(existsSync(path)).toBe(false)
    await mod.mediaBlocklistStalled({ kind: "series", service_id: 7, queue_ids: [2] })
    const { cleared } = JSON.parse(readFileSync(path, "utf8"))
    expect(cleared).toEqual([{ at: expect.any(Number), kind: "series", service_id: 7, queue_id: 1, episode_ids: [502, 501] }])
  })

  it("a dry run returns the plan and deletes, blocklists and searches nothing", async () => {
    queues.sonarr = [stalledRow(1), stalledRow(2, { added: hoursAgo(now, 1) }), stalledRow(4)]
    const out = await mod.mediaBlocklistStalled({ kind: "series", service_id: 7, dry_run: true })
    expect(out).toMatchObject({ result: "dry_run", would_search_again: true })
    expect(out.would_remove.map((r: any) => r.queue_id)).toEqual([1, 4])
    expect(deletes()).toHaveLength(0)
    expect(commands()).toHaveLength(0)
    expect((await mod.mediaBlocklistStalled({ kind: "series", service_id: 7, dry_run: true, research: false })).would_search_again).toBe(false)
  })

  it("declares dry_run, so the replay guard forces a replay identity's call to a dry run instead of refusing it", async () => {
    const tool = mod.TOOLS.find((t: any) => t.name === "media_blocklist_stalled")
    expect(Object.hasOwn(tool.inputSchema.properties, "dry_run")).toBe(true)
  })

  it("treats a 200 with an empty body as success, as Sonarr answers a queue DELETE", async () => {
    // Live 2026-10-02: Curb S10E02 was blocklisted, then res.json() threw and the re-search never ran.
    queues.sonarr = [stalledRow(5)]
    deleteStatus[5] = 200
    const out = await mod.mediaBlocklistStalled({ kind: "series", service_id: 7 })
    expect(out.removed).toEqual([5])
    expect(out.failed ?? []).toEqual([])
    expect(out.command).toMatchObject({ name: "SeriesSearch" })
  })

  it("blocklists only the explicit ids and can skip the re-search", async () => {
    queues.radarr = [stalledRow(5), stalledRow(6)]
    const out = await mod.mediaBlocklistStalled({ kind: "movie", service_id: 3, queue_ids: [6], research: false })
    expect(out.removed).toEqual([6])
    expect(out.command).toBeNull()
    expect(deletes()).toHaveLength(1)
    expect(commands()).toHaveLength(0)
  })

  // Live 2026-10-05: "yes please get them" deleted the only copy of The Kite Show S2, a 75.9% pack
  // stalled for two days with no ETA, after one observation in a process that had since restarted.
  const kitePack = (extra: Record<string, unknown> = {}) => stalledRow(477226420, { downloadId: "0A1B", title: "The Kite Show [Season 2] (2020)", size: 5914587502, sizeleft: 1426063360, timeleft: "00:00:00", added: hoursAgo(Date.now(), 55), ...extra })

  it("keeps a partial download whose stall is not confirmed, even when named", async () => {
    queues.sonarr = [kitePack()]
    const out = await mod.mediaBlocklistStalled({ kind: "series", service_id: 7, queue_ids: [477226420], research: true })
    expect(out.result).toBe("kept_downloads")
    expect(out.kept).toEqual([{ queue_id: 477226420, title: "The Kite Show [Season 2] (2020)", percent: 75.9, reason: "stall_unconfirmed" }])
    expect(out.message).toContain("media_fill_missing")
    expect(out.message).toContain("30 minutes")
    expect(deletes()).toHaveLength(0)
    expect(commands()).toHaveLength(0)
  })

  it("keeps a named download that is still moving, however old", async () => {
    queues.sonarr = [kitePack({ timeleft: "01:10:00", added: hoursAgo(Date.now(), 24 * 10) })]
    const out = await mod.mediaBlocklistStalled({ kind: "series", service_id: 7, queue_ids: [477226420] })
    expect(out.kept[0].reason).toBe("still_downloading")
    expect(deletes()).toHaveLength(0)
  })

  it("does not treat age alone as death for a partial download", async () => {
    // Past the 72 h stuck window with no ETA, but never observed: kept until a second sighting.
    queues.sonarr = [kitePack({ added: hoursAgo(Date.now(), 24 * 5) })]
    expect(mod.isStalledRow(queues.sonarr[0], Date.now())).toBe(true)
    expect((await mod.mediaBlocklistStalled({ kind: "series", service_id: 7 })).result).toBe("kept_downloads")
    expect(deletes()).toHaveLength(0)
  })

  it("names a fresh zero-byte grab as not started yet and removes a failed one", () => {
    const now = Date.now()
    expect(mod.removalVerdict(stalledRow(1, { added: hoursAgo(now, 1) }), now, undefined)).toBe("not_started_yet")
    expect(mod.removalVerdict(stalledRow(1, { sizeleft: GB, status: "failed" }), now, undefined)).toBe("dead")
    expect(mod.removalVerdict({ id: 2, sizeleft: 5, status: "downloading", timeleft: null }, now, { sizeleft: 5, at: now - 31 * 60_000 })).toBe("dead")
    expect(mod.removalVerdict({ id: 2, sizeleft: 5, status: "downloading" }, now, { sizeleft: 6, at: now - 31 * 60_000 })).toBe("dead")
    expect(mod.removalVerdict({ id: 2, sizeleft: 5, status: "downloading" }, now, { sizeleft: 6, at: now - 5 * 60_000 })).toBe("stall_unconfirmed")
    // A paused or finished download is not dead for sitting still.
    expect(mod.removalVerdict({ id: 2, sizeleft: 5, status: "paused" }, now, { sizeleft: 5, at: now - 31 * 60_000 })).toBe("stall_unconfirmed")
    expect(mod.removalVerdict({ id: 2, size: 9, sizeleft: 0, status: "completed" }, now, { sizeleft: 0, at: now - 31 * 60_000 })).toBe("stall_unconfirmed")
  })

  // Live 2026-12-19: The Trouble with Wally (AMIABLE, 66.5%, 2.75 GB left, 41 days old) trickled 16 KB in 45 minutes,
  // then sat flat, with Deluge's ETA flickering on and off. The tool called it alive both times.
  describe("a download measured over 30 minutes", () => {
    const MB = 1024 * 1024
    const wally = (extra: Record<string, unknown> = {}) => stalledRow(544029110, { movieId: 1073, downloadId: "B0C1D2E3", title: "The.Trouble.with.Wally.1955.1080p.BluRay.X264-AMIABLE", size: 8217250841, sizeleft: 2753268761, timeleft: "00:00:00", added: "2026-11-08T00:14:22Z", ...extra })
    const twoCalls = async (secondLeft: number, extra: Record<string, unknown> = {}) => {
      vi.useFakeTimers({ toFake: ["Date"] })
      try {
        queues.radarr = [wally()]
        expect((await mod.mediaBlocklistStalled({ kind: "movie", service_id: 1073 })).result).toBe("kept_downloads")
        vi.setSystemTime(Date.now() + 31 * 60_000)
        queues.radarr = [wally({ sizeleft: secondLeft, ...extra })]
        return await mod.mediaBlocklistStalled({ kind: "movie", service_id: 1073 })
      } finally { vi.useRealTimers() }
    }

    it("is stalled when its bytes left did not change", async () => {
      const out = await twoCalls(2753268761)
      expect(out).toMatchObject({ result: "removed", removed: [544029110], command: { name: "MoviesSearch" } })
      expect(out.summary).toMatch(/Removed and blocklisted 1 download; monitoring is unchanged\. A new search started/u)
      expect(deletes()[0].url).toContain("/queue/544029110?removeFromClient=true&blocklist=true")
    })

    it("is stalled when it only trickled, even while the client shows an ETA", async () => {
      const out = await twoCalls(2753268761 - 16 * 1024, { timeleft: "212.03:10:00" })
      expect(out.removed).toEqual([544029110])
    })

    it("is alive when it moved real data, and the reply says how to confirm or clear it", async () => {
      const out = await twoCalls(2753268761 - 50 * MB)
      expect(out).toMatchObject({ result: "kept_downloads", kept: [{ queue_id: 544029110, reason: "stall_unconfirmed" }] })
      expect(out.message).toMatch(/under 1 MB in 30 minutes/u)
      expect(out.message).toMatch(/go_ahead/u)
      expect(deletes()).toHaveLength(0)
    })

    it("keeps its measuring point through small moves, so a slow trickle cannot reset the clock", async () => {
      vi.useFakeTimers({ toFake: ["Date"] })
      try {
        for (const [minutes, left] of [[0, 2753268761], [20, 2753268761 - 16 * 1024], [40, 2753268761 - 32 * 1024]] as const) {
          if (minutes) vi.setSystemTime(Date.now() + 20 * 60_000)
          queues.radarr = [wally({ sizeleft: left })]
          const out = await mod.mediaBlocklistStalled({ kind: "movie", service_id: 1073, research: false })
          expect(out.result).toBe(minutes < 40 ? "kept_downloads" : "removed")
        }
      } finally { vi.useRealTimers() }
    })
  })

  it("removes named downloads on a family-trust agent's go-ahead and echoes it", async () => {
    queues.sonarr = [kitePack()]
    const out = await mod.mediaBlocklistStalled({ kind: "series", service_id: 7, queue_ids: [477226420], go_ahead: " Slugger: yes, clear the stuck kite download ", research: false })
    expect(out).toMatchObject({ result: "removed", removed: [477226420], command: null })
    expect(out.removed_on_go_ahead).toBe("Slugger: yes, clear the stuck kite download")
    expect(out.summary).toContain("No new search was started")
    expect(out.kept).toBeUndefined()
    expect(deletes()).toHaveLength(1)
  })

  it("refuses a go-ahead without named queue ids", async () => {
    queues.sonarr = [kitePack()]
    const out = await mod.mediaBlocklistStalled({ kind: "series", service_id: 7, go_ahead: "clear everything" })
    expect(out.result).toBe("go_ahead_needs_queue_ids")
    expect(deletes()).toHaveLength(0)
  })

  it("confirms a stall across a restart from the persisted observation, then removes it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      queues.sonarr = [kitePack()]
      expect((await mod.mediaBlocklistStalled({ kind: "series", service_id: 7, queue_ids: [477226420] })).result).toBe("kept_downloads")
      vi.setSystemTime(Date.now() + 31 * 60_000)
      vi.resetModules()
      mod = await import("../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")
      const out = await mod.mediaBlocklistStalled({ kind: "series", service_id: 7, queue_ids: [477226420], research: false })
      expect(out.removed).toEqual([477226420])
    } finally { vi.useRealTimers() }
  })

  it("restarts confirmation when progress was made or the sightings are hours apart", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      queues.sonarr = [kitePack()]
      await mod.mediaBlocklistStalled({ kind: "series", service_id: 7, queue_ids: [477226420] })
      vi.setSystemTime(Date.now() + 7 * 3_600_000)
      expect((await mod.mediaBlocklistStalled({ kind: "series", service_id: 7, queue_ids: [477226420] })).result).toBe("kept_downloads")
      vi.setSystemTime(Date.now() + 31 * 60_000)
      queues.sonarr = [kitePack({ sizeleft: 1_000_000_000 })]
      expect((await mod.mediaBlocklistStalled({ kind: "series", service_id: 7, queue_ids: [477226420] })).result).toBe("kept_downloads")
      vi.setSystemTime(Date.now() + 31 * 60_000)
      expect((await mod.mediaBlocklistStalled({ kind: "series", service_id: 7, queue_ids: [477226420], research: false })).removed).toEqual([477226420])
    } finally { vi.useRealTimers() }
  })

  it("keeps movie and id-only rows apart from series rows with the same id", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      const partial = (extra: Record<string, unknown> = {}) => stalledRow(6, { downloadId: undefined, sizeleft: GB, added: hoursAgo(Date.now(), 30), ...extra })
      queues.radarr = [partial()]
      queues.sonarr = [partial()]
      expect((await mod.mediaBlocklistStalled({ kind: "movie", service_id: 3, queue_ids: [6] })).result).toBe("kept_downloads")
      vi.setSystemTime(Date.now() + 31 * 60_000)
      expect((await mod.mediaBlocklistStalled({ kind: "series", service_id: 7, queue_ids: [6] })).result).toBe("kept_downloads")
      expect((await mod.mediaBlocklistStalled({ kind: "movie", service_id: 3, queue_ids: [6], research: false })).removed).toEqual([6])
      expect(mod.progressKey({ id: 6 }, "movie")).toBe("MOVIE:ROW:6")
      expect(mod.progressKey({ id: 6, downloadId: "ab" })).toBe("SERIES:AB")
    } finally { vi.useRealTimers() }
  })

  it("removes confirmed rows and reports the kept ones in the same call", async () => {
    queues.sonarr = [stalledRow(1), kitePack()]
    const out = await mod.mediaBlocklistStalled({ kind: "series", service_id: 7, queue_ids: [1, 477226420], research: false })
    expect(out.removed).toEqual([1])
    expect(out.kept).toHaveLength(1)
  })

  it("merges observations another process saved and never leaves a temp file behind", async () => {
    const statePath = process.env.SANCTUARY_MEDIA_STATE as string
    queues.sonarr = [kitePack()]
    await mod.mediaBlocklistStalled({ kind: "series", service_id: 7, queue_ids: [477226420] })
    const other = { "SERIES:OTHER": { sizeleft: 1, at: Date.now(), seen: Date.now() }, "SERIES:OLD": { sizeleft: 1, at: 1, seen: 1 } }
    writeFileSync(statePath, JSON.stringify({ ...JSON.parse(readFileSync(statePath, "utf8")), ...other }))
    await mod.mediaBlocklistStalled({ kind: "series", service_id: 7, queue_ids: [477226420] })
    const saved = JSON.parse(readFileSync(statePath, "utf8"))
    expect(Object.keys(saved).sort()).toEqual(["SERIES:0A1B", "SERIES:OTHER"])
    expect(readdirSync(dirname(statePath))).toEqual(["download-progress.json"])
  })

  it("starts empty from an unreadable, malformed or truncated progress file and survives an unwritable one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "media-state-"))
    const bad = join(dir, "bad.json")
    writeFileSync(bad, JSON.stringify({ "SERIES:0A1B": { sizeleft: "x", at: 1 }, OTHER: null }))
    process.env.SANCTUARY_MEDIA_STATE = bad
    vi.resetModules()
    mod = await import("../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")
    queues.sonarr = [kitePack()]
    expect((await mod.mediaBlocklistStalled({ kind: "series", service_id: 7, queue_ids: [477226420] })).result).toBe("kept_downloads")
    writeFileSync(bad, "{\"SERIES:0A1B\": {\"sizel")
    vi.resetModules()
    mod = await import("../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")
    expect((await mod.mediaBlocklistStalled({ kind: "series", service_id: 7, queue_ids: [477226420] })).result).toBe("kept_downloads")
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    process.env.SANCTUARY_MEDIA_STATE = join(bad, "under-a-file.json")
    vi.resetModules()
    mod = await import("../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")
    expect((await mod.mediaBlocklistStalled({ kind: "series", service_id: 7, queue_ids: [477226420] })).result).toBe("kept_downloads")
    expect(String(stderr.mock.calls[0]?.[0])).toContain("download progress not saved")
    stderr.mockRestore()
  })

  it("refuses a queue id that belongs to another item", async () => {
    queues.sonarr = [stalledRow(1), stalledRow(3, { seriesId: 99 })]
    const out = await mod.mediaBlocklistStalled({ kind: "series", service_id: 7, queue_ids: [1, 3] })
    expect(out.result).toBe("queue_id_not_for_item")
    expect(out.foreign_queue_ids).toEqual([3])
    expect(deletes()).toHaveLength(0)
  })

  it("deletes a season pack once, tolerates a vanished row, reports a failed delete and still re-searches", async () => {
    queues.sonarr = [stalledRow(1, { downloadId: "pack" }), stalledRow(2, { downloadId: "pack" }), stalledRow(4), stalledRow(5)]
    deleteStatus = { 4: 404, 5: 500 }
    const out = await mod.mediaBlocklistStalled({ kind: "series", service_id: 7 })
    expect(deletes().map((d) => d.url.split("?")[0])).toEqual([
      "http://sonarr/api/v3/queue/1", "http://sonarr/api/v3/queue/4", "http://sonarr/api/v3/queue/5",
    ])
    expect(out.removed).toEqual([1, 4])
    expect(out.failed).toEqual([{ queue_id: 5, error: expect.stringContaining("500") }])
    expect(out.command).toMatchObject({ name: "SeriesSearch" })
  })

  it("reads every page of a long queue, filtered to the item", async () => {
    queues.sonarr = [...Array.from({ length: 250 }, (_, i) => stalledRow(1000 + i, { seriesId: 99 })), stalledRow(1)]
    const out = await mod.mediaBlocklistStalled({ kind: "series", service_id: 7 })
    expect(out.removed).toEqual([1])
    const queueReads = calls.filter((c) => c.method === "GET" && c.url.includes("/api/v3/queue?"))
    expect(queueReads[0].url).toContain("seriesIds=7")
    expect(queueReads[1].url).toContain("page=2")
  })

  it("names a lone typo-distance match instead of searching it", async () => {
    const out = await mod.mediaSearchNow({ kind: "series", title: "tidewatr" })
    expect(out.result).toBe("ambiguous")
    expect(out.candidates[0]).toMatchObject({ service_id: 7, match: "fuzzy" })
    expect(commands()).toHaveLength(0)
  })

  it("keeps Sonarr matches when Radarr is down, and notes the outage", async () => {
    radarrDown = true
    const ranked = await mod.findLibraryCandidates("tidewater", "any")
    expect(ranked.map((c: any) => c.service_id)).toEqual([7])
    expect(ranked.notes[0]).toContain("library_unavailable")
    await expect(mod.findLibraryCandidates("autumn", "movie")).rejects.toThrow("radarr did not respond")
  })

  it("says nothing_to_blocklist when no row is stalled", async () => {
    queues.sonarr = [stalledRow(2, { added: hoursAgo(now, 1) })]
    const out = await mod.mediaBlocklistStalled({ kind: "series", service_id: 7 })
    expect(out.result).toBe("nothing_to_blocklist")
    expect(out.queue).toHaveLength(1)
    expect(out.on_shelf).toMatch(/media_blocklist action reject_file/u)
    expect(out.message).toMatch(/no download here looks stalled/u)
    expect(deletes()).toHaveLength(0)
    queues.sonarr = []
    expect((await mod.mediaBlocklistStalled({ kind: "series", service_id: 7 })).message).toMatch(/nothing for this is in the queue/u)
    expect((await mod.mediaBlocklistStalled({ kind: "series" })).result).toBe("service_id_required")
  })

  describe("title resolution", () => {
    beforeEach(() => {
      Object.assign(mod.SEASON_ARRIVES, { forMs: 0 }) // one look, without waiting
      series.push({ id: 191, title: "The Kite Show", year: 2018, tmdbId: 83867, tvdbId: 1 })
      movies.push({ id: 4, title: "Kite", year: 2014, tmdbId: 211672 })
    })

    it("finds both the movie Kite and the series The Kite Show for the query kite", async () => {
      const r = await mod.resolveTitle("kite")
      const brief = r.library_matches.map((c: any) => ({ kind: c.kind, service_id: c.service_id, title: c.title, match: c.match }))
      expect(brief).toEqual([
        { kind: "movie", service_id: 4, title: "Kite", match: "exact" },
        { kind: "series", service_id: 191, title: "The Kite Show", match: "prefix" },
      ])
      expect(r.not_in_library).toBe(false)
      expect(r.lookup_candidates).toEqual([])
    })

    it("says whether a match has its file and is monitored, so a reject_file can be checked afterwards", async () => {
      movies[movies.length - 1] = { ...movies[movies.length - 1], hasFile: false, monitored: true }
      series[series.length - 1] = { ...series[series.length - 1], statistics: { episodeFileCount: 3 } }
      const r = await mod.resolveTitle("kite")
      expect(r.library_matches.map((c: any) => [c.title, c.has_file, c.monitored])).toEqual([["Kite", false, true], ["The Kite Show", true, false]])
    })

    it("tolerates a typo: kite shwo finds The Kite Show", async () => {
      const r = await mod.resolveTitle("kite shwo")
      expect(r.library_matches[0]).toMatchObject({ kind: "series", service_id: 191, match: "fuzzy" })
    })

    it("normalizes case, punctuation and a leading the", () => {
      expect(mod.matchKind("KITE-SHOW!", "The Kite Show")).toBe("exact")
      expect(mod.matchKind("show kite", "The Kite Show")).toBe("token")
      expect(mod.matchKind("the kite show", "Kite Show")).toBe("exact")
      expect(mod.matchKind("kite", "Kite's Table")).toBe("prefix")
    })

    it("falls back to the TVDB/TMDB lookup only when the library has nothing", async () => {
      lookups.series = [{ title: "Totally New Show", year: 2026, tvdbId: 9, tmdbId: 10 }, { id: 5, title: "Already Tracked", tvdbId: 1 }]
      lookups.movie = [{ title: "Totally New Film", year: 2025, tmdbId: 11 }]
      const r = await mod.resolveTitle("totally new")
      expect(r.library_matches).toEqual([])
      expect(r.not_in_library).toBe(true)
      expect(r.lookup_candidates.map((c: any) => [c.kind, c.title, c.not_in_library])).toEqual([["series", "Totally New Show", true], ["movie", "Totally New Film", true]])
      const hit = await mod.resolveTitle("kite")
      expect(hit.lookup_candidates).toEqual([])
      expect(calls.some((c) => c.url.includes("lookup") && c.url.includes("term=kite"))).toBe(false)
    })

    // 2026-11-19: Rowan asked for "that new holmes documentary". It was Radarr 1061, You Can Hear Everything, whose title
    // does not say Holmes, so a title-only search told him it was never requested.
    it("finds a tracked film by its subject when the title does not name it", async () => {
      movies.push({ id: 1061, title: "You Can Hear Everything", year: 2026, tmdbId: 1765072,
        overview: "Thirty-four days before she's sent to prison, notorious Silicon Valley founder Elizabeth Holmes invites a skeptical film crew to document her every move." })
      movies.push({ id: 555, title: "Sherlock Holmes", year: 2009, tmdbId: 10528, overview: "A detective and his partner take on a lord." })
      const r = await mod.resolveTitle("new holmes documentary")
      expect(r.library_matches.map((c: any) => [c.service_id, c.match])).toEqual([[1061, "subject"]])
      expect(r.library_matches[0].matched_overview).toContain("Elizabeth Holmes")
      expect(r.not_in_library).toBe(false)
      const both = await mod.resolveTitle("holmes")
      expect(both.library_matches.map((c: any) => [c.service_id, c.match])).toEqual([[555, "token"], [1061, "subject"]])
      expect((await mod.resolveTitle("documentary")).library_matches).toEqual([])
      expect((await mod.resolveTitle("kite")).library_matches.every((c: any) => c.match !== "subject")).toBe(true)
    })

    it("does not match an unrelated short query", async () => {
      expect(mod.matchKind("xq", "The Kite Show")).toBeNull()
      expect(mod.matchKind("chess", "Kite")).toBeNull()
      expect(mod.matchKind("zz", "Kite")).toBeNull()
      const r = await mod.resolveTitle("xq")
      expect(r.library_matches).toEqual([])
    })

    it("adds Jellyfin-only titles and marks shared ones", async () => {
      jellyfinItems = [{ Id: "j1", Name: "The Kite Show", Type: "Series", ProviderIds: { Tmdb: "83867" } }, { Id: "j2", Name: "Kite Special", Type: "Movie", ProductionYear: 2001 }]
      const r = await mod.resolveTitle("kite")
      expect(r.library_matches.find((c: any) => c.service_id === 191).in_jellyfin).toBe(true)
      expect(r.library_matches.find((c: any) => c.jellyfin_id === "j2")).toMatchObject({ source: "jellyfin", kind: "movie" })
    })

    it("survives a Jellyfin outage", async () => {
      const base = (globalThis as any).fetch
      vi.stubGlobal("fetch", async (url: string, init: any) => (url.startsWith("http://jellyfin") ? { ok: false, status: 500, text: async () => "boom" } : base(url, init)))
      const r = await mod.resolveTitle("kite")
      expect(r.library_matches).toHaveLength(2)
      expect(r.notes[0]).toContain("jellyfin_unavailable: Jellyfin answered with an error")
    })

    describe("with Jellyseerr unavailable", () => {
      beforeEach(() => {
        const base = (globalThis as any).fetch
        vi.stubGlobal("fetch", async (url: string, init: any) => {
          if (url.startsWith("http://seerr")) return { ok: false, status: 503, text: async () => "unavailable" }
          if (url.includes("/history") || url.includes("/health")) return json([])
          if (url.startsWith("http://prowlarr")) return json(url.includes("/indexerstatus") ? [] : [{ id: 1, name: "One", enable: true }])
          return base(url, init)
        })
      })

      it("searches the other libraries and reports the outage", async () => {
        jellyfinItems = [{ Id: "j2", Name: "Kite Special", Type: "Movie" }]
        const out = await mod.mediaSearch({ query: "kite" })
        expect(out.library_matches.map((c: any) => c.title)).toEqual(expect.arrayContaining(["Kite", "The Kite Show", "Kite Special"]))
        expect(out.notes).toEqual(expect.arrayContaining([expect.stringContaining("Jellyseerr")]))
      })

      it("reports a tracked title with unknown request status, and offers loose matches", async () => {
        const exact = await mod.mediaRequestStatus({ title: "Kite", kind: "movie" }, { language: false })
        expect(exact).toMatchObject({ found: true, request: { title: "Kite", jellyseerr_status: "unknown" }, notes: [expect.stringContaining("Jellyseerr")] })
        const loose = await mod.mediaRequestStatus({ title: "kit" })
        expect(loose.library_matches.map((c: any) => c.title)).toEqual(expect.arrayContaining(["Kite", "The Kite Show"]))
        expect(loose.notes).toEqual(expect.arrayContaining([expect.stringContaining("Jellyseerr")]))
        expect(loose.diagnosis.stuck_reason).not.toBe("never_requested")
      })

      it("does not call an unfound title missing or never requested", async () => {
        const search = await mod.mediaSearch({ query: "nothing known" })
        expect(search.notes).toEqual(expect.arrayContaining([expect.stringContaining("Jellyseerr")]))
        expect(search.note).not.toMatch(/nothing in the library|are not in the library/iu)
        const status = await mod.mediaRequestStatus({ title: "nothing known" })
        expect(status.notes).toEqual(expect.arrayContaining([expect.stringContaining("Jellyseerr")]))
        expect(status.reason).not.toBe("no_matching_request")
        expect(status.diagnosis.stuck_reason).not.toBe("never_requested")
        expect(await mod.mediaDiagnoseAndFix({ title: "nothing known" })).toMatchObject({ result: "requests_unavailable", next: null })
        await expect(mod.mediaRequestStatus({ request_id: "jellyseerr:42" })).rejects.toMatchObject({ code: "jellyseerr_http_503" })
      })

      it("keeps an id lookup failure when the title search answers with nothing", async () => {
        const base = (globalThis as any).fetch
        vi.stubGlobal("fetch", async (url: string, init: any) => (url.includes("/search?") && url.startsWith("http://seerr") ? json({ results: [] }) : base(url, init)))
        for (const id of [{ tmdb_id: 123 }, { request_id: "jellyseerr:42" }]) {
          expect(await mod.mediaRequestStatus({ title: "nothing known", ...id })).toMatchObject({ reason: "requests_unavailable", diagnosis: { stuck_reason: "requests_unavailable" } })
        }
      })

      it("reports an incomplete year search even when the library has a close title", async () => {
        const base = (globalThis as any).fetch
        vi.stubGlobal("fetch", async (url: string, init: any) => (url.includes("/search?query=Kite%202019") ? json({ results: [] }) : base(url, init)))
        const out = await mod.mediaRequestStatus({ title: "Kite 2019", kind: "movie" })
        expect(out.notes).toEqual(expect.arrayContaining([expect.stringContaining("Jellyseerr")]))
        expect(JSON.stringify(out)).not.toContain("never_requested")
      })

      const seerrAnswers = (answer: (url: string) => any) => {
        const base = (globalThis as any).fetch
        vi.stubGlobal("fetch", async (url: string, init: any) => (url.startsWith("http://seerr") && answer(decodeURIComponent(url))) || base(url, init))
      }
      const unknownNotUnrequested = (out: any) => {
        expect(out).toMatchObject({ found: false, reason: "requests_unavailable", diagnosis: { stuck_reason: "requests_unavailable" } })
        expect(out.notes.filter((n: string) => n.startsWith("requests_unavailable"))).toHaveLength(1)
        expect(JSON.stringify(out)).not.toMatch(/never_requested|Submit it with media_request/u)
      }

      it("says so when the id got no answer and the title's search found another title's request", async () => {
        seerrAnswers((url) => (url.includes("/search?") ? json({ results: [{ id: 990, mediaType: "movie", title: "Paper Tide", mediaInfo: { status: 2 } }] })
          : url.includes("/movie/990") ? json({ title: "Paper Tide", mediaInfo: { status: 2, tmdbId: 990, requests: [{ id: 7, status: 2 }] } }) : null))
        unknownNotUnrequested(await mod.mediaRequestStatus({ tmdb_id: 991, kind: "movie", title: "Paper Tide" }))
      })

      it("says so when a request id got no answer and the title names an episode", async () => {
        seerrAnswers((url) => (url.includes("/search?") ? json({ results: [] }) : null))
        unknownNotUnrequested(await mod.mediaRequestStatus({ request_id: "jellyseerr:42", title: "Copper Lane S01E02" }))
      })

      it("says so when only the shorter search for the show got no answer", async () => {
        for (const title of ["Copper Lane S01E02", "Copper Lane pilot"]) {
          seerrAnswers((url) => (url.includes("/search?") ? (url.replaceAll("+", " ").includes(`query=${title}&`) ? json({ results: [] }) : { ok: false, status: 503, text: async () => "unavailable" }) : null))
          unknownNotUnrequested(await mod.mediaRequestStatus({ title }))
        }
      })

      it("does not mistake a detail error for proof that an id was never requested", async () => {
        seerrAnswers((url) => (url.includes("/search?") ? json({ results: [] }) : { ok: false, status: 500, text: async () => "Unable to retrieve movie." }))
        for (const kind of ["movie", "series"]) unknownNotUnrequested(await mod.mediaRequestStatus({ tmdb_id: 991, kind, title: "nothing known" }))
      })

      it("accepts a not-found detail response when the title search also finds nothing", async () => {
        seerrAnswers((url) => (url.includes("/search?") ? json({ results: [] }) : { ok: false, status: 404, text: async () => "not found" }))
        expect(await mod.mediaRequestStatus({ tmdb_id: 991, kind: "movie", title: "nothing known" })).toMatchObject({ reason: "no_matching_request", diagnosis: { stuck_reason: "never_requested" } })
      })

      it("waits once for a hanging Jellyseerr, however many ways the title is looked for", async () => {
        const waits: number[] = []
        const limits = new WeakMap<AbortSignal, number>()
        const timeout = AbortSignal.timeout.bind(AbortSignal)
        vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => { const signal = timeout(20); limits.set(signal, ms); return signal })
        const base = (globalThis as any).fetch
        vi.stubGlobal("fetch", async (url: string, init: any) => {
          if (!url.startsWith("http://seerr")) return base(url, init)
          // Asking whether it is there runs beside the question, so it is no second wait.
          if (!url.endsWith("/status")) waits.push(limits.get(init.signal)!)
          return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }))
        })
        try {
          unknownNotUnrequested(await mod.mediaRequestStatus({ request_id: "jellyseerr:42", tmdb_id: 991, title: "Nothing Known S01E02" }))
          expect(waits).toEqual([5000])
          waits.length = 0
          const film = await mod.mediaRequestStatus({ request_id: "jellyseerr:42", tmdb_id: 5, title: "Nothing Known S01E02" })
          expect(film).toMatchObject({ found: false, reason: "which_title", library_matches: [{ kind: "movie", tmdb_id: 5 }], notes: [expect.stringContaining("requests_unavailable"), expect.stringContaining("couldn't be asked about the request id given")] })
          expect(JSON.stringify(film)).not.toContain("never_requested")
          expect(waits).toEqual([5000])
        } finally { vi.restoreAllMocks() }
      })

      it("stops waiting for a hanging Jellyseerr and returns library results", async () => {
        const base = (globalThis as any).fetch
        const timeout = AbortSignal.timeout.bind(AbortSignal)
        const waits: number[] = []
        const limits = new WeakMap<AbortSignal, number>()
        vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
          const signal = timeout(20)
          limits.set(signal, ms)
          return signal
        })
        vi.stubGlobal("fetch", async (url: string, init: any) => {
          if (url.startsWith("http://seerr")) {
            waits.push(limits.get(init.signal)!)
            return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }))
          }
          return base(url, init)
        })
        try {
          for (const out of [await mod.mediaSearch({ query: "kite" }), await mod.mediaRequestStatus({ title: "kit" })]) {
            expect(out.library_matches.length).toBeGreaterThan(0)
            expect(out.notes).toEqual(expect.arrayContaining([expect.stringContaining("Jellyseerr")]))
          }
          expect(waits).toEqual([5000, 5000])
          // A slip that only fits compared whole is still offered, without waiting for Jellyseerr again.
          waits.length = 0
          for (const out of [await mod.mediaSearch({ query: "KiteSho" }), await mod.mediaRequestStatus({ title: "KiteSho" })]) {
            expect(out.library_matches.map((c: any) => c.title)).toEqual(["The Kite Show"])
          }
          expect(waits).toEqual([5000, 5000])
        } finally { vi.restoreAllMocks() }
      })
    })

    // 2026-12-27, ourostack/butler#123: Jellyfin took a minute, the agent stops waiting at 30 seconds, and what Sonarr and
    // Radarr knew was lost with it.
    describe("with a Jellyfin that never answers", () => {
      let waits: number[]
      let seerrEmpty = false
      const seerrKite = (url: string) => (url.includes("/search") ? json({ results: [{ id: 211672, mediaType: "movie", mediaInfo: { status: 3 } }] })
        : url.includes("/movie/211672") ? json({ title: "Kite", mediaInfo: { status: 3, tmdbId: 211672, externalServiceId: 4, requests: [{ id: 9, status: 2 }] } }) : json({ id: 9, status: 2, type: "movie", media: { tmdbId: 211672, externalServiceId: 4 } }))
      const silent = "Jellyfin didn't answer the search for this title"

      beforeEach(() => {
        waits = []
        const base = (globalThis as any).fetch
        const limits = new WeakMap<AbortSignal, number>()
        const timeout = AbortSignal.timeout.bind(AbortSignal)
        vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => { const signal = timeout(60_000); limits.set(signal, ms); return signal })
        vi.stubGlobal("fetch", async (url: string, init: any) => {
          if (url.startsWith("http://jellyfin")) { waits.push(limits.get(init.signal)!); throw new DOMException("late", "TimeoutError") }
          if (url.startsWith("http://seerr")) return url.includes("nothing") || seerrEmpty ? json({ results: [] }) : seerrKite(url)
          if (url.includes("/history") || url.includes("/health")) return json([])
          if (url.startsWith("http://prowlarr")) return json(url.includes("/indexerstatus") ? [] : [{ id: 1, name: "One", enable: true }])
          if (/radarr\/api\/v3\/movie\/4/u.test(url)) return json({ id: 4, title: "Kite", tmdbId: 211672, monitored: true, hasFile: false })
          return base(url, init)
        })
      })
      afterEach(() => { seerrEmpty = false; vi.restoreAllMocks() })

      it("media_request_status gives the request and the other matches, waits once for 5 seconds each time, and says so", async () => {
        const out = await mod.mediaRequestStatus({ title: "kite" })
        expect(out).toMatchObject({ found: true, request: { tmdb_id: 211672, title: "Kite" } })
        expect(out.other_library_matches.map((c: any) => c.title)).toEqual(["The Kite Show"])
        expect(await mod.mediaPlayOrResolve({ title: "kite" })).toMatchObject({ playable: false, title: "Kite", notes: [expect.stringContaining(silent)] })
        expect(out.notes).toEqual([expect.stringContaining(silent)])
        expect(waits).toEqual([5000, 5000])
      })

      it("media_request_status with no request still names what Sonarr and Radarr have, waiting once", async () => {
        seerrEmpty = true
        const out = await mod.mediaRequestStatus({ title: "kit" })
        expect(out.found).toBe(false)
        expect(out.library_matches.map((c: any) => c.service_id)).toEqual([4, 191])
        expect(out.notes).toEqual([expect.stringContaining(silent)])
        expect(waits).toEqual([5000])
      })

      it("doesn't say a title isn't in the library when only Jellyfin could know", async () => {
        lookups.series = [{ title: "Nothing Known", tvdbId: 3 }]
        const out = await mod.mediaSearch({ query: "nothing known" })
        expect(out.notes).toEqual([expect.stringContaining(silent)])
        expect(out.note).toContain("the part of the library that answered (see notes)")
        expect(out.lookup_candidates).toEqual([expect.objectContaining({ title: "Nothing Known", not_in_library: null })])
        expect((await mod.resolveTitle("nothing known")).not_in_library).toBeNull()
        expect(await mod.mediaPlayOrResolve({ title: "nothing known" })).toMatchObject({ playable: false, notes: [expect.stringContaining(silent)] })
        expect(waits).toEqual([5000, 5000, 5000])
      })

      it("media_watch_history, which only Jellyfin can answer, says it didn't respond inside the agent's 30 seconds", async () => {
        await expect(mod.mediaWatchHistory({ user: "alex", title: "kite" })).rejects.toThrow("jellyfin did not respond: timeout")
        const silentNow = (globalThis as any).fetch
        vi.stubGlobal("fetch", async (url: string, init: any) => { const answer = silentNow(url, init); return url.endsWith("/Users") ? answer.catch(() => json([{ Id: "u1", Name: "Alex" }])) : answer })
        await expect(mod.mediaWatchHistory({ user: "alex", title: "kite" })).rejects.toThrow("jellyfin did not respond: timeout")
        expect(waits).toEqual([10_000, 10_000, 10_000, 10_000])
      })

      it("media_queue and media_search_now by title don't ask it at all", async () => {
        expect(await mod.mediaQueue({ kind: "series", title: "kite" })).toMatchObject({ service_id: 191 })
        expect(await mod.mediaSearchNow({ kind: "series", title: "kite" })).toMatchObject({ service_id: 191 })
        expect(waits).toEqual([])
      })

      it("media_diagnose_and_fix looks the title up once, then checks its fix by the request", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
        try {
          const fixing = mod.mediaDiagnoseAndFix({ title: "kite", action: "rescan" })
          await vi.advanceTimersByTimeAsync(12_000)
          expect(await fixing).toMatchObject({ action: "rescan", result: "queued_for_search", notes: [expect.stringContaining(silent)] })
        } finally { vi.useRealTimers() }
        expect(await mod.mediaDiagnoseAndFix({ title: "kite", action: "replace_stalled" })).toMatchObject({ action: "replace_stalled", notes: [expect.stringContaining(silent)] })
        expect(waits).toEqual([5000, 5000])
      })
    })

    it("media_search surfaces library_matches for a half-remembered title", async () => {
      const base = (globalThis as any).fetch
      vi.stubGlobal("fetch", async (url: string, init: any) => (url.startsWith("http://seerr") ? json({ results: [] }) : base(url, init)))
      const out = await mod.mediaSearch({ query: "kite" })
      expect(out.library_matches.map((c: any) => c.title)).toEqual(["Kite", "The Kite Show"])
      expect(out.note).toContain("library_matches")
    })

    it("media_search reads the shelf from Radarr: imported, queue empty is on the shelf", async () => {
      movies.push({ id: 812, title: "The Trouble with Wally", year: 1955, tmdbId: 11219, hasFile: true, monitored: true })
      const base = (globalThis as any).fetch
      vi.stubGlobal("fetch", async (url: string, init: any) => (url.startsWith("http://seerr")
        ? json({ results: [{ id: 11219, mediaType: "movie", title: "The Trouble with Wally", releaseDate: "1955-09-30", mediaInfo: { status: 3, downloadStatus: [{ title: "Wally" }] } }] })
        : base(url, init)))
      const out = await mod.mediaSearch({ query: "trouble with wally" })
      expect(out.items[0]).toMatchObject({ shelf_state: "available", on_shelf: true })
      expect(out.library_matches[0]).toMatchObject({ service_id: 812, has_file: true, queued: false })
      expect((await mod.mediaSearch({ query: "trouble with wally", on_shelf: false })).items).toEqual([])
      expect((await mod.mediaSearch({ kind: "movie", genres: ["Comedy"], on_shelf: true })).items.map((i: any) => i.title)).toEqual(["The Trouble with Wally"])
      jellyfinItems = [{ Id: "j9", Name: "Rope", Type: "Movie", ProviderIds: { Tmdb: "1580" } }]
      vi.stubGlobal("fetch", async (url: string, init: any) => (url.startsWith("http://seerr") ? json({ results: [{ id: 1580, mediaType: "movie", title: "Rope" }] }) : base(url, init)))
      expect((await mod.mediaSearch({ query: "rope" })).items[0]).toMatchObject({ shelf_state: "available", on_shelf: true })
      queues.radarr = [{ id: 1, movieId: 3 }]
      expect((await mod.mediaSearch({ query: "autumn" })).library_matches[0]).toMatchObject({ queued: true })
    })

    it("media_request and media_request_status read the same shelf state from Radarr", async () => {
      const wally = { id: 812, title: "The Trouble with Wally", year: 1955, tmdbId: 11219, hasFile: true, monitored: true }
      movies.push(wally)
      const base = (globalThis as any).fetch
      vi.stubGlobal("fetch", async (url: string, init: any) => {
        if (url.startsWith("http://seerr") && url.includes("/movie/11219")) return json({ title: wally.title, mediaInfo: { status: 3, tmdbId: 11219, externalServiceId: 812, downloadStatus: [{}], requests: [{ id: 9, status: 2 }] } })
        if (url.startsWith("http://seerr") && url.includes("/movie/1580")) return json({ title: "Rope", mediaInfo: { status: 5, tmdbId: 1580, requests: [] } })
        if (url.startsWith("http://seerr") && init?.method === "POST") throw new Error(`unexpected POST ${url}`)
        if (url.startsWith("http://seerr")) return json({})
        if (url.startsWith("http://radarr/api/v3/movie/812")) return json(wally)
        if (url.includes("/history") || url.includes("/health") || url.startsWith("http://prowlarr")) return json([])
        return base(url, init)
      })
      expect(await mod.mediaRequest({ tmdb_id: 11219, kind: "movie" })).toMatchObject({ approval_state: "already_requested", shelf_state: "available", note: "Already on the shelf." })
      expect(await mod.mediaRequest({ tmdb_id: 1580, kind: "movie" })).toMatchObject({ approval_state: "already_available", request_id: null, note: "Already on the shelf." })
      const status = await mod.mediaRequestStatus({ tmdb_id: 11219, kind: "movie" })
      expect(status.request.shelf_state).toBe("available")
      expect(status.diagnosis.summary).toMatch(/On the shelf/)
      radarrDown = true
      expect((await mod.mediaRequest({ tmdb_id: 11219, kind: "movie" })).shelf_state).toBe("unknown_library_unreadable")
    })

    // 2026-12-31: a show with every episode on the shelf read as "unknown", because its request was finished.
    it.each([[5, "completed"], [8, "unknown_status_8"]])("a request in state %i reads as %s everywhere, and the shelf still says what is here", async (state, said) => {
      const film: any = { id: 812, title: "Glass Orchard", year: 1955, tmdbId: 8201, hasFile: true, monitored: true }
      movies.push(film)
      let asked = true
      const base = (globalThis as any).fetch
      vi.stubGlobal("fetch", async (url: string, init: any) => {
        const request = { id: 9, status: state, type: "movie", media: { status: 5, tmdbId: 8201, externalServiceId: 812 } }
        if (url.startsWith("http://seerr") && url.includes("/movie/8201")) return json({ title: film.title, ...(asked ? { mediaInfo: { ...request.media, requests: [{ id: 9, status: state }] } } : {}) })
        if (url.startsWith("http://seerr") && (url.includes("/request/9") || init?.method === "POST")) return json(request)
        if (url.startsWith("http://seerr")) return json({})
        if (url.startsWith("http://radarr/api/v3/movie/812")) return json(film)
        if (url.includes("/history") || url.includes("/health") || url.startsWith("http://prowlarr")) return json([])
        return base(url, init)
      })
      for (const [hasFile, shelf_state] of [[true, "available"], [false, "in_radarr_not_downloading"]] as const) {
        film.hasFile = hasFile
        expect(await mod.mediaRequest({ tmdb_id: 8201, kind: "movie" })).toMatchObject({ approval_state: "already_requested", jellyseerr_status: said, shelf_state })
        const status = await mod.mediaRequestStatus({ tmdb_id: 8201, kind: "movie" })
        expect(status.request).toMatchObject({ jellyseerr_status: said, shelf_state })
        expect(/^On the shelf/u.test(status.diagnosis.summary)).toBe(hasFile)
        expect((await mod.mediaRequestStatus({ request_id: 9 })).request).toMatchObject({ jellyseerr_status: said, shelf_state })
      }
      asked = false
      expect(await mod.mediaRequest({ tmdb_id: 8201, kind: "movie" })).toMatchObject({ approval_state: said, jellyseerr_status: said, shelf_state: "in_radarr_not_downloading" })
    })

    it("rechecks a completed request after its library file is removed", async () => {
      const film = { id: 812, title: "Glass Orchard", tmdbId: 8201, hasFile: true, monitored: true }
      movies.push(film)
      let state = 2
      const base = globalThis.fetch
      vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
        if ((init.method ?? "GET") !== "GET") throw new Error(`Unexpected write: ${init.method} ${url}`)
        const media = { status: 5, tmdbId: 8201, externalServiceId: 812 }
        const request = { id: 9, status: state, type: "movie", media }
        if (url.startsWith("http://seerr") && url.includes("/movie/8201")) return json({ title: film.title, mediaInfo: { ...media, requests: [request] } })
        if (url.startsWith("http://seerr") && url.includes("/request/9")) return json(request)
        if (url.startsWith("http://seerr")) return json({})
        if (url.startsWith("http://radarr/api/v3/movie/812")) return json(film)
        if (url.includes("/history") || url.includes("/health") || url.startsWith("http://prowlarr")) return json([])
        return base(url, init)
      })
      for (const [status, hasFile, jellyseerr_status] of [[2, true, "approved"], [5, true, "completed"], [5, false, "completed"], [8, false, "unknown_status_8"]] as const) {
        state = status
        film.hasFile = hasFile
        const shelf_state = hasFile ? "available" : "in_radarr_not_downloading"
        for (const by of [{ request_id: "jellyseerr:9" }, { tmdb_id: 8201, kind: "movie" }]) {
          const answer = await mod.mediaRequestStatus(by)
          expect(answer.request).toMatchObject({ jellyseerr_status, shelf_state })
          expect(answer.file.on_shelf).toBe(hasFile)
          expect(/^On the shelf/u.test(answer.diagnosis.summary)).toBe(hasFile)
        }
        expect(await mod.mediaRequest({ tmdb_id: 8201, kind: "movie" })).toMatchObject({ approval_state: "already_requested", jellyseerr_status, shelf_state })
      }
      expect(calls.filter((c) => c.method !== "GET")).toEqual([])
    })

    it("checks a request's title against the id before submitting or reporting a duplicate", async () => {
      const base = (globalThis as any).fetch
      let existing = false
      let detail: any = { name: "Amber Wharf", firstAirDate: "1988-01-01" }
      const posts: any[] = []
      vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
        if (url === "http://seerr/api/v1/tv/42") return json({ ...detail, ...(existing ? { mediaInfo: { requests: [{ id: 9, status: 2 }] } } : {}) })
        if (url === "http://seerr/api/v1/request" && init.method === "POST") {
          posts.push(JSON.parse(init.body))
          return json({ id: 10, status: 2, media: {} })
        }
        return base(url, init)
      })

      for (existing of [false, true]) {
        for (const title of ["Copper Lane", "Amber Wharf (UK)", "Amber Wharf 1989", "Amber Wharfs"]) {
          expect(await mod.mediaRequest({ tmdb_id: 42, kind: "series", title })).toMatchObject({
            resolved: false, reason: "which_title", title: "Amber Wharf", human_action_required: true,
            human_action_reason: expect.stringContaining(`The id is for "Amber Wharf", and the title given with it was "${title}".`),
          })
        }
        expect(posts).toHaveLength(existing ? 4 : 0)
        for (const title of ["Amber Wharf", "AMBER WHARF!", "Amber Wharf 1988", "Amber Wharf (1988)"]) {
          expect(await mod.mediaRequest({ tmdb_id: 42, kind: "series", title })).toMatchObject({
            resolved: true, title: "Amber Wharf", year: 1988, approval_state: existing ? "already_requested" : "approved",
          })
        }
        expect(posts).toHaveLength(4)
      }
      expect(posts).toEqual(Array(4).fill({ mediaType: "tv", mediaId: 42, seasons: "all", is4k: false }))

      existing = false
      detail = {}
      expect(await mod.mediaRequest({ tmdb_id: 42, kind: "series", title: "Amber Wharf" })).toMatchObject({
        resolved: false, reason: "title_unavailable", human_action_required: true,
      })
      expect(posts).toHaveLength(4)
    })

    describe("a title requested without its id", () => {
      const film = (id: number, title: string, year: number | null, more = {}) => ({ id, mediaType: "movie", title, releaseDate: year ? `${year}-05-01` : "", ...more })
      const show = (id: number, name: string, year: number, more = {}) => ({ id, mediaType: "tv", name, firstAirDate: `${year}-05-01`, ...more })
      const documentary = film(1, "Ada Quill: Becoming an Icon 1942–1984", 2017)
      const sand2021 = film(2, "Sand", 2021), sand1984 = film(3, "Sand", 1984)
      let answers: Record<string, any[] | number>, asked: string[], posts: any[], requested: number[], made: any
      beforeEach(() => {
        [answers, asked, posts, requested, made] = [{}, [], [], [], { id: 12, status: 2, media: {} }]
        const base = (globalThis as any).fetch
        vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
          if (url === "http://seerr/api/v1/request" && init.method === "POST") {
            posts.push(JSON.parse(init.body))
            return json(made)
          }
          if (url.startsWith("http://seerr/api/v1/search?")) {
            const query = /[?&]query=([^&]*)/.exec(url)![1]!
            asked.push(decodeURIComponent(query))
            const found = answers[asked.at(-1)!] ?? []
            return typeof found === "number" ? { ok: false, status: found, text: async () => "no" } : json({ results: found })
          }
          const id = Number(/^http:\/\/seerr\/api\/v1\/(?:movie|tv)\/(\d+)$/.exec(url)?.[1])
          if (id) return json(requested.includes(id) ? { mediaInfo: { requests: [{ id: 9, status: 2 }] } } : {})
          return base(url, init)
        })
      })
      const goes = async (args: any, id: number) => {
        posts = []
        expect(await mod.mediaRequest(args)).toMatchObject({ resolved: true, tmdb_id: id, approval_state: "approved" })
        expect(posts.map((p) => p.mediaId)).toEqual([id])
      }
      const asks = async (args: any, ids: number[]) => {
        posts = []
        const out = await mod.mediaRequest(args)
        expect(out).toMatchObject({ resolved: false, reason: "which_title", human_action_required: true, human_action_reason: expect.stringContaining("Nothing was requested.") })
        expect(out.candidates.map((c: any) => c.tmdb_id)).toEqual(ids)
        expect(posts).toEqual([])
        return out
      }

      it("requests the one of that name and year, not the first thing found", async () => {
        answers = { "Sand (1984)": [documentary], "Sand 1984": [documentary], Sand: [sand2021, sand1984] }
        for (const args of [{ title: "Sand (1984)", kind: "movie" }, { title: "Sand (1984)" }, { title: "Sand 1984" }, { title: "Sand from 1984" }, { title: "Sand (1984 film)" }, { title: "Sand", year: 1984 }, { title: "Sand (1984)", year: 1984 }]) await goes(args, 3)
        requested = [3]
        posts = []
        expect(await mod.mediaRequest({ title: "Sand (1984)", kind: "movie" })).toMatchObject({ resolved: true, tmdb_id: 3, approval_state: "already_requested", duplicate_of: "jellyseerr:9" })
        expect(posts).toEqual([])
      })

      it("asks when what turns up is called something else, or is from another year", async () => {
        answers = { "Sand (1984)": [documentary], Sand: [documentary, sand2021], "Sannd": [sand2021], "Paper Moth 2": [film(4, "Paper Moth", 2024)] }
        expect((await asks({ title: "Sand (1984)", kind: "movie" }, [2, 1])).candidates[0]).toEqual({ title: "Sand", year: 2021, kind: "movie", tmdb_id: 2 })
        await asks({ title: "Sand", year: 1984 }, [2, 1])
        await asks({ title: "Sand (2021)", year: 1984 }, [2, 1])
        await asks({ title: "Sannd" }, [2])
        await asks({ title: "Paper Moth 2" }, [4])
        expect(await mod.mediaRequest({ title: "Nothing Known (1984)" })).toMatchObject({ resolved: false, reason: "no_tmdb_match" })
        expect(await mod.mediaRequest({ title: "Sand", kind: "series" })).toMatchObject({ resolved: false, reason: "no_tmdb_match" })
      })

      it("looks for that year's when the first page doesn't have it", async () => {
        answers = { Sand: [sand2021], "Sand year:1984": [sand1984] }
        await goes({ title: "Sand (1984)" }, 3)
        await goes({ title: "Sand", year: 1984 }, 3)
        asked = []
        await goes({ title: "Sand" }, 2)
        expect(asked).toEqual(["Sand"])
      })

      it("tells a name with a year in it from a name and its year", async () => {
        const hero = film(5, "Marsh Heron", 2017), sequel = film(6, "Marsh Heron 1984", 2020)
        answers = { "Marsh Heron 1984": [sequel], "Marsh Heron": [hero, sequel] }
        for (const args of [{ title: "Marsh Heron 1984" }, { title: "Marsh Heron 1984 (2020)" }, { title: "Marsh Heron 1984", year: 2020 }]) await goes(args, 6)
        await asks({ title: "Marsh Heron (1984)" }, [5, 6])
        answers["Marsh Heron"] = [hero, sequel, film(7, "Marsh Heron", 1984)]
        await goes({ title: "Marsh Heron (1984)" }, 7)
        expect((await asks({ title: "Marsh Heron 1984" }, [6, 7])).human_action_reason).toContain("can be more than one of these")
        const place = show(30, "Space: 1999", 1975), early = film(31, "Space", 1999)
        for (const title of ["Space 1999", "Space: 1999"]) {
          for (const list of [[place, early], [early, place]]) {
            answers[title] = list
            await asks({ title }, [30, 31])
          }
          answers[title] = [place]
          await goes({ title }, 30)
          answers[title] = [early]
          await goes({ title }, 31)
        }
        answers["Ferry (1999)"] = [show(8, "Ferry (1999)", 2001)]
        await goes({ title: "Ferry (1999)" }, 8)
      })

      it("takes a film or a show of that name and year by the kind, or a season", async () => {
        answers = { "Tin Compass": [film(9, "Tin Compass", 2024), show(9, "Tin Compass", 2024)] }
        for (const args of [{ title: "Tin Compass" }, { title: "Tin Compass", year: 2024 }, { title: "Tin Compass (2024)" }]) {
          await goes(args, 9)
          expect(posts[0]).toMatchObject({ mediaType: "movie" })
          await goes({ ...args, season_number: 2 }, 9)
          expect(posts[0]).toEqual({ mediaType: "tv", mediaId: 9, seasons: [2], is4k: false })
          await goes({ ...args, season_number: 0 }, 9)
          expect(posts[0]).toEqual({ mediaType: "tv", mediaId: 9, seasons: [0], is4k: false })
        }
        for (const title of ["Tin Compass all seasons", "Tin Compass (2024), every season"]) {
          await goes({ title }, 9)
          expect(posts[0]).toMatchObject({ mediaType: "tv", seasons: "all" })
        }
        answers["Tin Compass"].push(show(10, "Tin Compass", 2024))
        answers["Tin Compass all seasons"] = [film(11, "Tin Compass All Seasons", 2020)]
        await asks({ title: "Tin Compass all seasons" }, [11, 9])
        await goes({ title: "Tin Compass all seasons", kind: "movie" }, 11)
        answers["Tin Compass"].pop()
        await goes({ title: "Tin Compass (2024)", kind: "series" }, 9)
        expect(posts[0]).toMatchObject({ mediaType: "tv" })
        await goes({ title: "Tin Compass (2024 film)" }, 9)
        expect(posts[0]).toMatchObject({ mediaType: "movie" })
        await goes({ title: "Tin Compass", season_number: "" }, 9)
        expect(posts[0]).toEqual({ mediaType: "movie", mediaId: 9 })
        await goes({ title: "Tin Compass", season_number: "2" }, 9)
        expect(posts[0]).toEqual({ mediaType: "tv", mediaId: 9, seasons: [2], is4k: false })
        await expect(mod.mediaRequest({ title: "Tin Compass", season_number: "two" })).rejects.toMatchObject({ code: "bad_arguments" })
        expect(await mod.mediaRequest({ title: "Tin Compass", season_number: 2 })).toMatchObject({ kind: "series" })
        answers = { "Tin Compass": [film(9, "Tin Compass", 2024)] }
        expect(await mod.mediaRequest({ title: "Tin Compass", season_number: 2 })).toMatchObject({ resolved: false, searched: { kind: "series" }, human_action_reason: expect.stringContaining("among shows") })
        // The name inside a title with a season is looked for, and only asked about.
        answers = { "Tin Compass season 2": [show(40, "Compass Hour", 2010)], "Tin Compass": [show(9, "Tin Compass", 2024)] }
        expect((await asks({ title: "Tin Compass season 2" }, [9, 40])).human_action_reason).toContain("season_number if they named a season")
        delete answers["Tin Compass season 2"]
        await asks({ title: "Tin Compass season 2" }, [9])
        const films = [41, 42, 43, 44, 45].map((id) => film(id, "Tin Compass", 1980 + id))
        answers = { "Tin Compass season 2": [], "Tin Compass": [...films, show(9, "Tin Compass", 2024)] }
        expect((await mod.mediaRequest({ title: "Tin Compass season 2" })).candidates[0]).toMatchObject({ tmdb_id: 9, kind: "series" })
        for (const title of ["Tin Compass season 2", "Tin Compass season two", "Tin Compass S02", "Tin Compass (2024) season 2"]) {
          await goes({ title, season_number: 2, kind: "series" }, 9)
          expect(posts[0]).toEqual({ mediaType: "tv", mediaId: 9, seasons: [2], is4k: false })
          await asks({ title, season_number: 3, kind: "series" }, [9])
        }
        await asks({ title: "Tin Compass (2019) season 2", season_number: 2, kind: "series" }, [9])
        for (const title of ["Tin Compass season 2 (2024)", "Tin Compass 2024 season 2"]) await goes({ title, season_number: 2, kind: "series" }, 9)
        // A season makes the name no surer than it is without one.
        const [ofWinter, winter, heron, longHeron] = [show(60, "Winter of 1984", 1990), show(61, "Winter", 1984), show(62, "Marsh Heron", 1984), show(63, "Marsh Heron 1984", 2020)]
        const second = { season_number: 2, kind: "series" }
        answers = { "Winter of 1984": [ofWinter], Winter: [winter], "Marsh Heron 1984": [longHeron], "Marsh Heron": [heron], "Space 1999": [show(30, "Space: 1999", 1975)], Space: [show(64, "Space", 1999)] }
        await goes({ title: "Winter of 1984 season 2", ...second }, 60)
        await asks({ title: "Marsh Heron 1984 season 2", ...second }, [63, 62])
        await asks({ title: "Space 1999 season 2", ...second }, [30, 64])
        for (const title of ["Season 2 of Space 1999", "Season 2: Space 1999", "S02 Space 1999", "S02E03 of Space 1999", "second season of Space 1999", "Space 1999 S02", "Space 1999 second season"]) await asks({ title, ...second }, [30, 64])
        await asks({ title: "Season 2 of Marsh Heron 1984", ...second }, [63, 62])
        const only = answers.Space
        answers.Space = []
        await goes({ title: "Season 2 of Space 1999", ...second }, 30)
        answers = { "Space 1999": [], Space: only }
        await goes({ title: "Season 2 of Space 1999", ...second }, 64)
        answers = { Winter: [winter] }
        for (const title of ["Season 2 of Winter from 1984", "S02 of Winter from 1984", "Winter from 1984 season 2", "season 2 of 1984 Winter"]) await goes({ title, ...second }, 61)
        await asks({ title: "Season 2 of Winter from 1985", ...second }, [61])
        // A show's own name can end in a season.
        const short = show(9, "Tin Compass", 2020), long = show(65, "Tin Compass Season 2", 2022)
        answers = { "Tin Compass season 2": [long], "Tin Compass": [short] }
        await asks({ title: "Tin Compass season 2", ...second }, [65, 9])
        answers = { "Tin Compass season 2": [long] }
        await goes({ title: "Tin Compass season 2", ...second }, 65)
        answers = { "Tin Compass season 2": 503, "Tin Compass": [short] }
        await expect(mod.mediaRequest({ title: "Tin Compass season 2", ...second })).rejects.toMatchObject({ code: "jellyseerr_http_503" })
        const longer = show(66, "Winter of 1984 Season 2", 1992)
        answers = { "Winter of 1984 season 2": [longer], Winter: [winter] }
        await asks({ title: "Winter of 1984 season 2", ...second }, [66, 61])
        answers = { "Winter of 1984 season 2": [longer] }
        await goes({ title: "Winter of 1984 season 2", ...second }, 66)
        answers = { "The Second Season": [show(67, "The Second Season", 2011)] }
        for (const title of ["The Second Season season 2", "The Second Season S02", "The Second Season (2011) season 2", "season 2 of The Second Season"]) await goes({ title, ...second }, 67)
        answers = { "Tin Compass": [short] }
        for (const title of ["season 2 of Tin Compass episode 3", "season 2 of Tin Compass, episode 3", "season 2 of Tin Compass E03", "season 2 episode 3 of Tin Compass", "season 2 ep 3 Tin Compass"]) await goes({ title, ...second }, 9)
        for (const title of ["episode 3 of season 2 of Tin Compass", "episode 3 of Tin Compass season 2", "ep 3 of Tin Compass S02", "Tin Compass episode 3 season 2", "Tin Compass episode 3 of season 2"]) await goes({ title, ...second }, 9)
        // An episode's number can belong to the name.
        const unit = show(70, "Unit", 2006), stories = show(71, "Stories", 2003)
        for (const [title, name, id, other] of [["season 2 of Unit E5", "Unit E5", 72, unit], ["season 2 of Unit Episode 5", "Unit Episode 5", 73, unit], ["season 2 of Episode 1 Stories", "Episode 1 Stories", 74, stories]] as const) {
          answers = { [name]: [show(id, name, 2001)], [other.name]: [other] }
          await asks({ title, ...second }, [id, other.id])
          answers = { [name]: [show(id, name, 2001)] }
          await goes({ title, ...second }, id)
        }
        const [place, space] = [show(30, "Space: 1999", 1975), show(64, "Space", 1999)]
        for (const title of ["episode 3 of season 2 of Space 1999", "season 2 episode 3 of Space 1999", "Season 2 of Space 1999 episode 3"]) {
          answers = { "Space 1999": [place], Space: [space] }
          await asks({ title, ...second }, [30, 64])
          answers = { "Space 1999": [place] }
          await goes({ title, ...second }, 30)
          answers = { Space: [space] }
          await goes({ title, ...second }, 64)
        }
        answers = { "Tin Compass": [short], "Tin Compass season 2 year:2020": 503 }
        for (const title of ["Tin Compass season 2 (2020)", "Season 2 of Tin Compass (2020)"]) await goes({ title, ...second }, 9)
        answers = { Winter: [winter], "Marsh Heron 1984": 503, "Marsh Heron": [heron] }
        for (const title of ["Winter of 1984 season 2", "Winter of '84 season 2", "Winter in 1984 S02"]) await asks({ title, ...second }, [61])
        await expect(mod.mediaRequest({ title: "Marsh Heron 1984 season 2", ...second })).rejects.toMatchObject({ code: "jellyseerr_http_503" })
        answers = { Harbour: [show(50, "Harbour", 2010)] }
        await asks({ title: "Harbour 4x4", season_number: 4, kind: "series" }, [50])
        answers["Harbour 4x4"] = [show(51, "Harbour 4x4", 2012)]
        await goes({ title: "Harbour 4x4", season_number: 4, kind: "series" }, 51)
      })

      it("takes a title's other right names, and its own name before another's original one", async () => {
        answers = {
          "spider moth": [film(10, "Spider-Moth", 2002)], "La Linterna": [film(11, "The Lantern", 2011, { originalTitle: "La Linterna" })],
          "錫の港": [show(12, "Tin Harbour", 2017, { originalName: "錫の港" })], "The Quay (US)": [show(13, "The Quay", 2001, { originCountry: ["GB"] }), show(14, "The Quay", 2005, { originCountry: ["US"] })],
          Casa: [film(15, "Home", 2009, { originalTitle: "Casa" }), film(16, "Casa", 2012)],
        }
        const moth = film(10, "Spider-Moth", 2002), other = film(17, "Night Web", 1990, { originalTitle: "Spider Moth" })
        for (const list of [[moth, other], [other, moth]]) {
          answers["Spider Moth"] = list
          await goes({ title: "Spider Moth" }, 10)
        }
        for (const [title, id] of [["spider moth", 10], ["La Linterna", 11], ["錫の港", 12], ["The Quay (US)", 14], ["Casa", 16]] as const) await goes({ title }, id)
      })

      it("takes the exact name before one that's only spelled like it, whichever comes first", async () => {
        const pairs = [["I.T.", "It"], ["Us", "U.S."], ["The Visit", "Visit"], ["Rocky 2", "Rocky II"]] as const
        for (const [x, y] of pairs) for (const list of [[film(20, x, 2016), film(21, y, 2016)], [film(21, y, 2016), film(20, x, 2016)]]) {
          answers = { [x]: list, [y]: list }
          for (const more of ["", " (2016)"]) {
            await goes({ title: x + more }, 20)
            await goes({ title: y + more }, 21)
          }
        }
        for (const [said, is] of [["Rocky 2", "Rocky II"], ["Harbour Part 2", "Harbour Part II"], ["Ferry 11", "Ferry Eleven"], ["Aeon Tide", "Æon Tide"], ["Smorrebrod", "Smørrebrød"], ["$", "$"], ["…", "…"], ["Harbour Part I", "Harbour Part 1"], ["Twenty Eight Ferries Later", "28 Ferries Later"], ["Fourteen Quays", "14 Quays"], ["Louis 14", "Louis XIV"], ["One Hundred Quays", "100 Quays"], ["One Hundred and One Ferries", "101 Ferries"], ["Ten Thousand Quays", "10,000 Quays"], ["Nineteen Eighty-Four", "1984"], ["Twenty One", "21"], ["Salt and Smoke", "Salt & Smoke"]] as const) {
          answers = { [said]: [film(22, is, 1979)] }
          await goes({ title: said }, 22)
        }
        for (const [said, is] of [["Rocky 3", "Rocky II"], ["Paper Moth 2", "Paper Moth"], ["Rocky", "Rocky II"], ["Louis 15", "Louis XIV"], ["Harbour I", "Harbour 1"], ["Two One", "21"], ["Seven Twenty", "720"], ["Planet X", "Planet 10"], ["One Hundred Quays", "101 Quays"]] as const) {
          answers = { [said]: [film(22, is, 1979)] }
          await asks({ title: said }, [22])
        }
      })

      it("takes the title people mean when a number in the name fits several, and asks when none stands out", async () => {
        const named = (id: number, title: string, voteCount: number, more = {}) => film(id, title, 1980, { voteCount, ...more })
        const meant: [string, any[], number][] = [
          ["Heron 2", [named(1, "Heron Two", 0), named(2, "Heron II", 5154)], 2],
          ["Quay's 11", [named(1, "Quay's 11", 0), named(3, "Quay's 11", 2), named(2, "Quay's Eleven", 13307), named(4, "Quay's Eleven", 440)], 2],
          ["Two Ferries", [named(1, "Two Ferries", 14), named(2, "2 Ferries", 1855)], 2],
          ["911", [named(1, "911", 3), named(2, "9-1-1", 2913), named(3, "9-1-1: Far Quay", 1258)], 2],
          ["9-1-1", [named(1, "911", 3)], 1],
          ["Lantern 13", [named(1, "Lantern Thirteen", 90), named(2, "Lantern 13", 95)], 2], // letter for letter, and the best known
          ["Lantern 13", [named(1, "Lantern 13", 2), named(2, "Lantern 13", 900)], 2],
          ["Heron 451", [named(1, "Heron 4/51", 20)], 1],
          ["Salt Engine 2", [named(1, "Dark Shock", 83, { originalTitle: "Salt Engine 2" }), named(2, "Salt Engine 2: Long Day", 15449)], 2],
          ["Salt Engine 2", [named(1, "Dark Shock", 83, { originalTitle: "Salt Engine 2" }), named(2, "Salt Engine: Second Day", 15449)], 1],
          ["Salt Engine 2", [named(1, "Salt Engine 2", 0), named(2, "Salt Engine 2: Long Day", 15449)], 2],
          ["Salt Engine 2", [named(1, "Salt Engine 2", 40), named(2, "Salt Engine 2: Long Day", 15449)], 2],
          ["Salt Engine 2", [named(1, "Salt Engine 2", 0), named(2, "Salt Engine 2: Making Of", 1)], 1],
          ["Salt Engine 2", [named(1, "Salt Engine 2", 5), named(2, "Salt Engine 2: Making Of", 60)], 1],
          ["Salt Engine 2", [named(1, "Salt Engine Two", 0), named(2, "Salt Engine 2: Long Day", 900)], 2],
          ["Salt Engine 2", [named(1, "Dark Shock", 83, { originalTitle: "Salt Engine 2" }), named(2, "Salt Engine 2: Long Day", 900)], 2],
          ["Quay", [named(1, "Quay", 5), named(2, "Quay (1992)", 40)], 1],
          ["300", [named(1, "300", 15480), named(2, "300: Far Quay", 7301)], 1],
          ["Horizon", [named(1, "Horizon", 12), named(2, "Horizon: A Long Tale - Chapter 1", 5000), named(3, "Horizon: A Long Tale - Chapter 2", 90)], 1], // no number was asked for
          ["8 1/2", [named(1, "8½", 5)], 1],
          ["8½", [named(1, "8 1/2", 5)], 1],
          ["10 000", [named(1, "10,000", 5)], 1],
          ["Sixty Herons", [named(1, "60 Herons", 89), named(2, "60 Herons", 2), named(3, "60 Herons", 0)], 1],
          ["Magnificent Seven Quays", [named(1, "The Magnificent Seven Quays", 2135), named(2, "The Magnificent Seven Quays", 6723)], 2],
          ["The Magnificent Seven Quays", [named(1, "The Magnificent Seven Quays", 2135), named(2, "The Magnificent Seven Quays", 6723)], 2],
        ]
        for (const [title, list, id] of meant) {
          answers = { [title]: list }
          await goes({ title }, id)
        }
        const unclear: [string, any[], number[]][] = [
          ["101 Herons", [named(1, "101 Herons", 3819), named(2, "One Hundred and One Herons", 6899)], [2, 1]],
          ["Fantastic 4 Quays", [named(1, "Fantastic Four Quays", 6692), named(2, "Fantastic Four Quays", 10456)], [2, 1]],
          ["Twenty One", [named(1, "Twenty One", 0), named(2, "Twenty-One", 14)], [2, 1]], // too few votes to say
          ["24/7", [named(1, "247", 5000)], [1]],
          ["247", [named(1, "24-7", 5000)], [1]],
          ["7/7", [named(1, "77", 5000)], [1]],
          ["Salt Engine 2", [named(1, "Dark Shock", 200, { originalTitle: "Salt Engine 2" }), named(2, "Salt Engine 2: Long Day", 1900)], [2, 1]],
          ["The Fantastic Four", [named(1, "Fantastic Four", 6692), named(2, "Fantastic Four", 10456), named(3, "The Fantastic Four: Long Day", 3000), named(4, "The Fantastic Four", 240)], [2, 1, 4, 3]],
        ]
        for (const [title, list, ids] of unclear) {
          answers = { [title]: list }
          await asks({ title }, ids)
        }
        // A show named with its season can be another show's whole name, and which one is unclear too.
        answers = { "Tin Compass Season 2": [show(1, "Tin Compass Season Two", 1980, { voteCount: 200 }), show(2, "Tin Compass Season 2", 1980, { voteCount: 50 })], "Tin Compass": [show(3, "Tin Compass", 1980, { voteCount: 900 })] }
        await asks({ title: "Tin Compass Season 2", season_number: 2 }, [1, 3, 2])
        // Jellyseerr can refuse the longer words, and the shorter name still fits two shows.
        answers = { "Tin Compass 7 season 1": 400, "Tin Compass 7": [show(1, "Tin Compass Seven", 1980, { voteCount: 200 }), show(2, "Tin Compass Seven", 1990, { voteCount: 150 })] }
        await asks({ title: "Tin Compass 7 season 1", season_number: 1 }, [1, 2])
        // A year settles it.
        answers = { "Heron 2": [film(1, "Heron Two", 1985, { voteCount: 0 }), film(2, "Heron II", 1979, { voteCount: 5154 })] }
        await goes({ title: "Heron 2", year: 1985 }, 1)
      })

      it("asks when the year can be part of a longer name that wasn't found", async () => {
        const winter = film(23, "Winter", 1984)
        answers = { Winter: [winter], Born: [film(24, "Born", 1984)] }
        expect((await asks({ title: "Winter of 1984" }, [23])).human_action_reason).toContain("It isn't certain")
        await asks({ title: "Born in 1984" }, [24])
        answers.Made = [film(27, "Made", 1984)]
        answers["Man Made"] = [film(28, "Man Made", 1984)]
        for (const title of ["Winter of '84", "Winter of ’84", "Winter of the year 1984", "Made in 1984", "Man Made in 1984"]) {
          posts = []
          expect(await mod.mediaRequest({ title })).toMatchObject({ resolved: false })
          expect(posts).toEqual([])
        }
        for (const title of ["Winter.of.1984", "Winter_of_1984", "Winter of 1984 {tvdb-7}"]) {
          answers[title] = []
          await asks({ title }, [23])
        }
        await goes({ title: "Winter of 1984 {tmdb-23}" }, 23)
        for (const title of ["Winter '84", "Winter from 1984", "Winter released in 1984"]) await goes({ title }, 23)
        await goes({ title: "Winter, released in 1984" }, 23)
        answers["Winter of 1984"] = [film(25, "Winter of 1984", 1990)]
        await goes({ title: "Winter of 1984" }, 25)
      })

      it("puts the likeliest first when it asks, and doesn't say it wasn't found", async () => {
        answers = { Sand: [2021, 2015, 2012, 2009, 2003, 1984].map((year) => film(year, "Sand", year)) }
        for (const args of [{ title: "the movie Sand (1984)" }, { title: "Sand movie", year: 1984 }]) {
          answers["Sand year:1984"] = [sand1984]
          const out = await mod.mediaRequest(args)
          expect(out).toMatchObject({ resolved: false, reason: "which_title" })
          expect(out.candidates[0]).toMatchObject({ title: "Sand", year: 1984 })
          expect(out.human_action_reason).not.toContain("Nothing found")
        }
        expect(posts).toEqual([])
      })

      it("reads a year given as text and a title given as a number", async () => {
        answers = { Sand: [sand2021, sand1984], "1917": [film(26, "1917", 2019)] }
        await goes({ title: "Sand", year: "1984" }, 3)
        await goes({ title: 1917 }, 26)
        answers.Reed = [film(46, "Reed", 2010)]
        await goes({ title: "Reed", year: "" }, 46)
        for (const title of ["Reed (UK)", "Reed UK", "Reed (U.K.)", "Reed (Japan)", "Reed (UK) (2010)"]) {
          expect((await asks({ title }, [46])).human_action_reason).toContain("It isn't certain")
        }
        await goes({ title: "Sand (1984)." }, 3)
        // Jellyseerr answers without a request when it has no such season to ask for.
        answers.Reeds = [show(47, "Reeds", 2010)]
        made = { message: "No seasons available to request" }
        expect(await mod.mediaRequest({ title: "Reeds", season_number: 0 })).toMatchObject({ resolved: false, reason: "nothing_to_request", human_action_reason: "Nothing was requested. Jellyseerr made no request: No seasons available to request." })
        expect(await mod.mediaRequest({ tmdb_id: 48, title: "Reed", season_number: 2 })).toMatchObject({ resolved: false, reason: "title_unavailable", human_action_reason: expect.stringContaining("only a show has seasons") })
        const ofFilm = await mod.mediaRequest({ tmdb_id: 48, title: "Reed", season_number: 2, kind: "movie" })
        expect(ofFilm).toMatchObject({ resolved: false, reason: "title_unavailable" })
        expect(ofFilm.human_action_reason).not.toContain("show")
        posts = []
        for (const year of ["1984-12-14", "1984?", "the 80s", "0", 0]) for (const args of [{ title: "Sand", year }, { tmdb_id: 2, title: "Sand", kind: "movie", year }]) {
          await expect(mod.mediaRequest(args)).rejects.toMatchObject({ code: "bad_arguments", message: expect.stringContaining("Nothing was requested.") })
        }
        expect(posts).toEqual([])
      })

      it("requests nothing when Jellyseerr couldn't be asked, and gets past words it can't search for", async () => {
        answers = { "Sand (1984)": 400, Sand: [sand1984] }
        await goes({ title: "Sand (1984)" }, 3)
        posts = []
        for (const [raw, status] of [[[documentary], 503], [[documentary], 400], [400, 400], [503, 503]] as const) {
          answers = { "Sand (1984)": raw as any, Sand: status }
          await expect(mod.mediaRequest({ title: "Sand (1984)" })).rejects.toMatchObject({ code: `jellyseerr_http_${status}` })
        }
        const heron = film(5, "Marsh Heron", 1984)
        answers = { "Marsh Heron 1984": 503, "Marsh Heron": [heron], "Marsh Heron (1984)": 503 }
        await expect(mod.mediaRequest({ title: "Marsh Heron 1984" })).rejects.toMatchObject({ code: "jellyseerr_http_503" })
        await goes({ title: "Marsh Heron (1984)" }, 5)
        answers = { "Marsh Heron 1984": [film(6, "Marsh Heron 1984", 2020)], "Marsh Heron": 503 }
        await goes({ title: "Marsh Heron 1984" }, 6)
        posts = []
        answers = { "Nothing Known": 400 }
        await expect(mod.mediaRequest({ title: "Nothing Known" })).rejects.toMatchObject({ code: "jellyseerr_http_400" })
        expect(posts).toEqual([])
      })
    })

    describe("one season of a show", () => {
      let info: any
      let shown: any
      let episodes: any[]
      let specials: boolean
      let detailDown: boolean
      let sonarrDown: boolean
      let episodesDown: boolean
      let searchDown: boolean
      let autoRequested: boolean
      let queue: any[]
      let lookedUp: number[] | null
      let settings: any[]
      let name: string
      let sent: { url: string; body: any }[]
      const of = (seasonNumber: number, files: boolean[], airDate: string | null = "2024-01-01") => files.map((hasFile, n) => ({ id: seasonNumber * 100 + n + 1, seasonNumber, episodeNumber: n + 1, hasFile, ...(airDate ? { airDate, airDateUtc: `${airDate}T00:00:00Z` } : {}) }))
      const request = (id: number, seasons: (number | [number, number])[], status = 2) => ({ id, status, is4k: false, createdAt: `2026-0${id}-01`, seasons: seasons.map((s) => (Array.isArray(s) ? { seasonNumber: s[0], status: s[1] } : { seasonNumber: s, status: 2 })) })
      const states = (...pairs: [number, number][]) => pairs.map(([seasonNumber, status]) => ({ seasonNumber, status }))
      const watching = (...on: number[]) => { shown.monitored = true; for (const s of shown.seasons) s.monitored = on.includes(s.seasonNumber) }
      const compass = (more = {}) => mod.mediaRequest({ title: "Tin Compass", kind: "series", ...more })
      const season = (season_number: number) => compass({ season_number })
      const posts = () => sent.filter((c) => c.url === "http://seerr/api/v1/request").map((c) => c.body)
      const toSonarr = () => sent.filter((c) => c.url.startsWith("http://sonarr")).map((c) => [c.url.replace("http://sonarr/api/v3", ""), c.body])
      const none = "Nothing new was requested."

      beforeEach(() => {
        shown = { id: 70, title: "Tin Compass", year: 2021, tmdbId: 700, tvdbId: 7000, monitored: true, seasons: [0, 1, 2, 3].map((seasonNumber) => ({ seasonNumber, monitored: seasonNumber === 1 })) }
        series.push(shown)
        info = { status: 4, tmdbId: 700, tvdbId: 7000, externalServiceId: 70, seasons: states([1, 5], [2, 1], [3, 1]), requests: [request(3, [1])] }
        episodes = [...of(1, [true, true]), ...of(2, [false, false]), ...of(3, [true, false])]
        specials = true
        detailDown = sonarrDown = episodesDown = searchDown = autoRequested = false
        queue = []
        lookedUp = [0, 1, 2, 3]
        settings = [{ id: 1, isDefault: true, is4k: false, apiKey: "k", activeProfileId: 7, activeDirectory: "/tv", enableSeasonFolders: true }]
        name = "Tin Compass"
        sent = []
        // What a request turned on in Sonarr. Each later ask in a test starts from Sonarr as it was.
        let arrived: number[] | null = null
        const { mediaRequest } = mod
        mod = { ...mod, mediaRequest: (args: any) => { arrived = null; return mediaRequest(args) } }
        const base = (globalThis as any).fetch
        vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
          const body = init.body ? JSON.parse(init.body) : undefined
          if ((init.method ?? "GET") !== "GET") sent.push({ url, body })
          if (sonarrDown && url.startsWith("http://sonarr")) throw new Error("connect ECONNREFUSED")
          if (url.startsWith("http://seerr/api/v1/search")) return json({ results: [{ id: 700, mediaType: "tv", name, firstAirDate: "2021-05-01" }] })
          if (url === "http://seerr/api/v1/tv/700") return detailDown ? { ok: false, status: 500, text: async () => "{}" } : json({ name, firstAirDate: "2021-05-01", externalIds: { tvdbId: 7000 }, keywords: [], seasons: [0, 1, 2, 3].map((seasonNumber) => ({ seasonNumber })), mediaInfo: info })
          if (url === "http://seerr/api/v1/settings/public") return json({ enableSpecialEpisodes: specials })
          if (url === "http://seerr/api/v1/settings/sonarr") return json(settings)
          if (/^http:\/\/seerr\/api\/v1\/request\/\d+\/approve$/u.test(url)) { arrived = [0, 1, 2, 3]; return json({}) }
          if (url.startsWith("http://sonarr/api/v3/series/lookup?term=tvdb%3A7000")) return lookedUp ? json([{ tvdbId: 7000, seasons: lookedUp.map((seasonNumber) => ({ seasonNumber })) }]) : { ok: false, status: 503, text: async () => "" }
          if (url === "http://sonarr/api/v3/series" && init.method === "POST") return json({ id: 71 })
          if (url === "http://seerr/api/v1/request" && autoRequested && body.is4k === false) return { ok: false, status: 409, text: async () => "Auto-request for this media and user already exists." }
          if (url === "http://sonarr/api/v3/series" && init.method !== "POST" && arrived) {
            const seasons = shown.seasons.map((s: any) => (arrived!.includes(s.seasonNumber) ? { ...s, monitored: true } : s))
            return json([...series.filter((s) => s !== shown), { ...shown, monitored: true, seasons }])
          }
          if (url === "http://seerr/api/v1/request") {
            // As Jellyseerr 2.7.3 decides: https://github.com/fallenbagel/jellyseerr/blob/v2.7.3/server/entity/MediaRequest.ts
            const taken = [...(info?.requests ?? []).filter((r: any) => r.is4k === body.is4k && ![3, 5].includes(r.status)).flatMap((r: any) => (r.seasons ?? []).map((s: any) => s.seasonNumber)),
              ...(info?.seasons ?? []).filter((s: any) => ![1, 7].includes(s.status)).map((s: any) => s.seasonNumber)]
            const left = (body.seasons === "all" ? [1, 2, 3] : body.seasons).filter((n: number) => (n > 0 || specials) && !taken.includes(n))
            if (left.length) arrived = left
            return json(left.length ? { id: 12, status: 2, media: { tvdbId: 7000, externalServiceId: 70 } } : { message: "No seasons available to request" })
          }
          if (url === "http://sonarr/api/v3/series/70") return json(shown)
          if (url.startsWith("http://sonarr/api/v3/episode/monitor")) return json([])
          if (url.startsWith("http://sonarr/api/v3/episode?")) return episodesDown ? { ok: false, status: 503, text: async () => "" } : json(episodes)
          if (url.startsWith("http://sonarr/api/v3/queue?") && queue.length) return json({ records: queue, totalRecords: queue.length })
          if (url === "http://sonarr/api/v3/command" && !body) return json([])
          if (url === "http://sonarr/api/v3/command" && searchDown) return { ok: false, status: 503, text: async () => "busy" }
          return base(url, init)
        })
      })

      it("requests a season nobody has asked for when others were requested", async () => {
        const wanted = { resolved: true, title: "Tin Compass", kind: "series", request_id: "jellyseerr:12", approval_state: "approved", duplicate_of: null, seasons_requested: [2], sonarr_id: 70,
          shelf_state: "not_on_shelf", season_asked: "Season 2 of Tin Compass (2021): 0 of 2 aired episodes are on the shelf.", note: "Submitted. 0 of its 2 aired episodes are on the shelf, and the indexer hunt for the other 2 runs next; media_request_status will show whether a release was grabbed." }
        for (const a of [{ title: "Tin Compass", season_number: 2 }, { tmdb_id: 700, season_number: 2 }, { tmdb_id: 700, title: "Tin Compass season 2" }, { tmdb_id: 700, title: "Season 2" }]) {
          sent = []
          expect(await mod.mediaRequest({ kind: "series", ...a })).toMatchObject(wanted)
          expect(sent.map((c) => c.body)).toEqual([{ mediaType: "tv", mediaId: 700, seasons: [2], is4k: false }])
        }
        // Season 0 is the specials, not every season.
        expect(await season(0)).toMatchObject({ seasons_requested: [0] })
        expect(posts().at(-1)).toMatchObject({ seasons: [0] })
      })

      it("requests one season of a show that isn't here at all", async () => {
        series.pop()
        info = undefined
        expect(await season(2)).toMatchObject({ approval_state: "approved", seasons_requested: [2], sonarr_id: 70, shelf_state: "not_on_shelf", season_asked: "None of season 2 of Tin Compass is on the shelf." })
      })

      it("says a season is already requested, and how much of it is here", async () => {
        info.requests = [request(3, [1]), request(4, [2, 3])]
        watching(1, 2, 3)
        queue = [201, 202, 302].map((episodeId, id) => ({ id, seriesId: 70, episodeId }))
        expect(await season(2)).toMatchObject({ resolved: true, request_id: "jellyseerr:4", duplicate_of: "jellyseerr:4", approval_state: "already_requested", jellyseerr_status: "approved", submitted_at: "2026-04-01", seasons_requested: [2, 3],
          shelf_state: "not_on_shelf", note: `What is missing of season 2 is in Sonarr's downloads already: 0 of its 2 aired episodes are on the shelf, and 2 are in the downloads. ${none} media_request_status says how far they are.` })
        expect(await season(3)).toMatchObject({ request_id: "jellyseerr:4", approval_state: "already_requested", shelf_state: "partly_available", note: expect.stringContaining("1 of its 2 aired episodes is on the shelf, and 1 is in the downloads.") })
        shown.seasons = shown.seasons.filter((s: any) => s.seasonNumber !== 2)
        expect(await season(2)).toMatchObject({ approval_state: "already_requested", note: `Season 2 is already requested, and Sonarr doesn't list it yet. ${none}` })
        series.pop()
        info.requests = [request(4, [2], 1)]
        expect(await season(2)).toMatchObject({ jellyseerr_status: "pending_approval", note: "Season 2 is already requested, and waits for approval in Jellyseerr." })
        expect(sent).toEqual([])
      })

      it("searches for what is missing of a season that is partly here when nothing is getting it, and says how much that is", async () => {
        const four = [true, true, true, true, false, false, false, false, false, false]
        const unaired = { ...of(2, [false], "2099-02-03")[0], id: 211, episodeNumber: 11 }
        const cases: [string, any[]][] = [["Jellyseerr holds it to be here", []], ["its request came", [request(4, [2], 5)]], ["its request is approved", [request(4, [2])]], ["its request failed", [request(4, [2], 4)]]]
        for (const on of [[1, 2], [1]]) for (const [name, requests] of cases) {
          watching(...on)
          Object.assign(info, { requests, seasons: states([2, 5]) })
          episodes = [...of(2, four), unaired]
          queue = []
          sent = []
          const said = `${name}, on: ${on}`
          const wanted = { resolved: true, approval_state: "sent_to_sonarr", shelf_state: "partly_available", request_id: requests.length && requests[0].status !== 5 ? "jellyseerr:4" : null }
          expect(await season(2), said).toMatchObject({ ...wanted, note: "Season 2 is turned on in Sonarr. 4 of its 10 aired episodes are on the shelf, and 6 are being searched for now." })
          expect(toSonarr().filter(([url]) => url === "/command"), said).toEqual([["/command", { name: "EpisodeSearch", episodeIds: [205, 206, 207, 208, 209, 210] }]])
          expect(posts(), said).toEqual([])
          queue = [{ id: 1, seriesId: 70, episodeId: 205 }]
          expect(await season(2), said).toMatchObject({ ...wanted, note: "Season 2 is turned on in Sonarr. 4 of its 10 aired episodes are on the shelf, 1 is in the downloads, and 5 are being searched for now." })
          expect(toSonarr().at(-1), said).toEqual(["/command", { name: "EpisodeSearch", episodeIds: [206, 207, 208, 209, 210] }])
        }
        // All of it is here as far as it has aired.
        watching(1, 2)
        episodes = [...of(2, four.map(() => true)), unaired]
        for (const [name, requests] of cases) {
          info.requests = requests
          sent = []
          expect(await season(2), name).toMatchObject({ approval_state: "already_available", shelf_state: "available" })
          expect(sent, name).toEqual([])
        }
      })

      it("counts what only Jellyfin has as here, and doesn't fetch it again", async () => {
        watching(1, 3)
        info.requests = [request(4, [3])]
        episodes = of(3, [true, false, false])
        jellyfinItems = [{ Id: "j7", Name: "Tin Compass", Type: "Series", ProviderIds: { Tmdb: "700" }, Path: "/x.mkv", ParentIndexNumber: 3, IndexNumber: 2 }]
        expect(await season(3)).toMatchObject({ note: "Season 3 is turned on in Sonarr. 2 of its 3 aired episodes are on the shelf, and 1 is being searched for now." })
        expect(toSonarr().at(-1)).toEqual(["/command", { name: "EpisodeSearch", episodeIds: [303] }])
        // What only Jellyfin has stays off in Sonarr when the season is turned on, and the season then counts as on.
        watching(1)
        episodes = episodes.map((e) => ({ ...e, monitored: false }))
        sent = []
        await season(3)
        expect(toSonarr().slice(1)).toEqual([["/episode/monitor", { episodeIds: [301, 302, 303], monitored: true }], ["/episode/monitor", { episodeIds: [302], monitored: false }], ["/command", { name: "EpisodeSearch", episodeIds: [303] }]])
        watching(1, 3)
        episodes = episodes.map((e) => ({ ...e, monitored: e.id !== 302, hasFile: e.id !== 302 }))
        sent = []
        expect(await season(3)).toMatchObject({ approval_state: "already_available" })
        expect(sent).toEqual([])
      })

      it.each([["on, requested", [1, 3], [request(4, [3])]], ["on, came before", [1, 3], [request(4, [3], 5)]], ["on, never requested", [1, 3], []], ["off, requested", [1], [request(4, [3])]], ["off, failed", [1], [request(4, [3], 4)]], ["first request, Jellyseerr doesn't search", [1], null]] as [string, number[], any[] | null][])("doesn't fetch what may be here while Jellyfin can't be asked, and says so (%s)", async (_, on, requests) => {
        watching(...on)
        info.requests = requests ?? []
        settings[0].preventSearch = !requests
        episodes = of(3, [true, false, false]).map((e) => ({ ...e, monitored: e.id !== 302 }))
        jellyfinItems = [{ Id: "j7", Name: "Tin Compass", Type: "Series", ProviderIds: { Tmdb: "700" }, Path: "/x.mkv", ParentIndexNumber: 3, IndexNumber: 2 }]
        const base = (globalThis as any).fetch
        vi.stubGlobal("fetch", async (url: string, init: any) => url.startsWith("http://jellyfin") ? { ok: false, status: 503, text: async () => "" } : base(url, init))
        const got = await season(3)
        expect(got.note ?? got.human_action_reason).toContain("Jellyfin couldn't be asked")
        expect(toSonarr()).toEqual([])
        vi.stubGlobal("fetch", base)
        await season(3)
        expect(toSonarr().at(-1)).toEqual(["/command", { name: "EpisodeSearch", episodeIds: [303] }])
      })

      it("says how much is here and looked for when a season partly here is requested for the first time", async () => {
        expect(await season(3)).toMatchObject({ approval_state: "approved", note: "Submitted. 1 of its 2 aired episodes is on the shelf, and the indexer hunt for the other 1 runs next; media_request_status will show whether a release was grabbed." })
        expect(posts()).toHaveLength(1)
      })

      it.each([[[], "0 of its 2 aired episodes are on the shelf, and the indexer hunt for the other 2 runs next"], [[201], "0 of its 2 aired episodes are on the shelf, 1 is in the downloads, and the indexer hunt for the other 1 runs next"], [[201, 202], "0 of its 2 aired episodes are on the shelf, and 2 are in the downloads."]] as [number[], string][])("counts what is on its way in a first request (in the downloads: %j)", async (ids, said) => {
        queue = ids.map((episodeId, id) => ({ id, seriesId: 70, episodeId }))
        const { note } = await season(2)
        expect(note).toContain(`Submitted. ${said}`)
        expect(note.includes("hunt")).toBe(ids.length < 2)
      })

      it("starts the search of a first request itself when Jellyseerr is set not to", async () => {
        settings[0].preventSearch = true
        const commands = () => toSonarr().filter(([url]) => url === "/command")
        expect(await season(3)).toMatchObject({ approval_state: "approved", note: "Submitted. 1 of its 2 aired episodes is on the shelf, and 1 is being searched for now." })
        expect(commands()).toEqual([["/command", { name: "EpisodeSearch", episodeIds: [302] }]])
        searchDown = true
        expect(await season(3)).toMatchObject({ approval_state: "approved", note: expect.stringContaining("the search for the other 1 didn't start") })
        searchDown = false
        sent = []
        const base = (globalThis as any).fetch
        let state: number | undefined = 1
        vi.stubGlobal("fetch", async (url: string, init: any = {}) => { const answer = await base(url, init); return url === "http://seerr/api/v1/request" ? json({ ...(await answer.json()), status: state }) : answer })
        expect(await season(3)).toMatchObject({ note: "Submitted. It waits for approval in Jellyseerr." })
        expect(commands()).toEqual([])
        for (const [now, said, held] of [[5, "completed"], [8, "unknown_status_8"], [undefined, "submitted", "unknown"]] as const) {
          state = now
          expect(await season(3)).toMatchObject({ approval_state: said, jellyseerr_status: held ?? said })
        }
        vi.stubGlobal("fetch", base)
        series.pop()
        const silent = { note: expect.stringContaining("Jellyseerr is set not to search by itself, so nothing is being looked for yet.") }
        expect(await season(3)).toMatchObject(silent)
        info.requests = [request(4, [3], 4)]
        expect(await season(3)).toMatchObject(silent)
        info.requests = []
        settings = null as any
        for (const requests of [[], [request(4, [3], 4)]]) {
          info.requests = requests
          expect(await season(3)).toMatchObject({ note: expect.stringContaining("unless Jellyseerr is set not to search, which couldn't be read") })
        }
      })

      it.each([["on, requested", [1, 2], [2]], ["off, requested", [1], [2]], ["on, never requested", [1, 2], []], ["off, never requested", [1], []]] as [string, number[], number[]][])("searches for nothing while Sonarr's downloads can't be read, and says so (%s)", async (_, on, requested) => {
        watching(...on)
        info.requests = requested.map((n) => request(4, [n]))
        const base = (globalThis as any).fetch
        vi.stubGlobal("fetch", async (url: string, init: any) => url.startsWith("http://sonarr/api/v3/queue?") ? { ok: false, status: 503, text: async () => "" } : base(url, init))
        const got = await season(2)
        expect(got.note ?? got.human_action_reason).toContain("Sonarr's downloads couldn't be read")
        expect(sent).toEqual([])
        vi.stubGlobal("fetch", base)
        expect((await season(2)).note).toContain("0 of its 2 aired episodes are on the shelf")
        expect(sent).not.toEqual([])
      })

      it.each(["started", "down"])("doesn't call files missing before Sonarr has read the folder of a show it was just given (%s)", async (status) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
        try {
          info.requests = [request(4, [3])]
          watching(3)
          shown.added = new Date().toISOString()
          episodes = of(3, [false, false, false])
          let reading = true
          const base = (globalThis as any).fetch
          vi.stubGlobal("fetch", async (url: string, init: any = {}) => !url.endsWith("/command") || init.body || !reading ? base(url, init)
            : status === "down" ? { ok: false, status: 503, text: async () => "busy" } : json([{ name: "RefreshSeries", status, body: { seriesIds: [70] } }]))
          const early = season(3)
          await vi.advanceTimersByTimeAsync(35_000)
          expect(await early).toMatchObject({ resolved: false, reason: "sonarr_busy", shelf_state: "unknown_library_unreadable", season_asked: expect.stringContaining("isn't known until"), note: expect.stringContaining("so what is missing isn't known yet") })
          expect(sent).toEqual([])
          reading = false
          episodes = of(3, [true, true, false])
          expect(await season(3)).toMatchObject({ note: expect.stringContaining("2 of its 3 aired episodes are on the shelf, and 1 is being searched for now.") })
          expect(toSonarr().at(-1)).toEqual(["/command", { name: "EpisodeSearch", episodeIds: [303] }])
        } finally { vi.useRealTimers() }
      })

      it("searches for nothing when what is missing of a season that was turned off is in the downloads", async () => {
        info.requests = [request(4, [2])]
        queue = [{ id: 1, seriesId: 70, episodeId: 201 }, { id: 2, seriesId: 70, episodeId: 202 }]
        expect(await season(2)).toMatchObject({ approval_state: "sent_to_sonarr", note: "Season 2 is turned on in Sonarr. 0 of its 2 aired episodes are on the shelf, and 2 are in the downloads." })
        expect(toSonarr().filter(([url]) => url === "/command")).toEqual([])
      })

      it("says a season is here when Sonarr has it, whatever Jellyseerr lists", async () => {
        const here = { approval_state: "already_available", shelf_state: "available", note: `Season 1 is already here. ${none}` }
        expect(await season(1)).toMatchObject({ ...here, request_id: "jellyseerr:3" })
        for (const status of [4, 5]) {
          info = { status, tvdbId: 7000, seasons: [], requests: [] } // it hasn't read Sonarr since
          expect(await season(1)).toMatchObject({ ...here, request_id: null })
        }
        episodes = of(0, [true])
        expect(await season(0)).toMatchObject({ approval_state: "already_available", note: `Season 0 is already here. ${none}` })
        expect(sent).toEqual([])
      })

      it("restores only the requested season without changing either person's request", async () => {
        series.pop()
        info.requests = [{ ...request(3, [2, 3]), requestedBy: { id: 1 } }, { ...request(4, [2]), requestedBy: { id: 2 } }]
        expect(await season(2)).toMatchObject({ approval_state: "sent_to_sonarr", request_id: "jellyseerr:4", sonarr_id: 71, seasons_requested: [2] })
        expect(toSonarr()).toEqual([["/series", expect.objectContaining({ tvdbId: 7000, qualityProfileId: 7, rootFolderPath: "/tv", monitored: true, monitorNewItems: "none",
          seasons: [{ seasonNumber: 0, monitored: false }, { seasonNumber: 1, monitored: false }, { seasonNumber: 2, monitored: true }, { seasonNumber: 3, monitored: false }],
          addOptions: { monitor: "unknown", ignoreEpisodesWithFiles: true, searchForMissingEpisodes: true } })]])
        expect(sent).toHaveLength(1)
      })

      describe("the tag of who asked, on a restored show", () => {
        let version: string | undefined
        let tags: { id: number; label: string }[]
        let tagsDown: boolean
        const by = (id: number, displayName?: string, more = {}) => { info.requests = [{ ...request(3, [2]), requestedBy: { id: 1, displayName: "Fern" } }, { ...request(4, [2]), requestedBy: { id, displayName }, ...more }] }
        const added = () => sent.filter((c) => c.url === "http://sonarr/api/v3/series").map((c) => c.body.tags)
        const made = () => sent.filter((c) => c.url === "http://sonarr/api/v3/tag").map((c) => c.body)
        beforeEach(() => {
          series.pop()
          version = "3.0.0"
          tagsDown = false
          tags = [{ id: 1, label: "1-fern" }, { id: 2, label: "25-moss" }, { id: 3, label: "keep" }]
          settings[0] = { ...settings[0], tagRequests: true, tags: [3] }
          by(5, "Zoë  R. Vale!")
          const base = (globalThis as any).fetch
          vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
            if (url === "http://seerr/api/v1/status") return json({ version })
            if (url !== "http://sonarr/api/v3/tag") return base(url, init)
            if (init.method === "POST") sent.push({ url, body: JSON.parse(init.body) })
            return tagsDown ? { ok: false, status: 503, text: async () => "busy" } : json(init.method === "POST" ? { id: 9 } : tags)
          })
        })

        it.each([["3.0.0", "5-Zoe-R-Vale"], ["develop-abc", "5-Zoe-R-Vale"], ["2.7.3", "5 - Zoë  R. Vale!"]])("is made as Jellyseerr %s makes it: %s", async (v, label) => {
          version = v
          expect(await season(2)).toMatchObject({ approval_state: "sent_to_sonarr", request_id: "jellyseerr:4", note: expect.not.stringContaining("tag") })
          expect(made()).toEqual([{ label }])
          expect(added()).toEqual([[3, 9]])
          expect(settings[0].tags).toEqual([3])
        })

        it.each([
          ["3.0.0", [{ id: 6, label: "5-zoe" }], 6], ["3.0.0", [{ id: 6, label: "5-zoe" }, { id: 7, label: "5 - zoe" }], 7],
          ["2.7.3", [{ id: 7, label: "5 - zoe" }], 7], ["2.7.3", [{ id: 6, label: "5-zoe" }], 9],
        ])("is the one Jellyseerr %s finds in %j", async (v, theirs, id) => {
          version = v
          tags.push(...theirs)
          await season(2)
          expect(added()).toEqual([[3, id]])
          expect(made()).toHaveLength(id === 9 ? 1 : 0)
        })

        it("joins the request's own tags, once", async () => {
          tags.push({ id: 6, label: "5-zoe" })
          for (const [own, all] of [[[4], [4, 6]], [[6, 4], [6, 4]], [[], [6]]]) {
            sent = []
            by(5, "Zoë", { tags: own })
            await season(2)
            expect(added()).toEqual([all])
          }
        })

        it("isn't added when Jellyseerr isn't set to", async () => {
          settings[0].tagRequests = false
          tags.push({ id: 6, label: "5-zoe" })
          expect(await season(2)).toMatchObject({ note: expect.not.stringContaining("tag") })
          expect(made()).toEqual([])
          expect(added()).toEqual([[3]])
        })

        it.each<[string, () => void, string]>([
          ["Sonarr's tags can't be read", () => { tagsDown = true }, "sonarr returned 503"],
          ["nobody is named", () => { by(0) }, "Jellyseerr doesn't say who asked"],
          ["they have no name", () => { by(5) }, "Jellyseerr doesn't say the name of who asked"],
          ["the version isn't said", () => { version = undefined }, "Jellyseerr doesn't say which version it is"],
        ])("doesn't keep the show away when %s, and the answer says so", async (_, setUp, why) => {
          setUp()
          expect(await season(2)).toMatchObject({ approval_state: "sent_to_sonarr", note: expect.stringContaining(`It doesn't have the tag of who asked for it, which Jellyseerr is set to add: ${why}`) })
          expect(added()).toEqual([[3]])
        })
      })

      it("sends a request again when it never reached Sonarr", async () => {
        series.pop()
        for (const [seasons, others] of [[[2], ""], [[2, 3], ", with season 3, which it is also for"]] as const) {
          sent = []
          info.requests = [request(4, [...seasons], 4)]
          expect(await season(2)).toMatchObject({ approval_state: "already_requested", request_id: "jellyseerr:4", note: `Season 2 is already requested, but it never reached Sonarr. The request was sent there again${others}; media_request_status will show whether a release was grabbed.` })
          expect(sent.map((c) => c.url)).toEqual(["http://seerr/api/v1/request/4/approve"])
        }
        sent = []
        info.status = 5 // sending it again would never end
        expect(await season(2)).toMatchObject({ resolved: false, reason: "nothing_to_request" })
        expect(sent).toEqual([])
      })

      it("says how far a show is that was taken out of Sonarr and added again, while Jellyseerr still has its old number", async () => {
        series[series.length - 1] = shown = { ...shown, id: 71 }
        info.requests = [request(4, [2])]
        const base = (globalThis as any).fetch
        vi.stubGlobal("fetch", async (url: string, init: any) => url.startsWith("http://sonarr/api/v3/series/70") ? { ok: false, status: 404, text: async () => "" } : url === "http://sonarr/api/v3/series/71" ? json(shown) : base(url, init))
        const status = await mod.mediaRequestStatus({ tmdb_id: 700, kind: "series" })
        expect(status).toMatchObject({ found: true, request: { id: "jellyseerr:4", sonarr_id: 71 } })
        expect(status.chain_error).toBeUndefined()
      })

      it("finds a restored show that Jellyseerr has no Sonarr number for, and doesn't call it complete before its episodes are listed", async () => {
        series[series.length - 1] = shown = { ...shown, id: 71, statistics: { episodeFileCount: 0, episodeCount: 0 } }
        Object.assign(info, { externalServiceId: null, requests: [request(4, [2])] })
        const base = (globalThis as any).fetch
        vi.stubGlobal("fetch", async (url: string, init: any) => url === "http://sonarr/api/v3/series/71" ? json(shown) : base(url, init))
        const status = await mod.mediaRequestStatus({ tmdb_id: 700, kind: "series" })
        expect(status).toMatchObject({ request: { id: "jellyseerr:4", sonarr_id: 71 }, file: { on_shelf: false } })
        expect(status.diagnosis.summary).not.toContain("complete")
      })

      it("restores through the entry the request names when Jellyseerr lists one Sonarr twice", async () => {
        series.pop()
        settings.push({ id: 2, isDefault: true, is4k: true, apiKey: "k", activeProfileId: 9, activeDirectory: "/tv-4k" })
        for (const [serverId, folder] of [[undefined, "/tv"], [1, "/tv"], [2, "/tv-4k"]] as const) {
          sent = []
          info.requests = [{ ...request(4, [2]), serverId }]
          expect(await season(2)).toMatchObject({ approval_state: "sent_to_sonarr" })
          expect(toSonarr()[0][1]).toMatchObject({ rootFolderPath: folder })
        }
      })

      it("finds the restored show whatever became of the latest request, by number and by title", async () => {
        series[series.length - 1] = shown = { ...shown, id: 71 }
        const base = (globalThis as any).fetch
        vi.stubGlobal("fetch", async (url: string, init: any) => url === "http://sonarr/api/v3/series/71" ? json(shown) : base(url, init))
        for (const status of [1, 3, 4, 5]) {
          Object.assign(info, { externalServiceId: null, requests: [request(4, [2]), request(5, [3], status)] })
          for (const a of [{ tmdb_id: 700, kind: "series" }, { title: "Tin Compass" }]) {
            expect(await mod.mediaRequestStatus(a), `${status} ${JSON.stringify(a)}`).toMatchObject({ found: true, request: { id: "jellyseerr:5", sonarr_id: 71 } })
          }
        }
        series.pop()
        expect(await mod.mediaRequestStatus({ tmdb_id: 700, kind: "series" })).toMatchObject({ request: { sonarr_id: null, shelf_state: "not_on_shelf" } })
        sonarrDown = true
        expect(await mod.mediaRequestStatus({ tmdb_id: 700, kind: "series" })).toMatchObject({ request: { sonarr_id: null, shelf_state: "unknown_library_unreadable" } })
      })

      /** A Sonarr that takes a show once, as the real one does, and answers what it is doing with `looks` before it is done reading the show's details. Then it saves the seasons as they were when it began. */
      let finishRead: () => void
      const sonarrThatAdds = (looks: Array<"started" | "queued" | "down" | "hangs"> = ["started", "started"]) => {
        series.pop()
        info.requests = [request(3, [2]), request(4, [3])]
        const base = (globalThis as any).fetch
        let earlier: any
        finishRead = () => {
          looks.length = 0
          if (earlier) series[series.length - 1] = shown = { ...shown, seasons: earlier }
          earlier = undefined
        }
        vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
          if (url === "http://sonarr/api/v3/command" && (init.method ?? "GET") === "GET") {
            const status = earlier && looks.shift()
            if (status === "hangs") return new Promise((_, fail) => init.signal.addEventListener("abort", () => fail(init.signal.reason)))
            if (status === "down") return { ok: false, status: 503, text: async () => "busy" }
            if (status) return json([{ name: "RefreshSeries", status, body: { seriesIds: [70] } }])
            finishRead()
            return json([])
          }
          const answer = await base(url, init)
          const body = init.body ? JSON.parse(init.body) : undefined
          if (url === "http://sonarr/api/v3/series" && init.method === "POST") {
            if (series.includes(shown)) return { ok: false, status: 400, text: async () => "This series has already been added" }
            shown = { ...shown, seasons: body.seasons, added: new Date().toISOString() }
            earlier = shown.seasons
            series.push(shown)
            return json({ id: 70 })
          }
          if (url === "http://sonarr/api/v3/series/70" && init.method === "PUT") { series[series.length - 1] = shown = body; return json(shown) }
          return answer
        })
      }
      const on = () => shown.seasons.filter((s: any) => s.monitored).map((s: any) => s.seasonNumber)

      it("gets both seasons when two are asked for at once, and keeps both on after Sonarr has read the show", async () => {
        sonarrThatAdds()
        const answers = await Promise.all([season(2), season(3)])
        expect(answers).toMatchObject([{ approval_state: "sent_to_sonarr", seasons_requested: [2] }, { approval_state: "sent_to_sonarr", seasons_requested: [3] }])
        finishRead()
        expect(on()).toEqual([2, 3])
        expect(sent.filter((c) => c.url === "http://sonarr/api/v3/series")).toHaveLength(1)
      })

      /** Season 3 was never asked for, so it goes through Jellyseerr, which turns it on in Sonarr. */
      const onlySeason2Requested = () => {
        info.requests = [request(4, [2])]
        const base = (globalThis as any).fetch
        vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
          if (url === "http://seerr/api/v1/request" && init.method === "POST") {
            series[series.length - 1] = shown = { ...shown, seasons: shown.seasons.map((s: any) => (JSON.parse(init.body).seasons.includes(s.seasonNumber) ? { ...s, monitored: true } : s)) }
          }
          return base(url, init)
        })
      }
      const searched = (n: number) => toSonarr().filter(([url, body]) => url === "/command" && (body.seasonNumber === n || body.episodeIds?.some((id: number) => Math.floor(id / 100) === n))).length + posts().filter((p) => p.seasons.includes(n)).length

      it.each([true, false])("keeps a season on that nobody had asked for, at once with the restored one: %s", async (together) => {
        sonarrThatAdds(["started", "down", "started"])
        onlySeason2Requested()
        const answers = together ? await Promise.all([season(2), season(3)]) : [await season(2), await season(3)]
        expect(answers).toMatchObject([{ approval_state: "sent_to_sonarr" }, { approval_state: "approved", seasons_requested: [3] }])
        finishRead()
        expect(on()).toEqual([2, 3])
        expect(posts()).toHaveLength(1)
        expect(sent.filter((c) => c.url === "http://sonarr/api/v3/series")).toHaveLength(1)
      })

      it.each([["started", true], ["started", false], ["queued", true], ["down", true], ["down", false], ["hangs", true]] as const)("says a season isn't on yet when Sonarr takes long to read the show, and gets it when asked again (%s, requested before: %s)", async (status, requested) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
        const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => { const late = new AbortController(); setTimeout(() => late.abort(new Error("late")), ms); return late.signal })
        try {
          sonarrThatAdds(["started", ...Array(90).fill(status)])
          if (!requested) onlySeason2Requested()
          await season(2)
          const asked = Promise.all([season(3), season(3)])
          await vi.advanceTimersByTimeAsync(35_000)
          const busy = { resolved: false, reason: "sonarr_busy", retryable: true, human_action_required: false, note: expect.stringContaining(status === "down" || status === "hangs" ? "couldn't be asked whether it is still reading" : "Sonarr is still reading") }
          expect(await asked).toMatchObject([busy, busy])
          finishRead()
          await vi.advanceTimersByTimeAsync(2 * 60 * 60_000)
          expect(on()).toEqual([2])
          expect(searched(3)).toBe(0)
          expect(await season(3)).toMatchObject({ approval_state: requested ? "sent_to_sonarr" : "approved" })
          expect(on()).toEqual([2, 3])
          expect(searched(3)).toBe(1)
        } finally { timeout.mockRestore(); vi.useRealTimers() }
      })

      it.each(["started", "down"])("searches at once for what is missing of a season that is on in a show Sonarr has had for long, whatever it is reading (%s)", async (status) => {
        info.requests = [request(4, [2], 5)]
        watching(2)
        shown.added = "2020-01-01T00:00:00Z"
        const base = (globalThis as any).fetch
        vi.stubGlobal("fetch", async (url: string, init: any = {}) => !url.endsWith("/command") || init.body ? base(url, init)
          : status === "down" ? { ok: false, status: 503, text: async () => "busy" } : json([{ name: "RefreshSeries", status, body: { seriesIds: [70] } }]))
        expect(await season(2)).toMatchObject({ approval_state: "sent_to_sonarr" })
        expect(toSonarr().filter(([url, body]) => url === "/command" && body.name === "SeasonSearch")).toHaveLength(1)
      })

      it("turns a season on in a show Sonarr has had for long, though Sonarr doesn't say what it is doing", async () => {
        info.requests = [request(4, [2])]
        shown.added = "2020-01-01T00:00:00Z"
        const base = (globalThis as any).fetch
        vi.stubGlobal("fetch", async (url: string, init: any = {}) => url.endsWith("/command") && !init.body ? { ok: false, status: 503, text: async () => "busy" } : base(url, init))
        expect(await season(2)).toMatchObject({ approval_state: "sent_to_sonarr" })
      })

      describe("sent to Sonarr by Jellyseerr, which answers first", () => {
        /** Adds a show Sonarr didn't have when it began to send, and is refused when another request added it meanwhile. */
        const jellyseerrThatSends = (reaches: (season: number) => boolean = () => true) => {
          // Where the season does arrive, the wait ends as soon as it has, so a slow machine gets the time it needs.
          Object.assign(mod.SEASON_ARRIVES, { forMs: reaches(2) ? 10_000 : 200, everyMs: 10 })
          info.requests = []
          info.seasons = []
          const base = (globalThis as any).fetch
          vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
            const body = init.body ? JSON.parse(init.body) : undefined
            if (url === "http://sonarr/api/v3/series" && init.method !== "POST") return json([...series])
            if (url === "http://sonarr/api/v3/series/70" && init.method === "PUT") { sent.push({ url, body }); series[series.length - 1] = shown = body; return json(shown) }
            if (url !== "http://seerr/api/v1/request" || !body) return base(url, init)
            sent.push({ url, body })
            const [n] = body.seasons, had = series.includes(shown)
            info.requests = [...info.requests, request(info.requests.length + 5, [n])]
            setTimeout(() => {
              if (!reaches(n) || (!had && series.includes(shown))) return
              if (had) series.pop()
              shown = { ...shown, monitored: true, seasons: shown.seasons.map((s: any) => ({ ...s, monitored: (had && s.monitored) || s.seasonNumber === n })) }
              series.push(shown)
            }, 15)
            return json({ id: info.requests.at(-1).id, status: 2, media: { tvdbId: 7000 } })
          })
        }
        const later = () => new Promise((r) => setTimeout(r, 40))

        it("gets both seasons of a show that nobody had asked for before", async () => {
          series.pop()
          jellyseerrThatSends()
          expect(await Promise.all([season(2), season(3)])).toMatchObject([{ approval_state: "approved", seasons_requested: [2] }, { approval_state: "approved", seasons_requested: [3] }])
          await later()
          expect(on()).toEqual([2, 3])
          expect(posts()).toHaveLength(2)
        })

        it("gets both seasons when the two asks come through two of his processes", async () => {
          vi.resetModules()
          const other = await import("../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")
          jellyseerrThatSends()
          series.pop()
          Object.assign(other.SEASON_ARRIVES, { forMs: 10_000, everyMs: 10 })
          const out = await Promise.all([season(2), other.mediaRequest({ tmdb_id: 700, kind: "series", season_number: 3 })])
          expect(out).toMatchObject([{ approval_state: "approved" }, { approval_state: "approved" }])
          await later()
          expect(on()).toEqual([2, 3])
          expect(posts()).toHaveLength(2)
        })

        describe("while another of his processes has the show's turn", () => {
          const lock = () => join(dirname(process.env.SANCTUARY_MEDIA_AUDIT!), "season-ask-700.lock")
          beforeEach(() => { jellyseerrThatSends(); Object.assign(mod.SHOW_TURN, { waitMs: 60, everyMs: 10 }) })
          it("says nothing was requested when that one is slow", async () => {
            writeFileSync(lock(), "another process")
            const out = await season(2)
            expect(out).toMatchObject({ resolved: false, reason: "show_busy", retryable: true, note: expect.stringContaining("Nothing was requested for season 2") })
            expect(posts()).toEqual([])
            expect(readFileSync(lock(), "utf8")).toBe("another process")
          })
          it("asks when that one died", async () => {
            writeFileSync(lock(), "another process")
            utimesSync(lock(), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
            expect(await season(2)).toMatchObject({ approval_state: "approved" })
            expect(existsSync(lock())).toBe(false)
          })
          it("keeps its own turn however long its ask takes", async () => {
            Object.assign(mod.SHOW_TURN, { beatMs: 10 })
            Object.assign(mod.SEASON_ARRIVES, { forMs: 3000, everyMs: 1000 })
            const mine = season(2)
            await vi.waitFor(() => expect(existsSync(lock())).toBe(true))
            const held = readFileSync(lock(), "utf8"), since = statSync(lock()).mtimeMs
            await vi.waitFor(() => expect(statSync(lock()).mtimeMs).toBeGreaterThan(since + 50))
            expect(readFileSync(lock(), "utf8")).toBe(held)
            await mine
          })
        })

        it("turns a season on that another request kept from staying on, without asking for it twice", async () => {
          jellyseerrThatSends(() => false)
          expect(await season(2)).toMatchObject({ approval_state: "sent_to_sonarr", request_id: "jellyseerr:5", duplicate_of: null, seasons_requested: [2] })
          expect(on()).toEqual([1, 2])
          expect(posts()).toHaveLength(1)
        })

        it.each([["Sonarr doesn't have Tin Compass yet", "absent"], ["season 2 isn't on in Sonarr yet", "off"], ["Whether it reached Sonarr couldn't be read", "unread"]])("doesn't say it is coming when it isn't seen there: %s", async (said, how) => {
          if (how === "absent") series.pop()
          jellyseerrThatSends(() => false)
          const base = (globalThis as any).fetch
          vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
            const asked = sent.some((c) => c.url === "http://seerr/api/v1/request")
            if (asked && how === "unread" && url === "http://sonarr/api/v3/series") return { ok: false, status: 503, text: async () => "" }
            if (asked && how === "off" && url === "http://seerr/api/v1/tv/700") return { ok: false, status: 503, text: async () => "" }
            return base(url, init)
          })
          const out = await season(2)
          expect(out.note).toContain(said)
          expect(out.note).toContain("don't say it is coming")
          expect(out).not.toHaveProperty("sending")
          expect(posts()).toHaveLength(1)
        })
      })

      it("answers both people who ask for the same season at once", async () => {
        sonarrThatAdds([])
        const answers = await Promise.all([season(2), season(2)])
        expect(answers.map((a: any) => a.resolved)).toEqual([true, true])
        expect(on()).toEqual([2])
        expect(sent.filter((c) => c.url === "http://sonarr/api/v3/series")).toHaveLength(1)
      })

      it("does not restore a show when its original Sonarr or season cannot be verified", async () => {
        series.pop()
        info.requests = [request(4, [2])]
        for (const setup of [() => { settings = [] }, () => { settings[0].apiKey = "other" }, () => { settings[0].isDefault = false }, () => { lookedUp = [1, 3] }]) {
          settings = [{ id: 1, isDefault: true, is4k: false, apiKey: "k", activeProfileId: 7, activeDirectory: "/tv" }]
          lookedUp = [0, 1, 2, 3]
          setup()
          expect(await season(2)).toMatchObject({ resolved: false, reason: "nothing_to_request", request_id: "jellyseerr:4", human_action_reason: expect.stringContaining("Season 2 is already requested, and Sonarr doesn't have the show.") })
          expect(sent).toEqual([])
        }
      })

      it("restores the requested season without monitoring another season already on the shelf", async () => {
        series.pop()
        info.requests = [request(4, [2, 3])]
        jellyfinItems = [{ Id: "j7", Name: "Tin Compass", Type: "Series", ProviderIds: { Tmdb: "700" }, Path: "/x.mkv", ParentIndexNumber: 1, IndexNumber: 1 }]
        expect(await season(2)).toMatchObject({ approval_state: "sent_to_sonarr", seasons_requested: [2] })
        expect(toSonarr()[0][1].seasons.filter((s: any) => s.monitored)).toEqual([{ seasonNumber: 2, monitored: true }])
        expect(sent).toHaveLength(1)
      })

      it("does not restore when Jellyfin cannot say whether the season is already on the shelf", async () => {
        series.pop()
        info.requests = [request(4, [2])]
        const base = (globalThis as any).fetch
        vi.stubGlobal("fetch", async (url: string, init: any) => url.startsWith("http://jellyfin") ? { ok: false, status: 503, text: async () => "" } : base(url, init))
        expect(await season(2)).toMatchObject({ resolved: false, reason: "nothing_to_request" })
        expect(sent).toEqual([])
      })

      it("uses the original request's Sonarr and overrides, even if the show was marked available", async () => {
        series.pop()
        info.status = 5
        info.requests = [{ ...request(4, [2]), serverId: 2, profileId: 8, rootFolder: "/other", tags: [6] }]
        settings[0] = { ...settings[0], apiKey: "different" }
        settings.push({ id: 2, apiKey: "k", activeProfileId: 7, activeDirectory: "/tv", enableSeasonFolders: true })
        expect(await season(2)).toMatchObject({ approval_state: "sent_to_sonarr", request_id: "jellyseerr:4" })
        expect(toSonarr()[0][1]).toMatchObject({ qualityProfileId: 8, rootFolderPath: "/other", tags: [6] })
        expect(sent).toHaveLength(1)
      })

      it("leaves a season alone that only Jellyfin has", async () => {
        series.pop()
        jellyfinItems = [{ Id: "j7", Name: "Tin Compass", Type: "Series", ProviderIds: { Tmdb: "700" }, Path: "/x.mkv", ParentIndexNumber: 2, IndexNumber: 1 }]
        for (const [status, state, requests] of [[5, 5, []], [4, 5, []], [4, 7, []], [4, 3, [request(4, [2])]]] as const) {
          Object.assign(info, { status, seasons: states([2, state]), requests })
          expect(await season(2)).toMatchObject({ approval_state: "already_available", shelf_state: "on_shelf_total_unknown", note: `Season 2 is on the shelf, and Sonarr doesn't list its episodes, so whether all of it is here isn't known. ${none}` })
        }
        expect(sent).toEqual([])
      })

      it("goes by Sonarr's seasons too when Jellyseerr numbers the show another way", async () => {
        series.pop()
        lookedUp = [1, 2, 3, 4]
        // Sonarr's show has no season 4 to turn on: what was requested is still said to be, and not to be coming.
        expect(await season(4)).toMatchObject({ approval_state: "approved", request_id: "jellyseerr:12", note: expect.stringContaining("don't say it is coming") })
        expect(posts()).toHaveLength(1)
        expect(await season(9)).toMatchObject({ resolved: false, human_action_reason: "Nothing was requested. There is no season 9 of Tin Compass, only 0, 1, 2, 3 and 4." })
        info = undefined // nobody has requested any of it
        expect(await season(4)).toMatchObject({ approval_state: "approved" })
        lookedUp = null
        expect(await season(4)).toMatchObject({ resolved: false, human_action_reason: "Nothing was requested. Jellyseerr lists no season 4 of Tin Compass, and Sonarr couldn't be asked." })
        expect(posts()).toHaveLength(2)
      })

      it("leaves a season alone that Sonarr is already getting", async () => {
        info.requests = []
        info.seasons = states([2, 3])
        watching(2)
        queue = [{ id: 1, seriesId: 70, episodeId: 201 }, { id: 2, seriesId: 70, episodeId: 202 }]
        expect(await season(2)).toMatchObject({ request_id: null, approval_state: "already_in_sonarr", jellyseerr_status: null, seasons_requested: [], note: `What is missing of season 2 is in Sonarr's downloads already: 0 of its 2 aired episodes are on the shelf, and 2 are in the downloads. ${none}` })
        episodes = of(2, [false, false], "2099-02-03")
        expect(await season(2)).toMatchObject({ approval_state: "already_in_sonarr", note: `Sonarr is already set to get season 2 as it airs. ${none}` })
        info.requests = [request(4, [2])]
        expect(await season(2)).toMatchObject({ approval_state: "already_requested", note: `Sonarr is already set to get season 2 as it airs. ${none}` })
        episodes = []
        expect(await season(2)).toMatchObject({ season_asked: "Sonarr lists no episodes for season 2 of Tin Compass.", note: `Sonarr is already set to get season 2, and lists no episodes for it yet. ${none}` })
        episodes = [...of(2, [true, true]), { ...of(2, [false], "2099-02-03")[0], id: 203, episodeNumber: 3 }]
        expect(await season(2)).toMatchObject({ approval_state: "already_available", note: `Season 2 is already here as far as it has aired, and the rest comes as it airs. ${none}` })
        expect(sent).toEqual([])
      })

      it("searches for a season that is on in Sonarr when nothing is getting it", async () => {
        const cases: [string, () => void][] = [
          ["came, then was deleted", () => { info.requests = [request(3, [2], 5)]; info.seasons = states([2, 7]) }],
          ["came and was deleted while another season is still to come", () => { info.requests = [request(3, [[2, 5], 3])] }],
          ["episodes turned off", () => { info.requests = [request(3, [2])]; episodes = episodes.map((e) => ({ ...e, monitored: false })) }],
          ["nobody requested it", () => { info.requests = [] }],
          ["one of its episodes is downloading", () => { info.requests = []; queue = [{ id: 1, seriesId: 70, episodeId: 201 }] }],
        ]
        for (const [name, setUp] of cases) {
          info.seasons = []
          queue = []
          episodes = of(2, [false, false])
          watching(2)
          sent = []
          setUp()
          expect(await season(2), name).toMatchObject({ approval_state: "sent_to_sonarr", note: `Season 2 is turned on in Sonarr. 0 of its 2 aired episodes are on the shelf, ${queue.length ? "1 is in the downloads, and 1 is" : "and 2 are"} being searched for now.` })
          expect(toSonarr().slice(1), name).toEqual([["/episode/monitor", { episodeIds: [201, 202], monitored: true }], ["/command", queue.length ? { name: "EpisodeSearch", episodeIds: [202] } : { name: "SeasonSearch", seriesId: 70, seasonNumber: 2 }]])
          expect(posts(), name).toEqual([])
        }
        searchDown = true
        expect(await season(2)).toMatchObject({ approval_state: "sent_to_sonarr", note: expect.stringMatching(/^Season 2 is turned on in Sonarr\. 0 of its 2 aired episodes are on the shelf, 1 is in the downloads, but the search for the other 1 didn't start: .*503.* media_search_now starts one\.$/u) })
      })

      // Jellyseerr leaves a show at "available" when a new season comes out, and a request for one then never ends there. It also takes none for
      // a season it holds to be here or on its way, though the files are gone or the season was turned off since.
      it("turns the season on in Sonarr when Jellyseerr takes no request for it and nothing is looking for it", async () => {
        const cases: [string, () => void][] = [
          ["a new season of an available show", () => { info.status = 5; info.requests = [request(3, [1], 5)] }],
          ["an available show with no requests, turned off in Sonarr", () => { info.status = 5; info.requests = []; shown.monitored = false }],
          ["files deleted since", () => { info.seasons = states([2, 5]) }],
          ["one file, and nobody looking", () => { info.seasons = states([2, 4]); episodes = of(2, [true, false]) }],
          ["requested, then turned off", () => { info.requests = [request(3, [2])] }],
          ["the request never got through", () => { info.requests = [request(3, [2], 4)] }],
        ]
        for (const [name, setUp] of cases) {
          episodes = of(2, [false, false])
          sent = []
          setUp()
          expect(await season(2), name).toMatchObject({ resolved: true, approval_state: "sent_to_sonarr", seasons_requested: [2], sonarr_id: 70, note: `Season 2 is turned on in Sonarr. ${episodes[0].hasFile ? "1 of its 2 aired episodes is on the shelf, and 1 is" : "0 of its 2 aired episodes are on the shelf, and 2 are"} being searched for now.` })
          expect(posts(), name).toEqual([])
          expect(toSonarr(), name).toEqual([
            ["/series/70", { ...shown, monitored: true, seasons: shown.seasons.map((s: any) => (s.seasonNumber === 2 ? { ...s, monitored: true } : s)) }],
            ["/episode/monitor", { episodeIds: [201, 202], monitored: true }],
            ["/command", episodes[0].hasFile ? { name: "EpisodeSearch", episodeIds: [202] } : { name: "SeasonSearch", seriesId: 70, seasonNumber: 2 }],
          ])
        }
      })

      it("changes nothing in Sonarr when the show there is another one", async () => {
        Object.assign(shown, { tmdbId: 1234, tvdbId: 5678, title: "Copper Lane" })
        info.status = 5
        expect(await season(2)).toMatchObject({ resolved: false, reason: "nothing_to_request", human_action_reason: expect.stringContaining("it isn't in Sonarr, so season 2 couldn't be asked for") })
        sonarrDown = true
        expect(await season(2)).toMatchObject({ resolved: false, shelf_state: "unknown_library_unreadable", human_action_reason: expect.stringContaining("Sonarr couldn't be asked whether season 2 is here") })
        expect(sent).toEqual([])
      })

      it("takes the specials to Sonarr only when Jellyseerr takes requests for them", async () => {
        specials = false
        for (const status of [4, 5]) {
          info.status = status
          expect(await season(0)).toMatchObject({ resolved: false, reason: "nothing_to_request", human_action_reason: "Nothing was requested. Jellyseerr is set to take no requests for specials. media_monitor turns season 0 on in Sonarr." })
        }
        series.pop()
        expect(await season(0)).toMatchObject({ human_action_reason: "Nothing was requested. Jellyseerr is set to take no requests for specials." })
        expect(sent).toEqual([])
        series.push(shown)
        specials = true
        episodes = [...of(0, [false]), { id: 9, seasonNumber: 0, episodeNumber: 2, hasFile: false }]
        expect(await season(0)).toMatchObject({ approval_state: "sent_to_sonarr" })
        // An old episode without a date isn't one to wait for.
        sent = []
        episodes[0].hasFile = true
        expect(await season(0)).toMatchObject({ approval_state: "already_available", note: `Season 0 is already here. ${none}` })
        expect(sent).toEqual([])
      })

      it("switches nothing on when nobody can say whether the season is here", async () => {
        info.status = 5
        episodesDown = true
        for (const down of [false, true]) {
          sonarrDown = down
          expect(await season(2)).toMatchObject({ resolved: false, shelf_state: "unknown_library_unreadable", human_action_reason: "Nothing was requested. Sonarr couldn't be asked whether season 2 is here, and has to answer before it can be requested." })
        }
        expect(await season(4)).toMatchObject({ resolved: false, human_action_reason: "Nothing was requested. Jellyseerr lists no season 4 of Tin Compass, and Sonarr couldn't be asked." })
        jellyfinItems = [{ Id: "j7", Name: "Tin Compass", Type: "Series", ProviderIds: { Tmdb: "700" }, Path: "/x.mkv", ParentIndexNumber: 2, IndexNumber: 1 }]
        expect(await season(2)).toMatchObject({ approval_state: "already_available", shelf_state: "on_shelf_total_unknown", note: `Season 2 is on the shelf, and Sonarr couldn't be asked, so whether all of it is here isn't known. ${none}` })
        expect(sent).toEqual([])
      })

      it("gets another season though Jellyseerr once requested one by itself", async () => {
        autoRequested = true
        expect(await season(2)).toMatchObject({ approval_state: "approved", request_id: "jellyseerr:12" })
        expect(posts()).toEqual([{ mediaType: "tv", mediaId: 700, seasons: [2], is4k: false }, { mediaType: "tv", mediaId: 700, seasons: [2] }])
        detailDown = true
        await expect(season(2)).rejects.toThrow("409")
      })

      it("asks for one season at a time when the title names several, and never requests them all", async () => {
        info.requests = []
        for (const title of ["Tin Compass seasons 2 and 3", "Tin Compass seasons 1-3", "Tin Compass season 2 and season 3", "Tin Compass seasons two and three", "Tin Compass new season", "Tin Compass series 2 and 3", "Tin Compass Series 1-3"]) {
          expect(await compass({ tmdb_id: 700, title }), title).toMatchObject({ resolved: false, reason: "which_season", tmdb_id: 700, next: expect.stringContaining("once for each season") })
        }
        expect(sent).toEqual([])
        expect(await compass({ tmdb_id: 700, title: "Tin Compass seasons 2 and 3", season_number: 2 })).toMatchObject({ approval_state: "approved", seasons_requested: [2] })
        for (const title of ["Tin Compass, season 2", "Tin Compass: season 2", "Tin Compass - season 2", "Tin Compass (season 2)"]) {
          expect(await compass({ tmdb_id: 700, title }), title).toMatchObject({ seasons_requested: [2] })
        }
        expect(await compass({ title: "Tin Compass all seasons" })).toMatchObject({ approval_state: "approved" })
        expect(posts().at(-1)).toEqual({ mediaType: "tv", mediaId: 700, seasons: "all", is4k: false })
        name = "The Tin Seasons" // the word is in its own name
        expect(await compass({ title: "Tin Seasons" })).toMatchObject({ approval_state: "approved", title: "The Tin Seasons" })
        expect(posts().at(-1)).toMatchObject({ seasons: "all" })
        expect(await compass({ tmdb_id: 700, title: "Tin Seasons season 2" })).toMatchObject({ seasons_requested: [2] })
      })

      it("requests nothing for a season the show doesn't have", async () => {
        for (const status of [4, 5]) for (const requests of [[request(3, [1])], []]) {
          Object.assign(info, { status, requests })
          expect(await season(9)).toMatchObject({ resolved: false, reason: "nothing_to_request", human_action_reason: "Nothing was requested. There is no season 9 of Tin Compass, only 0, 1, 2 and 3." })
        }
        for (const season_number of [1.5, -1, "two"]) await expect(compass({ season_number })).rejects.toThrow("is a whole number")
        // Announced, and Sonarr hasn't heard of it.
        shown.seasons.pop()
        episodes = []
        info.status = 4
        expect(await season(3)).toMatchObject({ approval_state: "approved", note: "Submitted. Sonarr doesn't list this season yet, so nothing is being looked for." })
        info.status = 5
        sent = []
        expect(await season(3)).toMatchObject({ resolved: false, human_action_reason: expect.stringContaining("Sonarr doesn't list this season yet") })
        expect(sent).toEqual([])
        // It lists the season, and none of its episodes.
        shown.seasons.push({ seasonNumber: 3, monitored: false })
        expect(await season(3)).toMatchObject({ approval_state: "sent_to_sonarr", note: "Season 3 is turned on in Sonarr, which lists no episodes for it yet." })
        info.status = 4
        expect(await season(3)).toMatchObject({ approval_state: "approved", note: "Submitted. Sonarr lists no episodes for it yet, so nothing is being looked for." })
        detailDown = true
        sent = []
        expect(await season(9)).toMatchObject({ resolved: false, human_action_reason: "Nothing was requested. Sonarr lists no season 9 of Tin Compass, and Jellyseerr couldn't be asked." })
        expect(sent).toEqual([])
      })

      it("says a season was declined only when nothing came of asking again", async () => {
        info.requests = [request(3, [2], 3)]
        expect(await season(2)).toMatchObject({ approval_state: "already_requested", jellyseerr_status: "declined", request_id: "jellyseerr:3", note: `A request for season 2 was turned down. ${none}` })
        expect(sent).toEqual([])
        info.requests = [request(3, [2]), request(4, [2], 3)]
        watching(2)
        expect(await season(2)).toMatchObject({ jellyseerr_status: "approved", request_id: "jellyseerr:3" })
        info.requests = [request(3, [2], 8)]
        expect(await season(2)).toMatchObject({ jellyseerr_status: "unknown_status_8", request_id: "jellyseerr:3" })
        watching()
        info.requests = [request(3, [2], 3), request(4, [2], 5)] // it came, and was deleted
        info.seasons = states([2, 7])
        expect(await season(2)).toMatchObject({ approval_state: "approved", request_id: "jellyseerr:12" })
      })

      it("requests again a season that came and was deleted, and passes over a request for 4K", async () => {
        info.seasons = states([2, 7])
        for (const requests of [[request(3, [2], 5)], [{ ...request(4, [2]), is4k: true }]]) {
          info.requests = requests
          expect(await season(2)).toMatchObject({ approval_state: "approved", request_id: "jellyseerr:12" })
        }
        info.requests = [request(3, [[2, 5], 3])] // its other season is still to come, so Jellyseerr takes no request
        expect(await season(2)).toMatchObject({ approval_state: "sent_to_sonarr", request_id: null })
        expect(posts()).toHaveLength(2)
      })

      it("files no second request when what was requested can't be read", async () => {
        detailDown = true
        info.requests = [request(3, [2])]
        expect(await season(2)).toMatchObject({ resolved: false, reason: "nothing_to_request" })
        expect(posts()).toHaveLength(1)
      })

      it("says when a season hasn't aired instead of saying it is being hunted", async () => {
        episodes = of(2, [false, false], "2099-02-03")
        expect(await season(2)).toMatchObject({ approval_state: "approved", season_asked: "None of season 2 of Tin Compass (2021) has aired yet: it starts on 2099-02-03.", note: "Submitted. It is fetched as it airs." })
        info.status = 5
        expect(await season(2)).toMatchObject({ approval_state: "sent_to_sonarr", note: "Season 2 is turned on in Sonarr, and is fetched as it airs." })
        expect(toSonarr().map(([path]) => path)).not.toContain("/command")
        episodes = of(2, [false], null)
        expect(await season(2)).toMatchObject({ season_asked: "None of season 2 of Tin Compass (2021) has aired yet, and Sonarr has no air date for it." })
      })

      it("doesn't call a season partly here when nobody can say how many episodes there are", async () => {
        sonarrDown = true
        info.requests = [request(3, [2])]
        expect(await season(2)).toMatchObject({ approval_state: "already_requested", shelf_state: "unknown_library_unreadable", note: `Season 2 is already requested, and Sonarr couldn't be asked how far it is. ${none}` })
        jellyfinItems = [{ Id: "j7", Name: "Tin Compass", Type: "Series", ProviderIds: { Tmdb: "700" }, Path: "/x.mkv", ParentIndexNumber: 2, IndexNumber: 1 }]
        expect(await season(2)).toMatchObject({ approval_state: "already_available", request_id: "jellyseerr:3", shelf_state: "on_shelf_total_unknown", season_asked: "Season 2 of Tin Compass (2021): 1 on the shelf. How many there are isn't known." })
      })

      it("says which seasons were asked for, and which have episodes missing, when the whole show is asked for", async () => {
        shown.statistics = { episodeFileCount: 3 }
        const some = "Some of it is on the shelf, with episodes missing from seasons 2 and 3."
        expect(await compass()).toMatchObject({ approval_state: "already_requested", request_id: "jellyseerr:3", seasons_requested: [1], seasons_not_requested: [2, 3], seasons_missing_episodes: [2, 3],
          note: `${some} No request is for seasons 2 and 3. season_number requests one season.` })
        info.requests = [request(3, [1], 5), request(4, [2], 3)]
        expect(await compass()).toMatchObject({ seasons_requested: [1], seasons_not_requested: [3], seasons_declined: [2],
          note: `${some} A request was turned down for season 2. No request is for season 3. season_number requests one season.` })
        info.requests = [request(3, [1, 2, 3])]
        expect(await compass()).toMatchObject({ seasons_not_requested: [], note: `${some} season_number requests one season.` })
        jellyfinItems = [{ Id: "j7", Name: "Tin Compass", Type: "Series", ProviderIds: { Tmdb: "700" }, Path: "/x.mkv", ParentIndexNumber: 3, IndexNumber: 2 }]
        expect(await compass()).toMatchObject({ seasons_missing_episodes: [2] })
        episodes = [...of(1, [true, true]), ...of(2, [true]), ...of(3, [false], "2099-01-01"), ...of(0, [false])]
        const complete = await compass()
        expect(complete).toMatchObject({ note: "Already on the shelf." })
        expect(complete).not.toHaveProperty("seasons_missing_episodes")
        episodesDown = true
        expect(await compass()).toMatchObject({ note: "It's on the shelf, and Sonarr couldn't be asked whether all of it is." })
        expect(sent).toEqual([])
      })

      it("doesn't call a whole show here because Jellyseerr does", async () => {
        info = { status: 5, tvdbId: 7000, requests: [] }
        const answer = await compass()
        expect(answer).toMatchObject({ approval_state: "already_available", seasons_missing_episodes: [2, 3], note: "Jellyseerr lists it as on the shelf, but episodes are missing from seasons 2 and 3. season_number requests one season." })
        expect(answer).not.toHaveProperty("seasons_requested")
        series.pop()
        expect(await compass()).toMatchObject({ note: "Jellyseerr lists it as on the shelf, and Sonarr doesn't have the show." })
        info = { status: 4, tvdbId: 7000, requests: [{ id: 3, status: 2 }] }
        expect(await compass()).not.toHaveProperty("seasons_requested")
        expect(sent).toEqual([])
        info.requests = []
        info.seasons = states([1, 5], [2, 4], [3, 3])
        expect(await compass()).toMatchObject({ resolved: true, request_id: null, approval_state: "nothing_to_request", note: "Jellyseerr made no request: No seasons available to request. media_request_status says how much of it is here." })
      })
    })

    it("uses the film detail for id-only requests and asks when its name or year cannot be verified", async () => {
      const base = (globalThis as any).fetch
      let detail: any = { title: "Glass Orchard (UK)", releaseDate: "2020-04-01", mediaInfo: { requests: [] } }
      let status = 200
      const posts: any[] = []
      vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
        if (url === "http://seerr/api/v1/movie/43") return status === 200 ? json(detail) : { ok: false, status, text: async () => "unavailable" }
        if (url === "http://seerr/api/v1/tv/43") return { ok: false, status: 500, text: async () => "Unable to retrieve" }
        if (url === "http://seerr/api/v1/request" && init.method === "POST") {
          posts.push(JSON.parse(init.body))
          return json({ id: 11, status: 2, media: {} })
        }
        return base(url, init)
      })

      expect(await mod.mediaRequest({ tmdb_id: 43 })).toMatchObject({ resolved: true, title: "Glass Orchard (UK)", year: 2020 })
      expect(await mod.mediaRequest({ tmdb_id: 43, title: "glass orchard (uk)" })).toMatchObject({ resolved: true, title: "Glass Orchard (UK)" })
      expect(await mod.mediaRequest({ tmdb_id: 43, title: "Glass Orchard" })).toMatchObject({ resolved: false, reason: "which_title" })
      detail = { title: "Glass Orchard" }
      expect(await mod.mediaRequest({ tmdb_id: 43, title: "Glass Orchard 2020" })).toMatchObject({ resolved: false, reason: "which_title", year: null })
      status = 503
      await expect(mod.mediaRequest({ tmdb_id: 43, title: "Glass Orchard" })).rejects.toThrow()
      expect(posts).toEqual(Array(2).fill({ mediaType: "movie", mediaId: 43 }))
    })

    it("requests a title by its original name, and a show by its id without a kind", async () => {
      const base = (globalThis as any).fetch
      const details: any = {
        "/movie/44": { title: "Paper Lantern", originalTitle: "La Linterna de Papel", releaseDate: "2011-01-01" },
        "/tv/44": { name: "Tin Harbour", originalName: "錫の港", firstAirDate: "2017-01-01" },
        "/movie/45": { title: "Cedar Uncle 2", originalTitle: "Кедр 2", releaseDate: "2014-01-01" },
        "/movie/46": { title: "Клён 2", originalTitle: "Клён 2", releaseDate: "2014-01-01" },
      }
      const posts: any[] = []
      vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
        const detail = details[url.replace("http://seerr/api/v1", "")]
        if (detail) return json(detail)
        if (url === "http://seerr/api/v1/request" && init.method === "POST") {
          posts.push(JSON.parse(init.body))
          return json({ id: 12, status: 2, media: {} })
        }
        return base(url, init)
      })

      const film = { resolved: true, title: "Paper Lantern", kind: "movie" }
      const show = { resolved: true, title: "Tin Harbour", kind: "series" }
      expect(await mod.mediaRequest({ tmdb_id: 44, kind: "movie", title: "La Linterna de Papel" })).toMatchObject(film)
      expect(await mod.mediaRequest({ tmdb_id: 44, kind: "series", title: "錫の港" })).toMatchObject(show)
      expect(await mod.mediaRequest({ tmdb_id: 44, title: "Paper Lantern" })).toMatchObject(film)
      expect(await mod.mediaRequest({ tmdb_id: 44, title: "Tin Harbour" })).toMatchObject(show)
      expect(await mod.mediaRequest({ tmdb_id: 44, title: "Season 2" })).toMatchObject(show)
      expect(await mod.mediaRequest({ tmdb_id: 44, kind: "series", title: "錫の港 Season 2" })).toMatchObject(show)
      for (const title of ["Кедр 2", "Кедр 2 (2014)"]) expect(await mod.mediaRequest({ tmdb_id: 45, kind: "movie", title })).toMatchObject({ resolved: true, title: "Cedar Uncle 2" })
      expect(await mod.mediaRequest({ tmdb_id: 46, kind: "movie", title: "Клен 2" })).toMatchObject({ resolved: true, title: "Клён 2" })
      expect(posts.map((p) => p.mediaType)).toEqual(["movie", "tv", "movie", "tv", "tv", "tv", "movie", "movie", "movie"])

      for (const a of [{ title: "La Linterna de Papel 1999" }, { title: "Copper Lane" }, { title: "Tin Harbour", kind: "movie" }]) {
        expect(await mod.mediaRequest({ tmdb_id: 44, ...a })).toMatchObject({ resolved: false, reason: "which_title", title: "Paper Lantern" })
      }
      for (const title of ["Ветер 2", "Старый Кедр 2", "Кедр 2 (2009)"]) {
        expect(await mod.mediaRequest({ tmdb_id: 45, kind: "movie", title })).toMatchObject({ resolved: false, reason: "which_title", title: "Cedar Uncle 2" })
      }
      expect(await mod.mediaRequest({ tmdb_id: 46, kind: "movie", title: "Ветер 2" })).toMatchObject({ resolved: false, reason: "which_title" })
      expect(posts).toHaveLength(9)
    })

    it("asks which when a number alone is both a film's and a show's, and finds a show by its number", async () => {
      const base = (globalThis as any).fetch
      const details: any = {
        "/movie/47": { title: "Pewter Gate", releaseDate: "1975-01-01" },
        "/tv/47": { name: "Copper Lane", firstAirDate: "2008-01-01" },
        "/tv/48": { name: "Tin Harbour", firstAirDate: "2017-01-01" },
        "/movie/49": { title: "Brass Heron", releaseDate: "2015-01-01" },
      }
      let showStatus = 500 // what Jellyseerr says for a number TMDB doesn't have
      const posts: any[] = []
      vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
        const page = url.replace("http://seerr/api/v1", ""), ofShow = page.startsWith("/tv")
        if (/^\/(?:movie|tv)\/4[789]$/u.test(page)) return details[page] && !(ofShow && showStatus === 503) ? json(details[page]) : { ok: false, status: ofShow ? showStatus : 500, text: async () => "Unable to retrieve" }
        if (url === "http://seerr/api/v1/request" && init.method === "POST") {
          posts.push(JSON.parse(init.body))
          return json({ id: 13, status: 2, media: {} })
        }
        return base(url, init)
      })

      const candidates = [{ title: "Pewter Gate", year: 1975, kind: "movie", tmdb_id: 47 }, { title: "Copper Lane", year: 2008, kind: "series", tmdb_id: 47 }]
      for (const a of [{}, { title: "  " }, { year: 1950 }]) {
        expect(await mod.mediaRequest({ tmdb_id: 47, ...a })).toMatchObject({ resolved: false, reason: "which_title", candidates,
          human_action_reason: expect.stringContaining('the film "Pewter Gate" (1975) and for the show "Copper Lane" (2008)') })
      }
      expect(await mod.mediaRequest({ tmdb_id: 48, title: "Copper Lane" })).toMatchObject({ resolved: false, reason: "which_title", title: "Tin Harbour", kind: "series" })
      expect(await mod.mediaRequest({ tmdb_id: 49, season_number: 2 })).toMatchObject({ resolved: false, reason: "title_unavailable" })
      expect(await mod.mediaRequest({ tmdb_id: 49, title: "Season 2" })).toMatchObject({ resolved: false, reason: "which_title", title: "Brass Heron" })
      showStatus = 503
      await expect(mod.mediaRequest({ tmdb_id: 47 })).rejects.toThrow()
      showStatus = 500
      expect(posts).toEqual([])

      const film = { resolved: true, title: "Pewter Gate", kind: "movie" }, show = { resolved: true, title: "Copper Lane", kind: "series" }
      expect(await mod.mediaRequest({ tmdb_id: 47, year: 1975 })).toMatchObject(film)
      expect(await mod.mediaRequest({ tmdb_id: 47, year: 2008 })).toMatchObject(show)
      expect(await mod.mediaRequest({ tmdb_id: 47, kind: "movie" })).toMatchObject(film)
      expect(await mod.mediaRequest({ tmdb_id: 47, kind: "series" })).toMatchObject(show)
      expect(await mod.mediaRequest({ tmdb_id: 48 })).toMatchObject({ resolved: true, title: "Tin Harbour", kind: "series" })
      expect(await mod.mediaRequest({ tmdb_id: 49 })).toMatchObject({ resolved: true, title: "Brass Heron", kind: "movie" })
      expect(posts.map((p) => `${p.mediaType}/${p.mediaId}`)).toEqual(["movie/47", "tv/47", "movie/47", "tv/47", "tv/48", "movie/49"])
    })

    it("asks when the year given isn't the id's, and takes a title's other right names", async () => {
      const base = (globalThis as any).fetch
      let detail: any
      const posts: any[] = []
      vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
        if (/^http:\/\/seerr\/api\/v1\/(tv|movie)\/44$/.test(url)) return json(detail)
        if (url === "http://seerr/api/v1/request" && init.method === "POST") {
          posts.push(JSON.parse(init.body))
          return json({ id: 12, status: 2, media: {} })
        }
        return base(url, init)
      })
      const asks = async (args: any, said: string) => {
        const before = posts.length
        expect(await mod.mediaRequest({ tmdb_id: 44, ...args })).toMatchObject({ resolved: false, reason: "which_title", human_action_reason: `Nothing was requested. ${said} Ask which they mean.` })
        expect(posts).toHaveLength(before)
      }
      const goes = async (args: any, title: string) => {
        const before = posts.length
        expect(await mod.mediaRequest({ tmdb_id: 44, ...args })).toMatchObject({ resolved: true, title })
        expect(posts).toHaveLength(before + 1)
      }

      detail = { title: "Brass Heron", releaseDate: "2015-03-01", originalTitle: "La Garza de Latón" }
      for (const title of ["Brass Heron", undefined]) await asks({ kind: "movie", title, year: 1961 }, 'The id is for "Brass Heron" from 2015, and the year given with it was 1961.')
      for (const year of [2015, 2014]) await goes({ kind: "movie", title: "Brass Heron", year }, "Brass Heron") // years are often one off
      for (const title of ["La Garza de Latón", "la garza de laton (2015)"]) await goes({ kind: "movie", title }, "Brass Heron")
      await asks({ kind: "movie", title: "La Garza de Latón (1961)" }, 'The id is for "Brass Heron", and the title given with it was "La Garza de Latón (1961)".')
      detail = { title: "Brass Heron", originalTitle: "Brass Heron" }
      await goes({ kind: "movie", title: "Brass Heron", year: 2027 }, "Brass Heron") // no date yet
      await asks({ kind: "movie", title: "Brass Heron", year: 1961 }, 'The id is for "Brass Heron", which has no release date, and the year given with it was 1961.')

      // What is left of both in Latin letters is the 2.
      detail = { title: "The Paper Lantern 2", releaseDate: "2003-01-01", originalTitle: "紙灯籠2" }
      await goes({ kind: "movie", title: "紙灯籠2" }, "The Paper Lantern 2")
      for (const title of ["銅鷺2", "2"]) await asks({ kind: "movie", title }, `The id is for "The Paper Lantern 2", and the title given with it was "${title}".`)

      detail = { title: "Ёлки 2", releaseDate: "2011-01-01" }
      await goes({ kind: "movie", title: "Елки 2" }, "Ёлки 2")
      detail = { title: "Hawaiʻi", releaseDate: "2013-01-01" }
      await goes({ kind: "movie", title: "Hawaii" }, "Hawaiʻi")
      detail = { title: "Tarn", releaseDate: "2002-01-01", originalTitle: "鷺", productionCountries: [{ iso_3166_1: "US" }] }
      for (const title of ["Tarn (鷺)", "鷺 (Tarn)", "Tarn 鷺 (2002)", "Tarn US"]) await goes({ kind: "movie", title }, "Tarn")
      for (const title of ["Tarn Us", "TARN US"]) await asks({ kind: "movie", title }, `The id is for "Tarn", and the title given with it was "${title}".`) // "us" is a word here
      await asks({ kind: "movie", title: "Tarn 紙灯籠" }, 'The id is for "Tarn", and the title given with it was "Tarn 紙灯籠".')
      detail = { title: "The Émber and Ash", releaseDate: "2002-01-01", originalTitle: "鷺" }
      await goes({ kind: "movie", title: "Ember & Ash (鷺)" }, "The Émber and Ash")

      detail = { title: "Slate Harbour", releaseDate: "2002-01-01", productionCountries: [{ iso_3166_1: "US" }] }
      await goes({ kind: "movie", title: "Slate Harbour (US)" }, "Slate Harbour")
      detail = { ...detail, productionCountries: [{ iso_3166_1: "US" }, { iso_3166_1: "JP" }] }
      await asks({ kind: "movie", title: "Slate Harbour (JP)" }, 'The id is for "Slate Harbour", and the title given with it was "Slate Harbour (JP)".')

      detail = { name: "Quarry Row", firstAirDate: "2005-01-01", originalName: "Quarry Row", originCountry: ["US"], seasons: [{ seasonNumber: 1, airDate: "2005-01-01" }, { seasonNumber: 2, airDate: "2006-01-01" }, { seasonNumber: 7, airDate: "2010-09-01" }, { seasonNumber: 10, airDate: null }] }
      await goes({ kind: "series", title: "Quarry Row season 7", year: 2010 }, "Quarry Row")
      await goes({ kind: "series", title: "Quarry Row", year: new Date().getFullYear(), season_number: 10 }, "Quarry Row") // not dated yet
      await goes({ kind: "series", title: "Quarry Row", year: 2010, season_number: 7 }, "Quarry Row")
      for (const season_number of [1, undefined]) await asks({ kind: "series", title: "Quarry Row", year: 2010, season_number }, 'The id is for "Quarry Row" from 2005, and the year given with it was 2010.')
      for (const title of ["Quarry Row (US)", "Quarry Row US", "Quarry Row U.S.", "Quarry Row (USA)", "Quarry Row (US) (2005)", "Quarry Row (US) Season 2", "Quarry Row US season 2", "Quarry Row (US) S02E01", "Quarry Row (US) 2x01", "Quarry Row (US), season 2", "Quarry Row (US) second season"]) await goes({ kind: "series", title }, "Quarry Row")
      const before = posts.length
      for (const title of ["Quarry Row (US) latest season", "Quarry Row (US) seasons 1-3"]) expect(await mod.mediaRequest({ tmdb_id: 44, kind: "series", title }), title).toMatchObject({ reason: "which_season" })
      expect(posts).toHaveLength(before)
      for (const title of ["Quarry Row (UK)", "Quarry Row (US) (1999)", "Quarry (US)", "Quarry Row (UK) Season 2"]) await asks({ kind: "series", title }, `The id is for "Quarry Row", and the title given with it was "${title}".`)
      detail = { ...detail, originCountry: ["GB"] }
      await goes({ kind: "series", title: "Quarry Row (UK)" }, "Quarry Row")
      await asks({ kind: "series", title: "Quarry Row (US)" }, 'The id is for "Quarry Row", and the title given with it was "Quarry Row (US)".')

      detail = { title: "Tin Compass: Vol. 1", releaseDate: "2003-01-01" }
      await goes({ kind: "movie", title: "Tin Compass Volume 1" }, "Tin Compass: Vol. 1")
      await asks({ kind: "movie", title: "Tin Compass Volume 2" }, 'The id is for "Tin Compass: Vol. 1", and the title given with it was "Tin Compass Volume 2".')
    })

    it("media_search reports lookup candidates when nothing is in the library", async () => {
      lookups.series = [{ title: "Zebra Show", tvdbId: 3 }]
      const base = (globalThis as any).fetch
      vi.stubGlobal("fetch", async (url: string, init: any) => (url.startsWith("http://seerr") ? json({ results: [] }) : base(url, init)))
      const out = await mod.mediaSearch({ query: "zebra" })
      expect(out.library_matches).toEqual([])
      expect(out.lookup_candidates[0]).toMatchObject({ title: "Zebra Show", not_in_library: true })
    })

    it("media_request_status names library candidates when there is no Jellyseerr request", async () => {
      const base = (globalThis as any).fetch
      vi.stubGlobal("fetch", async (url: string, init: any) => (url.startsWith("http://seerr") ? json({ results: [] }) : base(url, init)))
      const out = await mod.mediaRequestStatus({ title: "kit" })
      expect(out.found).toBe(false)
      expect(out.library_matches.map((c: any) => c.service_id)).toEqual([4, 191])
      expect(out.diagnosis.likely_fix).toContain("library_matches")
    })

    it.each(["series", "movie"])("asks about both kinds when %s is tracked and the other is only in Jellyfin", async (kind) => {
      const tracked = kind === "series"
        ? { id: 70, title: "Paper Lantern", tmdbId: 1001, statistics: { episodeFileCount: 1 } }
        : { id: 71, title: "Glass Orchard", tmdbId: 1001, hasFile: true }
      if (kind === "series") series.push(tracked)
      else movies.push(tracked)
      const other = kind === "series"
        ? { Id: "j1", Name: "Glass Orchard", Type: "Movie", ProviderIds: { Tmdb: "1001" } }
        : { Id: "j2", Name: "Paper Lantern", Type: "Series", ProviderIds: { Tmdb: "1001" } }
      jellyfinItems = [other]
      let requested = false
      const base = (globalThis as any).fetch
      vi.stubGlobal("fetch", async (url: string, init: any) => {
        if (requested && url === `http://seerr/api/v1/${kind === "series" ? "tv" : "movie"}/1001`) return json({
          ...(kind === "series" ? { name: tracked.title } : { title: tracked.title }),
          mediaInfo: { tmdbId: 1001, externalServiceId: tracked.id, requests: [{ id: 8, status: 2 }] },
        })
        if (requested && url === "http://seerr/api/v1/request/8") return json({ id: 8, type: kind === "series" ? "tv" : "movie", media: { tmdbId: 1001, externalServiceId: tracked.id } })
        if (url.startsWith("http://seerr")) return json({ results: [] })
        if (url === "http://sonarr/api/v3/series/70") return json(series.find((item) => item.id === 70))
        if (url.startsWith("http://jellyfin/Items")) {
          const type = new URL(url).searchParams.get("IncludeItemTypes")
          return json({ Items: jellyfinItems.filter((item) => item.Type === type) })
        }
        return base(url, init)
      })
      for (const hasFile of [true, false]) {
        if (kind === "series") tracked.statistics = { episodeFileCount: Number(hasFile) }
        else tracked.hasFile = hasFile
        for (requested of [false, true]) for (const title of [undefined, "Kite"]) {
          const out = await mod.mediaRequestStatus({ tmdb_id: 1001, title })
          expect(out).toMatchObject({ found: false, reason: "which_title", note: expect.stringMatching(/ask which/i) })
          expect(out.library_matches.map((c: any) => [c.kind, c.title]).sort()).toEqual([["movie", "Glass Orchard"], ["series", "Paper Lantern"]])
        }
      }
      requested = false
      // A title that doesn't fit would only confuse the film's answer, and an episode has to stay with the show.
      expect((await mod.mediaRequestStatus({ tmdb_id: 1001 })).note).not.toContain("title for")
      const episode = "latest episode of Paper Lantern"
      for (const title of ["Kite", episode]) {
        const out = await mod.mediaRequestStatus({ tmdb_id: 1001, title })
        expect(out, title).toMatchObject({ reason: "which_title", note: expect.stringContaining('kind "movie" and no title for the film, or kind "series" and the same title for the show') })
      }
      expect((await mod.mediaRequestStatus({ tmdb_id: 1001, kind: "series", title: episode })).episode_asked).toContain("Paper Lantern")
      expect(await mod.mediaRequestStatus({ tmdb_id: 1001, kind })).toMatchObject({ found: true, request: { kind, title: tracked.title } })
      expect(await mod.mediaRequestStatus({ tmdb_id: 1001, title: tracked.title })).toMatchObject({ found: true, request: { kind, title: tracked.title } })
      expect(await mod.mediaRequestStatus({ tmdb_id: 1001, title: other.Name })).toMatchObject({ found: false, reason: "only_in_jellyfin", library_matches: [expect.objectContaining({ title: other.Name })] })
      requested = true
      expect(await mod.mediaRequestStatus({ tmdb_id: 1001, request_id: "jellyseerr:8" })).toMatchObject({ found: true, request: { kind, title: tracked.title } })
      requested = false
      jellyfinItems = []
      expect(await mod.mediaRequestStatus({ tmdb_id: 1001 })).toMatchObject({ found: true, request: { kind, title: tracked.title } })
      if (kind === "series") series = series.filter((item) => item.id !== 70)
      else movies = movies.filter((item) => item.id !== 71)
      jellyfinItems = [other]
      expect(await mod.mediaRequestStatus({ tmdb_id: 1001 })).toMatchObject({ found: false, reason: "only_in_jellyfin", library_matches: [expect.objectContaining({ title: other.Name })] })
    })

    it("a tracked title nobody requested has a status like any other, by its name or its id", async () => {
      const base = (globalThis as any).fetch
      vi.stubGlobal("fetch", async (url: string, init: any) => (url.startsWith("http://seerr") ? json({ results: [] }) : base(url, init)))
      for (const ask of [{ title: "kite" }, { tmdb_id: 211672 }]) expect(await mod.mediaRequestStatus(ask), JSON.stringify(ask)).toMatchObject({ found: true, request: { id: null, title: "Kite", jellyseerr_status: "never_requested" }, search: { monitored: expect.any(Boolean) }, diagnosis: { stuck_stage: expect.any(String) } })
      expect((await mod.mediaRequestStatus({ title: "kite" })).other_library_matches.map((c: any) => c.title)).toEqual(["The Kite Show"])
    })

    // 2026-11-19 on 0.1.0-alpha.1220: "holmes" found the old Sherlock Holmes request, so the answer never saw the tracked
    // Elizabeth Holmes documentary the person meant.
    it("media_request_status found by title also names the other tracked titles that match", async () => {
      movies.push({ id: 555, title: "Sherlock Holmes", year: 2009, tmdbId: 10528, overview: "A detective and his partner." })
      movies.push({ id: 1061, title: "You Can Hear Everything", year: 2026, tmdbId: 1765072,
        overview: "Notorious Silicon Valley founder Elizabeth Holmes invites a film crew to document her every move." })
      const base = (globalThis as any).fetch
      vi.stubGlobal("fetch", async (url: string, init: any) => {
        if (url.startsWith("http://seerr") && url.includes("/search")) return json({ results: [{ id: 10528, mediaType: "movie", mediaInfo: { status: 5 } }] })
        if (url.startsWith("http://seerr") && url.includes("/movie/10528")) return json({ title: "Sherlock Holmes", mediaInfo: { status: 5, externalServiceId: 555, requests: [{ id: 539, status: 2, createdAt: "2025-04-20T18:50:02.000Z" }] } })
        if (url.startsWith("http://seerr")) return json({})
        return base(url, init)
      })
      const out = await mod.mediaRequestStatus({ title: "holmes" })
      expect(out.found).toBe(true)
      expect(out.request.tmdb_id).toBe(10528)
      expect(out.other_library_matches.map((c: any) => [c.service_id, c.match])).toEqual([[1061, "subject"]])
      expect(out.other_library_matches_note).toMatch(/may mean/)
      const byId = await mod.mediaRequestStatus({ tmdb_id: 10528 })
      expect(byId).not.toHaveProperty("other_library_matches")
    })

    it("media_search_now resolves the partial title kite to the series", async () => {
      const base = (globalThis as any).fetch
      vi.stubGlobal("fetch", async (url: string, init: any) => (url.startsWith("http://seerr") ? json({ results: [] }) : base(url, init)))
      const out = await mod.mediaSearchNow({ kind: "series", title: "kite" })
      expect(out).toMatchObject({ service_id: 191, title: "The Kite Show" })
    })
  })
})

describe("media MCP — read-only annotations", () => {
  it("marks exactly the inspection tools read-only, so an orientation hold still lets the Butler look", async () => {
    const mod: any = await import("../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")
    const readOnly = mod.TOOLS.filter((t: any) => t.annotations?.readOnlyHint === true).map((t: any) => t.name).sort()
    expect(readOnly).toEqual(["media_chain_health", "media_episode_numbering", "media_episodes", "media_indexer_search", "media_release_search", "media_request_status", "media_search", "media_watch_history"])
  })

  it("marks the quick ones that delete nothing for the v2 engine's chats, and says so in no other way", async () => {
    const mod: any = await import("../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")
    const inChat = mod.TOOLS.filter((t: any) => t.annotations?.destructiveHint === false)
    expect(inChat.map((t: any) => t.name).sort()).toEqual(["media_monitor", "media_play_or_resolve", "media_request", "media_search_now"])
    // v1 takes a tool without readOnlyHint by its name, so these must not say more than they did.
    expect(inChat.map((t: any) => [t.annotations.openWorldHint, t.annotations.readOnlyHint])).toEqual([[false, undefined], [false, undefined], [false, undefined], [false, false]])
  })
})

describe("media MCP — release numbering tools", () => {
  type Call = { method: string; url: string; body?: any }
  let calls: Call[]
  let mod: any
  let blocklist: any[]
  let manual: any[]
  // What a grab leaves behind, as Sonarr and Radarr do it: a history row for each episode, then a queue row for each.
  let grabHistory: any[]
  let grabQueue: any[]
  let queueShows: boolean
  let historyDown: boolean
  let taken: (guid: string) => void
  const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) })
  const episodes = [14472, 14473, 14474, 14475, 14476].map((id, i) => ({ id, seasonNumber: 2, episodeNumber: i + 1, title: ["Milk Bar Bake Sale", "Roy's Italian Cuisine", "Jessica Largey", "Tartine", "Late Night Burger"][i], airDate: "2020-09-24", hasFile: false, monitored: true, ...(i < 4 ? { sceneSeasonNumber: 4, sceneEpisodeNumber: i + 1 } : {}) }))
  const pack = { guid: "g-s3", indexerId: 5, indexer: "Idx", title: "The Kite Show Season 3 [1080p x265 10bit S85 Joy]", size: 9e9, seeders: 40, age: 100, quality: { quality: { id: 3, name: "WEBDL-1080p" }, revision: { version: 1 } }, languages: [{ id: 1, name: "English" }],
    fullSeason: true, seasonNumber: 3, episodeNumbers: [], mappedEpisodeInfo: [], rejected: true, rejections: ["Unknown Series"], protocol: "torrent" }
  const blocked = { guid: "g-bl", indexerId: 5, title: "The Kite Show S03 1080p NF WEBRip DDP5 1 x264", seeders: 3, fullSeason: true, seasonNumber: 3, rejected: true, rejections: [{ reason: "Release is blocklisted" }],
    mappedEpisodeInfo: [{ id: 1, seasonNumber: 1, episodeNumber: 1, title: "Wrong" }] }

  beforeEach(async () => {
    calls = []
    grabHistory = []
    grabQueue = []
    queueShows = true
    historyDown = false
    taken = (guid) => {
      grabHistory = [{ id: 500 + grabHistory.length, eventType: "grabbed", downloadId: `DL-${guid}`, data: { guid } }, ...grabHistory]
      const rows = guid === "g-s3" ? [101, 102] : [101]
      grabQueue = rows.map((id) => ({ id, seriesId: 191, movieId: 3, downloadId: `dl-${guid}`, title: "x", status: "queued" }))
    }
    blocklist = [{ id: 11, seriesId: 191, sourceTitle: "Bad.S03", episodeIds: [1], date: "2026-10-01" }, { id: 12, seriesId: 5, sourceTitle: "Other" }]
    manual = [{ path: "/dl/Kite.S02E01.mkv", name: "Kite.S02E01", seasonNumber: 2, episodes: [], quality: { quality: { name: "WEBDL-1080p" } }, languages: [{ id: 1, name: "English" }], releaseGroup: "Joy", rejections: [{ reason: "Unknown Series" }] }]
    const dir = mkdtempSync(join(tmpdir(), "media-cred-"))
    const credPath = join(dir, "c.json")
    writeFileSync(credPath, JSON.stringify({ jellyseerr: { url: "http://seerr", apiKey: "k" }, sonarr: { url: "http://sonarr", apiKey: "k" }, radarr: { url: "http://radarr", apiKey: "k" }, prowlarr: { url: "http://prowlarr", apiKey: "k" } }))
    process.env.SANCTUARY_MEDIA_CREDENTIALS = credPath
    process.env.SANCTUARY_MEDIA_STATE = join(dir, "state", "download-progress.json")
    vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
      const method = init.method ?? "GET"
      calls.push({ method, url, body: init.body ? JSON.parse(init.body) : undefined })
      if (url.includes("/api/v3/episode")) return json(episodes)
      if (url.startsWith("http://prowlarr/api/v1/search")) return json([
        { indexer: "1337x", title: "The Kite Show [Season 2] (2020) [WEB DL 1080p]", size: 5.9e9, seeders: 0, age: 1800, protocol: "torrent" },
        { indexer: "Lime", title: "The Kite Show S03 1080p NF WEBRip", seeders: 3, protocol: "torrent" },
        { title: "No seeders field" },
      ])
      if (url.startsWith("http://sonarr/api/v3/release") && method === "GET") return json([pack, blocked, pack])
      if (url.startsWith("http://radarr/api/v3/release") && method === "GET") return json([{ guid: "m1", indexerId: 2, title: "Movie 2020", seeders: 1, rejections: [] }])
      if (url.includes("/api/v3/release") && method === "POST") { taken(JSON.parse(init.body).guid); return json({ approved: false, rejected: false, rejections: null, downloadId: null, ...JSON.parse(init.body) }) }
      if (url.includes("/api/v3/history/")) { if (historyDown) throw new Error("history down"); return json(grabHistory) }
      if (url.includes("/api/v3/queue")) return json({ records: queueShows ? grabQueue : [], totalRecords: queueShows ? grabQueue.length : 0 })
      if (url.includes("/api/v3/blocklist/bulk")) { const ids = JSON.parse(init.body).ids; blocklist = blocklist.filter((b) => !ids.includes(b.id)); return json({}) }
      if (url.includes("/api/v3/blocklist")) return json({ records: blocklist, totalRecords: blocklist.length })
      if (url.includes("/api/v3/manualimport")) return json(manualImportAnswer(url, manual))
      if (url.includes("/api/v3/command")) return json({ id: 7, name: JSON.parse(init.body).name, status: "queued" })
      if (url.endsWith("/api/v3/customformat")) return json([])
      throw new Error(`unexpected ${method} ${url}`)
    })
    vi.resetModules()
    mod = await import("../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")
  })
  afterEach(() => { vi.unstubAllGlobals(); delete process.env.SANCTUARY_MEDIA_CREDENTIALS; delete process.env.SANCTUARY_MEDIA_STATE })

  it("media_episodes lists a season with ids and codes", async () => {
    const out = await mod.mediaEpisodes({ service_id: 191, season_number: 2 })
    expect(calls[0].url).toBe("http://sonarr/api/v3/episode?seriesId=191&seasonNumber=2")
    expect(out.episodes[0]).toEqual({ episode_id: 14472, code: "S02E01", season: 2, episode: 1, title: "Milk Bar Bake Sale", air_date: "2020-09-24", has_file: false, monitored: true, scene_code: "S04E01" })
    expect(out.episodes[4].scene_code).toBeNull()
    expect(out.count).toBe(5)
  })

  it("media_indexer_search finds releases under any name, sorted by seeders, and grabs nothing", async () => {
    const out = await mod.mediaIndexerSearch({ query: "The Kite Show Season 4", limit: 2 })
    expect(calls[0]).toMatchObject({ method: "GET", url: "http://prowlarr/api/v1/search?query=The%20Kite%20Show%20Season%204&type=search&limit=100" })
    expect(out.count).toBe(3)
    expect(out.releases.map((r: any) => r.seeders)).toEqual([3, 0])
    expect(out.releases[1]).toMatchObject({ indexer: "1337x", title: "The Kite Show [Season 2] (2020) [WEB DL 1080p]", size_bytes: 5.9e9, seeders: 0, age_days: 1800, protocol: "torrent" })
    expect(calls.filter((c) => c.method !== "GET")).toHaveLength(0)
    expect((await mod.mediaIndexerSearch({ query: "  " })).result).toBe("query_required")
    // Jellyseerr refuses a raw reserved character, so every query encodes the ones encodeURIComponent leaves alone.
    await mod.mediaIndexerSearch({ query: "SIX: The Musical Live! (Bo's *cut*)" })
    expect(calls.at(-1)!.url).toBe("http://prowlarr/api/v1/search?query=SIX%3A%20The%20Musical%20Live%21%20%28Bo%27s%20%2Acut%2A%29&type=search&limit=100")
    expect((await mod.mediaIndexerSearch({ query: "x", limit: 999 })).releases).toHaveLength(3)
  })

  it("release search returns compact rows with parse, mapping, rejections and blocklist flag", async () => {
    const out = await mod.mediaReleaseSearch({ kind: "series", service_id: 191, season_number: 2 })
    expect(calls[0].url).toBe("http://sonarr/api/v3/release?seriesId=191&seasonNumber=2")
    expect(out.total_found).toBe(2)
    expect(out.releases[0]).toMatchObject({ guid: "g-s3", indexer_id: 5, full_season: true, parsed_season: 3, rejected: true, rejections: ["Unknown Series"], blocklisted: false, quality: "WEBDL-1080p" })
    expect(out.releases[1]).toMatchObject({ guid: "g-bl", blocklisted: true, mapped_episodes: [{ episode_id: 1, code: "S01E01", title: "Wrong" }] })
    const filtered = await mod.mediaReleaseSearch({ kind: "series", service_id: 191, season_number: 2, query: "joy" })
    expect(filtered.releases.map((r: any) => r.guid)).toEqual(["g-s3"])
  })

  it("release search by episode ids and for a movie, and requires a scope", async () => {
    await mod.mediaReleaseSearch({ kind: "series", service_id: 191, episode_ids: [14472, 14473] })
    expect(calls.map((c) => c.url).filter((url) => url.includes("/release"))).toEqual(["http://sonarr/api/v3/release?episodeId=14472", "http://sonarr/api/v3/release?episodeId=14473"])
    const movie = await mod.mediaReleaseSearch({ kind: "movie", service_id: 3 })
    expect(calls.map((c) => c.url)).toContain("http://radarr/api/v3/release?movieId=3")
    expect(movie.releases[0].mapped_movie_id).toBeNull()
    expect(await mod.mediaReleaseSearch({ kind: "series", service_id: 191 })).toEqual({ result: "season_number_or_episode_ids_required" })
    expect(await mod.mediaReleaseSearch({ kind: "tv", service_id: 1 })).toMatchObject({ result: "invalid_kind" })
  })

  it("grabs with an explicit episode override body", async () => {
    await mod.mediaReleaseSearch({ kind: "series", service_id: 191, season_number: 2 })
    const out = await mod.mediaReleaseGrab({ kind: "series", guid: "g-s3", indexer_id: 5, series_id: 191, episode_ids: [14472, 14473, 14474, 14475, 14476], download_client_id: 2 })
    expect(out).toMatchObject({ seeders: 40, waiting_for_seeders: false })
    const post = calls.find((c) => c.method === "POST")!
    expect(post.url).toBe("http://sonarr/api/v3/release")
    // Sonarr v4 throws ArgumentNullException (HTTP 500) on an override without quality and languages.
    expect(post.body).toEqual({ guid: "g-s3", indexerId: 5, seriesId: 191, episodeIds: [14472, 14473, 14474, 14475, 14476], shouldOverride: true,
      quality: pack.quality, languages: pack.languages, downloadClientId: 2 })
    // Two episodes of the pack, so two rows in the queue for the one download.
    expect(out).toMatchObject({ result: "grabbed", download_id: "DL-g-s3", queue_id: 101, queue_ids: [101, 102] })
    expect(out).not.toHaveProperty("response")
    expect(out).not.toHaveProperty("not_shown_yet")
  })

  it("says a grab was only accepted, and guesses nothing, while the queue or the history doesn't show it", async () => {
    const looks = mod.GRAB_LOOK as { forMs: number; everyMs: number }
    Object.assign(looks, { forMs: 12, everyMs: 5 })
    const grab = async () => { await mod.mediaReleaseSearch({ kind: "movie", service_id: 3 }); return mod.mediaReleaseGrab({ kind: "movie", guid: "m1", indexer_id: 2 }) }
    queueShows = false
    expect(await grab()).toMatchObject({ result: "grabbed", download_id: "DL-m1", not_shown_yet: "Radarr took it, and its queue doesn't show it yet. media_queue for this title does within a minute." })
    // The same release grabbed before is an older grab, not this one.
    taken = () => undefined
    const accepted = await grab()
    expect(accepted).toMatchObject({ result: "accepted", not_shown_yet: "Radarr accepted it, and it isn't in the history or the queue yet. media_queue for this title shows it once it is there." })
    expect(accepted).not.toHaveProperty("download_id")
    historyDown = true
    expect(await grab()).toMatchObject({ result: "accepted" })
  })

  it("waits for the queue to catch up", async () => {
    Object.assign(mod.GRAB_LOOK, { forMs: 2_000, everyMs: 5 })
    queueShows = false
    setTimeout(() => { queueShows = true }, 20)
    await mod.mediaReleaseSearch({ kind: "movie", service_id: 3 })
    expect(await mod.mediaReleaseGrab({ kind: "movie", guid: "m1", indexer_id: 2 })).toMatchObject({ result: "grabbed", download_id: "DL-m1", queue_id: 101 })
  })

  it("refuses an override when the search did not report the release's quality", async () => {
    await mod.mediaReleaseSearch({ kind: "series", service_id: 191, season_number: 2 })
    expect(await mod.mediaReleaseGrab({ kind: "series", guid: "g-bl", indexer_id: 5, series_id: 191, episode_ids: [14472] })).toMatchObject({ result: "release_quality_unknown" })
    expect(calls.some((c) => c.method === "POST")).toBe(false)
  })

  it("sends an empty language list when the search reported none", async () => {
    const bare = { ...pack, guid: "g-bare", languages: undefined }
    Object.assign(mod.GRAB_LOOK, { forMs: 0 })
    vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
      const method = init.method ?? "GET"
      calls.push({ method, url, body: init.body ? JSON.parse(init.body) : undefined })
      if (url.includes("/api/v3/episode")) return json(episodes)
      if (method === "GET") return json([bare])
      return json({ ...JSON.parse(init.body), approved: false })
    })
    await mod.mediaReleaseSearch({ kind: "series", service_id: 191, season_number: 2 })
    await mod.mediaReleaseGrab({ kind: "series", guid: "g-bare", indexer_id: 5, series_id: 191, episode_ids: [14472] })
    expect(calls.find((c) => c.method === "POST")!.body).toMatchObject({ quality: pack.quality, languages: [] })
  })

  it("refuses a mismatched season pack without episode_ids, and a foreign episode id", async () => {
    await mod.mediaReleaseSearch({ kind: "series", service_id: 191, season_number: 2 })
    expect(await mod.mediaReleaseGrab({ kind: "series", guid: "g-s3", indexer_id: 5 })).toMatchObject({ result: "season_pack_mismatch", parsed_season: 3, target_season: 2 })
    expect(await mod.mediaReleaseGrab({ kind: "series", guid: "g-s3", indexer_id: 5, season_number: 2 })).toMatchObject({ result: "season_pack_mismatch" })
    expect(await mod.mediaReleaseGrab({ kind: "series", guid: "g-s3", indexer_id: 5, series_id: 191, episode_ids: [1] })).toEqual({ result: "episode_id_not_for_series", foreign_episode_ids: [1] })
    expect(await mod.mediaReleaseGrab({ kind: "series", guid: "nope", indexer_id: 5 })).toMatchObject({ result: "search_first" })
    expect(await mod.mediaReleaseGrab({ kind: "series", guid: "g-s3", indexer_id: 6, series_id: 191, episode_ids: [14472] })).toEqual({ result: "indexer_mismatch", expected_indexer_id: 5 })
    expect(await mod.mediaReleaseGrab({ kind: "series", guid: "g-s3", indexer_id: 5, series_id: 4, episode_ids: [14472] })).toMatchObject({ result: "series_mismatch", searched_series_id: 191 })
    expect(calls.some((c) => c.method === "POST")).toBe(false)
  })

  it("grabs a matching season pack without episode_ids and a movie release plainly", async () => {
    await mod.mediaReleaseSearch({ kind: "series", service_id: 191, season_number: 3 })
    await mod.mediaReleaseGrab({ kind: "series", guid: "g-s3", indexer_id: 5 })
    expect(calls.find((c) => c.method === "POST")!.body).toEqual({ guid: "g-s3", indexerId: 5 })
    await mod.mediaReleaseSearch({ kind: "movie", service_id: 3 })
    await mod.mediaReleaseGrab({ kind: "movie", guid: "m1", indexer_id: 2 })
    expect(calls.filter((c) => c.method === "POST")[1]).toMatchObject({ url: "http://radarr/api/v3/release", body: { guid: "m1", indexerId: 2 } })
  })

  it("expires cached releases and caps per-episode searches", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      await mod.mediaReleaseSearch({ kind: "series", service_id: 191, season_number: 2 })
      vi.setSystemTime(Date.now() + 26 * 60_000)
      expect(await mod.mediaReleaseGrab({ kind: "series", guid: "g-s3", indexer_id: 5, series_id: 191, episode_ids: [14472] })).toMatchObject({ result: "search_first" })
      // a later search prunes the expired rows and caches fresh ones
      await mod.mediaReleaseSearch({ kind: "series", service_id: 191, season_number: 2 })
      expect((await mod.mediaReleaseGrab({ kind: "series", guid: "g-s3", indexer_id: 5, series_id: 191, episode_ids: [14472] })).result).toBe("grabbed")
    } finally { vi.useRealTimers() }
    expect(await mod.mediaReleaseSearch({ kind: "series", service_id: 191, episode_ids: [1, 2, 3, 4, 5, 6, 7] })).toMatchObject({ result: "too_many_episode_ids", max: 6 })
  })

  it("keeps at most 500 cached releases, dropping the oldest", async () => {
    const many = Array.from({ length: 501 }, (_, i) => ({ guid: `r${i}`, indexerId: 1, title: `R${i}`, seeders: 501 - i, rejections: [] }))
    vi.stubGlobal("fetch", async (url: string) => json(url.includes("/history/") ? [] : many))
    await mod.mediaReleaseSearch({ kind: "movie", service_id: 3, limit: 1 })
    expect((await mod.mediaReleaseGrab({ kind: "movie", guid: "r0", indexer_id: 1 })).result).toBe("search_first")
    Object.assign(mod.GRAB_LOOK, { forMs: 0 })
    expect((await mod.mediaReleaseGrab({ kind: "movie", guid: "r500", indexer_id: 1 })).result).toBe("accepted")
  })

  it("flags a blocklist listing cut off at the page limit", async () => {
    vi.stubGlobal("fetch", async () => json({ records: [{ id: 1, seriesId: 191, sourceTitle: "x" }], totalRecords: 1e6 }))
    const out = await mod.mediaBlocklist({ kind: "series", service_id: 191 })
    expect(out.truncated).toBe(true)
    expect(out.count).toBe(20)
  })

  it("warns when an import replaces an episode that already has a file", async () => {
    episodes[0].hasFile = true
    try {
      const out = await mod.mediaManualImport({ mode: "import", service_id: 191, download_id: "DL1", files: [{ path: "/dl/Kite.S02E01.mkv", episode_ids: [14472] }] })
      expect(out.replacing).toEqual([{ episode_id: 14472, code: "S02E01" }])
    } finally { episodes[0].hasFile = false }
  })

  it("refuses a friend's import that would replace a file, before Sonarr is asked, but imports a new episode for them", async () => {
    const files = [{ path: "/dl/Kite.S02E01.mkv", episode_ids: [14472] }]
    episodes[0].hasFile = true
    try {
      const out = await mod.mediaManualImport({ mode: "import", service_id: 191, download_id: "DL1", files, caller_rung: "friend" })
      expect(out).toEqual({ result: "family_only", tool: "media_manual_import", argument: "files", replacing: [{ episode_id: 14472, code: "S02E01" }] })
      expect(calls.some((c) => c.url.endsWith("/command"))).toBe(false)
      expect((await mod.mediaManualImport({ mode: "import", service_id: 191, download_id: "DL1", files, caller_rung: "family" })).replacing).toHaveLength(1)
    } finally { episodes[0].hasFile = false }
    expect(await mod.mediaManualImport({ mode: "import", service_id: 191, download_id: "DL1", files, caller_rung: "friend" })).toMatchObject({ mode: "import" })
  })

  it("lists the item's blocklist and removes only its own entries", async () => {
    const list = await mod.mediaBlocklist({ kind: "series", service_id: 191 })
    expect(list.entries).toEqual([{ blocklist_id: 11, title: "Bad.S03", date: "2026-10-01", indexer: null, quality: null, episode_ids: [1], message: null }])
    expect(await mod.mediaBlocklist({ kind: "series", service_id: 191, remove_ids: [11, 12] })).toMatchObject({ result: "blocklist_id_not_for_item", foreign_blocklist_ids: [12] })
    expect(calls.some((c) => c.method === "DELETE")).toBe(false)
    const out = await mod.mediaBlocklist({ kind: "series", service_id: 191, remove_ids: [11] })
    expect(calls.find((c) => c.method === "DELETE")).toMatchObject({ url: "http://sonarr/api/v3/blocklist/bulk", body: { ids: [11] } })
    expect(out).toMatchObject({ result: "removed", removed: [11], count: 0 })
  })

  it("previews a download and imports files mapped by title", async () => {
    const preview = await mod.mediaManualImport({ service_id: 191, download_id: "DL1" })
    expect(calls[0].url).toBe("http://sonarr/api/v3/manualimport?downloadId=DL1&filterExistingFiles=false")
    expect(preview.files[0]).toMatchObject({ path: "/dl/Kite.S02E01.mkv", parsed_season: 2, mapped_episodes: [], rejections: ["Unknown Series"] })
    const out = await mod.mediaManualImport({ mode: "import", service_id: 191, download_id: "DL1", files: [{ path: "/dl/Kite.S02E01.mkv", episode_ids: [14472] }] })
    expect(calls.find((c) => c.url.endsWith("/command"))!.body).toEqual({ name: "ManualImport", importMode: "auto", files: [{ path: "/dl/Kite.S02E01.mkv", seriesId: 191, episodeIds: [14472],
      quality: manual[0].quality, languages: manual[0].languages, releaseGroup: "Joy", indexerFlags: 0, releaseType: "unknown", downloadId: "DL1" }] })
    expect(out.replacing).toBeUndefined()
    expect(out).toMatchObject({ mode: "import", command: { id: 7, name: "ManualImport" } })
  })

  it("shows a stuck download's own file, never the copy on the shelf, and imports it over that copy", async () => {
    // The stand-in answers as Sonarr 4 does (#78): asked with a seriesId, it lists the shelf.
    expect(manualImportAnswer("http://sonarr/api/v3/manualimport?downloadId=DL1&seriesId=191", manual)).toEqual([SHELF_FILE])
    manual = [{ ...manual[0], path: "/data/complete/Kite.S02E01.mkv", series: { id: 191, title: "The Kite Show" }, episodes: [{ id: 14472, seasonNumber: 2, episodeNumber: 1, title: "Milk Bar" }], rejections: [{ reason: "Not an upgrade for existing episode file(s)" }] }]
    const preview = await mod.mediaManualImport({ service_id: 191, download_id: "dl1" })
    expect(preview.files).toMatchObject([{ path: "/data/complete/Kite.S02E01.mkv", mapped_episodes: [{ episode_id: 14472 }], rejections: ["Not an upgrade for existing episode file(s)"] }])
    episodes[0].hasFile = true
    try {
      expect(await mod.mediaManualImport({ mode: "import", service_id: 191, download_id: "DL1", files: [{ path: "/data/complete/Kite.S02E01.mkv", episode_ids: [14472] }] }))
        .toMatchObject({ mode: "import", replacing: [{ episode_id: 14472 }] })
    } finally { episodes[0].hasFile = false }
  })

  it("keeps another show's files out, and says whose download it is", async () => {
    const other = { ...manual[0], path: "/dl/Other.mkv", series: { id: 5, title: "Other Show" } }
    manual.push(other)
    expect((await mod.mediaManualImport({ service_id: 191, download_id: "DL1" })).files.map((f: any) => f.path)).toEqual(["/dl/Kite.S02E01.mkv"])
    expect(await mod.mediaManualImport({ mode: "import", service_id: 191, download_id: "DL1", files: [{ path: "/dl/Other.mkv", episode_ids: [14472] }] })).toMatchObject({ result: "path_not_in_preview" })
    manual = [other, { ...other, path: "/dl/Other2.mkv", series: { id: 5 } }]
    expect(await mod.mediaManualImport({ service_id: 191, download_id: "DL1" })).toEqual({ result: "download_for_other_series", series_id: 191, download_id: "DL1", belongs_to: [{ service_id: 5, title: null }] })
    manual = [SHELF_FILE]
    expect(await mod.mediaManualImport({ service_id: 191, download_id: "DL1" })).toMatchObject({ result: "no_files_in_download" })
    vi.stubGlobal("fetch", async () => json(null))
    expect(await mod.mediaManualImport({ service_id: 191, download_id: "DL1" })).toMatchObject({ result: "no_files_in_download" })
  })

  it("refuses to import a path outside the preview, a foreign episode, or missing episodes", async () => {
    expect(await mod.mediaManualImport({ mode: "import", service_id: 191, download_id: "DL1", files: [{ path: "/etc/passwd", episode_ids: [14472] }] })).toMatchObject({ result: "path_not_in_preview", paths: ["/etc/passwd"] })
    expect(await mod.mediaManualImport({ mode: "import", service_id: 191, download_id: "DL1", files: [{ path: "/dl/Kite.S02E01.mkv", episode_ids: [99] }] })).toMatchObject({ result: "episode_id_not_for_series", foreign_episode_ids: [99] })
    expect(await mod.mediaManualImport({ mode: "import", service_id: 191, download_id: "DL1", files: [{ path: "/dl/Kite.S02E01.mkv", episode_ids: [] }] })).toMatchObject({ result: "episode_ids_required" })
    expect(await mod.mediaManualImport({ mode: "import", service_id: 191, download_id: "DL1" })).toEqual({ result: "files_required" })
    expect(await mod.mediaManualImport({ service_id: 191 })).toEqual({ result: "download_id_required" })
    expect(await mod.mediaManualImport({ mode: "import", service_id: 191, download_id: "DL1", files: [null] })).toEqual({ result: "files_required" })
    const dup = { path: "/dl/Kite.S02E01.mkv", episode_ids: [14472] }
    expect(await mod.mediaManualImport({ mode: "import", service_id: 191, download_id: "DL1", files: [dup, dup] })).toEqual({ result: "duplicate_path" })
    manual.push({ ...manual[0], path: "/dl/Kite.S02E02.mkv", indexerFlags: 8, releaseType: "seasonPack" })
    expect(await mod.mediaManualImport({ mode: "import", service_id: 191, download_id: "DL1", files: [dup, { path: "/dl/Kite.S02E02.mkv", episode_ids: [14472] }] })).toEqual({ result: "episode_id_on_two_files" })
    expect(calls.some((c) => c.url.endsWith("/command"))).toBe(false)
  })
})

describe("media MCP — media_fill_missing", () => {
  type Call = { method: string; url: string; body?: any }
  const now = Date.parse("2026-10-05T08:00:00Z")
  const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) })
  const s1Titles = ["Seth Rogen", "Pizzana", "Guerrilla Tacos", "Hog Island", "Skywalker Ranch", "Extra Helpings with Babish and Dave"]
  const s2Titles = ["Milk Bar Bake Sale", "Roy's Italian Cuisine", "Jessica Largey", "Tartine", "Late Night Burger"]
  const q = { quality: { id: 3, name: "WEBDL-1080p" }, revision: { version: 1 } }
  const langs = [{ id: 1, name: "English" }]
  let calls: Call[]
  let episodes: any[]
  let queue: any[]
  let history: any[]
  let releases: Record<string, any[]>
  let prowlarrRows: any[]
  let manual: any[]
  let commands: any[]
  let mod: any
  let fail: ((method: string, url: string) => boolean) | null
  let blocklist: any[]
  let downloadIds: Record<string, string>
  let torrentLink: ((url: string) => Response) | null
  let grabLimit: number | null
  let commandEnd: string | null
  let marks: number

  const rel = (guid: string, title: string, seeders: number, over: Record<string, unknown> = {}) => ({ guid, indexerId: 5, indexer: "Lime", title, size: 5e9, seeders, quality: q, languages: langs, rejections: [], mappedEpisodeInfo: [], ...over })
  const mappedHave = [9, 10, 11, 12, 13, 14].map((n) => ({ id: 14451 + n, seasonNumber: 1, episodeNumber: n }))
  const packRow = (id: number, episodeId: number, over: Record<string, unknown> = {}) => ({ id, seriesId: 191, episodeId, title: "The Kite Show [Season 2] (2020) [WEB-DL 1080p]", status: "downloading", trackedDownloadState: "downloading",
    size: 5914587502, sizeleft: 1426063360, timeleft: "00:00:00", added: "2026-10-03T02:10:43Z", downloadId: "743E301E", ...over })
  // Asking Sonarr to look at its downloads again changes nothing, so it isn't counted.
  const posts = () => calls.filter((c) => c.method !== "GET" && c.body?.name !== "RefreshMonitoredDownloads")
  const markFailed = (downloadId: string, title: string) => {
    const at = Math.max(0, ...history.filter((h) => String(h.downloadId).toUpperCase() === String(downloadId).toUpperCase()).map((h) => Date.parse(h.date)))
    history = [...history, { id: 97_000 + history.length, eventType: "downloadFailed", downloadId, date: new Date(at + 1).toISOString(), sourceTitle: title, data: { message: "Manually marked as failed" } }]
    if (!blocklist.some((b) => b.sourceTitle === title)) blocklist = [...blocklist, { id: 500 + blocklist.length, seriesId: 191, sourceTitle: title }]
  }

  beforeEach(async () => {
    calls = []
    commands = []
    marks = 0
    fail = null
    episodes = [
      ...s1Titles.map((title, i) => ({ id: 14460 + i, seasonNumber: 1, episodeNumber: 9 + i, title, airDate: "2019-09-13", airDateUtc: "2019-09-13T07:00:00Z", hasFile: true, monitored: true })),
      ...s2Titles.map((title, i) => ({ id: 14472 + i, seasonNumber: 2, episodeNumber: i + 1, title, airDate: "2020-09-24", airDateUtc: "2020-09-24T07:00:00Z", hasFile: false, monitored: true })),
      { id: 1, seasonNumber: 0, episodeNumber: 1, title: "Special", airDate: "2020-01-01", hasFile: false, monitored: true },
      { id: 2, seasonNumber: 3, episodeNumber: 1, title: "Future Episode", airDate: "2027-01-01", airDateUtc: "2027-01-01T00:00:00Z", hasFile: false, monitored: true },
    ]
    queue = []
    history = []
    manual = []
    blocklist = []
    downloadIds = {}
    torrentLink = null
    grabLimit = null
    commandEnd = null
    prowlarrRows = [{ title: "Vegas Kite Prizefight S01E03", seeders: 13, indexer: "Lime" }, { title: "The Kite Show [Season 2] (2020) [WEB DL 1080p]", seeders: 0, indexer: "LimeTorrents" }, { title: "The Kite Show S02 1080p WEB X264 STARZ", seeders: 3, indexer: "Lime" }]
    releases = {
      "seasonNumber=2": [
        rel("g-starz", "The Kite Show S02 1080p WEB X264 STARZ[rartv]", 3, { fullSeason: true, seasonNumber: 2, mappedEpisodeInfo: mappedHave }),
        rel("g-2019", "The Kite Show (2019) Season 01 S01 (1080p NF WEBRip x265 HEVC 10bit AAC 5.1 Joy)", 9, { fullSeason: true, seasonNumber: 1 }),
        rel("g-vegas", "Vegas Kite Prizefight S01E03 Its All About the Show", 13, { rejections: ["Unknown Series"] }),
        rel("g-480", "The Kite Show S02E02 WEB X264 STARZ", 4, { rejections: ["WEBDL-480p is not wanted in profile"], mappedEpisodeInfo: [mappedHave[1]] }),
        rel("g-bl", "The Kite Show S02E05 1080p HEVC x265 MeGusta", 5, { rejections: [{ reason: "Release is blocklisted" }], mappedEpisodeInfo: [mappedHave[4]] }),
        rel("g-2020", "The Kite Show [Season 2] (2020) [WEB DL 1080p]", 4, { fullSeason: true, seasonNumber: 2, mappedEpisodeInfo: mappedHave, rejections: ["Wrong season"] }),
      ],
    }
    const dir = mkdtempSync(join(tmpdir(), "media-cred-"))
    const credPath = join(dir, "c.json")
    writeFileSync(credPath, JSON.stringify({ jellyseerr: { url: "http://seerr", apiKey: "k" }, sonarr: { url: "http://sonarr", apiKey: "k" }, radarr: { url: "http://radarr", apiKey: "k" }, prowlarr: { url: "http://prowlarr", apiKey: "k" } }))
    process.env.SANCTUARY_MEDIA_CREDENTIALS = credPath
    process.env.SANCTUARY_MEDIA_STATE = join(dir, "state", "download-progress.json")
    vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
      const method = init.method ?? "GET"
      const body = init.body ? JSON.parse(init.body) : undefined
      calls.push({ method, url, body })
      const query = url.split("?")[1] ?? ""
      if (fail && fail(method, url)) return { ok: false, status: 500, json: async () => ({}), text: async () => "boom" }
      if (url.startsWith("http://sonarr/api/v3/series/191")) return json({ id: 191, title: "The Kite Show", year: 2019 })
      if (url.startsWith("http://sonarr/api/v3/series")) return json([{ id: 191, title: "The Kite Show", tvdbId: 1, tmdbId: 2, year: 2019 }])
      if (url.startsWith("http://sonarr/api/v3/episode")) {
        const season = /seasonNumber=(\d+)/.exec(query)?.[1]
        return json(season === undefined ? episodes : episodes.filter((e) => e.seasonNumber === Number(season)))
      }
      if (url.startsWith("http://sonarr/api/v3/queue/") && method === "DELETE") {
        const id = Number(url.split("/queue/")[1]!.split("?")[0]), row = queue.find((x) => x.id === id)
        queue = queue.filter((r) => r.downloadId !== row?.downloadId)
        if (row && query.includes("blocklist=true")) markFailed(row.downloadId, row.title)
        return json({})
      }
      if (url.startsWith("http://sonarr/api/v3/queue")) return json({ records: queue, totalRecords: queue.length })
      if (url.startsWith("http://sonarr/api/v3/history/series")) return json(history)
      if (url.startsWith("http://sonarr/api/v3/blocklist/bulk") && method === "DELETE") { blocklist = blocklist.filter((b) => !body.ids.includes(b.id)); return json({}) }
      if (url.startsWith("http://sonarr/api/v3/blocklist")) return json({ records: blocklist, totalRecords: blocklist.length })
      if (url.startsWith("http://sonarr/api/v3/release") && method === "GET") {
        const key = Object.keys(releases).find((k) => query.includes(k))
        return json(key ? releases[key] : [])
      }
      if (url.startsWith("http://sonarr/api/v3/release") && method === "POST") { history = [...history, ...(body.episodeIds ?? []).map((episodeId: number, n: number) => ({ id: 90_000 + history.length + n, eventType: "grabbed", episodeId, date: new Date().toISOString(), sourceTitle: Object.values(releases).flat().find((r) => r.guid === body.guid)?.title ?? "", downloadId: downloadIds[body.guid] ?? `DL-${body.guid}`, data: { guid: body.guid } }))]; return json({ approved: false, downloadId: null, ...body }) }
      if (url.startsWith("http://sonarr/api/v3/manualimport")) return json(manualImportAnswer(url, manual))
      if (url === "http://sonarr/api/v3/command/42") return json({ id: 42, status: commandEnd ?? "started" })
      if (url === "http://sonarr/api/v3/config/downloadclient") return json({ id: 1, autoRedownloadFailed: false })
      if (url.startsWith("http://sonarr/api/v3/history/failed/")) {
        const grab = history.find((h) => h.id === Number(url.split("/").at(-1)))
        blocklist = [...blocklist, { id: 500 + marks++, seriesId: 191, sourceTitle: grab.sourceTitle }]
        return json({})
      }
      if (url.startsWith("http://sonarr/api/v3/command") && method === "GET") return json(commands)
      if (url.startsWith("http://sonarr/api/v3/command")) return json({ id: 42, name: body.name, status: "queued" })
      if (url.startsWith("http://prowlarr/api/v1/search")) return json(prowlarrRows)
      if (url === "http://prowlarr/api/v1/indexer/5") return json({ id: 5, fields: [{ name: "baseSettings.grabLimit", ...(grabLimit === null ? {} : { value: grabLimit }) }, { name: "baseSettings.limitsUnit", value: 0 }] })
      if (torrentLink && url.startsWith("http://prowlarr/5/download?")) return torrentLink(url)
      if (url.endsWith("/api/v3/customformat")) return json([])
      throw new Error(`unexpected ${method} ${url}`)
    })
    vi.resetModules()
    mod = await import("../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")
    // Its queue never shows a grab, so a grab looks once instead of waiting.
    Object.assign(mod.GRAB_LOOK, { forMs: 0 })
  })
  afterEach(() => { vi.unstubAllGlobals(); delete process.env.SANCTUARY_MEDIA_CREDENTIALS; delete process.env.SANCTUARY_MEDIA_STATE })

  describe("a season numbered two ways", () => {
    const folder = "/tv/Harbor Kids/Season 05/"
    const titles: Record<number, string> = { 1: "Early Tide", 2: "Waiting", 3: "The Long Pier", 4: "Fog", 7: "Boat Lesson", 20: "Picture Day", 26: "No Pay", 27: "Lanterns", 28: "Black Sand", 29: "The Ferry" }
    let files: any[], listing: string[]
    // `listing` is what lies in the season's folder, with the names of folders in front of what they hold.
    const listed = (path: string) => {
      const inside = listing.map((n) => (n.startsWith("../") ? `/tv/Harbor Kids/${n.slice(3)}` : folder + n)).filter((n) => n.startsWith(path)).map((n) => n.slice(path.length))
      return { files: inside.filter((n) => n && !n.includes("/")).map((name) => ({ name })), directories: [...new Set(inside.filter((n) => n.includes("/")).map((n) => n.split("/")[0]))].map((name) => ({ name })) }
    }
    const put = (id: number, name: string, numbers: number[]) => {
      files.push({ id, seriesId: 191, seasonNumber: 5, relativePath: `Season 05/${name}`, path: folder + name, quality: q, languages: langs, releaseGroup: "Joy", indexerFlags: 0 })
      listing.push(name)
      for (const e of episodes) if (numbers.includes(e.episodeNumber)) Object.assign(e, { hasFile: true, episodeFileId: id })
    }
    const at = (n: number) => episodes.find((e) => e.episodeNumber === n)
    const fill = () => mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
    const codes = (rows: any[]) => rows.map((r) => r.code)
    const commandsSent = () => posts().filter((c) => c.url.endsWith("/command")).map((c) => c.body)
    const renumber = (over: Record<string, unknown> = {}) => mod.mediaManualImport({ mode: "import", service_id: 191, file_ids: [503, 527], owner_words: "yes, put them right", ...over })

    beforeEach(() => {
      files = []
      listing = []
      releases = {}
      prowlarrRows = []
      commandEnd = "completed"
      episodes = Object.entries(titles).map(([n, title]) => ({ id: 5000 + Number(n), seriesId: 191, seasonNumber: 5, episodeNumber: Number(n), title, airDate: "2020-09-24", airDateUtc: "2020-09-24T07:00:00Z", hasFile: false, episodeFileId: 0, monitored: true }))
      put(503, "Harbor.Kids.S05E03.Early.Tide.and.Waiting.and.Fog.1080p.WEB-DL.mkv", [3])
      put(527, "Harbor Kids - S05E27-E29 - Picture Day and No Pay and Lanterns [1080p].mkv", [27, 28, 29])
      put(507, "Harbor.Kids.S05E07.1080p.mkv", [7])
      const base = (globalThis as any).fetch
      vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
        if (url.startsWith("http://sonarr/api/v3/episodefile")) return json(files)
        // Without the slash at the end Sonarr lists the folder above.
        if (url.startsWith("http://sonarr/api/v3/filesystem")) return json(listed(new URL(url).searchParams.get("path")!))
        const show = { id: 191, title: "Harbor Kids", path: "/tv/Harbor Kids", year: 2016, seasons: [{ seasonNumber: 5, monitored: true }] }
        if (url.startsWith("http://sonarr/api/v3/series")) return json(url.includes("/series/191") ? show : [show])
        if (url.endsWith("/command") && init.method === "POST" && JSON.parse(init.body).name === "ManualImport") {
          for (const [n, f] of JSON.parse(init.body).files.entries()) {
            const old = files.find((x) => x.path === f.path)
            for (const e of episodes) if (e.episodeFileId === old.id) Object.assign(e, { hasFile: false, episodeFileId: 0 })
            old.id = 900 + n
            for (const e of episodes) if (f.episodeIds.includes(e.id)) Object.assign(e, { hasFile: true, episodeFileId: old.id })
          }
        }
        return base(url, init)
      })
    })

    it("fetches nothing for episodes a file holds under another number, and says which file", async () => {
      releases = { "seasonNumber=5": [1, 2, 4, 20, 26].map((n) => rel(`g-${n}`, `Harbor Kids S05E${String(n).padStart(2, "0")} ${titles[n]} 1080p`, 9, { seasonNumber: 5, episodeNumbers: [n], mappedEpisodeInfo: [{ id: 5000 + n }] })) }
      const out = await fill()
      expect(posts()).toEqual([])
      expect(codes(out.on_shelf_under_other_number)).toEqual(["S05E01", "S05E02", "S05E04", "S05E20", "S05E26"])
      expect(out.summary).toContain('S05E01 "Early Tide"')
      expect(out.summary).toContain("Harbor.Kids.S05E03.Early.Tide")
    })

    it("takes a copy for a missing episode by its title, not by its number", async () => {
      episodes.push({ ...at(1), id: 5010, episodeNumber: 10, title: "Kelp Garden" })
      const numbered = rel("g-number", "Harbor Kids S05E10 1080p", 50, { seasonNumber: 5, episodeNumbers: [10], mappedEpisodeInfo: [{ id: 5010 }] })
      releases = { "seasonNumber=5": [numbered] }
      const none = await fill()
      expect(posts()).toEqual([])
      expect(none.rejected_releases).toMatchObject([{ reason: "only_a_number_in_a_season_numbered_two_ways" }])
      expect(none.summary).toContain("carry only a number")
      releases = { "seasonNumber=5": [numbered, rel("g-title", "Harbor Kids S05E12 Kelp Garden 1080p", 2, { seasonNumber: 5, episodeNumbers: [12] })] }
      await fill()
      expect(posts().map((c) => c.body.guid)).toEqual(["g-title"])
    })

    it("keeps Sonarr's own search, which goes by number, out of that season", async () => {
      episodes.push({ ...at(1), id: 6001, seasonNumber: 6, episodeNumber: 1, title: "New Boat" })
      const out = await mod.mediaSearchNow({ kind: "series", service_id: 191 })
      expect(commandsSent()).toEqual([{ name: "SeasonSearch", seriesId: 191, seasonNumber: 6 }])
      expect(out.not_searched).toMatchObject({ seasons: [5] })
      const one = await mod.mediaMonitor({ service_id: 191, season_numbers: [5], monitored: true, search: true })
      expect(one.searched).toEqual([])
      expect(one.not_searched).toMatchObject([{ seasons: [5] }])
    })

    it("lists the files under the wrong number and what can't be told, and changes nothing", async () => {
      listing.push("Harbor.Kids.S05E03.Early.Tide.and.Waiting.and.Fog.1080p.WEB-DL.en.srt")
      const out = await mod.mediaEpisodeNumbering({ service_id: 191, season_number: 5 })
      expect(out.wrong_number.map((f: any) => [f.file_id, codes(f.sonarr_says), codes(f.name_says), f.can_be_put_right])).toEqual([
        [503, ["S05E03"], ["S05E01", "S05E02", "S05E04"], true], [527, ["S05E27", "S05E28", "S05E29"], ["S05E20", "S05E26", "S05E27"], true]])
      expect(out.wrong_number[0].side_files).toEqual(["Harbor.Kids.S05E03.Early.Tide.and.Waiting.and.Fog.1080p.WEB-DL.en.srt"])
      expect(out.only_a_number.map((f: any) => f.file_id)).toEqual([507])
      expect(codes(out.would_have_no_file)).toEqual(["S05E03", "S05E28", "S05E29"])
      expect(posts()).toEqual([])
    })

    it("puts them right on a yes, whole, and then knows they are right", async () => {
      for (const over of [{ owner_words: undefined }, { caller_rung: "friend" }, { mode: "preview" }]) await renumber(over)
      expect(posts()).toEqual([])
      const out = await renumber()
      expect(commandsSent()[0].files.map((f: any) => [f.path, f.episodeIds, f.releaseType])).toEqual([[files[0].path, [5001, 5002, 5004], "multiEpisode"], [files[1].path, [5020, 5026, 5027], "multiEpisode"]])
      expect(out).toMatchObject({ result: "numbers_put_right", still_under_wrong_number: 0 })
      expect(codes(out.have_no_file_now)).toEqual(["S05E03", "S05E28", "S05E29"])
      const after = await mod.mediaEpisodeNumbering({ service_id: 191 })
      expect(after.wrong_number).toEqual([])
      expect(after.seasons_numbered_two_ways).toEqual([5])
    })

    it("asks before subtitles would go, also when they can't be listed", async () => {
      listing.push("Harbor.Kids.S05E03.Early.Tide.and.Waiting.and.Fog.1080p.WEB-DL.en.srt")
      expect(await renumber()).toMatchObject({ result: "side_files_would_go", side_files: [expect.stringContaining(".en.srt")] })
      listing = []
      expect((await renumber()).result).toBe("side_files_would_go")
      expect(posts()).toEqual([])
      expect((await renumber({ side_files_may_go: true })).result).toBe("numbers_put_right")
    })

    it("guesses nothing: a name it can't read whole, or an episode two files claim, stays as it is", async () => {
      put(508, "Harbor Kids S05E28 Early Tide and Something Else 1080p.mkv", [28])
      const out = await mod.mediaEpisodeNumbering({ service_id: 191 })
      expect(out.wrong_number.filter((f: any) => f.can_be_put_right).map((f: any) => f.file_id)).toEqual([527])
      expect((await renumber()).result).toBe("cannot_tell")
      expect(posts()).toEqual([])
    })

    it("reads a title only where it stands by itself", () => {
      const read = (name: string) => mod.compareNumbering({ seriesTitle: "Harbor Kids", episodes, files: [{ id: 503, path: `/x/${name}`, relativePath: name }] }).rows[0].named
      expect(read("Harbor Kids S05E03 Lanterns Burning Out 1080p.mkv")).toEqual([])
      expect(read("Harbor Kids S05E03 Lanterns 1080p NF WEB-DL.mkv")).toEqual([5027])
      expect(read("Harbor.Kids.S05E03.Early.Tide.Waiting.Fog.1080p.mkv")).toEqual([5001, 5002, 5004])
      expect(read("Harbor Kids S05E03 Long Pier 1080p.mkv")).toEqual([5003])
    })

    it("counts subtitles Sonarr knows by their number, and those without one", async () => {
      listing.push("Harbor.Kids.S05E03.en.srt", "Subs/Harbor Kids 5x28.srt", "Subs/Harbor.Kids.S05E07/2_English.srt", "commentary.srt", "folder.jpg")
      listing.push("../Subs/Harbor Kids Season 5 Episode 3.srt", "../Season 06/Harbor.Kids.S06E03.srt", "../Season 06/03.srt", "../Season 07/")
      const out = await renumber()
      expect(out.result).toBe("side_files_would_go")
      expect([...out.side_files].sort()).toEqual(["/tv/Harbor Kids/Subs/Harbor Kids Season 5 Episode 3.srt", "Harbor.Kids.S05E03.en.srt", "Subs/Harbor Kids 5x28.srt", "commentary.srt"])
      expect(posts()).toEqual([])
    })

    it.each([
      ["Of Fire and Ice", "Ice", "Harbor.Kids.S05E28.Fire.and.Ice.1080p.mkv"],
      ["Mr. Smith and Jones", "Jones", "Harbor.Kids.S05E28.Mister.Smith.and.Jones.1080p.mkv"],
      ["Rise and Fall", "Fall", "Harbor.Kids.S05E28.Rise.&.The.Fall.1080p.mkv"],
      ["The Opening", "Ice", "Harbor.Kids.S05E28.Fire.and.Ice.1080p.mkv"],
      ["Early Tide", "Max", "Harbor.Kids.S05E28.Early.Tide.MAX.WEB-DL.1080p.mkv"],
      ["Early Tide", "The Web", "Harbor.Kids.S05E28.Web.1080p.mkv"],
      ["Early Tide", "The German", "Harbor.Kids.S05E28.German.1080p.mkv"],
    ])("still fetches an episode whose title is only a piece of %s's file name, or a release word (%s)", async (own, other, name) => {
      at(1)!.title = "First Light"
      at(28)!.title = own
      at(20)!.title = other
      files = []
      for (const e of episodes) Object.assign(e, { hasFile: e.episodeNumber !== 20, episodeFileId: 0 })
      put(528, name, [28])
      releases = { "seasonNumber=5": [rel("g-20", `Harbor Kids S05E20 ${other} 1080p`, 9, { seasonNumber: 5, episodeNumbers: [20], mappedEpisodeInfo: [{ id: 5020 }] })] }
      const out = await fill()
      expect(out.on_shelf_under_other_number).toBeUndefined()
      expect(posts().map((c) => c.body.guid)).toEqual(["g-20"])
      expect((await mod.mediaEpisodeNumbering({ service_id: 191 })).wrong_number).toEqual([])
    })

    it.each([
      ["a piece of a longer title beside one that stands out", "Early Tide and Fog and Shadows", [5001], [5004]],
      ["the file's own title in another spelling, and a second one", "Black Sands and Fog", [5028, 5004], undefined],
      ["a title with a number in words", "Two Kites and Something Else", [5010], undefined],
      ["the file's own title in another spelling, and more that isn't known", "Black Sands and Fog and Go", [5028], [5004]],
      ["the file's own title in another spelling, and much more that isn't known", "Black Sands and Early Tide and Something Else", [], [5001]],
      ["a title that is a piece of a longer one of that season", "Red Kites and Shadow", [], [5011]],
    ])("tells what counts in a name read only in part: %s", (_, text, named, maybe) => {
      episodes.push({ ...at(1), id: 5010, episodeNumber: 10, title: "Two Kites" }, { ...at(1), id: 5011, episodeNumber: 11, title: "Red Kites" }, { ...at(1), id: 5012, episodeNumber: 12, title: "Red Kites and Shadows" })
      const name = `Harbor Kids - S05E28 - ${text}.mkv`
      const { rows } = mod.compareNumbering({ seriesTitle: "Harbor Kids", episodes: episodes.map((e) => ({ ...e, episodeFileId: e.id === 5028 ? 508 : 0 })), files: [{ id: 508, path: `/x/${name}`, relativePath: name }] })
      expect(rows[0]).toMatchObject({ named, wrong: named.some((id) => id !== 5028), complete: false })
      expect(rows[0].maybe).toEqual(maybe)
    })

    it.each([
      ["two titles of its own in another spelling", [3, 4], "S05E03-E04 - Lantern Light and Paper Boat and Rain", { 1: "Harbor", 2: "Rain", 3: "Lantern Lights", 4: "Paper Boats" }, 2],
      ["a title that a longer one of that season starts with", [3], "S05E03 - Lantern Light and Fog", { 1: "Harbor", 2: "Early Tide", 3: "Lantern Lights", 4: "Fog", 5: "Fog & Shadow" }, 4],
    ])("knows the other episode in a file when the rest of its name is %s", (_, own, text, titles, other) => {
      const season = Object.entries(titles).map(([n, title]) => ({ id: Number(n), seasonNumber: 5, episodeNumber: Number(n), title, episodeFileId: own.includes(Number(n)) ? 508 : 0 }))
      const name = `Harbor Kids - ${text}.mkv`
      const { held } = mod.compareNumbering({ seriesTitle: "Harbor Kids", episodes: season, files: [{ id: 508, path: `/x/${name}`, relativePath: name }] })
      expect([...held.keys()]).toEqual([other])
    })

    it("shows a name it can read only in part without calling it wrong", async () => {
      put(508, "Harbor Kids S05E28 Fire and Fog 1080p.mkv", [28])
      const out = await mod.mediaEpisodeNumbering({ service_id: 191 })
      expect(out.wrong_number.map((f: any) => f.file_id)).toEqual([503, 527])
      expect(out.read_only_in_part).toMatchObject([{ file_id: 508, name_may_say: [{ code: "S05E04" }] }])
      expect(out.summary).toContain("only in part")
    })

    it("takes a copy when its number and a short title agree", async () => {
      episodes.push({ ...at(1), id: 5010, episodeNumber: 10, title: "Picnic" })
      releases = { "seasonNumber=5": [rel("g-short", "Harbor Kids S05E10 Picnic 1080p", 2, { seasonNumber: 5, episodeNumbers: [10], mappedEpisodeInfo: [{ id: 5010 }] })] }
      await fill()
      expect(posts().map((c) => c.body.guid)).toEqual(["g-short"])
    })

    it("fetches nothing, and keeps what it knew, while the import history can't be read", async () => {
      await mod.mediaEpisodeNumbering({ service_id: 191 })
      const saved = () => readFileSync(join(dirname(process.env.SANCTUARY_MEDIA_STATE!), "shelf-numbering.json"), "utf8")
      const before = saved()
      files[0].path = `${folder}Harbor Kids - S05E03 - The Long Pier.mkv`
      files[0].relativePath = "Season 05/Harbor Kids - S05E03 - The Long Pier.mkv"
      const base = (globalThis as any).fetch
      vi.stubGlobal("fetch", async (url: string, init: any = {}) => (url.includes("/history/series") ? { ok: false, status: 500, json: async () => ({}), text: async () => "" } : base(url, init)))
      await expect(fill()).rejects.toThrow()
      expect(posts()).toEqual([])
      expect(saved()).toBe(before)
    })

    it("goes by the name a file came with, not the one Sonarr gave it", async () => {
      files[0].path = `${folder}Harbor Kids - S05E03 - The Long Pier.mkv`
      files[0].relativePath = "Season 05/Harbor Kids - S05E03 - The Long Pier.mkv"
      history = [{ id: 1, eventType: "downloadFolderImported", episodeId: 5003, date: "2026-06-01T00:00:00Z", data: { fileId: "503", droppedPath: "/dl/Harbor.Kids.S05E03.Early.Tide.and.Waiting.and.Fog.mkv" } }]
      const out = await mod.mediaEpisodeNumbering({ service_id: 191 })
      expect(out.wrong_number[0]).toMatchObject({ file_id: 503, came_as: "Harbor.Kids.S05E03.Early.Tide.and.Waiting.and.Fog.mkv" })
    })
  })

  // Live 2026-10-05: the only copy of the 2020 pack was deleted and blocklisted by mistake.
  const blockThePack = () => {
    releases["seasonNumber=2"] = releases["seasonNumber=2"].map((r: any) => (r.guid === "g-2020" ? { ...r, seeders: 0, rejections: [{ reason: "Release is blocklisted" }] } : r))
    blocklist = [{ id: 77, seriesId: 191, sourceTitle: "The Kite Show [Season 2] (2020) [WEB-DL 1080p]", episodeIds: [14472, 14473, 14474, 14475, 14476] }, { id: 78, seriesId: 191, sourceTitle: "The Kite Show S02E05 1080p HEVC x265 MeGusta" }]
  }
  const s2 = ["S02E01", "S02E02", "S02E03", "S02E04", "S02E05"]

  describe("a torrent that failed before", () => {
    afterEach(() => { delete process.env.SANCTUARY_MEDIA_AUDIT })
    beforeEach(() => {
      episodes = episodes.filter((e) => e.id === 14472)
      history = [
        { id: 1, eventType: "grabbed", episodeId: 14472, downloadId: "HASH-A", date: "2026-06-01T00:00:00Z", sourceTitle: "The Kite Show S02E01 Old" },
        { id: 2, eventType: "downloadFailed", episodeId: 14472, downloadId: "hash-a", date: "2026-06-02T00:00:00Z", sourceTitle: "The Kite Show S02E01 Old", data: { message: "No files found" } },
      ]
      releases = { "seasonNumber=2": [
        rel("first", "The Kite Show S02E01 First 1080p", 10, { seasonNumber: 2, episodeNumbers: [1], mappedEpisodeInfo: [{ id: 14472 }] }),
        rel("second", "The Kite Show S02E01 Second 1080p", 5, { seasonNumber: 2, episodeNumbers: [1], mappedEpisodeInfo: [{ id: 14472 }] }),
      ] }
      downloadIds = { first: "HASH-A", second: "HASH-B" }
    })

    it("looks for another copy immediately when a recent grab has failed", async () => {
      history[0].date = new Date(now - 120_000).toISOString()
      history[1].date = new Date(now - 60_000).toISOString()
      releases["seasonNumber=2"][0].infoHash = "HASH-A"
      const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
      expect(posts().map((c) => c.body?.guid)).toEqual(["second"])
      expect(out.in_flight).toEqual([expect.objectContaining({ download_id: "HASH-B" })])
      expect(out.rejected_releases).toContainEqual(expect.objectContaining({ reason: "same_torrent_failed_before" }))
    })

    it("counts a later grab of a previously failed torrent as in progress", async () => {
      history[0].date = new Date(now - 180_000).toISOString()
      history[1].date = new Date(now - 120_000).toISOString()
      history.unshift({ ...history[0], id: 3, date: new Date(now - 60_000).toISOString() })
      const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
      expect(posts()).toEqual([])
      expect(out.in_flight).toEqual([expect.objectContaining({ download_id: "HASH-A", state: "just_grabbed" })])
    })

    it("goes by the newest grab and failure, whatever order the history lists them in", async () => {
      history = [
        { ...history[0], date: new Date(now - 240_000).toISOString() },
        { ...history[1], date: new Date(now - 180_000).toISOString() },
        { ...history[0], id: 3, date: new Date(now - 120_000).toISOString() },
        { ...history[1], id: 4, date: new Date(now - 120_000).toISOString() },
      ]
      releases["seasonNumber=2"].shift()
      const failedTwice = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
      expect(failedTwice.in_flight).toEqual([expect.objectContaining({ download_id: "HASH-B" })])
      calls = []
      history = [...history.slice(0, 4), { ...history[0], id: 5, date: new Date(now - 60_000).toISOString() }]
      const grabbedAgain = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
      expect(posts()).toEqual([])
      expect(grabbedAgain.in_flight).toEqual([expect.objectContaining({ download_id: "HASH-A", state: "just_grabbed" })])
    })

    it.each([["its hash", { infoHash: "HASH-A" }], ["the listing it was fetched from", {}], ["that listing, its hash empty", { infoHash: "" }], ["that listing, under another hash", { infoHash: "HASH-Z" }]])("says only that it was tried again when another listing of the torrent, known by %s, was passed over", async (_name, known) => {
      history[0].data = { guid: "other" }
      releases["seasonNumber=2"] = [
        { ...releases["seasonNumber=2"][0], infoHash: "HASH-A", rejections: ["Release is blocklisted"] },
        { ...releases["seasonNumber=2"][0], guid: "other", title: "The Kite Show S02E01 First 1080p [two]", ...known },
      ]
      downloadIds.other = "HASH-A"
      blocklist = [{ id: 77, seriesId: 191, sourceTitle: "The Kite Show S02E01 First 1080p" }]
      const out = await mod.mediaFillMissing({ service_id: 191, retry_blocklisted: "Please retry this copy" }, { nowMs: now })
      expect(posts().filter((c) => c.method === "POST").map((c) => c.body.guid)).toEqual(["first"])
      expect(out.summary).toContain("tried again because the asker said to")
      expect(out.summary).not.toContain("skipped before grabbing")
      expect(out.summary).not.toContain("on the blocklist")
      expect(out.next_step).not.toContain("could not take")
      expect(out).not.toHaveProperty("rejected_releases")
    })

    it("reports one retry when two listings turn out to be the same failed torrent", async () => {
      downloadIds.second = "HASH-A"
      const out = await mod.mediaFillMissing({ service_id: 191, retry_blocklisted: "Please retry this copy" }, { nowMs: now })
      expect(out.actions).toEqual([expect.objectContaining({ action: "grabbed", download_id: "HASH-A", failed_before: expect.anything() })])
      expect(out.summary).toContain("tried again because the asker said to")
      expect(out.summary).not.toContain("It was not removed from the download client")
    })

    it.each([["failed", true, "DL-one"], ["failed, from a client without download ids", true, ""], ["didn't fail", false, "DL-one"]])("looks again in the same call only for a copy that failed between its passes: %s", async (_name, fails, id) => {
      history = []
      downloadIds = { one: id }
      episodes = [1, 2, 3, 4].map((n) => ({ ...episodes[0], id: 14471 + n, episodeNumber: n, title: s2Titles[n - 1] }))
      const copy = (guid: string, n: number, seeders: number) => rel(guid, `The Kite Show S02E0${n} ${guid} 1080p`, seeders, { infoHash: `DL-${guid}`, seasonNumber: 2, episodeNumbers: [n], mappedEpisodeInfo: [{ id: 14471 + n }] })
      releases["seasonNumber=2"] = [copy("one", 1, 10), copy("two", 2, 9), copy("three", 3, 8), copy("four", 4, 7), copy("one-again", 1, 5)]
      fail = (_method, url) => {
        if (fails && url.includes("/queue") && history.length === 3) {
          history[0].sourceTitle = "The Kite Show S02E01 one 1080p"
          history.push({ ...history[0], id: 95_000, eventType: "downloadFailed", downloadId: id.toLowerCase(), date: new Date(Date.now() + 1_000).toISOString() })
          releases["seasonNumber=2"][0].rejections = ["Release is blocklisted"]
        }
        return false
      }
      const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
      expect(out.passes).toBe(2)
      expect(posts().map((c) => c.body?.guid)).toEqual(["one", "two", "three", "four", ...(fails ? ["one-again"] : [])])
      expect(out.in_flight.map((x: any) => x.download_id.toUpperCase()).sort()).toEqual(["DL-FOUR", fails ? "DL-ONE-AGAIN" : "DL-ONE", "DL-THREE", "DL-TWO"])
    })

    it("still reports another failed torrent as skipped when one is tried again", async () => {
      history.push(...history.map((h: any) => ({ ...h, id: h.id + 10, downloadId: "HASH-C" })))
      const [first] = releases["seasonNumber=2"]
      releases["seasonNumber=2"] = [
        { ...first, infoHash: "HASH-A" },
        { ...first, guid: "a-two", seeders: 9, infoHash: "hash-a" },
        { ...first, guid: "c", title: "The Kite Show S02E01 Third 1080p", seeders: 8, infoHash: "HASH-C" },
      ]
      const out = await mod.mediaFillMissing({ service_id: 191, retry_blocklisted: "Please retry this copy" }, { nowMs: now })
      expect(posts().map((c) => c.body?.guid)).toEqual(["first"])
      expect(out.rejected_releases).toEqual([expect.objectContaining({ title: "The Kite Show S02E01 Third 1080p", reason: "same_torrent_failed_before" })])
    })

    it("reports the repeated torrent and tries the next listing without removing it", async () => {
      const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
      expect(posts().map((c) => c.body?.guid)).toEqual(["first", "second"])
      expect(out.actions).toEqual([
        expect.objectContaining({ action: "repeated_failed_torrent", download_id: "HASH-A", last_failure: { date: "2026-06-02T00:00:00Z", title: "The Kite Show S02E01 Old", reason: "No files found" } }),
        expect.objectContaining({ action: "grabbed", download_id: "HASH-B" }),
      ])
      expect(out.summary).toContain("Grabbed 1 release now.")
      expect(out.summary).toContain("same torrent that failed before")
      expect(out.summary).toContain("No files found")
      expect(out.in_flight).toEqual([expect.objectContaining({ download_id: "HASH-B" })])
      expect(posts().some((c) => c.method === "DELETE")).toBe(false)
    })

    const rejectOldCopy = () => {
      process.env.SANCTUARY_MEDIA_AUDIT = join(dirname(process.env.SANCTUARY_MEDIA_STATE!), "audit.jsonl")
      mkdirSync(dirname(process.env.SANCTUARY_MEDIA_AUDIT), { recursive: true })
      writeFileSync(process.env.SANCTUARY_MEDIA_AUDIT!, JSON.stringify({
        at: "2026-07-01T00:00:00Z", action: "reject_file", kind: "series",
        files: [{ grab: { download_id: "HASH-A" } }],
      }) + "\n")
      blocklist = [{ id: 77, seriesId: 191, sourceTitle: "The Kite Show S02E01 Old" }]
    }

    const deletes = () => posts().filter((c) => c.method === "DELETE").map((c) => c.url.replace("http://sonarr/api/v3", ""))
    const imports = () => posts().filter((c) => c.body?.name === "ManualImport")
    const REMOVED = "/queue/9?removeFromClient=true&blocklist=true&skipRedownload=true"
    const finished = (over: Record<string, unknown> = {}) => {
      queue = [packRow(9, 14472, { title: "The Kite Show S02E01 First 1080p", downloadId: "hash-a", status: "completed", trackedDownloadState: "importBlocked", sizeleft: 0, ...over })]
      manual = [{ path: "/dl/Lantern.Parade.mkv", name: "Lantern Parade", quality: q, languages: langs }]
      calls = []
    }

    it("names a turned-down torrent it fetched under another name, keeps it off the shelf and gets the next copy", async () => {
      rejectOldCopy()
      // Sonarr's queue shows a grab a few looks later.
      Object.assign(mod.GRAB_LOOK, { forMs: 2_000, everyMs: 5 })
      let looks = 0
      fail = (method, url) => {
        if (method === "GET" && url.includes("/queue?") && posts().some((c) => c.body?.guid === "first") && ++looks === 3) queue = [packRow(9, 14472, { title: "The Kite Show S02E01 First 1080p", downloadId: "hash-a" })]
        return false
      }
      const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
      expect(out.summary).toContain("The Kite Show S02E01 First 1080p is the same torrent that was turned down before as The Kite Show S02E01 Old. It was removed from the download client again and stays off the shelf until somebody asks for it.")
      expect(out.summary).not.toContain("failed before")
      expect(deletes()).toEqual([REMOVED])
      expect(out.actions).toEqual([
        expect.objectContaining({ action: "repeated_failed_torrent", turned_down: true, turned_down_as: "The Kite Show S02E01 Old" }),
        expect.objectContaining({ action: "grabbed", download_id: "HASH-B" }),
        expect.objectContaining({ action: "kept_off_shelf", download_id: "HASH-A" }),
      ])
    })

    it("says Sonarr may still shelve a turned-down repeat it doesn't list, and doesn't say so again on a later look", async () => {
      rejectOldCopy()
      const first = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
      expect(first.summary).toContain("turned down before as The Kite Show S02E01 Old. Sonarr doesn't list the download, so it couldn't be removed: Sonarr can still put it on the shelf when it next starts, unless it is removed in the download client.")
      expect(first.summary).not.toContain("stays off the shelf")
      expect(first.actions).not.toContainEqual(expect.objectContaining({ action: "kept_off_shelf" }))
      expect((await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })).summary).not.toContain("turned down before as")
    })

    describe("when a listing doesn't say which torrent it is", () => {
      const info = "d6:lengthi5e4:name3:olde"
      const file = (part = info) => `d8:announce12:http://made/7:comment4:info4:info${part}e`
      const OLD = createHash("sha1").update(info).digest("hex").toUpperCase()
      const base32 = (hex: string) => [...hex].map((c) => Number.parseInt(c, 16).toString(2).padStart(4, "0")).join("").match(/.{5}/gu)!.map((b) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[Number.parseInt(b, 2)]).join("")
      const redirect = (to: string) => new Response(null, { status: 301, headers: { location: to } })
      const LINK = "http://where-sonarr-finds-it:9696/5/download?apikey=k&link=abc&file=First"
      const listed = (over: Record<string, unknown>) => { Object.assign(releases["seasonNumber=2"]![0], over) }
      const grabbed = () => posts().filter((c) => c.body?.guid).map((c) => c.body.guid)
      const opened = () => calls.filter((c) => c.url.includes("/download?") || c.url.startsWith("magnet:")).map((c) => c.url)
      beforeEach(() => {
        rejectOldCopy()
        history.forEach((h) => { h.downloadId = OLD })
        writeFileSync(process.env.SANCTUARY_MEDIA_AUDIT!, readFileSync(process.env.SANCTUARY_MEDIA_AUDIT!, "utf8").replace("HASH-A", OLD))
        downloadIds.first = OLD
        listed({ downloadUrl: LINK })
      })

      it.each<[string, () => void]>([
        ["its torrent file", () => { torrentLink = () => new Response(file()) }],
        ["a redirect to its magnet link", () => { torrentLink = () => redirect(`magnet:?xt=urn:btih:${OLD.toLowerCase()}&dn=First`) }],
        ["a magnet link in the short spelling", () => { listed({ downloadUrl: null, magnetUrl: `magnet:?dn=First&xt=urn:btih:${base32(OLD)}` }) }],
      ])("finds a turned-down torrent by %s, and fetches another copy instead", async (_how, set) => {
        set()
        const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
        expect(grabbed()).toEqual(["second"])
        expect(out.rejected_releases).toContainEqual(expect.objectContaining({ title: "The Kite Show S02E01 First 1080p", reason: "turned_down_before", turned_down_as: "The Kite Show S02E01 Old" }))
      })

      it("offers the turned-down torrent when it is the only copy, says which one it is, and fetches it once it is named", async () => {
        torrentLink = () => new Response(file())
        releases["seasonNumber=2"]!.pop()
        const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
        expect(grabbed()).toEqual([])
        expect(out.summary).toContain("The Kite Show S02E01 First 1080p (10 seeders, turned down before as The Kite Show S02E01 Old) for S02E01")
        await mod.mediaFillMissing({ service_id: 191, retry_blocklisted: "yes, get it" }, { nowMs: now })
        expect(grabbed()).toEqual([])
        await mod.mediaFillMissing({ service_id: 191, retry_blocklisted: "yes, that very one", retry_ids: [77] }, { nowMs: now })
        expect(grabbed()).toEqual(["first"])
      })

      it("searches for the episode by itself when the season's only copy is the turned-down torrent", async () => {
        torrentLink = () => new Response(file())
        releases["episodeId=14472"] = [releases["seasonNumber=2"]!.pop()!]
        await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
        expect(grabbed()).toEqual(["second"])
      })

      it.each<[string, () => void]>([
        ["is another torrent", () => { torrentLink = () => new Response(file("d4:name5:othere")) }],
        ["can't be fetched", () => { torrentLink = () => new Response("no", { status: 500 }) }],
        ["is no torrent file", () => { torrentLink = () => new Response("d4:info") }],
        ["counts backwards", () => { torrentLink = () => new Response("d-3:") }],
      ])("fetches a listing whose link %s", async (_how, set) => {
        set()
        await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
        expect(grabbed()[0]).toBe("first")
        expect(opened()).toHaveLength(1)
        expect(opened()[0]).toBe(LINK.replace("where-sonarr-finds-it:9696", "prowlarr"))
      })

      const turnedDownListing = expect.objectContaining({ title: "The Kite Show S02E01 First 1080p", reason: "turned_down_before" })
      const fetchedByItself = (title: string, at: number, downloadId = OLD) =>
        history.push({ id: 80_000 + history.length, eventType: "grabbed", episodeId: 14472, downloadId, date: new Date(at).toISOString(), sourceTitle: title, data: { guid: title, releaseSource: "Rss" } })

      it("looks a listing up when the better one before it couldn't be fetched, or was a torrent that failed", async () => {
        torrentLink = () => new Response(file())
        releases["seasonNumber=2"]![1].seeders = 20
        fail = (method, url) => method === "POST" && url.endsWith("/release") && calls.at(-1)!.body.guid === "second"
        const refused = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
        expect(grabbed()).toEqual(["second"])
        expect(refused.rejected_releases).toContainEqual(turnedDownListing)
        fail = null
        calls = []
        history.push({ ...history[0], id: 3, downloadId: "HASH-F", sourceTitle: "Another" }, { ...history[1], id: 4, downloadId: "HASH-F", sourceTitle: "Another" })
        downloadIds.second = "HASH-F"
        const failed = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
        expect(grabbed()).toEqual(["second"])
        expect(failed.rejected_releases).toContainEqual(turnedDownListing)
      })

      it("searches for every episode before it opens a link", async () => {
        torrentLink = () => new Response("no", { status: 500 })
        episodes.push({ ...episodes[0], id: 14473, episodeNumber: 2, title: "Second" })
        releases["episodeId=14473"] = [rel("e2", "The Kite Show S02E02 1080p", 5, { seasonNumber: 2, episodeNumbers: [2], mappedEpisodeInfo: [{ id: 14473 }] })]
        await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
        const order = calls.map((c) => c.url)
        expect(order.findIndex((u) => u.includes("episodeId=14473"))).toBeLessThan(order.indexOf(opened()[0]!))
        expect(grabbed()).toContain("e2")
      })

      it("knows a turned-down torrent it fetched for another episode, and keeps that one off the shelf too", async () => {
        Object.assign(episodes[0], { hasFile: true })
        episodes.push({ ...episodes[0], id: 14473, episodeNumber: 2, title: "Lantern Parade", hasFile: false })
        releases["seasonNumber=2"] = [rel("first", "The Kite Show S02E02 New", 5, { seasonNumber: 2, episodeNumbers: [2], mappedEpisodeInfo: [{ id: 14473 }] })]
        const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
        expect(out.actions).toContainEqual(expect.objectContaining({ turned_down: true, turned_down_as: "The Kite Show S02E01 Old" }))
        expect(out.actions).not.toContainEqual(expect.objectContaining({ action: "grabbed" }))
        finished({ episodeId: 14473, downloadId: OLD })
        await mod.mediaFillMissing({ service_id: 191 }, { nowMs: Date.now() })
        expect(imports()).toEqual([])
        expect(deletes()).toEqual([REMOVED])
      })

      it.each([["his own fetch", false], ["somebody's own pick since", true]])("tells %s apart when Sonarr's history was silent after his", async (_who, byHand) => {
        episodes[0].title = "Lantern Parade"
        releases["seasonNumber=2"]!.pop()
        fail = (method, url) => method === "GET" && url.includes("/history/series") && grabbed().length > 0
        await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
        expect(grabbed()).toEqual(["first"])
        fail = null
        if (byHand) history.push({ ...history.at(-1), id: 95_000, date: new Date(Date.now() + 600_000).toISOString(), data: { guid: "first", releaseSource: "InteractiveSearch" } })
        finished({ downloadId: OLD })
        const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: Date.now() })
        expect(deletes()).toEqual(byHand ? [] : [REMOVED])
        expect(imports()).toHaveLength(byHand ? 1 : 0)
        if (!byHand) expect(out.summary).toContain("turned down before as The Kite Show S02E01 Old")
      })

      it("still knows after months that a fetch was his own", async () => {
        const stateDir = dirname(process.env.SANCTUARY_MEDIA_STATE!)
        releases["seasonNumber=2"]!.pop()
        await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
        expect(grabbed()).toEqual(["first"])
        const months = 91 * 24 * 3_600_000
        writeFileSync(process.env.SANCTUARY_MEDIA_AUDIT!, readFileSync(process.env.SANCTUARY_MEDIA_AUDIT!, "utf8").replace("2026-07-01", "2026-06-03"))
        const mine = history.at(-1)
        for (const name of ["repeated-torrents.json", "turned-down-torrents.json"]) {
          const path = join(stateDir, name)
          writeFileSync(path, readFileSync(path, "utf8").replace(/"at":(\d+)/gu, (_all, at) => `"at":${Number(at) - months}`))
        }
        mine.date = new Date(Date.parse(mine.date) - months).toISOString()
        history.push({ ...history[0], id: 3, downloadId: "HASH-F", sourceTitle: "Another" }, { ...history[1], id: 4, downloadId: "HASH-F", sourceTitle: "Another" })
        downloadIds.second = "HASH-F"
        releases["seasonNumber=2"] = [rel("second", "The Kite Show S02E01 Second 1080p", 5, { seasonNumber: 2, episodeNumbers: [1], mappedEpisodeInfo: [{ id: 14472 }] })]
        await mod.mediaFillMissing({ service_id: 191 }, { nowMs: Date.now() })
        calls = []
        torrentLink = () => new Response(file())
        releases["seasonNumber=2"] = [rel("third", "The Kite Show S02E01 Third 1080p", 5, { seasonNumber: 2, episodeNumbers: [1], mappedEpisodeInfo: [{ id: 14472 }], downloadUrl: LINK })]
        const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: Date.now() })
        expect(grabbed()).toEqual([])
        expect(out.rejected_releases).toContainEqual(expect.objectContaining({ reason: "turned_down_before" }))
      })

      it.each([["is on the shelf", { hasFile: true }], ["is no longer monitored", { monitored: false }]])("turns a returned copy away when its episode %s", async (_how, over) => {
        Object.assign(episodes[0], over)
        fetchedByItself("The Kite Show S02E01 First 1080p", Date.now() - 60_000)
        finished({ downloadId: OLD, status: "downloading", trackedDownloadState: "downloading", sizeleft: 5 })
        queue.push(packRow(12, 14472, { downloadId: "ORDINARY" }))
        const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: Date.now() })
        expect(posts().map((c) => c.url.replace("http://sonarr/api/v3", ""))).toEqual([REMOVED])
        expect(out.goal_met).toBe(true)
        expect(out.summary).toContain("turned down before as The Kite Show S02E01 Old. It was removed from the download client again")
      })

      it("turns the other copies away when Sonarr won't let go of one", async () => {
        const other = "B".repeat(40)
        appendFileSync(process.env.SANCTUARY_MEDIA_AUDIT!, JSON.stringify({ at: "2026-07-01T00:00:00Z", action: "turned_down", kind: "series", download_ids: [other] }) + "\n")
        history.push({ ...history[0], id: 3, downloadId: other, sourceTitle: "Other Old" })
        blocklist.push({ id: 78, seriesId: 191, sourceTitle: "Other Old" })
        fetchedByItself("The Kite Show S02E01 First 1080p", Date.now() - 60_000)
        fetchedByItself("Other New", Date.now() - 60_000, other)
        finished({ downloadId: OLD })
        queue.push(packRow(10, 14472, { title: "Other New", downloadId: other }))
        fail = (method, url) => method === "DELETE" && url.includes("/queue/9?")
        const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: Date.now() })
        expect(out.actions.filter((x: any) => x.action === "kept_off_shelf").map((x: any) => x.title)).toEqual(["Other New"])
        expect(out.errors).toHaveLength(1)
      })

      it.each([["Old", true], ["First 1080p", true], [null, false]])("lets a copy go once it is off the blocklist under one of its names (%s)", async (name, free) => {
        episodes[0].title = "Lantern Parade"
        releases = {}
        fetchedByItself("The Kite Show S02E01 First 1080p", Date.now() - 60_000)
        finished({ downloadId: OLD })
        await mod.mediaFillMissing({ service_id: 191 }, { nowMs: Date.now() })
        expect(deletes()).toEqual([REMOVED])
        expect(blocklist).toHaveLength(2)
        blocklist = blocklist.filter((b) => b.sourceTitle !== `The Kite Show S02E01 ${name}`)
        fetchedByItself("The Kite Show S02E01 Old", Date.now() + 1_000)
        finished({ downloadId: OLD })
        await mod.mediaFillMissing({ service_id: 191 }, { nowMs: Date.now() + 2_000 })
        expect(deletes()).toEqual(free ? [] : [REMOVED])
        expect(imports()).toHaveLength(free ? 1 : 0)
      })

      it("spends none of the household's allowed grabs on looking", async () => {
        torrentLink = () => new Response(file("d4:name5:othere"))
        grabLimit = 4
        episodes = [1, 2, 3].map((n) => ({ ...episodes[0], id: 14471 + n, episodeNumber: n, title: s2Titles[n - 1] }))
        releases["seasonNumber=2"] = [1, 2, 3].map((n) => rel(`e${n}`, `The Kite Show S02E0${n} 1080p`, 5, { seasonNumber: 2, episodeNumbers: [n], mappedEpisodeInfo: [{ id: 14471 + n }], downloadUrl: LINK }))
        for (const n of [1, 2, 3]) {
          episodes.forEach((e) => { e.monitored = e.episodeNumber === n })
          await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
        }
        expect(grabbed()).toEqual(["e1", "e2", "e3"])
        expect(opened()).toEqual([])
      })

      it.each(["a link that can't be read", "a limit on grabs", "a history that is silent after the fetch"])("gets the copy that somebody named, though its listing couldn't be told to be it: %s", async (how) => {
        episodes[0].title = "Lantern Parade"
        releases["seasonNumber=2"]!.pop()
        torrentLink = () => new Response(file())
        await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
        expect(grabbed()).toEqual([])
        vi.resetModules()
        mod = await import("../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")
        Object.assign(mod.GRAB_LOOK, { forMs: 0 })
        if (how.includes("limit")) grabLimit = 9
        else torrentLink = () => new Response("no", { status: 500 })
        if (how.includes("silent")) fail = (method, url) => method === "GET" && url.includes("/history/series") && grabbed().length > 0
        const out = await mod.mediaFillMissing({ service_id: 191, retry_blocklisted: "yes, that very one", retry_ids: [77] }, { nowMs: Date.now() })
        fail = null
        expect(grabbed()).toEqual(["first"])
        expect(out.actions).toContainEqual(expect.objectContaining({ action: "grabbed" }))
        expect(out.actions).not.toContainEqual(expect.objectContaining({ action: "repeated_failed_torrent" }))
        finished({ downloadId: OLD })
        await mod.mediaFillMissing({ service_id: 191 }, { nowMs: Date.now() })
        expect(imports()).toHaveLength(1)
        expect(deletes()).toEqual([])
      })

      it("follows a returned copy that somebody named, though no search lists it", async () => {
        releases = {}
        fetchedByItself("The Kite Show S02E01 First 1080p", Date.now() - 60_000)
        finished({ downloadId: OLD, status: "downloading", trackedDownloadState: "downloading", sizeleft: 5, timeleft: "01:00:00", added: new Date().toISOString() })
        const out = await mod.mediaFillMissing({ service_id: 191, retry_blocklisted: "yes, that very one", retry_ids: [77] }, { nowMs: Date.now() })
        expect(out.actions.map((x: any) => x.action)).toEqual(["retrying_failed_torrent", "removed_from_blocklist"])
        expect((await mod.mediaFillMissing({ service_id: 191 }, { nowMs: Date.now() })).in_flight).toEqual([expect.objectContaining({ download_id: OLD, state: "downloading" })])
        expect(deletes()).toEqual(["/blocklist/bulk"])
      })

      it("says that Sonarr shelved a turned-down copy by itself, and ends the refusal only when somebody wants to keep it", async () => {
        Object.assign(episodes[0], { hasFile: true })
        Object.assign(blocklist[0], { date: "2026-07-01T00:00:00Z", episodeIds: [14472] })
        fetchedByItself("The Kite Show S02E01 First 1080p", Date.now() - 60_000)
        fetchedByItself("The Kite Show S02E01 Old", Date.now() - 59_000)
        history.push({ ...history.at(-1), id: 90_001, eventType: "downloadFolderImported", date: new Date(Date.now() - 30_000).toISOString() })
        const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: Date.now() })
        expect(deletes()).toEqual([])
        expect(out.summary).toContain("is on the shelf for S02E01, though it is the same torrent that was turned down before")
        expect(out.summary).toContain("retry_ids set to [77]")
        const kept = await mod.mediaFillMissing({ service_id: 191, retry_blocklisted: "keep it", retry_ids: [77] }, { nowMs: Date.now() })
        expect(blocklist).toEqual([])
        expect(kept.summary).toContain("stays on the shelf, because the asker said to")
      })

      it.each<[string, () => void]>([
        ["another copy is on its way", () => { fetchedByItself("The Kite Show S02E01 Other", Date.now() - 60_000, "ORDINARY"); queue.push(packRow(12, 14472, { downloadId: "ORDINARY", timeleft: "01:00:00", added: new Date().toISOString() })) }],
        ["another copy is on the shelf", () => { Object.assign(episodes[0], { hasFile: true }) }],
      ])("never removes a returned copy once somebody named it, though %s", async (_how, set) => {
        releases = {}
        fetchedByItself("The Kite Show S02E01 First 1080p", Date.now() - 60_000)
        finished({ downloadId: OLD, status: "downloading", trackedDownloadState: "downloading", sizeleft: 5, timeleft: "01:00:00", added: new Date().toISOString() })
        set()
        const out = await mod.mediaFillMissing({ service_id: 191, retry_blocklisted: "yes, that very one", retry_ids: [77] }, { nowMs: Date.now() })
        expect(out.summary).toContain("The Kite Show S02E01 First 1080p was turned down before and stays in the download client, because the asker said to.")
        await mod.mediaFillMissing({ service_id: 191 }, { nowMs: Date.now() })
        expect(deletes()).toEqual(["/blocklist/bulk"])
      })

      const STARTING = JSON.stringify({ errorMessage: "Sonarr is starting up, please try again later" })
      const answersFetches = (status: number, text: string, record = false) => {
        const base = (globalThis as any).fetch
        const asks: string[] = []
        vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
          if (!init.body || !url.endsWith("/release")) return base(url, init)
          asks.push(JSON.parse(init.body).guid)
          if (record) await base(url, init)
          return { ok: status < 400, status, text: async () => text }
        })
        return asks
      }

      it.each<[string, number, string, boolean]>([
        ["a 404", 404, "no", true], ["a 500", 500, "no", true], ["Sonarr starting up", 503, STARTING, true],
        ["a proxy's 503", 503, "Service Unavailable", false], ["a 504", 504, "Gateway Timeout", false], ["a web page", 200, "<html>", false],
      ])("takes a copy fetched after %s for somebody's pick only when that was a clear no", async (_what, status, text, theirs) => {
        episodes[0].title = "Lantern Parade"
        releases["seasonNumber=2"]!.pop()
        answersFetches(status, text)
        await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
        history.push({ ...history[0], id: 95_000, date: new Date(Date.now() + 2_000).toISOString(), data: { guid: "first", releaseSource: "InteractiveSearch" } })
        finished({ downloadId: OLD })
        await mod.mediaFillMissing({ service_id: 191 }, { nowMs: Date.now() })
        expect(deletes()).toEqual(theirs ? [] : [REMOVED])
        expect(imports()).toHaveLength(theirs ? 1 : 0)
      })

      it("says a named copy stays also when it is listed and another download for its episode looks stalled", async () => {
        releases["seasonNumber=2"]!.pop()
        Object.assign(releases["seasonNumber=2"]![0], { infoHash: OLD })
        fetchedByItself("The Kite Show S02E01 First 1080p", Date.now() - 60_000)
        fetchedByItself("The Kite Show S02E01 Other", Date.now() - 60_000, "ORDINARY")
        finished({ downloadId: OLD, status: "downloading", trackedDownloadState: "downloading", sizeleft: 5, timeleft: "01:00:00", added: new Date().toISOString() })
        queue.push(packRow(12, 14472, { downloadId: "ORDINARY" }))
        const out = await mod.mediaFillMissing({ service_id: 191, retry_blocklisted: "yes, that very one", retry_ids: [77] }, { nowMs: Date.now() })
        expect(out.summary).toContain("stays in the download client, because the asker said to")
        expect(out.summary).not.toContain("another copy is looked for")
        expect(out.next_step).not.toContain("could not take the blocklisted release back")
      })

      it.each<[string, number, string]>([["a 504", 504, "Gateway Timeout"], ["a web page", 200, "<html>"]])("counts a fetch that Sonarr's history shows though the answer was %s, and fetches nothing beside it", async (_what, status, text) => {
        downloadIds.first = "C".repeat(40)
        const asks = answersFetches(status, text, true)
        const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
        expect(asks).toEqual(["first"])
        expect(out.errors).toBeUndefined()
      })

      it("fetches nothing beside a copy whose answer was a 504 and that the history doesn't show", async () => {
        const asks = answersFetches(504, "Gateway Timeout")
        await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
        expect(asks).toEqual(["first"])
      })

      it.each<[string, number, string, boolean]>([["a 504", 504, "Gateway Timeout", true], ["Sonarr starting up", 503, STARTING, false]])("says whether a retry may be on its way when the answer was %s", async (_what, status, text, open) => {
        releases["seasonNumber=2"]!.pop()
        Object.assign(releases["seasonNumber=2"]![0], { infoHash: OLD })
        const asks = answersFetches(status, text)
        const out = await mod.mediaFillMissing({ service_id: 191, retry_blocklisted: "yes, that very one", retry_ids: [77] }, { nowMs: now })
        expect(JSON.stringify(out).includes("whether it is being fetched isn't known")).toBe(open)
        if (!open) return
        expect(asks).toHaveLength(1)
        expect(posts().filter((c) => c.url.includes("/history/failed/"))).toEqual([])
      })

      it.each(["client", "shelf"])("says that a named copy stays in the %s also when the call takes several passes", async (where) => {
        episodes = [1, 2, 3, 4, 5].map((n) => ({ ...episodes[0], id: 14471 + n, episodeNumber: n, title: s2Titles[n - 1] }))
        releases["seasonNumber=2"] = [2, 3, 4, 5].map((n) => rel(`e${n}`, `The Kite Show S02E0${n} 1080p`, 5, { seasonNumber: 2, episodeNumbers: [n], mappedEpisodeInfo: [{ id: 14471 + n }] }))
        fetchedByItself("The Kite Show S02E01 First 1080p", Date.now() - 60_000)
        if (where === "client") finished({ downloadId: OLD, status: "downloading", trackedDownloadState: "downloading", sizeleft: 5, timeleft: "01:00:00", added: new Date().toISOString() })
        else {
          Object.assign(episodes[0], { hasFile: true })
          Object.assign(blocklist[0], { date: "2026-07-01T00:00:00Z", episodeIds: [14472] })
          history.push({ ...history.at(-1), id: 90_001, eventType: "downloadFolderImported", date: new Date(Date.now() - 30_000).toISOString() })
        }
        const out = await mod.mediaFillMissing({ service_id: 191, retry_blocklisted: "yes, that very one", retry_ids: [77] }, { nowMs: Date.now() })
        expect(out.passes).toBe(2)
        expect(out.summary).toContain(where === "client" ? "stays in the download client, because the asker said to" : "stays on the shelf, because the asker said to")
      })

      it.each([["by itself", true], ["after a lost answer", false]])("names a turned-down pack that is only partly on the shelf, fetched %s", async (_how, itself) => {
        const at = Date.now()
        episodes.push({ ...episodes[0], id: 14473, episodeNumber: 2, title: "Second" })
        Object.assign(episodes[0], { hasFile: true })
        releases = {}
        Object.assign(blocklist[0], { date: "2026-07-01T00:00:00Z", episodeIds: [14472, 14473] })
        fetchedByItself("The Kite Show S02E01 Old", at - 60_000)
        history.push({ ...history.at(-1), id: 90_001, eventType: "downloadFolderImported", date: new Date(at - 30_000).toISOString() })
        if (!itself) {
          const path = join(dirname(process.env.SANCTUARY_MEDIA_STATE!), "turned-down-torrents.json")
          mkdirSync(dirname(path), { recursive: true })
          writeFileSync(path, JSON.stringify({ 191: { grabs: [{ guid: "The Kite Show S02E01 Old", after: 0, at: at - 120_000, lostAt: at - 120_000 }] } }))
        }
        const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: at })
        expect(deletes()).toEqual([])
        expect(out.summary).toContain("The Kite Show S02E01 Old is on the shelf for S02E01, though it is the same torrent that was turned down before.")
        expect(out.summary).toContain(itself ? "without anybody asking for it" : "Whether somebody asked for it can't be told")
        expect(out.summary.includes("without anybody asking")).toBe(itself)
      })

      it("keeps one shelved copy for somebody without freeing another turned-down one of the same name", async () => {
        const other = "B".repeat(40)
        appendFileSync(process.env.SANCTUARY_MEDIA_AUDIT!, JSON.stringify({ at: "2026-07-01T00:00:00Z", action: "turned_down", kind: "series", download_ids: [other] }) + "\n")
        history.push({ ...history[0], id: 3, downloadId: other })
        Object.assign(episodes[0], { hasFile: true })
        Object.assign(blocklist[0], { date: "2026-07-01T00:00:00Z", episodeIds: [14472] })
        blocklist.push({ ...blocklist[0], id: 78 })
        fetchedByItself("The Kite Show S02E01 Old", Date.now() - 60_000)
        history.push({ ...history.at(-1), id: 90_001, eventType: "downloadFolderImported", date: new Date(Date.now() - 30_000).toISOString() })
        const kept = await mod.mediaFillMissing({ service_id: 191, retry_blocklisted: "keep it", retry_ids: [77] }, { nowMs: Date.now() })
        expect(kept.summary).toContain("stays on the shelf, because the asker said to")
        expect((await mod.mediaFillMissing({ service_id: 191 }, { nowMs: Date.now() })).summary).not.toContain("turned down")
        fetchedByItself("The Kite Show S02E01 New", Date.now(), other)
        finished({ downloadId: other })
        await mod.mediaFillMissing({ service_id: 191 }, { nowMs: Date.now() })
        expect(deletes()).toEqual([REMOVED])
      })

      it("frees neither of two turned-down torrents of one name when one of their entries is gone, and both when the last is", async () => {
        const other = "B".repeat(40)
        releases = {}
        appendFileSync(process.env.SANCTUARY_MEDIA_AUDIT!, JSON.stringify({ at: "2026-07-01T00:00:00Z", action: "turned_down", kind: "series", download_ids: [other] }) + "\n")
        history.push({ ...history[0], id: 3, downloadId: other })
        blocklist.push({ id: 78, seriesId: 191, sourceTitle: "The Kite Show S02E01 Old" })
        const seen = () => JSON.parse(readFileSync(join(dirname(process.env.SANCTUARY_MEDIA_STATE!), "turned-down-torrents.json"), "utf8"))[191].seen
        const freed = async () => { await mod.mediaFillMissing({ service_id: 191 }, { nowMs: Date.now() }); return [OLD, other].map((id) => Boolean(seen()[id].freed)) }
        expect(await freed()).toEqual([false, false])
        blocklist.pop()
        expect(await freed()).toEqual([false, false])
        blocklist.pop()
        expect(await freed()).toEqual([true, true])
      })

      it("still knows an earlier fetch was his own after a later one of the same listing brought another torrent", async () => {
        episodes[0].title = "Lantern Parade"
        releases["seasonNumber=2"]!.pop()
        fail = (method, url) => method === "GET" && url.includes("/history/series") && grabbed().length > 0
        await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
        const mine = history.splice(2).map((h) => ({ ...h, id: 95_000 }))
        fail = null
        downloadIds.first = "HASH-Z"
        await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
        expect(grabbed()).toEqual(["first", "first"])
        history.push(...mine)
        finished({ downloadId: OLD })
        await mod.mediaFillMissing({ service_id: 191 }, { nowMs: Date.now() })
        expect(deletes()).toEqual([REMOVED])
      })

      it.each([["right after", 2_000, true], ["minutes after", 120_000, false]])("removes a copy fetched %s Sonarr's answer got lost only when it must be his own", async (_when, later, his) => {
        releases["seasonNumber=2"]!.pop()
        const base = (globalThis as any).fetch
        vi.stubGlobal("fetch", async (url: string, init: any = {}) => { if (init.body && url.endsWith("/release")) throw new Error("fetch failed"); return base(url, init) })
        await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
        history.push({ ...history[0], id: 95_000, date: new Date(Date.now() + later).toISOString(), sourceTitle: "The Kite Show S02E01 First 1080p", data: { guid: "first", releaseSource: "InteractiveSearch" } })
        releases = {}
        finished({ downloadId: OLD })
        const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: Date.now() })
        expect(deletes()).toEqual(his ? [REMOVED] : [])
        if (!his) expect(out.summary).toContain("can't be told, so it was left alone")
      })

      it("still names a copy that an earlier pass of the same call removed", async () => {
        episodes = [1, 2, 3, 4, 5].map((n) => ({ ...episodes[0], id: 14471 + n, episodeNumber: n, title: s2Titles[n - 1] }))
        releases["seasonNumber=2"] = [2, 3, 4, 5].map((n) => rel(`e${n}`, `The Kite Show S02E0${n} 1080p`, 5, { seasonNumber: 2, episodeNumbers: [n], mappedEpisodeInfo: [{ id: 14471 + n }] }))
        fetchedByItself("The Kite Show S02E01 First 1080p", Date.now() - 60_000)
        finished({ downloadId: OLD })
        const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: Date.now() })
        expect(out.passes).toBe(2)
        expect(deletes()).toEqual([REMOVED])
        expect(out.summary).toContain("turned down before as The Kite Show S02E01 Old. It was removed from the download client again")
      })

      it("promises no later removal while the blocklist is too long to read", async () => {
        releases = {}
        blocklist = Array.from({ length: 2_500 }, (_, i) => ({ id: 1_000 + i, seriesId: 191, sourceTitle: `Copy ${i}` }))
        fetchedByItself("The Kite Show S02E01 First 1080p", Date.now() - 60_000)
        finished({ downloadId: OLD })
        const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: Date.now() })
        expect(deletes()).toEqual([])
        expect(out.summary).toContain("too long to read to its end")
        expect(out.summary).not.toContain("the next call")
      })

      // Every answer and every wait moves the clock on by the time it would take.
      const clocked = async (takes: (url: string, post: boolean) => number, run: () => Promise<any>) => {
        vi.useFakeTimers({ toFake: ["Date"] })
        try {
          const limits = new WeakMap<AbortSignal, number>(), timeout = AbortSignal.timeout.bind(AbortSignal), answers = globalThis.fetch, later = globalThis.setTimeout
          vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => { const signal = timeout(60_000); limits.set(signal, ms); return signal })
          vi.stubGlobal("setTimeout", (done: () => void, ms: number) => later(ms === mod.GRAB_LOOK.everyMs ? () => { vi.setSystemTime(Date.now() + ms); done() } : done, ms === mod.GRAB_LOOK.everyMs ? 0 : ms))
          vi.stubGlobal("fetch", (url: string, init: any = {}) => {
            const ms = takes(url, init.method === "POST"), limit = limits.get(init.signal) ?? Infinity
            vi.setSystemTime(Date.now() + Math.min(ms, limit))
            return ms > limit ? Promise.reject(new DOMException("too late", "TimeoutError")) : answers(url, init)
          })
          return await run()
        } finally { vi.useRealTimers(); vi.restoreAllMocks() }
      }

      it.each([["slow links", 100], ["slow settings too", 20_000]])("fetches as much in one call as it would without looking: %s", async (_how, settingsMs) => {
        episodes = [1, 2, 3, 4, 5].map((n) => ({ ...episodes[0], id: 14471 + n, episodeNumber: n, title: s2Titles[n - 1] }))
        releases["seasonNumber=2"] = [1, 2, 3, 4, 5].map((n) => rel(`e${n}`, `The Kite Show S02E0${n} 1080p`, 5, { seasonNumber: 2, episodeNumbers: [n], mappedEpisodeInfo: [{ id: 14471 + n }], downloadUrl: LINK }))
        torrentLink = () => new Response("no", { status: 500 })
        await clocked((url, post) => url.includes("/5/download?") ? 16_000 : url.endsWith("/indexer/5") ? settingsMs : url.includes("/release") ? (post ? 18_000 : 35_000) : 0,
          () => mod.mediaFillMissing({ service_id: 191 }, { nowMs: now }))
        expect(grabbed()).toEqual(["e1", "e2", "e3", "e4", "e5"])
      })

      it.each([
        ["removes a turned-down copy it fetched", { search: 30_000, link: 14_000, fetch: 15_000 }, [REMOVED], "It was removed from the download client again"],
        ["says there was no time left to", { search: 35_000, link: 16_000, fetch: 18_000 }, [], "There was no time left to remove it, so Sonarr can still put it on the shelf until the next call removes it."],
      ])("%s when searches and links are slow, and still answers in time", async (_what, takes, removed, said) => {
        episodes = [1, 2, 3, 4, 5].map((n) => ({ ...episodes[0], id: 14471 + n, episodeNumber: n, title: s2Titles[n - 1] }))
        releases = Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`episodeId=${14471 + n}`, [rel(`e${n}`, `The Kite Show S02E0${n} 1080p`, 5, { seasonNumber: 2, episodeNumbers: [n], mappedEpisodeInfo: [{ id: 14471 + n }], downloadUrl: LINK, magnetUrl: `${LINK}&magnet` })]]))
        downloadIds.e3 = OLD
        torrentLink = () => new Response("no", { status: 500 })
        Object.assign(mod.GRAB_LOOK, { forMs: 12_000, everyMs: 1_500 })
        // Sonarr lists a new download five seconds after its fetch.
        let fetchedAt = Infinity
        fail = (method, url) => {
          if (method === "POST" && calls.at(-1)!.body?.guid === "e3") fetchedAt = Date.now()
          if (method === "GET" && url.includes("/queue?") && Date.now() >= fetchedAt + 5_000 && !deletes().length) queue = [packRow(9, 14474, { title: "The Kite Show S02E03 1080p", downloadId: OLD })]
          return false
        }
        let ms = 0
        const out = await clocked((url, post) => url.includes("/5/download?") ? takes.link : !url.includes("/release") ? 0 : post ? takes.fetch : url.includes("episodeId=") ? takes.search : 0,
          async () => { const from = Date.now(), answer = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now }); ms = Date.now() - from; return answer })
        expect(grabbed()).toEqual(["e1", "e2", "e3"])
        expect(deletes()).toEqual(removed)
        expect(out.summary).toContain(said)
        expect(out.summary).not.toContain("doesn't list the download")
        expect(ms).toBeLessThan(240_000)
      })

      it("opens no link of a tracker's own, and none at all when nothing was turned down", async () => {
        listed({ downloadUrl: "http://tracker.example/download?id=9" })
        await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
        expect(grabbed()[0]).toBe("first")
        writeFileSync(process.env.SANCTUARY_MEDIA_AUDIT!, "")
        listed({ guid: "again", downloadUrl: LINK })
        await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
        expect(opened()).toEqual([])
      })
    })

    it.each(["finishes", "is still downloading"])("keeps a turned-down repeat off the shelf when it %s before a later look", async (how) => {
      rejectOldCopy()
      episodes[0].title = "Lantern Parade"
      const first = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
      expect(first.summary).toContain("Sonarr doesn't list the download, so it couldn't be removed")
      finished(how === "finishes" ? {} : { status: "downloading", trackedDownloadState: "downloading", sizeleft: 5 })
      const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: Date.now() })
      expect(imports()).toEqual([])
      expect(deletes()).toEqual([REMOVED])
      expect(JSON.stringify(out.in_flight)).not.toContain("hash-a")
    })

    it("removes nothing of a turned-down copy that wasn't fetched since, and still looks for its episode", async () => {
      rejectOldCopy()
      releases["seasonNumber=2"].shift()
      finished()
      const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
      expect(imports()).toEqual([])
      expect(deletes()).toEqual([])
      expect(out.in_flight).toContainEqual(expect.objectContaining({ state: "turned_down", turned_down_as: "The Kite Show S02E01 Old" }))
      expect(out.summary).toContain("The Kite Show S02E01 First 1080p was turned down and is still in the download client, so another copy is looked for.")
      expect(out.actions).toContainEqual(expect.objectContaining({ action: "grabbed", download_id: "HASH-B" }))
    })

    it("leaves a turned-down copy to somebody who picked it by hand since", async () => {
      rejectOldCopy()
      history.push({ id: 5, eventType: "grabbed", episodeId: 14472, downloadId: "HASH-A", date: "2026-07-02T00:00:00Z", sourceTitle: "The Kite Show S02E01 First 1080p", data: { guid: "first", releaseSource: "InteractiveSearch" } })
      finished({ status: "downloading", trackedDownloadState: "downloading", sizeleft: 5 })
      await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
      expect(deletes()).toEqual([])
    })

    it("keeps a turned-down torrent off the shelf when Sonarr fetched it by itself, and still looks for its episode", async () => {
      rejectOldCopy()
      episodes[0].title = "Lantern Parade"
      const nowMs = Date.now()
      history.push({ id: 5, eventType: "grabbed", episodeId: 14472, downloadId: "HASH-A", date: new Date(nowMs - 60_000).toISOString(), sourceTitle: "The Kite Show S02E01 First 1080p", data: { guid: "first", releaseSource: "Rss" } })
      releases["seasonNumber=2"].shift()
      finished()
      const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs })
      expect(imports()).toEqual([])
      expect(deletes()).toEqual([REMOVED])
      expect(out.actions).toContainEqual(expect.objectContaining({ action: "grabbed", download_id: "HASH-B" }))
    })

    it("says so when Sonarr won't let go of a turned-down copy, and only leaves it alone while the blocklist can't be read", async () => {
      rejectOldCopy()
      episodes[0].title = "Lantern Parade"
      await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
      finished()
      fail = (method, url) => method === "DELETE" && url.includes("/queue/")
      const refused = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: Date.now() })
      expect(refused.summary).toContain("so Sonarr could still put it on the shelf; the next call tries again.")
      expect(refused.errors).toContainEqual(expect.objectContaining({ step: "keep a turned-down copy off the shelf" }))
      calls = []
      fail = (_method, url) => url.includes("/blocklist")
      await mod.mediaFillMissing({ service_id: 191 }, { nowMs: Date.now() })
      expect(imports()).toEqual([])
      expect(deletes()).toEqual([])
    })

    it("fetches a turned-down copy again once somebody asked for that very copy, and puts it on the shelf", async () => {
      rejectOldCopy()
      const id = "A".repeat(40)
      history.forEach((h) => { h.downloadId = id })
      writeFileSync(process.env.SANCTUARY_MEDIA_AUDIT!, readFileSync(process.env.SANCTUARY_MEDIA_AUDIT!, "utf8").replace("HASH-A", id))
      downloadIds.first = id
      episodes[0].title = "Lantern Parade"
      releases["seasonNumber=2"] = [{ ...releases["seasonNumber=2"][0], infoHash: id }]
      history.push({ id: 5, eventType: "grabbed", episodeId: 14472, downloadId: id, date: "2026-07-02T00:00:00Z", sourceTitle: "The Kite Show S02E01 First 1080p", data: { guid: "first", releaseSource: "Rss" } })
      finished({ downloadId: id })
      await mod.mediaFillMissing({ service_id: 191 }, { nowMs: Date.now() })
      expect(deletes()).toEqual([REMOVED])
      expect(posts().filter((c) => c.body?.guid)).toEqual([])
      queue = []; calls = []
      const asked = await mod.mediaFillMissing({ service_id: 191, retry_blocklisted: "yes, that very one", retry_ids: [77] }, { nowMs: Date.now() })
      expect(asked.actions).toContainEqual(expect.objectContaining({ action: "grabbed", download_id: id }))
      expect(deletes()).toEqual(["/blocklist/bulk"])
      finished({ downloadId: id })
      const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: Date.now() })
      expect(deletes()).toEqual([])
      expect(out.actions).toContainEqual(expect.objectContaining({ action: "imported_by_title", download_id: id }))
    })

    it("doesn't call a named copy missing when only fetching it showed which one it is", async () => {
      rejectOldCopy()
      const out = await mod.mediaFillMissing({ service_id: 191, retry_blocklisted: "yes, that very one", retry_ids: [77] }, { nowMs: now })
      expect(out.actions).toContainEqual(expect.objectContaining({ action: "grabbed", download_id: "HASH-A" }))
      expect(out.could_not_take_back).toBeUndefined()
      expect(blocklist).toEqual([])
    })

    it("imports a repeat that only failed if it finishes", async () => {
      episodes[0].title = "Lantern Parade"
      await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
      queue = [packRow(9, 14472, { title: "The Kite Show S02E01 First 1080p", downloadId: "hash-a", status: "completed", trackedDownloadState: "importBlocked", sizeleft: 0 })]
      manual = [{ path: "/dl/Lantern.Parade.mkv", name: "Lantern Parade", quality: q, languages: langs }]
      calls = []
      const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: Date.now() })
      expect(out.actions).toContainEqual(expect.objectContaining({ action: "imported_by_title", download_id: "hash-a" }))
    })

    it("skips a known failed infoHash before grabbing", async () => {
      releases["seasonNumber=2"][0].infoHash = "HaSh-A"
      const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
      expect(posts().map((c) => c.body?.guid)).toEqual(["second"])
      expect(out.rejected_releases).toContainEqual(expect.objectContaining({ reason: "same_torrent_failed_before", last_failure: expect.objectContaining({ reason: "No files found" }) }))
    })

    it("recognizes a failed torrent by the earlier listing guid on a later fill", async () => {
      const second = releases["seasonNumber=2"].pop()
      await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
      expect(posts().map((c) => c.body?.guid)).toEqual(["first"])
      calls = []
      releases["seasonNumber=2"].push(second)
      vi.resetModules()
      mod = await import("../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")
      const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: Date.now() + 16 * 60_000 })
      expect(posts().map((c) => c.body?.guid)).toEqual(["second"])
      expect(out.rejected_releases).toContainEqual(expect.objectContaining({ reason: "same_torrent_failed_before", last_failure: expect.objectContaining({ reason: "No files found" }) }))
      expect(out.summary).toContain("same torrent that failed before")
      expect(out.summary).toContain("No files found")
    })

    it("allows the owner's retry of a known failed guid on a later fill", async () => {
      releases["seasonNumber=2"].pop()
      await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
      calls = []
      const later = { nowMs: Date.now() + 16 * 60_000 }
      const unasked = await mod.mediaFillMissing({ service_id: 191 }, later)
      expect(posts()).toEqual([])
      expect(unasked.next_step).toContain("retry_blocklisted")
      const out = await mod.mediaFillMissing({ service_id: 191, retry_blocklisted: "Please retry this copy" }, later)
      expect(posts().map((c) => c.body?.guid)).toEqual(["first"])
      expect(out.actions).toEqual([expect.objectContaining({ action: "grabbed", download_id: "HASH-A", failed_before: expect.objectContaining({ reason: "No files found" }) })])
      expect(out.summary).toContain("tried again because the asker said to")
      expect(out.summary).not.toContain("skipped before grabbing")
    })

    it.each([["known", "HASH-A", ["second"]], ["unknown until grabbed", undefined, ["first", "second"]]])("takes a fresh copy over the failed torrent even on the owner's retry: hash %s", async (_name, infoHash, guids) => {
      releases["seasonNumber=2"][0].infoHash = infoHash
      const out = await mod.mediaFillMissing({ service_id: 191, retry_blocklisted: "Please retry this copy" }, { nowMs: now })
      expect(posts().map((c) => c.body?.guid)).toEqual(guids)
      expect(out.actions.filter((a: any) => a.action === "grabbed")).toEqual([expect.objectContaining({ download_id: "HASH-B" })])
    })

    it("fetches the failed pack on the owner's retry only for the episode no fresh copy covers", async () => {
      episodes.push({ id: 14473, seasonNumber: 2, episodeNumber: 2, title: s2Titles[1], airDate: "2020-09-24", airDateUtc: "2020-09-24T07:00:00Z", hasFile: false, monitored: true })
      releases["seasonNumber=2"][0] = rel("first", "The Kite Show S02 1080p", 10, { infoHash: "HASH-A", fullSeason: true, seasonNumber: 2, mappedEpisodeInfo: [{ id: 14472 }, { id: 14473 }] })
      await mod.mediaFillMissing({ service_id: 191, retry_blocklisted: "Please retry this copy" }, { nowMs: now })
      expect(posts().map((c) => [c.body?.guid, c.body?.episodeIds])).toEqual([["second", [14472]], ["first", [14473]]])
    })

    it.each(["replacement", "no replacement", "known hash", "known hash no replacement"])("does not replace a stalled torrent with itself: %s", async (scenario) => {
      history = [{ id: 1, eventType: "grabbed", episodeId: 14472, downloadId: "hash-a", date: "2026-06-01T00:00:00Z", sourceTitle: "The Kite Show S02E01 Old" }]
      queue = [packRow(1, 14472, { title: "The Kite Show S02E01 Old", downloadId: "hash-a", sizeleft: 5914587502 })]
      if (scenario.includes("no replacement")) releases["seasonNumber=2"].pop()
      if (scenario.startsWith("known hash")) releases["seasonNumber=2"][0].infoHash = "HASH-A"
      const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
      const grabs = out.actions.filter((a: any) => a.action === "grabbed")
      const deletes = posts().filter((c) => c.method === "DELETE")
      if (scenario.includes("no replacement")) {
        expect(grabs).toEqual([])
        expect(deletes).toEqual([])
        expect(out.in_flight).toContainEqual(expect.objectContaining({ state: "stalled", download_id: "hash-a" }))
      } else {
        expect(grabs).toEqual([expect.objectContaining({ download_id: "HASH-B" })])
        expect(deletes).toHaveLength(1)
        expect(posts().findIndex((c) => c.body?.guid === "second")).toBeLessThan(posts().indexOf(deletes[0]))
      }
      expect(posts().some((c) => c.body?.guid === "first")).toBe(!scenario.startsWith("known hash"))
    })

    it("continues after the grab cap without treating repeated torrents as new or grabbing them twice", async () => {
      const first = releases["seasonNumber=2"][0]
      const second = releases["seasonNumber=2"][1]
      releases["seasonNumber=2"] = [
        first,
        { ...first, guid: "repeat-two", title: "The Kite Show S02E01 Other 1080p", seeders: 9 },
        { ...first, guid: "repeat-three", title: "The Kite Show S02E01 Again 1080p", seeders: 8 },
        second,
      ]
      downloadIds["repeat-two"] = downloadIds["repeat-three"] = "HASH-A"
      const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
      expect(out.passes).toBe(2)
      expect(posts().map((c) => c.body?.guid)).toEqual(["first", "repeat-two", "repeat-three", "second"])
      expect(out.actions.filter((a: any) => a.action === "repeated_failed_torrent")).toHaveLength(3)
      expect(out.actions.filter((a: any) => a.action === "grabbed")).toEqual([expect.objectContaining({ download_id: "HASH-B" })])
      expect(out.in_flight).toEqual([expect.objectContaining({ download_id: "HASH-B" })])
      expect(out.summary).toContain("same torrent that failed before")
    })

    it("still grabs a blocklisted copy the owner explicitly requested", async () => {
      releases["seasonNumber=2"] = [{ ...releases["seasonNumber=2"][0], infoHash: "HASH-A", rejections: ["Release is blocklisted"] }]
      blocklist = [{ id: 77, seriesId: 191, sourceTitle: releases["seasonNumber=2"][0].title }]
      const out = await mod.mediaFillMissing({ service_id: 191, retry_blocklisted: "Please retry this copy" }, { nowMs: now })
      expect(posts().find((c) => c.method === "POST")?.body.guid).toBe("first")
      expect(out.actions).toContainEqual(expect.objectContaining({ action: "grabbed", download_id: "HASH-A" }))
      expect(out.actions.some((a: any) => a.action === "repeated_failed_torrent")).toBe(false)
    })

    const addEpisode = (n: number) => { episodes.push({ id: 14471 + n, seasonNumber: 2, episodeNumber: n, title: s2Titles[n - 1], airDate: "2020-09-24", airDateUtc: "2020-09-24T07:00:00Z", hasFile: false, monitored: true }) }
    const packOf = (guid: string, seeders: number, over = {}) => rel(guid, "The Kite Show S02 1080p", seeders, { fullSeason: true, seasonNumber: 2, mappedEpisodeInfo: episodes.map((e) => ({ id: e.id })), ...over })
    const grabbedPosts = () => posts().filter((c) => c.method === "POST").map((c) => [c.body.guid, c.body.episodeIds])
    const stalledRow = (over = {}) => packRow(9, 14472, { title: "The Kite Show S02E01 Stuck", downloadId: "HASH-C", added: "2026-01-01T00:00:00Z", sizeleft: 5914587502, ...over })

    it.each(["queued", "not queued yet"])("still looks for a copy on the next fill while the repeated torrent is %s, after a restart too", async (state) => {
      const second = releases["seasonNumber=2"].pop()
      await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
      if (state === "queued") queue = [packRow(9, 14472, { title: "The Kite Show S02E01 First 1080p", downloadId: "hash-a", added: new Date().toISOString() })]
      releases["seasonNumber=2"].push(second)
      calls = []
      vi.resetModules()
      mod = await import("../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")
      Object.assign(mod.GRAB_LOOK, { forMs: 0 })
      const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: Date.now() })
      expect(posts().map((c) => [c.method, c.body?.guid])).toEqual([["POST", "second"]])
      if (state === "queued") expect(out.in_flight).toContainEqual(expect.objectContaining({ download_id: "hash-a", state: "failed_before" }))
    })

    it("counts the repeated torrent in the queue as in progress once the owner asks for it, without another grab", async () => {
      releases["seasonNumber=2"].pop()
      await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
      queue = [packRow(9, 14472, { title: "The Kite Show S02E01 First 1080p", downloadId: "hash-a", added: new Date().toISOString() })]
      calls = []
      const out = await mod.mediaFillMissing({ service_id: 191, retry_blocklisted: "Please retry this copy" }, { nowMs: Date.now() })
      expect(posts()).toEqual([])
      expect(out.summary).not.toContain("skipped before grabbing")
      expect(out.actions).toEqual([expect.objectContaining({ action: "retrying_failed_torrent", failed_before: expect.objectContaining({ reason: "No files found" }) })])
      const next = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: Date.now() })
      expect(next.in_flight).toEqual([expect.objectContaining({ download_id: "hash-a", state: "downloading" })])
    })

    it("keeps a stalled download when the owner's retry is the only other copy", async () => {
      releases["seasonNumber=2"].pop()
      releases["seasonNumber=2"][0].infoHash = "HASH-A"
      queue = [stalledRow()]
      const out = await mod.mediaFillMissing({ service_id: 191, retry_blocklisted: "Please retry this copy" }, { nowMs: now })
      expect(posts().map((c) => c.method)).toEqual(["POST"])
      expect(out.in_flight).toContainEqual(expect.objectContaining({ download_id: "HASH-C", state: "stalled" }))
    })

    it("removes nothing when the history can't say which torrent a grab became", async () => {
      queue = [stalledRow()]
      fail = (method, url) => method === "GET" && url.includes("/history/series") && posts().length > 0
      const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
      expect(posts().filter((c) => c.method === "POST")).not.toEqual([])
      expect(posts().filter((c) => c.method === "DELETE")).toEqual([])
      expect(out.actions).toContainEqual(expect.objectContaining({ action: "grabbed", download_id: null, note: expect.stringContaining("couldn't be compared") }))
    })

    it("counts the owner's retry of a pack for the episodes no fresh copy is left for", async () => {
      addEpisode(2)
      releases["seasonNumber=2"][0] = packOf("first", 10)
      const out = await mod.mediaFillMissing({ service_id: 191, retry_blocklisted: "Please retry this copy" }, { nowMs: now })
      expect(out.actions.filter((a: any) => a.action === "grabbed")).toEqual([
        expect.objectContaining({ download_id: "HASH-A", episodes: ["S02E02"], failed_before: expect.anything() }),
        expect.objectContaining({ download_id: "HASH-B", episodes: ["S02E01"] }),
      ])
      expect(out.not_found).toEqual([])
    })

    it("takes a fresh copy before a blocklisted pack on the owner's retry", async () => {
      addEpisode(2)
      history = []
      releases["seasonNumber=2"][0] = packOf("first", 10, { rejections: ["Release is blocklisted"] })
      blocklist = [{ id: 77, seriesId: 191, sourceTitle: "The Kite Show S02 1080p" }]
      await mod.mediaFillMissing({ service_id: 191, retry_blocklisted: "Please retry this copy" }, { nowMs: now })
      expect(grabbedPosts()).toEqual([["second", [14472]], ["first", [14473]]])
    })

    it.each(["HASH-P", undefined])("knows a queued pack also holds another episode instead of calling it new: hash %s", async (infoHash) => {
      addEpisode(2)
      history = [{ id: 1, eventType: "grabbed", episodeId: 14473, downloadId: "HASH-P", date: "2026-06-01T00:00:00Z", sourceTitle: "Kite Show Pack" }]
      queue = [stalledRow(), packRow(10, 14473, { title: "Kite Show Pack", downloadId: "HASH-P", added: new Date(now).toISOString(), timeleft: "01:00:00" })]
      releases["seasonNumber=2"] = [packOf("first", 10, { infoHash })]
      downloadIds.first = "HASH-P"
      const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
      expect(out.actions.some((a: any) => a.action === "grabbed")).toBe(false)
      expect(posts().filter((c) => c.method === "DELETE")).toEqual([])
    })

    describe("still in the queue", () => {
      const repeatRow = () => packRow(8, 14472, { title: "The Kite Show S02E01 First 1080p", downloadId: "hash-a", added: new Date().toISOString() })
      let second: any
      beforeEach(async () => {
        second = releases["seasonNumber=2"].pop()
        await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
        queue = [repeatRow()]
        calls = []
      })
      const retry = () => mod.mediaFillMissing({ service_id: 191, retry_blocklisted: "Please retry this copy" }, { nowMs: Date.now() })

      it.each(["HASH-A", undefined])("is not called new for another episode, and replaces nothing there: hash %s", async (infoHash) => {
        addEpisode(2)
        queue.push(stalledRow({ episodeId: 14473 }))
        history.push({ id: 5, eventType: "grabbed", episodeId: 14473, downloadId: "HASH-C", date: "2026-01-01T00:00:00Z", sourceTitle: "The Kite Show S02E02 Stuck" })
        releases["seasonNumber=2"] = [rel("other", "The Kite Show S02E02 1080p", 10, { infoHash, seasonNumber: 2, episodeNumbers: [2], mappedEpisodeInfo: [{ id: 14473 }] })]
        downloadIds.other = "HASH-A"
        const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: Date.now() })
        expect(out.actions.some((a: any) => a.action === "grabbed")).toBe(false)
        expect(posts().filter((c) => c.method === "DELETE")).toEqual([])
        expect(out.in_flight).toContainEqual(expect.objectContaining({ download_id: "hash-a", state: "failed_before" }))
      })

      it("is not resumed on the owner's retry when the search failed, so a fresh copy is still taken later", async () => {
        fail = (method, url) => method === "GET" && url.includes("/release")
        const out = await retry()
        expect(out.actions).toEqual([])
        expect(out.in_flight).toContainEqual(expect.objectContaining({ state: "failed_before" }))
        fail = null
        releases["seasonNumber=2"].push(second)
        await mod.mediaFillMissing({ service_id: 191 }, { nowMs: Date.now() })
        expect(grabbedPosts()).toEqual([["second", [14472]]])
      })

      it.each(["HASH-A", undefined])("is resumed on the owner's retry for an episode it never failed for: hash %s", async (infoHash) => {
        episodes = []
        addEpisode(2)
        releases["seasonNumber=2"] = [rel("other", "The Kite Show S02E02 1080p", 10, { infoHash, seasonNumber: 2, episodeNumbers: [2], mappedEpisodeInfo: [{ id: 14473 }] })]
        downloadIds.other = "HASH-A"
        const out = await retry()
        expect(out.actions).toEqual([expect.objectContaining({ action: "retrying_failed_torrent", episodes: ["S02E02"] })])
        expect(out.summary).not.toContain("No usable release found")
      })

      it("counts as in progress once somebody grabs it by hand", async () => {
        history.push({ id: 95_000, eventType: "grabbed", episodeId: 14472, downloadId: "HASH-A", date: new Date().toISOString(), sourceTitle: "The Kite Show S02E01 First 1080p", data: { guid: "first" } })
        releases["seasonNumber=2"].push(second)
        const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: Date.now() })
        expect(posts()).toEqual([])
        expect(out.in_flight).toEqual([expect.objectContaining({ download_id: "hash-a", state: "downloading" })])
      })

      it("shows once, as retrying, when the owner's retry turns out to be it", async () => {
        releases["seasonNumber=2"][0] = { ...releases["seasonNumber=2"][0], guid: "third" }
        downloadIds.third = "HASH-A"
        const out = await retry()
        expect(out.in_flight).toEqual([expect.objectContaining({ download_id: "hash-a", state: "retrying" })])
        expect(out.summary).not.toContain("another copy is looked for")
      })
    })

    it("does not mistake another episode's failure for this episode's", async () => {
      history[1].episodeId = 999
      releases["seasonNumber=2"][0].infoHash = "HASH-A"
      const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
      expect(posts().map((c) => c.body?.guid)).toEqual(["first"])
      expect(out.actions).toContainEqual(expect.objectContaining({ action: "grabbed", download_id: "HASH-A" }))
    })
  })

  describe("titles that several episodes share", () => {
    const ep = (id: number, seasonNumber: number, episodeNumber: number, title: string, over: Record<string, unknown> = {}) => ({ id, seasonNumber, episodeNumber, title, airDate: "2020-09-24", airDateUtc: "2020-09-24T07:00:00Z", hasFile: false, monitored: false, ...over })
    const pick = (guid: string, title: string, seeders: number, id: number, over: Record<string, unknown> = {}) => rel(guid, title, seeders, { seasonNumber: Number(/S(\d+)/.exec(title)![1]), episodeNumbers: [Number(/E(\d+)/.exec(title)![1])], mappedEpisodeInfo: [{ id }], ...over })
    const grabbed = () => calls.filter((c) => c.method === "POST" && c.url.includes("/release")).map((c) => c.body.guid)
    beforeEach(() => {
      // Seasons 1 and 2 both have a "Kite Night Gala" and a "Week 3"; only season 2's are monitored, and neither is on the shelf.
      episodes = [ep(301, 1, 3, "Week 3"), ep(302, 1, 4, "Kite Night Gala"), ep(401, 2, 3, "Week 3", { monitored: true }), ep(402, 2, 4, "Kite Night Gala", { monitored: true }), ep(403, 2, 5, "Tartine", { hasFile: true })]
    })

    it.each([["Week 3", 3, 301, 401], ["Kite Night Gala", 4, 302, 402]])("never grabs season 1's %s for season 2", async (title, n, first, second) => {
      releases = { "seasonNumber=2": [pick("wrong", `The Kite Show S01E0${n} ${title} 1080p WEB-DL`, 90, first), pick("right", `The Kite Show S02E0${n} ${title} 1080p WEB-DL`, 2, second)] }
      const out = await mod.mediaFillMissing({ series: "kite show" }, { nowMs: now })
      expect(grabbed()).toEqual(["right"])
      expect(out.actions[0]).toMatchObject({ matched_by: "sonarr_parse", episodes: [`S02E0${n}`] })
      expect(out.rejected_releases).toContainEqual(expect.objectContaining({ title: expect.stringContaining("S01E0"), reason: "holds_other_episodes" }))
    })

    it("knows the other season's titles even when one season was asked for", async () => {
      releases = { "seasonNumber=2": [pick("wrong", "The Kite Show S01E04 Kite Night Gala 1080p WEB-DL", 90, 302)] }
      await mod.mediaFillMissing({ series: "kite show", season_number: 2 }, { nowMs: now })
      expect(grabbed()).toEqual([])
    })

    it("does not take a counter for a name when the other season spells it out", () => {
      const spelled = ep(301, 1, 11, "Week Eleven")
      const wanted = ep(401, 2, 11, "Week 11")
      const ctx = { seriesId: 191, seriesTitle: "The Kite Show", wanted: [wanted], have: [], episodes: [spelled, wanted] }
      expect(mod.matchReleaseToEpisodes(pick("w", "The Kite Show S01E11 Week 11 1080p", 5, 301), ctx)).toEqual({ reject: "holds_other_episodes" })
      expect(mod.matchReleaseToEpisodes(pick("r", "The Kite Show S02E11 Week 11 1080p", 5, 401), ctx)).toEqual({ episode_ids: [401], basis: "sonarr_parse" })
    })

    it("takes the longer title when one title is part of another, and a unique title over wrong numbering", () => {
      const gala = ep(401, 2, 1, "Kite Night Gala")
      const returns = ep(402, 2, 2, "Kite Night Gala Returns")
      const ctx = { seriesId: 191, seriesTitle: "The Kite Show", wanted: [gala], have: [], episodes: [gala, returns] }
      expect(mod.matchReleaseToEpisodes(rel("a", "The Kite Show S02E02 Kite Night Gala Returns 1080p", 5), ctx)).toEqual({ reject: "holds_other_episodes" })
      expect(mod.matchReleaseToEpisodes(rel("b", "The Kite Show S09E09 Kite Night Gala 1080p", 5), ctx)).toEqual({ episode_ids: [401], basis: "episode_title" })
    })

    it.each([
      ["Blind Kites, Part Two", "Blind Kites, Part 2", "Blind Kites Part 2"],
      ["Night Two Results", "Night 2 Results", "Night 2 Results"],
      ["Live Finale (2)", "Live Finale", "Live Finale"],
      ["Grand Kite Pt. II", "Grand Kite", "Grand Kite Part II"],
      ["Semi-Finals", "Semifinals", "Semifinals"],
      ["Grey Kites Fly", "Gray Kites Fly", "Gray Kites Fly"],
      ["Week Sixteen", "Week 16", "Week 16"],
      ["Kites of Twenty-One", "Kites of 21", "Kites of 21"],
      ["Kite Gala", "Kite Gala 2", "Kite Gala 2"],
    ])("does not tell %s from %s by name", (other, own, inName) => {
      const first = ep(301, 1, 2, other)
      const wanted = ep(401, 2, 2, own)
      const ctx = { seriesId: 191, seriesTitle: "The Kite Show", wanted: [wanted], have: [], episodes: [first, wanted] }
      expect(mod.matchReleaseToEpisodes(pick("w", `The Kite Show S01E02 ${inName} 1080p`, 5, 301), ctx)).toEqual({ reject: "holds_other_episodes" })
      expect(mod.matchReleaseToEpisodes(pick("r", `The Kite Show S02E02 ${inName} 1080p`, 5, 401), ctx)).toMatchObject({ episode_ids: [401] })
    })

    it("does not take one episode named by season and year for the whole season", () => {
      const all = [ep(401, 2, 3, "Week 3"), ep(402, 2, 4, "Week 4")]
      const match = (title: string, wanted = all) => mod.matchReleaseToEpisodes(rel("p", title, 5), { seriesId: 191, seriesTitle: "The Kite Show", wanted, have: [], episodes: all })
      expect(match("The Kite Show Season 2 2020 Week 3 1080p")).toEqual({ episode_ids: [401], basis: "season_and_air_year" })
      expect(match("The Kite Show Season 2 2020 Week 3 1080p", [all[1]])).toEqual({ reject: "no_episode_match" })
      expect(match("The Kite Show Season 2 2020 Week Three 1080p")).toEqual({ episode_ids: [401], basis: "season_and_air_year" })
      expect(match("The Kite Show Season 2 2020 1080p")).toEqual({ episode_ids: [401, 402], basis: "season_and_air_year" })
    })

    it("still takes a title over wrong numbering when the numbered episode is clearly another one", () => {
      const match = (title: string, episodes: any[], mapped: number) => mod.matchReleaseToEpisodes(pick("t", title, 5, mapped), { seriesId: 191, seriesTitle: "The Kite Show", wanted: [episodes[1]], have: [], episodes })
      const byTitle = { episode_ids: [401], basis: "episode_title" }
      expect(match("The Kite Show S02E04 Kite Wedding 1080p", [ep(400, 2, 4, "Kite Weekend"), ep(401, 2, 5, "Kite Wedding")], 400)).toEqual(byTitle)
      expect(match("The Kite Show S02E04 Kite Gala Part 2 1080p", [ep(400, 2, 4, "Kite Gala Part 1"), ep(401, 2, 5, "Kite Gala Part 2")], 400)).toEqual(byTitle)
      expect(match("The Kite Show S09E09 Kite Gala 2 1080p", [ep(400, 2, 4, "Kite Gala"), ep(401, 2, 5, "Kite Gala 2")], 999)).toEqual(byTitle)
      expect(match("The Kite Show S02E04 Tartine 1080p", [ep(400, 2, 4, "X"), ep(401, 2, 5, "Tartine")], 400)).toEqual(byTitle)
    })

    it.each([["Week 3"], ["Episode Three"], ["Disney Kites 1"]])("lets the number decide when the numbered episode is only called %s", (title) => {
      const all = [ep(301, 1, 3, title), ep(401, 2, 5, "Disney Kites 2")]
      const ctx = { seriesId: 191, seriesTitle: "The Kite Show", wanted: [all[1]], have: [], episodes: all }
      expect(mod.matchReleaseToEpisodes(pick("w", "The Kite Show S01E03 Disney Kites 2 1080p", 5, 301), ctx)).toEqual({ reject: "holds_other_episodes" })
      expect(mod.matchReleaseToEpisodes(pick("r", "The Kite Show S02E05 Disney Kites 2 1080p", 5, 401), ctx)).toMatchObject({ episode_ids: [401] })
    })

    it.each(["The Kite Show 1x03 Gray Kites Fly 1920x1080", "The Kite Show S01.E03 Gray Kites Fly", "The_Kite_Show_S01E03_Gray_Kites_Fly", "The Kite Show S01E02E03 Gray Kites Fly", "The Kite Show S01E02-E03 Gray Kites Fly"])("reads the number in %s before importing it", async (name) => {
      episodes = [ep(301, 1, 3, "Grey Kites Fly"), ep(401, 2, 3, "Gray Kites Fly", { monitored: true })]
      queue = [packRow(9, 401, { sizeleft: 0, status: "completed", trackedDownloadState: "importBlocked", downloadId: "D1", title: "The Kite Show" })]
      manual = [{ path: "/d/a.mkv", name, quality: q, languages: langs }]
      await mod.mediaFillMissing({ series: "kite show" }, { nowMs: now })
      expect(calls.filter((c) => c.method === "POST" && c.url.includes("/command") && c.body.files)).toEqual([])
    })

    it("does not import a file its number gives to another season's nearly same title", async () => {
      episodes = [ep(301, 1, 3, "Grey Kites Fly"), ep(401, 2, 3, "Gray Kites Fly", { monitored: true })]
      queue = [packRow(9, 401, { sizeleft: 0, status: "completed", trackedDownloadState: "importBlocked", downloadId: "D1", title: "The Kite Show" })]
      manual = [{ path: "/d/a.mkv", name: "The Kite Show S01E03 Gray Kites Fly 1080p", quality: q, languages: langs }]
      await mod.mediaFillMissing({ series: "kite show" }, { nowMs: now })
      expect(calls.filter((c) => c.method === "POST" && c.url.includes("/command") && c.body.files)).toEqual([])
      manual = [{ path: "/d/a.mkv", name: "The Kite Show S02E03 Gray Kites Fly 1080p", quality: q, languages: langs }]
      await mod.mediaFillMissing({ series: "kite show" }, { nowMs: now })
      expect(calls.filter((c) => c.method === "POST" && c.url.includes("/command") && c.body.files)).toHaveLength(1)
    })

    it("imports a shared title only into the episode whose number the file carries", async () => {
      queue = [packRow(9, 401, { sizeleft: 0, status: "completed", trackedDownloadState: "importBlocked", downloadId: "D1", title: "The Kite Show" })]
      const importOf = async (name: string) => {
        calls = []
        manual = [{ path: "/d/a.mkv", name, quality: q, languages: langs }]
        await mod.mediaFillMissing({ series: "kite show" }, { nowMs: now })
        return calls.find((c) => c.method === "POST" && c.url.includes("/command"))?.body.files.map((f: any) => f.episodeIds)
      }
      expect(await importOf("The Kite Show S01E03 Week 3 1080p")).toBeUndefined()
      expect(await importOf("The Kite Show Week 3 1080p")).toBeUndefined()
      expect(await importOf("The Kite Show S02E03E04 Week 3 1080p")).toBeUndefined()
      expect(await importOf("The Kite Show S02E03 Week 3 1080p")).toEqual([[401]])
    })
  })

  describe("a seeded copy that is only blocklisted", () => {
    const choices = () => JSON.parse(readFileSync(join(dirname(process.env.SANCTUARY_MEDIA_STATE!), "blocklisted-choices.json"), "utf8"))
    it("names it with its seeders instead of saying nothing was found, and leaves the choice for the sweep", async () => {
      blockThePack()
      releases["seasonNumber=2"].find((r: any) => r.guid === "g-2020").seeders = 6
      const out = await mod.mediaFillMissing({ series: "kite show" }, { nowMs: now })
      expect(out.summary).toContain("The Kite Show [Season 2] (2020) [WEB DL 1080p] (6 seeders) for S02E01")
      expect(out.summary).toContain("the owner's choice")
      expect(out.summary).not.toContain("No usable release")
      expect(Object.keys(out)[0]).toBe("summary")
      const mine = { at: now, blocklist_ids: [77], seeders: 6, fetched: 0, episode_ids: [14472, 14473, 14474, 14475, 14476] }
      expect(choices()).toEqual({ 191: [mine] })
      // Looking at another season leaves this one's choice alone.
      await mod.mediaFillMissing({ series: "kite show", season_number: 1 }, { nowMs: now })
      expect(choices()).toEqual({ 191: [mine] })
      // Once the episodes are here there is nothing left to choose.
      episodes = episodes.map((e) => ({ ...e, hasFile: true }))
      await mod.mediaFillMissing({ series: "kite show" }, { nowMs: now })
      expect(choices()).toEqual({})
    })
    describe("that was fetched before", () => {
      const name = "The Kite Show [Season 2] (2020) [WEB DL 1080p]"
      const HASH = "a".repeat(40)
      const [first, second, third, fourth, fifth] = [14472, 14473, 14474, 14475, 14476] as const
      const all = [first, second, third, fourth, fifth]
      const event = (eventType: string, episodeId: number, downloadId: string | undefined, sourceTitle = name) => ({ id: 1000 + history.length, eventType, episodeId, downloadId, sourceTitle, date: "2026-08-01T00:00:00Z" })
      const grabbedOnce = (downloadId: string | undefined, title = name) => { for (const id of all) history.push(event("grabbed", id, downloadId, title)) }
      const imported = (ids: readonly number[], downloadId: string) => { for (const id of ids) history.push(event("downloadFolderImported", id, downloadId, `Kite.S02.${id}`)) }
      const fill = (over: Record<string, unknown> = {}) => mod.mediaFillMissing({ series: "kite show", ...over }, { nowMs: now })
      const grabs = () => calls.filter((c) => c.method === "POST" && c.url.includes("/release"))
      const listing = () => releases["seasonNumber=2"]!.find((r: any) => r.guid === "g-2020")
      beforeEach(() => {
        blockThePack()
        listing().seeders = 255
      })

      it("isn't offered, or fetched on a yes, for episodes it was imported without", async () => {
        grabbedOnce(HASH)
        grabbedOnce(HASH)
        imported([first, second, third], HASH.toUpperCase())
        episodes = episodes.map((e) => ({ ...e, hasFile: e.hasFile || [first, second, third].includes(e.id) }))
        const out = await fill()
        expect(() => choices()).toThrow()
        expect(out.blocklisted_matches).toBeUndefined()
        expect(out.copies_without_them).toEqual([{ title: name, episodes_it_brought: 3, episodes: ["S02E04", "S02E05"] }])
        expect(out.summary).toContain(`${name} was fetched before and didn't bring S02E04, S02E05, so it isn't tried for them again.`)
        await fill({ retry_blocklisted: "yes, try it again" })
        expect(grabs()).toEqual([])
        episodes = episodes.map((e) => ({ ...e, hasFile: e.hasFile || e.id === fourth }))
        expect((await fill()).summary).toContain("didn't bring S02E05, so it isn't tried for it again.")
      })
      const audited = (line: Record<string, unknown>) => appendFileSync(process.env.SANCTUARY_MEDIA_AUDIT!, `${JSON.stringify({ at: "2026-08-02T00:00:00Z", ...line })}\n`)
      it("is a question, not turned down, when the file it brought was lost", async () => {
        grabbedOnce(HASH)
        imported([first], HASH)
        audited({ action: "reject_file", result: "not_rejected", files: [{ grab: { download_id: HASH } }] })
        const out = await fill()
        expect(choices()[191]).toMatchObject([{ fetched: 1, episode_ids: [first] }])
        expect(out.blocklisted_matches[0].turned_down).toBeUndefined()
      })
      it("stays possible for episodes it was never fetched for, or that had another file when it came", async () => {
        history.push(event("grabbed", first, HASH), event("downloadFolderImported", first, HASH))
        episodes = episodes.map((e) => ({ ...e, hasFile: e.hasFile || e.id === first }))
        const out = await fill()
        expect(out.copies_without_them).toBeUndefined()
        expect(choices()[191]).toMatchObject([{ fetched: 0, episode_ids: [second, third, fourth, fifth] }])
        history = []
        imported([second], "an earlier copy")
        grabbedOnce(HASH)
        imported([first], HASH)
        expect((await fill()).copies_without_them[0].episodes).toEqual(["S02E03", "S02E04", "S02E05"])
        expect(choices()[191]).toMatchObject([{ fetched: 1, episode_ids: [second] }])
      })
      it("is the only one a yes fetches when another copy was turned down", async () => {
        const refused = "The Kite Show [Season 2] (2020) [WEB DL 720p]"
        listing().seeders = 6
        releases["seasonNumber=2"]!.push({ ...listing(), guid: "g-refused", title: refused, seeders: 255 })
        blocklist.push({ id: 79, seriesId: 191, sourceTitle: refused })
        grabbedOnce(HASH)
        grabbedOnce("b".repeat(40), refused)
        audited({ action: "turned_down", download_ids: ["b".repeat(40)] })
        const out = await fill()
        expect(choices()[191]).toMatchObject([{ blocklist_ids: [77] }])
        expect(out.next_step).toContain("retry_ids")
        // Leaving the other one alone is no failure.
        expect((await fill({ retry_blocklisted: "yes, try it again" })).next_step).not.toContain("could not take")
        expect(grabs().map((c) => c.body.guid)).toEqual(["g-2020"])
        expect(blocklist.map((b) => b.id)).toEqual([78, 79])
      })
      it("isn't asked about again for a file that was rejected, but is fetched when somebody names it", async () => {
        grabbedOnce(HASH)
        imported([first], HASH)
        audited({ action: "reject_file", files: [{ grab: null }, { grab: { download_id: HASH } }] })
        releases["seasonNumber=2"]!.push({ ...listing(), guid: "g-2020-b" })
        const out = await fill()
        expect(() => choices()).toThrow()
        expect(out.blocklisted_matches).toEqual([{ title: name, seeders: 255, episodes: ["S02E01"], blocklist_ids: [77], fetched_before: 1, turned_down: true }])
        expect(out.summary).toContain("(255 seeders, turned down before) for S02E01")
        expect(out.copies_without_them).toHaveLength(1)
        expect((await fill({ retry_blocklisted: "yes, that one after all", retry_ids: [5] })).next_step).toContain("No copy listed now has the id 5")
        expect((await fill({ retry_blocklisted: "yes, get them" })).next_step).toContain("retry_ids")
        expect(grabs()).toEqual([])
        await fill({ retry_blocklisted: "yes, that one after all", retry_ids: [77] })
        expect(grabs().map((c) => c.body.episodeIds)).toEqual([[first]])
      })
      it("is still a question when it never got onto the shelf, with how often it was fetched", async () => {
        grabbedOnce(HASH)
        grabbedOnce(HASH)
        grabbedOnce(undefined)
        imported([first], "another download")
        const out = await fill()
        expect(choices()).toEqual({ 191: [{ at: now, blocklist_ids: [77], seeders: 255, fetched: 2, episode_ids: all }] })
        expect(out.blocklisted_matches[0]).toMatchObject({ fetched_before: 2 })
        expect(out.blocklisted_matches[0].turned_down).toBeUndefined()
      })
      it("is still a question when only its latest fetch died, whatever an earlier one brought", async () => {
        history.push(event("grabbed", first, HASH), event("downloadFolderImported", first, HASH), { ...event("grabbed", second, HASH), date: "2026-08-20T00:00:00Z" })
        episodes = episodes.map((e) => ({ ...e, hasFile: e.hasFile || e.id !== second }))
        expect((await fill()).copies_without_them).toBeUndefined()
        expect(choices()[191]).toMatchObject([{ fetched: 1, episode_ids: [second] }])
        await fill({ retry_blocklisted: "yes" })
        expect(grabs().map((c) => c.body.episodeIds)).toEqual([[second]])
      })
      it("isn't blamed for a fetch that died before one for another episode worked", async () => {
        history.push(event("grabbed", second, HASH), { ...event("grabbed", first, HASH), date: "2026-08-20T00:00:00Z" }, { ...event("downloadFolderImported", first, HASH), date: "2026-08-21T00:00:00Z" })
        episodes = episodes.map((e) => ({ ...e, hasFile: e.hasFile || e.id !== second }))
        expect((await fill()).copies_without_them).toBeUndefined()
        expect(choices()[191]).toMatchObject([{ fetched: 1, episode_ids: [second] }])
      })
      it("is judged by what was on the shelf when it came", async () => {
        const at = (date: string, eventType: string, id: number, downloadId?: string) => ({ ...event(eventType, id, downloadId), date })
        grabbedOnce(HASH)
        imported([first, second, third], HASH)
        episodes = episodes.map((e) => ({ ...e, hasFile: e.hasFile || [first, second, third].includes(e.id) }))
        // The fourth was lost before it came, so it had room for it. The fifth was there then, and lost after.
        history.push(at("2026-01-01T00:00:00Z", "downloadFolderImported", fourth, "an earlier copy"), at("2026-03-01T00:00:00Z", "episodeFileDeleted", fourth), at("2026-08-20T00:00:00Z", "episodeFileDeleted", fifth))
        const out = await fill()
        expect(out.copies_without_them).toMatchObject([{ episodes: ["S02E04"] }])
        expect(choices()[191]).toMatchObject([{ episode_ids: [fifth] }])
      })
      describe("while its torrent is still in the download client", () => {
        const file = (id: number) => `/dl/Kite.${id}.mkv`
        const yes = { retry_blocklisted: "yes, that one after all", retry_ids: [77] }
        const imports = () => calls.filter((c) => c.method === "POST" && c.body?.name === "ManualImport").map((c) => c.body)
        const lifts = () => calls.filter((c) => c.method === "DELETE" && c.url.includes("/blocklist"))
        const refuses = (method: string, url: string) => method === "POST" && url.endsWith("/release")
        const title = () => listing().title
        /** Turned down after it brought `ids`. The client has the files still, and Sonarr puts them on the shelf when it is told to. */
        const turnedDown = (ids: readonly number[], puts = ids) => {
          grabbedOnce(HASH)
          for (const id of ids) history.push({ ...event("downloadFolderImported", id, HASH), data: { droppedPath: file(id) } } as any)
          audited({ action: "turned_down", download_ids: [HASH] })
          commandEnd = "failed"
          const base = (globalThis as any).fetch
          vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
            if (url.includes("/manualimport?")) { calls.push({ method: "GET", url }); return json(ids.filter((id) => new URL(url).searchParams.get("folder") === file(id)).map((id) => ({ path: file(id), quality: q, languages: langs }))) }
            if (init.body && JSON.parse(init.body).name === "ManualImport") episodes = episodes.map((e) => (puts.includes(e.id) ? { ...e, hasFile: true } : e))
            return base(url, init)
          })
        }

        it("goes back on the shelf from the file it brought, though Sonarr calls the command failed", async () => {
          turnedDown(all)
          const out = await fill(yes)
          expect(imports()).toEqual([expect.objectContaining({ importMode: "copy", files: all.map((id) => expect.objectContaining({ path: file(id), seriesId: 191, episodeIds: [id], downloadId: HASH })) })])
          expect(grabs()).toEqual([])
          expect(blocklist.map((b) => b.id)).toEqual([78])
          expect(out).toMatchObject({ goal_met: true, not_found: [], on_shelf: { count: 11 } })
          expect(out.actions.map((x: any) => x.action)).toEqual(["put_back_on_shelf", "removed_from_blocklist"])
          expect(out.blocklisted_matches).toBeUndefined()
        })

        it("stays turned down while its file is still being put back", async () => {
          turnedDown(all, [])
          commandEnd = null
          commands = [{ name: "ManualImport", status: "started", body: { files: all.map((id) => ({ path: file(id) })) } }]
          const out = await fill(yes)
          expect(imports()).toEqual([])
          expect(grabs()).toEqual([])
          expect(lifts()).toEqual([])
          expect(out.goal_met).toBe(false)
          expect(out.in_flight).toContainEqual(expect.objectContaining({ state: "importing", episodes: s2 }))
        })

        it("isn't put back from a file that a later fetch may have left half done", async () => {
          turnedDown([first])
          history.push({ ...event("grabbed", first, HASH), date: "2026-08-20T00:00:00Z" })
          fail = refuses
          await fill(yes)
          expect(imports()).toEqual([])
        })

        it("is fetched for the episodes its file didn't bring back", async () => {
          turnedDown([first], [first])
          episodes = episodes.map((e) => ({ ...e, hasFile: e.hasFile || ![first, second].includes(e.id) }))
          history = history.filter((h) => h.episodeId !== second)
          const out = await fill(yes)
          expect(grabs().map((c) => c.body.episodeIds)).toEqual([[second]])
          expect(out.goal_met).toBe(false)
          expect(lifts()).toHaveLength(1)
        })

        /** What Sonarr answers a grab with, and which of its clients its own test finds down. */
        const answers = (status: number, message: string, down: string | false = false) => {
          const base = (globalThis as any).fetch
          vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
            const clients = ["QBittorrent", "Deluge"].map((implementation, i) => ({ id: i + 1, implementation, enable: true }))
            const tests = clients.map((c) => ({ id: c.id, isValid: c.implementation !== down, validationFailures: c.implementation === down ? [{ errorMessage: "x".repeat(300) }] : [] }))
            if (url.endsWith("/downloadclient")) return json(clients)
            if (url.endsWith("/downloadclient/testall")) return down ? { ok: false, status: 400, text: async () => JSON.stringify(tests) } : json(tests)
            const out = await base(url, init)
            return refuses(init.method, url) ? { ok: false, status, text: async () => JSON.stringify({ message, description: "at NzbDrone" }, null, 2) } : out
          })
        }
        const QBIT = "Failed to connect to qBittorrent, check your settings."
        it.each([
          ["the client says it has it", 500, "Failure: [Failure instance: AddTorrentError: Torrent already in session (83234c", false, { why: "still in the download client", stays: true }],
          ["qBittorrent turns it away, though it works", 500, QBIT, false, { why: "most likely because it still has this torrent", stays: true }],
          ["qBittorrent turns it away, and another client is down", 500, QBIT, "Deluge", { why: "most likely because it still has this torrent", stays: true }],
          ["qBittorrent answers that it failed", 500, "Download client failed to add torrent magnet", false, { why: "most likely because it still has this torrent", stays: true }],
          ["qBittorrent is down", 500, QBIT, "QBittorrent", { why: `couldn't hand it to the download client: ${QBIT.slice(0, -1)}.`, stays: true, failed: true }],
          ["another client is down", 500, "Unable to connect to Deluge, please check your settings", false, { why: "couldn't hand it to the download client", stays: true, failed: true }],
          ["the indexer gives nothing", 409, "Getting release from indexer failed", false, { why: "The link there may be dead" }],
          ["something else is wrong", 500, "boom", false, { why: "couldn't fetch it again: boom.", failed: true }],
        ] as const)("stays turned down, with the true reason, when it can't be got: %s", async (_, status, message, down, { why, stays = false, failed = false }: any) => {
          turnedDown([])
          answers(status, message, down)
          const out = await fill(yes)
          expect(grabs()).toHaveLength(stays ? 1 : 2)
          expect(lifts()).toHaveLength(stays ? 0 : 1)
          expect(blocklist.map((b) => b.id)).toEqual(stays ? [77, 78] : [78, 500])
          expect(out.could_not_take_back).toEqual([expect.objectContaining({ title: title(), episodes: s2, still_on_blocklist: true, turned_down: true, why: expect.stringContaining(why) })])
          const held = /still (?:in|has)/u.test(why)
          expect(out.could_not_take_back[0].why.includes("never send anybody to remove it by hand")).toBe(held)
          expect(out.next_step.includes("changes nothing")).toBe(held)
          expect(out.summary).toContain("still marked as turned down")
          expect(out.summary).not.toContain("No usable release found")
          expect(out.actions).toEqual([])
          expect(out.errors?.length ?? 0).toBe(failed ? 1 : 0)
          // The mark holds: the next look doesn't fetch it by itself.
          calls.length = 0
          await fill({ retry_blocklisted: "yes, get them" })
          expect(grabs()).toEqual([])
        })

        it("stays turned down, with a reason for each episode, when its files don't all come back", async () => {
          turnedDown([first, second, third], [first])
          const base = (globalThis as any).fetch
          vi.stubGlobal("fetch", async (url: string, init: any = {}) => (url.includes(encodeURIComponent(file(third))) ? json([]) : base(url, init)))
          answers(500, "Torrent already in session")
          const out = await fill(yes)
          expect(out.actions).toEqual([expect.objectContaining({ action: "put_back_on_shelf", episodes: ["S02E01"] })])
          expect(out.could_not_take_back[0].why).toContain("for S02E02 Sonarr couldn't import the file it brought before, and for S02E03 the file it brought before is no longer there")
          expect(blocklist.map((b) => b.id)).toEqual([77, 78])
        })

        it("is the one that is got when it is named, though another copy would do", async () => {
          turnedDown(all)
          releases["seasonNumber=2"]!.push({ ...listing(), guid: "g-other", title: "The Kite Show [Season 2] (2020) [WEB DL 720p]", seeders: 900, rejections: [] })
          const out = await fill(yes)
          expect(grabs()).toEqual([])
          expect(out.actions.map((x: any) => x.action)).toEqual(["put_back_on_shelf", "removed_from_blocklist"])
        })

        it("names the copy that is fetched instead when the one named can't be got", async () => {
          turnedDown([])
          releases["seasonNumber=2"]!.push({ ...listing(), guid: "g-other", title: "The Kite Show [Season 2] (2020) [WEB DL 720p]", seeders: 900, rejections: [] })
          const base = (globalThis as any).fetch
          vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
            const out = await base(url, init)
            return refuses(init.method, url) && JSON.parse(init.body).guid === "g-2020" ? { ok: false, status: 500, text: async () => "Torrent already in session" } : out
          })
          const out = await fill(yes)
          expect(grabs().map((c) => c.body.guid)).toEqual(["g-2020", "g-other"])
          expect(out.could_not_take_back).toEqual([expect.objectContaining({ title: title(), fetched_instead: "The Kite Show [Season 2] (2020) [WEB DL 720p]", turned_down: true })])
          expect(out.summary).toContain("Another copy was fetched instead: The Kite Show [Season 2] (2020) [WEB DL 720p].")
        })

        it.each([[true, [78, 501]], [false, [78]]])("is reported once, as the blocklist has it, when two indexers list it (marked again: %s)", async (marked, left) => {
          turnedDown([])
          releases["seasonNumber=2"]!.push({ ...listing(), guid: "g-2020-b" })
          fail = (method, url) => refuses(method, url) || (!marked && url.includes("/history/failed/"))
          const out = await fill(yes)
          expect(blocklist.map((b) => b.id)).toEqual(left)
          expect(out.could_not_take_back).toEqual([expect.objectContaining({ still_on_blocklist: marked, turned_down: marked })])
        })

        it("says when Sonarr's own search for another copy was left off", async () => {
          turnedDown([])
          answers(409, "Getting release from indexer failed")
          const base = (globalThis as any).fetch
          let on = true
          vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
            if (!url.includes("/config/downloadclient")) return base(url, init)
            if (!init.body) return json({ id: 1, autoRedownloadFailed: on })
            if (JSON.parse(init.body).autoRedownloadFailed) return { ok: false, status: 503, text: async () => "" }
            on = false
            return json({})
          })
          expect((await fill(yes)).summary).toContain("couldn't be turned on again")
        })

        it("leaves a download alone that did start though Sonarr's answer got lost", async () => {
          turnedDown([])
          downloadIds["g-2020"] = "c".repeat(40)
          const base = (globalThis as any).fetch
          vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
            const out = await base(url, init)
            if (refuses(init.method, url)) throw new Error("fetch failed")
            return out
          })
          const out = await fill(yes)
          expect(grabs()).toHaveLength(1)
          expect(calls.filter((c) => c.url.includes("/history/failed/"))).toEqual([])
          expect(out.actions.map((x: any) => x.action)).toEqual(["removed_from_blocklist", "grabbed"])
          expect(out.could_not_take_back).toBeUndefined()
        })

        it("isn't fetched twice, or called impossible, while nobody knows whether it started", async () => {
          turnedDown([])
          releases["seasonNumber=2"]!.push({ ...listing(), guid: "g-2020-b" }, { ...listing(), guid: "g-other", title: "The Kite Show [Season 2] (2020) [WEB DL 720p]", seeders: 900, rejections: [] })
          const base = (globalThis as any).fetch
          vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
            if (refuses(init.method, url) && grabs().length) { calls.push({ method: "POST", url }); return { ok: false, status: 500, text: async () => "Torrent already in session" } }
            if (refuses(init.method, url)) { calls.push({ method: "POST", url }); throw new Error("fetch failed") }
            return base(url, init)
          })
          const out = await fill(yes)
          expect(grabs()).toHaveLength(1)
          expect(out.could_not_take_back).toEqual([expect.objectContaining({ why: expect.stringContaining("isn't known") })])
          expect(out.summary).not.toContain("only once that torrent is gone")
          expect(out.next_step).toMatch(/isn't known\. Wait a few minutes/u)
        })

        it("is still spoken of when it isn't listed any more and another copy is fetched", async () => {
          turnedDown([])
          releases["seasonNumber=2"] = [{ ...listing(), guid: "g-other", title: "The Kite Show [Season 2] (2020) [WEB DL 720p]", rejections: [] }]
          const out = await fill(yes)
          expect(grabs().map((c) => c.body.guid)).toEqual(["g-other"])
          expect(out.could_not_take_back).toEqual([expect.objectContaining({ title: "The Kite Show [Season 2] (2020) [WEB-DL 1080p]", episodes: s2, fetched_instead: "The Kite Show [Season 2] (2020) [WEB DL 720p]" })])
          expect(out.summary).toContain("wasn't among the copies")
        })

        const OTHER = "The Kite Show [Season 2] (2020) [WEB DL 720p]"
        it("isn't blamed on the client, or on the torrent, when nothing shows which it is", async () => {
          for (const message of [QBIT, "Download client failed to add torrent magnet"]) {
            turnedDown([])
            history = history.filter((h) => h.eventType !== "grabbed")
            answers(500, message, false)
            const out = await fill(yes)
            expect(out.could_not_take_back).toEqual([expect.objectContaining({ still_on_blocklist: true, why: expect.stringContaining("doesn't say whether the client is failing or already has this torrent") })])
            expect(out.could_not_take_back[0].why).not.toContain("not about this copy")
          }
        })

        it("is still spoken of when only another episode's copy is fetched", async () => {
          turnedDown([])
          const e1 = { ...episodes[0], id: 14001, seasonNumber: 1, episodeNumber: 1, hasFile: false, monitored: true, title: "Lift Off" }
          episodes = [...episodes.filter((e) => e.seasonNumber !== 1), e1]
          releases["seasonNumber=2"] = []
          releases["seasonNumber=1"] = [rel("g-one", "The Kite Show S01E01 1080p", 50, { seasonNumber: 1, episodeNumbers: [1], mappedEpisodeInfo: [{ id: e1.id }] })]
          const out = await fill(yes)
          expect(grabs().map((c) => c.body.guid)).toEqual(["g-one"])
          expect(out.could_not_take_back).toEqual([expect.objectContaining({ blocklist_id: 77, why: "It wasn't among the copies this look could fetch." })])
          expect(out.could_not_take_back[0]).not.toHaveProperty("fetched_instead")
        })

        it("is still spoken of when its id is gone and another copy is fetched", async () => {
          turnedDown([])
          releases["seasonNumber=2"] = [{ ...listing(), guid: "g-other", title: OTHER, rejections: [] }]
          const out = await fill({ ...yes, retry_ids: [9999] })
          expect(grabs()).toHaveLength(1)
          expect(out.next_step).toContain("has the id 9999")
        })

        it("isn't called both missing and fetched when another torrent has its name", async () => {
          turnedDown([])
          history = []
          releases["seasonNumber=2"] = [{ ...listing(), guid: "g-same-name", infoHash: "d".repeat(40), rejections: [] }]
          const out = await fill(yes)
          expect(grabs().map((c) => c.body.guid)).toEqual(["g-same-name"])
          expect(out.could_not_take_back[0].why).toContain("same name, which seems to be another torrent, was fetched")
          expect(out.summary).not.toContain("Another copy was fetched instead")
        })

        it("lets nothing else be fetched while an ordinary copy may be on its way", async () => {
          turnedDown([])
          releases["seasonNumber=2"]!.push({ ...listing(), guid: "g-other", title: OTHER, seeders: 900, rejections: [] }, { ...listing(), guid: "g-third", title: "The Kite Show [Season 2] (2020) [WEB DL 480p]", seeders: 9, rejections: [] })
          const base = (globalThis as any).fetch
          vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
            if (!refuses(init.method, url)) return base(url, init)
            const { guid } = JSON.parse(init.body)
            calls.push({ method: "POST", url, body: { guid } })
            if (guid === "g-other") throw new Error("fetch failed")
            return { ok: false, status: 500, text: async () => "Torrent already in session" }
          })
          const out = await fill(yes)
          expect(grabs().map((c) => c.body.guid)).toEqual(["g-2020", "g-other"])
          expect(out.outcome_unknown).toEqual([{ title: OTHER, episodes: s2 }])
          expect(out.next_step).toMatch(/isn't known\. Wait a few minutes/u)
        })

        it("has one outcome when one indexer's link is dead and another's works", async () => {
          blocklist = []
          grabbedOnce(HASH)
          history.push({ ...event("downloadFailed", first, HASH), data: { message: "stuck" } } as any)
          Object.assign(listing(), { infoHash: HASH, rejections: [] })
          releases["seasonNumber=2"] = [listing(), { ...listing(), guid: "g-2020-b", seeders: 9 }]
          downloadIds["g-2020-b"] = HASH
          const base = (globalThis as any).fetch
          vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
            if (!refuses(init.method, url) || JSON.parse(init.body).guid !== "g-2020") return base(url, init)
            calls.push({ method: "POST", url, body: JSON.parse(init.body) })
            return { ok: false, status: 409, text: async () => "Getting release from indexer failed" }
          })
          const out = await fill({ retry_blocklisted: "yes, try it again" })
          expect(grabs().map((c) => c.body.guid)).toEqual(["g-2020", "g-2020-b"])
          expect(out.actions.map((x: any) => x.action)).toEqual(["grabbed"])
          expect(out.could_not_take_back).toBeUndefined()
        })

        it("claims nothing about the blocklist when that can't be read after marking it", async () => {
          turnedDown([])
          fail = (method, url) => refuses(method, url) || (method === "GET" && url.includes("/blocklist") && calls.some((c) => c.url.includes("/history/failed/")))
          const out = await fill(yes)
          expect(out.could_not_take_back[0]).not.toHaveProperty("still_on_blocklist")
          expect(out.could_not_take_back[0].why).toContain("couldn't be read")
        })

        it("loses its mark once a file that came late is on the shelf", async () => {
          turnedDown([])
          Object.assign(blocklist[0], { date: "2026-08-02T00:00:00Z", episodeIds: all })
          for (const id of all) history.push({ ...event("downloadFolderImported", id, HASH), date: "2026-08-03T00:00:00Z" })
          expect((await fill()).actions).toEqual([])
          episodes = episodes.map((e) => ({ ...e, hasFile: e.hasFile || all.includes(e.id) }))
          expect((await fill()).actions).toEqual([expect.objectContaining({ action: "removed_from_blocklist", note: expect.stringContaining("on the shelf again") })])
          expect(blocklist.map((b) => b.id)).toEqual([78])
        })

        it("keeps its mark when what is on the shelf came before it was marked", async () => {
          turnedDown([])
          Object.assign(blocklist[0], { date: "2026-08-04T00:00:00Z", episodeIds: all })
          for (const id of all) history.push({ ...event("downloadFolderImported", id, HASH), date: "2026-08-03T00:00:00Z" })
          episodes = episodes.map((e) => ({ ...e, hasFile: e.hasFile || all.includes(e.id) }))
          expect((await fill()).actions).toEqual([])
          expect(blocklist.map((b) => b.id)).toEqual([77, 78])
        })

        it("says so when it couldn't be marked again", async () => {
          turnedDown([])
          fail = (method, url) => refuses(method, url) || url.includes("/history/failed/")
          const out = await fill(yes)
          expect(out.could_not_take_back[0]).toMatchObject({ still_on_blocklist: false })
          expect(out.summary).toContain("no longer on the blocklist")
        })

        it("blames nothing on the torrent when Sonarr didn't answer", async () => {
          turnedDown([])
          const base = (globalThis as any).fetch
          vi.stubGlobal("fetch", async (url: string, init: any = {}) => { if (init.body && url.endsWith("/release")) throw new Error("fetch failed"); return base(url, init) })
          const out = await fill(yes)
          expect(out.could_not_take_back[0].why).toContain("isn't known")
          expect(out.not_found).toEqual([])
          expect(out.errors).toHaveLength(1)
          expect(blocklist.map((b) => b.id)).toEqual([77, 78])
        })

        it("stays turned down when the client takes it and Sonarr goes on ignoring it", async () => {
          turnedDown([])
          commandEnd = "completed"
          downloadIds["g-2020"] = HASH
          const out = await fill(yes)
          expect(grabs()).toHaveLength(1)
          expect(lifts()).toEqual([])
          expect(out.could_not_take_back[0]).toMatchObject({ turned_down: true, waits_for_sonarr_restart: true, why: expect.stringContaining("until Sonarr restarts") })
          expect(out.next_step).toContain("unraid_restart_container")
          expect(out.actions).toEqual([])
        })

        describe("and waits for that restart", () => {
          const other = "The Kite Show [Season 2] (2020) [WEB DL 720p]"
          let started: number
          const waits = async (setUp = () => turnedDown([])) => {
            setUp()
            commandEnd = "completed"
            downloadIds["g-2020"] = HASH
            releases["seasonNumber=2"]!.push({ ...listing(), guid: "g-other", title: other, seeders: 90, rejections: [] })
            started = Date.now() - 3_600_000
            const base = (globalThis as any).fetch
            vi.stubGlobal("fetch", async (url: string, init: any = {}) => (url.endsWith("/system/status") ? json({ startTime: new Date(started).toISOString() }) : base(url, init)))
            await fill(yes)
            calls = []
            await fill()
            expect(grabs()).toEqual([])
          }
          afterEach(() => { vi.useRealTimers() })

          it("keeps its episodes, so no second copy is fetched for them", async () => {
            await waits()
            const out = await fill()
            expect(grabs()).toEqual([])
            expect(out.in_flight).toEqual([expect.objectContaining({ title: name, state: "waits_for_sonarr_restart", episodes: s2 })])
            expect(out.summary).toContain("waits for Sonarr to restart, so nothing else is fetched for S02E01")
            expect(out.next_step).toContain("unraid_restart_container")
            // A second yes for it is for what already waits.
            const again = await fill(yes)
            expect(grabs()).toEqual([])
            expect(again.next_step).not.toContain("No copy listed now has the id")
          })

          it("gives them up once it is turned down again", async () => {
            await waits()
            audited({ at: new Date(Date.now() + 1000).toISOString(), action: "turned_down", download_ids: [HASH] })
            await fill()
            expect(grabs().map((c) => c.body.guid)).toEqual(["g-other"])
          })

          it("gives them up when Sonarr has restarted and still doesn't list it a few minutes later", async () => {
            await waits()
            started = Date.now() + 1000
            await fill()
            expect(grabs()).toEqual([])
            vi.useFakeTimers({ toFake: ["Date"] })
            vi.setSystemTime(started + 6 * 60_000)
            await fill()
            expect(grabs().map((c) => c.body.guid)).toEqual(["g-other"])
          })

          it("gives them up once it failed again", async () => {
            await waits()
            history.push({ ...event("downloadFailed", all[0]!, HASH), date: new Date(Date.now() + 1000).toISOString() })
            await fill()
            expect(grabs().map((c) => c.body.guid)).toEqual(["g-other"])
          })

          const single = "The Kite Show S02E01 [WEB DL 720p]"
          const instead = { retry_blocklisted: "take the smaller one for the first", retry_ids: [79] }
          it("gives up only the episode somebody named another copy for", async () => {
            await waits()
            blocklist.push({ id: 79, seriesId: 191, sourceTitle: single, episodeIds: [all[0]!] })
            releases["seasonNumber=2"]!.push({ ...listing(), guid: "g-single", title: single, fullSeason: false, episodeNumbers: [1], mappedEpisodeInfo: [{ id: all[0] }], seeders: 9 })
            const out = await fill(instead)
            expect(grabs().map((c) => c.body.guid)).toEqual(["g-single"])
            expect(out.in_flight).toContainEqual(expect.objectContaining({ title: name, state: "waits_for_sonarr_restart", episodes: s2.slice(1) }))
          })

          it("keeps them all when the other copy somebody named isn't listed", async () => {
            await waits()
            blocklist.push({ id: 79, seriesId: 191, sourceTitle: single, episodeIds: [all[0]!] })
            const out = await fill(instead)
            expect(grabs()).toEqual([])
            expect(out.not_found).toEqual([])
            expect(out.in_flight).toEqual([expect.objectContaining({ title: name, state: "waits_for_sonarr_restart", episodes: s2 })])
          })

          it("fetches every copy somebody named for them, also past the third", async () => {
            await waits()
            for (const [n, id] of all.entries()) {
              const title = `The Kite Show S02E0${n + 1} [WEB DL 720p]`
              blocklist.push({ id: 80 + n, seriesId: 191, sourceTitle: title, episodeIds: [id] })
              releases["seasonNumber=2"]!.push({ ...listing(), guid: `g-${n}`, title, fullSeason: false, episodeNumbers: [n + 1], mappedEpisodeInfo: [{ id }], seeders: 9 })
            }
            const out = await fill({ retry_blocklisted: "take the singles", retry_ids: all.map((_, n) => 80 + n) })
            const got = grabs().map((c) => c.body.guid)
            expect(got).not.toContain("g-other")
            expect(got.length === 5 || out.deferred.length === 5 - got.length).toBe(true)
          })

          it("goes on waiting when the other copy somebody named is the same torrent", async () => {
            await waits()
            blocklist.push({ id: 79, seriesId: 191, sourceTitle: "The Kite Show [Season 2] (2020) [WEB DL 480p]", episodeIds: [...all] })
            releases["seasonNumber=2"]!.push({ ...listing(), guid: "g-same", title: "The Kite Show [Season 2] (2020) [WEB DL 480p]", seeders: 9 })
            downloadIds["g-same"] = HASH
            await fill(instead)
            expect(grabs().map((c) => c.body.guid)).toEqual(["g-same"])
            await fill()
            expect(grabs()).toHaveLength(1)
          })

          it("isn't called unknown when it is asked for again and only failed before", async () => {
            await waits(() => { grabbedOnce(HASH); history.push(event("downloadFailed", all[0]!, HASH)) })
            expect((await fill(yes)).next_step).not.toContain("No copy listed now has the id")
            expect(grabs()).toEqual([])
          })

          it("isn't also called missing when it is asked for again and something else is fetched", async () => {
            await waits()
            const e1 = { ...episodes[0], id: 14001, seasonNumber: 1, episodeNumber: 1, hasFile: false, monitored: true, title: "Lift Off" }
            episodes = [...episodes.filter((e) => e.seasonNumber !== 1), e1]
            releases["seasonNumber=1"] = [rel("g-one", "The Kite Show S01E01 1080p", 50, { seasonNumber: 1, episodeNumbers: [1], mappedEpisodeInfo: [{ id: e1.id }] })]
            const out = await fill(yes)
            expect(grabs().map((c) => c.body.guid)).toEqual(["g-one"])
            expect(out.could_not_take_back).toBeUndefined()
          })

          it("keeps the episodes it already had when it is fetched for one more", async () => {
            const first = (hasFile: boolean) => { episodes = episodes.map((e) => (e.id === all[0] ? { ...e, hasFile } : e)) }
            first(true)
            await waits()
            first(false)
            const others = releases["seasonNumber=2"]!
            releases["seasonNumber=2"] = others.filter((r: any) => r.guid !== "g-other")
            await fill(yes)
            expect(grabs().map((c) => c.body)).toEqual([expect.objectContaining({ guid: "g-2020", episodeIds: [all[0]] })])
            releases["seasonNumber=2"] = others
            const out = await fill()
            expect(grabs()).toHaveLength(1)
            expect(out.in_flight).toEqual([expect.objectContaining({ state: "waits_for_sonarr_restart", episodes: s2 })])
          })
        })

        it("reaches the shelf after that restart, because somebody asked for it", async () => {
          turnedDown([])
          commandEnd = "completed"
          downloadIds["g-2020"] = HASH
          await fill(yes)
          queue = all.map((id, i) => packRow(900 + i, id, { downloadId: HASH, timeleft: "01:00:00", added: new Date(now).toISOString() }))
          calls = []
          const out = await fill()
          expect(calls.filter((c) => c.method === "DELETE")).toEqual([])
          expect(grabs()).toEqual([])
          expect(out.in_flight).toEqual([expect.objectContaining({ download_id: HASH, state: "downloading" })])
        })

        it("stays turned down on the next look when it was marked again under a new entry", async () => {
          turnedDown([])
          fail = refuses
          expect((await fill(yes)).could_not_take_back[0]).toMatchObject({ turned_down: true })
          expect(blocklist.map((b) => b.id)).not.toContain(77)
          expect((await fill()).blocklisted_matches[0]).toMatchObject({ turned_down: true })
        })

        it("isn't also called turned down once its files are back on the shelf", async () => {
          turnedDown(all)
          queue = all.map((id, i) => packRow(900 + i, id, { downloadId: HASH, status: "completed", trackedDownloadState: "importPending", sizeleft: 0 }))
          const out = await fill(yes)
          expect(out.actions.map((x: any) => x.action)).toEqual(["put_back_on_shelf", "removed_from_blocklist"])
          expect(out.in_flight).toEqual([])
          expect(out.summary).not.toContain("another copy is looked for")
        })

        it("is on its way once Sonarr follows it again", async () => {
          turnedDown([])
          commandEnd = "completed"
          downloadIds["g-2020"] = HASH
          const base = (globalThis as any).fetch
          vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
            if (init.body && url.endsWith("/release")) queue = all.map((id, i) => packRow(900 + i, id, { downloadId: HASH }))
            return base(url, init)
          })
          const out = await fill(yes)
          expect(out.actions.map((x: any) => x.action)).toEqual(["removed_from_blocklist", "grabbed"])
          expect(out.could_not_take_back).toBeUndefined()
        })

        it("is followed again, with nothing fetched, when it failed and Sonarr still shows it", async () => {
          grabbedOnce(HASH)
          history.push({ ...event("downloadFailed", first, HASH), data: { message: "stuck" } } as any)
          queue = all.map((id, i) => packRow(900 + i, id, { downloadId: HASH, status: "warning" }))
          mkdirSync(dirname(process.env.SANCTUARY_MEDIA_STATE!), { recursive: true })
          writeFileSync(join(dirname(process.env.SANCTUARY_MEDIA_STATE!), "repeated-torrents.json"), JSON.stringify({ 191: { [HASH.toUpperCase()]: { at: now, grab: 5000 } } }))
          releases["seasonNumber=2"]!.push({ ...listing(), guid: "g-more", title: "The Kite Show S02 720p WEB", seeders: 900 })
          blocklist.push({ id: 79, seriesId: 191, sourceTitle: "The Kite Show S02 720p WEB" })
          const out = await fill({ retry_blocklisted: "yes, try it again" })
          expect(grabs()).toEqual([])
          expect(out.actions.map((x: any) => x.action)).toEqual(["retrying_failed_torrent", "removed_from_blocklist"])
          expect(blocklist.map((b) => b.id)).toEqual([78, 79])
        })
      })

      it("stays down with every torrent of its name once one was turned down, since the blocklist knows only names", async () => {
        const other = "b".repeat(40)
        listing().infoHash = HASH
        releases["seasonNumber=2"]!.push({ ...listing(), guid: "g-other", infoHash: other, seeders: 6 })
        grabbedOnce(HASH)
        grabbedOnce(other)
        audited({ action: "turned_down", download_ids: [HASH] })
        await fill()
        expect(() => choices()).toThrow()
        const out = await fill({ retry_blocklisted: "yes" })
        expect(grabs()).toEqual([])
        expect(blocklist.map((b) => b.id)).toEqual([77, 78])
        expect(out.next_step).not.toContain("could not take")
      })
      it("is fetched alone when the yes names it and other copies are waiting too", async () => {
        const [two, three, failedOne] = ["The Kite Show S02E02 1080p", "The Kite Show S02E03 1080p", "The Kite Show S02E04 1080p"]
        const one = (guid: string, title: string, id: number, over = {}) => rel(guid, title, 9, { seasonNumber: 2, episodeNumbers: [id - first + 1], mappedEpisodeInfo: [{ id }], rejections: [{ reason: "Release is blocklisted" }], ...over })
        releases = { "seasonNumber=2": [one("g-2", two!, second), one("g-3", three!, third), one("g-4", failedOne!, fourth, { infoHash: HASH, rejections: [] })] }
        blocklist = [{ id: 2, seriesId: 191, sourceTitle: two }, { id: 3, seriesId: 191, sourceTitle: three }]
        history.push(event("grabbed", fourth, HASH, failedOne), event("downloadFailed", fourth, HASH, failedOne))
        await fill({ retry_blocklisted: "yes, the second one", retry_ids: [2] })
        expect(grabs().map((c) => c.body.guid)).toEqual(["g-2"])
        expect(blocklist.map((b) => b.id)).toEqual([3])
      })
      describe.each([
        ["blocklisted", { rejections: [{ reason: "Release is blocklisted" }] }, false],
        ["listed again after it failed", { rejections: [], infoHash: HASH }, true],
        ["not blocklisted at all", { rejections: [] }, false],
      ])("%s", (_how, over, failedToo) => {
        beforeEach(() => {
          releases = { "seasonNumber=2": [{ ...listing(), ...over }] }
          grabbedOnce(HASH)
          if (failedToo) for (const id of all) history.push(event("downloadFailed", id, HASH))
        })
        it("isn't fetched, asked for or not, for an episode it came without, and is for one it brought", async () => {
          imported([first, second, third, fourth], HASH)
          episodes = episodes.map((e) => ({ ...e, hasFile: e.hasFile || e.id !== fifth }))
          const out = await fill()
          await fill({ retry_blocklisted: "yes" })
          expect(grabs()).toEqual([])
          expect(out.copies_without_them).toMatchObject([{ episodes: ["S02E05"] }])
          expect(out.next_step).not.toContain("retry_blocklisted")
          episodes = episodes.map((e) => ({ ...e, hasFile: e.hasFile && e.id !== first }))
          await fill({ retry_blocklisted: "yes" })
          expect(grabs().map((c) => c.body.episodeIds)).toEqual([[first]])
        })
        it("is fetched after it was turned down only when it is named", async () => {
          audited({ action: "turned_down", download_ids: [HASH] })
          const out = await fill()
          expect(out.summary).toContain("turned down before")
          expect(out.next_step).not.toContain("fetches it again")
          await fill({ retry_blocklisted: "yes, get them" })
          expect(grabs()).toEqual([])
          expect(() => choices()).toThrow()
          await fill({ retry_blocklisted: "yes, that very one", retry_ids: [77] })
          expect(grabs()).toHaveLength(1)
        })
      })
      it("is no longer turned down once somebody took it off the blocklist in Sonarr", async () => {
        releases = { "seasonNumber=2": [{ ...listing(), rejections: [] }] }
        grabbedOnce(HASH)
        audited({ action: "turned_down", download_ids: [HASH] })
        blocklist = []
        await fill()
        expect(grabs()).toHaveLength(1)
      })
      it("stays turned down when a fill fetched it under another name before it could tell", async () => {
        const other = "The Kite Show S02E01 Another Name 1080p"
        episodes = episodes.map((e) => ({ ...e, hasFile: e.hasFile || e.id !== first }))
        history.push(event("grabbed", first, HASH), event("downloadFailed", first, HASH))
        audited({ action: "turned_down", download_ids: [HASH] })
        releases = { "seasonNumber=2": [rel("g-other", other, 9, { seasonNumber: 2, episodeNumbers: [1], mappedEpisodeInfo: [{ id: first }] })] }
        downloadIds = { "g-other": HASH }
        // Even on a yes: until it was fetched nobody could say it was that one.
        expect((await fill({ retry_blocklisted: "yes" })).actions.map((x: any) => x.action)).toEqual(["repeated_failed_torrent"])
        queue = [packRow(9, first, { downloadId: HASH, title: other })]
        const out = await fill({ retry_blocklisted: "yes" })
        expect(grabs()).toHaveLength(1)
        expect(out.actions.map((x: any) => x.action)).toEqual(["kept_off_shelf"])
        expect(out.blocklisted_matches).toMatchObject([{ blocklist_ids: [77], turned_down: true }])
        expect((await fill()).next_step).not.toContain("fetches it again")
        expect(() => choices()).toThrow()
        // Out of the client by now, so naming it fetches it again, and then it stays.
        const ids = (await fill()).blocklisted_matches[0].blocklist_ids
        const named = await fill({ retry_blocklisted: "yes, that very one", retry_ids: ids })
        expect(named.actions.map((x: any) => x.action)).toContain("grabbed")
        expect(named.next_step).not.toContain("No copy listed now")
        queue = [packRow(10, first, { downloadId: HASH, title: other })]
        expect((await fill()).actions).toEqual([])
        expect(queue).toHaveLength(1)
      })
      it("isn't turned down again by a fill's own grab after somebody had picked it again", async () => {
        const other = "The Kite Show S02E01 Another Name 1080p"
        episodes = episodes.map((e) => ({ ...e, hasFile: e.hasFile || e.id !== first }))
        history.push(event("grabbed", first, HASH), event("downloadFailed", first, HASH), { ...event("grabbed", first, HASH), date: "2026-08-10T00:00:00Z" })
        audited({ action: "turned_down", download_ids: [HASH] })
        releases = { "seasonNumber=2": [rel("g-other", other, 9, { seasonNumber: 2, episodeNumbers: [1], mappedEpisodeInfo: [{ id: first }] })] }
        downloadIds = { "g-other": HASH }
        expect((await fill()).actions.map((x: any) => x.action)).toEqual(["repeated_failed_torrent"])
        const out = await fill({ retry_blocklisted: "yes" })
        expect(out.actions.map((x: any) => x.action)).toContain("grabbed")
      })
      it("is known under another name once history shows it is the same torrent", async () => {
        const other = "The Kite Show S02E02 Another Name 1080p"
        episodes = episodes.map((e) => ({ ...e, hasFile: e.hasFile || e.id !== second }))
        history.push(event("grabbed", first, HASH), event("grabbed", second, HASH))
        imported([first], HASH)
        history.push({ ...event("grabbed", second, HASH, other), date: "2026-08-05T00:00:00Z" })
        releases = { "seasonNumber=2": [rel("g-other", other, 9, { seasonNumber: 2, episodeNumbers: [2], mappedEpisodeInfo: [{ id: second }] })] }
        const out = await fill()
        expect(grabs()).toEqual([])
        expect(out.copies_without_them).toMatchObject([{ title: other, episodes: ["S02E02"] }])
      })
      it("isn't offered as another copy while the same torrent is queued under another name", async () => {
        const [one, two] = ["The Kite Show S02E01 1080p ONE", "The Kite Show S02E01 720p TWO"]
        episodes = episodes.map((e) => ({ ...e, hasFile: e.hasFile || e.id !== first }))
        history.push(event("grabbed", first, HASH, one), event("downloadFailed", first, HASH, one), { ...event("grabbed", first, HASH, two), date: "2026-08-05T00:00:00Z" })
        queue = [packRow(9, first, { downloadId: HASH, title: two, status: "warning", errorMessage: "The download is stalled with no connections", added: "2026-08-05T00:00:00Z" })]
        blocklist = [{ id: 1, seriesId: 191, sourceTitle: one }]
        releases = { "seasonNumber=2": [rel("g-one", one, 9, { seasonNumber: 2, episodeNumbers: [1], infoHash: HASH, mappedEpisodeInfo: [{ id: first }], rejections: [{ reason: "Release is blocklisted" }] })] }
        for (const over of [{}, { retry_blocklisted: "yes" }]) expect((await fill(over)).blocklisted_matches).toBeUndefined()
        expect(grabs()).toEqual([])
      })
      it("is the only copy just for the episodes nothing else was fetched for", async () => {
        releases["seasonNumber=2"] = [listing(), rel("g-fresh", "The Kite Show S02E01 1080p FRESH", 9, { seasonNumber: 2, episodeNumbers: [1], mappedEpisodeInfo: [{ id: first }] })]
        const out = await fill()
        expect(grabs().map((c) => c.body.guid)).toEqual(["g-fresh"])
        expect(out.blocklisted_matches[0].episodes).toEqual(["S02E02", "S02E03", "S02E04", "S02E05"])
      })
      it("isn't called the only copy once a yes fetched another one", async () => {
        const [a, b] = ["The Kite Show S02E01 1080p ONE", "The Kite Show S02E01 720p TWO"]
        episodes = episodes.map((e) => ({ ...e, hasFile: e.hasFile || e.id !== first }))
        releases = { "seasonNumber=2": [a!, b!].map((title, n) => rel(`g-${n}`, title, 9 - n, { seasonNumber: 2, episodeNumbers: [1], mappedEpisodeInfo: [{ id: first }], rejections: [{ reason: "Release is blocklisted" }] })) }
        blocklist = [a, b].map((sourceTitle, n) => ({ id: n + 1, seriesId: 191, sourceTitle }))
        const out = await fill({ retry_blocklisted: "yes" })
        expect(grabs().map((c) => c.body.guid)).toEqual(["g-0"])
        expect(out.blocklisted_matches).toBeUndefined()
        expect(out.next_step).not.toContain("could not take")
      })
      it("is told apart from another torrent of the same name by its hash", async () => {
        grabbedOnce(HASH)
        imported([first, second, third], HASH)
        listing().infoHash = "b".repeat(40)
        await fill()
        expect(choices()[191]).toMatchObject([{ fetched: 0, episode_ids: all }])
        listing().infoHash = HASH
        await fill()
        expect(choices()[191]).toMatchObject([{ fetched: 1, episode_ids: [first, second, third] }])
        // Usenet downloads have no hash, so the name says which one it is.
        history = []
        grabbedOnce("SABnzbd_nzo_1")
        await fill()
        expect(choices()[191]).toMatchObject([{ fetched: 1 }])
      })
      it("isn't asked about when it was removed on somebody's word", async () => {
        grabbedOnce(HASH)
        queue = all.map((id, i) => packRow(900 + i, id, { downloadId: HASH }))
        expect((await mod.mediaBlocklistStalled({ kind: "series", service_id: 191, queue_ids: [900], go_ahead: "not that one", research: false })).result).toBe("removed")
        const line = JSON.parse(readFileSync(process.env.SANCTUARY_MEDIA_AUDIT!, "utf8"))
        expect(line).toMatchObject({ tool: "media_blocklist_stalled", action: "turned_down", go_ahead: "not that one", download_ids: [HASH] })
        const out = await fill()
        expect(() => choices()).toThrow()
        expect(out.blocklisted_matches[0]).toMatchObject({ turned_down: true })
        // Somebody picked it after all and it died again, so it is a question like any other. Sonarr's own fetch isn't that.
        const again = (releaseSource: string) => history.push({ ...event("grabbed", first, HASH), date: "2099-01-01T00:00:00Z", data: { releaseSource } })
        const later = () => mod.mediaFillMissing({ series: "kite show" }, { nowMs: Date.parse("2099-02-01T00:00:00Z") })
        again("Rss")
        expect((await later()).blocklisted_matches[0]).toMatchObject({ turned_down: true })
        expect(() => choices()).toThrow()
        history.pop()
        again("InteractiveSearch")
        await later()
        expect(choices()[191]).toMatchObject([{ blocklist_ids: [77], fetched: 2 }])
      })
      it("isn't asked about, or fetched, while its history can't be read", async () => {
        grabbedOnce(HASH)
        fail = (_method, url) => url.includes("downloadFolderImported")
        const out = await fill({ retry_blocklisted: "yes" })
        expect(() => choices()).toThrow()
        expect(grabs()).toEqual([])
        expect(out.errors.map((e: any) => e.step)).toContain("read import history")
        audited({ action: "turned_down", download_ids: [HASH] })
        const refused = await fill()
        expect(refused.blocklisted_matches[0]).toMatchObject({ turned_down: true })
        expect(refused.next_step).not.toContain("takes it off and grabs it")
      })
    })
    it("leaves no choice for a copy nobody seeds", async () => {
      blockThePack()
      await mod.mediaFillMissing({ series: "kite show" }, { nowMs: now })
      expect(() => choices()).toThrow()
    })
    it("still answers when the choice cannot be written", async () => {
      blockThePack()
      releases["seasonNumber=2"].find((r: any) => r.guid === "g-2020").seeders = 6
      mkdirSync(join(dirname(process.env.SANCTUARY_MEDIA_STATE!), "blocklisted-choices.json"), { recursive: true })
      expect((await mod.mediaFillMissing({ series: "kite show" }, { nowMs: now })).summary).toContain("(6 seeders)")
    })
  })

  it("says that only extras are missing, and calls them extras", async () => {
    episodes = episodes.map((e) => ({ ...e, hasFile: [1, 2].includes(e.seasonNumber) }))
    const one = await mod.mediaFillMissing({ series: "kite show" }, { nowMs: now })
    expect(one).toMatchObject({ goal_met: true, extras_missing: 1, summary: "No regular episode that is monitored is missing: 11 of 11 aired are on the shelf. One extra is missing." })
    expect(one.next_step).toContain("season_number 0")
    episodes.push({ id: 3, seasonNumber: 0, episodeNumber: 2, title: "Short", airDate: "2020-01-02", hasFile: false, monitored: true })
    expect((await mod.mediaFillMissing({ series: "kite show" }, { nowMs: now })).summary).toContain("2 extras are missing.")
    expect(posts()).toEqual([])
  })

  it("reports a matching release that is only blocklisted, and leaves it alone without the owner's words", async () => {
    blockThePack()
    const out = await mod.mediaFillMissing({ series: "kite show", season_number: 2 }, { nowMs: now })
    expect(out.blocklisted_matches).toEqual([{ title: "The Kite Show [Season 2] (2020) [WEB DL 1080p]", seeders: 0, episodes: s2, blocklist_ids: [77] }])
    expect(out.summary).toContain("only matching release is on the blocklist")
    expect(out.next_step).toContain("retry_blocklisted")
    expect(out.actions).toEqual([])
    expect(calls.filter((c) => c.method !== "GET")).toEqual([])
  })

  it("takes the release off the blocklist on the owner's words and grabs it to wait for peers", async () => {
    blockThePack()
    const out = await mod.mediaFillMissing({ series: "kite show", season_number: 2, retry_blocklisted: " yes please get them " }, { nowMs: now })
    expect(calls.find((c) => c.method === "DELETE")).toMatchObject({ url: "http://sonarr/api/v3/blocklist/bulk", body: { ids: [77] } })
    expect(calls.findIndex((c) => c.method === "POST")).toBeLessThan(calls.findIndex((c) => c.method === "DELETE"))
    expect(out.actions[0]).toEqual({ action: "removed_from_blocklist", title: "The Kite Show [Season 2] (2020) [WEB DL 1080p]", owner_words: "yes please get them" })
    expect(out.actions[1]).toMatchObject({ action: "grabbed", title: "The Kite Show [Season 2] (2020) [WEB DL 1080p]", episodes: s2, may_never_finish: true })
    expect(calls.find((c) => c.method === "POST" && c.url.includes("/release"))?.body).toMatchObject({ guid: "g-2020", episodeIds: [14472, 14473, 14474, 14475, 14476] })
    expect(out.blocklisted_matches).toBeUndefined()
    expect(blocklist.map((b) => b.id)).toEqual([78])
    expect(out.summary).toContain("no seeders: it waits for peers and may not finish")
    expect(out.next_step).toContain("await_condition")
  })

  it("keeps reporting a blocklisted match it cannot find on the blocklist, or when lifting fails", async () => {
    blockThePack()
    blocklist = []
    const out = await mod.mediaFillMissing({ series: "kite show", season_number: 2, retry_blocklisted: "yes" }, { nowMs: now })
    expect(out.blocklisted_matches[0].blocklist_ids).toEqual([])
    expect(calls.filter((c) => c.method !== "GET")).toEqual([])
    blockThePack()
    calls.length = 0
    // Sonarr refuses the grab and the lift fails too: nothing grabbed, the entry stays and is reported.
    fail = (method, url) => (method === "DELETE" && url.includes("/blocklist")) || (method === "POST" && url.includes("/release"))
    const failed = await mod.mediaFillMissing({ series: "kite show", season_number: 2, retry_blocklisted: "yes" }, { nowMs: now })
    expect(failed.blocklisted_matches[0].blocklist_ids).toEqual([77])
    expect(failed.errors.map((e: any) => e.step)).toContain("remove from blocklist")
    expect(failed.actions).toEqual([])
    expect(failed.next_step).toContain("could not take the blocklisted release back")
  })

  it("records a grab that worked even when lifting its entry afterwards fails", async () => {
    blockThePack()
    fail = (method, url) => method === "DELETE" && url.includes("/blocklist")
    const out = await mod.mediaFillMissing({ series: "kite show", season_number: 2, retry_blocklisted: "yes" }, { nowMs: now })
    expect(out.actions.map((x: any) => x.action)).toEqual(["grabbed"])
    expect(out.blocklisted_matches).toBeUndefined()
  })

  it("lifts the entry and retries once when Sonarr refuses the blocklisted grab", async () => {
    blockThePack()
    let refused = 0
    fail = (method, url) => method === "POST" && url.includes("/release") && refused++ === 0
    const out = await mod.mediaFillMissing({ series: "kite show", season_number: 2, retry_blocklisted: "yes" }, { nowMs: now })
    expect(out.actions.map((x: any) => x.action)).toEqual(["removed_from_blocklist", "grabbed"])
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(2)
    expect(out.errors).toBeUndefined()
  })

  it("leaves a blocklisted release on the blocklist when its episodes are held by a stalled download", async () => {
    blockThePack()
    releases["seasonNumber=2"] = releases["seasonNumber=2"].map((r: any) => (r.guid === "g-2020" ? { ...r, title: "The Kite Show [Season 2] (2020) [WEB DL 720p]" } : r))
    blocklist[0].sourceTitle = "The Kite Show [Season 2] (2020) [WEB DL 720p]"
    queue = [14472, 14473, 14474, 14475, 14476].map((ep, i) => packRow(900 + i, ep))
    const out = await mod.mediaFillMissing({ series: "kite show", season_number: 2, retry_blocklisted: "yes" }, { nowMs: now })
    expect(calls.filter((c) => c.method === "DELETE" || c.method === "POST")).toEqual([])
    expect(out.blocklisted_matches[0].blocklist_ids).toEqual([77])
  })

  it("treats whitespace-only owner words as none", async () => {
    blockThePack()
    const out = await mod.mediaFillMissing({ series: "kite show", season_number: 2, retry_blocklisted: "   " }, { nowMs: now })
    expect(out.actions).toEqual([])
    expect(out.next_step).toContain("retry_blocklisted")
  })

  it("does not offer a blocklisted release when another release covers the same episodes", async () => {
    blockThePack()
    releases["seasonNumber=2"].push(rel("g-alt", "The Kite Show [Season 2] (2020) [WEB DL 720p]", 6, { fullSeason: true, seasonNumber: 2 }))
    const out = await mod.mediaFillMissing({ series: "kite show", season_number: 2 }, { nowMs: now })
    expect(out.blocklisted_matches).toBeUndefined()
    expect(out.actions[0]).toMatchObject({ action: "grabbed", title: "The Kite Show [Season 2] (2020) [WEB DL 720p]" })
  })

  it("matches an other-series blocklisted release as other_series", () => {
    expect(mod.matchReleaseToEpisodes({ title: "Vegas Kite Prizefight S01E03", rejections: ["Release is blocklisted"] }, { seriesId: 191, seriesTitle: "The Kite Show", seriesYear: 2019, wanted: [], have: [] })).toEqual({ reject: "other_series" })
  })

  it("shares stall observations with media_blocklist_stalled, so a stall fill saw can be confirmed by the guard", async () => {
    queue = [14472, 14473].map((ep, i) => packRow(900 + i, ep))
    const first = await mod.mediaFillMissing({ series: "kite show", season_number: 2 }, { nowMs: now })
    expect(first.in_flight[0]).toMatchObject({ state: "stalled", stall_confirmed: false })
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      vi.setSystemTime(now + 31 * 60_000)
      const out = await mod.mediaBlocklistStalled({ kind: "series", service_id: 191, queue_ids: [900], research: false })
      expect(out.removed).toEqual([900])
    } finally { vi.useRealTimers() }
  })

  it("matches the 2020 season pack by season and air year, skips packs of episodes we have, and grabs it with the right mapping", async () => {
    const out = await mod.mediaFillMissing({ series: "kite show" }, { nowMs: now })
    expect(out.goal_met).toBe(false)
    expect(out.on_shelf).toEqual({ count: 6, of: 11 })
    const grab = posts().find((c) => c.url === "http://sonarr/api/v3/release")!
    expect(grab.body).toEqual({ guid: "g-2020", indexerId: 5, seriesId: 191, episodeIds: [14472, 14473, 14474, 14475, 14476], shouldOverride: true, quality: q, languages: langs })
    expect(out.actions).toEqual([{ action: "grabbed", title: "The Kite Show [Season 2] (2020) [WEB DL 1080p]", indexer: "Lime", seeders: 4, matched_by: "season_and_air_year",
      episodes: ["S02E01", "S02E02", "S02E03", "S02E04", "S02E05"], download_id: "DL-g-2020" }])
    const reasons = Object.fromEntries(out.rejected_releases.map((r: any) => [r.title, r.reason]))
    expect(reasons).toMatchObject({
      "The Kite Show S02 1080p WEB X264 STARZ[rartv]": "holds_episodes_we_have",
      "The Kite Show (2019) Season 01 S01 (1080p NF WEBRip x265 HEVC 10bit AAC 5.1 Joy)": "no_episode_match",
      "Vegas Kite Prizefight S01E03 Its All About the Show": "other_series",
      "The Kite Show S02E02 WEB X264 STARZ": "quality_not_wanted",
      "The Kite Show S02E05 1080p HEVC x265 MeGusta": "blocklisted",
    })
    expect(out.not_found).toEqual([])
    expect(out.in_flight).toEqual([{ title: "The Kite Show [Season 2] (2020) [WEB DL 1080p]", download_id: "DL-g-2020", episodes: ["S02E01", "S02E02", "S02E03", "S02E04", "S02E05"], state: "just_grabbed" }])
    expect(out.searched).toEqual(["Sonarr season search S02"])
    expect(out.indexer_evidence).toBeUndefined()
    expect(out.summary).toContain("Grabbed 1 release now.")
    // The grabbed release is in the shared cache, so a follow-up media_release_grab works too.
    expect(await mod.mediaReleaseGrab({ kind: "series", guid: "g-2020", indexer_id: 5, series_id: 191, episode_ids: [14472] })).toMatchObject({ result: "grabbed" })
  })

  it("says stop when nothing monitored is missing, and lists unmonitored gaps", async () => {
    episodes = episodes.map((e) => (e.seasonNumber === 2 ? { ...e, hasFile: e.id !== 14476, monitored: e.id !== 14476 } : e))
    const out = await mod.mediaFillMissing({ service_id: 191, season_number: 2 }, { nowMs: now })
    expect(out).toMatchObject({ goal_met: true, on_shelf: { count: 4, of: 5 }, not_monitored_missing: [{ episode_id: 14476, code: "S02E05", title: "Late Night Burger" }] })
    expect(out.next_step).toContain("not monitored, so nothing looks for them")
    expect(calls.some((c) => c.url.includes("/release") || c.url.includes("/queue"))).toBe(false)
  })

  it("keeps a stalled download that has no alternative and backs the report with indexer evidence", async () => {
    queue = [packRow(1, 14460), packRow(2, 14461)]
    history = [14472, 14473, 14474, 14475, 14476].map((episodeId) => ({ episodeId, downloadId: "743E301E", date: "2026-10-03T02:10:43Z", sourceTitle: "The Kite Show [Season 2] (2020) [WEB DL 1080p]" }))
    releases["seasonNumber=2"] = releases["seasonNumber=2"].map((r) => (r.guid === "g-2020" ? { ...r, seeders: 0 } : r))
    episodes = episodes.map((e) => (e.seasonNumber === 2 ? { ...e, sceneSeasonNumber: 4, sceneEpisodeNumber: e.episodeNumber } : e))
    const look = () => JSON.parse(readFileSync(join(dirname(process.env.SANCTUARY_MEDIA_STATE!), "stalls.json"), "utf8")).looks["SERIES:743E301E"]
    const out = await mod.mediaFillMissing({ series: "The Kite Show" }, { nowMs: now })
    const first = look()
    expect(posts()).toEqual([])
    expect(out.in_flight).toEqual([{ title: "The Kite Show [Season 2] (2020) [WEB-DL 1080p]", download_id: "743E301E", episodes: ["S02E01", "S02E02", "S02E03", "S02E04", "S02E05"], percent: 75.9, queue_id: 1,
      added: "2026-10-03T02:10:43Z", state: "stalled", stall: "no_peers", stall_confirmed: false, note: "No other usable release was found, so this download was kept in case peers return." }])
    expect(out.not_found).toEqual([])
    expect(out.rejected_releases.find((r: any) => r.title === "The Kite Show [Season 2] (2020) [WEB DL 1080p]").reason).toBe("same_release_as_stalled_download")
    expect(out.indexer_evidence.map((x: any) => x.query)).toEqual(["The Kite Show 2020", "The Kite Show S04"])
    expect(out.indexer_evidence[0]).toEqual({ query: "The Kite Show 2020", results: 2, top: [{ title: "The Kite Show S02 1080p WEB X264 STARZ", seeders: 3, indexer: "Lime" }, { title: "The Kite Show [Season 2] (2020) [WEB DL 1080p]", seeders: 0, indexer: "LimeTorrents" }] })
    expect(out.summary).toContain("stalled with no peers and no other usable release (The Kite Show [Season 2] (2020) [WEB-DL 1080p] at 75.9%)")
    expect(out.next_step).toContain("what is still missing is listed with why")
    // Seen again 31 minutes later at the same size: the stall is confirmed, and still nothing is touched.
    const later = await mod.mediaFillMissing({ series: "The Kite Show" }, { nowMs: now + 31 * 60_000 })
    expect(later.in_flight[0].stall_confirmed).toBeUndefined()
    expect(posts()).toEqual([])
    expect(first).toMatchObject({ dead: false, no_other_copy: true })
    expect(look()).toMatchObject({ dead: true, no_other_copy: true })
    // A day later the 30 minutes start again; what was measured stands until it moves.
    await mod.mediaFillMissing({ series: "The Kite Show" }, { nowMs: now + 24 * 3_600_000 })
    expect(look()).toMatchObject({ dead: true, no_other_copy: true })
    queue = queue.map((r) => ({ ...r, sizeleft: 1426063360 - 50 * 1024 * 1024 }))
    await mod.mediaFillMissing({ series: "The Kite Show" }, { nowMs: now + 48 * 3_600_000 })
    expect(look()).toMatchObject({ dead: false })
  })

  it("replaces a stalled download with a seeded release that holds all its episodes", async () => {
    queue = [packRow(1, 14460)]
    history = [14472, 14473, 14474, 14475, 14476].map((episodeId) => ({ episodeId, downloadId: "743E301E", date: "2026-10-03T02:10:43Z" }))
    releases["seasonNumber=2"].push(rel("g-alt", "The Kite Show Season 2 2020 1080p NF WEB-DL", 12, { fullSeason: true, seasonNumber: 2 }))
    const first = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
    // One snapshot without an ETA is not proof: the download is kept and nothing is grabbed yet.
    expect(posts()).toEqual([])
    expect(first.in_flight[0]).toMatchObject({ state: "stalled", stall_confirmed: false, note: expect.stringContaining("A seeded alternative exists") })
    const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now + 31 * 60_000 })
    // The replacement is grabbed first; the stalled download is removed only after that succeeded.
    expect(posts().map((c) => `${c.method} ${c.url.split("?")[0]}`)).toEqual(["POST http://sonarr/api/v3/release", "DELETE http://sonarr/api/v3/queue/1"])
    expect(posts()[1].url).toContain("blocklist=true")
    expect(posts()[0].body.guid).toBe("g-alt")
    expect(out.actions.map((a: any) => a.action)).toEqual(["grabbed", "blocklisted_stalled"])
    expect(out.in_flight.map((x: any) => x.state)).toEqual(["just_grabbed"])
    const { looks, cleared } = JSON.parse(readFileSync(join(dirname(process.env.SANCTUARY_MEDIA_STATE!), "stalls.json"), "utf8"))
    expect(looks).toEqual({})
    expect(cleared).toEqual([{ at: now + 31 * 60_000, kind: "series", service_id: 191, queue_id: 1, episode_ids: [14472, 14473, 14474, 14475, 14476, 14460] }])
  })

  it("keeps a slow partial older than 72 hours that still has an ETA, even with a seeded alternative", async () => {
    queue = [packRow(1, 14460, { timeleft: "05:00:00", added: "2026-10-01T00:00:00Z" })]
    history = [14472, 14473, 14474, 14475, 14476].map((episodeId) => ({ episodeId, downloadId: "743E301E", date: "2026-10-01T00:00:00Z" }))
    releases["seasonNumber=2"].push(rel("g-alt", "The Kite Show Season 2 2020 1080p NF WEB-DL", 12, { fullSeason: true, seasonNumber: 2 }))
    for (const [i, at] of [now, now + 31 * 60_000].entries()) {
      queue = [packRow(1, 14460, { timeleft: "05:00:00", added: "2026-10-01T00:00:00Z", sizeleft: 1426063360 - i * 20_000_000 })]
      const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: at })
      expect(out.in_flight[0].state).not.toBe("stalled")
      expect(posts()).toEqual([])
    }
  })

  it("trusts the grab history over a queue row's re-parsed episodes and does not search while a download moves", async () => {
    queue = [packRow(1, 14460, { timeleft: "02:00:00", added: "2026-10-05T07:00:00Z" })]
    history = [14472, 14473, 14474, 14475, 14476].map((episodeId) => ({ episodeId, downloadId: "743e301e", date: "2026-10-05T07:00:00Z" }))
    const out = await mod.mediaFillMissing({ series: "The Kite Show" }, { nowMs: now })
    expect(out.in_flight).toEqual([expect.objectContaining({ state: "downloading", episodes: ["S02E01", "S02E02", "S02E03", "S02E04", "S02E05"] })])
    expect(out.searched).toEqual([])
    expect(out.next_step).toContain("Work is in progress")
    expect(posts()).toEqual([])
  })

  it("counts a grab made minutes ago as in flight before it reaches the queue", async () => {
    history = [{ episodeId: 14472, downloadId: "NEW", date: "2026-10-05T07:55:00Z", sourceTitle: "Kite.Milk.Bar" }, { episodeId: 14473, downloadId: "OLD", date: "2026-09-01T00:00:00Z" }, { episodeId: 14474 }]
    releases["seasonNumber=2"] = []
    const out = await mod.mediaFillMissing({ series: "The Kite Show", season_number: 2 }, { nowMs: now })
    expect(out.in_flight[0]).toEqual({ title: "Kite.Milk.Bar", download_id: "NEW", episodes: ["S02E01"], state: "just_grabbed" })
    expect(out.not_found.map((e: any) => e.code)).toEqual(["S02E02", "S02E03", "S02E04", "S02E05"])
    expect(out.searched).toEqual(["Sonarr season search S02", "Sonarr episode search S02E02", "Sonarr episode search S02E03", "Sonarr episode search S02E04", "Sonarr episode search S02E05"])
    expect(out.summary).toContain("No usable release found for S02E02, S02E03, S02E04, S02E05.")
  })

  it("imports a finished download by episode title when Sonarr will not", async () => {
    queue = [packRow(1, 14460, { sizeleft: 0, status: "completed", trackedDownloadState: "importBlocked" })]
    history = [14472, 14473].map((episodeId) => ({ episodeId, downloadId: "743E301E", date: "2026-10-03T02:10:43Z" }))
    manual = [
      { path: "/dl/The.Kite.Show.S02E01.Milk.Bar.Bake.Sale.mkv", name: "The.Kite.Show.S02E01.Milk.Bar.Bake.Sale", episodes: [{ id: 14460 }], quality: q, languages: langs, releaseGroup: "G" },
      { path: "/dl/The.Kite.Show.S02E02.Roys.Italian.Cuisine.mkv", name: "The.Kite.Show.S02E02.Roys.Italian.Cuisine", episodes: [{ id: 14461 }], quality: q, languages: langs },
      { path: "/dl/sample.mkv", name: "sample", episodes: [] },
    ]
    const out = await mod.mediaFillMissing({ series: "The Kite Show", season_number: 2 }, { nowMs: now })
    const imp = posts().find((c) => c.url === "http://sonarr/api/v3/command")!
    expect(imp.body.files.map((f: any) => [f.path, f.episodeIds])).toEqual([["/dl/The.Kite.Show.S02E01.Milk.Bar.Bake.Sale.mkv", [14472]], ["/dl/The.Kite.Show.S02E02.Roys.Italian.Cuisine.mkv", [14473]]])
    expect(out.actions[0]).toMatchObject({ action: "imported_by_title", command_id: 42, unmatched_files: ["sample"] })
    expect(out.in_flight[0].state).toBe("importing")
    // A second call while that import runs does not import again.
    commands = [{ name: "ManualImport", status: "started", body: { files: [{ downloadId: "743E301E" }] } }]
    const again = await mod.mediaFillMissing({ series: "The Kite Show", season_number: 2 }, { nowMs: now })
    expect(again.actions[0]).toEqual({ action: "import_already_running", download_id: "743E301E" })
  })

  it("reports a finished download it cannot map by title instead of guessing", async () => {
    queue = [packRow(1, 14460, { sizeleft: 0, trackedDownloadState: "importPending" })]
    history = [{ episodeId: 14472, downloadId: "743E301E", date: "2026-10-03T02:10:43Z" }]
    manual = [{ path: "/dl/a.mkv", name: "a", episodes: [] }]
    const out = await mod.mediaFillMissing({ series: "The Kite Show", season_number: 2 }, { nowMs: now })
    expect(out.actions[0]).toMatchObject({ action: "import_needs_mapping", download_id: "743E301E", unmatched_files: ["a"] })
    expect(out.in_flight[0].state).toBe("downloaded_needs_mapping")
  })

  it("grabs an unseeded release only when nothing better exists, and flags it", async () => {
    releases["seasonNumber=2"] = [rel("g-tartine", "The Kite Show Tartine 1080p", 0)]
    const out = await mod.mediaFillMissing({ series: "The Kite Show", season_number: 2 }, { nowMs: now, deadlineMs: 60_000 })
    expect(out.actions).toEqual([expect.objectContaining({ action: "grabbed", matched_by: "episode_title", episodes: ["S02E04"], may_never_finish: true })])
  })

  it("names the candidates when the series is ambiguous or unknown", async () => {
    expect(await mod.mediaFillMissing({ series: "zzz unknown" }, { nowMs: now })).toMatchObject({ result: "not_found" })
  })

  it("does not fill an id's series when a different close name accompanies it", async () => {
    expect(await mod.mediaFillMissing({ series: "Kite", service_id: 191 }, { nowMs: now })).toMatchObject({ result: "ambiguous", message: expect.stringContaining('The id is for "The Kite Show", and the title given with it was "Kite".') })
    expect(posts()).toHaveLength(0)
    const same = await mod.mediaFillMissing({ series: "The Kite Show", service_id: 191 }, { nowMs: now })
    expect(same).not.toHaveProperty("result", "ambiguous")
  })

  it("does not fill when the id's series differs by one letter", async () => {
    expect(await mod.mediaFillMissing({ series: "The Kite Snow", service_id: 191 }, { nowMs: now })).toMatchObject({ result: "ambiguous" })
    expect(posts()).toHaveLength(0)
  })

  it("matches releases by title, year and season, never by a code alone", () => {
    const wanted = episodes.filter((e) => e.seasonNumber === 2)
    const have = episodes.filter((e) => e.hasFile)
    const m = (title: string, over: Record<string, unknown> = {}) => mod.matchReleaseToEpisodes({ title, ...over }, { seriesTitle: "The Kite Show", wanted, have })
    expect(m("The Kite Show S02E04 Tartine 1080p")).toEqual({ episode_ids: [14475], basis: "episode_title" })
    expect(m("The Kite Show Hog Island 1080p")).toEqual({ reject: "holds_episodes_we_have" })
    expect(m("The Kite Show S02E01 1080p", { seasonNumber: 2, episodeNumbers: [1], mappedEpisodeInfo: [{ id: 14472 }] })).toEqual({ episode_ids: [14472], basis: "sonarr_parse" })
    // Sonarr mapped it to a wanted episode, but the name's numbering is neither its TVDB nor its scene code.
    expect(m("The Kite Show S03E07 1080p", { seasonNumber: 3, episodeNumbers: [7], mappedEpisodeInfo: [{ id: 14472 }] })).toEqual({ reject: "parse_disagrees_with_numbering" })
    const scened = wanted.map((e) => ({ ...e, sceneSeasonNumber: 4, sceneEpisodeNumber: e.episodeNumber }))
    expect(mod.matchReleaseToEpisodes({ title: "The Kite Show S04 1080p", fullSeason: true, seasonNumber: 4, mappedEpisodeInfo: scened.map((e) => ({ id: e.id })) }, { seriesTitle: "The Kite Show", wanted: scened, have })).toMatchObject({ basis: "sonarr_parse" })
    // An episode titled like the series does not match every release of the series.
    expect(mod.matchReleaseToEpisodes({ title: "Marlo S01E02 1080p" }, { seriesTitle: "Marlo", wanted: [{ id: 1, title: "Marlo", seasonNumber: 1 }], have: [] })).toEqual({ reject: "no_episode_match" })
    // A year suffix in the series name, the series' own year, and resolutions are not air years.
    const who = [{ id: 7, title: "The Eleventh Hour", seasonNumber: 5, airDate: "2010-04-03" }]
    expect(mod.matchReleaseToEpisodes({ title: "Doctor Why 2005 S05E01 The Eleventh Hour 1920x1080" }, { seriesTitle: "Doctor Why (2005)", seriesYear: 2005, wanted: who, have: [] })).toEqual({ episode_ids: [7], basis: "episode_title" })
    expect(mod.matchReleaseToEpisodes({ title: "Doctor Why S05E01 The Eleventh Hour 2160p" }, { seriesTitle: "Doctor Why (2005)", seriesYear: 2005, wanted: who, have: [] })).toMatchObject({ basis: "episode_title" })
    expect(mod.matchReleaseToEpisodes({ title: "Doctor Why S05E01", mappedSeriesId: 9 }, { seriesId: 191, seriesTitle: "Doctor Why", wanted: who, have: [] })).toEqual({ reject: "other_series" })
    expect(m("The Kite Show S02E01 2020 1080p", { mappedEpisodeInfo: [{ id: 14460 }] })).toEqual({ reject: "holds_episodes_we_have" })
    expect(m("The Kite Show Season 2 2019")).toMatchObject({ reject: "year_mismatch", years: [2019] })
    expect(m("The Kite Show 1080p")).toEqual({ reject: "no_episode_match" })
    expect(mod.matchReleaseToEpisodes({ title: "Show Special 1080p" }, { seriesTitle: "Show", wanted: [{ id: 1, title: "Special", seasonNumber: 0 }], have: [] })).toEqual({ reject: "no_episode_match" })
    expect(m("The Kite Show 2020 1080p", { fullSeason: true, seasonNumber: 2 })).toMatchObject({ basis: "season_and_air_year" })
    expect(mod.seasonInTitle("Show [Season 2] (2020)")).toBe(2)
    expect(mod.seasonInTitle("Show S03 1080p")).toBe(3)
    expect(mod.seasonInTitle("Show S03E01 1080p")).toBeNull()
    expect(mod.seasonInTitle("Show Temporada 1")).toBe(1)
  })

  it("calls a torrent stalled only with evidence", () => {
    const row = (over: Record<string, unknown>) => ({ status: "downloading", size: 100, sizeleft: 40, timeleft: "00:00:00", added: "2026-10-05T00:00:00Z", ...over })
    expect(mod.stallReason(row({}), now)).toEqual({ stall: "no_peers", confirmed: false })
    expect(mod.stallReason(row({}), now, { sizeleft: 40, at: now - 31 * 60_000 })).toEqual({ stall: "no_peers", confirmed: true })
    expect(mod.stallReason(row({}), now, { sizeleft: 40, at: now - 5 * 60_000 })).toEqual({ stall: "no_peers", confirmed: false })
    // A few bytes is a trickle, not progress; a few megabytes is progress.
    expect(mod.stallReason(row({}), now, { sizeleft: 50, at: now - 31 * 60_000 })).toEqual({ stall: "no_peers", confirmed: true })
    expect(mod.stallReason(row({}), now, { sizeleft: 40 + 2 * 1024 * 1024, at: now - 31 * 60_000 })).toEqual({ stall: "no_peers", confirmed: false })
    expect(mod.stallReason(row({ timeleft: "01:00:00" }), now, { sizeleft: 40, at: now - 31 * 60_000 })).toEqual({ stall: "no_peers", confirmed: true })
    expect(mod.stallReason(row({ timeleft: "01:00:00" }), now)).toBeNull()
    expect(mod.stallReason(row({ added: "2026-10-05T06:00:00Z" }), now)).toBeNull()
    expect(mod.stallReason(row({ status: "paused" }), now)).toBeNull()
    expect(mod.stallReason(row({ sizeleft: 100, timeleft: "01:00:00" }), now)).toEqual({ stall: "never_started", confirmed: true })
    expect(mod.stallReason(row({ added: "2026-09-30T00:00:00Z", timeleft: "01:00:00" }), now)).toBeNull()
    expect(mod.stallReason(row({ added: "2026-09-30T00:00:00Z", timeleft: "01:00:00" }), now, { sizeleft: 40, at: now - 31 * 60_000 })).toEqual({ stall: "unfinished_for_days", confirmed: true })
    expect(mod.stallReason(row({ added: "2026-09-30T00:00:00Z" }), now)).toEqual({ stall: "unfinished_for_days", confirmed: true })
  })

  it("keeps the stalled download when the replacement grab fails, and still returns what it did", async () => {
    queue = [packRow(1, 14460)]
    history = [14472, 14473, 14474, 14475, 14476].map((episodeId) => ({ episodeId, downloadId: "743E301E", date: "2026-10-03T02:10:43Z" }))
    releases["seasonNumber=2"].push(rel("g-alt", "The Kite Show Season 2 2020 1080p NF WEB-DL", 12, { fullSeason: true, seasonNumber: 2 }))
    await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
    fail = (method, url) => method === "POST" && url.includes("/release")
    const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now + 31 * 60_000 })
    expect(posts().filter((c) => c.method === "DELETE")).toEqual([])
    expect(out.errors).toEqual([expect.objectContaining({ step: "grab The Kite Show Season 2 2020 1080p NF WEB-DL", error: "sonarr_http_500" })])
    expect(out.in_flight[0]).toMatchObject({ state: "stalled" })
    expect(out.incomplete).toBe(true)
    expect(out.next_step).toContain("Some steps failed")
  })

  it("never replaces a stalled download with an unseeded release, even one that also covers other episodes", async () => {
    queue = [packRow(1, 14460)]
    history = [14472, 14473, 14474].map((episodeId) => ({ episodeId, downloadId: "743E301E", date: "2026-10-03T02:10:43Z" }))
    releases["seasonNumber=2"] = [rel("g-dead", "The Kite Show Season 2 2020 1080p", 0, { fullSeason: true, seasonNumber: 2 })]
    const first = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now })
    const out = await mod.mediaFillMissing({ service_id: 191 }, { nowMs: now + 31 * 60_000 })
    expect(posts().filter((c) => c.method === "DELETE")).toEqual([])
    const grab = posts().find((c) => c.url.endsWith("/release"))!
    expect(grab.body.episodeIds).toEqual([14475, 14476])
    expect(first.actions[0]).toMatchObject({ action: "grabbed", download_id: "DL-g-dead", may_never_finish: true, episodes: ["S02E04", "S02E05"] })
    // The second call sees the first one's grab in the history, so it takes nothing twice.
    expect(out.actions).toEqual([])
    expect(posts().filter((c) => c.url.endsWith("/release"))).toHaveLength(1)
  })

  it("survives a failed search and evidence lookup, reporting the step", async () => {
    fail = (method, url) => url.includes("/release?seriesId") || url.startsWith("http://prowlarr")
    const out = await mod.mediaFillMissing({ series: "The Kite Show", season_number: 2 }, { nowMs: now })
    expect(out.errors.map((e: any) => e.step)).toEqual(["season search S02", 'indexer evidence "The Kite Show 2020"'])
    expect(out.not_found).toHaveLength(5)
    expect(out.incomplete).toBe(true)
  })

  it("refuses a second pass for the same series while one is running", async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const realFetch = globalThis.fetch
    vi.stubGlobal("fetch", async (url: string, init: any) => { if (String(url).includes("/release")) await gate; return realFetch(url, init) })
    const first = mod.mediaFillMissing({ series: "The Kite Show" }, { nowMs: now })
    await new Promise((r) => setTimeout(r, 20))
    expect(await mod.mediaFillMissing({ series: "The Kite Show" }, { nowMs: now })).toMatchObject({ result: "already_running", series_id: 191 })
    release()
    await first
    expect((await mod.mediaFillMissing({ series: "The Kite Show" }, { nowMs: now })).result).toBeUndefined()
  })

  it("finishes the job in one call: a second pass grabs what the first pass's grab cap deferred, without grabbing anything twice", async () => {
    releases["seasonNumber=2"] = s2Titles.map((t, i) => rel(`g-${i}`, `The Kite Show ${t} 1080p`, 5 + i))
    const out = await mod.mediaFillMissing({ series: "The Kite Show", season_number: 2 }, { nowMs: now })
    const grabbed = out.actions.filter((x: any) => x.action === "grabbed")
    expect(grabbed).toHaveLength(5)
    expect(new Set(grabbed.map((x: any) => x.title)).size).toBe(5)
    expect(posts().filter((c) => c.url.endsWith("/release"))).toHaveLength(5)
    expect(out.passes).toBe(2)
    expect(out.incomplete).toBeUndefined()
    expect(out.held).toBeUndefined()
    expect(out.in_flight.filter((x: any) => x.state === "just_grabbed")).toHaveLength(5)
  })

  it("runs at most three passes in one call", async () => {
    const titles = Array.from({ length: 12 }, (_, i) => `Kitchen Story Number ${["One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve"][i]}`)
    episodes = titles.map((title, i) => ({ id: 900 + i, seasonNumber: 2, episodeNumber: i + 1, title, airDate: "2020-09-24", airDateUtc: "2020-09-24T07:00:00Z", hasFile: false, monitored: true }))
    releases["seasonNumber=2"] = titles.map((t, i) => rel(`k-${i}`, `The Kite Show ${t} 1080p`, 5 + i))
    const out = await mod.mediaFillMissing({ series: "The Kite Show", season_number: 2 }, { nowMs: now })
    expect(out.passes).toBe(3)
    expect(out.actions.filter((x: any) => x.action === "grabbed")).toHaveLength(9)
    expect(out.incomplete).toBe(true)
    expect(out.deferred).toHaveLength(3)
  })

  it("says in its result what media_search_now started", async () => {
    const out = await mod.mediaSearchNow({ kind: "series", service_id: 191 })
    expect(out).toMatchObject({ result: "search_started", service_id: 191 })
    expect(out.summary).toMatch(/^Sonarr started a search for The Kite Show; (nothing is downloading for it yet|\d+ downloads? (is|are) in its queue)\.$/u)
  })

  it("stops after one pass when too little of the budget is left for another, and defers the rest instead of calling them not found", async () => {
    releases["seasonNumber=2"] = s2Titles.map((t, i) => rel(`g-${i}`, `The Kite Show ${t} 1080p`, 5 + i))
    const out = await mod.mediaFillMissing({ series: "The Kite Show", season_number: 2 }, { nowMs: now, deadlineMs: 10_000 })
    expect(out.passes).toBe(1)
    expect(out.next_step).toContain("Time ran out")
    expect(out.actions.filter((x: any) => x.action === "grabbed")).toHaveLength(3)
    expect(out.deferred.map((e: any) => e.code)).toHaveLength(2)
    expect(out.not_found).toEqual([])
    expect(out.incomplete).toBe(true)
  })

  it("lists episodes beyond the per-call search cap as unsearched", async () => {
    episodes = Array.from({ length: 8 }, (_, i) => ({ id: 500 + i, seasonNumber: 3, episodeNumber: i + 1, title: `Episode Title Number ${i + 1}`, airDate: "2021-01-01", hasFile: false, monitored: true }))
    fail = (_method, url) => url.includes("/release?seriesId")
    const out = await mod.mediaFillMissing({ series: "The Kite Show" }, { nowMs: now, deadlineMs: 60_000 })
    expect(out.searched.filter((x: string) => x.startsWith("Sonarr episode search"))).toHaveLength(6)
    // The season search failed, so S03 counts as searched; all eight are open and none is deferred.
    expect(out.not_found).toHaveLength(8)
  })

  it("searches the least recently searched seasons first, so a deadline cannot starve later seasons", async () => {
    episodes = [3, 4, 5].flatMap((season) => [1, 2].map((n) => ({ id: season * 100 + n, seasonNumber: season, episodeNumber: n, title: `Title ${season} ${n} Long`, airDate: "2021-01-01", hasFile: false, monitored: true })))
    const seasonSearches = () => calls.filter((c) => c.url.includes("/release?seriesId")).map((c) => /seasonNumber=(\d+)/.exec(c.url)![1])
    // A deadline already spent allows no search; the next calls each get exactly one season search.
    let t = 0
    vi.spyOn(Date, "now").mockImplementation(() => (t += 1000))
    await mod.mediaFillMissing({ series: "The Kite Show" }, { nowMs: now, deadlineMs: 3_500 })
    await mod.mediaFillMissing({ series: "The Kite Show" }, { nowMs: now, deadlineMs: 3_500 })
    await mod.mediaFillMissing({ series: "The Kite Show" }, { nowMs: now, deadlineMs: 3_500 })
    vi.restoreAllMocks()
    expect(seasonSearches()).toEqual(["3", "4", "5"])
  })

  it("defers grabs and imports once the action grace past the deadline is spent", async () => {
    queue = [packRow(1, 14460, { sizeleft: 0, trackedDownloadState: "importPending" })]
    history = [{ episodeId: 14472, downloadId: "743E301E", date: "2026-10-03T02:10:43Z" }]
    releases["seasonNumber=2"] = [rel("g-t", "The Kite Show Tartine 1080p", 9)]
    const out = await mod.mediaFillMissing({ series: "The Kite Show", season_number: 2 }, { nowMs: now, deadlineMs: -60_000 })
    expect(posts()).toEqual([])
    expect(out.in_flight[0].state).toBe("downloaded_import_next_call")
    expect(out.incomplete).toBe(true)
    expect(out.searched).toEqual([])
  })

  it("keeps the series year as evidence when the missing episodes aired that year", () => {
    const wanted = [{ id: 1, title: "Pilot Episode Here", seasonNumber: 1, episodeNumber: 1, airDate: "2020-03-01" }]
    expect(mod.matchReleaseToEpisodes({ title: "Show (2020) Season 1 1080p" }, { seriesTitle: "Show", seriesYear: 2020, wanted, have: [] })).toEqual({ episode_ids: [1], basis: "season_and_air_year" })
  })

  it("closes every schema and refuses invented parameters by name", () => {
    for (const t of mod.TOOLS) expect(t.inputSchema.additionalProperties).toBe(false)
    expect(mod.unknownArguments("media_fill_missing", { series: "x", dry_run: true })).toMatchObject({ error: "unknown_parameter", unknown: ["dry_run"], allowed: ["series", "service_id", "season_number", "retry_blocklisted", "retry_ids"] })
    expect(mod.unknownArguments("media_fill_missing", { series: "x" })).toBeNull()
    expect(mod.unknownArguments("media_chain_health", { x: 1 }).message).toContain("no parameters")
    expect(mod.TOOLS.find((t: any) => t.name === "media_fill_missing")._meta).toEqual({ "ouro.bot/timeoutMs": 240_000 })
    expect(mod.TOOLS.find((t: any) => t.name === "media_fill_missing").annotations).toBeUndefined()
  })
})

describe("shelfItem request and shelf state", () => {
  const radarr = (over: Record<string, unknown> = {}) => ({ kind: "movie", source: "radarr", service_id: 42, tmdb_id: 7, tvdb_id: null, has_file: false, queued: false, ...over })
  const movie = (library: unknown[] | null, mediaInfo?: Record<string, unknown>) => shelfItem({ id: 7, mediaType: "movie", title: "Heat", releaseDate: "1995-12-15", ...(mediaInfo ? { mediaInfo } : {}) }, library)

  // 2026-12-19: Jellyseerr still said The Trouble With Wally was downloading after Radarr imported it and emptied the queue.
  it("imported, queue empty: on the shelf, whatever Jellyseerr's cached status says", () => {
    const wally = movie([radarr({ has_file: true })], { status: 3, externalServiceId: 42, downloadStatus: [{ title: "Wally" }], requests: [] })
    expect(wally).toMatchObject({ shelf_state: "available", on_shelf: true })
  })

  it("reads downloading from the queue and not-downloading from a tracked title with neither file nor queue row", () => {
    expect(movie([radarr({ queued: true })], { status: 5 })).toMatchObject({ shelf_state: "downloading", on_shelf: false })
    expect(movie([radarr()], { status: 5 })).toMatchObject({ shelf_state: "in_radarr_not_downloading", on_shelf: false })
    expect(movie([], { status: 5 })).toMatchObject({ shelf_state: "not_on_shelf", on_shelf: false })
  })

  it("says the shelf is unknown when Radarr and Sonarr could not be read", () => {
    expect(movie(null, { status: 5 })).toMatchObject({ shelf_state: "unknown_library_unreadable", on_shelf: null })
  })

  it("never reports a request that Jellyseerr does not list (the Oct 15 'already requested, processing' lie)", () => {
    const tracked = movie([radarr()], { status: 3, externalServiceId: 42, requests: [], downloadStatus: [] })
    expect(tracked.request_state).toBe("never_requested")
    expect(tracked.radarr_id).toBe(42)
    expect(tracked.sonarr_id).toBeNull()
    expect(movie([], { status: 2, requests: [{ status: 1 }, { status: 2 }] }).request_state).toBe("approved")
    expect(movie([], { status: 2, requests: [{}] }).request_state).toBe("requested")
    expect(movie([], { status: 2, requests: [{ status: 9 }] }).request_state).toBe("unknown_status_9")
    expect(movie([], { status: 5, requests: [{ status: 5 }] })).toMatchObject({ request_state: "completed", on_shelf: false, shelf_state: "not_on_shelf" })
  })

  it("says it does not know when the payload carries no request list", () => {
    expect(movie([], { status: 5 }).request_state).toBe("unknown_check_media_request_status")
    expect(movie([]).request_state).toBe("never_requested")
  })

  it("matches a series by TVDB id and puts its arr id in sonarr_id only", () => {
    const sonarr = { kind: "series", source: "sonarr", service_id: 5, tmdb_id: null, tvdb_id: 11, has_file: false, queued: false }
    const series = shelfItem({ id: 9, mediaType: "tv", name: "The Kite Show", firstAirDate: "2019-06-07", mediaInfo: { status: 3, externalServiceId: 5, tvdbId: 11, requests: [] } }, [sonarr])
    expect(series.shelf_state).toBe("in_sonarr_not_downloading")
    expect(series.sonarr_id).toBe(5)
    expect(series.radarr_id).toBeNull()
  })
})

describe("media MCP — the tool rules live in the tool descriptions", () => {
  it("carries the tool rules that left the psyche", async () => {
    const mod: any = await import("../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")
    const description = (name: string): string => mod.TOOLS.find((t: any) => t.name === name).description
    const anchors: Array<[string, RegExp]> = [
      ["media_request", /is the request/iu],
      ["media_request", /jellyseerr/iu],
      ["media_search", /read from Radarr\/Sonarr this call/iu],
      ["media_request_status", /diagnosis/iu],
      ["media_chain_health", /credit/iu],
      ["media_queue", /resolve_await/iu],
      ["media_quality_profile", /prefer .?assign/iu],
      ["media_quality_profile", /media_search_now/iu],
      ["media_fill_missing", /replaces a stalled download it keeps by itself/iu],
      ["media_fill_missing", /goal_met/iu],
      ["media_release_search", /scene_code/iu],
      ["media_release_grab", /seeders/iu],
    ]
    for (const [name, anchor] of anchors) expect(description(name), `${name} ${anchor}`).toMatch(anchor)
    expect(description("media_diagnose_and_fix")).not.toMatch(/refuses|cannot help/iu)
    expect(description("media_release_grab")).not.toMatch(/is refused/iu)
  })

  it("no tool description refuses, asks permission or offers instead of doing", async () => {
    const mod: any = await import("../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")
    for (const tool of mod.TOOLS) {
      const texts = [tool.description, ...Object.values(tool.inputSchema.properties ?? {}).map((p: any) => p.description ?? "")]
      for (const text of texts) expect(text, tool.name).not.toMatch(/refus|won't|permission|ask (?:him|the owner)|(?<!never )\boffer (?:to|retry)/iu)
    }
  })
})
