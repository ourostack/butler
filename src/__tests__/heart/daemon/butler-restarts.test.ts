import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { describeButlerRestarts, noteButlerStart, noteCheckBegan, noteEditByCall, noteEditedFiles, noteHealthCheck } from "../../../heart/daemon/butler-restarts"

const T = Date.parse("2026-12-31T06:03:00.000Z")
const CHECK = 30_000
let home: string
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "butler-restarts-"))
  fs.mkdirSync(path.join(home, ".ouro-cli"))
  vi.stubEnv("HOME", home)
})
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(home, { recursive: true, force: true }) })

const kept = (file: string): any[] => JSON.parse(fs.readFileSync(path.join(home, ".ouro-cli", file), "utf8"))
const said = (): string => describeButlerRestarts([], true).join("\n")
const mcp = { file: "mcp/media-mcp.mjs", was: "changed" as const }
const start = (at: number, version = "1.0.0", differs: Parameters<typeof noteButlerStart>[0]["differs"] = []): void => noteButlerStart({ version, differs, at })
const failTimes = (times: number, reason = "health state stale", from = T): void => { for (let n = 0; n < times; n++) noteHealthCheck(reason, from + n * CHECK) }

describe("what the Butler can read about his restarts", () => {
  it("tells of the failed checks right before a start, and of the edits the start undid", () => {
    start(T - 3_600_000)
    failTimes(2)
    failTimes(1, "managed agent is not running", T + 2 * CHECK)
    expect(said()).toContain("failing now: health state stale, 2 since 2026-12-31T06:03:00.000Z; managed agent is not running, 1 since")
    start(T + 3 * CHECK, "1.0.0", [mcp])
    expect(said()).toContain("last start: 2026-12-31T06:04:30.000Z, on 1.0.0; failed health checks recorded right before it: 3 (health state stale; managed agent is not running), the last at 2026-12-31T06:04:00.000Z; the server restarts you after 3 in a row")
    expect(said()).toContain("edited before it: mcp/media-mcp.mjs (changed); a start that gets through puts the release's copy back")
    expect(said()).not.toContain("failing now")
    // The next check fails too: that belongs to this start, not to the ones before it.
    noteHealthCheck("health state stale", T + 4 * CHECK)
    noteHealthCheck("managed agent is not running", T + 5 * CHECK)
    expect(said()).toContain("failing now: health state stale, 1 since 2026-12-31T06:05:00.000Z; managed agent is not running, 1 since")
  })

  it("leaves out checks that passed again and ones long before", () => {
    failTimes(4)
    noteHealthCheck(null, T + 4 * CHECK)
    noteHealthCheck(null, T + 5 * CHECK)
    expect(kept("butler-health-failures.json")).toEqual([{ reason: "health state stale", first: "2026-12-31T06:03:00.000Z", last: "2026-12-31T06:04:30.000Z", times: 4, ended: "2026-12-31T06:05:00.000Z" }])
    start(T + 6 * CHECK)
    expect(said()).toBe("- last start: 2026-12-31T06:06:00.000Z, on 1.0.0; nothing recorded here says why")
    failTimes(3, "health state stale", T + 10 * CHECK)
    start(T + 3_600_000)
    expect(said()).toBe("- last start: 2026-12-31T07:03:00.000Z, on 1.0.0; nothing recorded here says why\n  - the same once before that: 2026-12-31T06:06:00.000Z")
  })

  it("tells of an update, and of the edits a check had seen before it, not of what the new release changed", () => {
    noteEditedFiles([{ file: "tool-profiles.json", was: "changed" }], T - CHECK)
    start(T)
    noteEditedFiles([], T + CHECK)
    noteEditedFiles([mcp], T + 2 * CHECK)
    noteEditedFiles([mcp, { file: "provider-readiness.json", was: "missing" }], T + 4 * CHECK)
    expect(kept("butler-edited-files.json").map(({ seen }) => seen)).toEqual(["2026-12-31T06:05:00.000Z", "2026-12-31T06:05:00.000Z"])
    start(T + 5 * CHECK, "1.0.1", [{ file: "habits/sanctuary-health.md", was: "changed" }])
    expect(said().split("\n").slice(0, 2)).toEqual([
      "- last start: 2026-12-31T06:05:30.000Z, on 1.0.1; the start before it was on 1.0.0, so the release was changed",
      "  - release files that had been edited before it: mcp/media-mcp.mjs (changed), provider-readiness.json (missing); a start that gets through puts the release's copy back",
    ])
    // An update right after that one: no check has looked since, so the same edits aren't undone twice.
    start(T + 6 * CHECK, "1.0.2")
    expect(said().split("\n").slice(0, 2)).toEqual([
      "- last start: 2026-12-31T06:06:00.000Z, on 1.0.2; the start before it was on 1.0.1, so the release was changed",
      "- earlier start: 2026-12-31T06:05:30.000Z, on 1.0.1; the start before it was on 1.0.0, so the release was changed",
    ])
  })

  it("goes by whoever looked last, a health check or one of his calls, whichever wrote last", () => {
    const edits = (): boolean => said().split("\n").slice(0, 2).join().includes("mcp/media-mcp.mjs (changed)")
    start(T)
    noteEditByCall([mcp], T + CHECK)
    start(T + 2 * CHECK, "1.0.1")
    expect(edits()).toBe(true)
    // A check that looked before the edit and writes after it.
    noteEditByCall([mcp], T + 4 * CHECK)
    noteEditedFiles([], T + 3 * CHECK)
    start(T + 5 * CHECK, "1.0.2")
    expect(edits()).toBe(true)
    // The file was put back by something else, and a later check saw that.
    noteEditByCall([mcp], T + 6 * CHECK)
    noteEditedFiles([], T + 7 * CHECK)
    start(T + 8 * CHECK, "1.0.3")
    expect(edits()).toBe(false)
    // A check saw the edit, and a call put the file back.
    noteEditedFiles([mcp], T + 9 * CHECK)
    noteEditByCall([], T + 10 * CHECK)
    start(T + 11 * CHECK, "1.0.4")
    expect(edits()).toBe(false)
  })

  it("keeps the latest look when his two processes write in any order, even beside a half-written one", () => {
    const profiles = { file: "tool-profiles.json", was: "changed" as const }
    start(T)
    noteEditByCall([mcp, profiles], T + 2)
    noteEditByCall([mcp], T + 1)
    fs.writeFileSync(path.join(home, ".ouro-cli", `butler-edits-by-call.${T + 3}.1.json.tmp`), "half")
    start(T + CHECK, "1.0.1")
    expect(said()).toContain("mcp/media-mcp.mjs (changed), tool-profiles.json (changed)")
    noteEditByCall([profiles], T + 2 * CHECK)
    start(T + 3 * CHECK, "1.0.2")
    expect(said().split("\n").slice(0, 2).join()).toContain("before it: tool-profiles.json (changed)")
    // Each look clears the ones before it.
    noteEditByCall([], T + 5 * CHECK)
    expect(fs.readdirSync(path.join(home, ".ouro-cli")).filter((name) => name.startsWith("butler-edits-by-call"))).toEqual([`butler-edits-by-call.${T + 5 * CHECK}.${process.pid}.json`])
  })

  it("goes by a check that looked later, even when his first call writes after it", () => {
    start(T)
    noteEditedFiles([], T + 2)
    noteEditByCall([mcp], T + 1)
    start(T + CHECK, "1.0.1")
    expect(said().split("\n")[1]).not.toContain("edited before it")
  })

  it.each(["a call", "a health check"])("tells of an edit %s saw after a start that came while the clock was ahead, and only once", (who) => {
    const now = Date.now()
    start(now + 3_600_000)
    if (who === "a call") noteEditByCall([mcp], now)
    else noteEditedFiles([mcp], now)
    start(now + 1, "1.0.1")
    expect(said().split("\n").slice(0, 2).join()).toContain("edited before it: mcp/media-mcp.mjs (changed)")
    start(now + 2, "1.0.2")
    expect(said().split("\n").slice(0, 2).join()).not.toContain("edited before it")
  })

  it("tells of an edit a call saw right before the clock was set back, unless a later look found none", () => {
    const now = Date.now(), hour = 3_600_000
    start(now - hour)
    noteEditedFiles([], now - 2)
    noteEditByCall([mcp], now + hour)
    start(now, "1.0.1")
    expect(said().split("\n").slice(0, 2).join()).toContain("edited before it: mcp/media-mcp.mjs (changed)")
    noteEditByCall([mcp], now + hour)
    noteEditedFiles([], now)
    start(now + 1, "1.0.2")
    expect(said().split("\n").slice(0, 2).join()).not.toContain("edited before it")
  })

  it("isn't misled by a look from before the clock was set back", () => {
    const now = Date.now(), hour = 3_600_000
    start(now - hour)
    noteEditByCall([mcp], now + hour)
    noteEditByCall([], now)
    noteEditedFiles([], now + 1)
    start(now + 2, "1.0.1")
    expect(said().split("\n").slice(0, 2).join()).not.toContain("edited before it")
    noteEditByCall([], now + hour)
    noteEditedFiles([], now + hour)
    noteEditByCall([mcp], now + 3)
    start(now + 4, "1.0.2")
    expect(said().split("\n").slice(0, 2).join()).toContain("edited before it: mcp/media-mcp.mjs (changed)")
  })

  it("keeps a call's edit while a health check is writing", () => {
    start(T)
    fs.writeFileSync(path.join(home, ".ouro-cli", "butler-edited-files.json.tmp"), "half")
    noteEditByCall([mcp], T + CHECK)
    start(T + 2 * CHECK, "1.0.1")
    expect(said()).toContain("mcp/media-mcp.mjs (changed)")
  })

  it("tells of an edit made again right after the start that undid it", () => {
    start(T)
    noteEditedFiles([mcp], T + CHECK)
    start(T + 2 * CHECK, "1.0.0", [mcp])
    noteEditedFiles([mcp], T + 3 * CHECK)
    start(T + 4 * CHECK, "1.0.1")
    expect(said().split("\n")[1]).toContain("mcp/media-mcp.mjs (changed)")
  })

  it("still tells of what mattered that day after many more starts, and leaves out the day before", () => {
    start(T - 48 * 3_600_000)
    start(T - CHECK, "1.0.1")
    failTimes(3)
    start(T + 3 * CHECK, "1.0.1", [mcp])
    for (let n = 1; n <= 100; n++) {
      if (n % 2) failTimes(3, "managed agent is not running", T + n * 300_000)
      start(T + n * 300_000 + 3 * CHECK, "1.0.1")
    }
    expect(said()).toContain("- earlier start: 2026-12-31T06:02:30.000Z, on 1.0.1; the start before it was on 1.0.0, so the release was changed")
    expect(said()).toContain("- earlier start: 2026-12-31T06:04:30.000Z, on 1.0.1; failed health checks recorded right before it: 3 (health state stale)")
    expect(said()).toContain("mcp/media-mcp.mjs (changed)")
    expect(said()).not.toContain("2026-12-29")
    // Failing the same way all day is told once, with how often.
    expect(kept("butler-starts.json")).toHaveLength(4)
    expect(said()).toContain("  - the same 49 times before that: the first at 2026-12-31T06:14:30.000Z, the latest at ")
  })

  it("tells of a restart for the same reason later that day, and of when each was", () => {
    const hour = 3_600_000
    for (const at of [T, T + 4 * hour]) {
      failTimes(3, "health state stale", at)
      start(at + 3 * CHECK)
      noteHealthCheck(null, at + 4 * CHECK)
    }
    start(T + 4 * hour + 5 * CHECK)
    const second = "- earlier start: 2026-12-31T10:04:30.000Z, on 1.0.0; failed health checks recorded right before it: 3 (health state stale), the last at 2026-12-31T10:04:00.000Z; the server restarts you after 3 in a row"
    expect(said().split("\n")).toEqual(["- last start: 2026-12-31T10:05:30.000Z, on 1.0.0; nothing recorded here says why", second, "  - the same once before that: 2026-12-31T06:04:30.000Z"])
    start(T + 25 * hour)
    expect(said().split("\n")).toEqual(["- last start: 2027-01-01T07:03:00.000Z, on 1.0.0; nothing recorded here says why", "  - the same once before that: 2026-12-31T10:05:30.000Z", second, "  - the same once before that: 2026-12-31T06:04:30.000Z"])
    // A day after the first of them, only the second is told.
    failTimes(3, "health state stale", T + 26 * hour)
    start(T + 26 * hour + 3 * CHECK)
    expect(said()).toContain("  - the same once before that: 2026-12-31T10:04:30.000Z")
  })

  it.each([[3, 1], [1, 3], [2, 1], [1, 2]])("keeps a restart after %i failed checks apart from one after %i for the same reason", (first, second) => {
    failTimes(first)
    noteCheckBegan(T + 3 * CHECK - 6_000)
    start(T + 3 * CHECK)
    noteHealthCheck(null, T + 4 * CHECK)
    failTimes(second, "health state stale", T + 3_600_000)
    noteCheckBegan(T + 3_600_000 + 3 * CHECK - 6_000)
    start(T + 3_600_000 + 3 * CHECK)
    const lines = said().split("\n")
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain(`2026-12-31T07:04:30.000Z, on 1.0.0; failed health checks recorded right before it: ${second} (`)
    expect(lines[1]).toContain(`2026-12-31T06:04:30.000Z, on 1.0.0; failed health checks recorded right before it: ${first} (`)
  })

  it("still tells what came first when every start since refuses over the same file", () => {
    start(T - CHECK)
    start(T, "1.0.1")
    failTimes(3, "package-managed Sanctuary bundle is not ready", T + CHECK)
    for (let n = 0; n < 40; n++) start(T + 4 * CHECK + n * 60_000, "1.0.1", [mcp])
    const lines = said().split("\n")
    expect(lines).toHaveLength(7)
    expect(lines.slice(0, 3)).toEqual([
      "- last start: 2026-12-31T06:44:00.000Z, on 1.0.1; nothing recorded here says why",
      "  - release files that had been edited before it: mcp/media-mcp.mjs (changed); a start that gets through puts the release's copy back",
      expect.stringMatching(/^  - the same 38 times before that: the first at 2026-12-31T06:06:00.000Z, the latest at .*2026-12-31T06:43:00.000Z$/),
    ])
    expect(lines[3]).toContain("failed health checks recorded right before it: 3 (package-managed Sanctuary bundle is not ready)")
    expect(lines[5]).toContain("the start before it was on 1.0.0")
  })

  it("writes nothing about edits while there are none", () => {
    noteEditedFiles([], T)
    expect(fs.existsSync(path.join(home, ".ouro-cli", "butler-edited-files.json"))).toBe(false)
  })

  it("names the release's files that differ now, and what comes of it", () => {
    expect(describeButlerRestarts([mcp], true).join("\n")).toContain("- release files that differ from the release's copy now: mcp/media-mcp.mjs (changed); you run with them as they are, so a broken one stays broken, until your next start or update")
    expect(describeButlerRestarts([{ ...mcp, was: "missing" }], false).join("\n")).toContain("mcp/media-mcp.mjs (missing); the health check fails over this, so the server restarts you")
  })

  it("keeps only the latest", () => {
    for (let n = 0; n < 40; n++) { noteHealthCheck(`reason ${n}`, T + n); start(T + n, `1.0.${n}`) }
    expect(kept("butler-health-failures.json").map(({ reason }) => reason)).toEqual(Array.from({ length: 20 }, (_, n) => `reason ${n + 20}`))
    expect(kept("butler-starts.json")).toHaveLength(30)
  })

  it("tells of checks that were killed for taking too long, and doesn't call one that he was stopped during a failure", () => {
    start(T - CHECK)
    for (let n = 0; n < 3; n++) noteCheckBegan(T + n * CHECK)
    start(T + 2 * CHECK + 6_000)
    const killed = "2026-12-31T06:04:06.000Z, on 1.0.0; failed health checks recorded right before it: 2 (the check didn't finish in time), the last at 2026-12-31T06:03:30.000Z; the server restarts you after 3 in a row; a health check that began at 2026-12-31T06:04:00.000Z never ended: it ran out of its 5 seconds, or you were stopped during it"
    expect(said().split("\n")[0]).toBe(`- last start: ${killed}`)
    // Told once: neither the next start nor the next check counts it again.
    noteCheckBegan(T + 3 * CHECK)
    expect(said()).not.toContain("failing now")
    noteHealthCheck(null, T + 3 * CHECK)
    noteCheckBegan(T + 4 * CHECK)
    start(T + 5 * CHECK)
    expect(said().split("\n").slice(0, 2)).toEqual(["- last start: 2026-12-31T06:05:30.000Z, on 1.0.0; a health check that began at 2026-12-31T06:05:00.000Z never ended: it ran out of its 5 seconds, or you were stopped during it", `- earlier start: ${killed}`])
    // One begun long before says nothing about this start, and one still going isn't a failure.
    noteCheckBegan(T + 6 * CHECK)
    start(T + 3_600_000)
    expect(said().split("\n")[0]).toBe("- last start: 2026-12-31T07:03:00.000Z, on 1.0.0; nothing recorded here says why")
    noteCheckBegan(T + 3_700_000)
    noteCheckBegan(T + 3_701_000)
    expect(said()).not.toContain("failing now")
  })

  it("loses nothing when two checks write at once, and gets past a write that was killed", () => {
    noteHealthCheck("health state stale", T)
    const other = path.join(home, ".ouro-cli", "butler-health-failures.json.tmp")
    fs.writeFileSync(other, "[half")
    noteHealthCheck("missing agent", T + CHECK)
    expect(kept("butler-health-failures.json")).toHaveLength(1)
    expect(fs.readFileSync(other, "utf8")).toBe("[half")
    fs.utimesSync(other, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000))
    noteHealthCheck("missing agent", T + 2 * CHECK)
    expect(kept("butler-health-failures.json")).toHaveLength(2)
    expect(fs.existsSync(other)).toBe(false)
  })

  it("skips what makes no sense in its files, and goes on", () => {
    const put = (name: string, text: string): void => fs.writeFileSync(path.join(home, ".ouro-cli", name), text)
    for (const text of ["cut off", "{}", "null", "[null, {}, 3]"]) {
      put("butler-starts.json", text)
      put("butler-health-failures.json", text)
      put("butler-edited-files.json", text)
      expect(said()).toBe("")
      failTimes(1); noteEditedFiles([mcp], T); start(T + CHECK)
      expect(said()).toContain("failed health checks recorded right before it: 1 (health state stale)")
      expect(said()).toContain("mcp/media-mcp.mjs (changed)")
    }
    put("butler-starts.json", JSON.stringify([
      { at: "soon", version: "1", earlier: [], edited: [] }, { at: "2026-12-31T06:00:00.000Z", version: "1", earlier: [], edited: [null] },
      { at: "2026-12-31T06:00:00.000Z", version: "1", earlier: [], edited: [], failedChecks: null }, { at: "2026-12-31T06:00:00.000Z", version: "1", earlier: [], edited: [], failedChecks: { times: 1 } },
      { at: "2026-12-31T06:00:00.000Z", version: "1", earlier: [], edited: [], updatedFrom: 3 },
      { at: "2026-12-31T06:00:00.000Z", version: "1", earlier: ["then"], edited: [] }, { at: "2026-12-31T06:00:00.000Z", version: "1", earlier: [], edited: [], cutOff: "then" }, { at: "2026-12-31T06:00:00.000Z", version: "1", edited: [] },
    ]))
    put("butler-health-failures.json", JSON.stringify([{ reason: "x", first: "then", last: "now", times: 1 }, { reason: "x", first: "2026-12-31T06:00:00.000Z", last: "2026-12-31T06:00:00.000Z", times: 1, ended: 5 }]))
    expect(said()).toBe("")
  })

  it("never stops a check, a start or the status when its files can't be read or written, and writes over none it couldn't read", () => {
    fs.mkdirSync(path.join(home, ".ouro-cli", "butler-health-failures.json"))
    expect(() => { failTimes(1); start(T) }).not.toThrow()
    expect(said()).toBe("")
    expect(fs.existsSync(path.join(home, ".ouro-cli", "butler-starts.json"))).toBe(false)
    fs.rmSync(path.join(home, ".ouro-cli"), { recursive: true })
    expect(() => { noteCheckBegan(T); failTimes(1); noteEditedFiles([mcp], T); start(T) }).not.toThrow()
    expect(said()).toBe("")
  })
})
