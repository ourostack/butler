import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { emitNervesEvent } from "@ouro.bot/cli/nerves/runtime"
import type { ManagedFileDifference } from "./sanctuary-bundle-migration"

// What came before each start of the Butler's container. Docker keeps only a container's last five health checks, so by the time
// he can look, the reason is gone. These files are in ~/.ouro-cli, which the host keeps when his container is restarted or
// replaced. Each has one writer: the health check, the start, or one look by one of his calls, so none can undo what another
// just kept. The next look removes only what it replaces, and a start what it has told. Nothing here changes what a check answers or whether he starts.

/** The host restarts him after this many failed checks in a row (the container's `--health-retries`). */
const RESTARTS_AFTER = 3
/** The host looks every 15 seconds and gives him a while to stop. A failure older than this didn't come right before a start. */
const RECENT_MS = 5 * 60_000
/** Earlier starts are told of too when they were this close to the last one, since he may ask about any of them. */
const TOLD_MS = 24 * 60 * 60_000
const KEPT_FAILURES = 20
const TIMES_SHOWN = 5
/** Kept by what they tell, so a start that repeats all day is one of these. */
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
  /** The starts within a day before it that had the same to tell. */
  earlier: string[]
  version: string
  /** The release of the start before, when it was another. */
  updatedFrom?: string
  /** The release's files that had been edited before this start. */
  edited: ManagedFileDifference[]
  failedChecks?: { times: number; reasons: string[]; last: string }
  /** When a check began that hadn't ended by this start: its time ran out, or he was stopped during it. */
  cutOff?: string
}

const inFolder = (name: string): string => path.join(os.homedir(), ".ouro-cli", name)
const failuresFile = (): string => inFolder("butler-health-failures.json")
const editsFile = (): string => inFolder("butler-edited-files.json")
/** His agent and his Telegram are separate processes and both make calls, so each look is a file of its own, named by when it began and by whom. */
const CALL_EDITS = /^butler-edits-by-call\.(\d+)\.\d+\.json(\.tmp)?$/u
/** When the last health check began to look. */
const lookedFile = (): string => inFolder("butler-files-looked-at")
const startsFile = (): string => inFolder("butler-starts.json")
const beganFile = (): string => inFolder("butler-health-check-began")

const time = (value: unknown): boolean => typeof value === "string" && !Number.isNaN(Date.parse(value))
const isEdit = (value: any): value is ManagedFileDifference => typeof value?.file === "string" && typeof value.was === "string"
const isSeenEdit = (value: any): value is SeenEdit => isEdit(value) && time((value as SeenEdit).seen)
const isCallEdits = (value: any): value is { at: string; files: ManagedFileDifference[] } => time(value?.at) && Array.isArray(value.files) && value.files.every(isEdit)
const isFailure = (value: any): value is HealthFailure => typeof value?.reason === "string" && time(value.first) && time(value.last) && Number.isInteger(value.times) && (value.ended === undefined || time(value.ended))
const isStart = (value: any): value is ButlerStart => time(value?.at) && typeof value.version === "string" && Array.isArray(value.edited) && value.edited.every(isEdit) && Array.isArray(value.earlier) && value.earlier.every(time) && (value.cutOff === undefined || time(value.cutOff)) && (value.updatedFrom === undefined || typeof value.updatedFrom === "string")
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

/** When the check that hasn't ended began, or NaN when there is none. */
const unfinishedCheck = (): number => fs.existsSync(beganFile()) ? Date.parse(fs.readFileSync(beganFile(), "utf8")) : NaN

function withFailure(kept: HealthFailure[], reason: string, at: number, started: string | undefined): HealthFailure[] {
  const when = new Date(at).toISOString(), now = kept.map((failure) => (!failure.ended && started && failure.last < started ? { ...failure, ended: started } : failure)), last = now.at(-1)
  if (last && !last.ended && last.reason === reason) return [...now.slice(0, -1), { ...last, last: when, times: last.times + 1 }]
  return [...now, { reason, first: when, last: when, times: 1 }].slice(-KEPT_FAILURES)
}

/** Keeps that a health check began, so one that is killed is told of too. */
export function noteCheckBegan(at: number): void {
  quietly(() => {
    const killed = unfinishedCheck()
    if (at - killed > CHECK_ENDS_WITHIN_MS) writeList(failuresFile(), withFailure(failures(), UNFINISHED, killed, starts().at(-1)?.at))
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

/** Whether his starts put the release's own files in place, as they do on a house server. */
export function startsWithReleaseFiles(): boolean {
  return starts().length > 0
}

/** Keeps which of the release's files a health check found edited, for an update that puts them back before he is started. `began` is from before it looked. */
export function noteEditedFiles(files: ManagedFileDifference[], began: number): void {
  quietly(() => {
    const seen = new Date(began).toISOString()
    if (files.length || readList(editsFile(), isSeenEdit).length) writeList(editsFile(), files.map(({ file, was }) => ({ file, was, seen })))
    fs.writeFileSync(lookedFile(), seen, { mode: 0o600 })
    for (const look of callLooks()) if (!look.half && look.began > Date.now()) fs.rmSync(inFolder(look.name), { force: true })
  }, undefined)
}

/** The same from one of his own calls, right after it changed one of them. `began` is from before it looked. */
export function noteEditByCall(files: ManagedFileDifference[], began: number): void {
  quietly(() => {
    // One from a time still to come was before the clock was set back. Half a file may still be another process's; a start clears those.
    const older = callLooks().filter((look) => !look.half && (look.began < began || look.began > Date.now()))
    writeList(inFolder(`butler-edits-by-call.${began}.${process.pid}.json`), [{ at: new Date(began).toISOString(), files }])
    for (const look of older) fs.rmSync(inFolder(look.name), { force: true })
    if (checkLooked() > Date.now()) fs.rmSync(lookedFile(), { force: true })
  }, undefined)
}

function callLooks(): { name: string; began: number; half: boolean }[] {
  return fs.readdirSync(inFolder("")).flatMap((name) => {
    const match = CALL_EDITS.exec(name)
    return match ? [{ name, began: Number(match[1]), half: match[2] !== undefined }] : []
  })
}

/** When the last health check began to look, or NaN. */
const checkLooked = (): number => fs.existsSync(lookedFile()) ? Date.parse(fs.readFileSync(lookedFile(), "utf8")) : NaN

/** The release's files as whoever looked last since the last start found them: a health check, or one of his calls. */
function lastSeenEdits(): ManagedFileDifference[] {
  const latest = callLooks().filter((look) => !look.half).sort((a, b) => a.began - b.began).at(-1)
  const call = latest && readList(inFolder(latest.name), isCallEdits).at(-1)
  return !call || Date.parse(call.at) < checkLooked() ? readList(editsFile(), isSeenEdit) : call.files
}

/** What a start has to tell, whenever it was. */
const story = ({ version, updatedFrom, edited, failedChecks, cutOff }: ButlerStart): string => JSON.stringify([version, updatedFrom, edited, failedChecks && [Math.min(failedChecks.times, RESTARTS_AFTER), ...[...failedChecks.reasons].sort()], cutOff !== undefined])

/** Adds a start. One that tells the same as another that day joins it, so failing the same way all day pushes nothing out. */
function withStart(kept: ButlerStart[], start: ButlerStart): ButlerStart[] {
  const thatDay = (at: string): boolean => Date.parse(start.at) - Date.parse(at) <= TOLD_MS
  const same = kept.filter((other) => story(other) === story(start))
  return [...kept.filter((other) => !same.includes(other) && thatDay(other.at)), { ...start, earlier: same.flatMap((other) => [...other.earlier, other.at]).filter(thatDay) }].slice(-KEPT_STARTS)
}

/** Keeps that he is being started and what came right before. `differs` is how the release's files are before the start puts them back. */
export function noteButlerStart(input: { version: string; differs: ManagedFileDifference[]; at: number }): void {
  quietly(() => {
    const kept = starts(), before = kept.at(-1), when = new Date(input.at).toISOString()
    const cutOff = unfinishedCheck(), recent = (at: number): boolean => input.at - at <= RECENT_MS
    const open = failures().filter((failure) => !failure.ended && !(before && failure.last < before.at)), last = open.at(-1)?.last
    // Another release's files differ without anyone's edit, and an update may have put them back already, so there only what a check saw counts.
    const edited = before?.version === input.version ? input.differs
      : lastSeenEdits().map(({ file, was }) => ({ file, was }))
    writeList(startsFile(), withStart(kept, {
      at: when, earlier: [], version: input.version, edited,
      ...(before && before.version !== input.version ? { updatedFrom: before.version } : {}),
      ...(last !== undefined && recent(Date.parse(last)) ? { failedChecks: { times: open.reduce((sum, failure) => sum + failure.times, 0), reasons: [...new Set(open.map((failure) => failure.reason))], last } } : {}),
      ...(recent(cutOff) ? { cutOff: new Date(cutOff).toISOString() } : {}),
    }))
    fs.rmSync(beganFile(), { force: true })
    // What was seen before this start is told now. Going by the time instead would miss an edit once the clock is set back.
    for (const file of [editsFile(), lookedFile(), ...callLooks().map((look) => inFolder(look.name))]) fs.rmSync(file, { force: true })
  }, undefined)
}

const named = (files: ManagedFileDifference[]): string => files.map(({ file, was }) => `${file} (${was})`).join(", ")

function describeStart(start: ButlerStart, which: string): string[] {
  const { failedChecks, updatedFrom, cutOff, earlier } = start
  const facts = [
    ...(updatedFrom ? [`the start before it was on ${updatedFrom}, so the release was changed`] : []),
    ...(failedChecks ? [`failed health checks recorded right before it: ${failedChecks.times} (${failedChecks.reasons.join("; ")}), the last at ${failedChecks.last}; the server restarts you after ${RESTARTS_AFTER} in a row`] : []),
    ...(cutOff ? [`a health check that began at ${cutOff} never ended: it ran out of its 5 seconds, or you were stopped during it`] : []),
  ]
  return [
    `- ${which}: ${start.at}, on ${start.version}; ${facts.join("; ") || "nothing recorded here says why"}`,
    ...(start.edited.length ? [`  - release files that had been edited before it: ${named(start.edited)}; a start that gets through puts the release's copy back`] : []),
    ...(earlier.length ? [`  - the same ${earlier.length === 1 ? "once" : `${earlier.length} times`} before that: ${earlier.length > TIMES_SHOWN ? `the first at ${earlier[0]}, the latest at ` : ""}${earlier.slice(-TIMES_SHOWN).join(", ")}`] : []),
  ]
}

/** What he reads about his recent starts, the checks failing now, and the release's files that differ now. `passes` is whether the health check lets that be. */
export function describeButlerRestarts(differs: ManagedFileDifference[], passes: boolean): string[] {
  return quietly(() => {
    const kept = starts(), last = kept.at(-1)
    const told = kept.reverse().flatMap((start) => describeStart(start, start === last ? "last start" : "earlier start"))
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
