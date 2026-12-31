import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { emitNervesEvent } from "@ouro.bot/cli/nerves/runtime"
import type { ManagedFileDifference } from "./sanctuary-bundle-migration"

// Why the Butler's container was started again. Docker keeps only a container's last five health checks, so by the time he can
// look, the reason is gone. These two files are in ~/.ouro-cli, which the host keeps when his container is restarted or replaced.
// Neither ever changes what a health check answers or whether he starts.

/** The host restarts him after this many failed checks in a row (the container's `--health-retries`). */
const RESTARTS_AFTER = 3
/** The host looks every 15 seconds and gives him a while to stop. A failure older than this isn't what restarted him. */
const RECENT_MS = 5 * 60_000
const KEPT_FAILURES = 20
const KEPT_STARTS = 5

/** The same reason, failed check after failed check. */
export interface HealthFailure { reason: string; first: string; last: string; times: number; /** When a check next passed, or he was next started. */ ended?: string }
export interface ButlerStart {
  at: string
  version: string
  /** Set when the start before this one ran another release. */
  updatedFrom?: string
  /** What the start found changed in the files his release installs, and put back. */
  putBack: ManagedFileDifference[]
  /** The checks that failed in a row right before this start. */
  failedChecks?: { times: number; reasons: string[]; last: string }
}

const folder = (): string => path.join(os.homedir(), ".ouro-cli")
const failuresFile = (): string => path.join(folder(), "butler-health-failures.json")
const startsFile = (): string => path.join(folder(), "butler-starts.json")

function readList<T>(file: string): T[] {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8")) as unknown
    return Array.isArray(value) ? value as T[] : []
  } catch { return [] }
}

function writeList(file: string, list: unknown[]): void {
  const staged = `${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(staged, `${JSON.stringify(list, null, 2)}\n`, { mode: 0o600 })
    fs.renameSync(staged, file)
  } catch (error) {
    emitNervesEvent({ level: "warn", component: "daemon", event: "daemon.butler_restart_record_error", message: "couldn't keep why the Butler may be restarted", meta: { file, error: String(error) } })
  }
}

/** Keeps what one health check found: the reason it failed, or null when it passed. */
export function noteHealthCheck(reason: string | null, at: number): void {
  const failures = readList<HealthFailure>(failuresFile()), last = failures.at(-1), when = new Date(at).toISOString()
  if (reason === null) {
    if (!last || last.ended) return
    writeList(failuresFile(), endedAt(failures, when))
    return
  }
  if (last && !last.ended && last.reason === reason) {
    last.last = when
    last.times += 1
  } else failures.push({ reason, first: when, last: when, times: 1 })
  writeList(failuresFile(), failures.slice(-KEPT_FAILURES))
}

const endedAt = (failures: HealthFailure[], when: string): HealthFailure[] => failures.map((failure) => (failure.ended ? failure : { ...failure, ended: when }))

/** Keeps that he was started, which of his release's files that put back, and the checks that failed right before. */
export function noteButlerStart(input: { version: string; putBack: ManagedFileDifference[]; at: number }): void {
  const starts = readList<ButlerStart>(startsFile()), before = starts.at(-1), when = new Date(input.at).toISOString()
  const failures = readList<HealthFailure>(failuresFile()), open = failures.filter((failure) => !failure.ended), last = open.at(-1)?.last
  const recent = last !== undefined && input.at - Date.parse(last) <= RECENT_MS
  if (open.length) writeList(failuresFile(), endedAt(failures, when))
  writeList(startsFile(), [...starts, {
    at: when, version: input.version, ...(before && before.version !== input.version ? { updatedFrom: before.version } : {}), putBack: input.putBack,
    ...(recent ? { failedChecks: { times: open.reduce((sum, failure) => sum + failure.times, 0), reasons: [...new Set(open.map((failure) => failure.reason))], last } } : {}),
  }].slice(-KEPT_STARTS))
}

const named = (files: ManagedFileDifference[]): string => files.map(({ file, was }) => `${file} (${was})`).join(", ")

/** What he reads about his last start, the checks failing now, and the release's files that differ now. */
export function describeButlerRestarts(differs: ManagedFileDifference[]): string[] {
  const start = readList<ButlerStart>(startsFile()).at(-1), failing = readList<HealthFailure>(failuresFile()).filter((failure) => !failure.ended)
  const lines: string[] = []
  if (start) {
    const { failedChecks } = start
    const why = failedChecks && failedChecks.times >= RESTARTS_AFTER
      ? `the container's health check had failed ${failedChecks.times} times in a row (${failedChecks.reasons.join("; ")}), the last at ${failedChecks.last}, and the server restarts you after ${RESTARTS_AFTER}`
      : start.updatedFrom ? `an update from ${start.updatedFrom} to ${start.version}`
        : "not recorded here: no run of failed health checks came right before it, so someone or something else restarted you, or you stopped"
    lines.push(`- last start: ${start.at}, on ${start.version}; why: ${why}`)
    if (start.putBack.length) lines.push(`  - that start put these files back to the release's own copy, and what they said before is gone: ${named(start.putBack)}`)
  }
  if (failing.length) lines.push(`- container health check failing now: ${failing.map(({ reason, times, first }) => `${reason}, ${times} in a row since ${first}`).join("; ")}; the server restarts you after ${RESTARTS_AFTER}`)
  if (differs.length) lines.push(`- release files that differ from the release's copy: ${named(differs)}; this lasts until your next start or update, which puts the release's copy back`)
  return lines
}
