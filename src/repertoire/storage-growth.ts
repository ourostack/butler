import * as fs from "node:fs"
import * as path from "node:path"
import { emitNervesEvent } from "@ouro.bot/cli/nerves/runtime"

/**
 * How fast the array fills up, worked out from his own earlier readings, so that he never does that sum by hand. Every
 * good read of the storage leaves one reading a day. The house check reads it every quarter of an hour, so they gather
 * without anybody asking.
 */

export type DriveRole = "data" | "cache" | "parity"
/** One drive in the server's array or pools. Parity holds no files, so it has no sizes, nor do a pool's further drives. */
export interface Drive { name: string; role: DriveRole; usedBytes: number | null; freeBytes: number | null; usedPercent: number | null }

interface Reading { at: string; server: string; drives: string; usedBytes: number; freeBytes: number }

export type StorageGrowth =
  | { state: "too_few_readings"; days: number; summary: string }
  | { state: "measured"; since: string; days: number; usedBytesChange: number; bytesPerMonth: number; monthsLeft: number | null; summary: string }

interface StorageData { sourceIdentityDigest: string; array: { state: string; degraded: boolean; usedBytes: number; freeBytes: number }; drives: Drive[] }

/** A drive this full has no room worth counting on for new files. The array and the shares are news from here too. */
export const FULL_PERCENT = 90
/** One big download moves a shorter stretch too much to call it a rate. */
const MIN_DAYS = 14
const WINDOW_DAYS = 90
const DAY_MS = 86_400_000
const DAYS_IN_A_MONTH = 365.25 / 12

const readingsFile = (agentRoot: string): string => path.join(agentRoot, "state", "storage", "readings.json")

function savedReadings(agentRoot: string): Reading[] {
  try { return (JSON.parse(fs.readFileSync(readingsFile(agentRoot), "utf8")) as { readings: Reading[] }).readings.filter(({ at, usedBytes, freeBytes }) => Number.isFinite(Date.parse(at)) && Number.isFinite(usedBytes) && Number.isFinite(freeBytes)) } catch { return [] }
}

function save(agentRoot: string, readings: Reading[]): void {
  const file = readingsFile(agentRoot)
  const temporary = `${file}.${process.pid}.tmp`
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(temporary, `${JSON.stringify({ schemaVersion: 1, readings })}\n`, { mode: 0o600 })
    fs.renameSync(temporary, file)
  } catch (error) {
    // Today's sizes are still right without it.
    emitNervesEvent({ level: "error", component: "repertoire", event: "repertoire.storage_reading_error", message: "a storage reading couldn't be kept", meta: { error: String(error) } })
  }
}

const size = (bytes: number): string => (bytes >= 1e11 ? `${(bytes / 1e12).toFixed(2)} TB` : `${Math.round(bytes / 1e9)} GB`)

/** `readings` are in the order of their days. */
export function growthOf(readings: Pick<Reading, "at" | "usedBytes" | "freeBytes">[]): StorageGrowth {
  const first = readings[0]
  const last = readings.at(-1)
  const days = first && last ? Math.round((Date.parse(last.at) - Date.parse(first.at)) / DAY_MS) : 0
  if (!first || !last || days < MIN_DAYS) return { state: "too_few_readings", days, summary: `There is no rate yet: it takes readings of the same drives ${MIN_DAYS} days apart, and so far they span ${days}.` }
  const usedBytesChange = last.usedBytes - first.usedBytes
  const bytesPerMonth = Math.round(usedBytesChange / days * DAYS_IN_A_MONTH)
  const measured = { state: "measured" as const, since: first.at, days, usedBytesChange, bytesPerMonth }
  // Under a gigabyte a month is standing still.
  if (bytesPerMonth < 1e9) return { ...measured, monthsLeft: null, summary: `no more space is used than ${days} days ago` }
  const monthsLeft = Number((last.freeBytes / bytesPerMonth).toFixed(1))
  const left = monthsLeft > 60 ? "more than five years" : monthsLeft < 1 ? "less than a month" : `about ${Math.round(monthsLeft)} ${Math.round(monthsLeft) === 1 ? "month" : "months"}`
  return { ...measured, monthsLeft, summary: `about ${size(bytesPerMonth)} more is used each month, measured over ${days} days, and at that rate there is room for ${left}` }
}

/** Adds the growth to a storage read, and keeps the read as today's reading when every data drive was there to be counted. */
export function withGrowth<T extends { ok: boolean }>(result: T, agentRoot: string, nowMs = Date.now()): T {
  if (!result.ok) return result
  const { data } = result as unknown as { data: StorageData }
  const { array, drives, sourceIdentityDigest: server } = data
  const now = new Date(nowMs).toISOString()
  // A reading of another server, as after a move, or from a clock that was ahead says nothing about this one.
  const readings = savedReadings(agentRoot).filter((one) => one.server === server && one.at <= now && nowMs - Date.parse(one.at) <= WINDOW_DAYS * DAY_MS)
  const dataDrives = drives.filter(({ role }) => role === "data")
  const names = dataDrives.map(({ name }) => name).sort().join()
  // While the array starts, its drives come one by one, and what isn't there yet would look like space that was freed.
  if (array.state === "STARTED" && !array.degraded && dataDrives.length > 0 && dataDrives.every(({ usedPercent }) => usedPercent !== null)) {
    const earlier = readings.filter((one) => one.at.slice(0, 10) !== now.slice(0, 10))
    readings.splice(0, readings.length, ...earlier, { at: now, server, drives: names, usedBytes: array.usedBytes, freeBytes: array.freeBytes })
    save(agentRoot, readings)
  }
  // Unraid leaves a drive that was taken out off its list, and what it held out of its sums.
  return { ...result, data: { ...data, growth: growthOf(readings.filter((one) => one.drives === names)) } }
}

/**
 * Whether a notification is only Unraid saying that one data drive passed its warning line while another still has room.
 * Unraid puts new files there by itself, so the owner has nothing to do. Without the drives, as when they couldn't be read
 * this time, it counts as one too: the next good look decides.
 */
export function oneDriveFillingUp(notification: string, drives?: Drive[]): boolean {
  const number = / - Disk (\d+) is (?:high on usage|low on space) \(\d+%\)/u.exec(notification)?.[1]
  if (!number || !drives) return Boolean(number)
  const dataDrives = drives.filter(({ role }) => role === "data")
  return dataDrives.some(({ name }) => name === `disk${number}`)
    && dataDrives.some(({ name, usedPercent }) => name !== `disk${number}` && usedPercent !== null && usedPercent < FULL_PERCENT)
}
