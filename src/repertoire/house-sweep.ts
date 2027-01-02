import * as fs from "node:fs"
import * as path from "node:path"
import { createHash } from "node:crypto"
import { FileFriendStore } from "@ouro.bot/cli/extension/friends"
import { emitNervesEvent } from "@ouro.bot/cli/nerves/runtime"
import { readStewardPolicy } from "../heart/steward-policy"
import { viewDelegatedCommandGrants } from "@ouro.bot/cli/a2a/delegated-command-grants"
import { readEscalationGrants } from "@ouro.bot/cli/a2a/escalation-grants"
import { parseAwaitFile } from "@ouro.bot/cli/heart/awaiting/await-parser"
import { openDatabase } from "@ouro.bot/cli/heart/sqlite"
import type { ToolContext } from "@ouro.bot/cli/repertoire/tools-base"
import { butlerPackageVersion } from "../products/butler-package"
import { FULL_PERCENT } from "./storage-growth"

/**
 * The Butler's daily house-care sweep, gathered in one deterministic read so the model does not chain a dozen calls:
 * stalled or failed downloads and missing episodes and movies (Sonarr and Radarr), failed imports, disk and parity,
 * container state against the steward policy, and grants that expire or no longer work. It changes nothing in the
 * house. Its only writes are its own bookkeeping under `state/house-sweep/`: when each queue item last moved, and
 * which findings the owner has already been told about, so a finding is told once and again only if it changed.
 */

export const STALL_MIN_AGE_HOURS = 6
/** Time to think about more room, however full it is now: a drive has to be chosen, bought and fitted. */
export const MIN_MONTHS_LEFT = 4
/** One big download in a shorter stretch than this could make it look as if there was no time left. */
const MIN_GROWTH_DAYS = 30
export const CRITICAL_CAPACITY_PERCENT = 98
export const TEMPERATURE_C = 50
export const PARITY_MAX_AGE_DAYS = 45
export const MISSING_GRACE_DAYS = 3
export const FAILED_HISTORY_DAYS = 3
/** Grabs are read back further than failures, so a failure's own grab, which says where the release came from, is found too. */
const GRAB_HISTORY_DAYS = 30
/** A choice older than this was not found again by a later fill, which the daily sweep runs. */
const CHOICE_MAX_AGE_DAYS = 2
/** An audio rule update that waits this long isn't going to settle by itself soon. */
const AUDIO_RULE_GRACE_DAYS = 2
/** A server whose oldest missing release is younger than this is being kept up to date, so its owner hears nothing. */
export const RELEASE_GRACE_DAYS = 3
export const GRANT_WARNING_DAYS = 7
export const REMIND_DAYS = 7
export const STALL_FIX_DAYS = 7
/** How long a stall stays his to settle before the owner hears that he couldn't: the daily sweep gets a second look at it first. */
export const STALL_ASK_AFTER_HOURS = 36
/** A search he started when he cleared a dead download gets this long to find another copy. */
const CLEARED_ASK_AFTER_HOURS = 12
/** This many copies of one film or episode cleared as dead, and another one stuck, means that replacing them doesn't work. */
const KEEPS_FAILING = 2
const CLEARED_DAYS = 30
/** STALL_FLOOR_BYTES in media-mcp.mjs: a download that moved less than this hasn't moved. */
const STALL_FLOOR_BYTES = 1024 * 1024
export const STALE_MISSING_DAYS = 180
export const LIST_CAP = 8
/** Where Sonarr keeps a show's extras: interviews, shorts, behind the scenes. */
const EXTRAS_SEASON = 0
/** The longest a finding's line may be. */
const SUMMARY_MAX = 220
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000

export type FindingArea = "downloads" | "imports" | "missing" | "disk" | "parity" | "containers" | "grants" | "butler" | "sweep"
export type FindingSeverity = "info" | "warn" | "critical"

export interface Finding {
  id: string
  area: FindingArea
  severity: FindingSeverity
  summary: string
  /** "fix": a tool the Butler already holds may settle it; "owner": it needs the owner's choice. A fix that does not settle it becomes an owner item. */
  next: "fix" | "owner"
  /**
   * What he looked at or tried for this finding, and what only the owner can give: taste, money or an approval. It goes to
   * the owner under the summary. A finding without one isn't the owner's to settle, so no digest carries it.
   */
  why?: string
  fix?: { tool: string; args: Record<string, unknown>; note: string }
  refs?: { service: "sonarr" | "radarr"; queueId: number }
  /** Changes when the finding's facts change; drives the "already told the owner" check. */
  fingerprint: string
  /**
   * Ledger keys of the films or episodes a stalled download is about. The next copy is a new download with its own line, so the owner
   * has heard this one when he has heard about everything in it.
   */
  about?: string[]
  alreadyReported: boolean
}

/** The whole house in household words: what a person asking "how is everything?" wants to hear, with no names of the programs behind it. */
export interface HousePicture {
  under_way: string[]
  waiting_on_owner: string[]
  coming_back_to: string[]
  off_on_purpose: string[]
  working_well: string[]
  also: string[]
}

export interface HouseSweepReport {
  checkedAt: string
  house: HousePicture
  scope: "live" | "replay"
  queue: Record<"sonarr" | "radarr", { total: number; stalled: number; importProblems: number } | { unavailable: string }>
  sources: Record<"sonarr" | "radarr" | "host" | "policy" | "grants", "ok" | string>
  host?: { array: string | null; arrayUsedPercent: number | null; parity: string | null; parityAgeDays: number | null; containers: number }
  /** His own version, and what newer releases change; absent when he can't tell, such as on a build that isn't a release. */
  butler?: ButlerVersion
  findings: Finding[]
  omitted: number
  fresh: string[]
  digest_due: boolean
  digest_draft: string
  guidance: string
}

export interface HouseSweepDeps {
  agentRoot: string
  sanctuary?: ToolContext["sanctuary"]
  fetch?: typeof fetch
  now?: () => number
  credentialsPath?: string
  /** A replay identity's sweep treats every finding as new and never touches the owner's "already told" ledger. */
  replay?: boolean
  /** The version that is running. */
  butlerVersion?: string
  /** Where the server says how his automatic updates go. */
  autoUpdateFile?: string
  /** Whose question this is; a watch he keeps for anyone else stays out of the picture. */
  askerFriendId?: string
}

type Dict = Record<string, unknown>
const dict = (value: unknown): Dict => (value && typeof value === "object" && !Array.isArray(value) ? value as Dict : {})
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
const text = (value: unknown): string => (typeof value === "string" ? value : "")
const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null)
const lower = (value: unknown): string => text(value).toLowerCase()
export const clip = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max - 3)}...` : value)
/** Names and messages come from outside (release titles, friend names): strip control characters, newlines and links before they can reach a digest. */
export const safe = (value: string): string => value.replace(/mailto:\S*/giu, "").replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu, "").replace(/\b[a-z][a-z0-9+.-]*:\/\/\S*/giu, "").replace(/[\u0000-\u001f\u007f-\u009f]+/gu, " ").replace(/\s+/gu, " ").trim()
const fingerprintOf = (id: string, detail: string): string => createHash("sha256").update(`${id}\0${detail}`).digest("hex").slice(0, 12)

// ---- bookkeeping -------------------------------------------------------------------------------------------------

export const houseSweepDir = (agentRoot: string): string => path.join(agentRoot, "state", "house-sweep")

function readJson(file: string): Dict {
  try { return dict(JSON.parse(fs.readFileSync(file, "utf8"))) } catch { return {} }
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  fs.renameSync(tmp, file)
}

export const progressPath = (agentRoot: string): string => path.join(houseSweepDir(agentRoot), "queue-progress.json")
export const ledgerPath = (agentRoot: string): string => path.join(houseSweepDir(agentRoot), "reported.json")

/**
 * The last sweep this process ran, per bundle and scope. The digest is built only from this: everything under
 * state/house-sweep/ is writable by the resident's uid, so those files are untrusted bookkeeping and never a source of
 * text for the owner.
 */
export type RememberedFinding = Pick<Finding, "id" | "fingerprint" | "summary" | "why" | "about">
const sweptAt = new Map<string, number>()
const lastSweeps = new Map<string, RememberedFinding[]>()
export const rememberSweep = (agentRoot: string, scope: "live" | "replay", findings: readonly RememberedFinding[], at = 0): void => { sweptAt.set(`${path.resolve(agentRoot)}\0${scope}`, at); lastSweeps.set(`${path.resolve(agentRoot)}\0${scope}`, findings.map(({ id, fingerprint, summary, why, about }) => ({ id, fingerprint, summary, why, about }))) }
export const recallSweep = (agentRoot: string, scope: "live" | "replay"): RememberedFinding[] | undefined => lastSweeps.get(`${path.resolve(agentRoot)}\0${scope}`)

// ---- the owner's choices -----------------------------------------------------------------------------------------

/**
 * When the only right copy of an episode is on the blocklist, media_fill_missing leaves it for the owner and writes ids
 * and counts here (media-mcp.mjs, saveChoices). The file is untrusted like the rest of the bundle's state: it
 * only says where to look, and every word of the finding is read back from Sonarr.
 */
interface BlockedChoice { seriesId: number; at: number; blocklistIds: number[]; seeders: number; fetched: number; episodeIds: number[] }
const ids = (value: unknown): number[] => list(value).filter((id): id is number => Number.isSafeInteger(id) && (id as number) > 0).slice(0, 100)
export function readBlockedChoices(agentRoot: string): BlockedChoice[] {
  return Object.entries(readJson(path.join(agentRoot, "state", "media", "blocklisted-choices.json"))).flatMap(([key, value]) => list(value).map(dict).flatMap((entry) => {
    const choice = { seriesId: Number(key), at: num(entry.at) ?? 0, blocklistIds: ids(entry.blocklist_ids), seeders: num(entry.seeders) ?? 0, fetched: num(entry.fetched) ?? 0, episodeIds: ids(entry.episode_ids) }
    return Number.isSafeInteger(choice.seriesId) && choice.seriesId > 0 && choice.at > 0 && choice.seeders > 0 && choice.blocklistIds.length > 0 && choice.episodeIds.length > 0 ? [choice] : []
  }))
}
/** A fill left the owner a choice after the last sweep, so that sweep's findings are not the whole story yet. */
export const choiceSinceSweep = (agentRoot: string, scope: "live" | "replay", nowMs: number): boolean => {
  const at = sweptAt.get(`${path.resolve(agentRoot)}\0${scope}`) ?? 0
  return at > 0 && readBlockedChoices(agentRoot).some((choice) => choice.at > at && choice.at <= nowMs)
}

/**
 * What the media tools found out about stuck downloads (media-mcp.mjs, saveStalls): which ones they measured as dead with no other
 * copy to take, and which dead ones they cleared. Untrusted like the choices above, so it holds ids only and every name is read back.
 */
interface ClearedDownload { at: number; service: "sonarr" | "radarr"; subjectId: number; queueId: number; episodeIds: number[] }
/** `hopeless` has the bytes each dead download had left; one that moved since then is alive after all. */
interface Stalls { hopeless: ReadonlyMap<string, number>; cleared: ClearedDownload[] }
function readStalls(agentRoot: string, nowMs: number): Stalls {
  const file = readJson(path.join(agentRoot, "state", "media", "stalls.json"))
  return {
    hopeless: new Map(Object.entries(dict(file.looks)).filter(([, look]) => dict(look).dead === true && dict(look).no_other_copy === true && num(dict(look).sizeleft) !== null).map(([key, look]) => [key, num(dict(look).sizeleft)!])),
    cleared: list(file.cleared).map(dict).flatMap((entry): ClearedDownload[] => {
      const at = num(entry.at) ?? 0
      const [subjectId] = ids([entry.service_id])
      const [queueId] = ids([entry.queue_id])
      if (subjectId === undefined || queueId === undefined || at > nowMs || nowMs - at > CLEARED_DAYS * DAY_MS) return []
      return [{ at, service: entry.kind === "movie" ? "radarr" : "sonarr", subjectId, queueId, episodeIds: ids(entry.episode_ids) }]
    }).sort((a, b) => a.at - b.at),
  }
}

export interface LedgerEntry { fingerprint: string; reportedAt: string; goneSince?: string }
/** The one rule for "the owner already heard this": the same finding, unchanged. Nothing re-raises it on a timer. */
export const alreadyTold = (entry: LedgerEntry | undefined, fingerprint: string): boolean => entry?.fingerprint === fingerprint
const ABOUT_STALL = "stuck"
export const ownerHeard = (ledger: Readonly<Record<string, LedgerEntry>>, finding: Pick<Finding, "id" | "fingerprint" | "about">): boolean =>
  alreadyTold(ledger[finding.id], finding.fingerprint) || (finding.about !== undefined && finding.about.length > 0 && finding.about.every((key) => alreadyTold(ledger[key], ABOUT_STALL)))
/** What the ledger keeps once the owner has been told. */
export const toldEntries = (finding: Pick<Finding, "id" | "fingerprint" | "about">, reportedAt: string): Record<string, LedgerEntry> =>
  Object.fromEntries([[finding.id, { fingerprint: finding.fingerprint, reportedAt }], ...(finding.about ?? []).map((key) => [key, { fingerprint: ABOUT_STALL, reportedAt }])])
export const readLedger = (agentRoot: string): Record<string, LedgerEntry> => dict(readJson(ledgerPath(agentRoot)).entries) as Record<string, LedgerEntry>
/** When the last live digest went out (ISO), or "" when none has. Kept beside the ledger so a retry or a second path cannot send two in a day. */
export const readLastDigestAt = (agentRoot: string): string => text(readJson(ledgerPath(agentRoot)).lastDigestAt)
export const writeLedger = (agentRoot: string, entries: Record<string, LedgerEntry>, lastDigestAt: string = readLastDigestAt(agentRoot)): void => writeJson(ledgerPath(agentRoot), { schemaVersion: 1, entries, ...(lastDigestAt ? { lastDigestAt } : {}) })
export const sameUtcDay = (a: string, b: string): boolean => a.length > 0 && a.slice(0, 10) === b.slice(0, 10)

// ---- Sonarr and Radarr -------------------------------------------------------------------------------------------

interface ArrCredentials { url: string; apiKey: string }

function readCredentials(file: string): Record<"sonarr" | "radarr", ArrCredentials | null> {
  const parsed = readJson(file)
  const pick = (name: string): ArrCredentials | null => {
    const entry = dict(parsed[name])
    return text(entry.url) && text(entry.apiKey) ? { url: text(entry.url).replace(/\/+$/u, ""), apiKey: text(entry.apiKey) } : null
  }
  return { sonarr: pick("sonarr"), radarr: pick("radarr") }
}

async function arrGet(service: string, creds: ArrCredentials, pathAndQuery: string, fetchImpl: typeof fetch): Promise<unknown> {
  const response = await fetchImpl(`${creds.url}/api/v3${pathAndQuery}`, { headers: { "X-Api-Key": creds.apiKey, Accept: "application/json" }, signal: AbortSignal.timeout(20_000) })
  if (!response.ok) throw new Error(`${service} answered HTTP ${response.status}`)
  return response.json()
}

const records = (payload: unknown): Dict[] => (Array.isArray(payload) ? payload : list(dict(payload).records)).map(dict)

/** The same notion of "stuck" the replay gate applies to a queue record: Sonarr flags it, or a partial download with no ETA has sat for hours. */
export function queueProblem(item: Dict, nowMs: number): string | null {
  const flagged = (value: unknown): boolean => ["warning", "error", "failed"].includes(lower(value))
  // An entry's title is only the release's or the file's name; the reason is in its messages.
  const entries = list(item.statusMessages).map(dict)
  const reasons = [...new Set(entries.flatMap((entry) => list(entry.messages).map(text)).filter(Boolean))]
  const messages = reasons.length > 0 ? [reasons.join("; ")] : entries.map((entry) => text(entry.title)).filter(Boolean)
  const errorMessage = text(item.errorMessage)
  if (flagged(item.trackedDownloadStatus) || flagged(item.status) || messages.length > 0) {
    return clip(errorMessage || messages[0] || `status ${text(item.trackedDownloadStatus) || text(item.status)}`, 140)
  }
  const size = num(item.size) ?? 0
  const left = num(item.sizeleft) ?? 0
  const noEta = item.timeleft === undefined || item.timeleft === null || item.timeleft === "00:00:00"
  const addedAt = Date.parse(text(item.added))
  if (size > 0 && left > 0 && noEta && Number.isFinite(addedAt) && nowMs - addedAt >= STALL_MIN_AGE_HOURS * HOUR_MS) return "partial download with no ETA"
  return null
}

/** A release someone pushed into Sonarr or Radarr from the machine itself, with no indexer behind it, is a test, not a download the house asked for. */
function isTestPush(grab: Dict): boolean {
  const data = dict(grab.data)
  if (data.releaseSource !== "ReleasePush" || text(data.indexer)) return false
  try { return /^(?:localhost|127(?:\.\d+){3}|\[::1\])$/u.test(new URL(text(data.downloadUrl)).hostname) } catch { return false }
}

/** The downloads that only such a push brought in: one the house grabbed as well is real. */
function testDownloadIds(grabsPayload: unknown): Set<string> {
  const grabs = records(grabsPayload).filter((grab) => grab.eventType === "grabbed" && lower(grab.downloadId))
  const real = new Set(grabs.filter((grab) => !isTestPush(grab)).map((grab) => lower(grab.downloadId)))
  return new Set(grabs.filter(isTestPush).map((grab) => lower(grab.downloadId)).filter((id) => !real.has(id)))
}

interface ArrSummary {
  queue: { total: number; stalled: number; importProblems: number }
  findings: Omit<Finding, "alreadyReported">[]
  /** One line per download that is moving. */
  moving: string[]
}

const nameOf = (service: "sonarr" | "radarr", item: Dict): string =>
  text(service === "sonarr" ? dict(item.series).title : dict(item.movie).title) || text(item.title) || "an unknown title"

const subjectOf = (service: "sonarr" | "radarr", item: Dict): number | null => num(service === "sonarr" ? item.seriesId : item.movieId)

/**
 * Whether a download that matches no show or film is one Sonarr or Radarr finished and then couldn't add, as when its film was taken out.
 * They also list everything else in the download client this way, such as downloads the owner added there himself, and those stay out.
 */
const leftBehind = (item: Dict): boolean => ["importblocked", "importfailed"].includes(lower(item.trackedDownloadState))

/** Past this many of those, one line covers them all: an app that shares its download category with others can't match any of theirs. */
const UNMATCHED_NAMED = 3

/** The media tools drop a sighting after 6 hours (PROGRESS_CONTINUITY_MS there), so one look a day would never confirm a dead download. */
const LOOK_AGAIN = "; a first look only starts its 30-minute measure, so look again 30 minutes to 6 hours later (await_condition)"

interface OnShelf { has: boolean; code: string; airs: number; releases: unknown[] }
const episodeCode = (episode: Dict): string => `S${String(num(episode.seasonNumber)).padStart(2, "0")}E${String(num(episode.episodeNumber)).padStart(2, "0")}`

function filmReleaseState(dates: unknown[], nowMs: number): "released" | "early" | "unknown" {
  const days = dates.map((date) => {
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}(?:T.*)?$/u.test(date)) return NaN
    const day = Date.parse(date.slice(0, 10))
    return Number.isFinite(day) && Number.isFinite(Date.parse(date)) && new Date(day).toISOString().slice(0, 10) === date.slice(0, 10) ? day : NaN
  })
  const today = Date.parse(new Date(nowMs).toISOString().slice(0, 10))
  if (days.some((day) => day <= today)) return "released"
  return days.length === 3 && days.every((day) => day > today) ? "early" : "unknown"
}

/**
 * Whether the library holds a copy of each finished download, by episode or film id, and which episode it is. Asked of the library, because a queue row
 * keeps the episode or film as it was when Sonarr or Radarr first saw the download, and Radarr's leaves hasFile out. One that can't be read is left out.
 */
async function copiesOnShelf(service: "sonarr" | "radarr", creds: ArrCredentials, queued: Dict[], fetchImpl: typeof fetch): Promise<Map<number | null, OnShelf>> {
  const ids = new Set(queued.filter((item) => (num(item.sizeleft) ?? 0) === 0).map((item) => num(service === "sonarr" ? item.seriesId : item.movieId)).filter((id) => id !== null))
  const read = await Promise.allSettled([...ids].map((id) => arrGet(service, creds, service === "sonarr" ? `/episode?seriesId=${id}` : `/movie/${id}`, fetchImpl)))
  const found = read.flatMap((answer) => (answer.status === "rejected" ? [] : service === "sonarr" ? records(answer.value) : [dict(answer.value)]))
  return new Map(found.filter((one) => typeof one.hasFile === "boolean").map((one) => [num(one.id), { has: one.hasFile === true, code: episodeCode(one), airs: Date.parse(text(one.airDateUtc)), releases: [one.inCinemas, one.digitalRelease, one.physicalRelease] }]))
}

/** "unread" is one that a failed read kept from being settled. */
type Sample = "fake" | "unproven" | "undated" | "unread"
/** One download, or one row that Sonarr gives no download for. */
const downloadOf = (row: Dict): string => lower(row.downloadId) || `row:${num(row.id)}`
const isSample = (reason: unknown): boolean => lower(typeof reason === "string" ? reason : dict(reason).reason).trim() === "sample"

/** BESIDE_A_SAMPLE in media-mcp.mjs: the files a sample may have beside it. Any other could be the episode or film, packed. */
const BESIDE_A_SAMPLE = /\.(srt|ass|ssa|sub|idx|sup|vtt|smi|nfo|txt|jpe?g|png|gif|bmp|webp|url|html?|sfv|md5|nzb|srr)$/iu
const BESIDE_MAX_BYTES = 50 * 1024 * 1024
const EPISODE_MIN_BYTES = 5 * 1024 * 1024
const FOLDERS_MAX = 20
/** FAKE_RELEASE_FILE in media-mcp.mjs. */
const FAKE_KIND = /\.(exe|scr|bat|msi|cmd|com|vbs|ps1|lnk|zip)$/iu

/**
 * Whether a finished download holds more than the videos Sonarr listed, harmless extras and files of a known fake kind, such as an
 * episode still packed in .rar files. Null when that can't be told: Sonarr answers for a folder it can't open as if it were empty,
 * so an empty one counts as unread, and each listed video has to be seen there.
 */
async function holdsMore(service: "sonarr" | "radarr", creds: ArrCredentials, outputPath: string, videos: Dict[], fetchImpl: typeof fetch): Promise<boolean | null> {
  if (!outputPath) return null
  const unseen = new Set(videos.map((video) => text(video.path)))
  if (unseen.size === 1 && unseen.has(outputPath)) return false
  let bytes = 0
  let unknownBytes = 0
  let unread = false
  const folders = [outputPath]
  for (let i = 0; i < folders.length; i += 1) {
    if (i === FOLDERS_MAX) return null
    const inside = dict(await arrGet(service, creds, `/filesystem?path=${encodeURIComponent(`${folders[i]!.replace(/\/+$/u, "")}/`)}&includeFiles=true`, fetchImpl))
    const directories = list(inside.directories).map((folder) => text(dict(folder).path)).filter(Boolean)
    const files = list(inside.files).map(dict)
    if (directories.length === 0 && files.length === 0) unread = true
    folders.push(...directories)
    for (const file of files) {
      const where = text(file.path)
      if (unseen.delete(where) || (service === "sonarr" && FAKE_KIND.test(where))) continue
      if (BESIDE_A_SAMPLE.test(where)) bytes += Number(file.size)
      else if (service === "radarr") return true
      else unknownBytes += Number(file.size)
    }
  }
  if (!(bytes <= BESIDE_MAX_BYTES && unknownBytes < EPISODE_MIN_BYTES)) return true
  return unread || unseen.size > 0 ? null : false
}

/**
 * The finished downloads refused as a sample that aren't known to have aired or been released, each with whether it is proven a fake.
 * Real copies do come out early, so it is one only when every video is a sample and nothing else could be the episode or film.
 * media-mcp.mjs applies the same rule before it clears one.
 */
async function unairedSamples(service: "sonarr" | "radarr", creds: ArrCredentials, queued: Dict[], onShelf: ReadonlyMap<number | null, OnShelf>, nowMs: number, fetchImpl: typeof fetch): Promise<Map<string, Sample>> {
  const downloads = new Map<string, Dict[]>()
  for (const row of queued) downloads.set(downloadOf(row), [...(downloads.get(downloadOf(row)) ?? []), row])
  const found = await Promise.all([...downloads].map(async ([id, rows]): Promise<[string, Sample] | null> => {
    if (!rows.some((row) => list(row.statusMessages).map(dict).some((entry) => list(entry.messages).some(isSample))) || rows.some((row) => num(row.sizeleft)! > 0)) return null
    const own = rows.map((row) => onShelf.get(num(service === "sonarr" ? row.episodeId : row.movieId)))
    const states = own.map((one) => one && (service === "sonarr" ? one.airs <= nowMs ? "released" : one.airs > nowMs ? "early" : "unknown" : filmReleaseState(one.releases, nowMs)))
    if (states.includes("released")) return null
    if (rows.some((row) => num(service === "sonarr" ? row.episodeId : row.movieId) === null) || states.includes("unknown")) return [id, "undated"]
    if (own.includes(undefined)) return [id, "unread"]
    if (!text(rows[0]!.downloadId)) return [id, "unproven"]
    try {
      const videos = records(await arrGet(service, creds, `/manualimport?downloadId=${encodeURIComponent(text(rows[0]!.downloadId))}&filterExistingFiles=false`, fetchImpl))
      if (videos.length > 0 && !videos.every((video) => list(video.rejections).some(isSample))) return null
      return [id, videos.length > 0 && await holdsMore(service, creds, text(rows[0]!.outputPath), videos, fetchImpl) === false ? "fake" : "unproven"]
    } catch { return [id, "unread"] }
  }))
  return new Map(found.filter((one) => one !== null))
}

/** The episodes a refused download's line names before it only counts them. */
const EPISODES_NAMED = 5

/**
 * What the shelf holds of one refused download, whose rows are one film, one episode, or each episode of a pack. The words are empty
 * when it isn't known. A pack also gives the episodes with no other copy, so that he is told again when those change.
 */
function shelfOf(rows: Dict[], service: "sonarr" | "radarr", onShelf: ReadonlyMap<number | null, OnShelf>): { words: string; missing: string } {
  const known = rows.map((row) => onShelf.get(num(service === "sonarr" ? row.episodeId : row.movieId)))
  const missing = known.flatMap((one) => (one && !one.has ? [one.code] : [])).sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
  if (missing.length === 0) return { words: known.includes(undefined) ? "" : rows.length > 1 ? ", and a copy of every episode is already there" : ", and a copy is already there", missing: "" }
  if (rows.length === 1) return { words: ", and no other copy is there", missing: "" }
  const more = missing.length - EPISODES_NAMED
  return { words: `, and no other copy is there of ${missing.slice(0, EPISODES_NAMED).join(", ")}${more > 0 ? ` and ${more} more` : ""}`, missing: `:${missing.join()}` }
}

/** What of a proven fake's episodes, which are all known, can be watched now from another copy, and what stays wanted. */
function watchable(rows: Dict[], onShelf: ReadonlyMap<number | null, OnShelf>): string {
  const known = rows.map((row) => onShelf.get(num(row.episodeId))!)
  const codes = (has: boolean): string => known.filter((one) => one.has === has).map((one) => one.code).sort((a, b) => a.localeCompare(b, "en", { numeric: true })).join(", ")
  return [[codes(true), "already there to watch"], [codes(false), "still wanted"]].filter(([which]) => which).map(([which, how]) => `${how}: ${which}`).join("; ")
}

/** How long a sample that couldn't be read stays his to look at again before it is a question for the owner. */
const SAMPLE_ASK_AFTER_HOURS = 12

function summarizeArr(service: "sonarr" | "radarr", queuePayload: unknown, missingPayload: unknown, historyPayload: unknown, grabsPayload: unknown, chosenEpisodes: ReadonlySet<number>, onShelf: ReadonlyMap<number | null, OnShelf>, samples: ReadonlyMap<string, Sample>, nowMs: number, progress: Dict, nextProgress: Dict, ledger: Record<string, LedgerEntry>, stalls: Stalls): ArrSummary {
  const items = records(queuePayload)
  const findings: ArrSummary["findings"] = []
  const moving: string[] = []
  let stalled = 0
  let importProblems = 0
  const inFlight = new Set<number>()
  const grabs = records(grabsPayload).filter((grab) => grab.eventType === "grabbed")
  const testDownloads = testDownloadIds(grabsPayload)
  const toldDownloads = new Set<string>()
  const clearedCopies = (subjectId: number | null, episodeId: number | null): ClearedDownload[] => stalls.cleared.filter((one) =>
    one.service === service && one.subjectId === subjectId && (service === "radarr" || (episodeId !== null && one.episodeIds.includes(episodeId))))
  const aboutOf = (itemIds: (number | null)[]): string[] => itemIds.filter((id) => id !== null).map((id) => `downloads:${service}:${service === "sonarr" ? "episode" : "film"}-${id}`)
  const unmatched: { id: string; refs: { service: "sonarr" | "radarr"; queueId: number }; release: string; problem: string | null }[] = []
  for (const item of items) {
    const queueId = num(item.id)
    if (queueId === null) continue
    const subjectId = subjectOf(service, item)
    // An extra on its way says nothing about the show's missing episodes.
    if (subjectId !== null && item.seasonNumber !== EXTRAS_SEASON) inFlight.add(subjectId)
    const key = `${service}:${queueId}`
    const left = num(item.sizeleft) ?? 0
    const previous = dict(progress[key])
    const since = previous.sizeleft === left && Number.isFinite(Date.parse(text(previous.since))) ? text(previous.since) : new Date(nowMs).toISOString()
    nextProgress[key] = { sizeleft: left, since }
    const frozen = left > 0 && nowMs - Date.parse(since) >= STALL_MIN_AGE_HOURS * HOUR_MS
    const problem = queueProblem(item, nowMs) ?? (frozen ? `no progress for ${Math.floor((nowMs - Date.parse(since)) / HOUR_MS)}h` : null)
    const importState = lower(item.trackedDownloadState)
    const size = num(item.size) ?? 0
    // With nothing left to fetch, whatever is wrong is about adding it to the library: another copy wouldn't settle that.
    const importBlocked = importState === "importfailed" || importState === "importblocked" || (problem !== null && size > 0 && left === 0)
    const percent = size > 0 ? Math.round(((size - left) / size) * 100) : 0
    const name = nameOf(service, item)
    if (problem === null && !importBlocked) { moving.push(`${name}, ${percent}% downloaded`); continue }
    if (importBlocked) importProblems += 1
    else stalled += 1
    // Sonarr gives a season pack one row for each episode, and the owner has one download to settle.
    const download = lower(item.downloadId)
    if (toldDownloads.has(download)) continue
    if (download) toldDownloads.add(download)
    const rows = download ? items.filter((row) => num(row.id) !== null && lower(row.downloadId) === download) : [item]
    // Sonarr doesn't keep its rows in one order, so the lowest id is the one that stays the same between sweeps.
    const firstId = Math.min(...rows.map((row) => num(row.id)!))
    const release = clip(text(item.title), 80)
    const refs = { service, queueId: firstId }
    const extra = rows.every((row) => row.seasonNumber === EXTRAS_SEASON)
    const called = extra ? `an extra for ${name}` : name
    if (importBlocked) {
      const id = `imports:${service}:${firstId}`
      if (subjectId === null) {
        unmatched.push({ id, refs, release, problem })
        continue
      }
      const shelf = shelfOf(rows, service, onShelf)
      const sample = samples.get(downloadOf(item))
      const refused = `${called} is downloaded but could not be added to the library${shelf.words} (${release})${problem ? `: ${problem}` : ""}`
      if (service === "radarr" && sample) {
        if (sample === "fake") {
          findings.push({ id, area: "imports", severity: "info", next: "fix", refs, summary: `a download of ${called} that isn't released yet holds only a sample, so it's a fake (${release})`, fingerprint: fingerprintOf(id, "unreleased-sample"), fix: { tool: "media_queue", args: { kind: "movie", service_id: subjectId }, note: "clears and blocklists the fake and starts no search. Never add it by hand, and ask nobody about it" } })
        } else {
          findings.push({ id, area: "imports", severity: "warn", next: "owner", refs, summary: refused, fingerprint: fingerprintOf(id, "maybe-sample"), why: "Radarr took it for a sample, but I can't prove it is a fake. Whether to keep it or drop it is your choice." })
        }
        continue
      }
      if (sample === "fake") {
        findings.push({ id, area: "imports", severity: "info", next: "fix", refs, summary: `a download of ${called} that hasn't aired yet holds only a sample, so it's a fake (${release})`, fingerprint: fingerprintOf(id, "unaired-sample"), fix: { tool: "media_queue", args: { kind: "series", service_id: subjectId }, note: `clears and blocklists the fake and starts no search; ${watchable(rows, onShelf)}. Never add it by hand, and ask nobody about it` } })
        continue
      }
      if (sample) {
        // A read that failed often works by the next sweep, and then most of these are plain fakes. So he looks again before he
        // asks, and however the reads fail after that, it stays the one question.
        const heldKey = `${service}:sample:${firstId}`
        const heldSince = Number.isFinite(Date.parse(text(dict(progress[heldKey]).since))) ? text(dict(progress[heldKey]).since) : new Date(nowMs).toISOString()
        nextProgress[heldKey] = { since: heldSince }
        if (sample === "unread" && nowMs - Date.parse(heldSince) < SAMPLE_ASK_AFTER_HOURS * HOUR_MS && !alreadyTold(ledger[id], fingerprintOf(id, "maybe-sample"))) {
          findings.push({ id, area: "imports", severity: "info", next: "fix", refs, summary: `${refused}. It may be a fake, and what would settle that couldn't be read`, fingerprint: fingerprintOf(id, "sample-unread"), fix: { tool: "media_queue", args: { kind: "series", service_id: subjectId }, note: "looks again, and clears it if it's proven a fake. If it still can't be read, leave it for the next sweep. Never add it by hand, and ask nobody about it yet" } })
          continue
        }
        findings.push({ id, area: "imports", severity: "warn", next: "owner", refs, summary: refused, fingerprint: fingerprintOf(id, "maybe-sample"),
          why: `${sample === "unproven" ? "It hasn't aired yet, and Sonarr took what it could read of the download for a sample. It may be a fake or the real episode still packed" : sample === "undated" ? "Sonarr took it for a sample, and has no air date for it, so I don't know whether it has aired yet" : "Sonarr took it for a sample, and I couldn't read enough to tell whether it's a fake"}. Whether to keep it or drop it is your choice.` })
        continue
      }
      findings.push({ id, area: "imports", severity: "warn", next: "owner", refs, summary: refused, fingerprint: fingerprintOf(id, `${importState}${shelf.missing}`), why: shelf.words.endsWith("already there") ? "Adding it was refused because of the copy that is there, or a fault in this one. Which to keep is your choice." : service === "sonarr" && text(item.downloadId) ? "It was refused. I can try to add it by hand anyway, or leave it out: that is your choice." : "It was refused, and I can't add it by hand. Whether to add it yourself or drop it is your choice." })
      continue
    }
    // Nobody waits for an extra, so one is cleared once it is given up on and says nothing before. Sonarr's new search is for
    // the whole show, so it would fetch other extras.
    if (extra && nowMs - Date.parse(since) <= STALL_FIX_DAYS * DAY_MS) continue
    // A film, or a show stalled past STALL_FIX_DAYS, is blocklisted and searched again; the tool keeps any download it cannot measure as dead.
    const fix = service === "radarr" || nowMs - Date.parse(since) > STALL_FIX_DAYS * DAY_MS ? { tool: "media_blocklist_stalled", args: { kind: service === "sonarr" ? "series" : "movie", service_id: subjectId, queue_ids: [firstId], ...(extra ? { research: false } : {}) }, note: `blocklists the dead release and ${extra ? "doesn't search again" : "searches again"}; never pass go_ahead${LOOK_AGAIN}` }
      : { tool: "media_fill_missing", args: { service_id: subjectId }, note: `keeps the partial download; replaces it only when a seeded alternative is grabbed${LOOK_AGAIN}` }
    const wantedIds = service === "sonarr" ? rows.map((row) => num(row.episodeId)) : [subjectId]
    const cleared = Math.max(...wantedIds.map((one) => clearedCopies(subjectId, one).length))
    const id = `downloads:${service}:${firstId}`
    const heldKey = `${service}:stall:${firstId}`
    const heldSince = Number.isFinite(Date.parse(text(dict(progress[heldKey]).since))) ? text(dict(progress[heldKey]).since) : new Date(nowMs).toISOString()
    nextProgress[heldKey] = { since: heldSince }
    const heldHours = (nowMs - Date.parse(heldSince)) / HOUR_MS
    // Until one of these is true it is still his to settle, and the owner has nothing to decide.
    const deadAt = stalls.hopeless.get(`${service === "sonarr" ? "series" : "movie"}:${text(item.downloadId) || `row:${firstId}`}`.toUpperCase())
    const why = cleared >= KEEPS_FAILING ? `I already cleared ${cleared} copies that stopped the same way, and this one stopped too. Whether I keep trying or leave it out is your choice.`
      : deadAt !== undefined && deadAt - left < STALL_FLOOR_BYTES ? "I measured it and it has stopped, and I found no other copy I can take. Whether I keep waiting for it or throw it away is your choice."
      : heldHours >= STALL_ASK_AFTER_HOURS ? `I've been looking at it for ${Math.round(heldHours / 24)} days and couldn't settle it myself. Whether I keep waiting for it or throw it away is your choice.`
      : undefined
    findings.push({
      id, area: "downloads", severity: "warn", refs, next: "fix", fix, fingerprint: fingerprintOf(id, "stuck"), about: aboutOf(wantedIds), ...(why ? { why } : {}),
      summary: `the download of ${called} is stuck at ${percent}% (${release}): ${problem}`,
    })
  }
  const [app, kind] = service === "sonarr" ? ["Sonarr", "show"] : ["Radarr", "film"]
  if (unmatched.length <= UNMATCHED_NAMED) {
    for (const { id, refs, release, problem } of unmatched) findings.push({ id, area: "imports", severity: "warn", next: "owner", refs, summary: `${release} is downloaded, but ${app} can't match it to a ${kind} it has, so it can't be added to the library${problem ? `: ${problem}` : ""}`, fingerprint: fingerprintOf(id, "unmatched"), why: `${app} found no ${kind} of yours that it fits, and I don't guess. Only you know what it is and whether you want it.` })
  } else {
    const id = `imports:${service}:unmatched`
    const named = unmatched.slice(0, UNMATCHED_NAMED).map((one) => one.release).join(", ")
    findings.push({ id, area: "imports", severity: "warn", next: "owner", refs: unmatched[0]!.refs, summary: `${unmatched.length} finished downloads can't be added to the library, because ${app} can't match them to a ${kind} it has: ${named} and ${unmatched.length - UNMATCHED_NAMED} more`, fingerprint: fingerprintOf(id, unmatched.map((one) => one.id).sort().join()), why: `${app} found no ${kind} of yours that they fit, and I don't guess. Only you know what they are and whether you want them.` })
  }

  // Dead downloads he cleared, with nothing in their place since. What he cleared lately is still being looked for, so it isn't told at all.
  const queuedEpisodes = new Set(items.map((item) => num(item.episodeId)))
  const clearedWanted = new Set<number>()
  for (const entry of stalls.cleared) {
    if (entry.service !== service) continue
    const open = records(missingPayload).filter((row) => row.monitored !== false && !clearedWanted.has(num(row.id)!) && (service === "radarr"
      ? num(row.id) === entry.subjectId && row.isAvailable !== false && !inFlight.has(entry.subjectId)
      : row.seriesId === entry.subjectId && entry.episodeIds.includes(num(row.id)!) && row.seasonNumber !== EXTRAS_SEASON && !queuedEpisodes.has(num(row.id)) && !chosenEpisodes.has(num(row.id)!)))
    for (const row of open) clearedWanted.add(num(row.id)!)
    const wanted = open.filter((row) => clearedCopies(entry.subjectId, num(row.id)).every((one) => nowMs - one.at >= CLEARED_ASK_AFTER_HOURS * HOUR_MS))
    if (wanted.length === 0) continue
    const wantedIds = wanted.map((row) => num(row.id)!)
    // No two of these are about the same film or episode, so the lowest one names it.
    const id = `downloads:${service}:cleared:${Math.min(...wantedIds)}`
    const title = clip(text(service === "sonarr" ? dict(wanted[0]!.series).title : wanted[0]!.title) || "an unknown title", 80)
    const called = service === "sonarr" ? `${title} ${episodeCode(wanted[0]!)}${wanted.length > 1 ? ` and ${wanted.length - 1} more` : ""}` : title
    findings.push({
      id, area: "downloads", severity: "warn", next: "fix", fingerprint: fingerprintOf(id, wantedIds.sort((x, y) => x - y).join()), about: aboutOf(wantedIds),
      summary: `the download of ${called} stopped for good, and no other copy has come since`,
      why: "I cleared it once it was measured as dead, and searched again. Whether I keep looking or leave it out is your choice.",
      fix: service === "sonarr"
        ? { tool: "media_fill_missing", args: { service_id: entry.subjectId }, note: "looks for another release" }
        : { tool: "media_search_now", args: { kind: "movie", service_id: entry.subjectId }, note: "looks for another release" },
    })
  }

  // Monitored but missing, and not already on its way. A missing extra is nothing to tell the owner, and media_fill_missing
  // doesn't look for extras either.
  const cutoff = nowMs - MISSING_GRACE_DAYS * DAY_MS
  const missingBySubject = new Map<number, { name: string; count: number; oldest: number }>()
  for (const row of records(missingPayload)) {
    if (service === "radarr" ? row.isAvailable === false : row.seasonNumber === EXTRAS_SEASON) continue
    const subjectId = service === "sonarr" ? num(row.seriesId) : num(row.id)
    const stamp = Date.parse(text(service === "sonarr" ? row.airDateUtc : row.added))
    if (subjectId === null || inFlight.has(subjectId) || clearedWanted.has(num(row.id) ?? 0) || row.monitored === false || !Number.isFinite(stamp) || stamp > cutoff) continue
    const name = (service === "sonarr" ? text(dict(row.series).title) : text(row.title)) || "an unknown title"
    const seen = missingBySubject.get(subjectId)
    missingBySubject.set(subjectId, { name, count: (seen?.count ?? 0) + 1, oldest: Math.min(seen?.oldest ?? stamp, stamp) })
  }
  // Failed downloads Sonarr or Radarr recorded recently (the queue row is gone, the episode or movie may still be missing).
  const wantedFilms = new Set(records(missingPayload).filter((row) => row.monitored !== false && row.isAvailable !== false).map((row) => num(row.id)))
  const filmsOffered = new Set<number>()
  const lastGrab = new Map<number, number>()
  const grabTimes = new Map<string, number[]>()
  for (const grab of grabs) {
    const itemId = num(service === "sonarr" ? grab.episodeId : grab.movieId)
    if (itemId === null || isTestPush(grab)) continue
    const at = Date.parse(text(grab.date)) || 0
    lastGrab.set(itemId, Math.max(lastGrab.get(itemId) ?? 0, at))
    const key = `${lower(grab.downloadId)}:${itemId}`
    grabTimes.set(key, [...(grabTimes.get(key) ?? []), at])
  }
  for (const event of records(historyPayload)) {
    const when = Date.parse(text(event.date))
    const eventId = num(event.id)
    if (eventId === null || !Number.isFinite(when) || nowMs - when > FAILED_HISTORY_DAYS * DAY_MS) continue
    const subjectId = num(service === "sonarr" ? event.seriesId : event.movieId)
    if (subjectId !== null && inFlight.has(subjectId)) continue
    if (testDownloads.has(lower(event.downloadId)) || dict(event.episode).seasonNumber === EXTRAS_SEASON) continue
    // Before an episode airs there is no real copy to look for, and a fake he cleared is recorded here as a failure.
    if (Date.parse(text(dict(event.episode).airDateUtc)) > nowMs) continue
    // Another grab came after this one's own, so it was replaced: a stalled download is failed just after its replacement
    // is grabbed, so the failure's own time would not show that. While the replacement sat in the queue the failure was
    // only hidden, and it came back as news once the queue emptied. How the later grab went is what counts, and it has its
    // own event if it failed too.
    const itemId = num(service === "sonarr" ? event.episodeId : event.movieId)
    // The same download can be grabbed again after it failed, so its own grab is the last one before the failure; none in
    // the history read here means it is older than all of it.
    const ownGrab = lower(event.downloadId) ? Math.max(0, ...(grabTimes.get(`${lower(event.downloadId)}:${itemId}`) ?? []).filter((at) => at <= when)) : when
    if (itemId !== null && (lastGrab.get(itemId) ?? 0) > ownGrab) continue
    // The owner's choice for this episode says more than "a download failed", and that line's fix has already run.
    if (service === "sonarr" && itemId !== null && chosenEpisodes.has(itemId)) continue
    if (itemId !== null && clearedWanted.has(itemId)) continue
    // A film is searched for once, and only while Radarr still wants it: a search would fetch another copy of one already here.
    if (service === "radarr" && subjectId !== null) {
      if (!wantedFilms.has(subjectId) || missingBySubject.has(subjectId) || filmsOffered.has(subjectId)) continue
      filmsOffered.add(subjectId)
    }
    const id = `downloads:${service}:failed:${eventId}`
    findings.push({
      id, area: "downloads", severity: "warn", next: subjectId === null ? "owner" : "fix",
      summary: `a download failed: ${clip(text(event.sourceTitle), 90)}`,
      fingerprint: fingerprintOf(id, "failed"),
      ...(subjectId === null ? {} : { fix: service === "sonarr"
        ? { tool: "media_fill_missing", args: { service_id: subjectId }, note: "looks for another release" }
        : { tool: "media_search_now", args: { kind: "movie", service_id: subjectId }, note: "looks for another release" } }),
    })
  }

  for (const [subjectId, entry] of [...missingBySubject].sort((a, b) => a[1].oldest - b[1].oldest)) {
    const id = `missing:${service}:${subjectId}`
    const series = service === "sonarr"
    const days = Math.floor((nowMs - entry.oldest) / DAY_MS)
    // Whether he still wants it is a new question once it has been missing this long, so what he heard before that doesn't
    // count as told.
    const askFrom = entry.oldest + STALE_MISSING_DAYS * DAY_MS
    const ask = nowMs > askFrom
    const told = ledger[id]
    findings.push({
      id, area: "missing", severity: "info", next: "fix",
      summary: series ? `${entry.name}: ${entry.count} monitored episode${entry.count === 1 ? "" : "s"} missing, the oldest aired ${days} days ago${days > STALE_MISSING_DAYS ? ". If it is no longer wanted, I can stop monitoring those episodes" : ""}` : `${entry.name}: monitored movie still missing after ${days} days`,
      fingerprint: !ask ? fingerprintOf(id, "missing") : told && Date.parse(told.reportedAt) > askFrom ? told.fingerprint : fingerprintOf(id, "still-wanted"),
      ...(ask ? { why: `No copy is on its way. Only you know whether you still want ${series ? "them" : "it"}.` } : {}),
      fix: series
        ? { tool: "media_fill_missing", args: { service_id: subjectId }, note: "searches, grabs a seeded release, imports what finished" }
        : { tool: "media_search_now", args: { kind: "movie", service_id: subjectId }, note: "triggers a Radarr search" },
    })
  }
  return { queue: { total: items.length, stalled, importProblems }, findings, moving }
}

/** The seeded copies only the owner can allow, one finding per copy, in Sonarr's own words, and the episodes they are for. */
async function blockedChoiceFindings(agentRoot: string, creds: ArrCredentials, queuePayload: unknown, nowMs: number, fetchImpl: typeof fetch): Promise<{ findings: Omit<Finding, "alreadyReported">[]; episodes: Set<number> }> {
  const taken = new Set(records(queuePayload).map((item) => num(item.episodeId)))
  const findings: Omit<Finding, "alreadyReported">[] = []
  const chosen = new Set<number>()
  const open = readBlockedChoices(agentRoot).filter((choice) => choice.at <= nowMs && nowMs - choice.at <= CHOICE_MAX_AGE_DAYS * DAY_MS)
  for (const seriesId of new Set(open.map((choice) => choice.seriesId))) {
    const blocklist = records(await arrGet("sonarr", creds, `/blocklist?seriesIds=${seriesId}&page=1&pageSize=1000`, fetchImpl))
    const episodes = records(await arrGet("sonarr", creds, `/episode?seriesId=${seriesId}&includeSeries=true`, fetchImpl))
    for (const choice of open.filter((one) => one.seriesId === seriesId).sort((a, b) => b.episodeIds.length - a.episodeIds.length || b.seeders - a.seeders)) {
      const wanted = episodes.filter((episode) => choice.episodeIds.includes(num(episode.id) ?? 0) && episode.seriesId === seriesId && episode.monitored === true && episode.hasFile !== true && !taken.has(num(episode.id)))
      const entry = blocklist.find((row) => choice.blocklistIds.includes(num(row.id) ?? 0) && row.seriesId === seriesId)
      if (wanted.length === 0 || !entry) continue
      // The copy with the most episodes speaks for them, then the best seeded: a second copy of the same ones is not a
      // second question, and seeders trading places between looks does not change which episodes are asked about together.
      for (const episode of wanted) { taken.add(num(episode.id)); chosen.add(num(episode.id)!) }
      const pad = (value: unknown): string => String(num(value) ?? 0).padStart(2, "0")
      // Told once, whichever copy is best that day; told again when it covers other episodes, or when another copy of them was
      // ruled out since, as when the one the owner allowed failed too.
      const id = `choice:sonarr:${seriesId}:${Math.min(...wanted.map((episode) => num(episode.id)!))}`
      const ruledOut = Math.max(...blocklist.filter((row) => row === entry || list(row.episodeIds).some((one) => wanted.some((episode) => episode.id === one))).map((row) => num(row.id) ?? 0))
      const name = clip(text(dict(wanted[0]!.series).title) || "A show", 50)
      const times = choice.fetched === 1 ? "once" : choice.fetched === 2 ? "twice" : `${choice.fetched} times`
      const line = (copy: string): string => `${name} S${pad(wanted[0]!.seasonNumber)}E${pad(wanted[0]!.episodeNumber)}${wanted.length > 1 ? ` and ${wanted.length - 1} more` : ""}: the only right copy ${choice.fetched > 0 ? `was fetched ${times} before and isn't on the shelf` : "is one that was ruled out before"}, ${copy} (${choice.seeders} seeder${choice.seeders === 1 ? "" : "s"}). Want me to try it again?`
      findings.push({
        id, area: "missing", severity: "warn", next: "owner",
        // The copy's name gives way first, so the question at the end is never cut off.
        summary: line(clip(safe(text(entry.sourceTitle)), Math.min(80, SUMMARY_MAX - line("").length))),
        fingerprint: fingerprintOf(id, `${wanted.map((episode) => num(episode.id)).join(",")}:${ruledOut}`),
        why: "I found no other copy that fits, and I don't fetch a ruled-out one again unless you allow it.",
      })
    }
  }
  return { findings, episodes: chosen }
}

/**
 * The shows with files under another number than their names say (media-mcp.mjs, saveNumbering), and the episodes those files hold, which
 * aren't missing. Untrusted like the choices above: a file counts only while Sonarr still has it under the same episodes, so once it
 * is put right or gone, the episodes are missing like any other.
 */
async function numberingFindings(agentRoot: string, creds: ArrCredentials, fetchImpl: typeof fetch): Promise<{ findings: Omit<Finding, "alreadyReported">[]; held: Set<number> }> {
  const findings: Omit<Finding, "alreadyReported">[] = []
  const held = new Set<number>()
  for (const [key, value] of Object.entries(dict(readJson(path.join(agentRoot, "state", "media", "shelf-numbering.json")).series))) {
    const seriesId = Number(key)
    const noted = list(dict(value).files).map(dict).map((file) => ({ id: num(file.file_id), episodeIds: ids(file.episode_ids), namedIds: ids(file.named_ids) })).filter((file) => file.id !== null && file.episodeIds.length > 0)
    if (!Number.isSafeInteger(seriesId) || seriesId <= 0 || noted.length === 0) continue
    const episodes = records(await arrGet("sonarr", creds, `/episode?seriesId=${seriesId}&includeSeries=true`, fetchImpl))
    const files = noted.filter((file) => file.episodeIds.every((id) => episodes.some((episode) => episode.id === id && episode.episodeFileId === file.id)))
    if (files.length === 0) continue
    for (const file of files) for (const id of file.namedIds) if (!file.episodeIds.includes(id)) held.add(id)
    const id = `missing:sonarr:${seriesId}:numbering`
    const name = clip(text(dict(episodes[0]!.series).title) || "A show", 60)
    findings.push({
      id, area: "missing", severity: "warn", next: "owner",
      summary: `${name}: ${files.length} ${files.length === 1 ? "file is" : "files are"} on the shelf under another episode's number. Want to see which, and what would put that right?`,
      fingerprint: fingerprintOf(id, files.map((file) => file.id!).sort((a, b) => a - b).join()),
      why: "I don't fetch what those files already hold. Changing their numbers is your choice, and media_episode_numbering shows it first.",
    })
  }
  return { findings, held }
}

/** The size limits the owner has set for Sonarr, oldest first, from the media tool's audit file. */
function sizeLimitsSet(agentRoot: string): Dict[] {
  let lines: string[] = []
  try { lines = fs.readFileSync(path.join(agentRoot, "state", "media", "quality-profile-audit.ndjson"), "utf8").split("\n") } catch { /* no limit was ever set */ }
  return lines.flatMap((line) => { try { return [dict(JSON.parse(line))] } catch { return [] } })
    .filter((line) => line.action === "set_size_limit" && line.kind === "series" && line.planned)
}

/** Packs Sonarr picked itself that average over the owner's size limit, which it can't weigh per episode. */
function packsOverLimit(agentRoot: string, grabsPayload: unknown, historyPayload: unknown, nowMs: number): Omit<Finding, "alreadyReported">[] {
  const limits = sizeLimitsSet(agentRoot)
  const failed = new Set(records(historyPayload).map((event) => lower(event.downloadId)))
  const packs = new Map<string, Dict[]>()
  for (const grab of records(grabsPayload)) {
    const download = lower(grab.downloadId)
    // A copy somebody picked is their choice, and its history may hold only the episodes they wanted from the pack.
    if (grab.eventType !== "grabbed" || !download || failed.has(download) || /^(?:InteractiveSearch|ReleasePush)$/u.test(text(dict(grab.data).releaseSource)) || nowMs - Date.parse(text(grab.date)) > FAILED_HISTORY_DAYS * DAY_MS) continue
    packs.set(download, [...(packs.get(download) ?? []), grab])
  }
  return [...packs].flatMap(([download, rows]) => {
    const grab = rows[0]!
    const episodes = new Set(rows.map((row) => num(row.episodeId))).size
    const resolution = num(dict(dict(grab.quality).quality).resolution)
    const set = limits.filter((line) => line.resolution === resolution)
    const limit = num(set.at(-1)?.max_gb)
    const then = num(set.filter((line) => Date.parse(text(line.at)) <= Date.parse(text(grab.date))).at(-1)?.max_gb)
    const each = Number(dict(grab.data).size) / 1e9 / episodes
    // Over the limit there was when it was picked, and over today's.
    if (episodes < 2 || !limit || !then || !(each > Math.max(limit, then))) return []
    const id = `downloads:sonarr:pack:${download}`
    return [{
      id, area: "downloads", severity: "info", next: "owner", fingerprint: fingerprintOf(id, "over-limit"),
      why: "I compared it with the limit you set. Only you can say whether the size matters here.",
      summary: `Sonarr took a pack of ${episodes} episodes at about ${each.toFixed(2)} GB each, over your ${limit} GB limit for ${resolution}p: ${clip(text(grab.sourceTitle), 90)}. Want me to look for a smaller copy?`,
    } satisfies Omit<Finding, "alreadyReported">]
  })
}

/**
 * A release brings an audio rule that is on up to date by itself (media-mcp.mjs, updateAudioRule) and notes here what it
 * still waits for. Only the reason, the risk and a count are read from the file; the words are ours.
 */
function audioRuleBehind(agentRoot: string, nowMs: number): Omit<Finding, "alreadyReported">[] {
  const note = readJson(path.join(agentRoot, "state", "media", "audio-rule-update.json"))
  const risky = note.risky === true
  // Without a reason it only keeps the order of Unmanic's steps, for a rule that is off.
  const off = note.reason === "off"
  if (!text(note.reason) || !(nowMs - Date.parse(text(note.since)) > (risky || off ? HOUR_MS : AUDIO_RULE_GRACE_DAYS * DAY_MS))) return []
  const id = "audio-rule:update"
  if (off) return [{
    id, area: "downloads", severity: "warn", next: "owner", fingerprint: fingerprintOf(id, "off"),
    why: "Trying again hasn't worked so far, and restarting Unmanic needs your approval.",
    summary: "You turned the audio rule off, but Unmanic hasn't taken that yet, so it may still remove other languages from new films and shows. I keep trying; Unmanic may need a restart.",
  }]
  const reason = note.reason === "busy" || note.reason === "unread" ? note.reason : "failed"
  const waiting = num(note.waiting)
  const why = {
    busy: `Unmanic still had files on their way through${waiting === null ? "" : ` (${waiting})`}`,
    unread: "I can't read the rule in Unmanic",
    failed: "Unmanic didn't take the update",
  }[reason]
  const ask = risky ? "Turning off a rule you set is your decision."
    : reason === "busy" ? undefined
    : "Trying again hasn't worked so far, and restarting Unmanic needs your approval."
  return [{
    ...(ask ? { why: ask } : {}),
    id, area: "downloads", severity: risky || reason !== "busy" ? "warn" : "info", next: "owner", fingerprint: fingerprintOf(id, risky ? "risky" : reason),
    summary: risky
      ? `Your audio rule still runs an old version that can delete a film's main audio for good. I couldn't replace it yet: ${why}. I keep trying. Shall I turn the rule off for now?`
      : `Your audio rule isn't up to date, so new films and shows may not follow its latest version: ${why}. I keep trying.`,
  }]
}

// ---- his own releases --------------------------------------------------------------------------------------------

/** Made by scripts/release-list.mjs with each release. */
const RELEASES_URL = "https://github.com/ourostack/butler/releases/latest/download/releases.json"
/** Without "https://", which `safe` strips; Telegram still makes it a link. */
const HOW_TO_UPDATE = "github.com/ourostack/butler#updates"
const CHANGES_LISTED = 20
const RELEASE_FINDING = "butler:release"

export interface ButlerVersion { running: string; newest: string; changes: string[]; more_changes: number; how_to_update: string; /** What the server last saw and did about updating him, while automatic updates are on. */ automatic_updates?: string[] }

/** Orders releases: 0.2.0-alpha.9 before 0.2.0-alpha.10 before 0.2.0. Null for anything else. */
function releaseOrder(version: string): number[] | null {
  const parts = /^v?(\d+)\.(\d+)\.(\d+)(?:-alpha\.(\d+))?$/u.exec(version)
  return parts ? [Number(parts[1]), Number(parts[2]), Number(parts[3]), parts[4] === undefined ? Infinity : Number(parts[4])] : null
}
const newerThan = (a: number[], b: number[]): boolean => {
  const at = a.findIndex((part, i) => part !== b[i])
  return at >= 0 && a[at]! > b[at]!
}

/**
 * What changed for the owner between the version that is running and the newest release: the titles of the merged pull
 * requests, which are written for him. Null when it can't be told: no answer, or this isn't a released build.
 */
async function newerReleases(running: string, fetchImpl: typeof fetch): Promise<{ version: ButlerVersion; news: string; oldestMissedAt: number } | null> {
  const mine = releaseOrder(running)
  if (!mine || mine[3] === 0) return null
  try {
    const response = await fetchImpl(RELEASES_URL, { signal: AbortSignal.timeout(10_000) })
    if (!response.ok) return null
    const releases = list(await response.json()).map(dict).flatMap((release) => {
      const version = text(release.version)
      const order = releaseOrder(version)
      return order ? [{ version, order, at: Date.parse(text(release.at)), changes: list(release.changes).map(text).map(safe).filter(Boolean) }] : []
    })
    if (releases.length === 0) return null
    const missed = releases.filter(({ order, changes }) => newerThan(order, mine) && changes.length > 0)
    const changes = missed.flatMap((release) => release.changes)
    return {
      version: { running, newest: releases[0]!.version, changes: changes.slice(0, CHANGES_LISTED), more_changes: Math.max(0, changes.length - CHANGES_LISTED), how_to_update: HOW_TO_UPDATE },
      news: missed[0]?.version ?? "",
      oldestMissedAt: Math.min(...missed.map(({ at }) => at)),
    }
  } catch { return null }
}

/**
 * One line, at most once every REMIND_DAYS: within that time a still newer release keeps the fingerprint the owner was
 * told, so it isn't news yet. A release he was told about is never repeated.
 */
function newButlerFinding(found: Awaited<ReturnType<typeof newerReleases>>, told: LedgerEntry | undefined, nowMs: number): Omit<Finding, "alreadyReported">[] {
  if (!found || found.version.changes.length === 0 || nowMs - found.oldestMissedAt < RELEASE_GRACE_DAYS * DAY_MS) return []
  const { changes, more_changes } = found.version
  const others = changes.length + more_changes - 1
  const line = (title: string): string => `There's a newer version of me. Its latest change: "${title}"${others > 0 ? `, and ${others} more (ask me)` : ""}. How to update: ${HOW_TO_UPDATE}`
  const recently = told !== undefined && nowMs - Date.parse(told.reportedAt) < REMIND_DAYS * DAY_MS
  return [{
    id: RELEASE_FINDING, area: "butler", severity: "info", next: "owner",
    // The title is cut, never the way to update behind it.
    summary: line(clip(changes[0]!, SUMMARY_MAX - line("").length)),
    fingerprint: recently ? told.fingerprint : fingerprintOf(RELEASE_FINDING, found.news),
    why: "I can't install it myself. Whether and when to update is your choice.",
  }]
}

// ---- automatic updates -------------------------------------------------------------------------------------------

/** Root's updater on the server writes this (deploy/unraid/auto-update.mjs); he can only read it. */
const autoUpdateFile = (agentRoot: string): string => path.join("/etc/ouro/trust", path.basename(agentRoot, ".ouro"), "auto-update.json")
const OWN_UPDATE_FINDING = "butler:own-update"
const UPDATES_ITSELF = "I move to newer versions by myself, once each has been tried. Automatic updates are on; the owner can switch them off"

/** What the updater keeps, or null when it is off, or hasn't looked for a day: then newer versions are the owner's to install, as without it. */
function automaticUpdates(file: string, nowMs: number): Dict | null {
  const kept = readJson(file)
  return kept.on === true && nowMs - Date.parse(text(kept.lookedAt)) < DAY_MS ? kept : null
}

/** Tells once that updates fail here, and once more when none has worked for days. The updater goes on trying by itself. */
function ownUpdateFinding(kept: Dict, running: string, newerOut: boolean, nowMs: number): Omit<Finding, "alreadyReported">[] {
  const behind = dict(kept.behind)
  // The updater hears of an update by hand only at its next look. And it may be waiting for something that keeps it from looking at all.
  const since = behind.on === running ? text(behind.since) : newerOut ? text(kept.waitingSince) : ""
  if (!since) return []
  const finding = (kind: string, severity: FindingSeverity, summary: string, why: string) => [{ id: OWN_UPDATE_FINDING, area: "butler" as const, severity, next: "owner" as const, summary, fingerprint: fingerprintOf(OWN_UPDATE_FINDING, `${kind}:${since}`), why: safe(clip(why, 600)) }]
  const failures = list(kept.failed).map(dict)
  if (nowMs - Date.parse(since) >= RELEASE_GRACE_DAYS * DAY_MS) {
    return finding("stuck", "warn", `I'm still on ${running}: newer versions are out, but none of my automatic updates has worked since ${since.slice(0, 10)}`, `${failures.length ? `Tried and put back: ${failures.map((one) => text(one.version)).join(", ")}.` : `The last look said: ${text(dict(list(kept.log).at(-1)).said)}`} I keep trying. To update me by hand: ${HOW_TO_UPDATE}`)
  }
  // One the server had to tell the owner about, because I wasn't running, isn't told again.
  const failed = failures.filter((one) => one.told !== true).at(-1)
  return failed ? finding("failed", "info", `I tried to update myself to ${text(failed.version)}, but it didn't work, so I'm still on ${running}`, "The server put me back as I was. I skip that version and try the next one, so you don't have to do anything. Ask me if you want the details.") : []
}

// ---- the host, the policy and the grants -------------------------------------------------------------------------

function okData(result: unknown): Dict | null {
  const value = dict(result)
  return value.ok === true ? dict(value.data) : null
}

type HostSummary = NonNullable<HouseSweepReport["host"]>
const START_WHY = "The sweep only looks. Starting it needs your approval."
const DOWN_THOUGH_ALLOWED_WHY = "You already let me restart it, and it's still down. Only you can say whether it should stay off."
const INERT_WHY = "Only you can take it away or make them active again."
interface HostPicture { running: number; offOnPurpose: string[]; disksRead: boolean; storageRead: boolean }

async function sweepHost(sanctuary: NonNullable<HouseSweepDeps["sanctuary"]>, policyStates: Record<string, Dict> | null, grants: Record<string, { expiresAt?: unknown }>, nowMs: number, findings: Omit<Finding, "alreadyReported">[]): Promise<{ summary: HostSummary; picture: HostPicture; problem: string | null }> {
  const [containersResult, storageResult, disksResult] = await Promise.all([sanctuary.listContainers(), sanctuary.getStorage(), sanctuary.getDisks()])
  const containers = okData(containersResult)
  const storage = okData(storageResult)
  const disks = okData(disksResult)
  const unavailable = [containers ? "" : "containers", storage ? "" : "storage", disks ? "" : "disks"].filter(Boolean)
  const summary: HostSummary = { array: null, arrayUsedPercent: null, parity: null, parityAgeDays: null, containers: 0 }
  const picture: HostPicture = { running: 0, offOnPurpose: [], disksRead: disks !== null, storageRead: storage !== null }

  for (const container of list(containers?.containers).map(dict)) {
    summary.containers += 1
    const name = text(container.name)
    const state = text(container.state)
    const desired = policyStates ? dict(policyStates[`container:${name}`]) : {}
    const expires = Date.parse(text(desired.expiresAt))
    const value = Object.keys(desired).length > 0 && !(Number.isFinite(expires) && expires <= nowMs) ? lower(desired.value) : ""
    const wantedOn = ["on", "always_on", "expected_on"].includes(value)
    const wantedOff = /^(?:off|disabled|paused|intentionally_off|intentionally_paused)$/u.test(value)
    const running = state === "running"
    if (running) picture.running += 1
    else if (wantedOff) picture.offOnPurpose.push(name)
    const id = `containers:${name}`
    const startWhy = Date.parse(text(grants[`unraid.restart:${name}`]?.expiresAt)) > nowMs ? DOWN_THOUGH_ALLOWED_WHY : START_WHY
    if (wantedOn && !running) findings.push({ id, area: "containers", severity: "critical", next: "owner", summary: `${name} should be on but is ${state}`, fingerprint: fingerprintOf(id, `down:${state}`), why: startWhy })
    else if (wantedOff && running) findings.push({ id, area: "containers", severity: "warn", next: "owner", summary: `${name} should be off but is running`, fingerprint: fingerprintOf(id, "up"), why: "You said it should be off. Only you can say whether that changed or it should be stopped." })
    else if (!value && container.autostart === true && !running) findings.push({ id, area: "containers", severity: "warn", next: "owner", summary: `${name} starts with the server but is ${state}`, fingerprint: fingerprintOf(id, `down:${state}`), why: startWhy })
  }

  const arrayInfo = dict(storage?.array)
  summary.array = text(arrayInfo.state) || null
  summary.arrayUsedPercent = num(arrayInfo.usedPercent)
  const capacity = (id: string, label: string, percent: number | null, runningOut = false, pace = ""): void => {
    if (percent === null || (percent < FULL_PERCENT && !runningOut)) return
    findings.push({ id, area: "disk", severity: percent >= CRITICAL_CAPACITY_PERCENT ? "critical" : "warn", next: "owner", summary: `${label} is ${percent}% full${pace}`, fingerprint: fingerprintOf(id, percent >= CRITICAL_CAPACITY_PERCENT ? "critical" : "full"), why: "I don't delete anything to make room. What can go, or whether to buy more space, is your choice." })
  }
  const growth = dict(storage?.growth)
  const monthsLeft = num(growth.monthsLeft)
  capacity("disk:array:capacity", "the array", summary.arrayUsedPercent,
    monthsLeft !== null && monthsLeft < MIN_MONTHS_LEFT && Number(growth.days) >= MIN_GROWTH_DAYS, monthsLeft === null ? "" : `: ${text(growth.summary)}`)
  for (const share of list(storage?.shares).map(dict)) capacity(`disk:share:${text(share.name)}:capacity`, `share ${text(share.name)}`, num(share.usedPercent))
  if (storage && summary.array && summary.array.toUpperCase() !== "STARTED") findings.push({ id: "disk:array:state", area: "disk", severity: "critical", next: "owner", summary: `the array is ${summary.array}`, fingerprint: fingerprintOf("disk:array:state", summary.array), why: "I only read its state. Starting it needs your approval." })

  for (const disk of list(disks?.disks).map(dict)) {
    const id = `disk:${text(disk.id)}`
    if (disk.smart === "failed") findings.push({ id: `${id}:smart`, area: "disk", severity: "critical", next: "owner", summary: `${text(disk.name)} reports a failed SMART status`, fingerprint: fingerprintOf(`${id}:smart`, "failed"), why: "The disk itself reports this. Whether and when to buy a new one is your choice." })
    const temperature = num(disk.temperatureC)
    if (temperature !== null && temperature >= TEMPERATURE_C) findings.push({ id: `${id}:temperature`, area: "disk", severity: "warn", next: "owner", summary: `${text(disk.name)} is ${temperature}C`, fingerprint: fingerprintOf(`${id}:temperature`, "hot"), why: "I can only read its temperature. Cooling it needs someone at the server." })
  }
  const parity = dict(disks?.parity)
  summary.parity = text(parity.result) || null
  const ageHours = num(parity.ageHours)
  summary.parityAgeDays = ageHours === null ? null : Math.floor(ageHours / 24)
  if (disks) {
    const result = summary.parity
    if (result === "failed") findings.push({ id: "parity:result", area: "parity", severity: "critical", next: "owner", summary: `the last parity check failed (${num(parity.errors) ?? "unknown"} errors)`, fingerprint: fingerprintOf("parity:result", "failed"), why: "I only read the result. Checking again or repairing needs your approval." })
    else if (result !== "in_progress" && (summary.parityAgeDays === null || summary.parityAgeDays >= PARITY_MAX_AGE_DAYS)) findings.push({ id: "parity:age", area: "parity", severity: "warn", next: "owner", summary: summary.parityAgeDays === null ? "parity check age is unknown" : `the last parity check was ${summary.parityAgeDays} days ago`, fingerprint: fingerprintOf("parity:age", summary.parityAgeDays === null ? "unknown" : "old"), why: "I only read when it last ran. Starting a check needs your approval." })
  }
  return { summary, picture, problem: unavailable.length > 0 ? `${unavailable.join(", ")} unreadable` : null }
}

async function sweepGrants(agentRoot: string, policy: ReturnType<typeof readStewardPolicy> | null, nowMs: number, findings: Omit<Finding, "alreadyReported">[]): Promise<string> {
  const expiry = (id: string, label: string, expiresAt: unknown): void => {
    const at = Date.parse(text(expiresAt))
    if (!Number.isFinite(at) || at - nowMs > GRANT_WARNING_DAYS * DAY_MS) return
    const days = Math.floor((at - nowMs) / DAY_MS)
    findings.push({ id, area: "grants", severity: at <= nowMs ? "warn" : "info", next: "owner", summary: at <= nowMs ? `${label} expired` : `${label} expires in ${days} days`, fingerprint: fingerprintOf(id, at <= nowMs ? "expired" : "soon"), why: "Only you can renew it or let it go." })
  }
  for (const [key, grant] of Object.entries(policy?.routineActionGrants ?? {})) expiry(`grants:routine:${key}`, `the standing permission ${key}`, grant.expiresAt)
  for (const [key, entry] of Object.entries(policy?.desiredStates ?? {})) expiry(`grants:desired:${key}`, `the standing expectation ${key}`, entry.expiresAt)
  try {
    const friends = await new FileFriendStore(path.join(agentRoot, "friends")).listAll()
    const escalation = readEscalationGrants(agentRoot)
    // Delegated-command authority is the operator's trusted grant, so that is what is warned about; the old record field grants nothing.
    const delegated = viewDelegatedCommandGrants(agentRoot).grants
    const active = (friend: { trustLevel?: string; admissionState?: string }): boolean => friend.trustLevel === "family" && friend.admissionState === "active"
    for (const friend of friends) {
      const delegation = delegated[friend.id]
      if (delegation) {
        expiry(`grants:delegation:${friend.id}`, `${friend.name}'s delegation grant`, delegation.expiresAt)
        if (!active(friend)) findings.push({ id: `grants:delegation:${friend.id}:inert`, area: "grants", severity: "info", next: "owner", summary: `${friend.name} holds a delegation grant but is no longer an active family friend, so it does nothing`, fingerprint: fingerprintOf(`grants:delegation:${friend.id}:inert`, "inert"), why: INERT_WHY })
      }
      const held = escalation[friend.id]
      if (held) {
        expiry(`grants:escalation:${friend.id}`, `${friend.name}'s escalation grant`, (held as { expiresAt?: unknown }).expiresAt)
        if (!active(friend)) findings.push({ id: `grants:escalation:${friend.id}:inert`, area: "grants", severity: "info", next: "owner", summary: `${friend.name} holds an escalation grant but is no longer an active family friend, so reports cannot reach them`, fingerprint: fingerprintOf(`grants:escalation:${friend.id}:inert`, "inert"), why: INERT_WHY })
      }
    }
    return "ok"
  } catch (error) {
    return `friends unreadable: ${error instanceof Error ? error.message : String(error)}`
  }
}

// ---- the whole house, in household words ---------------------------------------------------------------------------

const SOURCE_WORDS: Record<keyof HouseSweepReport["sources"], string> = {
  sonarr: "TV downloads", radarr: "movie downloads", host: "the server's apps and disks", policy: "what should be on or off", grants: "who may do what",
}

/** How many approval cards still wait for a tap. The store is his own; one that can't be read is an unanswered question, not zero. */
function approvalsWaiting(agentRoot: string, nowMs: number): number | null {
  const file = path.join(agentRoot, "state", "approvals", "approvals.sqlite")
  if (!fs.existsSync(file)) return 0
  try {
    const database = openDatabase(file, { readonly: true })
    try {
      const rows = database.prepare("SELECT record_json FROM approval_actions WHERE state = 'proposed'").all() as { record_json: string }[]
      return rows.filter((row) => Date.parse(text(dict(JSON.parse(row.record_json)).expiresAt)) > nowMs).length
    } finally { database.close() }
  } catch { return null }
}

/** What he watches and will come back to on his own: the owner's watches and his own, never one he keeps for someone else. */
function watches(agentRoot: string, askerFriendId: string | undefined): string[] {
  const dir = path.join(agentRoot, "awaiting")
  let names: string[]
  try { names = fs.readdirSync(dir).filter((name) => name.endsWith(".md") && name !== "house-care-sweep.md").sort() } catch { return [] }
  return names.flatMap((name) => {
    try {
      const file = path.join(dir, name)
      const watch = parseAwaitFile(fs.readFileSync(file, "utf8"), file)
      if (watch.status !== "pending" || !watch.condition || (watch.filed_for_friend_id && watch.filed_for_friend_id !== askerFriendId)) return []
      const when = watch.wake_at ? ` (next look ${watch.wake_at})` : watch.cadence ? ` (a look every ${watch.cadence})` : ""
      return [`${watch.condition}${when}`]
    } catch { return [] }
  })
}

const capped = (lines: string[]): string[] => {
  const all = [...new Set(lines.map((line) => clip(safe(line), 220)))]
  return all.length > LIST_CAP ? [...all.slice(0, LIST_CAP), `and ${all.length - LIST_CAP} more`] : all
}

function housePicture(input: { agentRoot: string; askerFriendId?: string; nowMs: number; queue: HouseSweepReport["queue"]; moving: string[]; host?: HostSummary; picture?: HostPicture; findings: readonly Finding[] }): HousePicture {
  const { host, picture, findings } = input
  const clear = (area: FindingArea): boolean => !findings.some((finding) => finding.area === area)
  const well: string[] = []
  for (const service of ["sonarr", "radarr"] as const) {
    const state = input.queue[service]
    if ("total" in state && state.stalled === 0 && state.importProblems === 0) well.push(`${SOURCE_WORDS[service]}: nothing stuck`)
  }
  if (picture && picture.running > 0 && clear("containers")) well.push(`${picture.running} apps are running, and nothing that should be on is off`)
  if (picture?.disksRead && picture.storageRead && clear("disk")) well.push(`the disks are healthy${host?.arrayUsedPercent != null ? ` and ${host.arrayUsedPercent}% full` : ""}`)
  if (picture?.disksRead && (host?.parity === "success" || host?.parity === "completed") && host.parityAgeDays !== null && clear("parity")) well.push(`the last disk check ${host.parity === "success" ? "passed" : "finished"}${host.parityAgeDays === 0 ? " today" : ` ${host.parityAgeDays} day${host.parityAgeDays === 1 ? "" : "s"} ago`}`)
  const cards = approvalsWaiting(input.agentRoot, input.nowMs)
  const cardLine = cards === null ? ["I could not check for approval cards"] : cards > 0 ? [`${cards} approval card${cards === 1 ? "" : "s"} in the chat`] : []
  return {
    under_way: capped(input.moving),
    waiting_on_owner: capped([...cardLine, ...findings.filter((finding) => finding.next === "owner" && finding.why && finding.area !== "sweep").map((finding) => finding.summary)]),
    coming_back_to: capped(watches(input.agentRoot, input.askerFriendId)),
    off_on_purpose: capped(picture?.offOnPurpose ?? []),
    working_well: well,
    also: capped(findings.filter((finding) => finding.next !== "owner" || !finding.why || finding.area === "sweep").map((finding) => finding.summary)),
  }
}

// ---- the sweep ---------------------------------------------------------------------------------------------------

const SEVERITY_ORDER: Record<FindingSeverity, number> = { critical: 0, warn: 1, info: 2 }

/** The sweep sources a ledger id depends on. */
function sourcesFor(id: string): (keyof HouseSweepReport["sources"])[] {
  const [area, second] = id.split(":")
  if (area === "downloads" || area === "imports" || area === "missing" || area === "choice") return second === "radarr" ? ["radarr"] : ["sonarr"]
  if (area === "containers") return ["host", "policy"]
  if (area === "disk" || area === "parity") return ["host"]
  if (area === "grants") return ["grants", "policy"]
  return []
}

export async function runHouseSweep(deps: HouseSweepDeps): Promise<HouseSweepReport> {
  const now = deps.now ?? Date.now
  const nowMs = now()
  const fetchImpl = deps.fetch ?? fetch
  const scope: "live" | "replay" = deps.replay ? "replay" : "live"
  const findings: Omit<Finding, "alreadyReported">[] = []
  const toldBefore = deps.replay ? {} : readLedger(deps.agentRoot)
  const sources: HouseSweepReport["sources"] = { sonarr: "ok", radarr: "ok", host: "ok", policy: "ok", grants: "ok" }
  const queue: HouseSweepReport["queue"] = { sonarr: { unavailable: "not read" }, radarr: { unavailable: "not read" } }
  const unavailable = (source: keyof HouseSweepReport["sources"], reason: string): void => {
    sources[source] = reason
    findings.push({ id: `sweep:${source}`, area: "sweep", severity: "warn", next: "owner", summary: `I could not check ${SOURCE_WORDS[source]} this time`, fingerprint: fingerprintOf(`sweep:${source}`, "unavailable"), why: "I tried to read it and couldn't. If it stays that way, its setup needs you." })
  }

  // Read beside the house, so a slow answer holds nothing up. A replay asks about the house while a release is being tried,
  // so whether an even newer one is out isn't its business.
  const running = deps.butlerVersion ?? butlerPackageVersion()
  const releasesRead = deps.replay ? null : newerReleases(running, fetchImpl)
  const credentials = readCredentials(deps.credentialsPath ?? path.join(deps.agentRoot, "mcp", "media-credentials.json"))
  const progress = dict(readJson(progressPath(deps.agentRoot)).items)
  const nextProgress: Dict = {}
  const moving: string[] = []
  const stalls = readStalls(deps.agentRoot, nowMs)
  for (const service of ["sonarr", "radarr"] as const) {
    const creds = credentials[service]
    if (!creds) { queue[service] = { unavailable: "no credentials" }; unavailable(service, "no credentials in the media credential file"); continue }
    try {
      const sonarr = service === "sonarr"
      const [allQueued, missingPayload, historyPayload, grabsPayload] = await Promise.all([
        arrGet(service, creds, sonarr ? "/queue?pageSize=1000&includeSeries=true&includeUnknownSeriesItems=true" : "/queue?pageSize=1000&includeMovie=true&includeUnknownMovieItems=true", fetchImpl),
        arrGet(service, creds, sonarr ? "/wanted/missing?pageSize=500&monitored=true&includeSeries=true&sortKey=airDateUtc&sortDirection=ascending" : "/wanted/missing?pageSize=500&monitored=true", fetchImpl),
        arrGet(service, creds, `/history?pageSize=50&eventType=4&sortKey=date&sortDirection=descending${sonarr ? "&includeEpisode=true" : ""}`, fetchImpl),
        arrGet(service, creds, `/history/since?date=${encodeURIComponent(new Date(nowMs - GRAB_HISTORY_DAYS * DAY_MS).toISOString())}&eventType=1`, fetchImpl),
      ])
      const tests = testDownloadIds(grabsPayload)
      const queuePayload = records(allQueued).filter((item) => !tests.has(lower(item.downloadId)) && (subjectOf(service, item) !== null || leftBehind(item)))
      const choices = sonarr ? await blockedChoiceFindings(deps.agentRoot, creds, queuePayload, nowMs, fetchImpl) : { findings: [], episodes: new Set<number>() }
      const numbering = sonarr ? await numberingFindings(deps.agentRoot, creds, fetchImpl) : { findings: [], held: new Set<number>() }
      const notHeld = (payload: unknown, key: string): Dict[] => records(payload).filter((row) => !numbering.held.has(num(row[key]) ?? 0))
      const onShelf = await copiesOnShelf(service, creds, queuePayload, fetchImpl)
      const samples = await unairedSamples(service, creds, queuePayload, onShelf, nowMs, fetchImpl)
      const summary = summarizeArr(service, queuePayload, notHeld(missingPayload, "id"), notHeld(historyPayload, "episodeId"), grabsPayload, choices.episodes, onShelf, samples, nowMs, progress, nextProgress, toldBefore, stalls)
      queue[service] = summary.queue
      findings.push(...choices.findings, ...numbering.findings, ...summary.findings, ...(sonarr ? packsOverLimit(deps.agentRoot, grabsPayload, historyPayload, nowMs) : []))
      moving.push(...summary.moving)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      queue[service] = { unavailable: clip(reason, 120) }
      unavailable(service, reason)
    }
  }
  // A source that could not be read keeps its last known progress, so one bad morning does not reset every stall clock.
  for (const service of ["sonarr", "radarr"] as const) {
    if ("unavailable" in queue[service]) for (const [key, value] of Object.entries(progress)) if (key.startsWith(`${service}:`)) nextProgress[key] = value
  }
  writeJson(progressPath(deps.agentRoot), { schemaVersion: 1, items: nextProgress })

  let policy: ReturnType<typeof readStewardPolicy> | null = null
  try { policy = readStewardPolicy(deps.agentRoot) } catch (error) { unavailable("policy", error instanceof Error ? error.message : String(error)) }

  let host: HouseSweepReport["host"]
  let picture: HostPicture | undefined
  if (!deps.sanctuary) unavailable("host", "the Unraid read runtime is not attached to this turn")
  else {
    try {
      const swept = await sweepHost(deps.sanctuary, policy ? policy.desiredStates as unknown as Record<string, Dict> : null, policy?.routineActionGrants ?? {}, nowMs, findings)
      host = swept.summary
      picture = swept.picture
      if (swept.problem) unavailable("host", swept.problem)
    } catch (error) {
      unavailable("host", error instanceof Error ? error.message : String(error))
    }
  }
  findings.push(...audioRuleBehind(deps.agentRoot, nowMs))
  const grantsStatus = await sweepGrants(deps.agentRoot, policy, nowMs, findings)
  if (grantsStatus !== "ok") unavailable("grants", grantsStatus)

  const releases = await releasesRead
  // What the owner has already been told. A replay sweep reads and writes none of it. Read again here, because a digest
  // sent while the house was being read has added to it, and it's written back below.
  const ledger = deps.replay ? {} : readLedger(deps.agentRoot)
  const updates = deps.replay ? null : automaticUpdates(deps.autoUpdateFile ?? autoUpdateFile(deps.agentRoot), nowMs)
  findings.push(...(updates ? ownUpdateFinding(updates, running, (releases?.version.changes.length ?? 0) > 0, nowMs) : newButlerFinding(releases, ledger[RELEASE_FINDING], nowMs)))
  const ordered = findings
    .map((finding): Finding => ({ ...finding, summary: clip(safe(finding.summary), SUMMARY_MAX), alreadyReported: ownerHeard(ledger, finding) }))
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.id.localeCompare(b.id))
  if (!deps.replay) {
    // A finding gone for REMIND_DAYS in a row is forgotten, so it is told again if it comes back after that.
    // A brief disappearance (or an unreadable source) keeps the entry, so a flickering finding never returns as "new".
    const present = new Set(ordered.flatMap((finding) => [finding.id, ...(finding.about ?? [])]))
    const kept = Object.fromEntries(Object.entries(ledger).flatMap(([id, told]): [string, LedgerEntry][] => {
      // What he was told about a release is never forgotten: he would hear it again after a week without GitHub.
      if (present.has(id) || id === RELEASE_FINDING) return [[id, { fingerprint: told.fingerprint, reportedAt: told.reportedAt }]]
      if (sourcesFor(id).some((source) => sources[source] !== "ok")) return [[id, told]]
      const goneSince = told.goneSince ?? new Date(nowMs).toISOString()
      return nowMs - Date.parse(goneSince) < REMIND_DAYS * DAY_MS ? [[id, { ...told, goneSince }]] : []
    }))
    if (JSON.stringify(kept) !== JSON.stringify(ledger)) writeLedger(deps.agentRoot, kept)
  }

  const sentToday = !deps.replay && sameUtcDay(readLastDigestAt(deps.agentRoot), new Date(nowMs).toISOString())
  const fresh = ordered.filter((finding) => finding.why && !finding.alreadyReported)
  // What the owner has to hear is never crowded out by what he doesn't.
  const shownIds = new Set([...fresh, ...ordered.filter((finding) => !fresh.includes(finding))].slice(0, LIST_CAP * 3).map((finding) => finding.id))
  const shown = ordered.filter((finding) => shownIds.has(finding.id))
  const report: HouseSweepReport = {
    checkedAt: new Date(nowMs).toISOString(),
    house: housePicture({ agentRoot: deps.agentRoot, askerFriendId: deps.askerFriendId, nowMs, queue, moving, host, picture, findings: ordered }),
    scope,
    queue,
    sources,
    ...(host ? { host } : {}),
    ...(releases ? { butler: { ...releases.version, ...(updates ? { how_to_update: UPDATES_ITSELF, automatic_updates: list(updates.log).slice(-5).map(dict).map(({ at, last, said }) => safe(`${text(last) || text(at)}: ${text(said)}`)) } : {}) } } : {}),
    findings: shown.map(({ about: _about, ...finding }) => finding),
    omitted: ordered.length - shown.length,
    fresh: fresh.filter((finding) => shownIds.has(finding.id)).map((finding) => finding.id),
    digest_due: fresh.length > 0 && !sentToday,
    digest_draft: draftDigest(fresh.filter((finding) => shownIds.has(finding.id))),
    guidance: `${sentToday ? "A digest already went out today, so none is due. " : ""}Try every finding with a fix first, never with owner_words (a fix keeps any download it cannot confirm dead). What is still unsettled and has a why goes in ONE short digest with house_digest_send using the ids in fresh; a finding without a why has nothing for the owner to decide, so keep trying it and leave it out. After any fix ran, call house_sweep once more and take the ids from that: a fix can settle a finding, or leave a copy only the owner can allow (its id starts with choice:). If digest_due is false, say nothing to the owner. A finding already told stays out until it changes. Never remove a download or delete anything yourself.`,
  }
  rememberSweep(deps.agentRoot, scope, shown, nowMs)
  emitNervesEvent({ component: "repertoire", event: "repertoire.house_sweep_run", message: "house sweep gathered", meta: { scope, findings: ordered.length, fresh: fresh.length, digestDue: report.digest_due } })
  return report
}

/** A finding as the owner reads it: what it is, and under it what was looked at and what only he can give. */
export const ownerLine = ({ summary, why }: Pick<Finding, "summary" | "why">): string => [summary, why].filter(Boolean).join("\n  ")

export function draftDigest(findings: readonly Pick<Finding, "summary" | "why">[]): string {
  if (findings.length === 0) return ""
  return findings.slice(0, LIST_CAP).map((finding) => `- ${ownerLine(finding)}`).join("\n") + (findings.length > LIST_CAP ? `\n- and ${findings.length - LIST_CAP} more` : "")
}
