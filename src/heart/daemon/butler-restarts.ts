import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { emitNervesEvent } from "@ouro.bot/cli/nerves/runtime"
import type { ManagedFileDifference } from "./sanctuary-bundle-migration"

// What came before each start of the Butler's container. Docker keeps only a container's last five health checks, so by the time
// he can look, the reason is gone. These files are in ~/.ouro-cli, which the host keeps when his container is restarted or
// replaced. Each has one writer: the health check, or the start. Nothing here changes what a check answers or whether he starts.

/** The host restarts him after this many failed checks in a row (the container's `--health-retries`). */
const RESTARTS_AFTER = 3
/** The host looks every 15 seconds and gives him a while to stop. A failure older than this didn't come right before a start. */
const RECENT_MS = 5 * 60_000
/** Earlier starts are told of too when they were this close to the last one, since he may ask about any of them. */
const TOLD_MS = 24 * 60 * 60_000
const KEPT_FAILURES = 20
const KEPT_STARTS = 30
/** Docker kills a check after 5 seconds, so one that began longer ago than this and never ended was killed. */
const CHECK_ENDS_WITHIN_MS = 10_000
const UNFINISHED = "the check didn't finish in time"

/** The same reason, failed check after failed check. */
interface HealthFailure { reason: string; first: string; last: string; times: number; /** When a check next passed, or he was started. */ ended?: string }
/** A file the release installs that a health check found different, and when it last did. */
interface SeenEdit extends ManagedFileDifference { seen: string }
interface ButlerStart {
  at: string
  version: string
  /** The release of the start before, when it was another. */
  updatedFrom?: string
  /** The release's files that had been edited before this start. */
  edited: ManagedFileDifference[]
  failedChecks?: { times: number; reasons: string[]; last: string }
}

const inFolder = (name: string): string => path.join(os.homedir(), ".ouro-cli", name)
const failuresFile = (): string => inFolder("butler-health-failures.json")
const editsFile = (): string => inFolder("butler-edited-files.json")
const startsFile = (): string => inFolder("butler-starts.json")
const beganFile = (): string => inFolder("butler-health-check-began")

const time = (value: unknown): boolean => typeof value === "string" && !Number.isNaN(Date.parse(value))
const isEdit = (value: any): value is ManagedFileDifference => typeof value?.file === "string" && typeof value.was === "string"
const isSeenEdit = (value: any): value is SeenEdit => isEdit(value) && time((value as SeenEdit).seen)
const isFailure = (value: any): value is HealthFailure => typeof value?.reason === "string" && time(value.first) && time(value.last) && Number.isInteger(value.times) && (value.ended === undefined || time(value.ended))
const isStart = (value: any): value is ButlerStart => time(value?.at) && typeof value.version === "string" && Array.isArray(value.edited) && value.edited.every(isEdit) && (value.updatedFrom === undefined || typeof value.updatedFrom === "string")
  && (value.failedChecks === undefined || (Number.isInteger(value.failedChecks?.times) && Array.isArray(value.failedChecks.reasons) && time(value.failedChecks.last)))

/** The entries that make sense. A file that is there but can't be read throws, so nothing is written over it. */
function readList<T>(file: string, valid: (value: any) => value is T): T[] {
  if (!fs.existsSync(file)) return []
  const text = fs.readFileSync(file, "utf8")
  let value: unknown
  try { value = JSON.parse(text) } catch { return [] }
  return Array.isArray(value) ? value.filter(valid) : []
}

/** One writer at a time, so what another wrote is never half there. A `.tmp` that has been there a minute is from one that was killed. */
function writeList(file: string, list: unknown[]): void {
  const next = `${file}.tmp`
  if (fs.existsSync(next) && Date.now() - fs.statSync(next).mtimeMs > 60_000) fs.rmSync(next)
  fs.writeFileSync(next, `${JSON.stringify(list, null, 2)}\n`, { mode: 0o600, flag: "wx" })
  fs.renameSync(next, file)
}

function quietly<T>(work: () => T, otherwise: T): T {
  try { return work() } catch (error) {
    emitNervesEvent({ level: "warn", component: "daemon", event: "daemon.butler_restart_record_error", message: "couldn't read or keep what came before the Butler's starts", meta: { error: String(error) } })
    return otherwise
  }
}

const failures = (): HealthFailure[] => readList(failuresFile(), isFailure)
const starts = (): ButlerStart[] => readList(startsFile(), isStart)

/** When a check that was killed began, if there is one. */
function unfinishedCheck(at: number): number | null {
  if (!fs.existsSync(beganFile())) return null
  const began = Date.parse(fs.readFileSync(beganFile(), "utf8"))
  return at - began > CHECK_ENDS_WITHIN_MS ? began : null
}

function withFailure(kept: HealthFailure[], reason: string, at: number, started: string | undefined): HealthFailure[] {
  const when = new Date(at).toISOString(), now = kept.map((failure) => (!failure.ended && started && failure.last < started ? { ...failure, ended: started } : failure)), last = now.at(-1)
  if (last && !last.ended && last.reason === reason) return [...now.slice(0, -1), { ...last, last: when, times: last.times + 1 }]
  return [...now, { reason, first: when, last: when, times: 1 }].slice(-KEPT_FAILURES)
}

/** Keeps that a health check began, so one that is killed is told of too. */
export function noteCheckBegan(at: number): void {
  quietly(() => {
    const killed = unfinishedCheck(at)
    if (killed !== null) writeList(failuresFile(), withFailure(failures(), UNFINISHED, killed, starts().at(-1)?.at))
    fs.writeFileSync(beganFile(), new Date(at).toISOString(), { mode: 0o600 })
  }, undefined)
}

/** Keeps what one health check found: the reason it failed, or null when it passed. */
export function noteHealthCheck(reason: string | null, at: number): void {
  quietly(() => {
    fs.rmSync(beganFile(), { force: true })
    const kept = failures()
    if (reason !== null) writeList(failuresFile(), withFailure(kept, reason, at, starts().at(-1)?.at))
    else if (kept.some((failure) => !failure.ended)) writeList(failuresFile(), kept.map((failure) => ({ ...failure, ended: failure.ended ?? new Date(at).toISOString() })))
  }, undefined)
}

/** Keeps which of the release's files a health check found edited, for an update that puts them back before he is started. */
export function noteEditedFiles(files: ManagedFileDifference[], at: number): void {
  quietly(() => {
    if (files.length || readList(editsFile(), isSeenEdit).length) writeList(editsFile(), files.map(({ file, was }) => ({ file, was, seen: new Date(at).toISOString() })))
  }, undefined)
}

const reasonsOf = (start: ButlerStart): string => JSON.stringify(start.failedChecks?.reasons)

/** Which starts stay when another comes: the ones with something to tell. One that keeps failing the same way counts once a day, so it doesn't push out the rest. */
function worthKeeping(kept: ButlerStart[]): ButlerStart[] {
  return kept.filter((start, index) => start.edited.length || start.updatedFrom || (start.failedChecks
    && !kept.slice(0, index).some((other) => reasonsOf(other) === reasonsOf(start) && Date.parse(start.at) - Date.parse(other.at) < TOLD_MS)))
}

/** Keeps that he is being started and what came right before. `differs` is how the release's files are before the start puts them back. */
export function noteButlerStart(input: { version: string; differs: ManagedFileDifference[]; at: number }): void {
  quietly(() => {
    const kept = starts(), before = kept.at(-1), when = new Date(input.at).toISOString()
    const killed = unfinishedCheck(input.at), recorded = killed === null ? failures() : withFailure(failures(), UNFINISHED, killed, before?.at)
    const open = recorded.filter((failure) => !failure.ended && !(before && failure.last < before.at)), last = open.at(-1)?.last
    // Another release's files differ without anyone's edit, and an update may have put them back already, so there only what a check saw counts.
    const edited = before?.version === input.version ? input.differs
      : readList(editsFile(), isSeenEdit).filter((edit) => !(before && edit.seen < before.at)).map(({ file, was }) => ({ file, was }))
    writeList(startsFile(), [...worthKeeping(kept), {
      at: when, version: input.version, edited,
      ...(before && before.version !== input.version ? { updatedFrom: before.version } : {}),
      ...(last !== undefined && input.at - Date.parse(last) <= RECENT_MS ? { failedChecks: { times: open.reduce((sum, failure) => sum + failure.times, 0), reasons: [...new Set(open.map((failure) => failure.reason))], last } } : {}),
    }].slice(-KEPT_STARTS))
  }, undefined)
}

const named = (files: ManagedFileDifference[]): string => files.map(({ file, was }) => `${file} (${was})`).join(", ")

function describeStart(start: ButlerStart, which: string): string[] {
  const { failedChecks, updatedFrom } = start
  const facts = [
    ...(updatedFrom ? [`the start before it was on ${updatedFrom}, so the release was changed`] : []),
    ...(failedChecks ? [`failed health checks recorded right before it: ${failedChecks.times} (${failedChecks.reasons.join("; ")}), the last at ${failedChecks.last}; the server restarts you after ${RESTARTS_AFTER} in a row`] : []),
  ]
  return [
    `- ${which}: ${start.at}, on ${start.version}; ${facts.join("; ") || "nothing recorded here says why"}`,
    ...(start.edited.length ? [`  - release files that had been edited before it, to be replaced by the release's copy then: ${named(start.edited)}`] : []),
  ]
}

/** What he reads about his recent starts, the checks failing now, and the release's files that differ now. `passes` is whether the health check lets that be. */
export function describeButlerRestarts(differs: ManagedFileDifference[], passes: boolean): string[] {
  return quietly(() => {
    const kept = starts(), last = kept.at(-1)
    const told = kept.filter((start) => start === last || Date.parse(last!.at) - Date.parse(start.at) <= TOLD_MS).reverse().flatMap((start) => describeStart(start, start === last ? "last start" : "earlier start"))
    const failing = failures().filter((failure) => !failure.ended && !(last && failure.last < last.at))
    return [
      ...told,
      ...(failing.length ? [`- container health check failing now: ${failing.map(({ reason, times, first }) => `${reason}, ${times} since ${first}`).join("; ")}; the server restarts you after ${RESTARTS_AFTER} in a row`] : []),
      ...(differs.length ? [`- release files that differ from the release's copy now: ${named(differs)}; ${passes
        ? "you run with them as they are, so a broken one stays broken, until your next start or update puts the release's copy back. sanctuary_get_install_state says not ready for that alone"
        : "the health check fails over this, so the server restarts you; sanctuary_get_install_state says what is needed"}`] : []),
    ]
  }, [])
}
