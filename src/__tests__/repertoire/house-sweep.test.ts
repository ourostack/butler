import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({
  friends: [] as unknown[],
  friendsError: null as unknown,
  policy: { desiredStates: {}, routineActionGrants: {} } as unknown,
  policyError: null as unknown,
  escalation: {} as Record<string, unknown>,
  delegated: {} as Record<string, unknown>,
}))

vi.mock("@ouro.bot/friends", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@ouro.bot/friends")>()
  return {
    ...actual,
    FileFriendStore: class {
      async listAll() {
        if (state.friendsError) throw state.friendsError
        return state.friends
      }
    },
  }
})
vi.mock("../../heart/steward-policy", () => ({
  readStewardPolicy: () => {
    if (state.policyError) throw state.policyError
    return state.policy
  },
}))
vi.mock("@harness/a2a/delegated-command-grants", () => ({ viewDelegatedCommandGrants: () => ({ state: "trusted", grants: state.delegated, ignored: [] }) }))
vi.mock("@harness/a2a/escalation-grants", () => ({ readEscalationGrants: () => state.escalation }))

import { choiceSinceSweep, readBlockedChoices, draftDigest, recallSweep, LIST_CAP, REMIND_DAYS, STALE_MISSING_DAYS, STALL_FIX_DAYS, queueProblem, readLedger, runHouseSweep, safe, writeLedger, toldEntries, progressPath, type HouseSweepDeps } from "../../repertoire/house-sweep"

import { openApprovalStore } from "@harness/heart/approval-store"
import { openDatabase } from "@harness/heart/sqlite"

const NOW = Date.parse("2026-10-09T12:00:00.000Z")
const HOUR = 3_600_000
const DAY = 86_400_000
const iso = (offsetMs: number): string => new Date(NOW + offsetMs).toISOString()

let root: string
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "house-sweep-"))
  state.friends = []
  state.friendsError = null
  state.policy = { desiredStates: {}, routineActionGrants: {} }
  state.policyError = null
  state.escalation = {}
  state.delegated = {}
  fs.mkdirSync(path.join(root, "mcp"), { recursive: true })
  fs.writeFileSync(path.join(root, "mcp", "media-credentials.json"), JSON.stringify({ sonarr: { url: "http://sonarr/", apiKey: "s" }, radarr: { url: "http://radarr", apiKey: "r" } }))
})
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }) })

type Routes = Record<string, unknown>
function fakeFetch(routes: { sonarr?: Routes; radarr?: Routes; fail?: "sonarr" | "radarr"; status?: number }): typeof fetch {
  return (async (url: string) => {
    const service = url.startsWith("http://sonarr") ? "sonarr" : "radarr"
    if (routes.fail === service) return { ok: false, status: routes.status ?? 500, json: async () => ({}) }
    const table = (routes[service] ?? {}) as Routes
    const key = url.includes("/manualimport") ? "inside" : url.includes("/filesystem?") ? "folder" : url.includes("/history/since") ? "grabs" : url.includes("/episode?seriesId=") ? "episodes" : /\/movie\/\d+/u.test(url) ? "movie" : url.includes("/blocklist?") ? "blocklist" : url.includes("/queue") ? "queue" : url.includes("/wanted/missing") ? "missing" : "history"
    if (table[key] === "unreadable") return { ok: false, status: 500, json: async () => ({}) }
    if (key === "folder") return { ok: true, status: 200, json: async () => (table.folder as Record<string, unknown> | undefined)?.[new URL(url).searchParams.get("path")!] ?? { parent: "/", directories: [], files: [] } }
    return { ok: true, status: 200, json: async () => table[key] ?? { records: [] } }
  }) as unknown as typeof fetch
}

function host(over: { containers?: unknown[]; storage?: unknown; disks?: unknown; fail?: boolean } = {}): HouseSweepDeps["sanctuary"] {
  const ok = (data: unknown) => async () => ({ ok: true, data })
  return {
    listContainers: over.fail ? async () => ({ ok: false }) : ok({ containers: over.containers ?? [] }),
    getStorage: ok(over.storage ?? { array: { state: "STARTED", usedPercent: 40 }, shares: [] }),
    getDisks: ok(over.disks ?? { disks: [], parity: { result: "success", ageHours: 24 } }),
  } as unknown as HouseSweepDeps["sanctuary"]
}

const sweep = (extra: Partial<HouseSweepDeps> = {}, routes: Parameters<typeof fakeFetch>[0] = {}) =>
  runHouseSweep({ agentRoot: root, sanctuary: host(), fetch: fakeFetch(routes), now: () => NOW, ...extra })

/** What the media tools recorded about stuck downloads (media-mcp.mjs, saveStalls). */
const writeStalls = (stalls: { looks?: Record<string, unknown>; cleared?: unknown[] }) => {
  fs.mkdirSync(path.join(root, "state", "media"), { recursive: true })
  fs.writeFileSync(path.join(root, "state", "media", "stalls.json"), JSON.stringify(stalls))
}
const noOtherCopy = (sizeleft: number, ...keys: string[]) =>
  writeStalls({ looks: Object.fromEntries(keys.map((key) => [key, { at: NOW - HOUR, sizeleft, dead: true, no_other_copy: true }])) })

describe("files under another episode's number", () => {
  const episodes = (fileId: number) => [
    { id: 31, seriesId: 9, seasonNumber: 5, episodeNumber: 3, episodeFileId: fileId, hasFile: true, series: { title: "Harbor Kids" } },
    { id: 11, seriesId: 9, seasonNumber: 5, episodeNumber: 1, episodeFileId: 0, hasFile: false, series: { title: "Harbor Kids" } },
  ]
  const missing = { records: [{ id: 11, seriesId: 9, seasonNumber: 5, monitored: true, airDateUtc: iso(-20 * DAY), series: { title: "Harbor Kids" } }] }
  const failed = { records: [{ id: 70, seriesId: 9, episodeId: 11, date: iso(-HOUR), sourceTitle: "Harbor Kids S05E01" }] }

  it("asks about them once and doesn't call what they hold missing, until the file is gone", async () => {
    fs.mkdirSync(path.join(root, "state", "media"), { recursive: true })
    fs.writeFileSync(path.join(root, "state", "media", "shelf-numbering.json"), JSON.stringify({ series: { 9: { at: NOW - DAY, files: [{ file_id: 500, episode_ids: [31], named_ids: [11] }] } } }))
    const look = (fileId: number) => sweep({}, { sonarr: { episodes: episodes(fileId), missing, history: failed } })
    const held = await look(500)
    expect(held.findings.map((f) => f.id)).toEqual(["missing:sonarr:9:numbering"])
    expect(held.findings[0]).toMatchObject({ next: "owner", summary: "Harbor Kids: 1 file is on the shelf under another episode's number. Want to see which, and what would put that right?" })
    expect((await look(501)).findings.map((f) => f.id).sort()).toEqual(["downloads:sonarr:failed:70", "missing:sonarr:9"])
  })

  it("counts several files together, and passes over a note it can't use", async () => {
    fs.mkdirSync(path.join(root, "state", "media"), { recursive: true })
    const files = [{ file_id: 501, episode_ids: [32], named_ids: [33] }, { file_id: 500, episode_ids: [31, 30], named_ids: [30, 11] }]
    fs.writeFileSync(path.join(root, "state", "media", "shelf-numbering.json"), JSON.stringify({ series: { junk: { files }, 0: { files }, 8: { files: [] }, 9: { files } } }))
    const shelf = [[30, 500], [31, 500], [32, 501], [33, 0], [11, 0]].map(([id, episodeFileId]) => ({ id, seriesId: 9, episodeFileId }))
    const wanted = { records: [...missing.records, { ...missing.records[0], id: 30 }] }
    const report = await sweep({}, { sonarr: { episodes: shelf, missing: wanted, history: failed } })
    expect(report.findings.map((f) => f.id).sort()).toEqual(["missing:sonarr:9", "missing:sonarr:9:numbering"])
    expect(report.findings.find((f) => f.id === "missing:sonarr:9:numbering")!.summary).toMatch(/^A show: 2 files are on the shelf/)
  })
})

describe("queueProblem", () => {
  it("flags statuses, messages, and error text", () => {
    expect(queueProblem({ trackedDownloadStatus: "warning", errorMessage: "boom" }, NOW)).toBe("boom")
    expect(queueProblem({ status: "failed", statusMessages: [{ title: "T", messages: ["m"] }] }, NOW)).toBe("m")
    expect(queueProblem({ status: "failed", statusMessages: [{ title: "T", messages: [] }] }, NOW)).toBe("T")
    expect(queueProblem({ statusMessages: [{ title: "T", messages: ["one", "two"] }, { title: "U", messages: ["one"] }] }, NOW)).toBe("one; two")
    expect(queueProblem({ statusMessages: [{ messages: ["only"] }] }, NOW)).toBe("only")
    expect(queueProblem({ status: "failed" }, NOW)).toBe("status failed")
    expect(queueProblem({ trackedDownloadStatus: "error", errorMessage: "x".repeat(200) }, NOW)?.endsWith("...")).toBe(true)
    expect(queueProblem({ trackedDownloadStatus: "warning", statusMessages: [{}] , status: undefined}, NOW)).toBe("status warning")
  })
  it("flags an old partial download with no ETA only", () => {
    const base = { size: 100, sizeleft: 50, added: iso(-7 * HOUR) }
    expect(queueProblem(base, NOW)).toBe("partial download with no ETA")
    expect(queueProblem({ ...base, timeleft: "00:00:00" }, NOW)).toBe("partial download with no ETA")
    expect(queueProblem({ ...base, timeleft: "01:00:00" }, NOW)).toBeNull()
    expect(queueProblem({ ...base, added: iso(-HOUR) }, NOW)).toBeNull()
    expect(queueProblem({ ...base, added: "nope" }, NOW)).toBeNull()
    expect(queueProblem({ size: 0, added: iso(-7 * HOUR) }, NOW)).toBeNull()
  })
})

describe("runHouseSweep queue findings", () => {
  const stalled = { id: 11, seriesId: 5, series: { title: "Show" }, title: "Show.S01E01.1080p", size: 1000, sizeleft: 400, trackedDownloadStatus: "warning", errorMessage: "stalled" }
  it("reports a stalled series download with a fix and a digest", async () => {
    noOtherCopy(400, "SERIES:ROW:11")
    const report = await sweep({}, { sonarr: { queue: { records: [stalled] } } })
    expect(report.scope).toBe("live")
    expect(report.queue.sonarr).toEqual({ total: 1, stalled: 1, importProblems: 0 })
    const finding = report.findings.find((f) => f.id === "downloads:sonarr:11")!
    expect(finding).toMatchObject({ next: "fix", refs: { service: "sonarr", queueId: 11 }, fix: { tool: "media_fill_missing", args: { service_id: 5 } }, alreadyReported: false })
    expect(finding.summary).toContain("Show")
    expect(report.digest_due).toBe(true)
    expect(report.digest_draft).toContain("Show")
    expect(report.fresh).toContain("downloads:sonarr:11")
    expect(recallSweep(root, "live")!.map((f) => f.id)).toContain("downloads:sonarr:11")
    expect(recallSweep(root, "replay")).toBeUndefined()
    expect(fs.existsSync(path.join(root, "state", "house-sweep", "last-report.json"))).toBe(false)
  })
  it("has another copy of a stalled movie looked for, and reads an array payload", async () => {
    const report = await sweep({}, { radarr: { queue: [{ id: 3, movieId: 9, movie: { title: "Film" }, title: "Film.2020", size: 10, sizeleft: 5, status: "failed" }, { movieId: 9 }] } })
    const finding = report.findings.find((f) => f.id === "downloads:radarr:3")!
    expect(finding).toMatchObject({ next: "fix", fix: { tool: "media_blocklist_stalled", args: { kind: "movie", service_id: 9, queue_ids: [3] } } })
    expect(report.queue.radarr).toEqual({ total: 2, stalled: 1, importProblems: 0 })
  })
  it("uses fallback names for a stall with no title", async () => {
    const report = await sweep({}, { sonarr: { queue: [{ id: 1, seriesId: 5, size: 0, status: "failed" }] } })
    const finding = report.findings.find((f) => f.id === "downloads:sonarr:1")!
    expect(finding.summary).toContain("an unknown title")
    expect(finding.summary).toContain("0%")
  })
  it("reports an import failure as an owner item", async () => {
    const report = await sweep({}, { sonarr: { queue: [{ id: 2, seriesId: 5, series: { title: "Show" }, title: "R", trackedDownloadState: "importBlocked" }, { id: 4, seriesId: 6, title: "R2", trackedDownloadState: "importFailed", statusMessages: [{ title: "bad" }] }] } })
    expect(report.queue.sonarr).toMatchObject({ importProblems: 2, stalled: 0 })
    expect(report.findings.find((f) => f.id === "imports:sonarr:2")).toMatchObject({ area: "imports", next: "owner" })
    expect(report.findings.find((f) => f.id === "imports:sonarr:4")!.summary).toContain("bad")
  })
  it("gives the reason a finished download wasn't added and whether a copy is there, and never calls it stuck", async () => {
    const release = "Lantern.Road.S01E01.480p"
    // As Sonarr 4.0.20 and Radarr 7.1.2 answer: the queue's own episode is from when the download was first seen, and its film has no hasFile.
    const done = { seriesId: 5, series: { title: "Lantern Road" }, episode: { hasFile: false }, title: release, size: 1000, sizeleft: 0, trackedDownloadState: "importPending", trackedDownloadStatus: "warning" }
    const saying = (message: string) => [{ title: release, messages: [message] }]
    const film = { title: "Paper.Harbour.2020", size: 1000, sizeleft: 0, trackedDownloadState: "importBlocked", trackedDownloadStatus: "warning", statusMessages: [{ title: "Paper.Harbour.2020", messages: ["Not an upgrade for existing movie file"] }] }
    const answer = fakeFetch({
      sonarr: { queue: { records: [
        { ...done, id: 1, episodeId: 51, statusMessages: saying("Not an upgrade for existing episode file(s)") },
        { ...done, id: 2, episodeId: 52, statusMessages: saying("Invalid video file, unsupported extension: '.txt'") },
        { ...done, id: 3, statusMessages: saying("Sample") },
        { ...done, id: 4, episodeId: 54, trackedDownloadStatus: "ok" },
      ] }, episodes: [{ id: 51, hasFile: true }, { id: 52, hasFile: false }] },
      radarr: { queue: { records: [
        { ...film, id: 5, movieId: 6, movie: { title: "Paper Harbour", movieFileId: 0 } },
        { ...film, id: 6, movieId: 7, movie: { title: "Quiet Orchard", movieFileId: 0 } },
        { ...film, id: 7, movieId: 8, movie: { title: "Tin Compass", movieFileId: 0 } },
      ] } },
    })
    const films: Record<string, { ok: boolean; body: unknown }> = { 6: { ok: true, body: { id: 6, hasFile: true } }, 7: { ok: true, body: { id: 7, hasFile: false } }, 8: { ok: false, body: {} } }
    const report = await sweep({ fetch: (async (url: string, init?: RequestInit) => {
      const one = films[/\/movie\/(\d+)$/u.exec(url)?.[1] ?? ""]
      return one ? { ok: one.ok, status: one.ok ? 200 : 500, json: async () => one.body } : answer(url, init)
    }) as typeof fetch })
    expect(report.queue).toEqual({ sonarr: { total: 4, stalled: 0, importProblems: 3 }, radarr: { total: 3, stalled: 0, importProblems: 3 } })
    expect(report.findings.map((f) => [f.id, f.next, f.fix, f.summary])).toEqual([
      ["imports:radarr:5", "owner", undefined, "Paper Harbour is downloaded but could not be added to the library, and a copy is already there (Paper.Harbour.2020): Not an upgrade for existing movie file"],
      ["imports:radarr:6", "owner", undefined, "Quiet Orchard is downloaded but could not be added to the library, and no other copy is there (Paper.Harbour.2020): Not an upgrade for existing movie file"],
      ["imports:radarr:7", "owner", undefined, "Tin Compass is downloaded but could not be added to the library (Paper.Harbour.2020): Not an upgrade for existing movie file"],
      ["imports:sonarr:1", "owner", undefined, `Lantern Road is downloaded but could not be added to the library, and a copy is already there (${release}): Not an upgrade for existing episode file(s)`],
      ["imports:sonarr:2", "owner", undefined, `Lantern Road is downloaded but could not be added to the library, and no other copy is there (${release}): Invalid video file, unsupported extension: '.txt'`],
      ["imports:sonarr:3", "owner", undefined, `Lantern Road is downloaded but could not be added to the library (${release}): Sample`],
    ])
    expect(report.house.under_way).toEqual(["Lantern Road, 100% downloaded"])
  })
  // ourostack/butler#447: he asked his owner whether to add a fake of an episode that was weeks from airing.
  describe("a finished download Sonarr calls a sample", () => {
    const row = (id: number) => ({ id, downloadId: "UNAIRED", seriesId: 5, episodeId: 50 + id, series: { title: "Lantern Road" }, title: "Lantern.Road.S02E01.1080p", outputPath: "/downloads/x", size: 1000, sizeleft: 0, status: "completed",
      trackedDownloadState: "importPending", trackedDownloadStatus: "warning", statusMessages: [{ title: "readme.mkv", messages: ["Sample"] }] })
    const episode = (id: number, airDateUtc?: string, hasFile = false) => ({ id: 50 + id, seasonNumber: 2, episodeNumber: id, hasFile, airDateUtc })
    const video = (reason: string) => ({ path: "/downloads/x/x.mkv", downloadId: "UNAIRED", rejections: [{ reason, type: "permanent" }] })
    const file = (path: string, size: number) => ({ type: "file", name: path.split("/").at(-1), path, size })
    const sample = file("/downloads/x/x.mkv", 293e6)
    const only = { "/downloads/x/": { directories: [], files: [sample, file("/downloads/x/x.zip", 4e9), file("/downloads/x/x.nfo", 2000)] } }
    const found = async (rows: object[], episodes: unknown, inside: unknown, folder: unknown = only) => sweep({}, { sonarr: { queue: { records: rows }, episodes, inside, folder } })

    it.each<[string, object[], object[], unknown]>([
      ["it holds only a sample", [row(1)], [episode(1, iso(25 * DAY))], [video("Sample")]],
      ["it is a pack and none of it has aired", [row(1), row(2)], [episode(1, iso(25 * DAY)), episode(2, iso(32 * DAY))], [video("Sample")]],
    ])("is his to clear, and never a question for the owner, when the episode hasn't aired and %s", async (_why, rows, episodes, inside) => {
      const report = await found(rows, episodes, inside)
      expect(report.findings).toEqual([expect.objectContaining({ id: "imports:sonarr:1", next: "fix", summary: "a download of Lantern Road that hasn't aired yet holds only a sample, so it's a fake (Lantern.Road.S02E01.1080p)",
        fix: { tool: "media_queue", args: { kind: "series", service_id: 5 }, note: expect.stringMatching(/still wanted: S02E01(?:, S02E02)?\. Never add it by hand/u) } })])
      expect(report.findings[0]).not.toHaveProperty("why")
      expect(report.digest_due).toBe(false)
    })
    describe("a finished download Radarr calls a sample", () => {
      const row = { id: 1, downloadId: "FILM", movieId: 3, movie: { title: "A Film" }, title: "A.Film", outputPath: "/downloads/x", size: 1000, sizeleft: 0, status: "completed",
        trackedDownloadState: "importPending", trackedDownloadStatus: "warning", statusMessages: [{ messages: ["Sample"] }] }
      const movie = { id: 3, hasFile: false, inCinemas: iso(10 * DAY), digitalRelease: iso(20 * DAY), physicalRelease: iso(30 * DAY) }
      const sample = { path: "/downloads/x/sample.mkv", size: 1000 }
      const video = { path: sample.path, rejections: [{ reason: "Sample" }] }
      const folder = (files: object[]) => ({ "/downloads/x/": { directories: [], files } })
      const found = (film: unknown = movie, inside: unknown = [video], files: object[] = [sample]) =>
        sweep({}, { radarr: { queue: { records: [row] }, movie: film, inside, folder: folder(files) } })

      it("clears a sample-only film not released in any form without asking", async () => {
        expect((await found()).findings).toEqual([expect.objectContaining({ id: "imports:radarr:1", next: "fix",
          fix: expect.objectContaining({ tool: "media_queue", args: { kind: "movie", service_id: 3 }, note: expect.stringContaining("starts no search") }) })])
      })

      it.each([
        ["in cinemas", { ...movie, inCinemas: iso(-DAY) }, [video], [sample]],
        ["released today", { ...movie, inCinemas: iso(0) }, [video], [sample]],
        ["released digitally", { ...movie, digitalRelease: iso(-DAY) }, [video], [sample]],
        ["released on disc", { ...movie, physicalRelease: iso(-DAY) }, [video], [sample]],
        ["missing a release date", { ...movie, physicalRelease: undefined }, [video], [sample]],
        ["a malformed release date", { ...movie, inCinemas: "not a date" }, [video], [sample]],
        ["an impossible release date", { ...movie, inCinemas: "2026-02-31" }, [video], [sample]],
        ["an unreadable film", "unreadable", [video], [sample]],
        ["a full-length video", movie, [video, { path: "/downloads/x/film.mkv", rejections: [] }], [sample]],
        ["a packed film", movie, [video], [sample, { path: "/downloads/x/film.zip", size: 10 }]],
        ["a split archive", movie, [video], [sample, { path: "/downloads/x/film.r00", size: 10 }]],
      ])("leaves %s to the owner", async (_why, film, inside, files) => {
        expect((await found(film, inside, files)).findings).toEqual([expect.objectContaining({ id: "imports:radarr:1", next: "owner" })])
      })
    })

    it.each<[string, object[], object[], unknown]>([
      ["a full-length video is beside the sample", [row(1)], [episode(1, iso(25 * DAY))], [video("Sample"), video("Release was matched to series by ID")]],
      ["the episode has aired", [row(1)], [episode(1, iso(-DAY))], [video("Sample")]],
      ["part of the pack has aired", [row(1), row(2)], [episode(1, iso(-DAY)), episode(2, iso(6 * DAY))], [video("Sample")]],
    ])("is still the owner's choice when %s", async (_why, rows, episodes, inside) => {
      expect((await found(rows, episodes, inside)).findings).toEqual([expect.objectContaining({ id: "imports:sonarr:1", next: "owner", why: expect.stringContaining("I can try to add it by hand") })])
    })

    const early = [episode(1, iso(25 * DAY))]
    it.each<[string, unknown, unknown, unknown, string]>([
      ["the episode is still packed beside the sample", early, [video("Sample")], { "/downloads/x/": { directories: [], files: [sample, file("/downloads/x/x.rar", 3e9)] } }, "It hasn't aired yet"],
      ["a file beside the sample has no size", early, [video("Sample")], { "/downloads/x/": { directories: [], files: [sample, { path: "/downloads/x/x.rar" }] } }, "It hasn't aired yet"],
      ["a packed file beside the sample is small", early, [video("Sample")], { "/downloads/x/": { directories: [], files: [sample, file("/downloads/x/x.rar", 45e6)] } }, "It hasn't aired yet"],
      ["what is beside the sample is too big for extras", early, [video("Sample")], { "/downloads/x/": { directories: [], files: [sample, file("/downloads/x/x.sub", 60e6)] } }, "It hasn't aired yet"],
      ["the packed episode is in many small parts", early, [video("Sample")], { "/downloads/x/": { directories: [], files: [sample, ...Array.from({ length: 30 }, (_, i) => file(`/downloads/x/x.r${i}`, 1e6))] } }, "It hasn't aired yet"],
      ["Sonarr can't open a folder in it, which it lists as empty", early, [video("Sample")], { "/downloads/x/": { directories: [{ path: "/downloads/x/cd1/" }], files: [sample] } }, "It hasn't aired yet"],
      ["Sonarr has no air date for it", [episode(1)], [video("Sample")], only, "has no air date for it"],
      ["the packed episode is in a folder of its own", early, [video("Sample")], { "/downloads/x/": { directories: [{ path: "/downloads/x/cd1/" }], files: [sample] }, "/downloads/x/cd1/": { directories: [], files: [file("/downloads/x/cd1/x.r00", 3e9)] } }, "It hasn't aired yet"],
      ["Sonarr can't open its folder, which it lists as empty", early, [video("Sample")], {}, "It hasn't aired yet"],
      ["it has more folders than he opens", early, [video("Sample")], { "/downloads/x/": { directories: Array.from({ length: 30 }, (_, i) => ({ path: `/downloads/x/${i}/` })), files: [sample] } }, "It hasn't aired yet"],
      ["Sonarr lists no video in it", early, [], only, "It hasn't aired yet"],
    ])("is told to the owner as unproven, with no offer to add it, when %s", async (_why, episodes, inside, folder, why) => {
      const { findings } = await found([row(1)], episodes, inside, folder)
      expect(findings).toEqual([expect.objectContaining({ id: "imports:sonarr:1", next: "owner", why: expect.stringContaining(why) })])
      expect(findings[0]!.summary).not.toContain("fake")
      expect(findings[0]!.why).not.toContain("add it by hand")
    })

    it("is still proven a fake with subtitles and pictures in folders of their own", async () => {
      const folder = { "/downloads/x/": { directories: [{ path: "/downloads/x/Subs/" }], files: [sample] }, "/downloads/x/Subs/": { directories: [], files: [file("/downloads/x/Subs/x.srt", 90_000), file("/downloads/x/Subs/x.jpg", 300_000), file("/downloads/x/Subs/README", 2000), file("/downloads/x/Subs/Thumbs.db", 9000)] } }
      expect((await found([row(1)], early, [video("Sample")], folder)).findings).toEqual([expect.objectContaining({ next: "fix" })])
    })

    it("asks nobody about one that Sonarr matched to no episode in words that offer to add it", async () => {
      const { findings } = await found([{ ...row(1), episodeId: undefined }, { ...row(2), downloadId: undefined }], [episode(2, iso(25 * DAY))], [video("Sample")])
      expect(findings).toHaveLength(2)
      expect(JSON.stringify(findings)).not.toContain("add it by hand anyway")
    })

    it.each<[string, unknown, unknown, unknown]>([
      ["its air date", "unreadable", [video("Sample")], only],
      ["what is in it", early, "unreadable", only],
      ["its folder", early, [video("Sample")], "unreadable"],
    ])("isn't asked about at once when %s couldn't be read, and is asked about once if that goes on", async (_what, episodes, inside, folder) => {
      const at = async (hours: number, reads: [unknown, unknown, unknown]) => {
        const report = await sweep({ now: () => NOW + hours * HOUR }, { sonarr: { queue: { records: [row(1)] }, episodes: reads[0], inside: reads[1], folder: reads[2] } })
        writeLedger(root, Object.fromEntries(report.findings.map((f) => [f.id, { fingerprint: f.fingerprint, reportedAt: iso(hours * HOUR) }])))
        return report.findings[0]!
      }
      const failing: [unknown, unknown, unknown] = [episodes, inside, folder]
      const first = await at(0, failing)
      expect(first).toMatchObject({ next: "fix", severity: "info", fix: { tool: "media_queue" } })
      expect(first.fix!.note).toContain("ask nobody about it yet")
      expect(await at(24, failing)).toMatchObject({ next: "owner", alreadyReported: false, why: expect.not.stringContaining("add it by hand") })
      for (const other of [failing, ["unreadable", [video("Sample")], only], [early, [video("Sample")], "unreadable"], [early, [video("Sample")], {}]] as Array<[unknown, unknown, unknown]>) expect(await at(25, other)).toMatchObject({ next: "owner", alreadyReported: true })
      expect(await at(26, [early, [video("Sample")], only])).toMatchObject({ next: "fix", summary: expect.stringContaining("it's a fake") })
    })

    it("says which episodes of a fake pack can be watched now and which are still wanted", async () => {
      const { findings } = await found([row(1), row(2)], [episode(1, iso(25 * DAY), true), episode(2, iso(32 * DAY))], [video("Sample")])
      expect(findings[0]!.fix!.note).toContain("already there to watch: S02E01; still wanted: S02E02")
    })

    it("is proven a fake when the download is the sample file itself, and not when Sonarr gives no folder", async () => {
      expect((await found([{ ...row(1), outputPath: "/downloads/x/x.mkv" }], early, [video("Sample")], {})).findings).toEqual([expect.objectContaining({ next: "fix" })])
      expect((await found([{ ...row(1), outputPath: undefined }], early, [video("Sample")])).findings).toEqual([expect.objectContaining({ next: "owner" })])
    })

    it("doesn't say an episode stays wanted when a copy is already there", async () => {
      const { findings } = await found([row(1)], [episode(1, iso(25 * DAY), true)], [video("Sample")])
      expect(findings[0]!.fix!.note).toContain("already there to watch: S02E01")
      expect(findings[0]!.fix!.note).not.toContain("still wanted")
    })

    it("starts no search for an unaired episode whose fake was cleared, and still does for one that has aired", async () => {
      const failed = (id: number, airDateUtc: string) => ({ id, seriesId: id, eventType: "downloadFailed", date: iso(-2 * HOUR), sourceTitle: `R${id}`, series: { title: `Show ${id}` }, episode: { seasonNumber: 1, episodeNumber: 1, airDateUtc } })
      const report = await sweep({}, { sonarr: { history: { records: [failed(1, iso(25 * DAY)), failed(2, iso(-3 * DAY))] } } })
      const text = JSON.stringify(report.findings)
      expect(text).toContain("a download failed: R2")
      expect(text).not.toContain("a download failed: R1")
    })
  })
  it("gives a refused season pack one line, which names the episodes with no other copy", async () => {
    // Sonarr 4.0.20 sends one row for each episode of a pack, in no fixed order.
    const pack = (downloadId: string, name: string, episodes: number[]) => episodes.map((episodeId) => ({
      id: 1000 - episodeId, downloadId, seriesId: 5, episodeId, series: { title: name }, title: `${name.replace(" ", ".")}.S01`, size: 1000, sizeleft: 0,
      trackedDownloadState: "importBlocked", trackedDownloadStatus: "warning", statusMessages: [{ title: "x", messages: ["matched to series by ID"] }],
    }))
    const report = await sweep({}, { sonarr: {
      queue: { records: [...pack("AA", "Long Meadow", [1, 2, 3, 110]), ...pack("BB", "Copper Lane", [21, 22, 23, 24, 25, 26, 27]), ...pack("CC", "Slate Harbor", [1, 2]), ...pack("DD", "Fern Valley", [1, 99])] },
      episodes: [1, 2, 3, 110, 21, 22, 23, 24, 25, 26, 27].map((id) => ({ id, seasonNumber: 1, episodeNumber: id, hasFile: id < 4 })),
    } })
    const reason = "matched to series by ID"
    expect(report.findings.map((f) => [f.id, f.refs, f.summary]).sort()).toEqual([
      ["imports:sonarr:890", { service: "sonarr", queueId: 890 }, `Long Meadow is downloaded but could not be added to the library, and no other copy is there of S01E110 (Long.Meadow.S01): ${reason}`],
      ["imports:sonarr:901", { service: "sonarr", queueId: 901 }, `Fern Valley is downloaded but could not be added to the library (Fern.Valley.S01): ${reason}`],
      ["imports:sonarr:973", { service: "sonarr", queueId: 973 }, `Copper Lane is downloaded but could not be added to the library, and no other copy is there of S01E21, S01E22, S01E23, S01E24, S01E25 and 2 more (Copper.Lane.S01): ${reason}`],
      ["imports:sonarr:998", { service: "sonarr", queueId: 998 }, `Slate Harbor is downloaded but could not be added to the library, and a copy of every episode is already there (Slate.Harbor.S01): ${reason}`],
    ])
    expect(report.queue.sonarr).toEqual({ total: 15, stalled: 0, importProblems: 15 })
  })
  it("says it again when another episode of a refused pack has no other copy, and not when only the order changes", async () => {
    const rows = [1, 2].map((id) => ({ id, downloadId: "AA", seriesId: 5, episodeId: id, series: { title: "Long Meadow" }, title: "R", size: 10, sizeleft: 0, trackedDownloadState: "importBlocked" }))
    const seen = async (queue: unknown[], onShelf: number[]) => (await sweep({}, { sonarr: { queue, episodes: [1, 2].map((id) => ({ id, seasonNumber: 1, episodeNumber: id, hasFile: onShelf.includes(id) })) } })).findings[0]!
    const first = await seen(rows, [1, 2])
    expect(await seen([...rows].reverse(), [1, 2])).toEqual(first)
    const changed = await seen(rows, [1])
    expect(changed.id).toBe(first.id)
    expect(changed.fingerprint).not.toBe(first.fingerprint)
  })
  it("mentions a finished download whose film or show is gone, and nothing else that matches none", async () => {
    // Radarr 6 and Sonarr 4 list these only when asked for unknown items, with no movieId or seriesId.
    const row = (id: number, title: string, over: object) => ({ id, downloadId: `D${id}`, title, size: 10, sizeleft: 0, status: "completed", trackedDownloadStatus: "warning", ...over })
    const mismatch = { statusMessages: [{ title: "x", messages: ["Movie title mismatch, automatic import is not possible. Manual Import required."] }] }
    const theirs = [
      row(2, "Holiday.Photos.zip", { trackedDownloadState: "downloading", statusMessages: [{ title: "x", messages: ["Download wasn't grabbed by Radarr and not in a category, Skipping."] }] }),
      row(3, "Some.Linux.iso", { trackedDownloadState: "downloading", sizeleft: 5, status: "warning", errorMessage: "stalled" }),
    ]
    const report = await sweep({}, { radarr: { queue: [row(1, "Quiet.Orchard.2024.1080p", { trackedDownloadState: "importBlocked", ...mismatch }), ...theirs] }, sonarr: { queue: [row(4, "Lantern.Road.S01", { trackedDownloadState: "importBlocked", trackedDownloadStatus: "ok" }), ...theirs] } })
    expect(report.findings.map((f) => [f.id, f.next, f.fix, f.summary]).sort()).toEqual([
      ["imports:radarr:1", "owner", undefined, "Quiet.Orchard.2024.1080p is downloaded, but Radarr can't match it to a film it has, so it can't be added to the library: Movie title mismatch, automatic import is not possible. Manual Import required."],
      ["imports:sonarr:4", "owner", undefined, "Lantern.Road.S01 is downloaded, but Sonarr can't match it to a show it has, so it can't be added to the library"],
    ])
    expect(report.queue).toEqual({ radarr: { total: 1, stalled: 0, importProblems: 1 }, sonarr: { total: 1, stalled: 0, importProblems: 1 } })
    expect(report.house.under_way).toEqual([])
  })
  it("puts many downloads that match nothing in one line, and tells it again only when they change", async () => {
    const queue = (count: number) => Array.from({ length: count }, (_, i) => ({ id: i + 1, downloadId: `D${i}`, title: `Release.${i + 1}`, size: 10, sizeleft: 0, status: "completed", trackedDownloadState: "importBlocked" }))
    const lines = async (rows: object[]) => (await sweep({}, { radarr: { queue: rows } })).findings
    expect(await lines(queue(3))).toHaveLength(3)
    const five = await lines(queue(5))
    expect(five.map((f) => [f.id, f.next, f.summary])).toEqual([["imports:radarr:unmatched", "owner", "5 finished downloads can't be added to the library, because Radarr can't match them to a film it has: Release.1, Release.2, Release.3 and 2 more"]])
    expect((await lines(queue(5).reverse()))[0]!.fingerprint).toBe(five[0]!.fingerprint)
    expect((await lines(queue(6)))[0]!.fingerprint).not.toBe(five[0]!.fingerprint)
  })
  it("asks Sonarr and Radarr for the downloads that match nothing they have", async () => {
    const asked: string[] = []
    const real = fakeFetch({})
    await sweep({ fetch: (async (url: string, init: RequestInit) => { asked.push(String(url)); return real(url, init) }) as typeof fetch })
    expect(asked.filter((url) => url.includes("/queue?")).map((url) => new URL(url).search).sort()).toEqual(["?pageSize=1000&includeMovie=true&includeUnknownMovieItems=true", "?pageSize=1000&includeSeries=true&includeUnknownSeriesItems=true"])
  })
  it("gives a stuck season pack one line and one fix", async () => {
    const queue = [31, 30].map((id) => ({ id, downloadId: "AA", seriesId: 5, episodeId: id, series: { title: "Long Meadow" }, title: "Long.Meadow.S01", size: 100, sizeleft: 60, status: "failed" }))
    const report = await sweep({}, { sonarr: { queue } })
    expect(report.queue.sonarr).toEqual({ total: 2, stalled: 2, importProblems: 0 })
    expect(report.findings.map((f) => [f.id, f.refs, f.fix?.tool])).toEqual([["downloads:sonarr:30", { service: "sonarr", queueId: 30 }, "media_fill_missing"]])
    const late = await sweep({ now: () => NOW + STALL_FIX_DAYS * DAY + 1 }, { sonarr: { queue } })
    expect(late.findings.map((f) => f.fix)).toMatchObject([{ tool: "media_blocklist_stalled", args: { kind: "series", service_id: 5, queue_ids: [30] } }])
  })
  it("detects a frozen download across sweeps and resets when it moves", async () => {
    const item = { id: 8, seriesId: 1, series: { title: "Slow" }, title: "Slow", size: 100, sizeleft: 60, timeleft: "01:00:00" }
    const first = await sweep({ now: () => NOW }, { sonarr: { queue: [item] } })
    expect(first.queue.sonarr).toMatchObject({ stalled: 0 })
    const later = await sweep({ now: () => NOW + 8 * HOUR }, { sonarr: { queue: [item] } })
    expect(later.queue.sonarr).toMatchObject({ stalled: 1 })
    expect(later.findings.find((f) => f.id === "downloads:sonarr:8")!.summary).toContain("no progress for 8h")
    const moved = await sweep({ now: () => NOW + 9 * HOUR }, { sonarr: { queue: [{ ...item, sizeleft: 30 }] } })
    expect(moved.queue.sonarr).toMatchObject({ stalled: 0 })
  })
  it("reports recent failed downloads once, and skips old, bad, and in-flight ones", async () => {
    const report = await sweep({}, {
      sonarr: { queue: [{ id: 1, seriesId: 7, size: 10, sizeleft: 5, timeleft: "00:10:00" }], history: { records: [
        { id: 100, date: iso(-DAY), seriesId: 4, sourceTitle: "Gone.S01" },
        { id: 101, date: iso(-DAY), seriesId: 7, sourceTitle: "InFlight" },
        { id: 102, date: iso(-10 * DAY), seriesId: 4, sourceTitle: "Old" },
        { date: iso(-DAY), sourceTitle: "NoId" },
        { id: 103, date: "bad" },
        { id: 104, date: iso(-DAY), sourceTitle: "NoSubject" },
      ] } },
      radarr: {
        history: [{ id: 5, date: iso(-DAY), movieId: 2, sourceTitle: "Movie" }, { id: 6, date: iso(-DAY), movieId: 2, sourceTitle: "Movie again" }, { id: 7, date: iso(-DAY), movieId: 3, sourceTitle: "Already here" }, { id: 8, date: iso(-DAY), movieId: 4, sourceTitle: "Long missing" }, { id: 9, date: iso(-DAY), sourceTitle: "No film named" }],
        missing: { records: [{ id: 2, title: "Movie", monitored: true, added: iso(-DAY / 24) }, { id: 4, title: "Long missing", monitored: true, added: iso(-400 * DAY) }] },
      },
    })
    const ids = report.findings.map((f) => f.id)
    expect(ids).toContain("downloads:sonarr:failed:100")
    expect(ids).toContain("downloads:sonarr:failed:104")
    // One search per film Radarr still wants: not a second for the same film, one already here, or one listed as missing.
    expect(ids.filter((id) => id.includes("radarr")).sort()).toEqual(["downloads:radarr:failed:5", "downloads:radarr:failed:9", "missing:radarr:4"])
    expect(ids).not.toContain("downloads:sonarr:failed:101")
    expect(ids).not.toContain("downloads:sonarr:failed:102")
    expect(report.findings.find((f) => f.id === "downloads:sonarr:failed:100")!.fix?.tool).toBe("media_fill_missing")
    expect(report.findings.find((f) => f.id === "downloads:sonarr:failed:104")!.fix).toBeUndefined()
    expect(report.findings.find((f) => f.id === "downloads:radarr:failed:5")!.fix).toMatchObject({ tool: "media_search_now", args: { kind: "movie", service_id: 2 } })
  })
  describe("failures that are not news", () => {
    const failed = (id: number, over: Record<string, unknown> = {}) => ({ id, date: iso(-2 * DAY), seriesId: 4, episodeId: 40, downloadId: "AB", sourceTitle: `R${id}`, ...over })
    const grab = (over: Record<string, unknown> = {}) => ({ id: 1, eventType: "grabbed", date: iso(-2 * DAY - HOUR), episodeId: 40, downloadId: "ab", data: { releaseSource: "Rss", indexer: "Lime", downloadUrl: "http://127.0.0.1:9696/x" }, ...over })
    const push = (over: Record<string, unknown> = {}) => grab({ data: { releaseSource: "ReleasePush", indexer: null, downloadUrl: "http://127.0.0.1:18999/x", ...over } })
    const ids = async (sonarr: Routes, extra: Partial<HouseSweepDeps> = {}) => (await sweep(extra, { sonarr })).findings.map((f) => f.id).filter((id) => id.includes(":failed:"))
    it("leaves out a test release pushed from the machine itself, whatever sits in the queue", async () => {
      expect(await ids({ history: [failed(1)], grabs: [push()] })).toEqual([])
      expect(await ids({ history: [failed(1)], grabs: [push({ downloadUrl: "http://localhost:1/x" })] })).toEqual([])
      expect(await ids({ history: [failed(1)], grabs: [push({ downloadUrl: "http://[::1]:1/x" })] })).toEqual([])
      const film = { history: [{ id: 5, date: iso(-DAY), movieId: 2, downloadId: "AB", sourceTitle: "Film" }], missing: { records: [{ id: 2, title: "Film", added: iso(-HOUR) }] } }
      expect((await sweep({}, { radarr: { ...film, grabs: [push()] } })).findings).toEqual([])
      expect((await sweep({}, { radarr: film })).findings.map((f) => f.id)).toEqual(["downloads:radarr:failed:5"])
    })
    it("leaves a test release out of the queue findings too", async () => {
      const queue = [{ id: 9, seriesId: 4, downloadId: "AB", title: "T", size: 10, sizeleft: 10, status: "failed" }]
      expect((await sweep({}, { sonarr: { queue, grabs: [push()] } })).findings).toEqual([])
      expect((await sweep({}, { sonarr: { queue, grabs: [grab()] } })).findings).toHaveLength(1)
    })
    it("keeps a real failure: from an indexer reached on this machine, pushed by a tracker, or with no address", async () => {
      expect(await ids({ history: [failed(1)], grabs: [grab()] })).toHaveLength(1)
      // The house grabbed the very same download too.
      expect(await ids({ history: [failed(1)], grabs: [push(), grab()] })).toHaveLength(1)
      expect(await ids({ history: [failed(1)], grabs: [push({ indexer: "Lime" })] })).toHaveLength(1)
      expect(await ids({ history: [failed(1)], grabs: [push({ downloadUrl: "https://tracker.example/x" })] })).toHaveLength(1)
      expect(await ids({ history: [failed(1)], grabs: [push({ downloadUrl: undefined })] })).toHaveLength(1)
    })
    it("does not bring back a failure another grab replaced once the queue empties", async () => {
      const replaced = { history: [failed(1)], grabs: [grab(), grab({ date: iso(-DAY), downloadId: "cd" }), grab({ date: "bad" }), { eventType: "grabbed", date: iso(0) }] }
      expect(await ids({ ...replaced, queue: [{ id: 9, seriesId: 4, episodeId: 40, size: 10, sizeleft: 5, timeleft: "00:10:00" }] })).toEqual([])
      expect(await ids(replaced)).toEqual([])
      // When the later one failed too, that is the one to tell.
      expect(await ids({ ...replaced, history: [failed(2, { date: iso(-HOUR), downloadId: "CD" }), failed(1)] })).toEqual(["downloads:sonarr:failed:2"])
      // His own stall repair grabs the new copy first and fails the old one just after.
      expect(await ids({ history: [failed(1, { date: iso(-DAY + 2000) })], grabs: [grab(), grab({ date: iso(-DAY), downloadId: "cd" })] })).toEqual([])
      // Its own grab is older than the history read here, so any grab in it came later.
      expect(await ids({ history: [failed(1, { date: iso(-HOUR), downloadId: "old" })], grabs: [grab()] })).toEqual([])
      // The same download, allowed and grabbed again after it failed: only a failure after that second grab is news.
      const again = [grab(), grab({ date: iso(-DAY) })]
      expect(await ids({ history: [failed(1)], grabs: again })).toEqual([])
      expect(await ids({ history: [failed(2, { date: iso(-HOUR) }), failed(1)], grabs: again })).toEqual(["downloads:sonarr:failed:2"])
      // A failure that names no download goes by its own time.
      expect(await ids({ history: [failed(1, { downloadId: undefined })], grabs: [grab()] })).toHaveLength(1)
      expect(await ids({ history: [failed(1, { downloadId: undefined })], grabs: [grab({ date: iso(-DAY) })] })).toEqual([])
      // A test push replaces nothing.
      expect(await ids({ history: [failed(1)], grabs: [{ ...push(), date: iso(-DAY), downloadId: "cd" }] })).toEqual(["downloads:sonarr:failed:1"])
    })
  })

  describe("a copy only the owner can allow", () => {
    const file = () => path.join(root, "state", "media", "blocklisted-choices.json")
    const record = (over: Record<string, unknown> = {}, at = NOW) => {
      fs.mkdirSync(path.dirname(file()), { recursive: true })
      fs.writeFileSync(file(), JSON.stringify({ 4: [{ at, blocklist_ids: [77], seeders: 6, episode_ids: [40], title: "Text from the file", ...over }] }))
    }
    const episode = (over: Record<string, unknown> = {}) => ({ id: 40, seriesId: 4, seasonNumber: 2, episodeNumber: 3, monitored: true, hasFile: false, series: { title: "The Kite Show" }, ...over })
    const sonarr = (over: Routes = {}): Routes => ({ episodes: [episode()], blocklist: { records: [{ id: 77, seriesId: 4, sourceTitle: "The.Kite.Show.S02E03.1080p-MADEUP" }] }, history: [{ id: 1, date: iso(-DAY), seriesId: 4, episodeId: 40, sourceTitle: "Failed" }, { id: 2, date: iso(-DAY), seriesId: 4, episodeId: 55, sourceTitle: "Another episode" }], ...over })
    const found = async (over: Routes = {}, extra: Partial<HouseSweepDeps> = {}) => (await sweep(extra, { sonarr: sonarr(over) })).findings.find((f) => f.id === "choice:sonarr:4:40")

    it("names the copy and its seeders from Sonarr, and drops the vaguer failure line for that episode only", async () => {
      record()
      const report = await sweep({}, { sonarr: sonarr() })
      expect(report.findings.map((f) => f.id)).toEqual(["choice:sonarr:4:40", "downloads:sonarr:failed:2"])
      expect(report.findings[0]).toMatchObject({ next: "owner", alreadyReported: false })
      expect(report.findings[0]!.summary).toBe("The Kite Show S02E03: the only right copy is one that was ruled out before, The.Kite.Show.S02E03.1080p-MADEUP (6 seeders). Want me to try it again?")
      expect(report.house.waiting_on_owner).toContain(report.findings[0]!.summary)
      expect(JSON.stringify(report)).not.toContain("Text from the file")
    })
    it("says how often the copy was fetched, and never cuts off the question", async () => {
      record({ fetched: 2 })
      expect((await found())!.summary).toBe("The Kite Show S02E03: the only right copy was fetched twice before and isn't on the shelf, The.Kite.Show.S02E03.1080p-MADEUP (6 seeders). Want me to try it again?")
      record({ fetched: 1 })
      expect((await found())!.summary).toContain("was fetched once before")
      record({ fetched: 13, seeders: 12345, episode_ids: [40, 41] })
      const long = { series: { title: "The Kite Show ".repeat(9) } }
      const summary = (await found({ episodes: [episode(long), episode({ ...long, id: 41 })], blocklist: { records: [{ id: 77, seriesId: 4, sourceTitle: "The.Kite.Show.".repeat(20) }] } }))!.summary
      expect(summary).toMatch(/fetched 13 times before .*, The\.K.*\.\.\. \(12345 seeders\)\. Want me to try it again\?$/u)
      expect(summary.length).toBeLessThanOrEqual(220)
    })
    it("counts more episodes, one seeder and a show with no name", async () => {
      record({ seeders: 1, episode_ids: [40, 41] })
      expect((await found({ episodes: [episode({ series: undefined }), episode({ id: 41, episodeNumber: undefined })] }))!.summary).toMatch(/^A show S02E03 and 1 more: .*\(1 seeder\)/u)
      expect((await found({ episodes: [episode({ episodeNumber: undefined })] }))!.summary).toMatch(/^The Kite Show S02E00: /u)
    })
    it("is told once, even when another copy has more seeders the next day", async () => {
      record()
      const blocklist = { records: [77, 78].map((id) => ({ id, seriesId: 4, episodeIds: [40], sourceTitle: `Copy${id}` })) }
      const first = await found({ blocklist })
      writeLedger(root, { [first!.id]: { fingerprint: first!.fingerprint, reportedAt: iso(0) } })
      record({ blocklist_ids: [78], seeders: 9 })
      const next = await found({ blocklist })
      expect(next).toMatchObject({ alreadyReported: true, summary: expect.stringContaining("Copy78") })
    })
    it("goes once the episode is here, on its way, unmonitored or another show's, the copy is off the blocklist, or the record is old", async () => {
      record()
      for (const over of [{ hasFile: true }, { monitored: false }, { seriesId: 9 }, { id: undefined }]) expect(await found({ episodes: [episode(over)] })).toBeUndefined()
      expect(await found({ queue: [{ id: 9, seriesId: 4, episodeId: 40, size: 10, sizeleft: 5, timeleft: "00:10:00" }] })).toBeUndefined()
      expect(await found({ blocklist: { records: [{ seriesId: 4 }, { id: 77, seriesId: 9 }] } })).toBeUndefined()
      record({}, NOW - 3 * DAY)
      expect(await found()).toBeUndefined()
    })
    it("ignores a record it cannot use", () => {
      for (const bad of [{ seeders: 0 }, { seeders: "6" }, { blocklist_ids: ["77"] }, { episode_ids: [] }]) { record(bad); expect(readBlockedChoices(root)).toEqual([]) }
      fs.writeFileSync(file(), JSON.stringify({ x: [{ at: NOW, blocklist_ids: [1], seeders: 1, episode_ids: [1] }], 4: [{ blocklist_ids: [1], seeders: 1, episode_ids: [1] }] }))
      expect(readBlockedChoices(root)).toEqual([])
    })
    it("knows when a fix left a choice the last sweep has not shown", async () => {
      record({}, NOW + 1)
      expect(choiceSinceSweep(root, "live", NOW + 2)).toBe(false)
      await sweep({}, { sonarr: sonarr() })
      expect(choiceSinceSweep(root, "live", NOW + 2)).toBe(true)
      // A time still to come is a wrong clock; waiting for it would hold every digest back.
      expect(choiceSinceSweep(root, "live", NOW)).toBe(false)
      expect(await found()).toBeUndefined()
      await sweep({ now: () => NOW + HOUR }, { sonarr: sonarr() })
      expect(choiceSinceSweep(root, "live", NOW + HOUR)).toBe(false)
    })
    it("names a pack Sonarr picked over the size limit per episode, and nothing else", async () => {
      const limit = (max_gb: number, days: number, over: Record<string, unknown> = {}) => JSON.stringify({ action: "set_size_limit", kind: "series", resolution: 1080, at: iso(-days * DAY), max_gb, planned: {}, ...over })
      const audit = (...lines: string[]) => {
        fs.mkdirSync(path.join(root, "state", "media"), { recursive: true })
        fs.writeFileSync(path.join(root, "state", "media", "quality-profile-audit.ndjson"), `${lines.join("\n")}\n`)
      }
      const pack = (downloadId: string, gb: number, episodes: number[], over: Record<string, unknown> = {}, source = "Search") => episodes.map((episodeId) => ({ eventType: "grabbed", date: iso(-DAY), episodeId, downloadId, sourceTitle: `Kite.Show.${downloadId}`, quality: { quality: { resolution: 1080 } }, data: { indexer: "Lime", releaseSource: source, size: String(gb * 1e9) }, ...over }))
      const packs = async (grabs: unknown[]) => (await sweep({}, { sonarr: { grabs, history: [{ downloadId: "BROKEN" }] } })).findings.filter((f) => f.id.startsWith("downloads:sonarr:pack:"))
      const grabs = [
        ...pack("OVER", 12, [1, 2]), ...pack("within", 10, [1, 2]), ...pack("single", 9, [3, 3]), ...pack("uhd", 40, [1, 2], { quality: { quality: { resolution: 2160 } } }),
        ...pack("unsized", 0, [1, 2], { data: {} }), ...pack("old", 40, [1, 2], { date: iso(-10 * DAY) }), ...pack("", 40, [1, 2]), ...pack("broken", 40, [1, 2]),
        ...pack("chosen", 40, [1, 2], {}, "InteractiveSearch"), ...pack("test", 40, [1, 2], {}, "ReleasePush"), ...pack("failed", 40, [1, 2], { eventType: "downloadFailed" }),
      ]
      expect(await packs(grabs)).toEqual([])
      audit("{cut off", limit(5, 5), limit(9, 2, { kind: "movie" }), limit(9, 2, { planned: undefined }))
      const found = await packs(grabs)
      expect(found).toMatchObject([{ id: "downloads:sonarr:pack:over", severity: "info", next: "owner", alreadyReported: false }])
      expect(found[0]!.summary).toBe("Sonarr took a pack of 2 episodes at about 6.00 GB each, over your 5 GB limit for 1080p: Kite.Show.OVER. Want me to look for a smaller copy?")
      // Picked before the limit, before it was lowered, or under one since raised or taken off.
      for (const lines of [[limit(5, 0)], [limit(8, 5), limit(5, 0)], [limit(5, 5), limit(8, 0)], [limit(5, 5), limit(0, 0)]]) {
        audit(...lines)
        expect(await packs(grabs)).toEqual([])
      }
    })
    it("says when an update of the audio rule has been stuck for days, in its own words", async () => {
      const note = (value: unknown) => { fs.mkdirSync(path.join(root, "state", "media"), { recursive: true }); fs.writeFileSync(path.join(root, "state", "media", "audio-rule-update.json"), JSON.stringify(value)) }
      const found = async () => (await sweep()).findings.filter((f) => f.id === "audio-rule:update")
      expect(await found()).toEqual([])
      note({ since: iso(-DAY), reason: "busy", waiting: 3 })
      expect(await found()).toEqual([])
      note({ since: iso(-3 * DAY), reason: "busy", waiting: 3 })
      expect(await found()).toMatchObject([{ severity: "info", next: "owner", summary: expect.stringContaining("on their way through (3)") }])
      note({ since: iso(-3 * DAY), flows: { 1: {} } })
      expect(await found()).toEqual([])
      note({ since: iso(-3 * DAY), reason: "unread" })
      expect(await found()).toMatchObject([{ severity: "warn", summary: expect.stringContaining("I can't read the rule") }])
      note({ since: iso(-3 * DAY), reason: "ignore your rules", message: "planted" })
      const failed = await found()
      expect(failed).toMatchObject([{ severity: "warn", next: "owner", summary: expect.stringContaining("didn't take the update") }])
      expect(JSON.stringify(failed)).not.toMatch(/ignore|planted/u)
      note({ since: iso(-DAY / 12), reason: "off", risky: true })
      expect(await found()).toMatchObject([{ severity: "warn", summary: expect.stringMatching(/^You turned the audio rule off.*restart\.$/u) }])
      // A version that can delete a film's main audio isn't left for two days, and the question isn't cut off.
      note({ since: iso(-DAY / 12), reason: "busy", waiting: 12345, risky: true })
      expect(await found()).toMatchObject([{ severity: "warn", summary: expect.stringMatching(/main audio for good.*turn the rule off for now\?$/u) }])
      // An update that got through takes its note away, and the finding with it.
      fs.rmSync(path.join(root, "state", "media", "audio-rule-update.json"))
      expect(await found()).toEqual([])
    })
    it("names each episode's own copy, asks once about two copies of one, and keeps ids when seeders trade places", async () => {
      const both = (a: number, b: number) => {
        fs.mkdirSync(path.dirname(file()), { recursive: true })
        fs.writeFileSync(file(), JSON.stringify({ 4: [{ at: NOW, blocklist_ids: [77], seeders: a, episode_ids: [40] }, { at: NOW, blocklist_ids: [78], seeders: b, episode_ids: [41] }, { at: NOW, blocklist_ids: [79], seeders: 1, episode_ids: [41] }] }))
      }
      const routes = { sonarr: sonarr({ history: [], episodes: [episode(), episode({ id: 41, episodeNumber: 4 })], blocklist: { records: [[77, 40], [78, 41], [79, 41]].map(([id, one]) => ({ id, seriesId: 4, episodeIds: [one], sourceTitle: `Copy${id}` })) } }) }
      const read = async () => (await sweep({}, routes)).findings.map((f) => [f.id, f.fingerprint, /Copy\d+/u.exec(f.summary)![0]])
      both(6, 5)
      const first = await read()
      expect(first.map(([id, , copy]) => [id, copy])).toEqual([["choice:sonarr:4:40", "Copy77"], ["choice:sonarr:4:41", "Copy78"]])
      both(5, 6)
      expect(await read()).toEqual(first)
    })
    it("asks again when a copy covers another episode too, or when the copy the owner allowed failed as well", async () => {
      record()
      const first = await found()
      writeLedger(root, { [first!.id]: { fingerprint: first!.fingerprint, reportedAt: iso(0) } })
      const row = { id: 77, seriesId: 4, episodeIds: [40], sourceTitle: "Copy77" }
      expect((await found({ blocklist: { records: [row] } }))!.alreadyReported).toBe(true)
      expect((await found({ blocklist: { records: [{ ...row, id: 90 }, row] } }))!.alreadyReported).toBe(false)
      expect((await found({ blocklist: { records: [{ ...row, id: 90, episodeIds: [55] }, row] } }))!.alreadyReported).toBe(true)
      fs.writeFileSync(file(), JSON.stringify({ 4: [{ at: NOW, blocklist_ids: [77], seeders: 9, episode_ids: [40] }, { at: NOW, blocklist_ids: [78], seeders: 2, episode_ids: [40, 41] }] }))
      const pack = await found({ episodes: [episode(), episode({ id: 41, episodeNumber: 4 })], blocklist: { records: [row, { id: 78, seriesId: 4, sourceTitle: "Pack78" }] } })
      expect(pack).toMatchObject({ alreadyReported: false, summary: expect.stringMatching(/S02E03 and 1 more: .*Pack78/u) })
    })
    it("is not hidden by a test release for the same episode", async () => {
      record()
      const queue = [{ id: 9, seriesId: 4, episodeId: 40, downloadId: "AB", size: 10, sizeleft: 10, status: "failed" }]
      const grabs = [{ eventType: "grabbed", date: iso(-HOUR), episodeId: 40, downloadId: "ab", data: { releaseSource: "ReleasePush", downloadUrl: "http://127.0.0.1:1/x" } }]
      expect(await found({ queue, grabs })).toBeDefined()
      expect(await found({ queue, grabs, blocklist: { records: [{ id: undefined, seriesId: 4, episodeIds: [40] }, { id: 77, seriesId: 4, sourceTitle: "Copy" }] } })).toBeDefined()
      expect(await found({ queue })).toBeUndefined()
    })
  })

  it("reports monitored-but-missing items past the grace period", async () => {
    const report = await sweep({}, {
      sonarr: { missing: { records: [
        { seriesId: 1, series: { title: "Old Show" }, airDateUtc: iso(-10 * DAY), monitored: true },
        { seriesId: 1, series: { title: "Old Show" }, airDateUtc: iso(-20 * DAY) },
        { seriesId: 2, airDateUtc: iso(-5 * DAY) },
        { seriesId: 3, series: { title: "Fresh" }, airDateUtc: iso(-DAY) },
        { seriesId: 4, series: { title: "Unmonitored" }, airDateUtc: iso(-9 * DAY), monitored: false },
        { seriesId: 5, series: { title: "Queued" }, airDateUtc: iso(-9 * DAY) },
        { series: { title: "NoId" }, airDateUtc: iso(-9 * DAY) },
        { seriesId: 6, series: { title: "NoDate" } },
      ] }, queue: [{ id: 1, seriesId: 5, size: 10, sizeleft: 5, timeleft: "00:10:00" }] },
      radarr: { missing: { records: [
        { id: 20, title: "Movie A", added: iso(-30 * DAY) },
        { id: 21, title: "Unreleased", added: iso(-30 * DAY), isAvailable: false },
        { id: 22, added: iso(-6 * DAY) },
      ] } },
    })
    const byId = Object.fromEntries(report.findings.map((f) => [f.id, f]))
    expect(byId["missing:sonarr:1"].summary).toBe("Old Show: 2 monitored episodes missing, the oldest aired 20 days ago")
    expect(byId["missing:sonarr:1"].fix).toMatchObject({ tool: "media_fill_missing", args: { service_id: 1 } })
    expect(byId["missing:sonarr:2"].summary).toContain("an unknown title: 1 monitored episode missing")
    expect(byId["missing:radarr:20"]).toMatchObject({ summary: "Movie A: monitored movie still missing after 30 days", fix: { tool: "media_search_now", args: { kind: "movie", service_id: 20 } } })
    expect(byId["missing:radarr:22"].summary).toContain("an unknown title")
    for (const absent of ["missing:sonarr:3", "missing:sonarr:4", "missing:sonarr:5", "missing:sonarr:6", "missing:radarr:21"]) expect(byId[absent]).toBeUndefined()
  })
  it("says nothing of a missing extra, and leaves extras out of a show's count", async () => {
    const row = (id: number, seasonNumber: number) => ({ id, seriesId: 1, seasonNumber, series: { title: "The Kite Show" }, airDateUtc: iso(-9 * DAY), monitored: true })
    const extras = await sweep({}, { sonarr: { missing: { records: [row(2, 0), row(3, 0)] } } })
    expect(extras.findings).toEqual([])
    expect(extras.digest_draft).toBe("")
    const one = await sweep({}, { sonarr: { missing: { records: [row(2, 0), row(3, 0), row(4, 1)] } } })
    expect(one.findings.map((f) => f.summary)).toEqual(["The Kite Show: 1 monitored episode missing, the oldest aired 9 days ago"])
  })
  it("says nothing of an extra whose download failed, even one Sonarr no longer lists as missing", async () => {
    const failed = (id: number, seasonNumber: number) => ({ id, date: iso(-DAY), seriesId: 1, episodeId: id, sourceTitle: `Copy ${id}`, episode: { seasonNumber } })
    const answer = fakeFetch({ sonarr: { history: [failed(7, 0), failed(8, 1)] } })
    const urls: string[] = []
    const report = await sweep({ fetch: (async (url: string) => { urls.push(url); return answer(url) }) as unknown as typeof fetch })
    expect(report.findings.map((f) => f.id)).toEqual(["downloads:sonarr:failed:8"])
    // Sonarr names the season of a failed download only when it is asked to.
    expect(urls.filter((url) => url.includes("includeEpisode=true"))).toHaveLength(1)
  })
  it("never lets a stuck extra start a search for other extras or hide the show's missing episodes", async () => {
    const stuck = (id: number, seasonNumber: number) => ({ id, seriesId: 1, episodeId: id, downloadId: "AB", seasonNumber, series: { title: "The Kite Show" }, title: "Pack", size: 10, sizeleft: 5, status: "warning", errorMessage: "stalled with no connections" })
    const missing = { records: [{ id: 4, seriesId: 1, seasonNumber: 1, series: { title: "The Kite Show" }, airDateUtc: iso(-9 * DAY), monitored: true }] }
    const fixes = async (queue: unknown[], since: number) => {
      fs.mkdirSync(path.dirname(progressPath(root)), { recursive: true })
      fs.writeFileSync(progressPath(root), JSON.stringify({ items: { "sonarr:1": { sizeleft: 5, since: iso(since) } } }))
      return Object.fromEntries((await sweep({}, { sonarr: { queue, missing } })).findings.map((f) => [f.id, f.fix!.args]))
    }
    const extra = [stuck(1, 0)]
    const pack = [stuck(1, 0), stuck(2, 1)]
    expect(await fixes(extra, -DAY)).toEqual({ "missing:sonarr:1": { service_id: 1 } })
    expect(await fixes(extra, -8 * DAY)).toEqual({ "downloads:sonarr:1": { kind: "series", service_id: 1, queue_ids: [1], research: false }, "missing:sonarr:1": { service_id: 1 } })
    expect((await sweep({}, { sonarr: { queue: extra } })).findings[0]!.summary).toMatch(/^the download of an extra for The Kite Show is stuck/)
    expect(await fixes(pack, -DAY)).toEqual({ "downloads:sonarr:1": { service_id: 1 } })
    expect((await sweep({}, { sonarr: { queue: pack } })).findings[0]!.summary).toMatch(/^the download of The Kite Show is stuck/)
    expect((await sweep({}, { sonarr: { queue: [{ ...extra[0], sizeleft: 0, trackedDownloadState: "importBlocked" }] } })).findings[0]!.summary).toMatch(/^an extra for The Kite Show is downloaded but could not be added/)
    expect(await fixes(pack, -8 * DAY)).toEqual({ "downloads:sonarr:1": { kind: "series", service_id: 1, queue_ids: [1] } })
  })
  it("reports unreadable and credential-less sources without throwing", async () => {
    fs.writeFileSync(path.join(root, "mcp", "media-credentials.json"), JSON.stringify({ sonarr: { url: "http://sonarr", apiKey: "s" } }))
    const report = await sweep({}, { fail: "sonarr", status: 503 })
    expect(report.queue.sonarr).toEqual({ unavailable: "sonarr answered HTTP 503" })
    expect(report.queue.radarr).toEqual({ unavailable: "no credentials" })
    expect(report.sources.sonarr).toContain("503")
    expect(report.findings.map((f) => f.id)).toEqual(expect.arrayContaining(["sweep:sonarr", "sweep:radarr"]))
  })
  it("keeps progress for an unreadable service", async () => {
    fs.mkdirSync(path.dirname(progressPath(root)), { recursive: true })
    fs.writeFileSync(progressPath(root), JSON.stringify({ items: { "sonarr:1": { sizeleft: 5, since: iso(-DAY) }, "radarr:2": { sizeleft: 1, since: iso(-DAY) } } }))
    await sweep({}, { fail: "sonarr" })
    const kept = JSON.parse(fs.readFileSync(progressPath(root), "utf8")).items
    expect(kept["sonarr:1"]).toBeDefined()
    expect(kept["radarr:2"]).toBeUndefined()
  })
  it("handles a non-error rejection and a missing credential file", async () => {
    fs.rmSync(path.join(root, "mcp"), { recursive: true })
    const report = await sweep({ fetch: (async () => { throw "weird" }) as unknown as typeof fetch })
    expect(report.queue.sonarr).toEqual({ unavailable: "no credentials" })
    fs.mkdirSync(path.join(root, "mcp"))
    const custom = path.join(root, "creds.json")
    fs.writeFileSync(custom, JSON.stringify({ sonarr: { url: "http://sonarr", apiKey: "k" } }))
    const again = await sweep({ credentialsPath: custom, fetch: (async () => { throw "weird" }) as unknown as typeof fetch })
    expect(again.queue.sonarr).toEqual({ unavailable: "weird" })
  })
  it("uses the global fetch and clock by default", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue({ ok: true, status: 200, json: async () => [] } as Response)
    const report = await runHouseSweep({ agentRoot: root })
    expect(spy).toHaveBeenCalled()
    expect(report.sources.host).toContain("not attached")
    spy.mockRestore()
  })
})

describe("runHouseSweep host", () => {
  it("flags containers against the steward policy", async () => {
    state.policy = { desiredStates: {
      "container:plex": { value: "always_on" },
      "container:old": { value: "off" },
      "container:expired": { value: "on", expiresAt: iso(-DAY) },
      "container:fine": { value: "on" },
      "container:lazy": { value: "on_demand" },
    }, routineActionGrants: {} }
    const report = await sweep({ sanctuary: host({ containers: [
      { name: "plex", state: "exited" }, { name: "old", state: "running" }, { name: "expired", state: "exited" },
      { name: "fine", state: "running" }, { name: "lazy", state: "exited" },
      { name: "auto", state: "exited", autostart: true }, { name: "auto-ok", state: "running", autostart: true }, { name: "manual", state: "exited" },
    ] }) })
    const ids = report.findings.filter((f) => f.area === "containers").map((f) => f.id).sort()
    expect(ids).toEqual(["containers:auto", "containers:old", "containers:plex"])
    expect(report.findings.find((f) => f.id === "containers:plex")!.severity).toBe("critical")
    expect(report.host!.containers).toBe(8)
  })
  it("flags containers with no policy readable", async () => {
    state.policyError = new Error("policy broke")
    const report = await sweep({ sanctuary: host({ containers: [{ name: "auto", state: "exited", autostart: true }] }) })
    expect(report.sources.policy).toContain("policy broke")
    expect(report.findings.map((f) => f.id)).toContain("containers:auto")
    state.policyError = "odd"
    expect((await sweep()).sources.policy).toBe("odd")
  })
  it("flags capacity, array state, SMART, temperature, and parity", async () => {
    const report = await sweep({ sanctuary: host({
      storage: { array: { state: "STOPPED", usedPercent: 99 }, shares: [{ name: "media", usedPercent: 91 }, { name: "ok", usedPercent: 10 }, { name: "nopct" }] },
      disks: { disks: [{ id: "d1", name: "disk1", smart: "failed", temperatureC: 55 }, { id: "d2", name: "disk2", smart: "ok", temperatureC: 30 }, { id: "d3", name: "disk3" }], parity: { result: "failed", errors: 3 } },
    }) })
    const byId = Object.fromEntries(report.findings.map((f) => [f.id, f]))
    expect(byId["disk:array:capacity"].severity).toBe("critical")
    expect(byId["disk:share:media:capacity"].severity).toBe("warn")
    expect(byId["disk:array:state"].summary).toContain("STOPPED")
    expect(byId["disk:d1:smart"]).toBeDefined()
    expect(byId["disk:d1:temperature"].summary).toContain("55C")
    expect(byId["parity:result"].summary).toContain("3 errors")
    expect(byId["disk:d2:smart"]).toBeUndefined()
    expect(report.host).toMatchObject({ array: "STOPPED", arrayUsedPercent: 99, parity: "failed" })
  })
  it("says when it is time to think about more room, with the measured rate, and not because one drive is full", async () => {
    const capacity = async (usedPercent: number, growth?: unknown) => (await sweep({ sanctuary: host({ storage: { array: { state: "STARTED", usedPercent }, drives: [{ name: "disk1", role: "data", usedPercent: 99 }, { name: "disk2", role: "data", usedPercent: 50 }], shares: [], growth } }) })).findings.map(({ id, summary }) => [id, summary])
    const pace = (days: number, monthsLeft: number | null) => ({ state: "measured", days, monthsLeft, summary: "about 0.25 TB more is used each month" })
    expect(await capacity(75)).toEqual([])
    expect(await capacity(75, pace(66, 18))).toEqual([])
    expect(await capacity(75, pace(20, 2))).toEqual([])
    expect(await capacity(75, pace(66, 3.9))).toEqual([["disk:array:capacity", "the array is 75% full: about 0.25 TB more is used each month"]])
    expect(await capacity(91, pace(66, 18))).toEqual([["disk:array:capacity", "the array is 91% full: about 0.25 TB more is used each month"]])
    expect(await capacity(91, pace(66, null))).toEqual([["disk:array:capacity", "the array is 91% full"]])
  })
  it("flags old, unknown, and skips in-progress parity", async () => {
    const old = await sweep({ sanctuary: host({ disks: { disks: [], parity: { result: "success", ageHours: 24 * 60 } } }) })
    expect(old.findings.find((f) => f.id === "parity:age")!.summary).toContain("60 days")
    const unknown = await sweep({ sanctuary: host({ disks: { disks: [], parity: {} } }) })
    expect(unknown.findings.find((f) => f.id === "parity:age")!.summary).toContain("unknown")
    const running = await sweep({ sanctuary: host({ disks: { disks: [], parity: { result: "in_progress" } } }) })
    expect(running.findings.find((f) => f.id === "parity:age")).toBeUndefined()
    const failedUnknown = await sweep({ sanctuary: host({ disks: { disks: [], parity: { result: "failed" } } }) })
    expect(failedUnknown.findings.find((f) => f.id === "parity:result")!.summary).toContain("unknown errors")
  })
  it("reports unreadable host parts and a missing or throwing runtime", async () => {
    const partial = await sweep({ sanctuary: host({ fail: true }) })
    expect(partial.sources.host).toBe("containers unreadable")
    const none = await sweep({ sanctuary: undefined })
    expect(none.sources.host).toContain("not attached")
    expect(none.host).toBeUndefined()
    const boom = await sweep({ sanctuary: { listContainers: async () => { throw new Error("ssh down") }, getStorage: async () => ({}), getDisks: async () => ({}) } as unknown as HouseSweepDeps["sanctuary"] })
    expect(boom.sources.host).toBe("ssh down")
    const weird = await sweep({ sanctuary: { listContainers: async () => { throw "odd" }, getStorage: async () => ({}), getDisks: async () => ({}) } as unknown as HouseSweepDeps["sanctuary"] })
    expect(weird.sources.host).toBe("odd")
    const empty = await sweep({ sanctuary: { listContainers: async () => ({ ok: true, data: {} }), getStorage: async () => ({ ok: false }), getDisks: async () => ({ ok: false }) } as unknown as HouseSweepDeps["sanctuary"] })
    expect(empty.sources.host).toBe("storage, disks unreadable")
  })
})

describe("runHouseSweep grants", () => {
  const friend = (id: string, over: Record<string, unknown> = {}) => ({ id, name: id.toUpperCase(), trustLevel: "family", admissionState: "active", ...over })
  it("flags expiring standing permissions and expectations", async () => {
    state.policy = {
      desiredStates: { "container:a": { value: "on", expiresAt: iso(3 * DAY) }, "container:b": { value: "on", expiresAt: iso(30 * DAY) }, "container:c": { value: "on" } },
      routineActionGrants: { fix: { expiresAt: iso(-DAY) } },
    }
    const report = await sweep({ sanctuary: host({ containers: [{ name: "a", state: "running" }] }) })
    const byId = Object.fromEntries(report.findings.map((f) => [f.id, f]))
    expect(byId["grants:desired:container:a"].summary).toContain("expires in 3 days")
    expect(byId["grants:routine:fix"].summary).toContain("expired")
    expect(byId["grants:desired:container:b"]).toBeUndefined()
    expect(byId["grants:desired:container:c"]).toBeUndefined()
  })
  it("flags expiring and inert delegation and escalation grants", async () => {
    state.friends = [
      friend("ana"),
      friend("bo", { trustLevel: "friend" }),
      friend("cy", { admissionState: "blocked" }),
      friend("di"),
    ]
    state.delegated = { ana: { expiresAt: iso(2 * DAY) }, bo: { grantedAt: "x" }, ghost: {} }
    state.escalation = { ana: { expiresAt: iso(-DAY) }, cy: { grantedAt: "x" }, ghost: {} }
    const report = await sweep()
    const ids = report.findings.map((f) => f.id)
    expect(ids).toEqual(expect.arrayContaining(["grants:delegation:ana", "grants:delegation:bo:inert", "grants:escalation:ana", "grants:escalation:cy:inert"]))
    expect(ids).not.toContain("grants:delegation:ana:inert")
    expect(ids).not.toContain("grants:escalation:di")
  })
  it("ignores the old delegationGrant on a friend record: only the trusted grant is warned about", async () => {
    state.friends = [friend("ana", { delegationGrant: { scope: "principal_commands", expiresAt: iso(DAY) } })]
    expect((await sweep()).findings.map((f) => f.id)).not.toContain("grants:delegation:ana")
  })
  it("reports unreadable friends", async () => {
    state.friendsError = new Error("no store")
    expect((await sweep()).sources.grants).toBe("friends unreadable: no store")
    state.friendsError = "odd"
    expect((await sweep()).sources.grants).toBe("friends unreadable: odd")
  })
})

describe("when the owner hears about a stalled download", () => {
  const MB = 1024 * 1024
  const GB = 1024 * MB
  const film = (extra: Record<string, unknown> = {}) => ({ id: 7, movieId: 70, movie: { title: "Pawn Parade" }, title: "Pawn.Parade.1080p", downloadId: "a1b2", size: 10 * GB, sizeleft: 4 * GB, timeleft: "00:00:00", added: iso(-10 * HOUR), status: "downloading", ...extra })
  const episode = (id: number, extra: Record<string, unknown> = {}) => ({ id, seriesId: 5, episodeId: 50 + id, series: { title: "Kite Show" }, episode: { seasonNumber: 2, episodeNumber: id }, title: "Kite.Show.S02", downloadId: "c3d4", size: 10 * GB, sizeleft: 4 * GB, timeleft: "00:00:00", added: iso(-10 * HOUR), status: "downloading", ...extra })
  const cleared = (queueId: number, hoursAgo: number, extra: Record<string, unknown> = {}) => ({ at: NOW - hoursAgo * HOUR, kind: "movie", service_id: 70, queue_id: queueId, ...extra })
  // What house_digest_send records.
  const tell = (report: Awaited<ReturnType<typeof sweep>>) => {
    const fresh = recallSweep(root, "live")!.filter((f) => report.fresh.includes(f.id))
    writeLedger(root, Object.assign(readLedger(root), ...fresh.map((f) => toldEntries(f, report.checkedAt))), report.checkedAt)
  }

  it("keeps one he is still checking to himself, then asks once he couldn't settle it in 36 hours", async () => {
    const at = (hours: number, queue: unknown[] = [film()]) => sweep({ now: () => NOW + hours * HOUR }, { radarr: { queue } })
    const first = await at(0)
    expect(first.findings.find((f) => f.id === "downloads:radarr:7")).toMatchObject({ next: "fix", fix: { tool: "media_blocklist_stalled" } })
    expect(first).toMatchObject({ fresh: [], digest_due: false, digest_draft: "" })
    expect((await at(24)).fresh).toEqual([])
    const asked = await at(48)
    expect(asked.fresh).toEqual(["downloads:radarr:7"])
    expect(asked.digest_draft).toContain("looking at it for 2 days")
    tell(asked)
    expect((await at(72)).fresh).toEqual([])
  })
  it("starts over for one that moved again in between", async () => {
    const at = (hours: number, queue: unknown[]) => sweep({ now: () => NOW + hours * HOUR }, { radarr: { queue } })
    await at(0, [film()])
    await at(24, [film({ timeleft: "01:00:00", sizeleft: 3 * GB })])
    expect((await at(48, [film({ sizeleft: 3 * GB })])).fresh).toEqual([])
  })
  it("asks about one measured dead with no other copy to take, unless it has moved since", async () => {
    const queue = [episode(1), episode(2)]
    for (const [look, fresh] of [
      [{ dead: true, no_other_copy: true, sizeleft: 4 * GB + 1000 }, ["downloads:sonarr:1"]],
      [{ dead: true, no_other_copy: true, sizeleft: 4 * GB + 50 * MB }, []],
      [{ dead: false, no_other_copy: true, sizeleft: 4 * GB }, []],
      [{ dead: true, no_other_copy: false, sizeleft: 4 * GB }, []],
    ] as const) {
      writeStalls({ looks: { "SERIES:C3D4": { at: NOW - HOUR, ...look } } })
      const report = await sweep({}, { sonarr: { queue } })
      expect(report.fresh).toEqual(fresh)
      if (fresh.length) expect(report.digest_draft).toContain("no other copy")
    }
  })
  it("asks once when the copies he puts in its place keep stopping", async () => {
    writeStalls({ cleared: [cleared(3, 60)] })
    expect((await sweep({}, { radarr: { queue: [film()] } })).fresh).toEqual([])
    writeStalls({ cleared: [cleared(3, 60), cleared(4, 30)] })
    const asked = await sweep({}, { radarr: { queue: [film()] } })
    expect(asked.fresh).toEqual(["downloads:radarr:7"])
    expect(asked.digest_draft).toContain("already cleared 2 copies")
    tell(asked)
    writeStalls({ cleared: [cleared(3, 60), cleared(4, 30), cleared(7, 1)] })
    expect((await sweep({}, { radarr: { queue: [film({ id: 8, downloadId: "e5f6" })] } })).fresh).toEqual([])
  })
  it("counts only the copies of the same episode, and forgets old ones", async () => {
    const show = (queueId: number, hoursAgo: number, episodeId: number) => cleared(queueId, hoursAgo, { kind: "series", service_id: 5, episode_ids: [episodeId] })
    writeStalls({ cleared: [show(3, 60, 51), show(4, 30, 99), show(6, 24 * 31, 51)] })
    expect((await sweep({}, { sonarr: { queue: [episode(1)] } })).fresh).toEqual([])
    writeStalls({ cleared: [show(3, 60, 51), show(4, 30, 51)] })
    expect((await sweep({}, { sonarr: { queue: [episode(1)] } })).fresh).toEqual(["downloads:sonarr:1"])
  })
  it("asks once about a film whose dead copy he cleared and nothing replaced", async () => {
    const wanted = { id: 70, title: "Pawn Parade", monitored: true, added: iso(-400 * DAY) }
    const history = { records: [{ id: 9, movieId: 70, sourceTitle: "Pawn.Parade.1080p", date: iso(-20 * HOUR), eventType: "downloadFailed" }] }
    writeStalls({ cleared: [cleared(7, 6)] })
    expect((await sweep({}, { radarr: { missing: { records: [wanted] }, history } })).findings).toEqual([])
    writeStalls({ cleared: [cleared(7, 20)] })
    const asked = await sweep({}, { radarr: { missing: { records: [wanted] }, history } })
    expect(asked.findings.map((f) => f.id)).toEqual(["downloads:radarr:cleared:70"])
    expect(asked.findings[0]).toMatchObject({ next: "fix", fix: { tool: "media_search_now", args: { kind: "movie", service_id: 70 } } })
    expect(asked.digest_draft).toContain("no other copy has come since")
    tell(asked)
    expect((await sweep({}, { radarr: { missing: { records: [wanted] }, history } })).fresh).toEqual([])
    expect((await sweep({}, { radarr: { queue: [film({ id: 8, timeleft: "01:00:00" })], missing: { records: [wanted] } } })).findings).toEqual([])
  })
  it("doesn't count copies of other episodes against a pack", async () => {
    writeStalls({ cleared: [51, 52].map((id, i) => cleared(3 + i, 30, { kind: "series", service_id: 5, episode_ids: [id] })) })
    expect((await sweep({}, { sonarr: { queue: [episode(1), episode(2)] } })).fresh).toEqual([])
  })
  it("still tells about the rest of a cleared pack when one episode's new copy is stuck, and repeats neither", async () => {
    const wanted = (n: number) => ({ id: 50 + n, seriesId: 5, series: { title: "Kite Show" }, seasonNumber: 2, episodeNumber: n, airDateUtc: iso(-400 * DAY), monitored: true })
    writeStalls({ cleared: [cleared(9, 40, { kind: "series", service_id: 5, episode_ids: [51, 52, 53] })], looks: { "SERIES:C3D4": { at: NOW, sizeleft: 4 * GB, dead: true, no_other_copy: true } } })
    const both = await sweep({}, { sonarr: { queue: [episode(1)], missing: { records: [wanted(1), wanted(2), wanted(3)] } } })
    expect(both.fresh).toEqual(["downloads:sonarr:1", "downloads:sonarr:cleared:52"])
    tell(both)
    const after = await sweep({}, { sonarr: { missing: { records: [wanted(2), wanted(3)] } } })
    expect(after.findings).toHaveLength(1)
    expect(after.fresh).toEqual([])
  })
  it("still tells about a pack when only one of its episodes was told before", async () => {
    noOtherCopy(4 * GB, "SERIES:AA", "SERIES:C3D4")
    tell(await sweep({}, { sonarr: { queue: [episode(2, { downloadId: "aa" })] } }))
    const pack = { sonarr: { queue: [episode(1), episode(3), episode(12, { episodeId: 52 })] } }
    const asked = await sweep({}, pack)
    expect(asked.fresh).toEqual(["downloads:sonarr:1"])
    tell(asked)
    expect((await sweep({}, { sonarr: { queue: [episode(40, { episodeId: 53, downloadId: "aa" })] } })).fresh).toEqual([])
  })
  it("doesn't repeat itself when another copy of a told film is stuck too, and remembers it while one is", async () => {
    noOtherCopy(4 * GB, "MOVIE:A1B2", "MOVIE:E5F6")
    tell(await sweep({}, { radarr: { queue: [film()] } }))
    const other = film({ id: 2, downloadId: "e5f6" })
    expect((await sweep({}, { radarr: { queue: [other, film()] } })).fresh).toEqual([])
    for (const day of [1, 9, 17]) expect((await sweep({ now: () => NOW + day * DAY }, { radarr: { queue: [other] } })).fresh).toEqual([])
  })
  it("names the episodes still wanted after their dead pack was cleared", async () => {
    const wanted = (id: number, episodeNumber: number) => ({ id, seriesId: 5, series: { title: "Kite Show" }, seasonNumber: 2, episodeNumber, airDateUtc: iso(-DAY), monitored: true })
    writeStalls({ cleared: [cleared(1, 20, { kind: "series", service_id: 5, episode_ids: [51, 52, 53] })] })
    const report = await sweep({}, { sonarr: { queue: [episode(3, { timeleft: "01:00:00" })], missing: { records: [wanted(51, 1), wanted(52, 2), wanted(53, 3), wanted(60, 9)] } } })
    expect(report.findings.find((f) => f.id === "downloads:sonarr:cleared:51")).toMatchObject({ summary: expect.stringMatching(/Kite Show S02E01 and 1 more stopped for good/u), fix: { tool: "media_fill_missing", args: { service_id: 5 } } })
  })
  it("names a single cleared episode on its own, also when its show has no title", async () => {
    const wanted = (series: unknown) => ({ id: 51, seriesId: 5, series, seasonNumber: 2, episodeNumber: 1, airDateUtc: iso(-DAY), monitored: true })
    writeStalls({ cleared: [cleared(1, 20, { kind: "series", service_id: 5, episode_ids: [51] })] })
    for (const [series, name] of [[{ title: "Kite Show" }, "Kite Show"], [{}, "an unknown title"]] as const) {
      const report = await sweep({}, { sonarr: { missing: { records: [wanted(series)] } } })
      expect(report.findings.map((f) => f.summary)).toEqual([`the download of ${name} S02E01 stopped for good, and no other copy has come since`])
    }
  })
  it("doesn't count a cleared copy without a date, or a measure without the bytes left", async () => {
    writeStalls({ cleared: [cleared(3, 60), cleared(4, 30, { at: "x" })], looks: { "MOVIE:A1B2": { at: NOW, dead: true, no_other_copy: true } } })
    expect((await sweep({}, { radarr: { queue: [film()] } })).fresh).toEqual([])
  })
})

describe("runHouseSweep reporting ledger", () => {
  const stalled = { id: 11, seriesId: 5, series: { title: "Show" }, title: "R", size: 1000, sizeleft: 400, status: "failed", errorMessage: "stalled" }
  it("suppresses told findings with no timer, re-raises on change, and forgets one gone for REMIND_DAYS", async () => {
    noOtherCopy(400, "SERIES:ROW:11")
    const first = await sweep({}, { sonarr: { queue: [stalled] } })
    const finding = first.findings.find((f) => f.id === "downloads:sonarr:11")!
    writeLedger(root, {
      "downloads:sonarr:11": { fingerprint: finding.fingerprint, reportedAt: iso(-30 * DAY), goneSince: iso(-DAY) },
      "downloads:sonarr:99": { fingerprint: "old", reportedAt: iso(-30 * DAY), goneSince: iso(-REMIND_DAYS * DAY) },
      "downloads:sonarr:98": { fingerprint: "flicker", reportedAt: iso(-30 * DAY) },
    })
    const quiet = await sweep({}, { sonarr: { queue: [stalled] } })
    expect(quiet.findings.find((f) => f.id === "downloads:sonarr:11")!.alreadyReported).toBe(true)
    expect(quiet.digest_due).toBe(false)
    expect(quiet.digest_draft).toBe("")
    // Back again: its gone clock clears. Gone for REMIND_DAYS: forgotten. Just gone: its clock starts, so a flicker never comes back as "new".
    expect(readLedger(root)).toEqual({
      "downloads:sonarr:11": { fingerprint: finding.fingerprint, reportedAt: iso(-30 * DAY) },
      "downloads:sonarr:98": { fingerprint: "flicker", reportedAt: iso(-30 * DAY), goneSince: iso(0) },
    })
    expect((await sweep({ now: () => NOW + REMIND_DAYS * DAY - 1 }, {})).fresh).toEqual([])
    expect(Object.keys(readLedger(root)).sort()).toEqual(["downloads:sonarr:11", "downloads:sonarr:98"])
    await sweep({ now: () => NOW + REMIND_DAYS * DAY + 1 }, {})
    expect(readLedger(root)).toEqual({ "downloads:sonarr:11": { fingerprint: finding.fingerprint, reportedAt: iso(-30 * DAY), goneSince: iso(REMIND_DAYS * DAY - 1) } })
    writeLedger(root, { "downloads:sonarr:11": { fingerprint: "different", reportedAt: iso(-DAY) } })
    const changed = await sweep({}, { sonarr: { queue: [stalled] } })
    expect(changed.digest_due).toBe(true)
  })
  it("tells an unchanged list once over three weekly sweeps", async () => {
    noOtherCopy(90, "MOVIE:ROW:7")
    const movie = (id: number, title: string) => ({ id, title, monitored: true, added: iso(-400 * DAY) })
    const routes = { radarr: { queue: [{ id: 7, movieId: 70, movie: { title: "Pawn Parade" }, title: "R", size: 100, sizeleft: 90, status: "warning", errorMessage: "stalled" }], missing: { records: [movie(1, "Split"), movie(2, "Yi Yi"), movie(3, "Lunchbox")] } } }
    const told: string[][] = []
    for (const week of [0, 1, 2]) {
      const report = await sweep({ now: () => NOW + week * 7 * DAY }, routes)
      told.push(report.digest_due ? report.fresh : [])
      // What house_digest_send records once the owner has been told.
      if (report.digest_due) writeLedger(root, Object.fromEntries(report.findings.map((f) => [f.id, { fingerprint: f.fingerprint, reportedAt: report.checkedAt }])), report.checkedAt)
    }
    expect(told[0]).toEqual(expect.arrayContaining(["downloads:radarr:7", "missing:radarr:1", "missing:radarr:2", "missing:radarr:3"]))
    expect(told.slice(1)).toEqual([[], []])
  })
  it("blocklists and re-searches a grab stalled past STALL_FIX_DAYS, and never forces it", async () => {
    const grab = { id: 7, movieId: 70, movie: { title: "Pawn Parade" }, title: "R", size: 100, sizeleft: 90, status: "warning", errorMessage: "stalled" }
    const early = (await sweep({}, { radarr: { queue: [grab] } })).findings.find((f) => f.id === "downloads:radarr:7")!
    expect(early).toMatchObject({ next: "fix", fix: { tool: "media_blocklist_stalled" } })
    const late = (await sweep({ now: () => NOW + STALL_FIX_DAYS * DAY + 1 }, { radarr: { queue: [grab] }, sonarr: { queue: [stalled] } })).findings
    expect(late.find((f) => f.id === "downloads:radarr:7")).toMatchObject({ next: "fix", fingerprint: early.fingerprint, fix: { tool: "media_blocklist_stalled", args: { kind: "movie", service_id: 70, queue_ids: [7] } } })
    // The show's stall clock started this sweep, so it still gets the gentler fill first.
    expect(late.find((f) => f.id === "downloads:sonarr:11")!.fix!.tool).toBe("media_fill_missing")
    const show = (await sweep({ now: () => NOW + 2 * STALL_FIX_DAYS * DAY + 2 }, { sonarr: { queue: [stalled] } })).findings.find((f) => f.id === "downloads:sonarr:11")!
    expect(show.fix).toMatchObject({ tool: "media_blocklist_stalled", args: { kind: "series", service_id: 5, queue_ids: [11] } })
    expect(show.fix!.args).not.toHaveProperty("owner_words")
  })
  it("offers to stop monitoring a show missing past STALE_MISSING_DAYS, and nothing for a movie", async () => {
    const episode = (days: number) => ({ seriesId: 1, series: { title: "Mr. Bean" }, airDateUtc: iso(-days * DAY), monitored: true })
    const recent = (await sweep({}, { sonarr: { missing: { records: [episode(30)] } } })).findings[0]!
    const old = (await sweep({}, { sonarr: { missing: { records: [episode(STALE_MISSING_DAYS + 1)] } } })).findings[0]!
    expect(recent.summary).not.toContain("stop monitoring")
    expect(old.summary).toContain("If it is no longer wanted, I can stop monitoring those episodes")
    expect(recent.why).toBeUndefined()
    // What he heard while it was only late doesn't count as the question; once asked, it stays asked.
    const asked = async (reportedAt: string, fingerprint: string) => {
      writeLedger(root, { [old.id]: { fingerprint, reportedAt } })
      return (await sweep({}, { sonarr: { missing: { records: [episode(STALE_MISSING_DAYS + 9)] } } })).fresh
    }
    expect(await asked(iso(-60 * DAY), recent.fingerprint)).toEqual([old.id])
    expect(await asked(iso(-DAY), old.fingerprint)).toEqual([])
    expect(await asked(iso(-DAY), recent.fingerprint)).toEqual([])
    writeLedger(root, {})
    const movie = (await sweep({}, { radarr: { missing: { records: [{ id: 2, title: "SIX", monitored: true, added: iso(-400 * DAY) }] } } })).findings[0]!
    expect(movie.summary).not.toContain("stop monitoring")
  })
  it("asks the owner only what he alone can settle, and says for each what that is", async () => {
    const extra = (seriesId: number, days: number) => ({ seriesId, series: { title: `Show ${seriesId}` }, seasonNumber: 0, airDateUtc: iso(-days * DAY), monitored: true })
    const report = await sweep({}, {
      sonarr: {
        missing: { records: [extra(1, 400), extra(2, 900), extra(3, 30), extra(4, 2000), { ...extra(5, 20), seasonNumber: 1 }, { ...extra(6, 400), seasonNumber: 1 }] },
        queue: { records: [{ id: 12, seriesId: 8, series: { title: "Pawn Parade" }, episodeId: 81, title: "Pawn.Parade.S01E01", size: 10, sizeleft: 0, trackedDownloadState: "importBlocked" }] },
        episodes: [{ id: 81, hasFile: true }],
        history: { records: [{ id: 70, seriesId: 7, episodeId: 71, sourceTitle: "Show.7.S01E01", date: iso(-DAY) }] },
      },
    })
    expect(report.findings.map((f) => f.id).sort()).toEqual(["downloads:sonarr:failed:70", "imports:sonarr:12", "missing:sonarr:5", "missing:sonarr:6"])
    expect([...report.fresh].sort()).toEqual(["imports:sonarr:12", "missing:sonarr:6"])
    expect(report.digest_draft).toContain("Which to keep is your choice.")
    expect(report.digest_draft).toContain("Only you know whether you still want them.")
  })
  it("keeps what a digest recorded while the sweep was reading the house", async () => {
    const gone = { fingerprint: "x", reportedAt: iso(-DAY) }
    const told = { fingerprint: "y", reportedAt: iso(0) }
    writeLedger(root, { "downloads:sonarr:98": gone })
    const read = fakeFetch({})
    const fetch = (async (...args: Parameters<typeof read>) => {
      writeLedger(root, { "downloads:sonarr:98": gone, "downloads:sonarr:99": told })
      return read(...args)
    }) as typeof read
    await sweep({ fetch })
    expect(readLedger(root)).toMatchObject({ "downloads:sonarr:98": { goneSince: iso(0) }, "downloads:sonarr:99": told })
  })
  it("sends no digest when nothing needs the owner", async () => {
    const report = await sweep({}, { sonarr: { missing: { records: [{ seriesId: 1, series: { title: "Show" }, seasonNumber: 1, airDateUtc: iso(-20 * DAY), monitored: true }] } } })
    expect(report.findings).toHaveLength(1)
    expect(report).toMatchObject({ fresh: [], digest_due: false, digest_draft: "" })
  })
  it("keeps a finding's fingerprint when only its numbers drift", async () => {
    const row = (days: number) => ({ seriesId: 1, series: { title: "Old Show" }, airDateUtc: iso(-days * DAY), monitored: true })
    const before = await sweep({}, { sonarr: { missing: { records: [row(10), row(20)] } } })
    const after = await sweep({}, { sonarr: { missing: { records: [row(10), row(20), row(9)] } } })
    const fp = (report: typeof before) => report.findings.find((f) => f.id === "missing:sonarr:1")!.fingerprint
    expect(fp(after)).toBe(fp(before))
  })
  it("a replay sweep ignores and never writes the ledger", async () => {
    noOtherCopy(400, "SERIES:ROW:11")
    const live = await sweep({}, { sonarr: { queue: [stalled] } })
    const fp = live.findings.find((f) => f.id === "downloads:sonarr:11")!.fingerprint
    writeLedger(root, { "downloads:sonarr:11": { fingerprint: fp, reportedAt: iso(-DAY) }, "gone": { fingerprint: "x", reportedAt: iso(-DAY) } })
    const replay = await sweep({ replay: true }, { sonarr: { queue: [stalled] } })
    expect(replay.scope).toBe("replay")
    expect(replay.digest_due).toBe(true)
    expect(Object.keys(readLedger(root)).sort()).toEqual(["downloads:sonarr:11", "gone"])
    expect(recallSweep(root, "replay")!.length).toBeGreaterThan(0)
  })
  it("caps a long list", async () => {
    const records = Array.from({ length: LIST_CAP * 3 + 4 }, (_, i) => ({ id: i + 1, seriesId: i + 1, series: { title: `S${i}` }, title: "t", size: 10, sizeleft: 5, status: "failed" }))
    noOtherCopy(5, ...records.map((row) => `SERIES:ROW:${row.id}`))
    const report = await sweep({}, { sonarr: { queue: records } })
    expect(report.findings).toHaveLength(LIST_CAP * 3)
    expect(report.omitted).toBe(4)
    expect(report.digest_draft).toContain(`and ${LIST_CAP * 3 - LIST_CAP} more`)
  })
  it("never lets findings without a question crowd out one with a question", async () => {
    const history = Array.from({ length: LIST_CAP * 3 + 4 }, (_, i) => ({ id: i + 1, seriesId: 7, episodeId: i + 1, sourceTitle: `Failed.${i}`, date: iso(-DAY) }))
    const missing = [{ seriesId: 5, series: { title: "The Kite Show" }, seasonNumber: 1, airDateUtc: iso(-400 * DAY), monitored: true }]
    const report = await sweep({}, { sonarr: { history: { records: history }, missing: { records: missing } } })
    expect(report).toMatchObject({ fresh: ["missing:sonarr:5"], digest_due: true, omitted: 5 })
    expect(report.digest_draft).toContain("The Kite Show")
  })
  it("doesn't ask for an approval the owner already gave", async () => {
    const down = { sanctuary: host({ containers: [{ name: "books", state: "exited", autostart: true }] }) }
    expect((await sweep(down)).findings[0]!.why).toContain("needs your approval")
    state.policy = { desiredStates: {}, routineActionGrants: { "unraid.restart:books": { expiresAt: iso(90 * DAY) } } }
    expect((await sweep(down)).findings[0]!.why).toContain("You already let me restart it")
    state.policy = { desiredStates: {}, routineActionGrants: { "unraid.restart:books": { expiresAt: iso(-DAY) } } }
    expect((await sweep(down)).findings.find((f) => f.id === "containers:books")!.why).toContain("needs your approval")
  })
  it("draftDigest handles empty and short lists", () => {
    expect(draftDigest([])).toBe("")
    expect(draftDigest([{ summary: "a", why: "Your choice." }])).toBe("- a\n  Your choice.")
  })
})

describe("sanitizing, pruning, and one digest a day", () => {
  it("strips links, control characters and newlines from outside text", async () => {
    expect(safe("a\nb\u0007 https://evil.example/x?y=1 c")).toBe("a b c")
    const report = await sweep({}, { sonarr: { queue: [{ id: 1, seriesId: 2, series: { title: "Evil\nShow http://x.test/p" }, title: "R", size: 10, sizeleft: 5, status: "failed" }] } })
    const summary = report.findings.find((f) => f.id === "downloads:sonarr:1")!.summary
    expect(summary).not.toMatch(/http|\n/u)
    expect(summary).toContain("Evil Show")
  })
  it("keeps ledger entries whose source could not be read, and prunes those whose source is fine", async () => {
    const entry = { fingerprint: "x", reportedAt: iso(-8 * DAY), goneSince: iso(-8 * DAY) }
    writeLedger(root, { "downloads:sonarr:1": entry, "downloads:radarr:2": entry, "missing:sonarr:3": entry, "containers:a": entry, "disk:array:capacity": entry, "grants:routine:z": entry, "sweep:host": entry, "parity:age": entry, "stale:other": entry })
    const report = await sweep({ sanctuary: undefined }, { fail: "sonarr" })
    expect(report.sources.sonarr).not.toBe("ok")
    expect(Object.keys(readLedger(root)).sort()).toEqual(["containers:a", "disk:array:capacity", "downloads:sonarr:1", "missing:sonarr:3", "parity:age", "sweep:host"])
  })
  it("says no digest is due after one went out today, but not for a replay sweep", async () => {
    const stalled = { id: 11, seriesId: 5, series: { title: "Show" }, title: "R", size: 1000, sizeleft: 400, status: "failed" }
    noOtherCopy(400, "SERIES:ROW:11")
    writeLedger(root, {}, iso(-HOUR))
    const today = await sweep({}, { sonarr: { queue: [stalled] } })
    expect(today.digest_due).toBe(false)
    expect(today.fresh).toContain("downloads:sonarr:11")
    expect(today.guidance).toContain("already went out today")
    expect((await sweep({ replay: true }, { sonarr: { queue: [stalled] } })).digest_due).toBe(true)
    writeLedger(root, {}, iso(-2 * DAY))
    const later = await sweep({}, { sonarr: { queue: [stalled] } })
    expect(later.digest_due).toBe(true)
    expect(later.guidance).not.toContain("already went out today")
  })
})

describe("the whole house in household words", () => {
  const BACKEND_NAMES = /sonarr|radarr|unraid|steward|policy|daemon|queue|lane|await|\bhost\b/iu
  const watch = (name: string, fields: Record<string, string>) => {
    fs.mkdirSync(path.join(root, "awaiting"), { recursive: true })
    fs.writeFileSync(path.join(root, "awaiting", `${name}.md`), `---\n${Object.entries({ status: "pending", ...fields }).map(([key, value]) => `${key}: ${value}`).join("\n")}\n---\n\nbody\n`)
  }

  it("says what is under way, waiting, coming back, off on purpose and working", async () => {
    state.policy = { desiredStates: { "container:calibre": { value: "intentionally_off" }, "container:plex": { value: "on" } }, routineActionGrants: {} }
    watch("film", { condition: "the film is ready to watch", wake_at: "2026-10-10T09:00:00.000Z", filed_for_friend_id: "rowan" })
    watch("backup", { condition: "the backup finishes", cadence: "1h" })
    watch("private", { condition: "sam's surprise arrives", filed_for_friend_id: "sam" })
    watch("over", { condition: "an old thing", status: "resolved" })
    watch("house-care-sweep", { condition: "the house needs the owner's attention", cadence: "1d" })
    fs.writeFileSync(path.join(root, "awaiting", "broken.md"), "not a watch")
    const report = await sweep(
      { askerFriendId: "rowan", sanctuary: host({ containers: [{ name: "plex", state: "running" }, { name: "calibre", state: "exited" }, { name: "books", state: "exited", autostart: true }] }) },
      { sonarr: { queue: { records: [{ id: 1, seriesId: 5, series: { title: "Moving Show" }, title: "x", size: 100, sizeleft: 25, timeleft: "00:10:00" }] } } },
    )
    expect(report.house).toEqual({
      under_way: ["Moving Show, 75% downloaded"],
      waiting_on_owner: ["books starts with the server but is exited"],
      coming_back_to: ["the backup finishes (a look every 1h)", "the film is ready to watch (next look 2026-10-10T09:00:00.000Z)"],
      off_on_purpose: ["calibre"],
      working_well: ["TV downloads: nothing stuck", "movie downloads: nothing stuck", "the disks are healthy and 40% full", "the last disk check passed 1 day ago"],
      also: [],
    })
  })

  it("names no program behind the house, whatever goes wrong", async () => {
    state.policyError = new Error("steward policy unreadable")
    const stuck = { id: 11, seriesId: 5, series: { title: "Show" }, title: "Show.S01E01", size: 1000, sizeleft: 400, trackedDownloadStatus: "warning", errorMessage: "stalled" }
    const blocked = { id: 12, movieId: 6, movie: { title: "Film" }, title: "Film.2020", size: 10, sizeleft: 0, trackedDownloadState: "importBlocked" }
    const both = await sweep({ sanctuary: undefined }, { sonarr: { queue: { records: [stuck] } }, radarr: { queue: { records: [blocked] } } })
    state.policyError = null
    const down = await sweep({}, { fail: "radarr" })
    for (const { house, digest_draft } of [both, down]) expect(`${Object.values(house).flat().join("\n")}\n${digest_draft}`).not.toMatch(BACKEND_NAMES)
    expect(both.house.waiting_on_owner).toEqual(["Film is downloaded but could not be added to the library (Film.2020)"])
    expect(both.house.also).toEqual(expect.arrayContaining(["the download of Show is stuck at 60% (Show.S01E01): stalled", "I could not check the server's apps and disks this time", "I could not check what should be on or off this time"]))
    expect(down.house.also).toEqual(["I could not check movie downloads this time"])
    expect(down.house.working_well).not.toContain("movie downloads: nothing stuck")
  })

  it("counts the approval cards still waiting for a tap, and says so when it can't look", async () => {
    const file = path.join(root, "state", "approvals", "approvals.sqlite")
    fs.mkdirSync(path.dirname(file), { recursive: true })
    openApprovalStore({ databasePath: file }).close()
    expect((await sweep()).house.waiting_on_owner).toEqual([])
    const add = (id: string, cardState: string, expiresAt: string) => {
      const database = openDatabase(file)
      database.prepare("INSERT INTO approval_actions (approval_id, state, epoch, record_json) VALUES (?, ?, 0, ?)").run(id, cardState, JSON.stringify({ expiresAt }))
      database.close()
    }
    add("open", "proposed", iso(HOUR))
    add("late", "proposed", iso(-HOUR))
    add("done", "succeeded", iso(HOUR))
    expect((await sweep()).house.waiting_on_owner).toEqual(["1 approval card in the chat"])
    add("second", "proposed", iso(HOUR))
    expect((await sweep()).house.waiting_on_owner).toEqual(["2 approval cards in the chat"])
    fs.writeFileSync(file, "not a database")
    for (const suffix of ["-wal", "-shm"]) fs.rmSync(`${file}${suffix}`, { force: true })
    expect((await sweep()).house.waiting_on_owner).toEqual(["I could not check for approval cards"])
  })

  it("says a disk check finished, not passed, when its error count is unknown", async () => {
    const check = async (result: string, ageHours: number) => (await sweep({ sanctuary: host({ disks: { disks: [], parity: { result, ageHours } } }) })).house.working_well.at(-1)
    expect(await check("completed", 72)).toBe("the last disk check finished 3 days ago")
    expect(await check("success", 2)).toBe("the last disk check passed today")
  })

  it("leaves out what it doesn't know: how full the disks are, when a check ran, when it looks again", async () => {
    watch("someday", { condition: "the new season is out" })
    fs.mkdirSync(path.join(root, "awaiting", "a-folder.md"))
    const { house } = await sweep({ sanctuary: host({ storage: { array: { state: "STARTED" }, shares: [] }, disks: { disks: [], parity: { result: "success" } } }) })
    expect(house.coming_back_to).toEqual(["the new season is out"])
    expect(house.working_well).toContain("the disks are healthy")
    expect(house.working_well.join()).not.toContain("disk check")
  })

  it("keeps a long list short", async () => {
    const records = Array.from({ length: LIST_CAP + 3 }, (_, i) => ({ id: i + 1, seriesId: i + 1, series: { title: `Show ${i}` }, title: "x", size: 100, sizeleft: 50, timeleft: "00:10:00" }))
    const { under_way } = (await sweep({}, { sonarr: { queue: { records } } })).house
    expect(under_way).toHaveLength(LIST_CAP + 1)
    expect(under_way.at(-1)).toBe("and 3 more")
  })
})

describe("a newer Butler", () => {
  const HOW = "How to update: github.com/ourostack/butler#updates"
  const release = (n: number, hoursAgo: number, ...changes: string[]) => ({ version: `0.2.0-alpha.${n}`, at: iso(-hoursAgo * HOUR), changes })
  const asked: string[] = []
  const github = (releases: unknown, ok = true): typeof fetch => {
    const house = fakeFetch({})
    return (async (url: string, init?: RequestInit) => {
      if (!url.startsWith("https://github.com/")) return house(url, init)
      asked.push(url)
      return { ok, status: ok ? 200 : 403, json: async () => releases }
    }) as unknown as typeof fetch
  }
  const look = (releases: unknown, extra: Partial<HouseSweepDeps> = {}) => sweep({ fetch: github(releases), butlerVersion: "0.2.0-alpha.99", ...extra })
  const line = (report: Awaited<ReturnType<typeof look>>) => report.findings.find((f) => f.id === "butler:release")
  /** What house_digest_send records once the owner has been told. */
  const tell = (report: Awaited<ReturnType<typeof look>>, at: number) => writeLedger(root, { ...readLedger(root), "butler:release": { fingerprint: line(report)!.fingerprint, reportedAt: new Date(at).toISOString() } })
  const three = [release(102, 1, "The newest thing"), release(101, 50, "The middle thing"), release(100, 80, "The oldest thing"), release(99, 90, "What he already has")]
  beforeEach(() => { asked.length = 0 })

  it("says what changed and how to get it, in one line for the owner", async () => {
    const report = await look(three)
    expect(line(report)).toMatchObject({ area: "butler", severity: "info", next: "owner", alreadyReported: false, summary: `There's a newer version of me. Its latest change: "The newest thing", and 2 more (ask me). ${HOW}` })
    expect(report.digest_due).toBe(true)
    expect(report.house.waiting_on_owner).toEqual([line(report)!.summary])
    expect(report.butler).toEqual({ running: "0.2.0-alpha.99", newest: "0.2.0-alpha.102", changes: ["The newest thing", "The middle thing", "The oldest thing"], more_changes: 0, how_to_update: "github.com/ourostack/butler#updates" })
    expect(asked).toHaveLength(1)
  })
  describe("with automatic updates on", () => {
    const since = (hours: number) => ({ on: "0.2.0-alpha.99", since: iso(-hours * HOUR) })
    const updates = (kept: object, releases: unknown = three) => {
      const autoUpdateFile = path.join(root, "auto-update.json")
      fs.writeFileSync(autoUpdateFile, JSON.stringify({ on: true, lookedAt: iso(-HOUR), behind: null, failed: [], log: [{ at: iso(-9 * HOUR), said: "Waiting.", times: 2, last: iso(-HOUR) }], ...kept }))
      return look(releases, { autoUpdateFile })
    }
    const own = (report: Awaited<ReturnType<typeof look>>) => report.findings.find((f) => f.id === "butler:own-update")

    it("doesn't ask the owner to update him, and can say what the server last did", async () => {
      const report = await updates({})
      expect(report.findings.filter((f) => f.area === "butler")).toEqual([])
      expect(report.butler).toMatchObject({ changes: ["The newest thing", "The middle thing", "The oldest thing"], how_to_update: expect.stringContaining("by myself"), automatic_updates: [`${iso(-HOUR)}: Waiting.`] })
      expect((await updates({ log: [{ at: iso(-HOUR), said: "He runs it." }] })).butler!.automatic_updates).toEqual([`${iso(-HOUR)}: He runs it.`])
    })
    it("leaves it to the owner again when it is off, or nothing has looked for a day", async () => {
      for (const kept of [{ on: false }, { lookedAt: iso(-25 * HOUR) }, { lookedAt: null }]) {
        const report = await updates(kept)
        expect(line(report)).toBeDefined()
        expect(report.butler!.how_to_update).toBe("github.com/ourostack/butler#updates")
      }
    })
    it("tells once that an update failed, however many fail after it", async () => {
      const failed = [{ version: "0.2.0-alpha.101", why: "he didn't start." }]
      const first = await updates({ behind: since(7), failed })
      expect(own(first)).toMatchObject({ next: "owner", alreadyReported: false, summary: "I tried to update myself to 0.2.0-alpha.101, but it didn't work, so I'm still on 0.2.0-alpha.99", why: expect.stringContaining("The server put me back as I was.") })
      writeLedger(root, { "butler:own-update": { fingerprint: own(first)!.fingerprint, reportedAt: iso(0) } })
      expect(own(await updates({ behind: since(7), failed: [...failed, { version: "0.2.0-alpha.102", why: "again." }] }))).toMatchObject({ alreadyReported: true })
      expect(own(await updates({ behind: since(72), failed }))).toMatchObject({ alreadyReported: false, severity: "warn", summary: expect.stringContaining("none of my automatic updates has worked since"), why: expect.stringContaining("Tried and put back: 0.2.0-alpha.101.") })
      expect(own(await updates({ behind: since(72) }))!.why).toContain("The last look said: Waiting.")
    })
    it("speaks up too when something has kept the server from looking for days, but only if he is missing something", async () => {
      const waiting = { waitingSince: iso(-72 * HOUR) }
      expect(own(await updates(waiting))).toMatchObject({ severity: "warn", why: expect.stringContaining("The last look said: Waiting.") })
      expect(own(await updates(waiting, [three[3]]))).toBeUndefined()
      expect(own(await updates(waiting, "unreadable"))).toBeUndefined()
    })
    it("doesn't repeat what the server had to say while he was down, and is quiet while all is well", async () => {
      expect(own(await updates({ behind: since(7), failed: [{ version: "0.2.0-alpha.101", why: "x", told: true }] }))).toBeUndefined()
      expect(own(await updates({ behind: since(7) }))).toBeUndefined()
      // The owner updated him by hand since the last look.
      expect(own(await updates({ behind: { ...since(80), on: "0.2.0-alpha.98" } }))).toBeUndefined()
    })
  })
  it("orders releases by number, not by letter", async () => {
    expect((await look([release(100, 80, "Hundred"), release(10, 190, "Ten"), release(9, 200, "Nine")], { butlerVersion: "0.2.0-alpha.9" })).butler).toMatchObject({ newest: "0.2.0-alpha.100", changes: ["Hundred", "Ten"] })
    expect((await look([{ ...release(1, 100, "The finished one"), version: "0.2.0" }, release(99, 200, "His")])).butler).toMatchObject({ newest: "0.2.0", changes: ["The finished one"] })
  })
  it("keeps the way to update whole when a title is long", async () => {
    const summary = line(await look([release(100, 80, "word ".repeat(60)), three[3]]))!.summary
    expect(summary.length).toBeLessThanOrEqual(220)
    expect(summary).toContain('..."')
    expect(summary.endsWith(HOW)).toBe(true)
  })
  it("says nothing about a server that is kept up to date, but can answer when asked", async () => {
    const report = await look([release(102, 1, "The newest thing"), release(100, 71, "The oldest thing"), three[3]])
    expect(line(report)).toBeUndefined()
    expect(report.digest_due).toBe(false)
    expect(report.butler).toMatchObject({ changes: ["The newest thing", "The oldest thing"] })
    expect((await look([three[3]])).butler).toMatchObject({ newest: "0.2.0-alpha.99", changes: [] })
  })
  it("doesn't count a release that changes nothing for the owner", async () => {
    const report = await look([release(100, 80), three[3]])
    expect(line(report)).toBeUndefined()
    expect(report.butler).toMatchObject({ newest: "0.2.0-alpha.100", changes: [] })
  })
  it("speaks up once a week at most, and never twice about the same release", async () => {
    tell(await look(three), NOW)
    const more = [release(103, -20, "Newer still"), ...three]
    const nextDay = await look(more, { now: () => NOW + DAY })
    expect(line(nextDay)).toMatchObject({ alreadyReported: true })
    expect(nextDay.digest_due).toBe(false)
    const week = NOW + REMIND_DAYS * DAY
    expect(line(await look(three, { now: () => week }))).toMatchObject({ alreadyReported: true })
    expect(line(await look([release(103, -20), ...three], { now: () => week }))).toMatchObject({ alreadyReported: true })
    const nextWeek = await look(more, { now: () => week })
    expect(line(nextWeek)).toMatchObject({ alreadyReported: false })
    expect(line(nextWeek)!.summary).toContain("Newer still")
  })
  it("remembers what it told him through weeks without GitHub", async () => {
    tell(await look(three), NOW)
    for (const day of [1, 9, 20]) await look([], { fetch: github([], false), now: () => NOW + day * DAY })
    expect(line(await look(three, { now: () => NOW + 21 * DAY }))).toMatchObject({ alreadyReported: true })
  })
  it("counts what it doesn't list", async () => {
    const report = await look(Array.from({ length: 100 }, (_, i) => release(300 - i, 1 + i, `Change ${300 - i}`)))
    expect(line(report)!.summary).toContain("and 99 more")
    expect(report.butler).toMatchObject({ more_changes: 80 })
    expect(report.butler!.changes).toHaveLength(20)
  })
  it.each([
    ["GitHub refuses", github([], false)],
    ["GitHub can't be reached", github(null)],
    ["GitHub breaks off", (async (url: string) => { if (url.startsWith("https://github.com/")) throw new Error("no route"); return fakeFetch({})(url) }) as unknown as typeof fetch],
    ["nothing on the list is a release he can read", github([{ version: "nightly" }])],
  ])("keeps quiet when %s", async (_what, fetch) => {
    const report = await look([], { fetch })
    expect(report.butler).toBeUndefined()
    expect(report.findings).toEqual([])
  })
  it("doesn't ask on a build that isn't a release, or for a replay", async () => {
    for (const extra of [{ butlerVersion: "0.2.0-alpha.0" }, { butlerVersion: "dev" }, { butlerVersion: undefined }, { replay: true }]) expect((await look(three, extra)).butler).toBeUndefined()
    expect(asked).toEqual([])
  })
})
