import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { describeButlerRestarts, noteButlerStart, noteHealthCheck } from "../../../heart/daemon/butler-restarts"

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
const said = (): string => describeButlerRestarts([]).join("\n")
const start = (at: number, version = "1.0.0", putBack: Parameters<typeof noteButlerStart>[0]["putBack"] = []): void => noteButlerStart({ version, putBack, at })
const failTimes = (times: number, reason = "health state stale", from = T): void => { for (let n = 0; n < times; n++) noteHealthCheck(reason, from + n * CHECK) }

describe("why the Butler was restarted", () => {
  it("says which failed checks restarted him, and which files that put back", () => {
    start(T - 3_600_000)
    failTimes(2)
    failTimes(1, "managed agent is not running", T + 2 * CHECK)
    expect(said()).toContain("failing now: health state stale, 2 in a row since 2026-12-31T06:03:00.000Z; managed agent is not running, 1 in a row")
    start(T + 3 * CHECK, "1.0.0", [{ file: "mcp/media-mcp.mjs", was: "changed" }])
    expect(said()).toContain("last start: 2026-12-31T06:04:30.000Z, on 1.0.0; why: the container's health check had failed 3 times in a row (health state stale; managed agent is not running), the last at 2026-12-31T06:04:00.000Z")
    expect(said()).toContain("what they said before is gone: mcp/media-mcp.mjs (changed)")
    expect(said()).not.toContain("failing now")
  })

  it("doesn't blame checks that passed again, were too few or were long before", () => {
    failTimes(4)
    noteHealthCheck(null, T + 4 * CHECK)
    noteHealthCheck(null, T + 5 * CHECK)
    expect(kept("butler-health-failures.json")).toEqual([{ reason: "health state stale", first: "2026-12-31T06:03:00.000Z", last: "2026-12-31T06:04:30.000Z", times: 4, ended: "2026-12-31T06:05:00.000Z" }])
    start(T + 6 * CHECK)
    expect(said()).toContain("why: not recorded here")
    failTimes(2, "health state stale", T + 7 * CHECK)
    start(T + 9 * CHECK)
    expect(said()).toContain("why: not recorded here")
    failTimes(3, "health state stale", T + 10 * CHECK)
    start(T + 3_600_000)
    expect(said()).toContain("why: not recorded here")
  })

  it("says when an update started him", () => {
    start(T)
    start(T + CHECK, "1.0.1")
    expect(said()).toContain("on 1.0.1; why: an update from 1.0.0 to 1.0.1")
    start(T + 2 * CHECK, "1.0.1")
    expect(said()).toContain("why: not recorded here")
  })

  it("names the release's files that differ now", () => {
    expect(describeButlerRestarts([{ file: "tool-profiles.json", was: "changed" }])).toEqual([
      "- release files that differ from the release's copy: tool-profiles.json (changed); this lasts until your next start or update, which puts the release's copy back",
    ])
  })

  it("keeps only the latest", () => {
    for (let n = 0; n < 30; n++) { noteHealthCheck(`reason ${n}`, T + n); start(T + n) }
    expect(kept("butler-health-failures.json").map(({ reason }) => reason)).toEqual(Array.from({ length: 20 }, (_, n) => `reason ${n + 10}`))
    expect(kept("butler-starts.json")).toHaveLength(5)
  })

  it("never stops a check or a start when its files can't be read or written", () => {
    fs.writeFileSync(path.join(home, ".ouro-cli", "butler-starts.json"), "{}")
    fs.writeFileSync(path.join(home, ".ouro-cli", "butler-health-failures.json"), "cut off")
    expect(said()).toBe("")
    fs.rmSync(path.join(home, ".ouro-cli"), { recursive: true })
    expect(() => { failTimes(1); start(T) }).not.toThrow()
    expect(said()).toBe("")
  })
})
