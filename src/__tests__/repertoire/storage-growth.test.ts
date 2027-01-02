import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { beforeEach, describe, expect, it, vi } from "vitest"

const nerves = vi.hoisted(() => ({ emit: vi.fn() }))
vi.mock("@ouro.bot/cli/nerves/runtime", () => ({ emitNervesEvent: nerves.emit }))

import { growthOf, oneDriveFillingUp, withGrowth, type Drive } from "../../repertoire/storage-growth"

const DAY = 86_400_000
const START = Date.parse("2026-10-27T12:00:00Z")
const TB = 1e12
const drive = (name: string, usedPercent: number | null, role: Drive["role"] = "data"): Drive => ({ name, role, usedBytes: usedPercent, freeBytes: usedPercent, usedPercent })
const DRIVES = [drive("disk1", 91), drive("disk2", 71), drive("cache", 29, "cache"), drive("parity", null, "parity")]

let root: string
const file = () => path.join(root, "state", "storage", "readings.json")
const kept = () => JSON.parse(fs.readFileSync(file(), "utf8")).readings as { at: string }[]
function read(day: number, usedTb: number, over: { array?: object; drives?: Drive[]; server?: string } = {}) {
  const data = { sourceIdentityDigest: over.server ?? "a", array: { state: "STARTED", degraded: false, usedBytes: usedTb * TB, freeBytes: 4 * TB, ...over.array }, drives: over.drives ?? DRIVES }
  return (withGrowth({ ok: true, data }, root, START + day * DAY).data as any).growth
}

beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "storage-growth-")); nerves.emit.mockClear() })

describe("storage growth", () => {
  it("gives the real rate and the time left from its own readings, 0.53 TB in 66 days being about 0.24 TB a month", () => {
    expect(read(0, 16)).toEqual({ state: "too_few_readings", days: 0, summary: "There is no rate yet: it takes readings of the same drives 14 days apart, and so far they span 0." })
    expect(read(13, 16.1)).toMatchObject({ state: "too_few_readings", days: 13 })
    const growth = read(66, 16.53)
    expect(growth).toMatchObject({ state: "measured", since: "2026-10-27T12:00:00.000Z", days: 66, monthsLeft: 16.4, summary: "about 0.24 TB more is used each month, measured over 66 days, and at that rate there is room for about 16 months" })
    expect(growth.bytesPerMonth / TB).toBeCloseTo(0.244, 3)
  })

  it("keeps the last reading of each day, for 90 days", () => {
    read(0, 1); read(0.1, 2); read(1, 3)
    expect(kept().map(({ at }) => at)).toEqual(["2026-10-27T14:24:00.000Z", "2026-10-28T12:00:00.000Z"])
    read(91, 4)
    expect(kept().map(({ at }) => at)).toEqual(["2026-10-28T12:00:00.000Z", "2027-01-26T12:00:00.000Z"])
  })

  it("keeps no reading while the drives aren't all there, and counts none of another server or a clock that was ahead", () => {
    read(0, 1, { array: { state: "STOPPED" } }); read(0, 1, { array: { degraded: true } }); read(0, 1, { drives: [] }); read(0, 1, { drives: [drive("disk1", 50), drive("disk2", null)] })
    expect(fs.existsSync(file())).toBe(false)
    read(40, 1); read(0, 1, { server: "b" })
    expect(read(20, 2)).toMatchObject({ state: "too_few_readings", days: 0 })
    expect(kept()).toHaveLength(1)
  })

  it("never compares readings of different drives, so a drive that was out for a while doesn't look like a rush", () => {
    read(0, 16); read(1, 7, { drives: [drive("disk1", 91)] })
    expect(read(20, 7.1, { drives: [drive("disk1", 91)] })).toMatchObject({ days: 19, usedBytesChange: expect.closeTo(0.1 * TB, 0) })
    expect(read(30, 16.2)).toMatchObject({ state: "measured", days: 30, usedBytesChange: expect.closeTo(0.2 * TB, 0) })
    expect(read(91, 16.5)).toMatchObject({ days: 61 })
  })

  it("starts again after a file it can't use, and drops a broken reading", () => {
    fs.mkdirSync(path.dirname(file()), { recursive: true })
    fs.writeFileSync(file(), "nonsense")
    expect(read(0, 1)).toMatchObject({ days: 0 })
    fs.writeFileSync(file(), JSON.stringify({ readings: [{ at: "never", server: "a", usedBytes: 1, freeBytes: 1 }, { at: new Date(START).toISOString(), server: "a", usedBytes: null, freeBytes: 1 }] }))
    expect(read(20, 1)).toMatchObject({ days: 0 })
  })

  it("still answers when a reading can't be kept, and leaves a failed read alone", () => {
    fs.writeFileSync(path.join(root, "state"), "in the way")
    expect(read(0, 1)).toMatchObject({ state: "too_few_readings" })
    expect(nerves.emit).toHaveBeenCalledWith(expect.objectContaining({ level: "error", event: "repertoire.storage_reading_error" }))
    const failed = { ok: false, error: {} }
    expect(withGrowth(failed, root)).toBe(failed)
  })

  it("puts it in plain words", () => {
    const words = (usedTb: number, freeTb: number) => growthOf([{ at: "2026-01-01T00:00:00Z", usedBytes: TB, freeBytes: 9 * TB }, { at: "2026-01-31T00:00:00Z", usedBytes: usedTb * TB, freeBytes: freeTb * TB }])
    expect(growthOf([])).toMatchObject({ state: "too_few_readings", days: 0 })
    expect(words(0.9, 9)).toMatchObject({ monthsLeft: null, summary: "no more space is used than 30 days ago" })
    expect(words(1.02, 9).summary).toBe("about 20 GB more is used each month, measured over 30 days, and at that rate there is room for more than five years")
    expect(words(2, 1).summary).toContain("about 1 month")
    expect(words(3, 1).summary).toContain("less than a month")
  })
})

describe("one drive filling up", () => {
  it("knows Unraid's own words for a data drive past its line, and only while another data drive has room", () => {
    const critical = "Alert [TOWER] - Disk 1 is low on space (91%)\nDrive model (sdb)"
    expect(oneDriveFillingUp(critical, DRIVES)).toBe(true)
    expect(oneDriveFillingUp("Warning [TOWER] - Disk 2 is high on usage (91%)", [drive("disk1", 50), drive("disk2", 91)])).toBe(true)
    expect(oneDriveFillingUp(critical, [drive("disk1", 91), drive("disk2", 90), drive("disk3", null), drive("cache", 5, "cache")])).toBe(false)
    expect(oneDriveFillingUp(critical)).toBe(true)
    expect(oneDriveFillingUp("Alert [TOWER] - Disk 1 in error state (disk dsbl)")).toBe(false)
    expect(oneDriveFillingUp(critical, [drive("disk2", 50)])).toBe(false)
    expect(oneDriveFillingUp("Alert [TOWER] - Cache is low on space (91%)", DRIVES)).toBe(false)
    expect(oneDriveFillingUp("Alert [TOWER] - Disk 1 in error state (disk dsbl)", DRIVES)).toBe(false)
  })
})
