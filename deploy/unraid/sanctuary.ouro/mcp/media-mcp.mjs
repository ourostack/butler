#!/usr/bin/env node
// Sanctuary media MCP server — the Butler's media surface.
//
// Design authority: the Butler's own tool-surface spec (Telegram msgs 1700-1713, 2026-09-19).
// Two hard constraints it set, enforced here:
//   1. Anything deterministic lives in the tool, not in the agent's reasoning.
//   2. No "call A, parse it, build B" — every return payload carries the cross-reference
//      fields needed to answer the obvious follow-up without a second call.
//
// Protocol: JSON-RPC 2.0 over stdio, newline framed, MCP 2024-11-05.

import { AsyncLocalStorage } from "node:async_hooks"
import { execFile } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { createHash, randomUUID } from "node:crypto"
import { crc32 } from "node:zlib"

// Where this server's files live inside the bundle it ships in (this file is <bundle>/mcp/media-mcp.mjs).
// Derived from the script's own location, so a bundle mounted as sanctuary.ouro or butler.ouro finds its own files.
export function bundleMediaPaths(moduleUrl) {
  const bundleRoot = dirname(dirname(fileURLToPath(moduleUrl)))
  return {
    bundleRoot,
    credentials: join(bundleRoot, "mcp", "media-credentials.json"),
    progress: join(bundleRoot, "state", "media", "download-progress.json"),
    qualityAudit: join(bundleRoot, "state", "media", "quality-profile-audit.ndjson"),
  }
}
const BUNDLE_PATHS = bundleMediaPaths(import.meta.url)

const CRED_PATH = process.env.SANCTUARY_MEDIA_CREDENTIALS ?? BUNDLE_PATHS.credentials

// Credentials are host-specific and deliberately NOT packaged. A fresh install
// has none, and the server must still start and list its tools — otherwise the
// whole MCP server fails to connect and the agent silently loses the surface.
// Missing credentials become a named, reportable per-call failure instead.
let cred = null
let credError = null
try {
  cred = JSON.parse(readFileSync(CRED_PATH, "utf8"))
} catch (e) {
  credError = `Media credentials are unavailable at ${CRED_PATH} (${e.code ?? e.message}). The media tools cannot reach Jellyseerr/Sonarr/Radarr/Prowlarr until that file is created.`
}

const SEERR = cred?.jellyseerr ?? { url: "", apiKey: "" }
const SONARR = cred?.sonarr ?? { url: "", apiKey: "" }
const RADARR = cred?.radarr ?? { url: "", apiKey: "" }
const PROWLARR = cred?.prowlarr ?? { url: "", apiKey: "" }
// Optional: Bookshelf, or the Readarr it continues, downloads books and files them.
const BOOKSHELF = cred?.bookshelf ?? { url: "", apiKey: "" }
// The household's Jellyfin web address: the credential file wins, then house/house.json.
// With neither, search results carry no play link rather than a guessed one.
function houseJellyfinWebUrl() {
  try {
    const house = JSON.parse(readFileSync(new URL("../house/house.json", pathToFileURL(CRED_PATH)), "utf8"))
    return typeof house?.jellyfinWebUrl === "string" ? house.jellyfinWebUrl : ""
  } catch {
    return ""
  }
}
const JELLYFIN_WEB = String(cred?.jellyfinWebUrl ?? houseJellyfinWebUrl()).replace(/\/+$/u, "")
// Optional: when the credential file carries { jellyfin: { url, apiKey } } the library
// is searched in Jellyfin too. Absent, title resolution uses Sonarr and Radarr only.
const JELLYFIN = cred?.jellyfin ?? { url: "", apiKey: "" }
// Unmanic takes no key. Its container publishes this port on the server.
const UNMANIC_URL = cred?.unmanic?.url ?? "http://127.0.0.1:8888"

const TIMEOUT_MS = 45_000
// Interactive release search queries every indexer live and can take minutes.
const SEARCH_TIMEOUT_MS = 180_000

// ---------------------------------------------------------------- http helpers

// What one tool call has asked the apps so far: which it waits for, and how many changes an app may have made.
const calls = new AsyncLocalStorage()
const newCall = () => ({ over: false, writes: 0, asked: [] })
// The app this call spent its time on: one it is still waiting for, if that wait is a fair part of the call, else the slowest answer.
function slowestApp(call, ms, now = Date.now()) {
  const long = call.asked.map(({ service, from, to }) => ({ service, waiting: !to, ms: (to ?? now) - from })).filter((x) => x.ms >= Math.min(ms / 3, 10_000)).sort((x, y) => y.ms - x.ms)
  return long.find((x) => x.waiting) ?? long[0]
}

// Whether a request only asks: a GET, or one that says so, since Unmanic takes its questions as POSTs.
const onlyAsks = (opts) => opts.question ?? (opts.method ?? "GET") === "GET"
const req = (base, path, opts = {}) => (onlyAsks(opts) ? inPatience(base, path, opts) : reqNow(base, path, opts))
const reqNow = (base, path, opts = {}) => counted(base, !onlyAsks(opts), (notDone) => ask(base, path, opts, notDone))

async function counted(base, write, asking) {
  const call = calls.getStore()
  if (!call) return asking(() => {})
  // The Butler has been told this call failed and nothing was changed, so it stays that way. A change under way is finished or put back.
  if (write && call.over && !call.writes) throw new ServiceError("call_over", "The call ran out of time before anything was changed.")
  const asked = { service: serviceOf(base), from: Date.now() }
  call.asked.push(asked)
  if (write) call.writes += 1
  try { return await asking(() => { if (write) call.writes -= 1 }) } finally { asked.to = Date.now() }
}

// `notDone` is called when the app certainly didn't do what was asked.
async function ask(base, path, opts, notDone) {
  const { key, header = "X-Api-Key", method = "GET", body, type = "application/json", query, timeoutMs = TIMEOUT_MS } = opts
  let url = `${base}${path}`
  if (query) {
    const parts = Object.entries(query)
      .filter(([, v]) => v !== undefined && v !== null && v !== "")
      // encodeURIComponent, not URLSearchParams: Jellyseerr rejects '+' for spaces. It also rejects the reserved
      // characters encodeURIComponent leaves alone, so "SIX: The Musical Live!" needs its '!' encoded too.
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v)).replace(/[!'()*]/gu, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`)
    if (parts.length) url += `?${parts.join("&")}`
  }
  const headers = { [header]: key, Accept: "application/json" }
  if (body !== undefined) headers["Content-Type"] = type
  const reasonOf = (e) => (e.name === "TimeoutError" ? "timeout" : e.message)
  // The app may have made a change already, so only a question is offered again.
  const cutShort = (reason) => new ServiceError(`${serviceOf(base)}_${onlyAsks(opts) ? "unreachable" : "reply_cut_short"}`, `${serviceOf(base)} started to answer and didn't finish: ${reason}`)
  let res
  try {
    res = await fetch(url, { method, headers, body: body === undefined || Buffer.isBuffer(body) ? body : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) })
  } catch (e) {
    const neverSent = /^(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT)$/u.test(e.cause?.code ?? "")
    if (neverSent) notDone()
    throw new ServiceError(`${serviceOf(base)}_${onlyAsks(opts) || neverSent ? "unreachable" : "no_reply"}`, `${serviceOf(base)} did not respond: ${reasonOf(e)}`)
  }
  if (!res.ok) {
    if (res.status < 500) notDone()
    const text = await res.text().catch(() => "")
    throw Object.assign(new ServiceError(`${serviceOf(base)}_http_${res.status}`, `${serviceOf(base)} returned ${res.status}${text ? `: ${text.slice(0, 200)}` : ""}`), { body: text })
  }
  if (res.status === 204) return null
  // Sonarr/Radarr answer some DELETEs with 200 and an empty body; that is success, not a parse failure.
  const raw = await res.text().catch((e) => { throw cutShort(reasonOf(e)) })
  if (!raw.trim()) {
    if (method === "GET") throw cutShort("the reply is empty")
    return null
  }
  try {
    return JSON.parse(raw)
  } catch {
    if (/^\s*</u.test(raw)) throw new ServiceError(`${serviceOf(base)}_bad_reply`, `${serviceOf(base)} answered with a web page, not data. Its address may be wrong, or something in front of it answered.`)
    throw cutShort(`the reply ends after ${raw.length} characters`)
  }
}

function serviceOf(base) {
  if (base === SEERR.url) return "jellyseerr"
  if (base === SONARR.url) return "sonarr"
  if (base === RADARR.url) return "radarr"
  if (base === PROWLARR.url) return "prowlarr"
  if (JELLYFIN.url && base === JELLYFIN.url) return "jellyfin"
  if (BOOKSHELF.url && base === BOOKSHELF.url) return "bookshelf"
  if (base === UNMANIC_URL) return "unmanic"
  return "service"
}

class ServiceError extends Error {
  constructor(code, message) { super(message); this.code = code }
}

// What is kept while one answer is worked out. It shares one storage because every promise carries each storage in use.
const answering = new AsyncLocalStorage()
const keptFor = (name) => ({ getStore: () => answering.getStore()?.[name], run: (value, work) => answering.run({ ...answering.getStore(), [name]: value }, work) })

// The first question Jellyseerr failed to answer while one answer was worked out, however deep it was asked. An answer built
// on that can't say a title was never requested.
const outages = keptFor("outages")
const noOutages = () => ({ first: null, byNumber: new Map(), listed: new Map(), failed: new Set(), unread: new Set(), failures: 0, excused: 0, silent: null })
const noticing = (work) => (outages.getStore() ? work() : outages.run(noOutages(), work))
// Everything Jellyseerr said while one question about playing something was worked out, across every tool it went through:
// the titles its searches gave, what it said about each number, and what it left unanswered. It refuses a number it doesn't
// have with a 500, so that alone isn't silence.
const seerrSaid = keptFor("seerrSaid")
const keepingSeerr = (work) => (seerrSaid.getStore() ? work() : seerrSaid.run({ titles: new Map(), numbers: new Map(), searched: new Set(), unsearched: new Set(), failed: new Map(), silent: null }, work))
const unanswered = (said, path, opts, e) => {
  if (!said || /_http_40[04]$/u.test(e.code ?? "") || /^\/request\/\d+$/u.test(path)) return // an old request says nothing about a title
  const number = /^\/(?:tv|movie)\/\d+$/u.test(path)
  if (path === "/search" && !said.searched.has(opts.query?.query)) said.unsearched.add(opts.query?.query)
  if (number) said.failed.set(path, e)
  if (!number || !/_http_500$/u.test(e.code ?? "")) said.silent ??= e
}
// One answer waits for a silent app once (#450). As soon as one question is slow, every app is greeted: any reply at all, to
// that or to a question, shows an app is there. One that gives none is given up on, all of them at the same time, and nothing
// more is asked of it in this answer. An app that is there but slow gets its time, question by question.
const waits = keptFor("waits")
const GREET_AFTER_MS = 1000, QUESTION_MS = 24_000, NEXT_QUESTION_MS = 10_000, LATE_IN_A_ROW = 3
// Jellyfin's own questions are short, but disks that were asleep can take this long.
const SILENT_AFTER_MS = 15_000, JELLYFIN_SILENT_AFTER_MS = 9000
const newWaits = ({ ms = 110_000, questionMs = QUESTION_MS, nextMs = NEXT_QUESTION_MS, silentMs = SILENT_AFTER_MS, reuse = false } = {}) => ({ until: Date.now() + ms, questionMs, nextMs, silentMs, greeted: false, apps: new Map(), unsaid: new Set(), said: reuse && new Map() })
const waitingOnce = (work, how) => (waits.getStore() ? work() : waits.run(newWaits(how), work))
const waitedFor = (service) => waits.getStore()?.apps.get(service)
const isTimeout = (e) => /: timeout$/u.test(e.message)

function appWaits(kept, service) {
  if (kept.apps.has(service)) return kept.apps.get(service)
  const app = { late: new Map(), heard: false, gone: null, waiting: new Set(), since: Date.now(), lateInARow: 0, lateAt: -Infinity }
  app.known = new Promise((done) => { app.settle = done })
  app.hears = () => { app.heard = true; app.settle() }
  app.giveUp = () => {
    app.gone ??= new ServiceError(`${service}_unreachable`, `${service} did not respond: timeout`)
    app.settle()
    for (const end of app.waiting) end(app.gone)
  }
  kept.apps.set(service, app)
  return app
}

function greetAll(kept) {
  if (kept.greeted) return
  kept.greeted = true
  for (const [{ url, apiKey: key }, path, header] of [[SEERR, "/api/v1/status"], [SONARR, "/api/v3/system/status"], [RADARR, "/api/v3/system/status"], [PROWLARR, "/api/v1/system/status"], [JELLYFIN, "/System/Info/Public", "X-Emby-Token"]]) {
    if (!url) continue
    const app = appWaits(kept, serviceOf(url))
    if (app.heard || app.gone) continue
    // Timed only from here, so an answer nobody was slow for leaves no timers behind.
    const silentMs = url === JELLYFIN.url ? JELLYFIN_SILENT_AFTER_MS : kept.silentMs
    AbortSignal.timeout(Math.max(1, app.since + silentMs - Date.now())).addEventListener("abort", () => { if (!app.heard) app.giveUp() })
    reqNow(url, path, { key, header, timeoutMs: kept.silentMs }).then(app.hears, (e) => { if (!isTimeout(e)) app.hears() })
  }
}

async function inPatience(base, path, { wholeList = false, ...opts }) {
  const kept = waits.getStore(), service = serviceOf(base)
  if (!kept || !["jellyseerr", "sonarr", "radarr", "prowlarr", "jellyfin"].includes(service)) return reqNow(base, path, opts)
  // An answer that only reads asks each thing once. One that changes something has to see what it changed.
  const same = kept.said && onlyAsks(opts) ? `${service} ${path} ${JSON.stringify(opts.query ?? {})}` : null
  if (same && kept.said.has(same)) return structuredClone(kept.said.get(same))
  const app = appWaits(kept, service), question = wholeList ? "its whole list" : `${path} ${JSON.stringify(opts.query ?? {})}`
  if (app.late.size) {
    greetAll(kept)
    await app.known
  }
  if (app.gone) throw app.gone
  const left = kept.until - Date.now()
  if (left <= 0) throw new ServiceError(`${service}_unreachable`, `${service} wasn't asked, because the rest of the answer had taken all the time there was`)
  const timeoutMs = Math.min(opts.timeoutMs ?? kept.questionMs, app.late.size ? kept.nextMs : Infinity, left)
  // It was given this long already and didn't answer.
  const before = app.late.get(question)
  if (before && before.ms >= timeoutMs) throw before.error
  let end
  const ended = new Promise((_, no) => { end = no })
  const greet = setTimeout(() => greetAll(kept), GREET_AFTER_MS), began = Date.now()
  app.waiting.add(end)
  try {
    const answer = await Promise.race([reqNow(base, path, { ...opts, timeoutMs }), ended])
    app.hears()
    app.lateInARow = 0
    if (same) kept.said.set(same, structuredClone(answer))
    return answer
  } catch (e) {
    if (app.gone) throw app.gone
    if (!isTimeout(e)) app.hears()
    else {
      app.late.set(question, { error: e, ms: timeoutMs })
      // One or two slow pages is slow. Late three times, each asked after the last, with no answer between, is as good as silent.
      if (began >= app.lateAt && !before) { app.lateInARow += 1; app.lateAt = Date.now() }
      if (app.lateInARow === LATE_IN_A_ROW) app.giveUp()
    }
    throw e
  } finally { clearTimeout(greet); app.waiting.delete(end) }
}
const seerrDown = (e) => /_unreachable$|_bad_reply$|_http_50[234]$/u.test(e.code ?? "")
const seerr = async (path, opts = {}) => {
  const heard = onlyAsks(opts) ? outages.getStore() : null, said = seerrSaid.getStore()
  const number = /^\/(?:tv|movie)\/\d+$/u.test(path)
  try {
    const answer = await req(SEERR.url, `/api/v1${path}`, { key: SEERR.apiKey, ...opts })
    if (number) heard?.byNumber.set(path, answer ?? {})
    if (number) said?.numbers.set(path, answer ?? {})
    if (path === "/search") {
      said?.searched.add(opts.query?.query)
      said?.unsearched.delete(opts.query?.query)
    }
    if (path === "/search") for (const r of answer?.results ?? []) {
      heard?.listed.set(`/${r.mediaType}/${r.id}`, r)
      said?.titles.set(`/${r.mediaType}/${r.id}`, r)
    }
    return answer
  } catch (e) {
    // What it already said still stands when it falls silent.
    if (number && /_unreachable$/u.test(e.code ?? "") && heard?.byNumber.get(path)) return heard.byNumber.get(path)
    if (number && /_http_(?:404|500)$/u.test(e.code ?? "") && !heard?.byNumber.get(path)) heard?.byNumber.set(path, null)
    if (number && !/_http_404$/u.test(e.code ?? "") && !heard?.byNumber.get(path)) heard?.unread.add(path)
    unanswered(said, path, opts, e)
    if (path === "/search" || !/_http_40[04]$/u.test(e.code ?? "")) heard?.failed.add(path.split("/")[1])
    // A detail 500 can mean either an unknown TMDB id or an outage; neither proves a request is absent.
    if (heard && !/_http_40[04]$/u.test(e.code ?? "")) {
      heard.first ??= e
      if (!number || !/_http_500$/u.test(e.code)) heard.silent ??= e
      heard.failures += 1
    }
    throw e
  }
}
// What Jellyseerr said about one number while this answer was worked out: its title, null for a refusal, or undefined for no
// answer. It refuses a film's number asked for as a show, and the other way round, with the 500 it gives in an outage.
const numberPath = ({ kind, tmdb_id }) => `/${kind === "series" ? "tv" : "movie"}/${tmdb_id}`
const heardAbout = (c) => outages.getStore()?.byNumber.get(numberPath(c))
const numberUnread = (c) => Boolean(outages.getStore()?.unread.has(numberPath(c)) || seerrSaid.getStore()?.failed.has(numberPath(c)))
/** The same, when a title is played and nothing is kept for one status. */
const heardOf = (c) => {
  if (outages.getStore()) return heardAbout(c)
  const said = seerrSaid.getStore(), path = numberPath(c)
  return said?.numbers.get(path) ?? (/_http_500$/u.test(said?.failed.get(path)?.code ?? "") ? null : undefined)
}
const listedOf = (c) => (outages.getStore()?.listed ?? seerrSaid.getStore()?.titles)?.has(numberPath(c)) ?? false
const heardByNumber = ({ kind, tmdb_id }) => (kind ? [kind] : ["movie", "series"]).map((k) => ({ kind: k, tmdb_id, detail: heardAbout({ kind: k, tmdb_id }) })).filter((c) => c.detail)
  .map(({ detail, ...c }) => ({ ...c, title: detail.title ?? detail.name ?? null, original: detail.originalTitle ?? detail.originalName ?? null, year: releasedIn(detail) || null }))
// Long enough that an ordinary slow start is not called dead, short enough that
// nobody waits a day for a release that was never going to arrive.
const STALL_AFTER_HOURS = 6

const sonarr = (path, opts = {}) => req(SONARR.url, `/api/v3${path}`, { key: SONARR.apiKey, ...opts })
const radarr = (path, opts = {}) => req(RADARR.url, `/api/v3${path}`, { key: RADARR.apiKey, ...opts })
const prowlarr = (path, opts = {}) => req(PROWLARR.url, `/api/v1${path}`, { key: PROWLARR.apiKey, ...opts })
const bookshelf = (path, opts = {}) => req(BOOKSHELF.url, `/api/v1${path}`, { key: BOOKSHELF.apiKey, ...opts })

// ------------------------------------------------------------------ mapping

// Completed means Jellyseerr is done with the request. The files can be gone since, so only the shelf says what is here.
const REQUEST_STATUS = { 1: "pending_approval", 2: "approved", 3: "declined", 4: "failed", 5: "completed" }
const requestStatusOf = (request, unsaid) => REQUEST_STATUS[request.status] ?? (request.status == null ? unsaid : `unknown_status_${request.status}`)

const TMDB_GENRES = {
  28: "Action", 12: "Adventure", 16: "Animation", 35: "Comedy", 80: "Crime", 99: "Documentary",
  18: "Drama", 10751: "Family", 14: "Fantasy", 36: "History", 27: "Horror", 10402: "Music",
  9648: "Mystery", 10749: "Romance", 878: "Science Fiction", 10770: "TV Movie", 53: "Thriller",
  10752: "War", 37: "Western", 10759: "Action & Adventure", 10762: "Kids", 10763: "News",
  10764: "Reality", 10765: "Sci-Fi & Fantasy", 10766: "Soap", 10767: "Talk", 10768: "War & Politics",
}

function genreNames(item) {
  const ids = item.genreIds ?? (item.genres ?? []).map((g) => g.id)
  return ids.map((id) => TMDB_GENRES[id]).filter(Boolean)
}

// Shelf state comes from Radarr/Sonarr as read now (a file on disk, else a queue row), never from Jellyseerr's
// cached media status, which on 2026-12-19 still said The Trouble With Wally was downloading after it was imported.
const shelfStateOf = (c) => (!c ? "not_on_shelf" : c.has_file ? "available" : c.queued ? "downloading" : `in_${c.source}_not_downloading`)
const shelfOf = (library, kind, tmdbId, tvdbId) => (!library ? "unknown_library_unreadable"
  : shelfStateOf(library.find((c) => c.kind === kind && ((tmdbId && c.tmdb_id === tmdbId) || (tvdbId && c.tvdb_id === tvdbId)))))
const serviceIds = (kind, m) => ({ tvdb_id: m?.tvdbId ?? null, sonarr_id: kind === "series" ? (m?.externalServiceId ?? null) : null, radarr_id: kind === "movie" ? (m?.externalServiceId ?? null) : null })

// A request exists only if Jellyseerr lists one; the media status is not a request.
function requestStateOf(info) {
  if (!Array.isArray(info.requests)) return info.status ? "unknown_check_media_request_status" : "never_requested"
  if (info.requests.length === 0) return "never_requested"
  return requestStatusOf(info.requests[info.requests.length - 1], "requested")
}

export function shelfItem(item, library, unread = library?.unread) {
  const kind = item.mediaType === "tv" ? "series" : item.mediaType === "movie" ? "movie" : (item.firstAirDate ? "series" : "movie")
  const date = item.releaseDate ?? item.firstAirDate ?? ""
  const info = item.mediaInfo ?? {}
  const seen = shelfOf(library, kind, item.id, info.tvdbId), status = seen === "not_on_shelf" && unread?.includes(kind) ? "unknown_library_unreadable" : seen
  return {
    title: item.title ?? item.name ?? null,
    year: date ? Number(date.slice(0, 4)) : null,
    kind,
    tmdb_id: item.id ?? null,
    ...serviceIds(kind, info),
    genres: genreNames(item),
    overview: typeof item.overview === "string" ? item.overview.slice(0, 400) : null,
    // The two fields that stop a second call:
    on_shelf: status === "unknown_library_unreadable" ? null : status === "available",
    shelf_state: status,
    request_state: requestStateOf(info),
    poster_path: item.posterPath ? `https://image.tmdb.org/t/p/w500${item.posterPath}` : null,
    vote_average: item.voteAverage ?? null,
  }
}

// ------------------------------------------------------- title resolution
//
// One resolver for every tool that takes a title. A title typed from memory is
// rarely the catalogue's title: "kite" is "The Kite Show", "kite shwo" is a typo.
// The 2026-09-29 failure was a library search that required the whole title and
// so reported a tracked series as nonexistent. Matching is therefore partial and
// typo-tolerant, in-library candidates always come first, and the TVDB/TMDB
// lookup only runs when the library has nothing.

// The marks people type for an apostrophe, a backtick (\u0060) among them.
const APOSTROPHES = /['\u2019\u2018\u201B\u02BC\u02B9\u2032\u0060\u00B4\uFF07]/gu
export function normalizeTitle(s) {
  const latin = String(s ?? "").replace(APOSTROPHES, "'")
    .normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/&/g, " and ").replace(/['\u2019]/g, "")
    .replace(/[^a-z0-9]+/g, " ").trim().replace(/^the /, "")
  return latin || String(s ?? "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim() // a title with no Latin letters
}

// Jellyfin names a film it couldn't identify after its folder, year and all: "Glass Orchard (2024)", or with [tmdbid-7] after that.
const bareTitle = (title) => seriesBaseTitle(String(title ?? "").replace(/\s*\[\w+id-[^\]]*\]\s*$/, ""))
const sameYear = (a, b) => !a || !b || Math.abs(a - b) <= 1

// Optimal-string-alignment distance: an adjacent swap ("shwo") costs one edit.
function editDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)])
  for (let j = 1; j <= b.length; j += 1) d[0][j] = j
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1)
    }
  }
  return d[a.length][b.length]
}

const MATCH_RANK = { exact: 0, prefix: 1, token: 2, fuzzy: 3 }

// Returns "exact" | "prefix" | "token" | "fuzzy" | null.
export function matchKind(query, title) {
  const nq = normalizeTitle(query)
  const nt = normalizeTitle(title)
  if (!nq || !nt) return null
  if (nq === nt) return "exact"
  if (/^(?:a|an|the|my|this|that)$/u.test(nq)) return null
  if (nt.startsWith(nq)) return "prefix"
  const qt = nq.split(" ")
  const tt = nt.split(" ")
  if (qt.every((q) => tt.some((t) => t === q || (q.length >= 3 && t.includes(q))))) return "token"
  if (nq.length >= 3 && nt.includes(nq)) return "token"
  // Typos. Short tokens must be exact; a 4-letter token may only be fuzzy when
  // another query token already matched exactly, so "kite" never drifts to "chess".
  const exactHit = (q) => tt.includes(q)
  const fuzzyHit = (q) => tt.some((t) => {
    if (q.length < 4 || t.length < 4 || (/\d/u.test(q) && /\d/u.test(t))) return false // another number is another title, though Seven is Se7en
    const tol = q.length >= 8 ? 2 : 1
    return editDistance(q, t) <= tol
  })
  const anyExact = qt.some(exactHit)
  const ok = qt.every((q) => exactHit(q) || (fuzzyHit(q) && (q.length >= 5 || (qt.length > 1 && anyExact))))
  return ok ? "fuzzy" : null
}

// How many letters two whole names are apart. The word-by-word match has no order: "Read Lantern" fits Lantern Road as well as Reed Lantern.
const apart = (said, title) => editDistance(unspaced(said), unspaced(bareTitle(title)))
// Whether the words said are the whole title's, in its order, give or take a slip in each. "Balde Runner" isn't Blade Runner 2049:
// nobody can look up a misspelled name, so whether a title of just those words exists isn't known. Only words such as "of" can be left out.
function onlySlips(said, title) {
  return [normalizeTitle(title), bareTitle(title)].some((name) => {
    const words = name.split(" ")
    // Each place in the title the words so far can have reached, with small words left out or not: "Sand" is a letter from the "and" in Blood and Sand.
    const past = (places) => { for (const at of places) if (/^(?:an?|and|of|the)$/u.test(words[at] ?? "")) places.add(at + 1); return places }
    return normalizeTitle(said).split(" ").reduce((places, w) =>
      past(new Set([...places].filter((at) => at < words.length && editDistance(w, words[at]) <= (w.length >= 8 ? 2 : 1)).map((at) => at + 1))), past(new Set([0]))).has(words.length)
  })
}

// Below zero when x is nearer to what was asked than y. Both have to match it.
const nearness = (term, x, y) => MATCH_RANK[matchKind(term, x)] - MATCH_RANK[matchKind(term, y)] || apart(term, x) - apart(term, y)

function rankCandidates(term, items, aliases = new Map()) {
  return items
    .map((c) => {
      const direct = matchKind(term, c.title), name = direct ? c.title : aliases.get(c)
      return { candidate: { ...c, match: direct ?? matchKind(term, name) }, name }
    })
    .filter(({ candidate }) => candidate.match)
    .sort((x, y) => MATCH_RANK[x.candidate.match] - MATCH_RANK[y.candidate.match]
      || (x.candidate.match === "fuzzy" ? apart(term, x.name) - apart(term, y.name) : 0)
      || Math.abs(normalizeTitle(x.name).length - normalizeTitle(term).length) - Math.abs(normalizeTitle(y.name).length - normalizeTitle(term).length))
    .map(({ candidate }) => candidate)
}

// has_file and monitored let a reject_file be checked afterwards: file gone, still monitored, so a better copy comes.
const libraryCandidate = (kind, i, queued) => ({ kind, source: kind === "series" ? "sonarr" : "radarr", service_id: i.id, title: i.title,
  year: i.year ?? null, tmdb_id: i.tmdbId ?? null, tvdb_id: i.tvdbId ?? null, in_library: true, queued,
  has_file: kind === "series" ? (i.statistics?.episodeFileCount ?? 0) > 0 : i.hasFile === true, monitored: i.monitored === true,
  overview: typeof i.overview === "string" ? i.overview : null })

// Radarr's and Sonarr's titles and queues, read now. One being down is a note, not a hidden half; both down throws.
export async function readLibrary(kind = "any") {
  const read = async (k) => {
    const [list, queue] = await Promise.all([arrFor(k)(k === "series" ? "/series" : "/movie"), itemQueue(k)])
    return (Array.isArray(list) ? list : []).map((i) => libraryCandidate(k, i, queue.some((r) => (r.seriesId ?? r.movieId) === i.id)))
  }
  const kinds = kind === "any" ? ["series", "movie"] : [kind], settled = await Promise.allSettled(kinds.map(read))
  const notes = settled.flatMap((r) => (r.status === "rejected" ? [`library_unavailable: ${r.reason?.message ?? r.reason}`] : []))
  if (notes.length === kinds.length) throw Object.assign(settled[0].reason, { notes })
  return Object.defineProperties(settled.flatMap((r) => (r.status === "fulfilled" ? r.value : [])), {
    notes: { value: notes },
    unread: { value: kinds.filter((_, i) => settled[i].status === "rejected") },
  })
}
// The library of one answer: nothing in it, and a note for each app, when none of them could be read.
const libraryOrNotes = (read, kind) => once(() => read().catch((e) => Object.defineProperties([], {
  notes: { value: e.notes ?? [`library_unavailable: ${e.message}`] }, unread: { value: kind ? [kind] : ["series", "movie"] },
})))

// Subject matching. People name a film by what it is about as often as by its title: on 2026-11-19 the owner asked for
// "that new holmes documentary", which was Radarr 1061, You Can Hear Everything, and a title-only search said it had
// never been requested. So after the title matches come tracked items whose overview contains every distinctive
// word of the query. They are labelled match "subject" with the overview text, and nothing acts on one by itself.
const SUBJECT_STOP = new Set(["new", "newest", "latest", "recent", "old", "documentary", "documentaries", "doc", "docu",
  "docuseries", "film", "films", "movie", "movies", "show", "shows", "series", "season", "episode", "that", "this",
  "about", "with", "from", "asked", "wanted", "requested", "thing", "your", "mine"])

function subjectTokens(term) {
  return normalizeTitle(term).split(" ").filter((t) => t.length >= 4 && !SUBJECT_STOP.has(t))
}

const candidateKey = (c) => `${c.kind}:${c.service_id ?? c.jellyfin_id ?? c.title}`

function subjectMatches(term, items, titled) {
  const tokens = subjectTokens(term)
  if (!tokens.length) return []
  const taken = new Set(titled.map(candidateKey))
  return items
    .filter((i) => i.overview && !taken.has(candidateKey(i)))
    .filter((i) => { const words = new Set(normalizeTitle(i.overview).split(" ")); return tokens.every((t) => words.has(t)) })
    .map((i) => ({ ...i, match: "subject", matched_overview: i.overview.slice(0, 240) }))
}

// Every library item whose title matches, best first. Sonarr and Radarr are the
// source of truth for what is tracked; Jellyfin (when configured) adds what is
// on the shelf and marks items it shares with them.
// Jellyfin gets a short wait: the agent stops waiting for the whole tool after 30 seconds, and Sonarr and Radarr have answered.
const JELLYFIN_TITLE_MS = 5000
// Only Jellyfin knows what was watched. It is asked twice, and the agent must hear of a failure inside its 30 seconds.
const JELLYFIN_HISTORY_MS = 10_000

// Jellyfin's own search finds no misspelled name, so its titles are read whole for those: once for each reading of the library.
const jellyfinShelves = new WeakMap()
function jellyfinShelf(tracked, ask) {
  if (!jellyfinShelves.has(tracked)) jellyfinShelves.set(tracked, ask({}, true))
  return jellyfinShelves.get(tracked)
}

export async function findLibraryCandidates(term, kind = "any", library, { askJellyfin = true, shelf: knownShelf } = {}) {
  const tracked = library ?? await readLibrary(kind)
  const items = [...tracked], notes = [...tracked.notes], aliases = new Map()
  if (knownShelf || (askJellyfin && JELLYFIN.url && JELLYFIN.apiKey)) {
    try {
      const ask = async (query, wholeList) => (await jellyfin("/Items", { timeoutMs: JELLYFIN_TITLE_MS, wholeList,
        query: { IncludeItemTypes: kind === "series" ? "Series" : kind === "movie" ? "Movie" : "Series,Movie", Recursive: true, Fields: "ProviderIds", ...query } }))?.Items ?? []
      const fits = (j) => matchKind(term, j.Name)
      // Each is compared with every title here, so the whole shelf would take minutes on a large one.
      let shelf = knownShelf?.filter(fits) ?? await ask({ searchTerm: term, Limit: 25 })
      if (!knownShelf && !shelf.some(fits) && !tracked.some((i) => matchKind(term, i.title) === "exact")) {
        // Its search did answer, so a slow read of the rest leaves only misspellings unchecked.
        shelf = await jellyfinShelf(tracked, ask).then((all) => all.filter(fits), (e) => { notes.push(`jellyfin_spelling_unchecked: Jellyfin has nothing under this title as it is spelled, and its other titles couldn't be read for a close one (${e.message}).`); return [] })
      }
      for (const j of shelf) {
        const k = j.Type === "Series" ? "series" : "movie"
        if (kind !== "any" && kind !== k) continue
        const tmdb = Number(j.ProviderIds?.Tmdb ?? j.ProviderIds?.tmdb) || null
        // One name can be two titles: ids that differ, or years when an id is missing, say so.
        const tvdb = Number(j.ProviderIds?.Tvdb) || null
        const sameId = (i) => (tmdb && i.tmdb_id === tmdb) || (tvdb && i.tvdb_id === tvdb)
        const named = (i) => bareTitle(i.title) === bareTitle(j.Name) && !(tmdb && i.tmdb_id) && !(tvdb && i.tvdb_id) && sameYear(i.year, j.ProductionYear)
        const twin = items.find((i) => i.kind === k && sameId(i)) ?? items.find((i) => i.kind === k && named(i))
        if (twin) {
          // Two of its items can share an id: the one whose name is nearest to what was asked is the one meant.
          const nearer = fits(j) && (!aliases.has(twin) || nearness(term, j.Name, aliases.get(twin)) < 0)
          if (nearer || !aliases.has(twin)) Object.assign(twin, { in_jellyfin: true, jellyfin_id: j.Id ?? null })
          if (nearer) aliases.set(twin, j.Name)
        }
        else {
          const own = { kind: k, source: "jellyfin", service_id: null, jellyfin_id: j.Id ?? null, title: j.Name, year: j.ProductionYear ?? null,
            tmdb_id: tmdb, tvdb_id: tvdb, in_library: true, in_jellyfin: true, has_file: true }
          items.push(own)
          if (fits(j)) aliases.set(own, j.Name)
        }
      }
    } catch (e) {
      notes.push(`jellyfin_unavailable: ${/ returned \d/u.test(e.message) ? "Jellyfin answered with an error to" : "Jellyfin didn't answer"} the search for this title (${e.message}), so anything only Jellyfin has is missing here.`)
    }
  }
  const titled = rankCandidates(term, items, aliases)
  // Found by Jellyfin's name for it, which Sonarr or Radarr doesn't use.
  const byAlias = new Map([...aliases].filter(([i, name]) => !hasWords(term, i.title) && (hasWords(term, name) || !matchKind(term, i.title))).map(([i, name]) => [candidateKey(i), name]))
  const ranked = [...titled, ...subjectMatches(term, items, titled)].map(({ overview, ...c }) => (c.match === "subject" ? c : bothNames(c, byAlias.get(candidateKey(c)))))
  if (notes.length) Object.defineProperty(ranked, "notes", { value: notes, enumerable: false })
  return ranked
}

// The catalogue fallback, used only when the library has no candidate. These are
// titles Sonarr/Radarr could add, so they are labelled not_in_library.
const lookupUnread = (note) => note.startsWith("lookup_unavailable")
export async function lookupCandidates(term, kind = "any") {
  const out = []
  const jobs = [], notes = []
  const unread = (app) => (e) => { notes.push(`lookup_unavailable: ${app} couldn't look for titles that aren't here yet (${e.message}), so one may be missing from this answer.`) }
  if (kind !== "movie") jobs.push(sonarr("/series/lookup", { query: { term } }).then((l) => (Array.isArray(l) ? l : []).forEach((i) => out.push({ kind: "series", source: "sonarr_lookup", service_id: i.id ?? null, title: i.title, year: i.year ?? null, tmdb_id: i.tmdbId ?? null, tvdb_id: i.tvdbId ?? null, in_library: Boolean(i.id), match: matchKind(term, i.title) ?? "lookup" }))).catch(unread("Sonarr")))
  if (kind !== "series") jobs.push(radarr("/movie/lookup", { query: { term } }).then((l) => (Array.isArray(l) ? l : []).forEach((i) => out.push({ kind: "movie", source: "radarr_lookup", service_id: i.id ?? null, title: i.title, year: i.year ?? null, tmdb_id: i.tmdbId ?? null, tvdb_id: null, in_library: Boolean(i.id), match: matchKind(term, i.title) ?? "lookup" }))).catch(unread("Radarr")))
  await Promise.all(jobs)
  return Object.defineProperty(out.sort((x, y) => (MATCH_RANK[x.match] ?? 4) - (MATCH_RANK[y.match] ?? 4)).slice(0, 10), "notes", { value: notes })
}

// In-library candidates first; the lookup fallback only when there are none.
export async function resolveTitle(term, kind = "any", tracked) {
  return resolutionOf(await findLibraryCandidates(term, kind, tracked), term, kind)
}

async function resolutionOf(library, term, kind = "any") {
  if (library.length) return { library_matches: library, lookup_candidates: [], not_in_library: false, notes: library.notes ?? [] }
  // With a part of the library unread, nobody can say the title isn't in it.
  const missing = library.notes ? null : true
  const found = await lookupCandidates(term, kind), lookup = found.filter((c) => !c.in_library).map((c) => ({ ...c, not_in_library: missing }))
  return { library_matches: [], lookup_candidates: lookup, not_in_library: missing, notes: [...(library.notes ?? []), ...found.notes] }
}

// People add an episode or a year to a title: "Copper Lane S01E03", "episode 3 of Copper Lane", "Copper Lane (2025)".
const NUMBER = "(?:\\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten)"
const EPISODE = `(?:s\\d{1,2}[\\s.]*e\\d{1,3}(?:-?e?\\d{1,3})?|\\d{1,2}x\\d{1,3}|s\\d{1,2}|e\\d{1,3}|(?:season|series|episode|ep)\\.?\\s*${NUMBER})`
const BETWEEN = "[\\s,.:()\\[\\]\u2013-]"
const EPISODE_AFTER = new RegExp(`[\\s,.:([\u2013-]+(?:of\\s+)?${EPISODE}${BETWEEN}*$`, "iu")
const EPISODE_BEFORE = new RegExp(`^${EPISODE}${BETWEEN}+(?:of\\s+)?(?=\\S)`, "iu")
const YEAR_AFTER = /[\s,.([]+((?:19|20)\d\d)[)\]]*$/u
const YEAR_BEFORE = /^((?:19|20)\d\d)\s+(?=\S)/u
// "'25" is 2025 and "'84" is 1984.
const yearOf = ([, full, short]) => Number(full ?? (Number(short) <= (new Date().getFullYear() % 100) + 1 ? `20${short}` : `19${short}`))
const yearSetApart = (title) => /[([](?:19|20)\d\d[)\]][\s?!]*$/u.test(title)
const yearInBrackets = (title) => Number(/\(((?:19|20)\d\d)\)\s*$/u.exec(title)?.[1]) || null

/** What is left of the words as an episode or a year comes off, one at a time: "Reply 1988 S01E03" is "Reply 1988" before it is "Reply". */
function shorterTitles(query) {
  const words = /\s/u.test(query.trim()) ? query : query.replace(/[._]+/gu, " ") // "Copper.Lane.S01E03"
  return takenOff(words, { after: EPISODE_AFTER, before: EPISODE_BEFORE, dated: YEAR_AFTER })
}

function takenOff(words, { after, before, dated: yearAfter, opening }) {
  const out = []
  let title = words.trim().replace(/[\s?!]+$/u, ""), year = null, episode = false, cut = ""
  for (;;) {
    let next = opening?.test(title) ? title : title.replace(after, "")
    if (next === title && !year) {
      const dated = yearAfter.exec(title) ?? YEAR_BEFORE.exec(title)
      if (dated) { year = yearOf(dated); next = title.replace(dated[0], "") }
      if (dated && !next) return out
    } else if (next !== title) { episode = true; cut = `${title.slice(next.length)} ${cut}` }
    if (next === title) {
      next = title.replace(before, "")
      if (next === title) return out
      episode = true
      cut += ` ${title.slice(0, title.length - next.length)}`
    }
    if (!normalizeTitle(next)) return out
    title = next.trim()
    out.push({ title, year: year ?? yearInBrackets(title), episode, cut })
  }
}

// Looser ways to say it: "first season of Copper Lane", "Copper Lane episodes 1 and 2", "Copper Lane from 2025", "Copper Lane '25".
// Many titles have such words of their own, so these are only tried once `shorterTitles` has found nothing.
const ORDINALS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth", "eleventh", "twelfth"]
const ORDINAL = `(?:${ORDINALS.join("|")}|\\d{1,2}(?:st|nd|rd|th))`
// "Last", "new" and "final season" are left out: they are in many names, and never say which season.
const WHICH = `${ORDINAL}(?:\\s+${NUMBER})?\\s+(?:season|series|episode|ep)s?`
const LISTED = `(?:seasons?|series|episodes?|eps?)\\.?\\s*${NUMBER}(?:\\s*(?:,\\s*and|,|-|\u2013|&|and|to|through)\\s*${NUMBER})*`
const LOOSE = `(?:${EPISODE}|s\\d{1,2}-s?\\d{1,2}|${LISTED}|${WHICH})`
const JOINS = "(?:of|from|in|and|&|to)\\s+"
const LOOSER = {
  // With "first season of" in front, what the title ends in is its own: "Extreme 4x4", "The Fifth Season".
  opening: new RegExp(`^(?:the\\s+)?(?:${LISTED}|${WHICH})\\s+of\\s`, "iu"),
  after: new RegExp(`(?:['\u2019]s(?=\\s+${WHICH}))?[\\s,.:([\u2013-]+(?:of\\s+|(?<=${LOOSE}${BETWEEN}{1,3})${JOINS})?(?:the\\s+)?${LOOSE}${BETWEEN}*$`, "iu"),
  before: new RegExp(`^(?:the\\s+)?(?:(?:seasons|episodes|eps)\\s+${NUMBER}(?:\\s*(?:,\\s*and|,|-|\u2013|&|and|to|through)\\s*${NUMBER})+(?=\\s+of\\s)|${EPISODE}|${WHICH})${BETWEEN}+(?:of\\s+|${JOINS}(?=(?:the\\s+)?${LOOSE}))?(?=\\S)`, "iu"),
  dated: /[\s,.([]+(?:from\s+)?(?:((?:19|20)\d\d)|['\u2018\u2019](\d\d))[)\]]*$/iu,
}
const NO_TITLE = /^(?:the|an?|my|our|season|series|episode)$/u // "The Fifth Season" isn't a season of "The"
const LONGEST = 255 // a file name can't be longer, and the patterns are slow on more

const allShorter = (query) => [...shorterTitles(query), ...looserTitles(query)]
function looserTitles(query) {
  const text = query.trim().replace(/\s+/gu, " ")
  if (text.length > LONGEST) return []
  const tried = new Set(shorterTitles(query).map((x) => `${x.title}|${x.year}`))
  const loosest = loosestTitles(text).slice(0, 12)
  // "Finale of 1923" can be of the show 1923, which `loosestTitles` allows for.
  const years = loosest.some((x) => x.show) ? [] : yearWritten(text)
  return [...(fromFileName(text) ?? takenOff(text, LOOSER)), ...loosest, ...years].filter((x) => !NO_TITLE.test(normalizeTitle(x.title)) && !tried.has(`${x.title}|${x.year}`))
}

// A download's file name, "Copper.Lane.S01E03.1080p.WEB.h264", has the title before its episodes, or before a film's year.
// "In", "out" and "spa" are words of a title, "Inside.Out.srt", so only these languages come off a subtitle's name.
const LANGUAGE = "(?:en|eng|es|fr|fre|fra|de|deu|pt|nl|nld|sv|swe|ja|jpn|ko|kor|zh|zho|ru|rus)"
const VIDEO = `[\\s.](?:mkv|mp4|m4v|avi|ts|(?:${LANGUAGE}[\\s.](?:(?:forced|sdh)[\\s.])?)?(?:srt|vtt))$`
const FORMAT = `(?:\\b(?:\\d{3,4}p|blu-?ray|web-?(?:dl|rip)|hdtv|dvdrip|remux|[xh][\\s.]?26[45])\\b|${VIDEO})`
const S01E02 = "s\\d{1,2}[\\s.]*e\\d{1,3}(?:-?e?\\d{1,3})?"
const DAY = "(?:19|20)\\d\\d[\\s.-]\\d\\d[\\s.-]\\d\\d" // a daily show's episodes go by date
const AND = "\\s*(?:[,&+\u2013-]|(?:and|or|to|through)\\s)\\s*"
// Each code has one reading only. With two, "s01" and then "e01" as well as "s01e01", a long run of them would take forever.
const MORE = `(?:(?:${AND}|\\s*)(?:s\\d{1,2}(?:[\\s.]*e\\d{1,3}|(?![\\s.]*e\\d))|e\\d{1,3})|${AND}(?:\\d{1,2}x)?\\d{1,3})*`
// The first "S01E02", or else the last of the other kinds: "Extreme 4x4" and "Galaxy S8" have one in their names.
const onlyLast = (code, or = "$^") => `(${code}${MORE})(?![a-z\\d])(?!.*[\\s([-](?:${code}(?![a-z\\d])|${or}))`
const FILE_EPISODE = [`(${S01E02}${MORE})(?![a-z\\d])`, onlyLast("s\\d{1,2}(?:-s?\\d{1,2})?"), `(${DAY})(?!\\d)`, onlyLast("\\d{1,2}x\\d{1,3}", "(?:19|20)\\d\\d\\b")]
  .map((code) => new RegExp(`^(.+?)[\\s([-]+${code}`, "iu"))
const FILE_YEAR = new RegExp(`^(.+[\\s([]((?:19|20)\\d\\d))(?=[\\s)\\].].*${FORMAT}|${VIDEO})`, "iu")
function fromFileName(text) {
  const dotted = !/\s/u.test(text) && /[._]/u.test(text)
  if (!dotted && !new RegExp(FORMAT, "iu").test(text)) return null
  const words = dotted ? text.replace(/[._]+/gu, " ") : text
  const [, show, cut] = FILE_EPISODE.map((r) => r.exec(words)).find(Boolean) ?? []
  const whole = (show ?? FILE_YEAR.exec(words)?.[1])?.replace(/[\s([-]+$/u, "")
  if (!whole) return null
  const dated = YEAR_AFTER.exec(whole), episode = Boolean(show)
  // The year can be part of the name, "Blade Runner 2049", so the name with it goes first.
  return [{ title: whole, year: null, episode, cut: cut ?? "" }, ...(dated?.index ? [{ title: whole.slice(0, dated.index), year: yearOf(dated), episode, cut: cut ?? "" }] : [])]
}

// The loosest ways to say it, read after all the others: "latest episode of Copper Lane", "the 2025 Copper Lane", a whole path.
const EPISODES = "(?:seasons?|series|episodes?|eps?)"
const LATEST = "(?:latest|newest|most\\s+recent)"
const SEVERAL = `${ORDINAL}(?:\\s*(?:,\\s*and\\s|,|&|(?:and|or|to|through)\\s)\\s*(?:the\\s+)?${ORDINAL})+`
// "Last season" counts only with "of" after it: "Football: The Last Season" is a title.
const FINALE = `(?:season|series)\\s+(?:${NUMBER}\\s+)?finale`
const SOME_OF = new RegExp(`^(?:the\\s+)?(?:(?:${LATEST}|last|final|next|new|penultimate|${ORDINAL}[\\s-]+to[\\s-]+last|${SEVERAL})(?:\\s+${NUMBER})?\\s+${EPISODES}|(?:${FINALE}|finale))\\s+of\\s+(?=\\S)`, "iu")
// After ":", "-" or "the", so do "last" and "final episode": "Football: The Final Episode".
const SOME_AFTER = new RegExp(`(?:['\u2019]s)?(?:[\\s,:-]+(?:the\\s+)?(?:(?:${LATEST}|${SEVERAL})(?:\\s+${NUMBER})?\\s+${EPISODES}|${FINALE})|(?<![:-]|\\bthe)\\s+(?:last|final|next|new)(?:\\s+${NUMBER})?\\s+(?:episodes?|eps?))$`, "iu")
// "Latest Copper Lane episode". The first word can be the title's own, as in "New Girl episode", so only "latest" ever comes off.
const SOME_AROUND = new RegExp(`^((?:the\\s+)?(?:(${LATEST})|last|final|next|new)\\s+)(\\S.*?)(?:['\u2019]s)?\\s+(?:episodes?|eps?)$`, "iu")
const OF_YEAR = /[\s,]+(?:of|in|from)\s+(?:the\s+year\s+)?(?:((?:19|20)\d\d)|['\u2018\u2019](\d\d))$/iu
const THE_YEAR = /^(?:the\s+)?(?:(?<=the\s+)|(?=\d{4}['\u2019]s\s))((?:19|20)\d\d)(?:['\u2019]s)?\s+(?=\S)/iu
const KIND_BEFORE = /^(?:(?:tv\s+)?(?:show|series)|film|movie|version)\s+(?:of\s+)?(?=\S)/iu
// One reading per separator, or a long list would take forever.
const FILE_MORE = `(?:(?:${AND}|\\s+)?(?:${EPISODES}\\s?${NUMBER}|[se]\\d{1,3})(?![a-z\\d])|${AND}${NUMBER}(?![a-z\\d]))*`
const FILE_SEASON = new RegExp(`^(.+?)[\\s([-]+((?:seasons?|series)\\s?\\d{1,2}(?!\\d)${FILE_MORE})(?=[\\s)\\]].*${FORMAT}|${VIDEO})`, "iu")
// "Face/Off.mkv" is no path: only a path of folders is cut, or one that starts at the top.
const A_PATH = new RegExp(`^(?:(?:[/\\\\]|~[/\\\\]|[a-z]:[/\\\\]|file:[/\\\\]).*[^/\\\\]|[^/\\\\]*[/\\\\][^/\\\\]*[/\\\\].*${VIDEO})[/\\\\]*$`, "iu")
const SEASON_FOLDER = /^(?:(?:season|series|s)\s*\d{1,2}|specials)$/iu
const CODE_FIRST = new RegExp(`^(?:${S01E02}|\\d{1,2}x\\d{1,3})(?![a-z\\d])`, "iu") // "Season 1/S01E03.mkv"
// "[REC]" is a name, so a tag comes off only in front of an episode.
const TAGS = /^(?:\[[^\]]*\]\s*)+(?=[^\s[])/u
const TAGGED_EPISODE = new RegExp(`[\\s([-](?:${S01E02}|\\d{1,2}x\\d{1,3})(?![a-z\\d])`, "iu")
// "[NONE] Copper Lane - 03 [1080p]" counts its episodes without a season.
const NUMBERED = new RegExp(`^(.+?)\\s+-\\s+(\\d{1,4})(?:v\\d)?(?=\\s*(?:$|[[(])|${VIDEO})`, "iu")
const BEFORE_FORMAT = new RegExp(`^(.+?)[\\s([-]*${FORMAT}`, "iu")
const NAME_LIKE = /\b(\d{1,2})x\1\b/iu // "4x4" next to another episode is likely the title's own: "Extreme 4x4 season finale"
const FROM_THE_FIRST = /\b1x1[-\u2013](?:1x)?\d/iu // "1x1-1x2" is a range
const spaced = (text) => (/\s/u.test(text) ? text : text.replace(/[._]+/gu, " "))

// The name at the end of a path. When a file's own name gives no episode, its folder's comes next if that is a season's or
// a release's: "tv" and "downloads" are neither.
function namesInPath(text) {
  const parts = text.split(/[/\\]+/u).filter(Boolean), name = parts.pop() ?? "", folder = parts.pop() ?? "", show = parts.pop()
  if (SEASON_FOLDER.test(name)) return folder ? [`${folder} ${name}`] : []
  // The film "4x4" has a name like an episode's, so the name alone comes after.
  if (CODE_FIRST.test(name)) return [`${SEASON_FOLDER.test(folder) ? show ?? "" : folder} ${name}`.trim(), name]
  if (!new RegExp(VIDEO, "iu").test(name) || allShorter(name).some((x) => x.episode)) return [name]
  if (SEASON_FOLDER.test(folder)) return show ? [name, `${show} ${folder}`] : [name]
  return new RegExp(`${FORMAT}|[\\s.](?:${S01E02})|\\((?:19|20)\\d\\d\\)`, "iu").test(folder) ? [name, folder] : [name]
}

/** `unsure` marks a reading without a word that may be the title's own. What it finds is asked about, never played, and it doesn't show that an id is for it. Only one with `longer`, the name with that word, can, once nothing is found under either name. */
function loosestTitles(query, withEpisode = true) {
  const text = query.replace(/[\s?!]+$/u, "")
  const as = (title, cut = "", year = yearInBrackets(title)) => ({ title: title.trim(), year, episode: cut !== "", cut })
  const withShorter = (title) => [as(title), ...allShorter(title)]
  if (A_PATH.test(text)) return namesInPath(text).flatMap(withShorter)
  const words = spaced(text)
  const untagged = words.replace(TAGS, "")
  if (untagged !== words) {
    if (TAGGED_EPISODE.test(untagged)) return withShorter(untagged)
    const numbered = NUMBERED.exec(untagged)
    if (numbered) return [as(numbered[1], `episode ${numbered[2]}`), ...allShorter(numbered[1])]
  }
  const yearFirst = THE_YEAR.exec(text), dated = OF_YEAR.exec(text) ?? yearFirst, ofYear = []
  if (dated) {
    // "The 2019 Finale of 2015" is The Finale of 2015, from 2019.
    if (yearFirst && yearFirst !== dated) for (const the of ["The ", ""]) ofYear.push(as(the + text.replace(yearFirst[0], ""), "", yearOf(yearFirst)))
    const undated = text.replace(dated[0], ""), short = undated.replace(KIND_BEFORE, "")
    ofYear.push(as(undated, "", yearOf(dated)))
    if (short !== undated && dated.index === 0) ofYear.push({ ...as(short, "", yearOf(dated)), unsure: !/\sof\s+$/iu.test(undated.slice(0, undated.length - short.length)) })
  }
  // Which episode that is can't be told here, so the words cut are ones `episodeIn` reads as unknown.
  const some = SOME_OF.test(text) ? text.replace(SOME_OF, "") : text.replace(SOME_AFTER, "")
  if (some !== text) {
    // Only a year left: "The Finale of 2015" may be The Finale, and "latest episode of 1923" is of the show 1923.
    const [, show] = /^(?:the\s+)?(\d{4})$/iu.exec(some) ?? []
    // "The Finale of 2015 season finale" has a finale of its own in front.
    const ended = SOME_OF.test(text) ? text.replace(SOME_AFTER, "") : text
    return [...(ended !== text ? [as(ended, "episodes")] : []), as(some, "episodes"), ...(show ? ofYear.map((x) => ({ ...x, show })) : []),
      ...allShorter(some).map((x) => ({ ...x, episode: true, cut: "episodes", unsure: x.unsure || NAME_LIKE.test(x.cut) }))]
  }
  const [, first, latest, rest] = SOME_AROUND.exec(text) ?? []
  if (rest) return [as(first + rest, "episodes"), ...(latest ? [{ ...as(rest, "episodes"), unsure: true, longer: first + rest }] : [])]
  // "the 2025 Copper Lane S01E03" has its episode off first. The longest comes first: "the 2025 Extreme 4x4 S01E03" isn't an episode of "Extreme".
  const bare = withEpisode ? shorterTitles(text).filter((x) => x.episode && !x.year).slice(-3) : []
  const fromBare = bare.flatMap(({ title, cut }) => loosestTitles(title, false)
    .map((x) => ({ ...x, episode: true, cut: x.cut || cut, unsure: x.unsure || (NAME_LIKE.test(FROM_THE_FIRST.test(text) ? cut.replace(/\b1x1\b/u, "") : cut) && cut.trim().split(/\s+/u).length > 1) })))
  if (dated || fromBare.length) return [...ofYear, ...fromBare]
  const season = FILE_SEASON.exec(words)
  if (season) return [as(`${season[1]} ${season[2]}`), as(season[1], season[2])]
  const named = fromFileName(text) ? null : BEFORE_FORMAT.exec(words)
  if (!named) return []
  // In "Vive la.fra.srt" only the language has a dot before it.
  if (/\s/u.test(text) && /\.[a-z]{2,3}(?:\.(?:forced|sdh))?\.(?:srt|vtt)$/iu.test(text)) return [as(named[1])]
  // The last word can look like a language, "Vive.la.Fra.srt", so the name with it goes first.
  const whole = words.replace(/[\s.](?:srt|vtt)$/iu, ""), wholes = whole === words ? [] : [whole, whole.replace(/[\s.](?:forced|sdh)$/iu, "")]
  return [...new Set([...wholes, named[1]])].map((x) => as(x))
}

// Other ways to write a year: "Copper Lane - 2025", "Copper Lane (2025-2026)", "Copper Lane (2025 TV series)", "the show Copper Lane (2025)".
const A_YEAR = "(?:19|20)\\d\\d"
const KIND_WORD = "(?:(?:tv|television)[\\s-]+)?(?:mini-?)?(?:show|series)|film|movie"
const YEAR_IN_BRACKETS = new RegExp(`[([{]\\s*(?:(${KIND_WORD})[\\s,]+)?(${A_YEAR})(?:\\s*[-\u2013\u2014]\\s*(?:${A_YEAR})?)?(?:[\\s,]+(${KIND_WORD}))?\\s*[)\\]}]`, "iu")
const YEAR_LAST = new RegExp(`[\\s,:\u2013\u2014-]+(?:(?:from|of|(?:(?:was|came)\\s+)?(?:released|made|out|aired|premiered)\\s+in)\\s+)?(${A_YEAR})$`, "iu")
const ID_TAGS = /(?:\s*[[{](?:tmdb|tvdb|imdb)(?:id)?[-=]\w+[\]}])+$/iu
const KIND_FIRST = new RegExp(`^(?:the\\s+)?(${KIND_WORD})\\s+(?:(?:called|named)\\s+)?(?=\\S)`, "iu")
// What the words say besides the name: "(2025 film)" is no show, and "{tmdb-7}" is only that one.
const saysOther = (x, c) => (x.kind && c.kind !== x.kind ? "other_kind" : (x.tmdb && c.tmdb_id && c.tmdb_id !== x.tmdb) || (x.tvdb && c.tvdb_id && c.tvdb_id !== x.tvdb) ? "title_only" : null)
const kindSaid = (word) => (word ? { kind: /show|series/iu.test(word) ? "series" : "movie" } : {})
function yearWritten(text) {
  const all = spaced(text.replace(/_+/gu, " ")).replace(/[\s?!]+$/u, ""), words = all.replace(ID_TAGS, "")
  const inBrackets = YEAR_IN_BRACKETS.exec(words), last = inBrackets ? null : YEAR_LAST.exec(words)
  const year = Number(inBrackets?.[2] ?? last?.[1]) || null, said = kindSaid(inBrackets?.[1] ?? inBrackets?.[3])
  const at = inBrackets ?? last
  if (!at) return []
  const before = words.slice(0, at.index).trim(), after = words.slice(at.index + at[0].length).trim()
  if (before && after) return []
  const title = before || after, short = title.replace(KIND_FIRST, "")
  const idOf = (site) => Number(new RegExp(`${site}(?:id)?[-=](\\d+)`, "iu").exec(all.slice(words.length))?.[1]) || null
  const as = { year, episode: false, cut: "", tmdb: idOf("tmdb"), tvdb: idOf("tvdb") }
  return [{ ...as, title, ...said }, ...(short !== title ? [{ ...as, title: short, ...kindSaid(KIND_FIRST.exec(title)[1]), unsure: true }] : [])]
}

// What people say around a title, in any order: "pilot of Copper Lane", "all episodes of Copper Lane", "Copper Lane tv show".
// Titles have these words too, "The New Mutants" and "Scary Movie", so this comes after every other reading, and what it finds is always asked about.
const ABOUT_EPISODES = new Set("season seasons episode episodes ep eps finale premiere pilot opener special specials".split(" "))
const ABOUT_KIND = new Set("tv television show shows series miniseries film films movie movies".split(" "))
const AROUND = new Set([..."the a an my our this that last final latest newest new next recent most penultimate all every any each some whole entire full complete rest other version old original".split(" "), ...ORDINALS])
// A whole request, or which copy of it: "watch Copper Lane from the start", "Copper Lane in Italian".
const REQUEST_FIRST = /^(?:(?:please|(?:can|could) (?:i|we|you)|(?:i|we) want to|let['\u2019]?s|do (?:we|you) have|put on|show me|watch|play|see|start|find)\s+)+(?=\S)/iu
const ONE_REQUEST = /^(?:please|(?:can|could) (?:i|we|you)|(?:i|we) want to|let['\u2019]?s|do (?:we|you) have|put on|show me|watch|play|see|start|find)\s+(?=\S)/iu
// After one of these, another is the title's own: "watch Watch Copper Lane". In "can we watch" and "let's watch" it's still the request.
const WATCH_IT = /^(?:put on|show me|watch|play|see|start|find)\s/iu
const TONGUE = "(?:english|italian|spanish|french|german|portuguese|japanese|korean|chinese|hindi|dutch|swedish|danish|norwegian|polish|russian|hebrew|arabic|turkish)"
const COPY = `(?:(?:in|on)\\s+)?(?:4k|8k|uhd|(?:full\\s+|ultra\\s+)?hd|high\\s+definition|hdr(?:10\\+?)?|sdr|dv|dolby\\s+(?:vision|atmos)|atmos|\\d{3,4}p|blu[\\s-]?ray|dvd)|web-?(?:dl|rip)|remux|[xh]\\.?26[45]|dubbed|subbed|subtitled|(?:with|without)\\s+(?:\\p{L}+\\s+)?subtitles|in\\s+${TONGUE}|on\\s+tv|box\\s?set|(?:the\\s+)?director['\u2019]?s\\s+cut|extended\\s+(?:cut|edition)|from\\s+the\\s+(?:start|beginning)`
const COPY_LAST = new RegExp(`(?:[\\s,]+(?:please|${COPY}))+$`, "iu")
// After "Copper Lane - " a copy can be said more shortly: "Italian", "English audio", "uncut".
const COPY_SAID = new RegExp(`(?<![\\p{L}\\p{N}])(?:${COPY}|${TONGUE}(?:\\s+(?:audio|dub|version))?|(?:(?:no|${TONGUE})\\s+)?(?:subtitles|subs)|uncut|remastered|please)(?![\\p{L}\\p{N}])\\+?`, "giu")
const JOINERS = new Set("of from in and to called named".split(" "))
const A_NUMBER = new RegExp(`^(?:${NUMBER}|(?:19|20)\\d\\d|${ORDINAL}|s\\d{1,2}(?:e\\d{1,3})?|e\\d{1,3}|\\d{1,2}x\\d{1,3})$`, "iu")
const PLAIN_FOLDER = /^(?:tv|tv ?shows|shows|series|movies|films|media|data|downloads)$/iu
const EXTRAS_FOLDER = /^(?:extras?|trailers?|featurettes|interviews|scenes|deleted scenes|behind the scenes|shorts|samples?|subs|subtitles|other|complete)$/iu
const COLLECTION = /\b(?:collection|trilogy|saga|anthology|box ?set)(?:\s*\(\d{4}\))?$/iu
function spokenTitles(query) {
  const all = query.replace(/[\s?!]+$/u, "").trim().replace(/\s+/gu, " ")
  if (!all || all.length > LONGEST) return []
  const out = [], tried = new Set([query, ...allShorter(query).map((x) => x.title)].map(normalizeTitle))
  const add = (title, { year = null, episode = false, kind, likely = false, counted = "" } = {}) => {
    const name = normalizeTitle(title)
    if (!name || NO_TITLE.test(name) || tried.has(name) || onlyEpisode(title)) return
    tried.add(name)
    out.push({ title, year: year ?? yearInBrackets(title), episode, cut: episode ? counted || "episodes" : "", unsure: true, likely, ...(kind ? { kind } : {}) })
  }
  const isPath = A_PATH.test(all)
  // A film's own folder comes before what is in it and before its collection's, and what is above the library's folder names nothing.
  const folders = isPath ? all.split(/[/\\]+/u).filter(Boolean) : []
  const own = folders.slice(folders.findLastIndex((x) => PLAIN_FOLDER.test(x)) + 1).filter((x) => !SEASON_FOLDER.test(x)), film = own.filter((x) => !EXTRAS_FOLDER.test(x) && !new RegExp(VIDEO, "iu").test(x))
  const names = (film.length ? own.filter((x) => !EXTRAS_FOLDER.test(x)) : own).slice(-3)
  const parts = isPath ? [...names.filter((x) => !COLLECTION.test(x)), ...names.filter((x) => COLLECTION.test(x))] : [all]
  for (const part of parts) {
    const plain = spaced(part.replace(/\s*[[{](?:tmdb|tvdb|imdb)(?:id)?[-=]\w+[\]}]/giu, "").replace(TAGS, ""))
    // "On Blu-ray with subtitles" comes off whole further down, or "on" would stay behind.
    const words = ((!isPath && COPY_LAST.test(plain) ? null : BEFORE_FORMAT.exec(plain)?.[1]) ?? plain).trim()
    if (isPath || words !== part) {
      add(words)
      for (const x of allShorter(words)) add(x.title, x)
    }
    const plainly = words.replace(REQUEST_FIRST, "").replace(COPY_LAST, "")
    const talkOff = (text) => {
      for (const x of withoutTalk(text)) {
        add(x.title, x)
        for (const y of shorterTitles(x.title)) if (y.year && !y.episode) add(y.title, { ...x, year: y.year })
      }
    }
    // Before `talkOff`, which can't tell which season it takes off: "watch Copper Lane season 1".
    const shorter = (text) => { for (const x of allShorter(text)) add(x.title, { ...x, likely: !x.unsure, counted: x.unsure ? "" : x.cut }) }
    talkOff(words) // first, because "Watch Copper Lane pilot" can be of a show called Watch Copper Lane
    const asCopy = words.replace(COPY_LAST, "") // so "Watch Copper Lane 4k" can be too
    if (asCopy !== words) {
      add(asCopy, { likely: true })
      shorter(asCopy)
      talkOff(asCopy)
    }
    // "please watch Watch Copper Lane" can be too, so what a request leaves is tried when it starts with another.
    for (let left = asCopy.replace(ONE_REQUEST, ""), was = asCopy; left !== was && REQUEST_FIRST.test(left); [was, left] = [left, left.replace(ONE_REQUEST, "")]) {
      if (!WATCH_IT.test(was)) continue
      add(left, { likely: true })
      shorter(left)
      talkOff(left)
    }
    if (plainly !== words) {
      add(plainly, { likely: true })
      shorter(plainly)
      talkOff(plainly)
    }
  }
  return out
}
// "Last The Ninth Season episode": every word of that name is one people say around a title, so `withoutTalk` leaves only "Ninth".
const NAME_WITHIN = new RegExp(`^((?:the\\s+)?(?:${LATEST}|last|final|next|new|${ORDINAL})\\s+)(\\S.*?)(?:['\u2019]s)?\\s+${EPISODES}$`, "iu")
function nameWithin(query) {
  const text = query.trim().replace(/\s+/gu, " ").replace(REQUEST_FIRST, "").replace(/[\s?!]+$/u, "").replace(COPY_LAST, "")
  const [, first, rest] = NAME_WITHIN.exec(text) ?? []
  return rest ? [first + rest, rest].map((title) => ({ title, year: yearInBrackets(title), episode: true, cut: "episodes", unsure: true })) : []
}
// The longest comes first, so "New Girl pilot" is New Girl before it is Girl.
function withoutTalk(text) {
  const words = text.split(" "), said = words.map(normalizeTitle)
  const talk = said.map((w) => !w || ABOUT_EPISODES.has(w) || ABOUT_KIND.has(w) || AROUND.has(w) || JOINERS.has(w) || A_NUMBER.test(w))
  const first = talk.indexOf(false) < 0 ? words.length - 1 : talk.indexOf(false), last = talk.lastIndexOf(false) < 0 ? 0 : talk.lastIndexOf(false)
  // What is before "of" is about the title only when it speaks of episodes or a kind: "all episodes of", and not "The Last of Us".
  let from = 0, stop = first + 1
  for (let n = 0; n < first; n += 1) {
    if (!["of", "called", "named"].includes(said[n])) continue
    if (said[n] === "of" && !said.slice(from, n).some((w) => ABOUT_EPISODES.has(w) || ABOUT_KIND.has(w) || A_NUMBER.test(w))) { stop = Math.max(n, from + 1); break }
    from = n + 1
  }
  const starts = [...(from ? [0] : []), ...Array.from({ length: stop - from }, (_, n) => from + n)]
  const out = []
  for (const i of starts) for (let j = words.length; j > Math.max(i, last); j -= 1) {
    const kept = said.slice(i, j), off = [...said.slice(0, i), ...said.slice(j)]
    if (!off.length || !kept[0] || !kept.at(-1) || JOINERS.has(kept[0]) || JOINERS.has(kept.at(-1))) continue
    // "The Ninth Season" is a title when it's what comes after "of".
    if (talk.slice(i, j).every(Boolean) && !kept.every((w) => A_NUMBER.test(w)) && !(from && i === from && j === words.length)) continue
    const episode = off.some((w) => ABOUT_EPISODES.has(w)), kind = off.find((w, n) => ABOUT_KIND.has(w) && !(/^(?:tv|television)$/u.test(w) && /^(?:film|movie)/u.test(off[n + 1])))
    if (!episode && !kind && !/^the (?:new|newest|latest|first|old|original|complete)$/u.test(off.join(" "))) continue
    const whole = words.slice(i, j).join(" "), title = j < words.length ? whole.replace(/(?:['\u2019]s)?[\s,:;-]*$/u, "") : whole
    out.push({ title, year: Number(off.find((w) => /^(?:19|20)\d\d$/u.test(w))) || null, episode, likely: j === last + 1, ...(kind ? { kind: /^(?:film|movie)/u.test(kind) ? "movie" : "series" } : {}) })
  }
  out.sort((x, y) => y.title.length - x.title.length)
  return out.length > 40 ? [...out.slice(0, 20), ...out.slice(-20)] : out
}

// Titles here whose words are all in what was asked, in order, whatever is around them: "Copper Lane Christmas special".
// A slip in one word is allowed for, and so is a name without its subtitle.
// Words anyone uses, which are titles too: "Her", "From", "Home". Alone they aren't taken for one, nor for a slip in another word.
const EVERYDAY = new Set(`about after again also any anyone anything are back been best but can could did does down even ever every find for from funny get give good got had has have
  her here him his home how into its just know less let lets like long look made make many more much need not now off once one only other our out over own play please put really same say see she
  should show some someone something soon stay such sure take tell than that the their them then there these they thing think this those time too two under until use very wait want was watch
  way well were what when where which while who why will with would yes yet you your`.split(/\s+/u))
const HOLIDAY = new Set("christmas xmas holiday halloween thanksgiving easter new year years eve".split(" ")) // "New Year's Eve" too
const CODE = /^(?:s\d{1,2}(?:e\d{1,3})?|e\d{1,3}|\d{1,2}x\d{1,3})$/u
const A_YEAR_WORD = /^(?:19|20)\d\d$/u
const SAME_SHOW = new Set("all both every whole entire full complete everything one original audio dub version edition cut".split(" "))
const CHAT = new Set("hey hi hello ok okay thanks thank cheers tonight today tomorrow later asap quick".split(" "))
// Who it's for, where it's from, what to do with it. No spin-off is known by these: "Copper Lane - Netflix please".
const ASKER = new Set("mum mom dad kids wife husband butler room bedroom kitchen lounge netflix bbc itv hbo disney random unwatched style start continue finish resume rewatch watching best quality".split(" "))
const HOW_MUCH = /^(?:all|both|every|whole|entire|full|complete|everything)$/u // alone after a colon it may be a name: "Copper Lane: Everything"
const ONLY_TONGUE = new RegExp(`^${TONGUE}$`, "iu")
/**
 * Whether the words after "Copper Lane - " are about that show: how much of it, which season, which copy. "Red Moon" and "Red Moon season 1" name another.
 * Calling a show that is here missing is worse than asking about it. So once a season, a kind or a copy is named, only two words of a name in capitals make it another show's:
 * people put anything else there, "mum wants season 1", "Continue season 1". With none of those, a name is what stands after a colon, or in capitals after a dash. "Copper Lane-Red Moon" needs the two words as well.
 */
function describes(text, { colon = false, only = false, hyphen = false } = {}) {
  const about = (w) => w === "uncut" || w === "thing" || SAME_SHOW.has(w) || ABOUT_EPISODES.has(w) || ABOUT_KIND.has(w) || AROUND.has(w) || JOINERS.has(w) || HOLIDAY.has(w) || CHAT.has(w) || ASKER.has(w) || A_NUMBER.test(w)
  const tells = (w) => w === "uncut" || SAME_SHOW.has(w) || ABOUT_EPISODES.has(w) || ABOUT_KIND.has(w) || CODE.test(w)
  // "Copper Lane: Italian" is a copy. "Copper Lane: Italian Moon" isn't.
  const written = text.replace(COPY_SAID, (said, at) => (ONLY_TONGUE.test(said) && normalizeTitle(text.slice(at + said.length)) ? " this " : " uncut ")).split(/\s+/u).filter((w) => normalizeTitle(w))
  const words = normalizeTitle(written.join(" ")).split(" ").filter(Boolean), told = words.some((w) => tells(w) && !(colon && HOW_MUCH.test(w)))
  const isAbout = (w) => normalizeTitle(w).split(" ").every(about), first = written.findIndex((w) => !isAbout(w)), capital = /^[^\p{L}\d]*\p{Lu}/u
  if (only) return first < 0
  if (!told && !hyphen) return !colon && !capital.test(text) // "Copper Lane: Christmas" may be a film
  if (first < 0) return true
  // "Christmas special with the garden", "the one with the garden".
  if (written.slice(0, first).some((w) => normalizeTitle(w).split(" ").some((x) => x === "one" || ABOUT_EPISODES.has(x) || ABOUT_KIND.has(x) || CODE.test(x)))) return true
  // "Grandma Jean wants season 1" goes on in small letters, and a name doesn't.
  if (!written.every((w) => isAbout(w) || capital.test(w) || EVERYDAY.has(normalizeTitle(w)))) return true
  const name = written.slice(first, first + 2)
  return !(name.length === 2 && name.every((w) => capital.test(w) && !isAbout(w)) && name.some((w) => !EVERYDAY.has(normalizeTitle(w))))
}
/** The season or episode someone named, when all else around the show's name is a request, a copy or "all of it". `said` is the show as they said it. */
function partNamed(query, said, name = said) {
  if (/\d/u.test(said)) return null
  const plain = query.replace(REQUEST_FIRST, "").replace(COPY_LAST, "").replace(/(?<![\p{L}\p{N}])(?:all|every)\s+(?:the\s+)?episodes?(?:\s+(?:of|from|in))?(?=\s|$)/giu, " ").trim()
  const words = normalizeTitle(plain), at = [` ${said} `, ` ${said}s `].map((s) => ` ${words} `.indexOf(s)).find((n) => n >= 0) ?? -1
  if (at < 0) return null
  const long = ` ${words} `.startsWith(` ${said}s `, at) ? 1 : 0, off = `${words.slice(0, at)} ${words.slice(at + said.length + long)}`.trim().split(/\s+/u)
  // "Misty y" and "Mist y" are Misty with a slip. "Misty x" may be something else.
  const extra = words.slice(at + said.length + long).trim().split(" ")[0]
  if (extra && (said.at(-1) === extra || said.replace(/ /gu, "") + extra === name.replace(/ /gu, ""))) off.splice(off.indexOf(extra), 1)
  const vague = /^(?:finale|premiere|pilot|opener|specials?|last|latest|newest|new|next|final|penultimate|recent|rest|other)$/u
  if (off.join(" ").replace(COPY_SAID, " ").split(" ").filter(Boolean).some((w) => vague.test(w) || !(SAME_SHOW.has(w) || ABOUT_EPISODES.has(w) || ABOUT_KIND.has(w) || AROUND.has(w) || JOINERS.has(w) || A_NUMBER.test(w)))) return null
  // "First and second season" and "season 1 2" are more than one, and an answer about one of them would mislead.
  const counts = off.filter((w) => A_NUMBER.test(w) && !CODE.test(w) && !A_YEAR_WORD.test(w)).length
  if (counts > off.filter((w) => /^(?:seasons?|series|episodes?|eps?)$/u.test(w)).length) return null
  return episodeIn(plain) && plain
}
function titlesWithin(query, items) {
  if (query.length > LONGEST || A_PATH.test(query)) return []
  const said = normalizeTitle(query).split(" ")
  const about = (w) => ABOUT_EPISODES.has(w) || ABOUT_KIND.has(w) || AROUND.has(w) || JOINERS.has(w) || A_NUMBER.test(w)
  // A reunion is about a show as a special is. It isn't in `about`, because "Reunion" and "Copper Lane: Reunion" are titles.
  const special = (w) => ABOUT_EPISODES.has(w) || CODE.test(w) || w === "reunion"
  // Three letters are too few for a changed one, since Elm isn't Elk. Two swapped are a slip, "Ekl", unless that's a word too: "sci-fi shows" aren't CSI.
  const swapped = (q, t) => q.length === 3 && !/^(?:sci|art|rat|act|cat|own|won|two|tow|era|ear|spa|sap|asp|apt|pat|opt|pot|its|sit|nay|bra|bar|arm|ram|air|leg|gel|use|sue|aim|ian|ina|may|amy)$/u.test(q) && t.length === 3 && [...q].sort().join("") === [...t].sort().join("")
  const possessives = new Set([...query.matchAll(/(?<![\p{L}\p{N}\p{M}])[\p{L}\p{N}\p{M}]+['\u2019\u2018\u02BC\u2032\u0060\u00B4]s(?![\p{L}\p{N}\p{M}])/giu)].map((m) => normalizeTitle(query.slice(0, m.index) + m[0]).split(" ").length - 1))
  // "Elk's Christmas special" is Elk's, where only episode words follow. "Bob's Burgers special", "last week's episode" and "Tom's episode of Elk" aren't Bob's, Week's or Tom's.
  const owners = new Set([...query.replace(COPY_LAST, "").matchAll(/(?<![\p{L}\p{N}\p{M}])(?=([\p{L}\p{N}\p{M}]{3,})['\u2019\u2018\u02BC\u2032\u0060\u00B4]s\s+(.+)$)/giu)].filter(([, , rest]) => {
    const next = normalizeTitle(rest).split(" "), n = next.findIndex((w, i) => !AROUND.has(w) && !HOLIDAY.has(w) && !A_YEAR_WORD.test(w) && !(w === "day" && HOLIDAY.has(next[i - 1])))
    return special(next[n]) && (!["of", "from", "called", "named"].includes(next[n + 1]) || (/^(?:of|from)$/u.test(next[n + 1]) && A_YEAR_WORD.test(next[n + 2] ?? "") && next.length === n + 3))
  }).map((m) => normalizeTitle(m[1])).filter((w) => !EVERYDAY.has(w) && !/^(?:let|today|tonight|yesterday|tomorrow|day|night|week|weekend|month|year)$/u.test(w)))
  // In "Wern reunion" and "Mistyy reunion" only two letters are swapped or one is doubled. A changed letter may be another word: "class reunion" isn't Glass. "Cast" is a word too, not Cats.
  const mixed = (q, t) => q.length >= 4 && t.length >= 4 && !/^casts?$/u.test(q) && editDistance(q, t) === 1 && ([...q].sort().join("") === [...t].sort().join("") || q.replace(/(.)\1/gu, "$1") === t.replace(/(.)\1/gu, "$1"))
  const ownedBy = (q, t) => q.endsWith("s") && owners.has(q.slice(0, -1)) && (q.slice(0, -1) === t || swapped(q.slice(0, -1), t) || (said.includes("reunion") && mixed(q.slice(0, -1), t)))
  // "watch Ekl 4k" is a request for one title, with nothing else in it. Only what `spokenTitles` takes off comes off here, so Jellyseerr was asked too: "my Dune" isn't June.
  const asked = normalizeTitle(query.replace(REQUEST_FIRST, "").replace(COPY_LAST, "").replace(/^the\s+(?:new|newest|latest|first|old|original|complete)\s+/iu, "")).split(" "), alone = asked.length === 1 ? asked[0] : null
  const slip = (q, t) => q.length >= 3 && (t.length >= 4 || swapped(q, t)) && !about(q) && !EVERYDAY.has(q) && !/\d/u.test(q + t) && editDistance(q, t) <= (q.length >= 8 ? 2 : 1)
  // "Copper Lane: Red Moon", "copper lane -red moon" and "Copper Lane - Red Moon" are titles of their own, unless what follows is about the show.
  const wordsIn = (text) => normalizeTitle(text).split(" ").length
  const [, before, mark, after] = /^(.+?)(\s*:(?!\d)\s*|\s+[\u2013-]\s*|[\u2013-]\s+|\s*\u2014\s*)(?=[\p{L}\p{N}])(.+)$/u.exec(query) ?? []
  // "Tonight - Copper Lane 4k" has no title in front.
  const parent = after && !describes(after, { colon: mark.includes(":") }) ? wordsIn(before) : 0
  const ownName = parent && !normalizeTitle(before).split(" ").every((w) => about(w) || EVERYDAY.has(w) || CHAT.has(w)) ? parent : 0
  // So is "Copper Lane-Red Moon". But "Spider-Man" and "Blu-Ray" have such a hyphen inside, so only a title that ends right at it isn't what was asked for.
  // After one word it's part of a name in small letters too, "spider-man season 1", unless a request goes on there: "elk-for mum".
  const asksFirst = (text) => { const w = normalizeTitle(text).split(" ")[0]; return about(w) || /^(?:on|with|by|reunion)$/u.test(w) || EVERYDAY.has(w) || HOLIDAY.has(w) || CHAT.has(w) || ASKER.has(w.replace(/s$/u, "")) || ASKER.has(w) || describes(text, { only: true }) }
  const hyphens = new Map([...query.matchAll(/(?<=[\p{L}\p{N}])[\u2013-](?=\p{L})/gu)].map((m) => [wordsIn(query.slice(0, m.index)), query.slice(m.index + 1)]))
  // One word is taken for a title only where a title stands, first or after "of": "Christmas comedies for kids" isn't about Kids. With a slip or a year, it needs talk of episodes or a kind too.
  const beforeTitle = (at) => said.slice(0, at).every((w) => w.length < 3 || about(w) || EVERYDAY.has(w))
  const stands = (at) => /^(?:of|di|de|del|du|von|called|named)$/u.test(said[at - 1] ?? "") || beforeTitle(at) || (at >= 2 && possessives.has(at - 2) && /^favou?rite$/u.test(said[at - 1]) && beforeTitle(at - 2))
  const found = []
  for (const item of items) {
    const main = /^(.+?)(?::\s|\s[\u2013\u2014-]\s)/u.exec(item.title ?? "")?.[1]
    for (const name of new Set([bareTitle(item.title), ...(main ? [bareTitle(main)] : [])])) {
      const words = name.split(" ")
      if ((words.length === 1 && (words[0].length < 3 || said.length === 1 || EVERYDAY.has(words[0]))) || words.length > said.length || words.every(about)) continue
      for (let at = 0; at + words.length <= said.length; at += 1) {
        const here = said.slice(at, at + words.length), exact = here.join(" ") === name, off = [...said.slice(0, at), ...said.slice(at + words.length)]
        if (!exact && !(here.every((w, n) => w === words[n] || (!possessives.has(at + n) && slip(w, words[n])) || ownedBy(w, words[n])) && (words.length === 1 ? here[0].length >= 4 || swapped(here[0], words[0]) : here.some((w, n) => w === words[n] || (owners.has(words[n]) && w === `${words[n]}s`))))) continue
        const dated = off.some((w) => /^(?:19|20)\d\d$/u.test(w)) && off.some((w) => !about(w)) // "Lantern Out 2015" is a name of its own
        if (words.length === 1 && (!stands(at) || ((!exact || dated) && here[0] !== alone && !off.some((w) => (w === "reunion" ? exact || here[0].length === 3 || ownedBy(here[0], words[0]) || mixed(here[0], words[0]) : special(w) || ABOUT_KIND.has(w)))))) continue // "class reunion" isn't Glass
        if (words.length === 1 && dated && /^(?:19|20)\d\d$/u.test(said[at + 1] ?? "") && !query.includes(`(${said[at + 1]})`) && !ownedBy(here[0], words[0])) continue // and so is "Harbour 2049"
        const joined = hyphens.get(at + words.length)
        if (joined && !(words.length === 1 ? asksFirst(joined) : describes(joined, { hyphen: true }))) continue
        if (parent && at === 0 && words.length === parent) continue // "Tomorrow: Red Moon" isn't the show Tomorrow
        if (ownName && (at + words.length <= ownName || (at > 0 && !(at === ownName && describes(said.slice(at + words.length).join(" "), { only: true }))))) continue
        if (/^(?:\d{1,3}|ii|iii|iv|v|vi)$/u.test(said[at + words.length] ?? "")) continue // "Tin Compass 2" is another film
        const kind = off.find((w) => ABOUT_KIND.has(w) && !/^(?:tv|television)$/u.test(w)), episode = off.some((w) => /^(?:seasons?|episodes?|eps?|pilot|finale|s\d{1,2}(?:e\d{1,3})?|e\d{1,3}|\d{1,2}x\d{1,3})$/u.test(w))
        if (kind && item.kind !== (/^(?:film|movie)/u.test(kind) ? "movie" : "series")) continue
        if (episode && item.kind !== "series") continue
        found.push({ name, said: here.join(" "), exact, at, end: at + words.length, episode, title: item.title, kind: item.kind, year: Number(off.find((w) => /^(?:19|20)\d\d$/u.test(w))) || null })
      }
    }
  }
  // A slip counts for less only where the same words are a title as they are: "Coper Lane Christmas special" may be Copper Lane or Lane Christmas.
  const exact = found.filter((x) => x.exact), sure = [...exact, ...found.filter((x) => !x.exact && !exact.some((y) => y.at <= x.at && y.end >= x.end))]
  return sure.filter((x) => !sure.some((y) => y.name !== x.name && (y.exact || !x.exact) && ` ${y.name} `.includes(` ${x.name} `)))
}

/**
 * The longest name from `spokenTitles` that is here, requested or known to Jellyseerr, or else what `titlesWithin` finds. For when nothing else was found, and only
 * ever to ask about. The shelf is read once and Jellyseerr is asked all at once, so many readings take no longer than one.
 */
async function spokenMatch({ title, kind }, tracked, notes, { askSeerr = true } = {}) {
  const readings = title ? spokenTitles(title) : []
  if (!title) return null
  const fits = (x, k) => (!kind || kind === "any" || k === kind) && (!x.kind || k === x.kind) && (!x.episode || k === "series")
  const askJellyfin = JELLYFIN.url && JELLYFIN.apiKey && !silentJellyfin(notes) && !notes.some((n) => n.startsWith("jellyfin_spelling_unchecked"))
  const ask = async (query, wholeList) => (await jellyfin("/Items", { timeoutMs: JELLYFIN_TITLE_MS, wholeList, query: { IncludeItemTypes: "Series,Movie", Recursive: true, Fields: "ProviderIds", ...query } }))?.Items ?? []
  let silent = null
  const search = (query) => askSeerr ? seerr("/search", { query: { query, page: 1 }, timeoutMs: SHORTER_SEARCH_MS }).then((b) => b?.results ?? [], (e) => { silent = e; return [] }) : []
  // The likeliest have no such words left at the end: "The Last Harbour" in "The Last Harbour tv show all episodes".
  // Those with no request left in front come first, or "please watch ..." would use up the places. A title can start with "Watch", so the others follow.
  const likely = readings.filter((x) => x.likely), clean = likely.filter((x) => !REQUEST_FIRST.test(x.title) && withoutTalk(x.title).every((y) => !y.likely))
  const asked = [...new Set([...readings.slice(0, 3), ...clean.slice(0, 4), ...likely.slice(0, 4), ...readings.slice(-3)])]
  const readShelf = askJellyfin ? jellyfinShelf(tracked, ask).catch((e) => { notes.push(jellyfinSilent(e)); return [] }) : []
  const onShelf = (list) => [...tracked, ...list.map((j) => ({ kind: j.Type === "Series" ? "series" : "movie", title: j.Name }))].filter((c) => !kind || kind === "any" || c.kind === kind)
  if (!readings.length && !titlesWithin(title, onShelf(await readShelf)).length) return null
  const [shelf, itself, ...results] = await Promise.all([readShelf, search(title), ...asked.map((x) => search(x.title))])
  const kindOf = (r) => (r.mediaType === "tv" ? "series" : "movie"), named = (x) => (r) => r.mediaType !== "person" && namesOf(r).includes(bareTitle(x.title))
  if (silent && !notes.some((n) => n.startsWith("requests_unavailable"))) notes.push(`requests_unavailable: Jellyseerr didn't answer a search for part of this title (${silent.message}), so a request for it may be missing here.`)
  // "The New Mutants" is a film's whole name, not the newest Mutants.
  if (itself.some((r) => named({ title })(r) && (!kind || kind === "any" || kindOf(r) === kind))) return null
  const here = onShelf(shelf)
  const catalogue = catalogueOf(readings.filter((x) => asked.includes(x)).map((x) => ({ ...x, results: results[asked.indexOf(x)] })), kind, here)
  for (const reading of readings) {
    const x = reading.cut === "episodes" ? { ...reading, cut: partNamed(title, bareTitle(reading.title)) ?? reading.cut } : reading
    const known = (results[asked.indexOf(reading)] ?? []).filter((r) => named(x)(r) && fits(x, kindOf(r)))
    if (here.some((c) => bareTitle(c.title) === bareTitle(x.title) && fits(x, c.kind))) {
      const found = await findLibraryCandidates(x.title, kind, tracked, { shelf })
      const matches = found.filter((c) => c.match !== "subject" && (bareTitle(c.title) === bareTitle(x.title) || shelf.some((j) => j.Id === c.jellyfin_id && bareTitle(j.Name) === bareTitle(x.title))) && fits(x, c.kind)).map((c) => ({ ...c, match: saysOther(x, c) ?? (yearFits(c, x.year) ? "token" : "other_year") }))
      if (matches.length) return { asked: x, matches: [...matches.filter((c) => c.match === "token"), ...matches.filter((c) => c.match !== "token")], known, catalogue }
    }
    if (!known.length) continue
    const requests = await Promise.all(known.filter((r) => r.mediaInfo).map((r) => findExistingRequest(r.id, kindOf(r), false, SHORTER_SEARCH_MS).catch((e) => {
      if (!notes.some((n) => n.startsWith("requests_unavailable"))) notes.push(`requests_unavailable: Jellyseerr didn't say whether "${r.title ?? r.name}" is requested (${e.message}).`)
    })))
    return { asked: x, known, catalogue, matches: requests.filter((r) => r?.hasRequest).map((r) => ({ kind: r.type === "tv" ? "series" : "movie", title: r.media.title ?? x.title, tmdb_id: r.media.tmdbId, match: "request" })) }
  }
  const within = titlesWithin(title, here), matches = []
  const names = [...new Set(within.map((x) => x.title))].slice(0, 5)
  for (const [index, found] of (await Promise.all(names.map((name) => findLibraryCandidates(name, kind, tracked, { shelf })))).entries()) {
    for (const n of found.notes ?? []) if (!notes.includes(n)) notes.push(n)
    for (const c of found) {
      const x = within.find((w) => w.title === names[index] && w.kind === c.kind && (w.title === c.title || shelf.some((j) => j.Id === c.jellyfin_id && j.Name === w.title)))
      if (x && c.match !== "subject" && !matches.some((m) => candidateKey(m) === candidateKey(c))) matches.push({ ...c, match: yearFits(c, x.year) ? "token" : "other_year" })
    }
  }
  if (!matches.length) return null
  // "Ekl season 1" is Elk with a slip, and still about season 1. Where it may be Kel too, no one show's season is the answer.
  const parts = within.map((w) => (w.kind === "series" ? partNamed(title, w.said, w.name) : null)), part = parts.every(Boolean) ? parts[0] : null
  const one = matches.every((m) => bareTitle(m.title) === bareTitle(matches[0].title))
  return { asked: { title: one ? matches[0].title : within[0].said, year: within[0].year, episode: Boolean(part) || within.every((x) => x.episode), cut: part ?? "episodes", unsure: true }, matches, known: [], catalogue }
}

/**
 * What is here under nearly this name, compared whole: "PaperMoth", "Papr Mth" and very short names fit nothing word by word.
 * For when nothing else was found, and only ever to ask about.
 */
async function nearlyNamed({ title, kind }, tracked, notes, { askSeerr = true } = {}) {
  const readings = [{ title }, ...allShorter(title ?? "").filter((x) => !x.unsure)].filter((x) => /^[a-z\d]{3,80}$/u.test(unspaced(x.title)))
  if (!readings.length) return []
  const ofKind = (k) => !kind || kind === "any" || k === kind
  const askJellyfin = Boolean(JELLYFIN.url && JELLYFIN.apiKey) && !silentJellyfin(notes) && !notes.some((n) => n.startsWith("jellyfin_spelling_unchecked"))
  const ask = async (query, wholeList) => (await jellyfin("/Items", { timeoutMs: JELLYFIN_TITLE_MS, wholeList, query: { IncludeItemTypes: "Series,Movie", Recursive: true, Fields: "ProviderIds", ...query } }))?.Items ?? []
  const shelf = askJellyfin ? await jellyfinShelf(tracked, ask).catch((e) => { notes.push(jellyfinSilent(e)); return [] }) : []
  const here = [...tracked, ...shelf.map((j) => ({ kind: j.Type === "Series" ? "series" : "movie", title: j.Name }))].filter((c) => ofKind(c.kind))
  // Another number is another title: "Paper Moth 2" and "Paper Moth II".
  const numbers = (name) => bareTitle(name).split(" ").map((w) => (/^(?:ii|iii|iv|v|vi|vii|viii|ix|x)$/u.test(w) ? w : w.replace(/\D+/gu, " ").trim())).filter(Boolean).join(" ")
  const sought = [] // the names said so far, longest first
  for (const x of readings) {
    sought.push(x.title)
    const said = unspaced(x.title), names = new Map()
    for (const c of here.filter((i) => !x.episode || i.kind === "series")) {
      const name = unspaced(bareTitle(c.title)), most = Math.min(said.length, name.length) < 6 ? 1 : 2
      if (name.length < 3 || Math.abs(name.length - said.length) > most || numbers(c.title) !== numbers(x.title)) continue
      const far = editDistance(said, name)
      if (far <= most) names.set(bareTitle(c.title), far)
    }
    if (!names.size) continue
    // A title of exactly that name, which nobody here has, is the one they mean.
    const known = await Promise.all((askSeerr ? sought : []).map((name) => seerr("/search", { query: { query: name, page: 1 }, timeoutMs: SHORTER_SEARCH_MS })
      .then((b) => (b?.results ?? []).some((r) => r.mediaType !== "person" && ofKind(r.mediaType === "tv" ? "series" : "movie") && namesOf(r).some((n) => unspaced(n) === unspaced(name)) && !namesOf(r).some((n) => names.has(n))), () => false)))
    if (known.some(Boolean)) return []
    const nearest = [...names].sort((a, b) => a[1] - b[1]).slice(0, 3)
    const found = await Promise.all(nearest.map(async ([name]) => (await findLibraryCandidates(name, kind, tracked, { askJellyfin: askJellyfin && !silentJellyfin(notes) })).filter((c) => c.match !== "subject" && bareTitle(c.title) === name && (!x.episode || c.kind === "series"))))
    return found.flat().map((c) => ({ ...c, match: saysOther(x, c) ?? (yearFits(c, x.year) ? "fuzzy" : "other_year") }))
  }
  return []
}

// A film found by its name can also have that name in its overview, and is listed once.
const notAmong = (list) => { const taken = new Set(list.map(candidateKey)); return (c) => !taken.has(candidateKey(c)) }

// The season and episode in the words that came off, as numbers. Null for more than one, or an episode with no season.
const COUNTED = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"]
function episodeIn(cut) {
  const short = cut.toLowerCase()
    .replace(new RegExp(`(${ORDINAL})\\s+(s|e)(?:eason|eries|pisode|p)\\b`, "gu"), (_, n, what) => `${what}${ORDINALS.indexOf(n) + 1 || parseInt(n, 10)}`)
    .replace(/[a-z]+/gu, (w) => (COUNTED.includes(w) ? COUNTED.indexOf(w) : w))
    .replace(/\b(?:season|series)\.?\s*(?=\d)/gu, "s").replace(/\b(?:episode|ep)\.?\s*(?=\d)/gu, "e").replace(/\b(\d+)x(\d+)/gu, "s$1e$2")
  const seasons = [...short.matchAll(/s(\d+)/gu)], episodes = [...short.matchAll(/e(\d+)/gu)]
  const several = /\d\s*(?:,\s*and|,|-|\u2013|&|\+|and|or|to|through)\s*\d/u.test(short)
  if (seasons.length !== 1 || episodes.length > 1 || several || /\b(?:season|series|episode|ep)s?\b/u.test(short)) return null
  return { season: Number(seasons[0][1]), episode: episodes.length ? Number(episodes[0][1]) : null }
}

// The episodes Jellyfin has files for, as [season, episode]. One file can hold several.
async function jellyfinEpisodes(show) {
  const id = show.jellyfin_id ?? (await findInJellyfin("series", { title: show.title, tmdbId: show.tmdb_id, tvdbId: show.tvdb_id }, JELLYFIN_TITLE_MS))?.Id
  if (!id) return []
  const { Items = [] } = await jellyfin("/Items", { query: { ParentId: id, IncludeItemTypes: "Episode", Recursive: true, IsMissing: false, Fields: "Path" }, timeoutMs: JELLYFIN_TITLE_MS }) ?? {}
  return Items.filter((e) => e.Path).flatMap((e) => Array.from({ length: Math.max(1, (e.IndexNumberEnd ?? e.IndexNumber) - e.IndexNumber + 1 || 1) }, (_, n) => [e.ParentIndexNumber, e.IndexNumber + n]))
}

/** A show on the shelf needn't have the episode they named. So this asks Sonarr, then Jellyfin when Sonarr doesn't have it. */
async function episodeAsked(cut, show, { askJellyfin = true, sonarrRead = true } = {}) {
  if (!show) return { on_shelf: null, say: "Whether the episode they named is on the shelf isn't known yet." }
  const title = `${show.title}${show.year && !show.title.includes(String(show.year)) ? ` (${show.year})` : ""}`
  const unknown = (why = "") => ({ on_shelf: null, say: `${why}This is about ${title} as a whole. It doesn't say whether the episode they named is on the shelf.` })
  const asked = episodeIn(cut)
  if (!asked) return unknown()
  const listed = show.service_id ? await sonarr("/episode", { query: { seriesId: show.service_id }, timeoutMs: SHORTER_SEARCH_MS }).catch(() => null) : []
  if (!Array.isArray(listed)) return unknown("Sonarr didn't answer. ")
  const aired = (e) => Boolean(e.airDateUtc) && Date.parse(e.airDateUtc) <= Date.now()
  const sonarrKnows = show.service_id || sonarrRead // without it, only a yes from Jellyfin counts
  const inJellyfin = async () => (!JELLYFIN.url || !JELLYFIN.apiKey ? [] : askJellyfin ? withinTime(jellyfinEpisodes(show)).catch(() => null) : null)

  if (asked.episode === null) {
    const season = listed.filter((e) => e.seasonNumber === asked.season)
    const have = new Set(season.filter((e) => e.hasFile).map((e) => e.episodeNumber))
    const out = new Set([...have, ...season.filter(aired).map((e) => e.episodeNumber)])
    // For a request: an episode with no date isn't one to wait for, unless none of the season has aired. `off` is when Sonarr won't look for some of it, and `elsewhere` is what only Jellyfin has and Sonarr has off.
    const inSonarr = () => (sonarrKnows ? { in_sonarr: { here: have.size, aired: out.size, listed: season.length > 0, missing: season.filter((e) => out.has(e.episodeNumber) && !have.has(e.episodeNumber)).map((e) => e.id), off: season.some((e) => !have.has(e.episodeNumber) && e.monitored === false),
      elsewhere: season.filter((e) => !e.hasFile && have.has(e.episodeNumber) && e.monitored === false).map((e) => e.id),
      airs: season.length > 0 && (!out.size || season.some((e) => Date.parse(e.airDateUtc) > Date.now())) } } : {})
    if (!out.size || have.size < out.size) {
      const more = await inJellyfin()
      if (!more) return { ...unknown("Jellyfin couldn't be asked. "), ...inSonarr() }
      for (const [s, n] of more) if (s === asked.season) { have.add(n); out.add(n) }
    }
    if (!sonarrKnows && !have.size) return unknown("Sonarr couldn't be asked. ")
    if (!season.length && !have.size) return { on_shelf: false, ...inSonarr(), say: `Nothing here lists a season ${asked.season} of ${title}.` }
    if (!season.length) return { on_shelf: true, ...inSonarr(), say: `Season ${asked.season} of ${title}: ${have.size} on the shelf. How many there are isn't known.` }
    const starts = season.map((e) => e.airDate ?? e.airDateUtc?.slice(0, 10)).filter(Boolean).sort()[0]
    if (!out.size) return { on_shelf: false, can_search: false, ...inSonarr(), say: `None of season ${asked.season} of ${title} has aired yet${starts ? `: it starts on ${starts}` : ", and Sonarr has no air date for it"}.` }
    return { on_shelf: have.size > 0, can_search: out.size > have.size, ...inSonarr(), say: `Season ${asked.season} of ${title}: ${have.size} of ${out.size} aired episodes are on the shelf.` }
  }

  // Releases can number a show their own way, and Sonarr knows both.
  const one = listed.find((e) => e.seasonNumber === asked.season && e.episodeNumber === asked.episode)
    ?? listed.find((e) => e.sceneSeasonNumber === asked.season && e.sceneEpisodeNumber === asked.episode)
  const code = sxe({ seasonNumber: asked.season, episodeNumber: asked.episode })
  const name = `${code}${one && sxe(one) !== code ? ` (${sxe(one)} in Sonarr)` : ""} of ${title}`
  if (one?.hasFile) return { on_shelf: true, say: `${name} is on the shelf.` }
  const more = await inJellyfin()
  if (!sonarrKnows && !more?.some(([s, n]) => s === asked.season && n === asked.episode)) return unknown("Sonarr couldn't be asked. ")
  if (!more) return { on_shelf: null, say: `Sonarr doesn't have ${name}, and Jellyfin couldn't be asked.` }
  if (more.some(([s, n]) => (s === asked.season && n === asked.episode) || (one && s === one.seasonNumber && n === one.episodeNumber))) return { on_shelf: true, say: `${name} is on the shelf.` }
  if (!one) return { on_shelf: false, say: `Nothing here lists ${name}.` }
  const when = aired(one) ? "" : one.airDateUtc ? `: it airs on ${one.airDate ?? one.airDateUtc.slice(0, 10)}` : ", and Sonarr has no air date for it"
  return { on_shelf: false, can_search: aired(one), say: `${name} isn't on the shelf${when}.` }
}

const sonarrWasRead = (notes) => !(notes ?? []).some((n) => n.startsWith("library_unavailable") || n.startsWith("title_resolution_failed"))
const silentJellyfin = (notes) => (notes ?? []).some((n) => n.startsWith("jellyfin_unavailable"))

/** Which show a title with an episode in it means, for when the words as they are found nothing. `show` when it's sure, `near`
 *  when they have to be asked, and null when nothing fits. It only reads, and asks a silent Jellyfin no second time. */
async function showNamed(a, library, { askJellyfin, askSeerr, preferShelved = false, catalogue = [] }) {
  if (!a.title || a.tmdb_id || a.request_id || a.kind === "movie") return null
  const either = finaleOrShow(a.title, library)
  if (either) return { cut: "episodes", askJellyfin, near: either }
  const look = { askJellyfin, askSeerr, preferShelved, catalogue }
  return await showOf(a, library, shorterTitles(a.title), look) ?? showOf(a, library, looserTitles(a.title), look)
}

async function showOf(a, library, titles, look) {
  const shorter = titles.filter((x) => x.episode), { askSeerr, preferShelved } = look
  const sonarrRead = sonarrWasRead(library.notes)
  let films = null, { askJellyfin } = look
  for (const { title, year, cut, unsure } of shorter) {
    const found = await findLibraryCandidates(title, a.kind, library, { askJellyfin })
    if (silentJellyfin(found.notes)) look.askJellyfin = askJellyfin = false
    const titled = found.filter((c) => c.match !== "subject")
    if (!titled.some((c) => c.kind === "series")) {
      // "Star Wars Episode 1" is a film, and "S01E02" never is.
      if (titled.length && !episodeIn(cut)) films ??= { cut, askJellyfin, near: titled.map((c) => ({ ...c, match: "other_kind" })) }
      continue
    }
    const named = (c) => c.kind === "series" && bareTitle(c.title) === bareTitle(title)
    const sure = titled.filter((c) => named(c) && (!year || (c.year && sameYear(c.year, year))))
    // "The Office (US)" picks that one. Plain "The Office" can mean either, so it doesn't pick the one without a bracket.
    const bracketed = normalizeTitle(title) !== bareTitle(title)
    const only = [sure, bracketed ? sure.filter((c) => normalizeTitle(c.title) === normalizeTitle(title)) : [], preferShelved ? sure.filter(shelved) : []].find((l) => l.length === 1)
    if (only && !unsure) return { cut, show: only[0], askJellyfin, sonarrRead }
    // One that only has the words, or is of another year, may not be it, so what else has them is looked up too.
    if (askSeerr && !sure.length) {
      const results = await seerr("/search", { query: { query: title, page: 1 }, timeoutMs: SHORTER_SEARCH_MS }).then((b) => b?.results ?? [], (e) => { look.catalogue.missed = e; return [] })
      look.catalogue.push(...catalogueResults({ title, year, episode: true }, results, a.kind))
    }
    return { cut, askJellyfin, near: titled.map((c) => ({ ...c, match: c.kind !== "series" ? "other_kind" : named(c) && !sure.includes(c) ? "other_year" : unsure ? "token" : c.match })) }
  }
  // Known to Jellyseerr: by another of its names, or requested and not in Sonarr yet.
  for (const { title, year, cut, unsure } of askSeerr ? shorter : []) {
    const results = await seerr("/search", { query: { query: title, page: 1 }, timeoutMs: SHORTER_SEARCH_MS }).then((b) => b?.results ?? [], (e) => { look.catalogue.missed = e; return null })
    if (!results) break
    if (!look.catalogue.length) look.catalogue.push(...catalogueOf([{ title, year, episode: true, results }], a.kind, library))
    const hit = results.filter((x) => x.mediaInfo && x.mediaType === "tv").map((x) => ({ ...shelfItem(x, null), original: x.originalName }))
      .find((i) => [i.title, i.original].some((n) => normalizeTitle(n ?? "") === normalizeTitle(title)) && sameYear(i.year, year))
    if (!hit) continue
    const show = library.find((c) => c.kind === "series" && c.tmdb_id && c.tmdb_id === hit.tmdb_id) ?? { kind: "series", service_id: null, title: hit.title, year: hit.year, tmdb_id: hit.tmdb_id }
    return { cut, askJellyfin, ...(unsure ? { near: [{ ...show, match: "token" }] } : { sonarrRead, show }) }
  }
  return films
}

// "S01E05" with an id names only the episode, so the id says all there is about the title.
// Read a piece at a time: one pattern for the whole would take forever on "s1-s1-s1-…".
const EPISODE_PIECE = new RegExp(`^(?:${JOINS})?(?:the\\s+)?(?:${LOOSE}|(?:last|latest|newest|new|next)\\s+(?:episode|ep))(?![\\p{L}\\p{N}])${BETWEEN}*`, "iu")
function onlyEpisode(title) {
  let left = title.trim()
  if (!left || left.length > LONGEST) return false
  while (left) {
    const piece = EPISODE_PIECE.exec(left)
    if (!piece) return false
    left = left.slice(piece[0].length)
  }
  return true
}
// Nothing in the title given fits the one the id is for. It can still be the same one under another name.
const ONLY_A_NUMBER = new RegExp(`^(?:${EPISODE}|(?:last|latest|newest|new|next)\\s+(?:episode|ep))$`, "iu") // "season 2" is no show's name, and "the ninth season" can be
const FROM_EPISODE = new RegExp(`[\\s([-]+(?:${S01E02}(?![a-z\\d])|${FORMAT}).*$`, "iu") // "Copper Lane S01E05 The Heist" names its episode too
const NEWEST = "(?:the\\s+)?(?:last|latest|newest|new|next|final)\\s+(?:season|series|episode|ep)|(?:the\\s+)?(?:season|series)\\s+finale"
const NEWEST_AFTER = new RegExp(`\\s+(?:${NEWEST})\\s*$`, "iu"), NEWEST_BEFORE = new RegExp(`^(?:${NEWEST})\\s+of\\s+`, "iu")
const unspaced = (title) => normalizeTitle(title ?? "").replace(/\bvolume\b/gu, "vol").replace(/\s+/gu, "") // "SWAT" is "S.W.A.T.", "911" is "9-1-1", and "Volume 1" is "Vol. 1"
// normalizeTitle leaves only the 2 of "Брат 2", so names in another script are compared letter for letter.
const inAnotherScript = (title) => /(?![\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}])\p{L}/u.test(title)
const letters = (title) => title.normalize("NFKD").replace(/(\p{Script=Latin})\p{M}+/gu, "$1").normalize("NFC").toLowerCase().replace(/ё/gu, "е").replace(/&/gu, " and ").replace(/\bthe\s+/gu, "").replace(/[^\p{L}\p{M}\p{N}]+/gu, "") // Russian is often typed without the ё
// `strictly` is for a request, where a wrong title costs most: "Naruto 疾風伝" is a show of its own.
function sameName(a, b, strictly) {
  if (a.trim() && a.trim() === b.trim()) return true // "$" is a film
  if (strictly && (inAnotherScript(a) || inAnotherScript(b))) return Boolean(letters(a)) && letters(a) === letters(b)
  if (!unspaced(a) || unspaced(a) !== unspaced(b)) return false
  if (inAnotherScript(a) && inAnotherScript(b)) return letters(a) === letters(b)
  return inAnotherScript(a) === inAnotherScript(b) || /[a-z]/u.test(unspaced(a))
}
// TMDB calls both shows "The Office", so the country in "The Office (US)" is checked against where it's from.
// Without brackets it has to stand out in capitals: "Beneath Us" is a film of its own.
function withoutItsCountry(asked, countries) {
  const [, name, bracketed, bare] = /^(.+?)\s+(?:\(\s*([A-Za-z]{2}|[Uu]\.[SKsk]\.|[Uu][Ss][Aa])\s*\)|([A-Z]{2}|U\.[SK]\.|USA))\s*$/u.exec(asked) ?? []
  const code = (bracketed ?? bare)?.replace(/\./gu, "").toUpperCase()
  return name && (bracketed || /\p{Ll}/u.test(name)) && countries.includes({ UK: "GB", USA: "US" }[code] ?? code) ? name : asked
}
// `media` is what Jellyseerr says of the title, for a request.
function namesOther(asked, title, kind, year, media = null) {
  if (!asked || !title || onlyEpisode(asked)) return false
  const start = asked.replace(FROM_EPISODE, "").trim()
  const latest = new Date().getFullYear() + 2 // the 2049 of "Blade Runner 2049" is no year
  const read = allShorter(asked).filter((x) => !(x.year > latest) && !x.unsure)
  const shorter = read.filter((x) => !x.year || (year && x.year === year)).flatMap((x) => [x.title, x.title.replace(FROM_EPISODE, "")])
  const fits = [asked, start, ...shorter]
  // With words like these gone, what is left has to be the whole title: "Epic Movie" is not Epic Tails.
  // The loosest readings are held to that too, and one with a year may be another film: "Winter of 2019" is not the Winter of 1984.
  // "S01E05 1944" is of the show 1944, though a number like that is read as a year.
  const whole = [...fits, asked.replace(EPISODE_BEFORE, ""), ...[NEWEST_AFTER, NEWEST_BEFORE].map((words) => start.replace(words, ""))]
  const actual = String(title).replace(/\s*\((?:19|20)\d\d\)\s*$/u, "")
  const { originalTitle: original, countries = [] } = media ?? {}
  const names = [String(title), actual, ...(original ? [original, `${actual} ${original}`, `${original} ${actual}`] : [])]
  return ![...whole, ...whole.map((t) => withoutItsCountry(t, countries))].some((t) => names.some((name) => sameName(t, name, Boolean(media))))
}
// The library and Jellyseerr can date one title differently, and either year is its own.
const fitsNoYear = (asked, title, kind, years, media) => years.every((year, n) => (n > 0 && !year) || namesOther(asked, title, kind, year, media))
const yearsOf = (c) => [c.year, c.other_year, releasedIn(heardAbout(c) ?? {})]
const idIsFor = (asked, title) => `This is about ${title}, which the id is for. The title given with it was "${asked}".`

// What people say around a name to pick an episode, so "first episode of Copper Lane" and "Copper Lane episode 3" leave only the name.
const ONE_OF = new RegExp(`^(?:the\\s+)?${ORDINAL}\\s+${EPISODES}\\s+of\\s+(?=\\S)`, "iu"), NTH_EPISODE_AFTER = new RegExp(`[\\s,:-]+(?:episode|ep)\\.?\\s*${NUMBER}$`, "iu")
const SEASON_FINALE = new RegExp(`(\\s(?:season|series)\\s+${NUMBER})\\s+finale$`, "iu") // "Season 2 finale" keeps its season, which can be in a name
const withoutEpisode = (asked) => [REQUEST_FIRST, COPY_LAST, FROM_EPISODE, EPISODE_BEFORE, SOME_OF, ONE_OF, NEWEST_BEFORE, SOME_AFTER, NEWEST_AFTER, NTH_EPISODE_AFTER]
  .reduce((text, words) => text.replace(words, "").trim(), asked.replace(/[\s?!]+$/u, "").replace(SEASON_FINALE, "$1"))

/**
 * Whether the words give the name of another show here, though they also fit the id's.
 * "Copper Lane Season 2 finale" with the id of Copper Lane can be of a show called Copper Lane Season 2, if there is one.
 * "Latest episode of The Ninth Season" can be of a show or a season, and "Signal 1988 S01E02" of Signal 1988 or of Signal, from 1988:
 * those are unclear by themselves, so they count as another's when what is here can't be read. "Last episode of Copper Lane" never does.
 */
async function anotherShowFits(asked, { title, tmdb_id, year }, read = () => readLibrary("series")) {
  if (!asked || !title || asked.length > LONGEST) return false
  const sure = allShorter(asked).filter((x) => x.episode && !x.unsure), its = (name) => sure.some((x) => sameName(x.title, name))
  const undated = (name) => name.replace(/\s*\((?:19|20)\d\d\)\s*$/u, "")
  const plain = undated(title), dated = `${plain} ${year}`
  const unclear = onlyEpisode(asked)
    ? its(title) ? [] : sure.map((x) => x.title).filter((t) => !ONLY_A_NUMBER.test(t))
    : year && (its(plain) || its(title)) && unspaced(asked).includes(unspaced(dated)) && !new RegExp(`[([]\\s*${year}`, "u").test(asked) ? [dated] : []
  const spelled = (name) => (inAnotherScript(name) ? letters(name) : unspaced(name))
  const longer = (name) => spelled(name).includes(spelled(plain)) && ![title, plain, dated].some((own) => sameName(name, own))
  // What follows "S01E05" is the episode's own name: "Copper Lane S01E05 Return to Copper Lane".
  const all = spaced(asked).trim(), start = all.replace(FROM_EPISODE, ""), text = spelled(start).includes(spelled(plain)) ? start : all
  const wordings = [text.split(/\s+/u), text.replace(/['\u2019]s(?![\p{L}\p{N}])/gu, "").split(/[\s-]+/u)] // "Copper Lane Season 2's last episode", "Season 2-episode 3"
  const said = (name) => wordings.some((words) => words.some((_, i) => words.slice(i).some((_, n) => sameName(words.slice(i, i + n + 1).join(" "), name))))
  const names = (name) => unclear.some((n) => sameName(n, name)) || [name, undated(name)].some((n) => longer(n) && said(n))
  const same = (c) => (tmdb_id && c.tmdb_id ? c.tmdb_id === tmdb_id : c.title === title)
  const other = (shows) => shows.some((c) => c.kind === "series" && !same(c) && names(c.title))
  const rest = withoutEpisode(asked), left = longer(rest) ? [rest] : []
  const unsure = left.length + unclear.length > 0
  const library = await read().catch(() => null)
  if (library && other(library)) return true
  if (unsure && (!library || library.notes?.length)) return true
  const looks = [...new Set([plain, ...left, ...unclear])]
  // One that is only requested counts too. Jellyseerr also keeps a record of titles it knows nothing of (1) or that were deleted (7).
  const requested = Promise.all(looks.map((query) => seerr("/search", { query: { query, page: 1 }, timeoutMs: SHORTER_SEARCH_MS })))
    .then((all) => all.flatMap((r) => r.results).filter((r) => r.mediaType === "tv" && r.mediaInfo && ![1, 7].includes(r.mediaInfo.status))
      .flatMap((r) => [r.name, r.originalName].filter(Boolean).map((name) => ({ kind: "series", tmdb_id: r.id, title: name })))).catch(() => null)
  const shelved = Promise.all(looks.map((n) => findLibraryCandidates(n, "series", library ?? withNotes([], [])))).catch(() => null) // Jellyfin's too
  const [asks, found] = await Promise.all([requested, shelved])
  return other([...(asks ?? []), ...(found ?? []).flat()]) || (unsure && (!asks || !found || found.some((f) => f.notes?.length)))
}

/**
 * The title given isn't the id's, and still names it: with a slip, without its subtitle, or by its original name.
 * Only for what the id is for already, and only when nothing else has that name: "Alien" is not Alien: Romulus.
 */
async function sameByAnotherName(asked, { kind, title, tmdb_id, year }, read = readLibrary) {
  if (!asked || !title || !tmdb_id || asked.length > LONGEST) return false
  const shorter = allShorter(asked).filter((x) => !x.year || (year && x.year === year))
  if (kind === "series" && (sameName(asked, title) || shorter.some((x) => x.longer && sameName(x.longer, title)))) return true
  // "Latest Copper Lane episode" can be of a show called Latest Copper Lane, so that name is looked for too.
  const uncertain = kind === "series" ? shorter.find((x) => x.longer && sameName(x.title, title)) : undefined
  const readings = [...new Set([asked, asked.replace(FROM_EPISODE, "").trim(), ...shorter.filter((x) => !x.unsure).map((x) => x.title)])].filter(Boolean)
  const slip = (q, t) => q.length >= 5 && t.length >= 5 && !/\d/u.test(q + t) && editDistance(q, t) <= (q.length >= 8 ? 2 : 1)
  const misspelled = (q, t) => q.length === t.length && q.every((w, n) => w === t[n] || slip(w, t[n])) && q.some((w, n) => w === t[n]) && q.some((w, n) => w !== t[n])
  const mainOf = (of) => /^(.+?)(?::\s|\s[\u2013\u2014-]\s)/u.exec(of)?.[1]
  const main = mainOf(title)
  // Only a year comes off: "Quarry Row" is not Quarry Row (UK).
  const close = (name, of) => misspelled(normalizeTitle(name).split(" "), normalizeTitle(of.replace(/\s*\((?:19|20)\d\d\)\s*$/u, "")).split(" "))
  const spoken = kind === "series" ? [...nameWithin(asked), ...spokenTitles(asked)] : []
  const unsafe = shorter.filter((x) => x.unsure && !x.longer)
  const episode = [...shorter, ...spoken].find((x) => x.episode && x.kind !== "movie" && (!x.year || (year && x.year === year))
    && !unsafe.some((y) => sameName(x.title, y.title)) && (sameName(x.title, title) || (!inAnotherScript(x.title + title) && close(x.title, title))))
  let name = episode?.title ?? uncertain?.title ?? readings.find((t) => !inAnotherScript(t + title) && (close(t, title) || (main && normalizeTitle(main).includes(" ") && sameName(t, main))))
  let original = null
  if (!name) {
    original = (await findExistingRequest(tmdb_id, kind, true).catch(() => null))?.media.originalTitle
    name = original && !sameName(original, title) ? readings.find((t) => sameName(t, original, true)) : null
  }
  if (!name) return false
  // "Reef Pirates" is as good a name for any film of that series, and a slip can be as close to a second title.
  // "Copper Lane: Behind the Scenes" is about Copper Lane, so it doesn't make that name unsure.
  const about = (n) => sameName(n, title) || Boolean(original && sameName(n, original))
  const fits = (of) => [of, mainOf(of)].some((n, isMain) => n && !(isMain && about(n)) && (sameName(name, n) || close(name, n)))
  const ours = (k, id) => k === kind && id === tmdb_id
  // A longer name fits the words better than the id's, and a shorter one worse: "latest Signal 1988 episode" is not of Signal.
  const within = (n) => unspaced(n) !== unspaced(name) && unspaced(name).includes(unspaced(n))
  const names = episode ? [...new Set([name, asked, ...shorter.map((x) => x.title), ...spoken.map((x) => x.title)])].filter((n) => unspaced(n).includes(unspaced(name))) : uncertain ? [name, uncertain.longer] : [name]
  const named = (n) => episode && names.some((t) => sameName(t, n))
  // Episode wording identifies a show, not the film with the same name.
  const filmOfShow = (k, n) => episode && k === "movie" && about(n)
  const here = async () => {
    const library = await read()
    if (library.notes?.length) return null
    const found = await Promise.all(names.map((n) => findLibraryCandidates(n, "any", library))) // Jellyfin's too
    return found.some((f) => f.notes?.length) ? null : [...library, ...found.flat()]
  }
  const searched = async () => {
    const answers = await Promise.all(names.map((n) => seerr("/search", { query: { query: n, page: 1 }, timeoutMs: SHORTER_SEARCH_MS })))
    return answers.every((a) => Array.isArray(a?.results)) ? answers.flatMap((a) => a.results) : null
  }
  const [library, known] = await Promise.all([here().catch(() => null), searched().catch(() => null)])
  if (!library || library.some((c) => !ours(c.kind, c.tmdb_id) && !filmOfShow(c.kind, c.title) && (named(c.title) || fits(c.title) || (!(episode && within(c.title)) && !namesOther(asked, c.title, c.kind, c.year))))) return false
  return Boolean(known) && !known.some((r) => r.mediaType !== "person" && !ours(r.mediaType === "tv" ? "series" : "movie", r.id)
    && [r.title, r.name, r.originalTitle, r.originalName].some((n) => n && !filmOfShow(r.mediaType === "tv" ? "series" : "movie", n)
      && (named(n) || fits(n) || ((uncertain || episode) && !(episode && within(n)) && !namesOther(asked, n, r.mediaType === "tv" ? "series" : "movie", releasedIn(r) || null)))))
}

/**
 * What the id's title was first called, when that is the title given: "La casa de papel" for Money Heist. Null when it isn't,
 * when the words also name another show here, or when Jellyseerr doesn't say.
 * Only asked once the title it has now doesn't fit, so nothing else waits for it, and its silence is no news about the request.
 */
async function givenItsFirstName(asked, { kind, title, tmdb_id }, years, read) {
  if (!asked || !title || !tmdb_id || !kind) return null
  const detail = heardOf({ kind, tmdb_id }), path = numberPath({ kind, tmdb_id }), unsaid = waits.getStore()?.unsaid
  // One answer waits for this once, however many of its parts ask.
  if (!detail && (unsaid?.has(path) || outages.getStore()?.silent || seerrSaid.getStore()?.silent)) return null
  return outages.run(noOutages(), async () => {
    const said = detail ?? (await findExistingRequest(tmdb_id, kind, true, SHORTER_SEARCH_MS).catch(() => { unsaid?.add(path) }))?.media
    const first = said?.originalTitle ?? said?.originalName
    const all = [...years, said?.year ?? releasedIn(said ?? {})], other = (t) => fitsNoYear(t, title, kind, all, { originalTitle: first })
    // "Latest La casa de papel episode" is of that show too, unless one here is called Latest La casa de papel.
    const ofShow = () => kind === "series" && allShorter(asked).some((x) => x.episode && x.title && (!x.year || all.includes(x.year)) && !other(x.title))
    if (!first || (other(asked) && !ofShow())) return null
    const anothers = kind === "series" && await Promise.all([title, first].map((name) => anotherShowFits(asked, { title: name, tmdb_id, year: years[0] }, read)))
    return anothers && anothers.includes(true) ? null : first
  })
}

/**
 * Asked with an id and a title that has an episode in it: the id says which show, and the title which episode.
 * `whichOther` is for playing: when the title is another show that is here, `either` has both to ask about.
 */
async function byIdWithEpisode(a, ask, library, { whichOther = false } = {}) {
  if (!a.title || !(a.tmdb_id || a.jellyfin_id || a.request_id)) return null
  const bare = onlyEpisode(a.title)
  const first = EPISODE_BEFORE.exec(a.title)
  const steps = bare ? [{ title: "", year: null, episode: true, cut: a.title }] : [
    ...(first ? [{ title: a.title.slice(first[0].length).trim(), year: null, episode: true, cut: first[0] }] : []),
    ...allShorter(a.title).filter((x) => x.episode),
  ]
  if (!steps.length) return null
  // Some names end like a season, as "Open Season 2" does.
  const whole = (title) => [normalizeTitle(title ?? ""), bareTitle(title)].includes(normalizeTitle(a.title))
  if (a.tmdb_id && (await library().catch(() => [])).some((c) => c.tmdb_id === a.tmdb_id && whole(c.title))) return null
  const { title: _, ...bareId } = a, rest = { ...bareId, names_episode: a.title } // so the number is more likely a show's
  const what = (x) => x.request ?? (isInJellyfin(x) ? x.library_matches[0] : x)
  // TMDB numbers films and shows apart, so one id can be both, and "S01E02" is never a film.
  const showOnly = steps.some((x) => episodeIn(x.cut))
  let found = showOnly && a.tmdb_id && !a.request_id && !a.kind ? await ask({ ...rest, kind: "series" }) : null
  if (!found || what(found).kind !== "series" || !(found.found || what(found).title)) found = await ask(rest).catch((e) => { if (!a.request_id) throw e })
  const unread = (found?.notes ?? []).filter((n) => /^(?:library|jellyfin)_unavailable/u.test(n))
  if (a.request_id && (!found || found.found === false || found.reason === "no_matching_request")) return { gone: true } // so the title is all there is
  if (what(found).kind === "movie" && (showOnly || (what(found).title && namesEpisode(a.title, what(found).title)))) return whole(what(found).title) || isItsName(a.title, what(found)) ? { found } : { film: what(found), notes: unread }
  // Nobody has the film and nobody requested it, so requesting it is no advice for somebody who named an episode.
  const [film, ...more] = found.reason === "no_matching_request" ? heardByNumber(a) : []
  if (film?.kind === "movie" && film.title && !more.length && (showOnly || namesEpisode(a.title, film.title)) && ![film.title, film.original].some((t) => t && whole(t)) && !isItsName(a.title, film)) return { film: { ...film, in_library: false }, notes: unread }
  const { kind, tmdb_id, tvdb_id, jellyfin_id } = what(found)
  if (kind !== "series" || found.reason === "which_title") return { found }
  const known = what(found).title || !tmdb_id ? null : (await findExistingRequest(tmdb_id, "series", true, SHORTER_SEARCH_MS).catch(() => null))?.media
  const title = what(found).title ?? known?.title
  // The status keeps the title in its request, and playing keeps it on top.
  if (known?.title) found = found.request ? { ...found, request: { ...found.request, title, year: found.request.year ?? known.year } } : { ...found, title }
  if (whole(title)) return { found }
  const tracked = await library().catch((e) => withNotes([], [`library_unavailable: ${e.message}`]))
  const show = tracked.find((c) => c.kind === "series" && tmdb_id && c.tmdb_id === tmdb_id) ?? { kind, service_id: null, jellyfin_id: a.jellyfin_id ?? jellyfin_id, title: title ?? "that show", tmdb_id, tvdb_id }
  // A year in the title tells two shows apart, and a show that is only requested can come with its name alone.
  const year = what(found).year ?? show.year ?? known?.year
    ?? (!known && tmdb_id && steps.some((x) => x.year) ? (await findExistingRequest(tmdb_id, "series", true, SHORTER_SEARCH_MS).catch(() => null))?.media.year : undefined)
  const stepOf = (name) => steps.find((x) => name && (!x.year || (year && x.year === year)) && !namesOther(x.title, name, "series", year))
  let named = bare ? steps[0] : stepOf(title)
  const firstName = !named && namesOther(a.title, title, "series", year) ? await givenItsFirstName(a.title, { kind, title, tmdb_id }, [year]) : null
  named ??= stepOf(firstName)
  const { cut } = named ?? steps.findLast((x) => episodeIn(x.cut)) ?? steps[0]
  // It can be the same show under another name, so this only says so.
  const other = !named && !firstName && namesOther(a.title, title, "series", year)
  if (other && whichOther && !a.kind && !a.request_id) {
    const names = [...new Set(steps.map((x) => x.title).filter(Boolean))].slice(0, 4)
    const here = (await Promise.all(names.map((name) => findLibraryCandidates(name, "series", tracked).catch(() => [])))).flat().filter((c) => names.some((name) => sameName(name, c.title) || bareTitle(c.title) === normalizeTitle(name))
      && candidateKey(c) !== candidateKey(show) && !(tmdb_id && c.tmdb_id === tmdb_id) && !(show.jellyfin_id && c.jellyfin_id === show.jellyfin_id))
    if (here.length) return { either: [{ ...show, kind: "series", title, match: "id_only" }, ...here.filter((c, n) => here.findIndex((d) => candidateKey(d) === candidateKey(c)) === n).map((c) => ({ ...c, match: "title_only" }))], notes: tracked.notes ?? [] }
  }
  if (other) found = { ...found, notes: [...(found.notes ?? []), idIsFor(a.title, title)] }
  return { found, episode: await episodeAsked(cut, show, { askJellyfin: !silentJellyfin(found.notes), sonarrRead: sonarrWasRead(tracked.notes) }) }
}
// Jellyseerr's search is loose, so a request it finds for a title with an episode in it needn't be the show, or even a show.
const episodeUnread = (a, request) => {
  if (!a.title || a.tmdb_id || a.request_id || normalizeTitle(request.title ?? request.media?.title ?? "") === normalizeTitle(a.title)) return false
  const isShow = request.kind === "series" || request.type === "tv"
  return allShorter(a.title).some((x) => x.episode && (isShow || episodeIn(x.cut)))
}
const isRequest = (asked, id) => Boolean(asked && id) && [asked, id].map((x) => String(x).replace(/^jellyseerr:/, "")).every((x, _, [first]) => x === first)
// An id counts only when it's the one that was found: an old request id falls back to a search, which can find another title.
const foundById = (a, { id, tmdb_id }) => Boolean(a.tmdb_id && a.tmdb_id === tmdb_id) || isRequest(a.request_id, id)
/**
 * A title with an episode in it, and a number that is a film's: may the show meant have that number too, with Jellyseerr not
 * having answered for it? A refusal is what it gives for a film's number asked for as a show, unless its search has that show.
 */
async function showUnheard(asked, film) {
  const show = { kind: "series", tmdb_id: film.tmdb_id }, heard = heardOf(show)
  if (heard) return false
  const names = filmNames(film)
  if (isItsName(asked, film) || (namesEpisode(asked, film.title ?? "") && names.some((n) => !onlyEpisode(asked) && !namesOther(asked, n, "movie", film.year)))) return false
  if (heard === undefined) return true
  const shows = onlyEpisode(asked) ? [] : [...new Set(allShorter(asked).filter((x) => x.episode && x.title).map((x) => x.title))].slice(0, 4)
  // "play Harbour Lights" lists no Harbour Lights, so the barest name is asked too.
  if (shows.length) shows.push(...[barestOf(asked)].filter((x) => !shows.includes(x)))
  try {
    await Promise.all(shows.map((query) => listedOf(show) || seerr("/search", { query: { query, page: 1 }, timeoutMs: SHORTER_SEARCH_MS })))
  } catch { return true }
  return listedOf(show)
}
const canBeEpisode = (asked) => Boolean(onlyEpisode(asked)) || allShorter(asked).some((x) => x.episode && x.title)
const filmNames = (film) => [film.title, film.original ?? heardOf({ kind: "movie", tmdb_id: film.tmdb_id })?.originalTitle].filter(Boolean)
/** Some films are named like an episode, as "Open Season 2" and "Extreme 4x4" are, and may be listed by another name. */
const isItsName = (asked, film) => [asked, ...spokenTitles(asked).map((x) => x.title)].some((t) => {
  const rest = ` ${normalizeTitle(asked)} `.replace(` ${normalizeTitle(t)} `, " ")
  return !EPISODE_WORD.test(rest) && !NEWEST_BEFORE.test(rest) && !NEWEST_AFTER.test(rest) && filmNames(film).some((n) => sameName(t, n) || sameName(t, bareTitle(n)))
})
// The status found it on Jellyfin's shelf, and neither Sonarr nor Radarr has it, or one of them couldn't be asked.
const isInJellyfin = ({ reason }) => ["only_in_jellyfin", "in_jellyfin"].includes(reason)
const filmNotShow = ({ title }) => `The id is for the film${title ? ` ${title}` : ""}, and they named an episode. Ask which they mean, then call again with the id, kind "movie" and no title for the film, or with only the title for the show.`

// What each tool says with the episode added.
const statusWithEpisode = (found, { say }) => ({ ...found, episode_asked: say, ...(found.diagnosis?.summary ? { diagnosis: { ...found.diagnosis, summary: `${say} ${found.diagnosis.summary}` } } : {}) })
const playWithEpisode = (found, { on_shelf: there, can_search, say }) => ({ ...found, episode_asked: say,
  ...(found.playable && there === false ? { playable: false, play_url: null, reason: "episode_not_on_shelf", human_action_required: false, next: can_search ? "media_search_now" : null } : {}) })

// A year with a show can be its first or a later season's.
const yearFits = (c, year) => sameYear(c.year, year) || (c.kind === "series" && c.year < year)
const SHORTER_SEARCH_MS = 5000 // an extra look, so it never holds up the answer for long

// Some titles end in a year or a number of their own, so the words are tried as they are first, and one piece at a time is
// left off until a title is known. `more` is what Jellyseerr finds then, and `unsure` says it couldn't be asked.
async function resolveAsked(query, kind, tracked, raw, unavailable = false) {
  const asIs = { asked: { title: query, year: yearInBrackets(query), episode: false }, more: [], unsure: false }
  const shorter = allShorter(query)
  const known = (results, title, episode) => results.some((x) => { const i = shelfItem(x, null); return (kind === "any" || i.kind === kind) && (!episode || i.kind === "series") && normalizeTitle(i.title) === normalizeTitle(title) })
  if (known(raw, query)) return { ...asIs, resolution: await resolveTitle(query, kind, tracked) }
  const library = tracked ?? await readLibrary(kind)
  const found = await findLibraryCandidates(query, kind, library)
  const byTitle = (list, episode) => list.some((c) => c.match !== "subject" && (!episode || c.kind === "series"))
  const either = finaleOrShow(query, library)
  if (either) return { ...asIs, resolution: await resolutionOf(found.notes ? withNotes(either, found.notes) : either, query, kind) }
  // "The 2015 Season Finale" is the Season Finale of 2015 before it is The Finale of 2015, which has the same words.
  const ofItsYear = found.some((c) => c.match === "exact") ? null
    : shorter.find((x) => x.year && !x.episode && !x.unsure && library.some((c) => bareTitle(c.title) === bareTitle(x.title) && c.year && sameYear(c.year, x.year) && !saysOther(x, c)))
  if (byTitle(found) && !ofItsYear) return { ...asIs, resolution: await resolutionOf(found, query, kind) }

  const notes = new Set(found.notes ?? [])
  let unsure = unavailable, second = null, sure = false
  for (const asked of ofItsYear ? [ofItsYear, ...shorter] : shorter) {
    const [again, more] = await Promise.all([
      findLibraryCandidates(asked.title, kind, library, { askJellyfin: ![...notes].some((n) => n.startsWith("jellyfin_unavailable")) }), // one long wait is enough
      unsure ? [] : seerr("/search", { query: { query: asked.title, page: 1 }, timeoutMs: SHORTER_SEARCH_MS }).then((b) => b?.results ?? [], () => { unsure = true; return [] })])
    for (const n of again.notes ?? []) notes.add(n)
    const step = { asked, again, more }
    if (byTitle(again, asked.episode) || known(more, asked.title, asked.episode)) { second = step; sure = true; break }
    if (!second && (again.length || more.length)) second = step
  }
  if (!sure) {
    const heard = [...notes], spoken = await spokenMatch({ title: query, kind }, library, heard, { askSeerr: !unsure }).catch(() => null)
    for (const n of heard) notes.add(n)
    if (spoken) second = { asked: spoken.asked, again: [...spoken.matches.filter((c) => c.match !== "request"), ...found.filter(notAmong(spoken.matches))], more: [...(second ? catalogueResults({ title: second.asked.title }, second.more, kind) : []), ...(spoken.catalogue ?? [])].map((c) => c.from.result).concat(spoken.known) }
  }
  if (!second && !shorter.length) {
    if (notes.size && !found.notes) Object.defineProperty(found, "notes", { value: [...notes] })
    return { ...asIs, unsure, resolution: await resolutionOf(found, query, kind) }
  }
  const { asked, again, more } = second ?? { asked: shorter[0], again: [], more: [] }
  // Only a show has episodes, and a title of another year may not be theirs: both are listed, as what they are.
  const label = (c) => (c.match === "subject" ? c.match : asked.episode && c.kind !== "series" ? "other_kind" : saysOther(asked, c) ?? (yearFits(c, asked.year) ? c.match : "other_year"))
  const labelled = again.map((c) => ({ ...c, match: label(c) }))
  const last = (c) => c.match.startsWith("other_")
  const matches = labelled.length ? [...labelled.filter((c) => !last(c)), ...labelled.filter(last)] : [...found]
  if (notes.size) Object.defineProperty(matches, "notes", { value: [...notes] })
  const resolution = await resolutionOf(matches, asked.title, kind)
  if (unsure) resolution.notes = [...resolution.notes, `jellyseerr_unavailable: Jellyseerr didn't answer the search for "${asked.title}", so a title nobody here has may be missing.`]
  return { asked, more, unsure, resolution }
}

// "Finale of 2015" is the show Finale from 2015 or an episode of the show 2015. With both here, they're asked which.
function finaleOrShow(title, library) {
  const x = allShorter(title).find((t) => t.show)
  if (!x || library.some((c) => bareTitle(c.title) === normalizeTitle(title))) return null
  const own = library.filter((c) => bareTitle(c.title) === bareTitle(x.title) && c.year && sameYear(c.year, x.year)), shows = library.filter((c) => c.kind === "series" && bareTitle(c.title) === x.show)
  return own.length && shows.length ? [...own, ...shows].map(({ overview, ...c }) => ({ ...c, match: "token" })) : null
}

// ------------------------------------------------------------- tool: search

// Browsing by genre or year reads many pages, so it keeps the longer time this tool has.
export const mediaSearch = (a) => (a.kind === "book" ? bookSearch(a) : waitingOnce(() => noticing(() => searchFor(a)), { ms: 170_000, questionMs: a.query ? undefined : TIMEOUT_MS }))
async function searchFor(a) {
  if (a.author) throw new ServiceError("bad_arguments", "author is for books. Pass kind: \"book\" with it.")
  const kind = a.kind ?? "any"
  const limit = Math.min(Math.max(a.limit ?? 12, 1), 20)
  const onShelf = a.on_shelf // true | false | undefined(any)
  let shelfNotes = []
  const library = await readLibrary(kind).catch((e) => { shelfNotes = [`library_unavailable: ${e.message}`]; return null })
  if (library) shelfNotes = library.notes
  let raw = []
  let source, silent = null

  if (a.query) {
    source = "title_search"
    const body = await seerr("/search", { query: { query: a.query, page: 1 }, timeoutMs: SHORTER_SEARCH_MS }).catch((e) => { silent = e; return null })
    raw = body?.results ?? []
  } else {
    source = "discover"
    const keywordIds = []
    for (const kw of a.keywords ?? []) {
      const hit = await seerr("/search/keyword", { query: { query: kw, page: 1 } })
      const exact = (hit.results ?? []).find((k) => k.name.toLowerCase() === kw.toLowerCase()) ?? (hit.results ?? [])[0]
      if (exact) keywordIds.push(exact.id)
    }
    const genreIds = (a.genres ?? [])
      .map((name) => Number(Object.entries(TMDB_GENRES).find(([, v]) => v.toLowerCase() === String(name).toLowerCase())?.[0]))
      .filter((n) => Number.isFinite(n))
    const [yMin, yMax] = a.year_range ?? []
    const paths = kind === "series" ? ["/discover/tv"] : kind === "movie" ? ["/discover/movies"] : ["/discover/movies", "/discover/tv"]
    // One page of discover is ~20 popular titles, of which only a couple are
    // usually on this shelf — answering "what cozy autumn films do we own?" from
    // that reads as though the shelf is nearly empty. When the caller filters by
    // shelf state, walk further pages until enough matches accumulate.
    const maxPages = onShelf === undefined ? 1 : 5
    for (const p of paths) {
      const isTv = p.endsWith("/tv")
      for (let page = 1; page <= maxPages; page += 1) {
        const q = { page, sortBy: a.sort === "release_year" ? "primary_release_date.desc" : "popularity.desc" }
        if (genreIds.length) q.genre = genreIds.join(",")
        if (keywordIds.length) q.keywords = keywordIds.join(",")
        if (yMin) q[isTv ? "firstAirDateGte" : "primaryReleaseDateGte"] = `${yMin}-01-01`
        if (yMax) q[isTv ? "firstAirDateLte" : "primaryReleaseDateLte"] = `${yMax}-12-31`
        const body = await seerr(p, { query: q })
        const results = body.results ?? []
        raw.push(...results.map((r) => ({ ...r, mediaType: isTv ? "tv" : "movie" })))
        const matchesSoFar = raw.filter((r) => shelfItem(r, library).on_shelf === onShelf).length
        if (results.length === 0 || page >= (body.totalPages ?? 1) || matchesSoFar >= limit) break
      }
    }
  }

  // Partial and typo-tolerant library match, so a half-remembered title still
  // finds what is tracked. Lookup candidates appear only when the library has none.
  const { resolution, asked, more, unsure } = a.query ? await resolveAsked(a.query, kind, library ?? undefined, raw, Boolean(silent))
    .catch((e) => ({ resolution: { library_matches: [], lookup_candidates: [], not_in_library: null, notes: [`title_resolution_failed: ${e.message}`] }, asked: { title: a.query, year: null }, more: [], unsure: true }))
    : { resolution: null, asked: null, more: [], unsure: false }
  if (library && resolution && !resolution.library_matches.some((c) => c.match !== "subject")) {
    const heard = [...(resolution.notes ?? [])], nearly = await nearlyNamed({ title: a.query, kind }, library, heard, { askSeerr: !silent }).catch(() => [])
    Object.assign(resolution, { library_matches: [...nearly, ...resolution.library_matches.filter(notAmong(nearly))], notes: heard })
  }
  silent ??= outages.getStore().first
  if (silent && resolution && !resolution.notes?.some((n) => n.startsWith("requests_unavailable"))) resolution.notes = [...(resolution.notes ?? []), `requests_unavailable: Jellyseerr couldn't be asked (${silent.message}); search results may be incomplete.`]
  let there = [], unread = false
  const aside = [] // told at the end: what is only about other titles changes nothing before
  if (library && resolution) {
    const names = [{ title: a.query }, ...datedNames(a.query).filter((x) => !x.unsure), ...(asked.title === a.query ? [] : [asked])]
    const catalogue = catalogueOf(names.map(({ title, year = null, episode = false }) => ({ title, year, episode, results: [...raw, ...more] })), kind, [])
    const fitting = { lookups: resolution.lookup_candidates, catalogue, given: catalogue.length ? [] : onlyGiven(names.map((x) => x.title), [...raw, ...more], kind, asked.year) }
    const told = [...(resolution.notes ?? []), ...(library.notes ?? [])], before = told.length, left = []
    // With the very title found, the answer doesn't wait for what only Jellyfin's whole list has.
    const found = onShelf === undefined && resolution.library_matches.some((c) => c.match === "exact")
    const read = !found || await shelfReadBriefly(library)
    const { here, known, guessed } = read ? await catalogueAside(fitting, resolution.library_matches, library, told, a) : { here: [], known: [], guessed: null }
    resolution.library_matches = withHere(withOtherNames(tenOf(resolution.library_matches, [], left), fitting), here, left)
    resolution.lookup_candidates = notKnown(resolution.lookup_candidates, known)
    // Whatever else matched, a result isn't called missing when Jellyfin has it.
    if (raw.concat(more).some((r) => ["movie", "tv"].includes(r.mediaType) && !shelfItem(r, [...library, ...resolution.library_matches], library.unread).on_shelf)) {
      const late = !silentJellyfin(told) && !(read && (onShelf !== undefined || await shelfReadBriefly(library)))
      if (late) { unread = true; told.push("Jellyfin was too slow to say what else it has, so an item whose on_shelf is null may be here under another name.") } else {
        there = (await allHere(library, told)).filter(shelved)
        await numberShows(raw.concat(more).filter((r) => r.mediaType === "tv").map((r) => ({ ...shelfItem(r, null), from: { result: r } })), there, told, resolution.lookup_candidates)
      }
    }
    aside.push(...told.slice(before), ...(guessed ? [guessed] : []), ...moreFit(left))
  } else if (resolution) resolution.library_matches = tenOf(resolution.library_matches)
  const again = more.filter((r, i) => ![...raw, ...more.slice(0, i)].some((x) => x.id === r.id && x.mediaType === r.mediaType) && yearFits(shelfItem(r, library), asked.year))

  let items = [...raw, ...again].filter((r) => r.mediaType !== "person").map((r) => {
    const item = shelfItem(r, library && [...library, ...(resolution?.library_matches ?? [])], library?.unread)
    if (item.on_shelf) return item
    const isIt = (x, m) => isCatalogued({ ...shelfItem(x, null), from: { result: x } }, m), mine = there.filter((m) => isIt(r, m))
    // One in Jellyfin with neither number nor year can be any of the titles of that name.
    const sure = mine.some((m) => m.tmdb_id || m.tvdb_id || m.year || [...raw, ...again].filter((x) => isIt(x, m)).length === 1)
    return sure ? { ...item, on_shelf: true, shelf_state: "available" } : mine.length || ((unread || numberedBySonarr.get(r) === null) && item.shelf_state === "not_on_shelf") ? { ...item, on_shelf: null, shelf_state: "unknown_library_unreadable" } : item
  })
  if (kind !== "any") items = items.filter((i) => i.kind === kind)
  if (a.year_range) {
    const [lo, hi] = a.year_range
    items = items.filter((i) => i.year && (!lo || i.year >= lo) && (!hi || i.year <= hi))
  }
  // Before the shelf filter, which would hide that the title they named isn't there.
  const which = resolution ? whichTheyMean(a, { ...asked, unsure: unsure || Boolean(silent) }, resolution, items, library ?? []) : null
  const [language, episode] = await Promise.all([which && onShelf !== false ? languageOfFound(which) : null,
    asked?.episode && (resolution.library_matches.length || which.tracked.length) ? episodeAsked(asked.cut, which.tracked.length === 1 ? which.tracked[0] : null, { askJellyfin: !silentJellyfin(resolution.notes), sonarrRead: Boolean(library) && sonarrWasRead(library.notes) }) : null])
  if (onShelf !== undefined) items = items.filter((i) => i.on_shelf === onShelf)
  if (a.sort === "release_year") items.sort((x, y) => (y.year ?? 0) - (x.year ?? 0))

  const partly = resolution?.notes?.some((n) => !lookupUnread(n))
  return {
    source,
    ...(episode ? { episode_asked: episode.say } : {}),
    ...(language ? { before_saying_ready: language } : {}),
    matched: items.length,
    items: items.slice(0, limit),
    ...(resolution ? { library_matches: resolution.library_matches, lookup_candidates: resolution.lookup_candidates, notes: [...(resolution.notes ?? []), ...aside] } : shelfNotes.length ? { notes: shelfNotes } : {}),
    applied_filters: { kind, year_range: a.year_range ?? null, genres: a.genres ?? [], keywords: a.keywords ?? [], on_shelf: onShelf ?? "any" },
    // So the agent never claims something is missing when the filter caused it:
    note: resolution?.library_matches.length ? `library_matches lists items already tracked in Sonarr/Radarr (or on the Jellyfin shelf) whose titles match, best first, then any whose overview names what was asked. match: subject means the overview matched (matched_overview), not the title. match: other_year means the title fits but not the year they gave. match: other_kind means it is a film, and they named an episode or season. match: other_name means it is here under another name than the one they gave.${resolution.library_matches.some((c) => c.also_called) ? ` ${SAY_BOTH}` : ""}`
      : items.length === 0 && resolution?.lookup_candidates.length ? `Nothing in ${partly ? "the part of the library that answered (see notes)" : "the library"} matches; lookup_candidates are TVDB/TMDB titles that ${partly ? "may not be" : "are not"} in the library.`
      : items.length === 0 && silent ? "No matches in the sources that answered; Jellyseerr may know more."
      : items.length === 0 && (shelfNotes.length || resolution?.notes?.some(lookupUnread)) ? "No matches in the sources that answered (see notes); the one that didn't may know more." : items.length === 0 ? "No matches for these filters; looser year_range, genres or keywords may find more." : null,
  }
}

// "On the shelf" sounds ready to watch, though the file can start in a dub (#182). So a title searched by name says which
// language it starts in when that isn't the original, or isn't certain. When it isn't clear which title they mean, it says
// where to look instead.
async function languageOfFound({ meant, near, matches }) {
  if (!JELLYFIN.url || !JELLYFIN.apiKey) return null
  // A title found only by its description is a guess, so it's never answered for.
  if (!meant.length && !near.length && !matches.some(shelved)) return null
  // The very title they named isn't on the shelf, and another one is: a warning about that one would sound like an answer.
  if (!meant.length || meant.length > 2) return "On the shelf doesn't say which language a title starts in. Once you know which one they mean, media_request_status does."
  const said = await Promise.all(meant.map(async (m) => {
    const say = await languageOf(m)
    return say && `${m.title}${m.year && !m.title.includes(String(m.year)) ? ` (${m.year})` : ""}: ${say}`
  }))
  return said.filter(Boolean).join(" ") || null
}

const shelved = (c) => Boolean(c.has_file || c.in_jellyfin)

/** Which titles a search can mean: `tracked` are those in the library, `meant` those of them on the shelf. */
function whichTheyMean(a, asked, resolution, items, library) {
  const [lo, hi] = a.year_range ?? []
  const inYears = (c) => !c.year || ((!lo || c.year >= lo) && (!hi || c.year <= hi))
  // Sonarr names a remake with its year, "The Kite Show (2019)", and that is the same title. A year they gave has to fit.
  const dated = (c) => !asked.year || Boolean(c.year)
  const ofThatKind = (c) => !asked.episode || c.kind === "series"
  const named = (c) => bareTitle(c.title) === bareTitle(asked.title) && ofThatKind(c) && dated(c) && yearFits(c, asked.year)
  const ofThatYear = (c) => dated(c) && sameYear(c.year, asked.year)
  const matches = resolution.library_matches.filter(inYears)
  const titled = matches.filter((m) => m.match !== "subject")
  // From the whole library: a name typed with its year isn't a match for the same title without one.
  const sameName = [...library.filter(inYears), ...titled.filter((m) => !m.service_id)].filter(named)
  const exact = sameName.some(ofThatYear) ? sameName.filter(ofThatYear) : sameName
  const isExact = (c) => exact.some((e) => candidateKey(e) === candidateKey(c))
  // Jellyseerr also finds a title by its other names, which the library doesn't know.
  const isSame = (i, c) => i.kind === c.kind && ((i.tmdb_id && i.tmdb_id === c.tmdb_id) || (i.tvdb_id && i.tvdb_id === c.tvdb_id))
  const otherNames = library.filter((c) => !titled.some((m) => candidateKey(m) === candidateKey(c)) && items.some((i) => i.on_shelf && isSame(i, c)))
  const close = [...titled, ...otherNames].filter((c) => !isExact(c))
  // The title they named may be one the library doesn't have at all.
  const elsewhere = !exact.some(ofThatYear) && ((asked.unsure && (asked.year || asked.episode)) || items.some((i) => !i.on_shelf && named(i) && ofThatYear(i)))
  // With an episode named, a film that fits the words too may be the one: "Star Wars Episode 1" isn't The Clone Wars.
  const orAFilm = asked.episode && !exact.length && (matches.some((m) => m.match === "other_kind") || items.some((i) => i.kind === "movie" && matchKind(asked.title, i.title)))
  const tracked = elsewhere || orAFilm ? [] : exact.length ? exact : close.filter((c) => ofThatKind(c) && ofThatYear(c))
  return { tracked, meant: tracked.filter(shelved), near: close.filter(shelved), matches }
}

async function languageOf(m) {
  if (!m.service_id) return `It was read from Jellyfin and not ${m.kind === "series" ? "Sonarr" : "Radarr"}, so the language it starts in wasn't checked.`
  const entity = await arrFor(m.kind)(`/${m.kind === "series" ? "series" : "movie"}/${m.service_id}`, { timeoutMs: STARTS_IN_MS }).catch(() => null)
  if (!entity) return "Which language it starts in couldn't be read."
  const { not_known, tell_them, not_certain } = await startsIn(m.kind, entity) ?? {}
  return [not_known, tell_them, not_certain].filter(Boolean).join(" ")
}

// ------------------------------------------------------------ tool: request

// Resolve by TMDB id against the title itself rather than scanning the request
// list: this household has over a thousand requests, so a page-limited scan
// silently misses older ones and would file a duplicate.
async function findExistingRequest(tmdbId, kind, includeUnrequested = false, timeoutMs = TIMEOUT_MS) {
  const kinds = kind ? [kind] : ["movie", "series"]
  let silent = null
  for (const k of kinds) {
    let detail
    try {
      detail = await seerr(`/${k === "series" ? "tv" : "movie"}/${tmdbId}`, { timeoutMs })
    } catch (e) {
      // It says 500, not 404, for an id TMDB doesn't have, such as a film's id asked for as a show.
      if (seerrDown(e)) silent = e
      continue
    }
    const info = detail?.mediaInfo ?? (includeUnrequested && detail ? {} : null)
    if (!info) continue
    const requests = info.requests ?? []
    const latest = requests.length ? requests[requests.length - 1] : null
    return {
      id: latest?.id ?? null,
      status: latest?.status ?? null,
      createdAt: latest?.createdAt ?? null,
      type: k === "series" ? "tv" : "movie",
      media: { ...info, tmdbId, title: detail.title ?? detail.name ?? null, year: releasedIn(detail) || null,
        ...(includeUnrequested ? { originalTitle: detail.originalTitle ?? detail.originalName ?? null, seasons: detail.seasons ?? [], seasonStates: info.seasons ?? [], tvdbId: info.tvdbId ?? detail.externalIds?.tvdbId, keywords: detail.keywords,
          // A film has only the countries that made it, and several can't tell two films apart.
          countries: detail.originCountry ?? (detail.productionCountries?.length === 1 ? [detail.productionCountries[0].iso_3166_1] : []) } : {}) },
      hasRequest: requests.length > 0,
      declined: requests.length > 0 && requests.every((x) => x.status === 3),
    }
  }
  if (silent) throw silent // no answer is not "no request"
  return null
}

const shelfOfTitle = async (kind, media) => shelfOf(await readLibrary(kind).catch(() => null), kind, media?.tmdbId, media?.tvdbId)

const seasonIn = (title) => (onlyEpisode(title ?? "") ? episodeIn(title)?.season : undefined) ?? allShorter(title ?? "").map((x) => episodeIn(x.cut ?? "")).find(Boolean)?.season

// What is wrong with the year given, if anything. With a season, it can be that season's year.
function otherYear({ title, year, season_number }, media) {
  if (!year || (media.year && sameYear(year, media.year))) return null
  const thisYear = new Date().getFullYear()
  if (!media.year) return year < thisYear ? `The id is for "${media.title}", which has no release date, and the year given with it was ${year}.` : null
  const number = season_number ?? seasonIn(title)
  const aired = Number(media.seasons.find((s) => s.seasonNumber === number)?.airDate?.slice(0, 4))
  if (number && (aired ? sameYear(year, aired) : year >= thisYear)) return null
  return `The id is for "${media.title}" from ${media.year}, and the year given with it was ${year}.`
}

const kindOf = (r) => (r.mediaType === "tv" ? "series" : "movie")

const literally = (t) => String(t).normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase().replace(/[\u2018\u2019]/gu, "'").replace(/\s+/gu, " ").trim()
// "Rocky 2" is Rocky II, "Ocean's 11" is Ocean's Eleven, and "Aeon Flux" is Æon Flux.
const TO_39 = ["", "x", "xx", "xxx"].flatMap((tens) => ["", "i", "ii", "iii", "iv", "v", "vi", "vii", "viii", "ix"].map((ones) => tens + ones))
const LETTERS = { æ: "ae", œ: "oe", ø: "o", ß: "ss", ł: "l", đ: "d" }
const respelled = (t) => inDigits(normalizeTitle(t.toLowerCase().replace(/(\d),(?=\d{3}\b)/gu, "$1").replace(/[æœøßłđ]/gu, (c) => LETTERS[c])))
  .replace(/\b(?:(\d\d?|a) )?hundred(?: (?:and )?(\d\d?)\b)?/gu, (_, n, more) => String((Number(n) || 1) * 100 + Number(more ?? 0)))
  .replace(/\b(?:(\d{1,3}|a) )?thousand(?: (?:and )?(\d{1,3})\b)?/gu, (_, n, more) => String((Number(n) || 1) * 1000 + Number(more ?? 0)))
  .split(" ").map((w, n) => (n && !/^[ix]$/u.test(w) && TO_39.indexOf(w) > 0 ? String(TO_39.indexOf(w)) : w)).join(" ") // an "I" can be a word, and an "X" a letter
  .replace(/\b(19|20) (?=\d\d\b)/gu, "$1").replace(/(\d) (?=\d)/gu, "$1.") // "Nineteen Eighty-Four" is 1984, and "Two One" isn't 21
  .replace(/\bvolume\b/gu, "vol").replace(/ /gu, "")
// "24/7" is two numbers and "247" is one, but "9-1-1" is said digit by digit, as "911" is. "8½" is "8 1/2", and "10 000" is "10,000".
const numbersIn = (t) => t.replace(/(\d)(?=[\u00bc-\u00be\u2150-\u215e])/gu, "$1 ").normalize("NFKD").replace(/(\d)[,\s](?=\d{3}(?!\d))/gu, "$1")
  .replace(/(?<!\d)\d(?:\D+\d(?!\d)){2,}/gu, (run) => run.replace(/\D+/gu, "")).match(/\d+/gu)?.join(" ")
/** How surely a title found has the name asked for: 0 is letter for letter, and null is another name. */
function nameFit(asked, title) {
  if (literally(asked) === literally(title)) return 0
  if (/^\d+$/u.test(unspaced(asked)) && /^\d+$/u.test(unspaced(title)) && numbersIn(asked) !== numbersIn(title)) return null // with a word beside them, as in "Fahrenheit 911", the word settles it
  if (sameName(asked, title, true)) return 1
  return !inAnotherScript(asked + title) && respelled(asked) && respelled(asked) === respelled(title) ? 2 : null
}

// "Rocky 2" is written like Rocky II and like Rocky Two, a home video. Votes say which one people mean, when one has at least 30 of them and ten times as many
// as the next. "Terminator 2" is short for "Terminator 2: Judgment Day", which counts too when it is better known. Beside a title with the very name asked for,
// it needs at least 1,000 votes and ten times as many, so a "making of" doesn't. All three are guesses (Claude, 2026-12-30, #361), from a survey of 100 names: the title meant had 37 votes (20/20) to 24,572, and 22 times the next or more when its number was spelled another way,
// "Twenty One" and "Fifty Fifty" were nobody's best guess at 14 and 18, and "300: Rise of an Empire" has half the votes of 300.
const KNOWN_VOTES = 30, FAR_AHEAD = 10, LONGER_NAME_VOTES = 1000
/** Which of the titles found is meant by a name with a number in it. `fit` is how surely each has the name, and `top` those that have it most surely. */
function meantByNumber(results, fit, top) {
  const votes = (x) => x.r.voteCount ?? 0, byVotes = (list) => list.sort((x, y) => votes(y) - votes(x) || x.fit - y.fit)
  // `name` is the one that fits: a film can have it as its original name only.
  const all = results.map((r) => ({ r, fit: fit(r) })).filter((x) => x.fit !== null).map((x) => ({ ...x, name: (x.fit < 3 ? null : x.r.originalTitle ?? x.r.originalName) ?? x.r.title ?? x.r.name }))
    .map((x) => ({ ...x, name: x.name.replace(/\s*\((?:19|20)\d\d\)\s*$/u, "") })) // "Quay (1992)" has no number in its name
  const own = all.some((x) => x.fit < 3) ? all.filter((x) => x.fit < 3) : all
  const exact = own.some((x) => x.fit === 0), known = Math.max(...own.map(votes))
  const longer = byVotes(results.map((r) => ({ r, fit: 3, name: (r.title ?? r.name ?? "").split(/:\s/u)[0] }))
    .filter((x) => votes(x) >= (exact ? LONGER_NAME_VOTES : KNOWN_VOTES) && x.name !== (x.r.title ?? x.r.name) && !own.some((o) => o.fit < 3 && o.r === x.r)
      && (fit({ ...x.r, title: x.name, name: x.name, originalTitle: undefined, originalName: undefined }) ?? 3) < 3))
  const better = longer.filter((x) => (exact ? votes(x) >= FAR_AHEAD * known : votes(x) > known))
  const pool = byVotes([...own.filter((x) => !better.some((o) => o.r === x.r)), ...better])
  if (pool.length < 2 || !pool.some((x) => /\d/u.test(respelled(x.name)))) return { pick: top[0] }
  const [lead, next] = pool
  // Nothing has the name more surely than the best known, and it writes the number as they did, so the number isn't what is unclear.
  const asWritten = lead.fit < 2 && pool.every((x) => x.fit >= lead.fit)
  if (asWritten || (votes(lead) >= KNOWN_VOTES && votes(lead) >= FAR_AHEAD * votes(next))) return { pick: lead.r }
  return { pick: null, close: [...new Set([...pool, ...longer].map((x) => x.r))] }
}

/**
 * What to request for a title given without an id. A search can answer with anything, so `pick` has the name asked for, and its year if one was given.
 * Without a pick, `found` is what to ask about, the likeliest first, and `why` says what isn't sure.
 */
async function titleToRequest(a, kind) {
  const title = a.title.trim().replace(/(?<=(?:19|20)\d\d[)\]]?)[.?!]+$/u, ""), apart = yearSetApart(title)
  // "Blade Runner 2049" is a name of its own, and "Dune 1984" is Dune from 1984. Words can be both.
  // "Winter of 1984" is a name too, so Winter from 1984 is only asked about. So is what's left once words like "movie" or "season 2" are gone.
  const words = spaced(title.replace(ID_TAGS, ""))
  const oneName = /\s(?:of|in|to)\s+(?:the\s+year\s+)?(?:(?:19|20)\d\d|['\u2018\u2019]\d\d)$/iu.test(words) && !/(?:\s(?:released|premiered|aired|came\s+out|was\s+made)|,\s*(?:made|out))\s+in\s+\S+$/iu.test(words)
  const dated = datedNames(title).map((x) => ({ ...x, unsure: x.unsure || oneName }))
  // "The Quay (UK)", with or without its year after it. A film found doesn't say where it's from, so this is only asked about.
  const [, inCountry, itsYear] = /^(.+?)\s+(?:\(\p{L}[\p{L}. ]*\)|[A-Z]{2}|U\.[SK]\.|USA)(?:\s*\(((?:19|20)\d\d)\))?$/u.exec(title) ?? []
  const spoken = [...allShorter(title).filter((x) => x.episode), ...(inCountry ? [{ title: inCountry, year: Number(itsYear) || null }] : []), ...spokenTitles(title)]
  // How surely the title found has this name, by its own name or its original one, or null.
  const called = (asked, r) => {
    const own = r.title ?? r.name, original = r.originalTitle ?? r.originalName
    const fit = (name) => Math.min(...[asked, withoutItsCountry(asked, r.originCountry ?? [])].map((t) => nameFit(t, name) ?? Infinity))
    const fits = Math.min(...[own, own?.replace(/\s*\((?:19|20)\d\d\)\s*$/u, "")].filter(Boolean).map(fit), original ? 3 + fit(original) : Infinity)
    return fits < Infinity ? fits : null
  }
  const ofYear = (r, year) => !year || releasedIn(r) === year
  // "Wonder Woman (1984)" is not Wonder Woman 1984: a year in brackets isn't part of the name.
  const whole = (r) => (ofYear(r, a.year) && (!apart || yearSetApart(r.title ?? r.name ?? "")) ? (apart ? nameFit(title, r.title ?? r.name) : called(title, r)) : null)
  const reads = (x, r) => (ofYear(r, x.year) && ofYear(r, a.year) && !saysOther(x, { kind: kindOf(r), tmdb_id: r.id, tvdb_id: r.mediaInfo?.tvdbId }) ? called(x.title, r) : null)
  // An id in the words settles which title it is.
  const isSure = (x, r) => !x.unsure || x.tmdb === r.id || Boolean(x.tvdb && x.tvdb === r.mediaInfo?.tvdbId)
  const byYear = (r) => { const fits = dated.filter((x) => isSure(x, r)).map((x) => reads(x, r)).filter((n) => n !== null); return fits.length ? Math.min(...fits) : null }
  // I.T. is not It, when both turn up.
  const best = (fit) => {
    const fits = [...found.values()].map((r) => [r, fit(r)]).filter(([, n]) => n !== null), top = Math.min(...fits.map(([, n]) => n))
    return fits.filter(([, n]) => n === top).map(([r]) => r)
  }

  const found = new Map()
  let failed = null, unlooked = null
  const look = async (queries, mayReject) => {
    const answers = await Promise.all([...new Set(queries)].map((query) => seerr("/search", { query: { query, page: 1 } })
      .catch((e) => {
        if (!mayReject(query) || e.code !== "jellyseerr_http_400") failed ??= e
        if (query === title && e.code !== "jellyseerr_http_400") unlooked = e
        return null
      })))
    for (const r of answers.flatMap((x) => x?.results ?? [])) {
      const key = `${r.mediaType}:${r.id}`
      if ((r.mediaType === "movie" || r.mediaType === "tv") && (!kind || kind === kindOf(r)) && !found.has(key)) found.set(key, r)
    }
    return [best(whole), best(byYear)]
  }
  // Jellyseerr finds nothing once a year is in the words, so the name is looked up without it too.
  const names = [...new Set(dated.map((x) => x.title))].slice(0, 3)
  let [wholes, years] = await look([title, ...names], (query) => names.length > 0 && query === title)
  // One of many with that name can be missing from the first page, and "year:" finds only that year's.
  const others = [...(a.year ? [`${title} year:${a.year}`] : []), ...dated.slice(0, 3).map((x) => `${x.title} year:${x.year}`), ...spoken.slice(0, 2).map((x) => `${x.title}${a.year ? ` year:${a.year}` : ""}`)]
  if (!wholes.length && !years.length && others.length) [wholes, years] = await look(others, () => true)
  // No answer is not "no such title", and "Wonder Woman 1984" can't be read as Wonder Woman from 1984 while nobody could look for the longer name.
  if (!wholes.length && (unlooked && !apart ? unlooked : !years.length && failed)) throw Object.assign(unlooked ?? failed, { unlooked: Boolean(unlooked) })

  const alsoOfYear = years.filter((r) => whole(r) === null)
  if (wholes.length && alsoOfYear.length) return { pick: null, found: [...wholes, ...alsoOfYear], maybe: [...wholes, ...alsoOfYear], why: `"${a.title}" can be more than one of these.` }
  if (wholes.length || years.length) {
    const { pick, close } = meantByNumber([...found.values()], wholes.length ? whole : byYear, wholes.length ? wholes : years)
    return pick ? { pick } : { pick, several: true, found: close, maybe: close, why: `"${a.title}" can be more than one of these.` }
  }
  const all = [...found.values()], readings = [...dated, ...spoken]
  const likely = all.filter((r) => readings.some((x) => reads(x, r) !== null))
  if (readings.some((x) => x.episode)) likely.sort((x, y) => (kindOf(y) === "series") - (kindOf(x) === "series")) // only a show has seasons
  const named = all.filter((r) => [title, ...readings.map((x) => x.title)].some((t) => called(t, r) !== null))
  return { pick: null, found: [...new Set([...likely, ...named, ...all])], maybe: likely,
    why: likely.length ? `It isn't certain that "${a.title}" is one of these.` : `Nothing found is called "${a.title}"${a.year ? ` and from ${a.year}` : ""}.` }
}

const SEASON_FIRST = new RegExp(`^(?:the\\s+)?${LOOSE}${BETWEEN}+(?:of\\s+)?(?=\\S)`, "iu")
const EPISODE_WORDS = "(?:episode|ep\\.?|e)\\s*\\d+"
const EPISODE_FIRST = new RegExp(`^${EPISODE_WORDS}[\\s,]+(?:of\\s+)?(?=\\S)`, "iu"), EPISODE_LAST = new RegExp(`(?<=\\S)[\\s,]+${EPISODE_WORDS}$`, "iu")
/** The names "Tin Compass season 2 episode 3" can be for, when season_number says the season too: first without the season, then without the episode. */
function withoutItsSeason({ title, season_number }) {
  const says = (cut) => episodeIn(cut)?.season === season_number && !/^\W*\d+x\d+\W*$/iu.test(cut) // "Extreme 4x4" can be a name
  const nameIn = (words) => {
    const start = words.replace(EPISODE_AFTER, "") // "The Second Season season 2"
    if (start !== words && says(words.slice(start.length))) return start
    const name = words.replace(SEASON_FIRST, "") // "Season 2 of Space 1999": the name is all that follows
    return name !== words && says(words.slice(0, words.length - name.length)) ? name : null
  }
  const words = spaced(title)
  let name = nameIn(words) ?? nameIn(words.replace(EPISODE_FIRST, ""))
  if (!name) {
    const read = allShorter(title).filter((x) => x.episode && says(x.cut)), x = read.find((r) => r.year === null) ?? read[0]
    if (x) name = x.year && !yearSetApart(x.title) ? `${x.title} (${x.year})` : x.title
  }
  return name ? [...new Set([name, name.replace(EPISODE_FIRST, "").replace(EPISODE_LAST, "")])] : []
}

// A request for 4K is another copy's.
const requestsOf = (media) => (media?.requests ?? []).filter((r) => !r.is4k)
// What Jellyseerr holds a season to be, or null for "unknown" (1) and "deleted" (7), the only two it takes a request for.
const seasonState = (media, season) => media?.seasonStates?.find((s) => s.seasonNumber === season && s.status !== 1 && s.status !== 7)?.status ?? null

const seasonList = (list) => `season${list.length > 1 ? "s" : ""} ${listed(list.map(String))}`

/** For a show asked for as a whole: the seasons somebody has asked for, those that were turned down, those no request is for, and those with aired episodes missing (null when that can't be read). */
async function seasonsAskedFor(media, show) {
  const requests = requestsOf(media), known = requests.length > 0 && requests.every((r) => Array.isArray(r.seasons))
  const of = (list) => [...new Set(list.flatMap((r) => r.seasons.map((s) => s.seasonNumber)))].sort((x, y) => x - y)
  const requested = known ? of(requests.filter((r) => r.status !== 3)) : [], declined = known ? of(requests.filter((r) => r.status === 3)).filter((n) => !requested.includes(n)) : []
  const left = known ? media.seasons.map((s) => s.seasonNumber).filter((n) => n > 0 && !requested.includes(n) && !declined.includes(n) && seasonState(media, n) === null) : []
  const missing = show ? await seasonsMissing(show) : null
  return { missing, fields: { ...(known ? { seasons_requested: requested, seasons_not_requested: left, ...(declined.length ? { seasons_declined: declined } : {}) } : {}), ...(missing?.length ? { seasons_missing_episodes: missing } : {}) },
    say: `${declined.length ? ` A request was turned down for ${seasonList(declined)}.` : ""}${left.length ? ` No request is for ${seasonList(left)}.` : ""}${left.length || missing?.length ? " season_number requests one season." : ""}` }
}

async function seasonsMissing(show) {
  const episodes = await seriesEpisodes(show.service_id).catch(() => null)
  if (!episodes?.length) return null
  const missing = episodes.filter((e) => e.seasonNumber > 0 && !e.hasFile && Date.parse(e.airDateUtc) <= Date.now())
  const copies = missing.length && JELLYFIN.url && JELLYFIN.apiKey ? await withinTime(jellyfinEpisodes(show)).catch(() => []) : []
  return [...new Set(missing.filter((e) => !copies.some(([s, n]) => s === e.seasonNumber && n === e.episodeNumber)).map((e) => e.seasonNumber))].sort((x, y) => x - y)
}

/**
 * One season of a show. Whether it is here, or being looked for, comes from Sonarr as it is now: Jellyseerr's state for a season can be a day old,
 * and stays "available" or "processing" after somebody deletes the files or turns the season off.
 */
const seasonAsks = new Map()
// Each of his channels runs its own copy of this server, so the turn is a file they all see. Whoever has it keeps the file new,
// so one left by a process that died is soon free, and a slow one is never taken over. Null when it didn't come free in time.
export const SHOW_TURN = { waitMs: 60_000, everyMs: 250, beatMs: 5_000, staleMs: 30_000 }
async function acrossProcesses(tmdbId, ask) {
  const path = besideAudit(`season-ask-${Number(tmdbId)}.lock`)
  const lock = () => { try { return takeLock(path, SHOW_TURN.staleMs) } catch { return () => {} } }
  let unlock = lock()
  for (const until = Date.now() + SHOW_TURN.waitMs; !unlock && Date.now() < until; unlock = lock()) await new Promise((r) => setTimeout(r, SHOW_TURN.everyMs))
  if (!unlock) return null
  const beat = setInterval(() => { try { utimesSync(path, new Date(), new Date()) } catch { /* there is no file to keep */ } }, SHOW_TURN.beatMs)
  try { return await ask() } finally { clearInterval(beat); unlock() }
}
// One ask at a time for a show: two that both find it gone would both add it, and Sonarr refuses the second.
function inTurn(tmdbId, ask) {
  const mine = (seasonAsks.get(tmdbId) ?? Promise.resolve()).catch(() => {}).then(() => acrossProcesses(tmdbId, ask))
  seasonAsks.set(tmdbId, mine)
  return mine.finally(() => { if (seasonAsks.get(tmdbId) === mine) seasonAsks.delete(tmdbId) })
}
const SONARR_READ = { waitMs: 20_000, everyMs: 1_000, lookMs: 4_000, afterAddingMs: 60 * 60_000 }
/** Sonarr saves a show's seasons as they were when it began to read the show, so one turned on meanwhile goes off again. The wait is outside the show's turn, so nobody else's ask waits behind it. */
async function requestSeason(season, media, about) {
  let until = Date.now() + SONARR_READ.waitMs
  let again = null // the first answer, once the season is asked for a second time
  for (;;) {
    const { sent, ...answer } = await inTurn(about.tmdb_id, async () => {
      const got = await askForSeason(season, media, about)
      return got.sending ? { ...got, sent: await reachedSonarr(season, media, about) } : got
    }) ?? { resolved: false, reason: "show_busy", ...about, seasons_asked: [season], retryable: true, human_action_required: false,
      note: `Nothing was requested for season ${season}: another request for ${about.title} is still being sent, and two at once can undo each other. Call this again in a few minutes. Until that says it is on or being searched for, don't say it is coming.` }
    const { sending, ...rest } = answer, got = again && rest.resolved ? { ...rest, duplicate_of: null } : rest
    if (sending && sent !== "on") {
      const unseen = { ...got, note: `${got.note} ${sent === "off" ? `But season ${season} isn't on in Sonarr yet` : sent === "absent" ? `But Sonarr doesn't have ${about.title} yet` : `Whether it reached Sonarr couldn't be read`}. Call this again in a few minutes; until that says it is on or being searched for, don't say it is coming.` }
      const fresh = sent === "off" && !again ? (await findExistingRequest(about.tmdb_id, "series", true).catch(() => null))?.media : null
      if (fresh) {
        media = fresh
        again = unseen
        until = Date.now() + SONARR_READ.waitMs
        continue
      }
      return unseen
    }
    if (got.reason !== "sonarr_busy" || Date.now() >= until) return got.resolved ? got : again ?? got
    while (Date.now() < until && await isRefreshing(got.sonarr_id) !== false) await new Promise((r) => setTimeout(r, SONARR_READ.everyMs))
    media = (await findExistingRequest(about.tmdb_id, "series", true).catch(() => null))?.media ?? media
  }
}
export const SEASON_ARRIVES = { forMs: 12_000, everyMs: 1_000 }
/**
 * What became of a season Jellyseerr was asked to send to Sonarr: "on", "off", "absent" when Sonarr doesn't have the show, or null when that can't be read.
 * Jellyseerr answers before it sends. Of two requests on their way together, Sonarr refuses to add the show twice, or one turns the other's season off
 * again, so this is part of the show's turn, and a season counts as on once it has stayed on.
 */
async function reachedSonarr(season, media, { tmdb_id }) {
  const until = Date.now() + SEASON_ARRIVES.forMs
  for (let before = null; ;) {
    const shows = await sonarr("/series", { timeoutMs: SONARR_READ.lookMs }).catch(() => null)
    const show = shows?.find((s) => (media?.tvdbId && s.tvdbId === media.tvdbId) || (s.tmdbId && s.tmdbId === tmdb_id))
    const state = !shows ? null : !show ? "absent" : show.monitored && show.seasons?.some((s) => s.seasonNumber === season && s.monitored) ? "on" : "off"
    if ((state === "on" && before === "on") || Date.now() + SEASON_ARRIVES.everyMs > until) return state
    before = state
    await new Promise((r) => setTimeout(r, SEASON_ARRIVES.everyMs))
  }
}
/** Whether Sonarr is reading this show from its source now, or null when it doesn't say. */
const isRefreshing = async (id) => {
  const commands = await sonarr("/command", { timeoutMs: SONARR_READ.lookMs }).catch(() => null)
  if (!Array.isArray(commands)) return null
  return commands.some((c) => c.name === "RefreshSeries" && ["queued", "started"].includes(c.status) && (c.body?.seriesIds?.includes(id) || c.body?.seriesId === id))
}
/** Turns a season on. What only Jellyfin has (`elsewhere`) stays off, or Sonarr would fetch it again. */
const turnOn = async (id, season, elsewhere) => {
  await mediaMonitor({ service_id: id, season_numbers: [season], monitored: true }, { andShow: true })
  if (elsewhere.length) await mediaMonitor({ service_id: id, episode_ids: elsewhere, monitored: false })
}
/** The tag Jellyseerr puts on a show for who asked, made when Sonarr doesn't have it. Before 3.0 it is "5 - Name", since then "5-Name", and an older one is still used:
 *  https://github.com/seerr-team/seerr/blob/v3.0.0/server/subscriber/MediaRequestSubscriber.ts */
async function requesterTag({ requestedBy: by }) {
  if (!by?.id) throw new Error("Jellyseerr doesn't say who asked")
  const version = (await seerr("/status"))?.version
  if (!version) throw new Error("Jellyseerr doesn't say which version it is")
  const spaced = /^[12]\./u.test(version), tags = await sonarr("/tag")
  const theirs = (start) => tags.find((t) => t.label.startsWith(start))
  const tag = theirs(`${by.id} - `) ?? (spaced ? undefined : theirs(`${by.id}-`))
  if (tag) return tag.id
  if (!by.displayName) throw new Error("Jellyseerr doesn't say the name of who asked")
  const plain = by.displayName.normalize("NFD").replace(/[\u0300-\u036f]/gu, "").replace(/\s+/gu, "-").replace(/[^a-z0-9-]/giu, "").replace(/-+/gu, "-").replace(/^-|-$/gu, "")
  const made = await sonarr("/tag", { method: "POST", body: { label: spaced ? `${by.id} - ${by.displayName}` : `${by.id}-${plain}` } })
  if (!made?.id) throw new Error("Sonarr didn't confirm the new tag")
  return made.id
}
/** Sonarr's season search also looks for what is here already, and its episode search takes no season packs. So the first is for a season with nothing here or on its way. */
const searchMissing = async (id, season, episodeIds, whole) => (whole ? { command: await sonarr("/command", { method: "POST", body: { name: "SeasonSearch", seriesId: id, seasonNumber: season } }) } : searchByNumber(id, { episodeIds }))
const NO_SEARCH = "Jellyseerr is set not to search by itself, so nothing is being looked for yet. Once Sonarr has the show, media_search_now starts a search."
const thenGrabs = (server) => `${server ? "" : ", unless Jellyseerr is set not to search, which couldn't be read"}; media_request_status will show whether a release was grabbed.`
/** The Sonarr that Jellyseerr sends a request to, or null when that can't be read. */
const sonarrOf = async (serverId) => {
  const settings = await seerr("/settings/sonarr").catch(() => null)
  return (Array.isArray(settings) && settings.find((s) => serverId != null && serverId >= 0 ? s.id === serverId : s.isDefault && !s.is4k)) || null
}

async function askForSeason(season, media, { title, year, tmdb_id }) {
  const shows = await sonarr("/series").catch(() => null), show = shows?.find((s) => (media?.tvdbId && s.tvdbId === media.tvdbId) || (s.tmdbId && s.tmdbId === tmdb_id))
  const inSonarr = show?.seasons?.find((s) => s.seasonNumber === season)
  const look = await episodeAsked(`season ${season}`, { service_id: show?.id, title, year, tmdb_id, tvdb_id: show?.tvdbId ?? media?.tvdbId }, { sonarrRead: Boolean(shows) })
  const now = look.in_sonarr, watched = Boolean(show?.monitored && inSonarr?.monitored && !now?.off)
  const about = { title, year, kind: "series", tmdb_id }
  const shelf = { shelf_state: look.on_shelf === null ? "unknown_library_unreadable" : !look.on_shelf ? "not_on_shelf" : look.can_search === undefined ? "on_shelf_total_unknown" : look.can_search ? "partly_available" : "available",
    season_asked: look.on_shelf !== false ? look.say : !show ? `None of season ${season} of ${title} is on the shelf.` : !now.listed ? `Sonarr lists no episodes for season ${season} of ${title}.` : look.say }
  const answer = (approval_state, note, request = null, isNew = false) => ({ resolved: true, ...about, request_id: request && `jellyseerr:${request.id}`, approval_state,
    duplicate_of: request && !isNew ? `jellyseerr:${request.id}` : null, jellyseerr_status: request && requestStatusOf(request, "unknown"), ...shelf, submitted_at: request?.createdAt ?? null,
    ...serviceIds("series", { tvdbId: show?.tvdbId ?? media?.tvdbId, externalServiceId: show?.id ?? media?.externalServiceId }), seasons_requested: isNew ? [season] : (request?.seasons ?? []).map((s) => s.seasonNumber), note })
  const nothing = (why) => ({ resolved: false, reason: "nothing_to_request", ...about, ...shelf, seasons_asked: [season], human_action_required: true, human_action_reason: `Nothing was requested. ${why}` })

  // The two can number a show their own way, so a season is only said not to exist when both were read.
  const missingFrom = (list) => !list?.some((s) => s.seasonNumber === season)
  const listing = show ?? (shows && media?.tvdbId && missingFrom(media.seasons) ? (await sonarr("/series/lookup", { query: { term: `tvdb:${media.tvdbId}` } }).catch(() => null))?.find((s) => s.tvdbId === media.tvdbId) : null)
  const known = [...new Set([...(media?.seasons ?? []), ...(listing?.seasons ?? [])].map((s) => s.seasonNumber))].sort((x, y) => x - y)
  if (known.length && !known.includes(season)) {
    return nothing(listing && media ? `There is no season ${season} of ${title}, only ${listed(known.map(String))}.` : `${media ? "Jellyseerr" : "Sonarr"} lists no season ${season} of ${title}, and ${media ? "Sonarr" : "Jellyseerr"} couldn't be asked.`)
  }

  const asked = requestsOf(media).filter((r) => r.seasons?.some((s) => s.seasonNumber === season))
  // A request is over once it is completed (5), as a whole or for this season: what came then may have been deleted since.
  const open = asked.filter((r) => ![3, 5].includes(r.status)), request = open.filter((r) => r.seasons.find((s) => s.seasonNumber === season).status !== 5).at(-1)
  const requested = (rest) => answer("already_requested", `Season ${season} is already requested${rest}`, request)
  if (look.on_shelf && now?.listed && !now.missing.length && (watched || !now.airs)) return answer("already_available", `Season ${season} is already here${now.airs ? " as far as it has aired, and the rest comes as it airs" : ""}. Nothing new was requested.`, request)
  // Only Jellyfin has it: Sonarr doesn't have the show or its episodes, or didn't answer. Asking for it again would fetch what is here.
  if (look.on_shelf && !now?.listed) return answer("already_available", `Season ${season} is on the shelf, and Sonarr ${now ? "doesn't list its episodes" : "couldn't be asked"}, so whether all of it is here isn't known. Nothing new was requested.`, request)
  if (request?.status === 1) return requested(", and waits for approval in Jellyseerr.")
  if (!watched && asked.length && asked.every((r) => r.status === 3)) return answer("already_requested", `A request for season ${season} was turned down. Nothing new was requested.`, asked.at(-1))
  if (!now) {
    if (request) return requested(", and Sonarr couldn't be asked how far it is. Nothing new was requested.")
    return nothing(`Sonarr couldn't be asked whether season ${season} is here, and has to answer before it can be requested.`)
  }
  // A season that is on stays on through a read, but a show just added has no files in Sonarr until its folder is read. It is always read first, so then no answer counts as still reading.
  const isOn = Boolean(show?.monitored && inSonarr?.monitored), justAdded = Boolean(show) && Date.now() - Date.parse(show.added) < SONARR_READ.afterAddingMs
  const reading = show && (!isOn || (justAdded && now.missing.length)) ? await isRefreshing(show.id) : false
  if (reading ?? justAdded) {
    const unread = `${reading ? `Sonarr is still reading ${title}'s details and folder` : `Sonarr was given ${title} less than an hour ago and couldn't be asked whether it is still reading its details and folder`}`
    return { resolved: false, reason: "sonarr_busy", ...about, ...shelf, ...(justAdded ? { shelf_state: "unknown_library_unreadable", season_asked: `How much of season ${season} of ${title} is here isn't known until Sonarr has read the show's folder.` } : {}),
      sonarr_id: show.id, seasons_asked: [season], retryable: true, human_action_required: false,
      note: isOn ? `Season ${season} is on, and nothing was searched for: ${unread}, so what is missing isn't known yet. Call this again in a few minutes.`
        : `Season ${season} isn't on yet, and nothing was requested: ${unread}, which would turn the season off again. Call this again in a few minutes. Until that says it is on, don't say it is coming.` }
  }
  const unsure = (why) => (request ? requested(`. ${why}. Nothing was searched for. Call this again in a few minutes.`) : nothing(`${why}. Call this again in a few minutes.`))
  const queue = now.missing.length ? await itemQueue("series", show.id).catch(() => null) : []
  if (!queue) return unsure(`Sonarr's downloads couldn't be read, so whether what is missing of season ${season} is on its way isn't known`)
  const coming = new Set(queue.map((r) => r.episodeId)), toFind = now.missing.filter((id) => !coming.has(id))
  const wanted = toFind.length, loading = now.missing.length - wanted
  // Jellyseerr takes no request for a season it holds to be here or on its way, and must not be asked for a show it lists as available, as it does when
  // a new season comes out: 2.7.3 then re-saves the request forever. It also leaves a season alone that Sonarr has on already, whatever its episodes say.
  const everyone = media?.status === 5, straightToSonarr = Boolean(inSonarr && (open.length || everyone || seasonState(media, season) !== null || inSonarr.monitored))
  if (wanted && look.on_shelf === null && straightToSonarr) return unsure(`Jellyfin couldn't be asked, so whether what Sonarr doesn't have of season ${season} is here isn't known`)
  const search = () => searchMissing(show.id, season, toFind, !now.here && !loading)
  const are = (n) => `${n} ${n === 1 ? "is" : "are"}`
  const here = look.on_shelf === null ? `Sonarr has ${now.here} of its ${now.aired} aired episodes (Jellyfin couldn't be asked)` : `${now.here} of its ${now.aired} aired episodes ${now.here === 1 ? "is" : "are"} on the shelf`
  const counts = `${here}${loading && wanted ? `, ${are(loading)} in the downloads` : ""}`
  const started = (search) => search.then((done) => ({ left: done.left_out?.message }), (e) => ({ failed: e.message }))
  const hunt = ({ failed, left } = {}) => (!wanted ? `${counts}, and ${are(loading)} in the downloads.` : failed ? `${counts}, but the search for the other ${wanted} didn't start: ${failed}. media_search_now starts one.` : left ? `${counts}. ${left}` : `${counts}, and ${are(wanted)} being searched for now.`)
  if (watched) {
    if (!now.missing.length) return answer(request ? "already_requested" : "already_in_sonarr", `Sonarr is already set to get season ${season}${now.listed ? " as it airs" : ", and lists no episodes for it yet"}. Nothing new was requested.`, request)
    if (!wanted) return answer(request ? "already_requested" : "already_in_sonarr", `What is missing of season ${season} is in Sonarr's downloads already: ${here}, and ${are(loading)} in the downloads. Nothing new was requested.${request ? " media_request_status says how far they are." : ""}`, request)
  }
  if (season === 0 && !watched && !request && (await seerr("/settings/public").catch(() => null))?.enableSpecialEpisodes === false) {
    return nothing(`Jellyseerr is set to take no requests for specials.${inSonarr ? " media_monitor turns season 0 on in Sonarr." : ""}`)
  }

  if (straightToSonarr) {
    await turnOn(show.id, season, now.elsewhere)
    const searched = wanted > 0 ? await started(search()) : undefined
    const next = !now.listed ? ", which lists no episodes for it yet." : !now.missing.length ? ", and is fetched as it airs." : `. ${hunt(searched)}`
    return { ...answer("sent_to_sonarr", `Season ${season} is turned on in Sonarr${next}`, request), seasons_requested: [season] }
  }
  if (request && show) return requested(", and Sonarr doesn't list it yet. Nothing new was requested.")
  // Jellyseerr sends a request when it becomes approved and can't send that one again, so the show goes to Sonarr from here, with this season alone.
  if (request?.status === 2 && !show) {
    const unsent = (why) => ({ ...nothing(`Season ${season} is already requested, and Sonarr doesn't have the show. ${why}`), request_id: `jellyseerr:${request.id}`, jellyseerr_status: "approved" })
    if (look.on_shelf === null) return unsent(`Whether season ${season} is on the shelf couldn't be read.`)
    const server = await sonarrOf(request.serverId ?? media?.serviceId)
    const match = media?.tvdbId && (await sonarr("/series/lookup", { query: { term: `tvdb:${media.tvdbId}` } }).catch(() => null))?.find((s) => s.tvdbId === media.tvdbId)
    if (!server || !SONARR.apiKey || server.apiKey !== SONARR.apiKey || !Array.isArray(media?.keywords) || !match?.seasons?.some((s) => s.seasonNumber === season)) {
      return unsent(`The show's Sonarr settings or season ${season} couldn't be verified. The original request was left unchanged.`)
    }
    const anime = media.keywords.some((k) => k.id === 210024), seriesType = anime ? server.animeSeriesType ?? "anime" : "standard"
    const rootFolderPath = request.rootFolder || (seriesType === "anime" && server.activeAnimeDirectory) || server.activeDirectory
    const qualityProfileId = request.profileId || (seriesType === "anime" && server.activeAnimeProfileId) || server.activeProfileId
    if (!rootFolderPath || !qualityProfileId) return unsent("The show's Sonarr folder or quality profile couldn't be verified. The original request was left unchanged.")
    const tags = [...(request.tags ?? (seriesType === "anime" ? server.animeTags : server.tags) ?? [])]
    // Without the tag the show still comes, so the person isn't kept waiting for it.
    const tag = server.tagRequests ? await requesterTag(request).catch((e) => ({ missing: e.message })) : null
    if (typeof tag === "number" && !tags.includes(tag)) tags.push(tag)
    const restored = await sonarr("/series", { method: "POST", body: { tvdbId: media.tvdbId, title, qualityProfileId,
      languageProfileId: request.languageProfileId || (seriesType === "anime" && server.activeAnimeLanguageProfileId) || server.activeLanguageProfileId,
      rootFolderPath, seasonFolder: server.enableSeasonFolders, seriesType, tags,
      monitored: true, monitorNewItems: "none", seasons: match.seasons.map((s) => ({ seasonNumber: s.seasonNumber, monitored: s.seasonNumber === season })),
      addOptions: { monitor: "unknown", ignoreEpisodesWithFiles: true, searchForMissingEpisodes: true } } })
    if (!restored?.id) throw new ServiceError("sonarr_bad_reply", "Sonarr did not confirm whether it restored the show. The original Jellyseerr request was left unchanged.")
    return { ...answer("sent_to_sonarr", `Sonarr didn't have the show any more. It is there again with only season ${season} turned on, and is searched for once Sonarr has read the show's folder.${tag?.missing ? ` It doesn't have the tag of who asked for it, which Jellyseerr is set to add: ${tag.missing}.` : ""}`, request),
      sonarr_id: restored.id, seasons_requested: [season] }
  }
  if (everyone) return nothing(`Jellyseerr lists the whole show as on the shelf, and ${show ? "Sonarr doesn't list this season yet" : "it isn't in Sonarr"}, so season ${season} couldn't be asked for.`)
  if (request) {
    // Only one that failed can be sent again: https://github.com/fallenbagel/jellyseerr/blob/v2.7.3/server/subscriber/MediaRequestSubscriber.ts
    await seerr(`/request/${request.id}/approve`, { method: "POST" })
    const others = request.seasons.map((s) => s.seasonNumber).filter((n) => n !== season), server = await sonarrOf(request.serverId ?? media?.serviceId)
    return { sending: true, ...requested(`, but it never reached Sonarr. The request was sent there again${others.length ? `, with ${seasonList(others)}, which it is also for` : ""}${server?.preventSearch ? `. ${NO_SEARCH}` : thenGrabs(server)}`) }
  }
  // Without is4k, Jellyseerr compares its requests with "undefined" and files the same season twice. With it, a request it once made by itself for this user
  // blocks every other season (409). No open request covers this season when they could be read, so then it is safe to leave out.
  const post = (more) => seerr("/request", { method: "POST", body: { mediaType: "tv", mediaId: tmdb_id, seasons: [season], ...more } })
  const created = await post({ is4k: false }).catch((e) => { if (media && /_http_409$/u.test(e.code)) return post({}); throw e })
  if (!created?.id) return nothing(`Jellyseerr made no request${created?.message ? `: ${created.message}` : ""}.`)
  const next = created.status === 1 ? "It waits for approval in Jellyseerr." : show && !inSonarr ? "Sonarr doesn't list this season yet, so nothing is being looked for."
    : show && !now.listed ? "Sonarr lists no episodes for it yet, so nothing is being looked for." : show && !now.missing.length ? "It is fetched as it airs."
    : show && !wanted ? hunt() : await (async () => {
      // Jellyseerr can be set not to search, and then only turns the season on.
      const server = await sonarrOf()
      if (server?.preventSearch && show && look.on_shelf === null) return "Nothing is being looked for yet: Jellyseerr is set not to search by itself, and Jellyfin couldn't be asked what is here. Call this again in a few minutes."
      if (server?.preventSearch && show) return hunt(await started(turnOn(show.id, season, now.elsewhere).then(search)))
      if (server?.preventSearch) return NO_SEARCH
      const runs = `runs next${thenGrabs(server)}`
      return show ? `${counts}, and the indexer hunt for the other ${wanted} ${runs}` : `The indexer hunt ${runs}`
    })()
  // A season Sonarr doesn't list can't be on there yet.
  return { ...(created.status === 2 && (!show || inSonarr) ? { sending: true } : {}), ...answer(requestStatusOf(created, "submitted"), `Submitted. ${next}`, created, true), ...(show ? {} : serviceIds("series", { tvdbId: media?.tvdbId, ...created.media })) }
}

// "Seasons 2 and 3" and "season 1-3": season_number takes one, and the whole show is more than they asked for.
const SEASON_NUMBER = "(?:\\d{1,2}(?!\\d)|one|two|three|four|five|six|seven|eight|nine|ten)"
const SEVERAL_SEASONS = new RegExp(`\\b(?:(?:seasons?|series)\\s+|s)${SEASON_NUMBER}\\s*(?:,|&|-|–|to\\b|and\\b|through\\b)\\s*(?:and\\s+)?(?:(?:seasons?|series)\\s+|s)?${SEASON_NUMBER}`, "iu")
const seasonsUnclear = (title, show) => (SEVERAL_SEASONS.test(title) && !SEVERAL_SEASONS.test(show)) || (/\bseasons?\b/iu.test(title) && !/\bseasons?\b/iu.test(show) && seasonIn(title) === undefined && !/\b(?:all|every|complete|entire|whole)\b/iu.test(title))

const ALL_SEASONS = /(?<=\S)[\s,:(-]+(?:all(?:\s+of)?(?:\s+(?:the|its))?\s+seasons|every\s+season)\)?\s*$/iu

export async function mediaRequest(asked) {
  if (asked.kind === "book") return bookAdd(asked)
  // "1984" as text, or 1917 as a number. What is blank wasn't given, and what can't be read is never passed over.
  const given = (value) => String(value ?? "").trim()
  const a = { ...asked, title: given(asked.title) || undefined, year: given(asked.year) || undefined, season_number: given(asked.season_number) || undefined }
  if (a.year && !/^(?:1[89]|20)\d\d$/u.test(a.year)) throw new ServiceError("bad_arguments", `year is four digits, such as 1984, and "${a.year}" isn't one. Nothing was requested.`)
  if (a.season_number && !/^\d{1,4}$/u.test(a.season_number)) throw new ServiceError("bad_arguments", `season_number is a whole number, such as 2, and "${a.season_number}" isn't. Nothing was requested.`)
  const ofSeason = a.season_number !== undefined // only a show has seasons, and 0 is its specials
  if (a.year) a.year = Number(a.year)
  if (ofSeason) a.season_number = Number(a.season_number)
  const forBooks = ["author", "series", "series_index", "md5"].filter((k) => a[k] !== undefined)
  if (forBooks.length) throw new ServiceError("bad_arguments", `${forBooks.join(" and ")} is for books. Pass kind: "book" with it. A film or series is requested without it. Nothing was requested.`)
  let tmdbId = a.tmdb_id
  let kind = a.kind ?? (ofSeason ? "series" : "movie")
  let resolvedTitle = a.title ?? null
  let resolvedYear = a.year ?? null

  if (!tmdbId) {
    if (!a.title) throw new ServiceError("bad_arguments", "media_request needs tmdb_id, or title (year optional).")
    const only = a.kind ?? (ofSeason ? "series" : undefined), among = only ?? "any"
    // "Tin Compass all seasons" is the whole show, which is what a request without season_number gets.
    const ofAll = !ofSeason && a.kind !== "movie" && ALL_SEASONS.test(a.title)
    const names = ofSeason && only === "series" ? withoutItsSeason(a) : ofAll ? [a.title.replace(ALL_SEASONS, "")] : []
    // A show can also be called "Tin Compass Season 2", so the words as given are looked up too.
    const [asGiven, ...named] = await Promise.all([titleToRequest(a, only).catch((e) => ({ failed: e })), ...names.map((title) => titleToRequest({ ...a, title }, ofAll ? "series" : only))])
    if (asGiven.failed && (!named.some((x) => x.pick || x.several) || asGiven.failed.unlooked)) throw asGiven.failed
    // The longest name comes first. It has to be asked about when a shorter one is, or may be, another show.
    const readings = [asGiven, ...named], first = readings.findIndex((x) => x.pick || x.several), its = readings[first]?.pick ? [readings[first].pick] : readings[first]?.found ?? []
    const others = its.length ? readings.slice(first + 1).flatMap((x) => (x.pick ? [x.pick] : x.maybe)).filter((r, i, all) => !its.some((o) => o.id === r.id) && all.findIndex((o) => o.id === r.id) === i) : []
    const { pick, found, why } = others.length ? { pick: null, found: [its[0], ...others, ...its.slice(1)], why: `"${a.title}" can be more than one of these.` }
      : readings[first] ?? named.findLast((x) => x.maybe.length) ?? named.findLast((x) => x.found.length) ?? asGiven
    if (!pick && found.length) {
      return { resolved: false, reason: "which_title", searched: { title: a.title, year: a.year ?? null, kind: among },
               candidates: found.slice(0, 5).map((r) => ({ title: r.title ?? r.name, year: releasedIn(r) || null, kind: kindOf(r), tmdb_id: r.id })),
               human_action_required: true, human_action_reason: `Nothing was requested. ${why} Ask which they mean, then call again with that candidate's tmdb_id, title and kind, and season_number if they named a season.` }
    }
    if (!pick) {
      return { resolved: false, reason: "no_tmdb_match", searched: { title: a.title, year: a.year ?? null, kind: among },
               human_action_required: true, human_action_reason: `No TMDB match for "${a.title}"${a.year ? ` (${a.year})` : ""}${among === "any" ? "" : among === "series" ? " among shows" : " among films"}. Check the title or give a year.` }
    }
    tmdbId = pick.id
    kind = kindOf(pick)
    resolvedTitle = pick.title ?? pick.name
    resolvedYear = releasedIn(pick) || null
  }

  let existing = await findExistingRequest(tmdbId, kind, true)
  if (a.tmdb_id) {
    const named = (found) => found?.media.title && !namesOther(a.title, found.media.title, found.type === "tv" ? "series" : "movie", found.media.year, found.media)
    // A film and a show can have the same TMDB number, and "Season 2" is about the show.
    const ofAShow = a.title && onlyEpisode(a.title) && unspaced(a.title) !== unspaced(existing?.media.title)
    if (!a.kind && !ofSeason && (!a.title || ofAShow || !named(existing))) {
      const film = existing?.media.title ? existing : null
      const found = await findExistingRequest(tmdbId, "series", true).catch((e) => { if (!film || !a.title || ofAShow) throw e })
      const show = found?.media.title ? found : null
      if (film && show && !a.title) {
        const fits = [film, show].filter((x) => !otherYear(a, x.media))
        if (fits.length !== 1) {
          const [aFilm, aShow] = [film, show].map(({ media }) => `"${media.title}"${media.year ? ` (${media.year})` : ""}`)
          return { resolved: false, reason: "which_title", tmdb_id: tmdbId,
            candidates: [film, show].map((x) => ({ title: x.media.title, year: x.media.year, kind: x === show ? "series" : "movie", tmdb_id: tmdbId })),
            human_action_required: true, human_action_reason: `Nothing was requested. The id is for the film ${aFilm} and for the show ${aShow}. Ask which they mean, unless they said, then call again with that candidate's tmdb_id, title and kind.` }
        }
        if (fits[0] === show) [existing, kind] = [show, "series"]
      } else if (film && !show && ofAShow) {
        return { resolved: false, reason: "which_title", title: film.media.title, year: film.media.year, kind, tmdb_id: tmdbId,
          human_action_required: true, human_action_reason: `Nothing was requested. The id is for the film "${film.media.title}", and "${a.title}" was given with it, which only a show has. Ask which they mean.` }
      } else if (show && (!film || named(show))) [existing, kind] = [show, "series"]
    }
    const title = existing?.media?.title
    if (!title) return { resolved: false, reason: "title_unavailable", kind, tmdb_id: tmdbId, human_action_required: true,
      human_action_reason: ofSeason && !a.kind ? "Nothing was requested. This id couldn't be verified as a show's, and only a show has seasons. If it's a film's id, call again without season_number."
        : "Nothing was requested. The title for this id could not be verified; check the id and try again." }
    resolvedTitle = title
    resolvedYear = existing.media.year
    const differs = !named(existing) ? `The id is for "${title}", and the title given with it was "${a.title}".` : otherYear(a, existing.media)
    if (differs) return { resolved: false, reason: "which_title", title, year: resolvedYear, kind, tmdb_id: tmdbId,
      human_action_required: true, human_action_reason: `Nothing was requested. ${differs} Ask which they mean.` }
  }
  if (kind === "series") {
    // "Tin Compass season 3" says which one too, unless that is the show's own name.
    const named = a.season_number ?? (unspaced(a.title) !== unspaced(resolvedTitle) ? seasonIn(a.title) : undefined)
    if (!ofSeason && seasonsUnclear(a.title ?? "", resolvedTitle ?? "")) {
      return { resolved: false, reason: "which_season", title: resolvedTitle, year: resolvedYear, kind, tmdb_id: tmdbId, human_action_required: false,
        next: `Nothing was requested yet: "${a.title}" doesn't name one season. Call again with season_number, once for each season they named, or with only the show's name for all of it.` }
    }
    if (named !== undefined) return requestSeason(named, existing?.media, { title: resolvedTitle, year: resolvedYear, tmdb_id: tmdbId })
  }
  // Never request a title Jellyseerr lists as available: 2.7.3 then re-saves the approved request forever (sendToRadarr <-> afterUpdate).
  if (existing?.hasRequest || existing?.media?.status === 5) {
    const library = await readLibrary(kind).catch(() => null), shelf = shelfOf(library, kind, tmdbId, existing.media.tvdbId)
    const show = kind === "series" && library?.find((c) => c.kind === kind && (c.tmdb_id === tmdbId || (c.tvdb_id && c.tvdb_id === existing.media.tvdbId)))
    const seasons = kind === "series" ? await seasonsAskedFor(existing.media, show) : null
    const here = !seasons || seasons.missing?.length === 0 ? "Already on the shelf." : library && !show ? "Jellyseerr lists it as on the shelf, and Sonarr doesn't have the show."
      : seasons.missing && shelf !== "available" ? `Jellyseerr lists it as on the shelf, but episodes are missing from ${seasonList(seasons.missing)}.`
      : seasons.missing ? `Some of it is on the shelf, with episodes missing from ${seasonList(seasons.missing)}.` : "It's on the shelf, and Sonarr couldn't be asked whether all of it is."
    return {
      resolved: true, title: resolvedTitle ?? existing.media?.title ?? null, year: resolvedYear, kind, tmdb_id: tmdbId,
      request_id: existing.id && `jellyseerr:${existing.id}`,
      approval_state: existing.hasRequest ? "already_requested" : "already_available",
      duplicate_of: existing.id && `jellyseerr:${existing.id}`,
      jellyseerr_status: requestStatusOf(existing, "unknown"),
      shelf_state: shelf,
      submitted_at: existing.createdAt,
      ...serviceIds(kind, existing.media),
      ...seasons?.fields,
      note: `${shelf === "available" || !existing.hasRequest ? here : "Already requested; use media_request_status to see why it has not landed."}${seasons?.say ?? ""}`,
    }
  }

  const seasons = kind === "series" ? "all" : null
  const payload = { mediaType: kind === "series" ? "tv" : "movie", mediaId: tmdbId, ...(seasons ? { seasons, is4k: false } : {}) }
  const created = await seerr("/request", { method: "POST", body: payload })
  // Jellyseerr answers without a request when every season is here or on its way already.
  if (!created?.id) {
    return { resolved: true, title: resolvedTitle, year: resolvedYear, kind, tmdb_id: tmdbId, request_id: null, approval_state: "nothing_to_request", duplicate_of: null, jellyseerr_status: null,
      shelf_state: await shelfOfTitle(kind, { tmdbId, ...existing?.media }), ...serviceIds(kind, existing?.media), note: `Jellyseerr made no request${created?.message ? `: ${created.message}` : ""}. media_request_status says how much of it is here.` }
  }
  return {
    resolved: true, title: resolvedTitle, year: resolvedYear, kind, tmdb_id: tmdbId,
    request_id: `jellyseerr:${created.id}`,
    approval_state: requestStatusOf(created, "submitted"),
    duplicate_of: null,
    jellyseerr_status: requestStatusOf(created, "submitted"),
    shelf_state: await shelfOfTitle(kind, { tmdbId, ...created.media }),
    submitted_at: created.createdAt,
    ...serviceIds(kind, created.media),
    seasons_requested: seasons,
    note: "Submitted. The indexer hunt runs next; media_request_status will show whether a release was grabbed.",
  }
}

// ------------------------------------------------------------------- books
// A house can bring a books command of its own, books/books in its bundle: `library find`, `search`, `get` and
// `library add`, each printing one JSON object. It is run with an argument list, never through a shell.
const BOOKS = join(BUNDLE_PATHS.bundleRoot, "books", "books")
const BOOK_SEARCH_MS = 170_000
const BOOK_ADD_MS = 570_000 // fetching one book can take minutes; the agent waits ten

function booksUntil(deadline) {
  if (!existsSync(BOOKS)) throw new ServiceError("no_books_command", "This house has no books command, so books can't be looked up or added here. Nothing was changed. A book the indexers have can still be downloaded: media_indexer_search, then media_release_grab with kind book.")
  return (...args) => new Promise((resolve, reject) => {
    execFile(BOOKS, args, { timeout: Math.max(1, deadline - Date.now()), maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
      let said = null
      try { said = JSON.parse(stdout) } catch { /* said nothing that can be read */ }
      if (said?.ok === true) return resolve(said)
      const why = said?.error ?? said?.results?.find((r) => r.ok === false)?.error ?? (error?.killed ? "it took too long and was stopped" : "it gave no answer that can be read")
      reject(Object.assign(new ServiceError(error?.killed ? "books_too_slow" : "books_failed", `books ${args.slice(0, args[0] === "library" ? 2 : 1).join(" ")}: ${why}`), { answered: said !== null }))
    })
  })
}

// A title without the article, its number in a series or "A Novel". Any other subtitle can make another book: "Dune: House Atreides" isn't "Dune".
const bookTitle = (title) => normalizeTitle(String(title ?? "").replace(/(?<=\S)\s*\([^)]*(?:#|\bbook )\s*[\d.]+[^)]*\)\s*$/iu, "").replace(/(?<=\S)\s*:\s*an? (?:\w+ )?(?:novel|memoir|novella|thriller|mystery)\s*$/iu, "")).replace(/^an? /, "")
const beforeSubtitle = (title) => bookTitle(String(title ?? "").split(/(?<=\S)\s*[:(,;]/u)[0])
const people = (author) => (/^[^,&]+,[^,&]+$/u.test(author ?? "") && !/\sand\s/iu.test(author) ? [author.split(",").reverse().join(" ")] : String(author ?? "").split(/\s+(?:and|with)\s+|[&;,]/iu))
  .map((name) => normalizeTitle(name).split(" ").filter((w) => w && !/^(?:jr|sr|ii|iii|iv|phd|md)$/u.test(w))).filter((name) => name.length)
// The same surname, and a first name that can be the same: "J. Quill" is "Jo Quill", "Bo Quill" isn't.
const sameAuthor = (asked, has) => people(asked).some((one) => people(has).some((other) => one.at(-1) === other.at(-1) && (one.length === 1 || other.length === 1 || one[0][0] === other[0][0] && (one[0].length === 1 || other[0].length === 1 || one[0] === other[0]))))
// "exact" is the book asked for. "close" may be it: a subtitle or an author that differs, for somebody to judge.
function bookMatch(b, title, author) {
  if (bookTitle(b.title) === bookTitle(title)) return !author || sameAuthor(author, b.authors) ? "exact" : "close"
  return beforeSubtitle(title) === bookTitle(b.title) || beforeSubtitle(b.title) === bookTitle(title) ? "close" : "related"
}
// The library finds a run of letters as it is typed, so an accent, a hyphen or a subtitle hides a book: look by less of the title too, and by author.
async function booksNamed(books, title, author) {
  const words = title.split(/[^A-Za-z0-9]+/u).filter((w) => w.length > 2 && !/^(?:the|and)$/iu.test(w)).sort((x, y) => y.length - x.length)
  const surname = String(author ?? "").includes(",") ? author.split(",")[0].trim() : people(author)[0]?.at(-1)
  const rank = ["exact", "close", "related"], found = new Map()
  for (const look of new Set([title, title.split(/[:(,;]/u)[0].trim(), ...words.slice(0, 2), surname].filter(Boolean))) {
    for (const b of (await books("library", "find", "--", look)).results ?? []) found.set(b.id, { ...b, match: bookMatch(b, title, author) })
    if ([...found.values()].some((b) => b.match === "exact")) break
  }
  const named = normalizeTitle(title).split(" ")
  return [...found.values()].filter((b) => b.match !== "related" || named.some((w) => w.length > 2 && normalizeTitle(b.title).includes(w))).sort((x, y) => rank.indexOf(x.match) - rank.indexOf(y.match))
}

async function bookSearch(a) {
  const other = ["genres", "keywords", "year_range", "on_shelf", "sort"].filter((k) => a[k] !== undefined)
  if (!a.query || other.length) throw new ServiceError("bad_arguments", `A book is looked up by query, its title, with author when known.${other.length ? ` ${other.join(" and ")} can't be used with it.` : ""}`)
  const books = booksUntil(Date.now() + BOOK_SEARCH_MS), limit = Math.min(Math.max(a.limit ?? 12, 1), 20), notes = []
  const library = (await booksNamed(books, a.query, a.author).catch((e) => { notes.push(`book_library_unavailable: ${e.message}`); return [] }))
    .map((b) => ({ kind: "book", ...b, in_library: true, has_file: true })).slice(0, limit)
  const unread = notes.length > 0, best = library[0]?.match
  const there = best === "exact" ? true : unread || best === "close" ? null : false
  const editions = there ? [] : await books("search", "--", [a.query, a.author].filter(Boolean).join(" ")).then((r) => r.results ?? [], (e) => { notes.push(`book_search_unavailable: ${e.message}`); return [] })
  return { source: "books", in_library: there, matched: library.length, items: unread ? [{ title: a.query, on_shelf: null }] : library.map(({ title }) => ({ title, on_shelf: true })),
           library_matches: library, lookup_candidates: editions.slice(0, limit).map((e) => ({ kind: "book", ...e, not_in_library: there === false ? true : null })), notes,
           note: there ? `It is in the book library, by ${library[0].authors || "an author it doesn't name"}.` : unread ? "The book library didn't answer, so say you couldn't check whether it is there."
             : `${there === null ? "The book library has something close, with another subtitle or author: say which, and don't call it missing." : "It isn't in the book library."}${editions.length ? " lookup_candidates are copies that media_request with kind book can add; pass md5 to choose one." : ""}` }
}

async function bookAdd(a) {
  if (!a.title || a.tmdb_id || a.season_number) throw new ServiceError("bad_arguments", "A book is added by title, with author when known, and has no tmdb_id or season_number. Nothing was changed.")
  if (a.series && a.series_index === undefined) throw new ServiceError("bad_arguments", "series needs series_index, the book's number in it. Nothing was changed.")
  if (a.md5 !== undefined && !/^[a-f0-9]{32}$/u.test(a.md5)) throw new ServiceError("bad_arguments", "md5 is 32 lowercase hex characters, from media_search with kind book. Nothing was changed.")
  const books = booksUntil(Date.now() + BOOK_ADD_MS)
  const there = (book) => ({ resolved: true, kind: "book", title: book.title ?? a.title, approval_state: "already_available", shelf_state: "available", book, changed: [], note: `It was in the book library already, by ${book.authors || "an author it doesn't name"}. Nothing was changed. If they meant another author's book of this name, call again with author.` })
  const unchanged = (e) => { throw new ServiceError(e.code, `${e.message}. Nothing was added to the book library.`) }
  const known = await booksNamed(books, a.title, a.author).catch(unchanged)
  if (known[0]?.match === "exact") return there(known[0])
  const close = known.filter((b) => b.match === "close")
  if (close.length && !a.md5) {
    return { resolved: false, kind: "book", reason: "which_book", candidates: close, changed: [], human_action_required: false,
             note: "Nothing was added: the book library has these, with another subtitle or author, and one may be the book asked for. If none is, call again with the md5 of the copy to add, from media_search with kind book." }
  }
  // --name=value, so a title that starts with a dash is still a title.
  const got = await books("get", `--title=${a.title}`, ...[["author", a.author], ["series", a.series], ["index", a.series && a.series_index], ["md5", a.md5]].filter(([, v]) => v !== undefined).map(([k, v]) => `--${k}=${v}`)).catch(unchanged)
  const added = (await books("library", "add", "--", got.file).catch((e) => {
    if (e.answered) unchanged(e)
    throw new ServiceError(e.code, `${e.message}. The book may or may not have reached the book library: look with media_search, kind book, before trying again.`)
  })).results[0]
  if (added.already_in_library) return there(added.book)
  // What the library itself says now, not what the command said it did.
  const title = added.book.title ?? a.title
  const seen = await booksNamed(books, title).then((list) => list.some((b) => b.id === added.book.id), () => false)
  return { resolved: true, kind: "book", title, approval_state: "added", shelf_state: seen ? "available" : "unknown_library_unreadable", book: added.book, source: got.source ?? null,
           changed: [`Added "${title}" to the book library.`],
           note: `${seen ? "It is in the book library now." : "The library took it, but a look afterwards didn't show it. Look again with media_search, kind book."} It wasn't sent to anybody's reader.` }
}

// -------------------------------------------------- acquisition chain health

// The failure that stalled this house for three weeks: Prowlarr had zero indexers,
// so Sonarr reported "0 active indexers" and every request sat at "requested"
// forever. That must be a first-class, named answer — never something the agent
// has to infer from an empty release list.
async function chainHealth(kind) {
  // null is a page that wasn't read; 0 and [] are what Prowlarr said.
  const out = { indexers: { total: null, enabled: null, failing: null, ok: null }, apps: null, problems: [], not_known: [], healthy: true }
  const arrs = Promise.all([["sonarr", sonarr], ["radarr", radarr]].map(async ([name, call]) => ({ name, ...await call("/health").then((pages) => ({ pages }), (error) => ({ error })) })))
  // A page that wasn't read says nothing either way, so it's named as unknown and never taken for an outage. Each is asked
  // whatever became of the others, so one that fails hides nothing the rest would say.
  const unread = new Map()
  const page = (path) => prowlarr(path).then((rows) => {
    if (!Array.isArray(rows)) throw new Error("prowlarr's answer wasn't a list")
    return rows
  }).catch((e) => { unread.set(path, e.message); return null })
  const [list, status, health, apps] = await Promise.all(["/indexer", "/indexerstatus", "/health", "/applications"].map(page))
  const down = (message) => { out.healthy = false; out.problems.push({ service: "prowlarr", message }) }
  if (list) Object.assign(out.indexers, { total: list.length, enabled: list.filter((i) => i.enable).length })
  else out.problems.push({ service: "prowlarr", message: unread.get("/indexer") })
  if (list && status) {
    const disabled = new Set(status.map((s) => s.indexerId))
    const named = (failing) => list.filter((i) => i.enable && disabled.has(i.id) === failing).map((i) => i.name)
    Object.assign(out.indexers, { failing: named(true), ok: named(false) })
  }
  for (const h of health ?? []) {
    if (h.type === "error" && /indexer/i.test(h.source ?? "")) out.problems.push({ service: "prowlarr", message: h.message })
  }
  if (apps) out.apps = apps.map((x) => ({ name: x.name, sync: x.syncLevel }))
  if (out.indexers.total === 0) down("Prowlarr has zero indexers configured. Nothing can ever be found or downloaded until indexers are added.")
  else if (out.indexers.enabled === 0) down("Prowlarr has indexers, but all are switched off. Searches will find nothing until one is switched on.")
  else if (out.indexers.ok?.length === 0) down("Every enabled indexer is currently failing. Searches will return nothing.")
  if (out.apps?.length === 0) down("Prowlarr is not syncing to Sonarr/Radarr, so they have no working indexers.")
  const about = { "/indexer": "which indexers there are and whether they work", "/indexerstatus": "which indexers are failing", "/health": "for its own warnings", "/applications": "whether it's connected to Sonarr and Radarr" }
  for (const message of new Set(unread.values())) {
    out.not_known.push(`Prowlarr couldn't be asked ${Object.keys(about).filter((path) => unread.get(path) === message).map((path) => about[path]).join(", ")} (${message})`)
  }

  for (const { name, pages, error } of await arrs) {
    if (error) {
      // For a film it doesn't matter whether Sonarr answers.
      if (!kind || (kind === "series") === (name === "sonarr")) out.not_known.push(`${name === "sonarr" ? "Sonarr" : "Radarr"} couldn't be asked whether its indexers work (${error.message})`)
      out.problems.push({ service: name, message: error.message })
    }
    for (const item of pages ?? []) {
      if (/indexer/i.test(item.source ?? "") && (item.type === "error" || /unavailable/i.test(item.message ?? ""))) {
        out.problems.push({ service: name, message: item.message })
        if (/all/i.test(item.message ?? "")) out.healthy = false
      }
    }
  }
  if (out.healthy && out.not_known.length) out.healthy = null
  return out
}
const chainUnread = (chain) => (chain.not_known?.length ? ` Whether anything can download isn't known: ${chain.not_known.join("; ")}.` : "")

// --------------------------------------------------- tool: request status

const datedNames = (title) => allShorter(title).filter((x) => x.year && !x.episode)
const releasedIn = (r) => Number(String(r.releaseDate ?? r.firstAirDate ?? "").slice(0, 4))

// Keep the spelling as well as the words: a strict search needs "The Finale" and "Spider-Wren".
function titleReadings(title, stripKind = true) {
  const plain = (t) => t.replace(/[^\p{L}\p{M}\p{N}'\u2019]+/gu, " ").replace(/(?<![\p{L}\p{M}\p{N}])['\u2019]+|['\u2019]+(?![\p{L}\p{M}\p{N}])/gu, "").trim()
  const names = new Set([String(title ?? "").trim(), plain(String(title ?? ""))])
  for (const name of names) {
    names.add(name.replace(/^(?:the|an?|that|this|my|our)\s+(?=\S)/iu, ""))
    if (stripKind) names.add(name.replace(/\s+(?:movie|film)$/iu, ""))
  }
  return [...names].filter((n) => n && !NO_TITLE.test(normalizeTitle(n))).sort((a, b) => readingWeight(b) - readingWeight(a))
}
const titleIdentity = (title) => normalizeTitle(title).replace(/^(?:(?:the|an?)\s+)+/u, "")
const readingWeight = (title) => titleIdentity(title).split(" ").length
const otherTitleLetters = (title) => String(title ?? "").normalize("NFKD").toLowerCase().replace(/[^\p{L}]|\p{ASCII}/gu, "")
const sameTitleReading = (t, name) => {
  const [a, b] = [titleIdentity(t), titleIdentity(bareTitle(name))]
  return a && b && otherTitleLetters(t) === otherTitleLetters(name) && (a === b || a.replace(/\s+/gu, "") === b.replace(/\s+/gu, ""))
}
const namedTitle = (asked, name) => titleReadings(asked).some((t) => sameTitleReading(t, name))
// Whether one Jellyseerr found may be the title asked for, however either is written: "my Quay 2" may be "Quay II (2024)".
const mayBeNamed = (asked, r) => {
  const said = [asked, ...allShorter(asked).map((x) => x.title), ...datedNames(asked).map((x) => x.title)]
  return [r.title, r.name, r.originalTitle, r.originalName].filter(Boolean).some((n) => said.some((t) => bareTitle(n) === bareTitle(t) || unspaced(bareTitle(n)) === unspaced(t) || namedTitle(t, n)
    || titleReadings(t).some((x) => nameFit(x, n) !== null || nameFit(x, bareTitle(n)) !== null)))
}
const titleSearches = keptFor("titleSearches")
const withTitleSearches = (work) => titleSearches.getStore() ? work() : titleSearches.run(new Map(), work)

// Jellyseerr finds nothing once a year is in the words, so the title is looked up without it too. `guesses` are what only comes close.
async function searchRequests(title, kind, waitMs) {
  const cache = titleSearches.getStore(), key = JSON.stringify([title, kind, waitMs])
  if (cache && !cache.has(key)) cache.set(key, searchRequestsOnce(title, kind, waitMs))
  // A kept search may have been asked before this request status was, so what it said, or didn't, is noted for this one too.
  const heard = outages.getStore()
  try {
    const found = await (cache ? cache.get(key) : searchRequestsOnce(title, kind, waitMs))
    for (const r of found.results) heard?.listed.set(`/${r.mediaType}/${r.id}`, r)
    if (found.missed || found.unlooked) heard?.failed.add("search")
    return found
  } catch (e) {
    heard?.failed.add("search")
    throw e
  }
}
async function searchRequestsOnce(title, kind, waitMs) {
  const ask = async (query, timeoutMs = waitMs) => (await seerr("/search", { query: { query, page: 1 }, timeoutMs }))?.results ?? []
  const dated = datedNames(title).filter((x) => !/[([{][^)\]}]*$/u.test(x.title))
  const results = await ask(title, SHORTER_SEARCH_MS).catch((e) => { if (e.code !== "jellyseerr_http_400" || !dated.length) throw e; return [] })
  const added = new Set(), guesses = new Set(), nearby = [], names = [...new Set(dated.map((x) => x.title))].slice(0, 3)
  // "Blade Runner 2049" is a name of its own.
  if (names.length && !yearSetApart(title) && results.some((r) => ["movie", "tv"].includes(r.mediaType) && (!kind || kind === kindOfResult(r)) && normalizeTitle(r.title ?? r.name) === normalizeTitle(title))) return { results, added, guesses, nearby, missed: null }
  // "Vive.la" and "the Vive la" can miss what "Vive la" finds, and then a longer title here would be taken for it.
  // Only a title of that very name counts, because a search for the bare words can find anything.
  const isIt = (r) => (r.mediaType === "movie" || r.mediaType === "tv") && (!kind || kind === (r.mediaType === "tv" ? "series" : "movie"))
    && [r.title, r.name, r.originalTitle, r.originalName].some((n) => n && namedTitle(title, n))
  const barer = (t) => titleReadings(t).filter((n) => n !== t.trim())
  const again = yearSetApart(title) || results.some((r) => isIt(r) && [r.title, r.name, r.originalTitle, r.originalName].some((n) => n && sameTitleReading(title, n))) ? [] : [...new Set(barer(title))]
  const others = names.flatMap(barer)
  const unmarkedNames = again.slice(0, 6), datedQueries = [...new Set([...names, ...others])].filter((n) => n !== title && !unmarkedNames.includes(n))
  const datedLimit = Math.max(0, 6 - unmarkedNames.length)
  // The barest reading is always asked for: "Harbour Lights" in "the Harbour Lights film from 2019".
  const barest = [...datedQueries].sort((x, y) => readingWeight(x) - readingWeight(y) || x.length - y.length)[0]
  const datedAsked = datedQueries.filter((n, i) => i < datedLimit || n === barest)
  let missed = datedQueries.length > datedAsked.length ? new Error("Too many alternate dated title readings") : null
  let unlooked = again.length > unmarkedNames.length ? new Error("Too many alternate title readings") : null
  const look = (name) => ask(name, SHORTER_SEARCH_MS).catch((e) => { missed = e; return [] })
  const [unmarked, ...found] = await Promise.all([Promise.all(unmarkedNames.map((name) => ask(name, SHORTER_SEARCH_MS).catch((e) => { unlooked = e; return [] }))), ...datedAsked.map(look)])
  const more = found.flat()
  for (const r of unmarked.flat()) if (isIt(r) && !results.some((x) => x.id === r.id && x.mediaType === r.mediaType)) results.push(r)
  for (const r of more) {
    if (results.some((x) => x.id === r.id && x.mediaType === r.mediaType)) continue
    const called = dated.filter((x) => namesOf(r).includes(normalizeTitle(x.title)))
    const sure = called.some((x) => !x.unsure && !saysOther(x, { kind: r.mediaType === "tv" ? "series" : "movie", tmdb_id: r.id, tvdb_id: r.mediaInfo?.tvdbId }))
    if (!called.length && !dated.some((x) => x.year === releasedIn(r) && (namedTitle(x.title, r.title ?? r.name) || matchKind(x.title, r.title ?? r.name)))) { nearby.push(r); continue }
    added.add(r)
    if (!sure) guesses.add(r)
    results.push(r)
  }
  return { results, added, guesses, nearby, missed, unlooked }
}
// "The Wren" and "Wren" are two titles once both are known, and bareTitle makes them one.
const withArticle = (title) => bareTitle(`x ${title ?? ""}`)
const isTitled = (r, title) => [r.title, r.name, r.originalTitle, r.originalName].some((n) => n && withArticle(n) === withArticle(title))
const namesOf = (r) => [r.title, r.name, r.originalTitle, r.originalName].filter(Boolean).map(bareTitle)

/** The request for exactly the title and year asked for, when the library only has one of that name from a year either side. */
async function requestOfThatYear(a, exact, results) {
  const dated = datedNames(a.title).filter((x) => !x.unsure), whole = normalizeTitle(a.title)
  if (!dated.length || !exact.length || exact.some((c) => c.year === dated[0].year || bareTitle(c.title) === whole)) return null
  const known = (results ?? (await searchRequests(a.title, a.kind)).results).filter((r) => r.mediaInfo && (!a.kind || a.kind === (r.mediaType === "tv" ? "series" : "movie")))
  for (const r of known) {
    const name = bareTitle(r.title ?? r.name)
    if (name !== whole && !(releasedIn(r) === dated[0].year && dated.some((x) => name === normalizeTitle(x.title)))) continue
    const found = await findExistingRequest(r.id, r.mediaType === "tv" ? "series" : "movie", false, SHORTER_SEARCH_MS)
    if (found?.hasRequest) return found
  }
  return null
}

// `passed` gets the first few requests it could have been, when the library has something closer.
const OTHER_YEAR = 5
// The request id says exactly which one is meant, so the number counts only when that request can't be found. It is asked once
// for a whole answer, and READ carries what it said, or null when the id was all there was.
const READ = Symbol("what the request id is for")
async function readRequest(a) {
  if (READ in a) return { request: a[READ] }
  const id = Number(String(a.request_id ?? "").replace(/^jellyseerr:/, ""))
  if (!a.request_id || !Number.isFinite(id)) return {}
  try { return { request: await seerr(`/request/${id}`, { timeoutMs: SHORTER_SEARCH_MS }) } } catch (e) {
    if (e.code === "jellyseerr_http_404") return {}
    if (!a.title && !a.tmdb_id && !a.jellyfin_id) throw e
    return { unread: true }
  }
}
// While it can't be looked up, the rest that was given answers, with this beside it, and nothing is changed on its word.
const requestUnread = "Jellyseerr couldn't be asked about the request id given, so what it was for is unknown. This goes by what else was given, which may be another title's."

// A request that is gone or can't be looked up says nothing, so the rest answers as it would without its id.
const withRequest = (a, { request }) => {
  if (!a.request_id || READ in a) return a
  const { request_id, ...rest } = a
  return request || !(a.title || a.tmdb_id || a.jellyfin_id) ? { ...a, [READ]: request ?? null } : rest
}

async function resolveTarget(a, titled, matches, library, passed = [], request = null) {
  if (request) return request
  if (a.tmdb_id) {
    const r = await findExistingRequest(a.tmdb_id, a.kind, false, SHORTER_SEARCH_MS).catch((e) => { if (!a.title) throw e })
    if (r?.hasRequest) return r
  }
  if (a.title) {
    const { results, added, guesses, nearby, missed, unlooked } = await searchRequests(a.title, a.kind)
    const dated = datedNames(a.title), year = dated[0]?.year
    if (year) {
      // The year tells apart titles of one name. When the library has the very one, only its own request counts.
      const named = (await matches().catch(() => [])).filter((c) => c.match === "exact"), exact = named.filter((c) => c.tmdb_id)
      const theirs = await requestOfThatYear(a, named, results)
      if (theirs) return theirs
      if (exact.length) {
        const requests = (await Promise.all(exact.map((c) => findExistingRequest(c.tmdb_id, c.kind, false, SHORTER_SEARCH_MS)))).filter((r) => r?.hasRequest)
        if (!requests.length && missed) throw missed
        return requests[0] ?? null
      }
    }
    const called = (r) => dated.some((x) => namesOf(r).includes(normalizeTitle(x.title)))
    // "Finale of 1923" is as likely the show 1923's, when there is one.
    const ofShow = dated.find((x) => x.show)?.show
    const showToo = once(async () => {
      if (!ofShow || a.kind === "movie") return false
      const isIt = (kind, names) => kind === "series" && names.includes(ofShow)
      const heard = await titled().catch(() => [])
      const [shelf, known] = await Promise.all([
        findLibraryCandidates(ofShow, "series", await library(), { askJellyfin: !silentJellyfin(heard.notes) }).catch(() => []),
        seerr("/search", { query: { query: ofShow, page: 1 }, timeoutMs: SHORTER_SEARCH_MS }).then((r) => (r?.results ?? []).filter((x) => x.mediaInfo), () => []),
      ])
      return shelf.some((c) => isIt(c.kind, [bareTitle(c.title)])) || known.some((r) => isIt(r.mediaType === "tv" ? "series" : "movie", namesOf(r)))
    })
    // With one of that very year, requested or not, one a year off isn't it.
    const ofKind = (r) => !a.kind || a.kind === (r.mediaType === "tv" ? "series" : "movie")
    const thatYear = results.some((r) => ofKind(r) && releasedIn(r) === year && called(r))
    // "Harbor 2049" is Harbour 2049, not a show called "Harbor". "Pokemon 2000" is a longer name with that number in it.
    const ownNumber = results.some((r) => !added.has(r) && ofKind(r) && ["fuzzy", "prefix", "token"].includes(matchKind(a.title, r.title ?? r.name)))
    // The name decides which to try first, then the year. A number at the end can be the title's own: "Blade Runner 2049".
    const rank = (r) => {
      const names = namesOf(r), own = releasedIn(r)
      if (!year) return 0
      if (names.includes(normalizeTitle(a.title))) return yearSetApart(a.title) ? 2 : 0
      // "Pokemon 2000" is "Pokémon the Movie 2000" before it is a show called "Pokémon".
      if (!called(r)) return ["prefix", "token"].includes(matchKind(a.title, r.title ?? r.name)) ? 3 : 6
      if (own === year) return 1
      if (thatYear || (ownNumber && added.has(r)) || !yearFits({ kind: r.mediaType === "tv" ? "series" : "movie", year: own }, year)) return OTHER_YEAR
      return 4
    }
    // Its search goes by names we can't see, and by single words: "Mos Harbour" finds Harbour 2049. So a hit whose own names
    // don't fit is only offered when the libraries have something closer, and is said to differ when they have nothing closer.
    const readings = [a.title, ...allShorter(a.title).map((x) => x.title)]
    const fits = (r) => {
      const names = [r.title, r.name, r.originalTitle, r.originalName].filter(Boolean)
      return !names.length || names.some((n) => readings.some((t) => matchKind(t, n) || unspaced(t) === unspaced(n)))
    }
    // When a title has the very name they gave, one that only comes close isn't the one: "Vive la" is a film, and Vive la Fra another.
    const isNamed = (names) => names.some((n) => namedTitle(a.title, n))
    const named = results.filter((r) => ["movie", "tv"].includes(r.mediaType) && ofKind(r))
    const readingsByName = [...titleReadings(a.title), ...dated.flatMap((x) => titleReadings(x.title))]
    const wholeName = named.filter((r) => [r.title, r.name, r.originalTitle, r.originalName].some((n) => n && otherTitleLetters(n) === otherTitleLetters(a.title) && normalizeTitle(n) === normalizeTitle(a.title)))
    const matchesReading = (t, r) => [r.title, r.name, r.originalTitle, r.originalName].some((n) => n && sameTitleReading(t, n))
      && (!year || t === a.title || !releasedIn(r) || sameYear(releasedIn(r), year))
    const first = readingsByName.find((t) => named.some((r) => matchesReading(t, r)))
    const veryName = (wholeName.length ? wholeName : null) ?? (first ? named.filter((r) => readingsByName.some((t) => readingWeight(t) === readingWeight(first) && matchesReading(t, r))) : null)
      ?? named.filter((r) => year && called(r) && (releasedIn(r) === year || (!ownNumber && sameYear(releasedIn(r), year))))
    passed.guessed = veryName.some((r) => guesses.has(r))
    // "Copper Lane S01E02" names a show too.
    passed.showOf = (x) => results.filter((r) => r.mediaType === "tv" && namesOf(r).includes(bareTitle(x.title)) && (!x.year || sameYear(releasedIn(r), x.year))).map((r) => ({ kind: "series", tmdb_id: r.id }))
    // Asked for by its original name, that is the name of it to say beside the one it's kept under.
    const nameSaid = (r) => [r.title, r.name, r.originalTitle, r.originalName].find((n) => n && readingsByName.some((t) => sameTitleReading(t, n))) ?? r.title ?? r.name
    passed.named = veryName.flatMap((r) => catalogueResults({ title: nameSaid(r) }, [r], a.kind))
    passed.veryName = passed.named.map(({ kind, title, original_title, year, tmdb_id }) => ({ kind, title, ...(original_title ? { original_title } : {}), year, tmdb_id }))
    const steps = [{ title: a.title }, ...dated.filter((x) => !x.unsure)], fitting = catalogueOf(steps.map((x) => ({ ...x, results })), a.kind, [])
    passed.catalogue = veryName.length ? [] : fitting
    passed.quiet = [...(veryName.length ? fitting : []), ...catalogueOf(steps.map((x) => ({ ...x, results: [...results, ...nearby] })), a.kind, [])]
    passed.given = veryName.length || passed.quiet.length ? [] : onlyGiven(steps.map((x) => x.title), [...results, ...nearby], a.kind, year)
    const close = once(async () => (await matches().catch(() => [])).filter((c) => c.match !== "subject"))
    const nearest = once(async () => nearlyNamed(a, await library(), []).catch(() => []))
    const gap = (names, by) => Math.min(...names.flatMap((n) => by.map((t) => apart(t, n))))
    const spelledAs = (r) => [r.title, r.name, r.originalTitle, r.originalName].filter(Boolean)
    const kindOf = (r) => (r.mediaType === "tv" ? "series" : "movie")
    const same = (r, c) => c.kind === kindOf(r) && (c.tmdb_id ? c.tmdb_id === r.id : namesOf(r).includes(bareTitle(c.title))
      || Boolean((c.tvdb_id && c.tvdb_id === r.mediaInfo?.tvdbId) || (c.service_id && c.service_id === r.mediaInfo?.externalServiceId)))
    // Only its spelling comes close.
    const loose = (names, by = readings) => names.length > 0 && names.every((n) => by.every((t) => [null, "fuzzy"].includes(matchKind(t, n)) && unspaced(t) !== unspaced(n)))
    // Then it's only the one when it differs by slips alone, no other title is exactly what they said, and none here or requested is as close.
    const slipFor = async (names, it, isIt) => {
      if (!names.some((n) => readings.some((t) => onlySlips(t, n)))) return false
      // "Harbor 2049" is a slip for Harbour 2049, whatever is called Harbor: nothing shorter is compared than what it fits best.
      const most = gap(names, readings), by = readings.slice(0, readings.findIndex((t) => gap(names, [t]) === most) + 1)
      const asClose = (theirs) => (theirs.some((n) => by.some((t) => matchKind(t, n))) && !loose(theirs, by)) || gap(theirs, by) <= most
      // A number in the name it fits best is the title's own. Otherwise it's the year they gave: this has to be of that year, and one of another year is no rival.
      const dated = by.length > 1 && year && it.year
      if (dated && !yearFits(it, year)) return false
      const rival = (c) => !isIt(c) && !(dated && c.year && !yearFits(c, year))
      if ((await close()).some((c) => rival(c) && (c.match === "other_name" || asClose([c.title])))) return false
      for (const r of results.filter((x) => ["movie", "tv"].includes(x.mediaType) && ofKind(x) && spelledAs(x).length && rival({ kind: kindOf(x), tmdb_id: x.id, title: x.title ?? x.name, year: releasedIn(x) }))) {
        if (spelledAs(r).some((n) => by.some((t) => unspaced(t) === unspaced(n)))) return false
        if (r.mediaInfo && asClose(spelledAs(r)) && (await findExistingRequest(r.id, kindOf(r), false, SHORTER_SEARCH_MS))?.hasRequest) return false
      }
      return true
    }
    // How well a title has the words they gave: by its whole name, by whole words of it, or by parts of words. All they said
    // counts before the same without its year or episode, and that year has to fit.
    const NAMED = 3, ALL_OF_IT = 4
    const howWell = (names, it) => Math.max(0, ...[{ title: a.title }, ...allShorter(a.title)].flatMap((x, i) => names.map((n) => {
      if ((x.episode && it.kind !== "series") || (x.year && it.year && !yearFits(it, x.year))) return 0
      const closer = i === 0 ? ALL_OF_IT : x.year && it.year === x.year ? 0.5 : 0
      if (normalizeTitle(bareTitle(n)) === normalizeTitle(x.title) || (unspaced(n) && unspaced(n) === unspaced(x.title))) return NAMED + closer
      if (!["exact", "prefix", "token"].includes(matchKind(x.title, n))) return 0
      const words = normalizeTitle(n).split(" ")
      return (normalizeTitle(x.title).split(" ").every((w) => words.includes(w)) ? 2 : 1) + closer
    })))
    // "Slate Cove" is part of Watch Slate Cove and of Slate Cove Pilot, so having requested one doesn't make it the one they mean.
    const shared = async (names, it, isIt) => {
      const own = howWell(names, it)
      if (own % ALL_OF_IT >= NAMED) return false
      // One of another year than they gave is only the one when no other title has those words.
      if (!own && !howWell(names, { kind: it.kind })) return false
      const asGood = (theirs, c) => (own ? howWell(theirs, c) >= own : howWell(theirs, { kind: c.kind }) > 0)
      if ((await close()).some((c) => !isIt(c) && asGood([c.title], c))) return true
      if ((await renamed()).some((c) => !isIt(c) && asGood(spelledAs(c.from.result), c))) return true
      for (const r of results.filter((x) => x.mediaInfo && ["movie", "tv"].includes(x.mediaType) && ofKind(x))) {
        const other = { kind: kindOf(r), tmdb_id: r.id, title: r.title ?? r.name, year: releasedIn(r) }
        if (!isIt(other) && asGood(spelledAs(r), other) && (await findExistingRequest(r.id, other.kind))?.hasRequest) return true
      }
      return false
    }
    const renamed = once(async () => (await catalogueAside(passed, [], await library(), [])).known)
    // Only titles Jellyseerr already knows about can have a request behind them.
    for (const pick of results.filter((r) => r.mediaInfo && ofKind(r)).sort((x, y) => rank(x) - rank(y) || veryName.includes(y) - veryName.includes(x))) {
      const kind = kindOf(pick)
      // One of another year may not be theirs, and saying it's requested would be wrong, so they are asked.
      const competingNames = veryName.some((r) => r !== pick && !spelledAs(r).some((n) => spelledAs(pick).some((p) => bareTitle(n) === bareTitle(p))))
      const unsure = rank(pick) === OTHER_YEAR ? "other_year" : guesses.has(pick) || (called(pick) && await showToo()) || competingNames || (veryName.length && !veryName.includes(pick)) || (/^(?:a|an|the|my|this|that)$/iu.test(a.title.trim()) && !spelledAs(pick).some((n) => normalizeTitle(n) === normalizeTitle(a.title))) || (unlooked && !called(pick) && !isNamed(spelledAs(pick))) ? "request" : null
      const guessed = !unsure && fits(pick) && loose(spelledAs(pick)) && !(await slipFor(spelledAs(pick), { kind, year: releasedIn(pick) }, (c) => same(pick, c)))
      // "Oats" fits nothing word by word, so a request its search gives may not be the closest.
      const nearly = unsure || fits(pick) || (await close()).length ? [] : await nearest()
      if (nearly.length) passed.push(...nearly.filter((c) => !passed.some((p) => candidateKey(p) === candidateKey(c))))
      const nearer = unsure || guessed || fits(pick) ? null : nearly.length ? nearly : await close()
      const listed = !nearer || nearer.some((c) => c.match === "exact" && sameTmdb(c, { kind, tmdb_id: pick.id }))
      const words = normalizeTitle(a.title).split(" ").filter((w) => !/^(?:a|an|the|my|our|this|that)$/u.test(w))
      const unrelated = spelledAs(pick).length && !spelledAs(pick).some((n) => words.some((w) => normalizeTitle(n).split(" ").includes(w)))
      const aside = unsure || guessed || (unrelated && !fits(pick)) || (!listed && nearer.length) || await shared(spelledAs(pick), { kind, year: releasedIn(pick) }, (c) => same(pick, c))
      if (aside && passed.length >= 3) continue
      // A failed lookup of another title doesn't end the look for theirs. One that may be theirs does, or another's request would answer for it.
      const found = await findExistingRequest(pick.id, kind, false, SHORTER_SEARCH_MS).catch((e) => { if (!aside || mayBeNamed(a.title, pick)) throw e })
      if (aside) {
        // Sonarr can have it without a TMDB number, and then the two are offered as one.
        const { overview, ...tracked } = (found?.hasRequest && (await close()).find((c) => c.service_id && !c.tmdb_id && same(pick, c))) || {}
        if (found?.hasRequest && !passed.some((p) => p.kind === kind && p.tmdb_id === pick.id)) passed.push({ ...tracked, kind, title: pick.title ?? pick.name ?? null, tmdb_id: pick.id, ...(unsure && releasedIn(pick) ? { year: releasedIn(pick) } : {}), match: unsure ?? "request" })
        continue
      }
      if (found?.hasRequest) return listed ? found : { ...found, otherName: true }
    }
    // Jellyseerr's own search missed it: try the partial/typo-tolerant library
    // match, and follow its best candidate back to a request by TMDB id.
    // A title whose description has the words is only a suggestion.
    // A misspelled name of something only Jellyfin has can be another title's name ("Heart" and Heat), so they are asked about it.
    const spelled = (c) => c.source !== "jellyfin" || normalizeTitle(c.title).includes(normalizeTitle(a.title))
    const best = (await titled().catch(() => [])).find((c) => c.tmdb_id && c.match !== "subject" && spelled(c))
    // With other requests set aside, a close name alone doesn't make this the one.
    // Nor does it when the look for a title of that very name failed.
    const itsName = (c) => (!veryName.length && (!unlooked || c.match === "exact")) || isNamed([c.title]) || passed.veryName.some((v) => sameTmdb(v, c))
    if (best && itsName(best) && (best.match === "exact" || passed.every((p) => sameTmdb(p, best)))) {
      const found = await findExistingRequest(best.tmdb_id, best.kind, false, SHORTER_SEARCH_MS)
      const isBest = (c) => sameTmdb(c, best) || (!c.tmdb_id && c.kind === best.kind && bareTitle(c.title) === bareTitle(best.title))
      const sure = loose([best.title]) ? await slipFor([best.title], best, isBest) : !(await shared([best.title], best, isBest))
      if (found?.hasRequest && sure) return found
      if (found?.hasRequest && !passed.length) passed.push({ kind: best.kind, title: best.title, tmdb_id: best.tmdb_id, match: "request" })
    }
    if (missed && !passed.length && !(await close()).length) throw missed // so nobody is told it was never requested
    passed.unlooked = unlooked
    // The library can have it under another name, so that one is offered too.
    const has = passed.veryName.length ? await library().catch(() => []) : []
    passed.unshift(...has.filter((c) => passed.veryName.some((v) => sameTmdb(v, c)) && !passed.some((p) => sameTmdb(p, c))).map((c) => underOtherName(c, nameGiven(passed.veryName.find((v) => sameTmdb(v, c))))))
  }
  return null
}

// A title that is here under another name than the one they know it by, which is said too.
const SAY_BOTH = "also_called is another name of that same title: say both."
const bothNames = (c, name) => (name && normalizeTitle(name) !== normalizeTitle(c.title) && bareTitle(name) !== bareTitle(c.title) ? { ...c, also_called: name } : c)
const underOtherName = ({ overview, ...c }, name) => bothNames({ ...c, match: "other_name" }, name)

/** Of a title Jellyseerr knows, the name that has the words said. */
const nameGiven = (c) => c.original_title ?? c.title
/** What Jellyseerr's search gave when none has the words said, in its order. It can know names it doesn't show, or have gone by one word. One of another year only counts under a name nobody can see. */
function onlyGiven(titles, results, kind, year) {
  return results.filter((r, i) => ["movie", "tv"].includes(r.mediaType) && r.id && (!kind || kind === "any" || kind === kindOfResult(r)) && results.findIndex((x) => x.id === r.id && x.mediaType === r.mediaType) === i)
    .map((r) => Object.defineProperty({ kind: kindOfResult(r), title: r.title ?? r.name, year: releasedIn(r) || null, tmdb_id: r.id }, "from",
      { value: { result: r, title: titles[0], fit: 0, wants: null, notOf: year && releasedIn(r) && !yearFits({ kind: kindOfResult(r), year: releasedIn(r) }, year) ? year : null }, enumerable: false }))
    .filter((c) => !c.from.notOf || !namesOf(c.from.result).some((n) => titles.some((t) => hasWords(t, n))))
}

const sameTmdb = (x, y) => x.kind === y.kind && x.tmdb_id === y.tmdb_id
const kindOfResult = (r) => r.mediaType === "tv" ? "series" : "movie"

// How a name has the words said: as the whole of it, as words of it, or at its start or but for a plural. "Ted" is only letters inside United.
function hasWords(said, name) {
  const [q, t] = [normalizeTitle(said), normalizeTitle(name)]
  if (!q || !t) return 0
  if (bareTitle(name) === bareTitle(said) || unspaced(name) === unspaced(said)) return 3
  const words = t.split(" ")
  if (q.split(" ").every((w) => words.includes(w))) return 2
  const plural = (w, x) => w.length >= 3 && x.length >= 3 && [w, x].some((one, i, both) => [`${one}s`, `${one}es`].includes(both[1 - i]))
  return t.startsWith(q) || q.split(" ").every((w) => words.some((x) => x === w || plural(w, x))) || (UNSPACED_SCRIPT.test(q) && unspaced(name).includes(unspaced(said))) ? 1 : 0
}

/** The titles Jellyseerr's search gave that have the words said, best first. What they were read from is kept out of every answer. */
function catalogueResults({ title, year = null, episode = false, kind: said }, results, asKind) {
  const kind = said ?? asKind, wants = said ?? (episode ? "series" : null)
  return results.filter((r) => ["movie", "tv"].includes(r.mediaType) && r.id && (!kind || kind === "any" || kind === kindOfResult(r)))
    .filter((r) => !year || !releasedIn(r) || yearFits({ kind: kindOfResult(r), year: releasedIn(r) }, year))
    .map((r) => {
      const shown = r.title ?? r.name, fit = Math.max(0, ...[r.title, r.name, r.originalTitle, r.originalName].filter(Boolean).map((n) => hasWords(title, n)))
      const byOriginal = hasWords(title, shown) ? null : [r.originalTitle, r.originalName].find((n) => n && hasWords(title, n)), asked = requestStateOf(r.mediaInfo ?? {})
      const c = { kind: kindOfResult(r), title: shown, ...(byOriginal ? { original_title: byOriginal } : {}), year: releasedIn(r) || null, tmdb_id: r.id, source: "jellyseerr_search",
        match: ["", "prefix", "token", "exact"][fit], ...(asked === "never_requested" ? {} : { request_state: asked }) }
      return Object.defineProperty(c, "from", { value: { result: r, title, fit, wants }, enumerable: false })
    })
    .filter((c) => c.from.fit).sort((x, y) => y.from.fit - x.from.fit)
}
/** From the fullest name in what was said that any title has, so "New Kite" never brings Red Kite. A name that is here needs nothing beside it. */
function catalogueOf(steps, kind, here) {
  for (const x of steps) {
    // "Kite Wars movie" isn't a show called Kite Wars.
    if (here.some((c) => hasWords(x.title, c.title) === 3 && (!x.kind || c.kind === x.kind) && (!x.episode || c.kind === "series"))) return []
    const found = catalogueResults(x, x.results ?? [], kind)
    if (found.length) return found
  }
  return []
}
// The TVDB number Sonarr gives for a show Jellyseerr names none for (#451), by Jellyseerr's result. Null when Sonarr couldn't be asked.
const numberedBySonarr = new WeakMap()
const tvdbOf = (c) => c.from.result.mediaInfo?.tvdbId ?? numberedBySonarr.get(c.from.result)
const SHOWS_TO_NUMBER = 5
async function tvdbInSonarr(title, tmdbId) {
  const found = await sonarr("/series/lookup", { query: { term: title } })
  return (Array.isArray(found) ? found : []).find((s) => s.tmdbId === tmdbId)?.tvdbId ?? 0
}
const sonarrUnsure = (e) => `library_unavailable: Sonarr couldn't say which shows these are (${e.message}), so one that isn't found may be here under another name.`
/** Numbers the shows that aren't found and could be one that is here with only its TVDB number. `lookups` is what Sonarr said already. */
async function numberShows(candidates, there, notes, lookups = []) {
  const bare = there.filter((m) => m.kind === "series" && m.tvdb_id && !m.tmdb_id)
  const unsure = bare.length ? candidates.filter((c) => c.kind === "series" && c.tmdb_id && tvdbOf(c) === undefined && bare.some((m) => sameYear(c.year, m.year)) && !there.some((m) => isCatalogued(c, m))) : []
  const asked = []
  for (const c of unsure) {
    const said = lookups.find((x) => x.kind === "series" && x.tmdb_id === c.tmdb_id && x.tvdb_id)
    if (said) numberedBySonarr.set(c.from.result, said.tvdb_id)
    else if (asked.length < SHOWS_TO_NUMBER) asked.push(c)
    else numberedBySonarr.set(c.from.result, null)
  }
  let silent = null
  await Promise.all(asked.map(async (c) => {
    try {
      numberedBySonarr.set(c.from.result, await tvdbInSonarr(c.title, c.tmdb_id))
    } catch (e) { silent = e; numberedBySonarr.set(c.from.result, null) }
  }))
  const note = silent && sonarrUnsure(silent)
  if (note && !notes.includes(note)) notes.push(note)
}
// By id where both have one, and otherwise by name and year: Jellyfin doesn't always know a film's number, nor Sonarr a show's.
function isCatalogued(c, m) {
  if (c.kind !== m.kind) return false
  if (c.tmdb_id && m.tmdb_id) return c.tmdb_id === m.tmdb_id
  const tvdb = tvdbOf(c)
  if (tvdb && m.tvdb_id) return tvdb === m.tvdb_id
  return namesOf(c.from.result).includes(bareTitle(m.title)) && sameYear(c.year, m.year)
}
const wholeShelf = (library) => jellyfinShelf(library, async () => (await jellyfin("/Items", { timeoutMs: JELLYFIN_TITLE_MS, wholeList: true, query: { IncludeItemTypes: "Series,Movie", Recursive: true, Fields: "ProviderIds" } }))?.Items ?? [])
const BRIEFLY_MS = 500
/** Whether Jellyfin's whole list is there within a moment, for an answer that is complete without it. */
function shelfReadBriefly(library) {
  if (!JELLYFIN.url || !JELLYFIN.apiKey) return true
  let timer
  return Promise.race([wholeShelf(library).then(() => true, () => false), new Promise((done) => { timer = setTimeout(() => done(false), BRIEFLY_MS) })]).finally(() => clearTimeout(timer))
}
/** Everything in the library and on Jellyfin's shelf. Jellyfin's whole list also has what goes by another name there; a note says when it couldn't be read. */
async function allHere(library, notes) {
  if (!JELLYFIN.url || !JELLYFIN.apiKey || silentJellyfin(notes)) return library
  const shelf = await wholeShelf(library).catch((e) => { notes.push(jellyfinSilent(e)); return [] })
  return [...library, ...shelf.map((j) => ({ kind: j.Type === "Series" ? "series" : "movie", source: "jellyfin", service_id: null, jellyfin_id: j.Id ?? null, title: j.Name, year: j.ProductionYear ?? null,
    tmdb_id: Number(j.ProviderIds?.Tmdb ?? j.ProviderIds?.tmdb) || null, tvdb_id: Number(j.ProviderIds?.Tvdb) || null, in_library: true, in_jellyfin: true, has_file: true }))]
}
/**
 * What to name beside `offered`: none that is one of them, and none that fits less when one of them has the very name and is on the shelf. `here`
 * is in the library under another name, and `elsewhere` isn't in it. The very titles they named come back as `missing` when they aren't here, and
 * what only fits less than those (`quiet`) is told of only when it is. `known` is all of these that is here, as Jellyseerr has it. `maybe` is what
 * its search gave for a name none of its titles shows, when that is here and nothing else is, and `guessed` says so: it can be unrelated.
 */
async function catalogueAside(passed, offered, library, notes, asked = {}) {
  const named = passed?.named ?? [], quiet = passed?.quiet ?? [], isOffered = (c) => offered.some((m) => isCatalogued(c, m) || (!m.tmdb_id && m.kind === c.kind && m.also_called === c.title && sameYear(m.year, c.year)))
  const all = [...named, ...(passed?.catalogue ?? []), ...quiet].filter((c, i, list) => list.findIndex((x) => sameTmdb(c, x)) === i), known = all.filter(isOffered)
  const closer = (c) => (c.from.fit === 3 ? [] : offered.filter((m) => m.match !== "other_year" && (!c.from.wants || m.kind === c.from.wants) && hasWords(c.from.title, m.title) === 3))
  const beside = all.filter((c) => !known.includes(c) && !closer(c).some(shelved))
  const given = passed?.given ?? [], guesses = !beside.length && offered.every((m) => m.match === "subject" || (["other_name", "request"].includes(m.match) && given.some((c) => isCatalogued(c, m)))) ? given : []
  const here = [], elsewhere = [], missing = [], isListed = (m) => [...offered, ...here].some((x) => candidateKey(x) === candidateKey(m))
  if (!beside.length && !guesses.length) return { here, elsewhere, missing, known, guessed: null, maybe: [] }
  const there = await allHere(library, notes)
  await numberShows(guesses.length ? guesses : beside, there, notes, passed.lookups)
  const find = (c) => {
    const those = there.filter((m) => isCatalogued(c, m)), it = those.find(shelved) ?? those[0]
    return it && !it.tmdb_id && it.tvdb_id && it.tvdb_id === tvdbOf(c) ? { ...it, tmdb_id: c.tmdb_id } : it
  }
  for (const c of beside) {
    const found = find(c), unlessHere = closer(c).length > 0
    if (found && (!unlessHere || shelved(found))) {
      known.push(c)
      if (!isListed(found)) here.push(underOtherName(found, nameGiven(c)))
    } else if (named.includes(c)) missing.push(c)
    else if (!unlessHere && passed.catalogue?.includes(c)) elsewhere.push(c)
  }
  const found = guesses.map((c) => ({ c, it: find(c) })).filter((x) => x.it), ofTheYear = found.filter(({ c }) => !c.from.notOf), told = (ofTheYear.length ? ofTheYear : found).slice(0, 3)
  known.push(...told.map(({ c }) => c))
  const maybe = told.filter(({ it }) => !isListed(it)).map(({ c, it }) => ({ ...it, match: c.from.notOf ? "other_year" : "search" }))
  return { here, elsewhere, missing, known, guessed: told.length ? guessesSaid(told, asked) : null, maybe }
}
function guessesSaid(told, asked) {
  const one = told.length === 1, each = told.map(({ c, it }, i) => `${i ? "It also gives" : "Jellyseerr's search gives"} "${c.title ?? it.title}"${i ? "" : ` for "${c.from.title}"`}, and that is ${shelved(it) ? "here" : "in the library with no file yet"}${bareTitle(it.title) === bareTitle(c.title ?? it.title) ? "" : ` as "${it.title}"`} (${c.kind}, tmdb_id ${c.tmdb_id}).${c.from.notOf ? ` It's from ${c.year}, and they said ${c.from.notOf}.` : ""}`)
  return `${each.join(" ")} ${one ? "It" : "Each"} can be another name for it or an unrelated title: ask whether it's the one they mean. If ${one ? "it isn't" : "none is"}, ${theirsUnread(asked) ? "whether what they asked for is already requested can be told when Jellyseerr answers" : "media_request gets what they asked for"}.`
}
/** What is on the shelf under another name and has the words that found `request`, for when that one hasn't come. `told` is what couldn't be read. */
async function hereBeside(passed, request, library) {
  const others = (list) => (list ?? []).filter((c) => !sameTmdb(c, request)), told = []
  const { here } = await catalogueAside({ named: others(passed?.named), catalogue: others(passed?.catalogue), quiet: others(passed?.quiet) }, [], library, told)
  return { here: here.filter(shelved), told }
}
function withBeside(answer, { here, told }) {
  if (!here.length && !told.length) return answer
  const names = here.map((c) => `"${c.title}"${c.year ? ` (${c.year})` : ""}`).join(" and ")
  const unknown = "unknown_library_unreadable", notKnown = answer.reason === unknown || answer.request?.shelf_state === unknown
  return { ...answer, ...(told.length ? { notes: [...new Set([...(answer.notes ?? []), ...told])] } : {}),
    ...(here.length ? { other_library_matches: [...here, ...(answer.other_library_matches ?? []).filter((m) => !here.some((c) => candidateKey(c) === candidateKey(m)))].slice(0, 5),
      other_library_matches_note: `${notKnown ? "Whether the one above is on the shelf isn't known" : "The one above isn't on the shelf yet"}, but ${names} is, and can be what they mean. Name both and ask which. ${SAY_BOTH}` } : {}) }
}
/** Whether a request for what they asked for could have been missed. */
const theirsUnread = (a) => Boolean(seerrSaid.getStore()?.silent || outages.getStore()?.silent || (a.tmdb_id && numbersOf(a).every((path) => outages.getStore()?.unread.has(path) || seerrSaid.getStore()?.failed.has(path))))
/** Whether a title its search gave is requested, or null when that couldn't be read. Without a record of its own, nobody has asked for it. */
async function isRequested(c) {
  if (!c.from?.result.mediaInfo) return false
  const heard = () => heardAbout(c) ?? seerrSaid.getStore()?.numbers.get(numberPath(c))
  if (!heard() && !numberUnread(c)) await seerr(numberPath(c), { timeoutMs: SHORTER_SEARCH_MS }).catch(() => null)
  return heard() ? Boolean(heard().mediaInfo?.requests?.length) : null
}
const ofItsOwn = (missing) => Promise.all(missing.slice(0, 3).map(async (c) => {
  const { kind, title, year, tmdb_id } = c, requested = await isRequested(c)
  return `"${title}" is a ${kind === "series" ? "show" : "film"} of its own (${year ? `${year}, ` : ""}tmdb_id ${tmdb_id}), and it isn't on the shelf. ${requested ? "It's already requested: media_request_status with this number and kind says how far it is."
    : requested === null ? "Whether it's already requested can be told when Jellyseerr answers." : "If that's the one they mean, media_request gets it."}`
}))
/** What the lists don't show when more fit than they hold. */
const moreFit = (all, left = all.filter((c) => c.match !== "subject")) => (left.length ? [`${left.length} more title${left.length === 1 ? "" : "s"} here fit${left.length === 1 ? "s" : ""} these words and ${left.length === 1 ? "isn't" : "aren't"} listed. More of the title narrows it down.`] : [])
/** Without the ones that are one of `known`, which are here. */
const notKnown = (candidates, known) => candidates.filter((x) => !known.some((c) => c.kind === x.kind && ((x.tmdb_id && x.tmdb_id === c.tmdb_id) || (x.tvdb_id && x.tvdb_id === tvdbOf(c)))))
const withOtherNames = (offered, passed) => offered.map((m) => {
  if (m.also_called) return m
  const c = [...(passed?.catalogue ?? []), ...(passed?.quiet ?? [])].find((x) => isCatalogued(x, m) && !hasWords(x.from.title, m.title))
    ?? (passed?.veryName ?? []).find((v) => m.tmdb_id && sameTmdb(v, m) && !hasWords(v.title, m.title) && !hasWords(m.title, v.title))
  return c ? bothNames(m, nameGiven(c)) : m
})
const partUnread = (notes) => notes.some((n) => /^(?:library_unavailable|jellyfin_unavailable|title_resolution_failed)/u.test(n))
// Ten of the library's own, and what is added to them (`beside`) never takes one of their places.
// `left` gets those there was no place for.
const tenOf = (offered, beside = [], left = []) => { let own = 0; return offered.filter((c) => beside.includes(c) || (own += 1) <= 10 || (left.push(c), false)) }
const withHere = (offered, here, left = []) => { const places = Math.max(3, 10 - offered.length); left.push(...here.slice(places)); return [...offered, ...here.slice(0, places)] }
function withPassed(near, passed, left) {
  const kept = tenOf(near.filter((c) => c.tmdb_id || !c.service_id || !passed.some((p) => p.kind === c.kind && p.service_id === c.service_id)), [], left)
  return [...kept, ...passed.filter((p) => !kept.some((c) => sameTmdb(c, p)))]
}

const once = (fn) => { let made; return () => (made ??= fn()) }

/** A film and a show can have the same TMDB number. Unless a kind, or a title that fits only one, says which, they are asked. */
async function whichOfNumber(a, request, { library, titled, language, readOnce }) {
  if (!a.tmdb_id || a.kind || (request && isRequest(a.request_id, request.id))) return {}
  const shelf = await library(), tracked = shelf.filter((c) => c.tmdb_id === a.tmdb_id), notes = []
  const [elsewhere, said] = await Promise.all([
    Promise.all(["series", "movie"].filter((k) => !tracked.some((c) => c.kind === k)).map((kind) => libraryMatches({ tmdb_id: a.tmdb_id, kind }, { library, titled, notes }))),
    saidOfNumber(a.tmdb_id),
  ])
  const here = [...tracked, ...elsewhere.flat().filter((c) => c.in_jellyfin && !c.service_id)]
  const elsewhereSaid = (state) => said.filter((x) => x[state] && !here.some((c) => c.kind === x.kind)).map((x) => x[state])
  // A request that was turned down doesn't make the number two titles, unless there is nothing else.
  const live = [...here, ...elsewhereSaid("requested")], turnedDown = elsewhereSaid("declined"), both = live.length ? live : turnedDown
  const about = (kind) => said.find((x) => x.kind === kind), two = new Set(both.map((c) => c.kind)).size > 1
  const fitting = both.filter((c) => fitsNumber(a.title, c, about(c.kind).detail))
  if (two && fitting.length === 1) return { answer: await mediaRequestStatus({ ...a, kind: fitting[0].kind }, { language, readOnce }) }
  // It's meant when the title given is its own.
  const theirs = a.title && !(live.length && fitting.length) ? turnedDown.filter((c) => fitsNumber(a.title, c, about(c.kind).detail)) : []
  if (theirs.length === 1) return { answer: await mediaRequestStatus({ ...a, kind: theirs[0].kind }, { language, readOnce }) }
  const [one] = both, other = one?.kind === "series" ? "movie" : "series"
  // A declined request makes nobody surer than having none.
  const isDeclined = Boolean(request) && request.media?.tmdbId === a.tmdb_id && Boolean(about(request.type === "tv" ? "series" : "movie")?.declined)
  const isAnothers = isDeclined && live.length > 0 && turnedDown.some((c) => c.kind === (request.type === "tv" ? "series" : "movie"))
  // The library that couldn't be read may have the other kind under this number.
  const misnamed = Boolean(a.title) && !fitting.length
  const alone = !two && Boolean(one) && !theirs.length && (shelf.unread.includes(other) || (misnamed && silentJellyfin(notes))) && (misnamed || (!a.title && (!request || isDeclined) && (tracked.length > 0 || one.request_state === "declined")))
  if (!two && one && !alone && !theirs.length && (request ? isAnothers : one.match === "request")) {
    const answer = await mediaRequestStatus({ ...a, kind: one.kind }, { language, readOnce }), unread = [...new Set([...(answer.notes ?? []), ...notes, ...shelf.notes])]
    return { answer: unread.length ? { ...answer, notes: unread } : answer }
  }
  notes.push(...shelf.notes)
  const { first, failed, listed } = outages.getStore()
  // It refuses a number it has no title of that kind for, which isn't silence unless its search has one.
  const unheard = ({ kind, detail }) => (both.some((c) => c.kind === kind) ? !detail : detail === undefined || (detail === null && listed.has(numberPath({ kind, tmdb_id: a.tmdb_id }))))
  const silent = said.some(unheard) || (misnamed && failed.has("search")) ? first ?? said.find((x) => x.error)?.error : null
  if (!two && !alone) {
    const asked = a.title ?? a.names_episode, late = one && !(asked && !onlyEpisode(asked) && fitsNumber(asked, one, about(one.kind).detail)) && said.find((x) => x.kind === other && x.detail === undefined && x.error)
    return { notes: late ? [...notes, `requests_unavailable: Jellyseerr couldn't be asked whether this number is a ${other === "series" ? "show" : "film"}'s too (${late.error.message}).`] : notes }
  }
  const name = nameOfKind
  if (silent) notes.unshift(`requests_unavailable: Jellyseerr couldn't be asked (${silent.message}); request status is unknown.`)
  return { answer: { found: false, reason: "which_title", library_matches: both,
    note: two ? numberIsBoth(a, both)
      : `This number is ${name(one)}, which ${one.match !== "request" ? "is in the library" : one.request_state === "declined" ? "was requested and turned down" : "is requested"}. Part of the library couldn't be read (see notes), so it may be a ${one.kind === "series" ? "film" : "show"}'s number too. Ask whether they mean ${name(one)}, and if so call again with the tmdb_id and kind "${one.kind}"${one.kind === "movie" || misnamed ? " and no title" : ""}.`,
    ...(notes.length ? { notes: [...new Set(notes)] } : {}),
    diagnosis: { stuck_stage: null, stuck_reason: null, likely_fix: two ? "Pick the one they mean from library_matches." : "Ask whether they mean the one in library_matches.", human_action_required: false } } }
}
const nameOfKind = (c) => `the ${c.kind === "series" ? "show" : "film"}${c.title ? ` ${c.title}` : ""}`
const numberIsBoth = (a, both) => `This number is both ${both.map(nameOfKind).join(" and ")}. Ask which they mean, then call again with the tmdb_id and ${a.title || a.names_episode ? 'kind "movie" and no title for the film, or kind "series" and the same title for the show' : 'kind "movie" for the film, or kind "series" for the show'}.`
const fitsNumber = (asked, c, detail) => [c.title, detail?.originalTitle ?? detail?.originalName].some((n, i) => (n || !i) && !fitsNoYear(asked, n, c.kind, [c.year, releasedIn(detail ?? {})]))
// What Jellyseerr says of the show and of the film with this number: the title, null when it has none, or undefined with the
// error when it didn't answer. Asked on its own, so a refusal for the kind nobody means doesn't make it silent about the other.
const saidOfNumber = (tmdb_id, kinds = ["series", "movie"]) => Promise.all(kinds.map((kind) => outages.run(noOutages(), async () => {
  const found = await findExistingRequest(tmdb_id, kind, false, SHORTER_SEARCH_MS).catch(() => null), detail = heardAbout({ kind, tmdb_id }), year = found?.media.year
  const state = found?.declined ? "declined" : "requested"
  return { kind, detail, error: outages.getStore().first,
    [state]: found?.hasRequest ? { kind, title: found.media.title ?? null, ...(year ? { year } : {}), tmdb_id, match: "request", request_state: state } : null }
})))

// `titled` is one title search for the whole answer: a slow Jellyfin is waited for once.
export const mediaRequestStatus = (a, how = {}) => waitingOnce(() => withTitleSearches(() => noticing(() => requestStatus(a, how))), { reuse: true })
// What else was given can lead to the very request that couldn't be looked up, and then it is known what the id is for.
async function whatRequestIs(a) {
  const said = await readRequest(a)
  if (!said.unread) return said
  const { request_id, ...rest } = a, { tmdb_id: _, ...byTitle } = rest
  // The number can be a film's and a show's, and then each is looked at for this request.
  const each = a.tmdb_id && !a.kind ? ["series", "movie"].map((kind) => ({ tmdb_id: a.tmdb_id, kind })) : []
  for (const asked of [rest, ...each, ...(a.title && a.tmdb_id ? [byTitle] : [])]) {
    const found = (await noticing(() => requestStatus(asked, { language: false })).catch(() => null))?.request
    if (!isRequest(request_id, found?.id)) continue
    return { request: { id: Number(found.id.replace(/^jellyseerr:/, "")), type: found.kind === "series" ? "tv" : "movie", createdAt: found.submitted_at,
      status: Number(Object.keys(REQUEST_STATUS).find((n) => REQUEST_STATUS[n] === found.jellyseerr_status)),
      media: { tmdbId: found.tmdb_id, tvdbId: found.tvdb_id, externalServiceId: found.sonarr_id ?? found.radarr_id, title: found.title, year: found.year } } }
  }
  return said
}
async function requestStatus(a, { language = true, readOnce = once(() => readLibrary(a.kind)), titled = once(async () => findLibraryCandidates(a.title, a.kind, await readOnce())), requestedOnly = false } = {}) {
  const byRequest = await whatRequestIs(a), { request_id } = a
  a = withRequest(a, byRequest)
  if (request_id && !a.request_id) {
    const found = await requestStatus(a, { language, readOnce, titled, requestedOnly })
    return { ...found, ...(found.searched ? { searched: { ...found.searched, request_id } } : {}), ...(byRequest.unread ? { notes: [...(found.notes ?? []), requestUnread], request_unread: true } : {}) }
  }
  const again = requestedOnly ? null : await byIdWithEpisode(a, (b) => mediaRequestStatus(b, { language, readOnce }), readOnce)
  if (again?.film) {
    const { first } = outages.getStore()
    const theirs = first && !isRequest(a.request_id, again.film.id) && a.kind !== "movie" && await showUnheard(a.title, again.film)
    const silent = theirs || (first && !isRequest(a.request_id, again.film.id) && !heardAbout(again.film))
    const unread = [...(silent ? [`requests_unavailable: Jellyseerr couldn't be asked (${first.message}); request status is unknown.`] : []), ...(again.notes ?? []), ...(await libraryOrNotes(readOnce, a.kind)()).notes]
    return { found: false, reason: "which_title", library_matches: [again.film], note: theirs ? `${filmNotShow(again.film)} The show they named may have this number too, which can be told when Jellyseerr answers.` : filmNotShow(again.film),
      ...(unread.length ? { notes: [...new Set(unread)] } : {}),
      diagnosis: { stuck_stage: null, stuck_reason: null, likely_fix: null, human_action_required: false } }
  }
  if (again?.gone) return mediaRequestStatus({ ...a, request_id: undefined }, { language, readOnce })
  if (again) return again.episode ? statusWithEpisode(again.found, again.episode) : again.found
  const library = libraryOrNotes(readOnce, a.kind)
  let silent = null
  const passed = []
  let failed = null
  let request = await resolveTarget(a, titled, () => libraryMatches({ title: a.title, kind: a.kind }, { library, titled, notes: [] }), library, passed, byRequest.request).catch((e) => {
    if (!a.tmdb_id && !a.title) throw e
    failed = silent = e
    return null
  })
  const which = requestedOnly ? null : await whichOfNumber(a, request, { library, titled, language, readOnce })
  if (which?.answer) return which.answer
  const notes = []
  // Another question may have failed, but what Jellyseerr said about the very titles this answer is about settles them.
  let heard = false
  const misfit = (c) => Boolean(a.title && c.title) && [c.title, c.original].every((n) => !n || fitsNoYear(a.title, n, c.kind, yearsOf(c)))
  const unasked = (c) => Boolean(heardAbout(c)) && !heardAbout(c).mediaInfo?.requests?.length
  const neverAsked = (c) => { const { listed } = outages.getStore(); return Boolean(c.tmdb_id) && (unasked(c) || (!heardAbout(c) && listed.has(numberPath(c)) && !listed.get(numberPath(c)).mediaInfo)) }
  const answeredAbout = async (titles) => {
    const { listed, failed } = outages.getStore(), unread = silentJellyfin(notes)
    if (!a.tmdb_id || unread || !titles.length || !titles.every(unasked) || failed.has("request")) return
    const other = titles.some(misfit)
    if (other && failed.has("search")) return // the title given may be another one, and nobody could look
    // With no kind given, the number may be another title too. One refusal says it isn't, unless something here points to it.
    const either = a.kind || (a.title && !other) ? [] : ["movie", "series"].map((kind) => ({ kind, tmdb_id: a.tmdb_id })).filter((c) => !titles.some((t) => t.kind === c.kind) && !heardAbout(c))
    for (const c of either) {
      if (a.names_episode && c.kind === "series" ? await showUnheard(a.names_episode, titles[0]) : heardAbout(c) === undefined || listed.has(numberPath(c))) return
    }
    settled()
  }
  const settled = () => {
    heard = true
    outages.getStore().excused = outages.getStore().failures
    silent = null
    notes.splice(0, notes.length, ...notes.filter((n) => !n.startsWith("requests_unavailable")))
  }
  // With only a title, it has to have answered the search, and about every title of that very name. A lookup of any other that
  // failed says nothing about theirs. One its search lists with nothing more was never requested.
  // Two titles can share a name, so one that failed is only another when the search shows it by another name.
  const onlyOthersFailed = () => {
    const { listed, failed, unread } = outages.getStore()
    if (a.tmdb_id || !a.title || failed.has("search") || failed.has("request")) return false
    return [...unread].every((path) => (a.kind && !path.startsWith(numberPath({ kind: a.kind, tmdb_id: "" }))) || (listed.has(path) && (!listed.get(path).mediaInfo || !mayBeNamed(a.title, listed.get(path)))))
  }
  const answeredByName = async () => {
    const { first, listed } = outages.getStore()
    if (heard || !first || passed.guessed || !onlyOthersFailed()) return
    const seen = [], onShelf = (title, kind, titled) => libraryMatches({ title, kind }, { library, titled, notes: seen }).then((l) => l.filter((c) => c.match === "exact"), (e) => { seen.push(`library_unavailable: ${e.message}`); return [] })
    const theirs = [...(passed.veryName ?? []), ...await onShelf(a.title, a.kind, titled)]
    for (const x of a.kind === "movie" ? [] : allShorter(a.title).filter((x) => x.episode && !x.unsure)) {
      const shows = await onShelf(x.title, "series", once(async () => findLibraryCandidates(x.title, "series", await library())))
      theirs.push(...(passed.showOf?.(x) ?? []), ...shows)
    }
    if ([...notes, ...seen, ...((await library()).notes ?? [])].some((n) => /^(?:library|jellyfin)_unavailable/u.test(n))) return
    if (theirs.length && theirs.every(neverAsked)) {
      settled()
      // A similar one that Jellyseerr knows and didn't answer about may be requested, and the one they mean, so it's still offered.
      const unanswered = [...listed.values()].filter((r) => r.mediaInfo).map((r) => ({ kind: r.mediaType === "tv" ? "series" : "movie", title: r.title ?? r.name ?? null, tmdb_id: r.id, ...(releasedIn(r) ? { year: releasedIn(r) } : {}), match: "request", request_state: "unknown" }))
        .filter((c) => (!["movie", "series"].includes(a.kind) || c.kind === a.kind) && !heardAbout(c) && !passed.some((p) => sameTmdb(p, c)))
      passed.push(...unanswered.slice(0, Math.max(0, 3 - passed.length)))
    }
  }
  const noticeSilence = () => {
    // A question asked since then can fail too, and it may have been about theirs.
    if (heard && !a.tmdb_id && !onlyOthersFailed()) heard = false
    if (heard) return
    silent ??= outages.getStore().first
    if (silent && !notes.some((n) => n.startsWith("requests_unavailable"))) notes.unshift(`requests_unavailable: Jellyseerr couldn't be asked (${silent.message}); request status is unknown.`)
  }
  if (!request) {
    await answeredByName()
    noticeSilence()
  }
  let unread = Boolean(request) && !requestedOnly && episodeUnread(a, request)
  if (!requestedOnly && (a.title || a.tmdb_id) && !(request && isRequest(a.request_id, request.id))) {
    const tracked = await trackedAs(a, titled, notes, library)
    // Jellyseerr's search also finds other titles, and a fix acts on what is found, so a request for one of those doesn't count.
    const other = request && (a.tmdb_id ? request.media?.tmdbId !== a.tmdb_id : tracked.length && !tracked.some((c) => c.kind === (request.type === "tv" ? "series" : "movie")
      && ((c.tmdb_id && c.tmdb_id === request.media?.tmdbId) || c.service_id === request.media?.externalServiceId)))
    if (other) {
      request = null
      // What is here can go by another name in Jellyseerr, so it's asked about by its number before it's called never requested.
      const own = a.tmdb_id ? [] : await Promise.all(tracked.map((c) => c.tmdb_id && findExistingRequest(c.tmdb_id, c.kind, false, SHORTER_SEARCH_MS).catch(() => null)))
      if (tracked.length === 1 && own[0]?.hasRequest) request = { ...own[0], media: { ...own[0].media, externalServiceId: tracked[0].service_id } }
      else {
        // One with no number can't be asked about, so whether it was requested stays unknown.
        const unnumbered = !a.tmdb_id && tracked.find((c) => !c.tmdb_id)
        if (unnumbered) silent ??= outages.getStore().first ?? new Error(`${unnumbered.kind === "series" ? "Sonarr" : "Radarr"} has no TMDB number for it`)
        else await answeredByName()
        noticeSilence()
      }
    }
    if (!request) await answeredAbout(tracked)
    if (tracked.length) unread = false // the library has a title of exactly that name
    // With one of the two libraries silent, there may be a second title of this name. A number with a kind or its own title settles it.
    const settles = a.tmdb_id && (a.kind || (a.title && tracked.length && !fitsNoYear(a.title, tracked[0].title, tracked[0].kind, yearsOf(tracked[0]))))
    if (!request && tracked.length === 1 && (settles || !notes.some((n) => !n.startsWith("requests_unavailable")))) request = { ...asRequest(tracked[0]), unknown: Boolean(silent) }
  }
  let near = null, nearEpisode = null, onlyInJellyfin = null
  const allAnswered = () => !silent && !notes.some((n) => n.startsWith("library_unavailable"))
  if ((!request || unread) && !requestedOnly) {
    const heard = a.title && allShorter(a.title).some((x) => x.episode) ? (await titled().catch(() => [])).notes : []
    const catalogue = []
    const named = await showNamed(a, await library(), { askJellyfin: !silentJellyfin(heard), askSeerr: !silent || onlyOthersFailed(), catalogue })
    if (!passed.catalogue?.length) passed.catalogue = catalogue // what fits the fullest words comes first
    noticeSilence()
    if (named?.show) {
      const { show, cut, ...how } = named
      const episode = episodeAsked(cut, show, how)
      // Asked by its number, the show says for itself whether Jellyseerr answered about it.
      const byNumber = show.tmdb_id && (!silent || onlyOthersFailed())
      if (show.service_id || byNumber || (!silent && !shelved(show))) {
        const [found, said] = await Promise.all([byNumber ? mediaRequestStatus({ tmdb_id: show.tmdb_id, kind: "series" }, { language, readOnce }) : statusOf({ ...asRequest(show), unknown: Boolean(silent) }, { language }), episode])
        const more = silent ? notes.filter((n) => !byNumber || !n.startsWith("requests_unavailable")) : []
        return statusWithEpisode(more.length ? { ...found, notes: [...new Set([...(found.notes ?? []), ...more])] } : found, said)
      }
      nearEpisode = (await episode).say
      if (allAnswered()) onlyInJellyfin = [show]
    }
    near = named?.near ?? (nearEpisode ? [named.show] : null)
    // Only a loose match is left, so they have to say whether it's the one.
    if (!near && request) near = [{ kind: request.type === "tv" ? "series" : "movie", title: request.media?.title ?? null, tmdb_id: request.media?.tmdbId ?? null, match: "request" }]
    if (near) request = null
  }
  if (!request && !requestedOnly && a.tmdb_id) {
    const there = (await libraryMatches({ ...a, request_id: undefined, title: undefined }, { library, titled, notes })).filter((c) => c.in_jellyfin && !c.service_id)
    const fitting = there.filter((c) => !namesOther(a.title, c.title, c.kind, c.year))
    const those = fitting.length ? fitting : there
    await answeredAbout(those)
    if (those.length) [onlyInJellyfin, near] = [those, null]
  }
  if (onlyInJellyfin) {
    if (a.tmdb_id && namesOther(a.title, onlyInJellyfin[0].title, onlyInJellyfin[0].kind, onlyInJellyfin[0].year) && !(await givenItsFirstName(a.title, onlyInJellyfin[0], [onlyInJellyfin[0].year]))) notes.push(idIsFor(a.title, onlyInJellyfin[0].title))
    const partRead = notes.some((n) => n.startsWith("library_unavailable")), { kind: theirs } = onlyInJellyfin[0], unreadKinds = (await library()).unread
    const app = theirs === "series" ? "Sonarr" : "Radarr", other = theirs === "series" ? "Radarr" : "Sonarr", otherUnread = !a.kind && unreadKinds.some((k) => k !== theirs)
    const unknown = [...(unreadKinds.includes(theirs) ? [`whether ${app} has it too, or it's downloading,`] : []), ...(otherUnread ? [`whether ${other} has a ${theirs === "series" ? "film" : "show"} with this number`] : [])]
    return { found: false, reason: partRead ? "in_jellyfin" : "only_in_jellyfin", ...(nearEpisode ? { episode_asked: nearEpisode } : {}), library_matches: onlyInJellyfin,
             note: (partRead ? `It's on the shelf in Jellyfin. ${silent ? "Jellyseerr couldn't be asked whether it was requested, and part" : "Part"} of the library couldn't be read (see notes), so ${unknown.join(" and ")} isn't known. media_play_or_resolve says how to watch it.`
               : silent ? "It's on the shelf in Jellyfin, but Jellyseerr couldn't be asked whether it was requested. media_play_or_resolve says how to watch it."
               : "It's on the shelf, and only Jellyfin knows it, so there is no request or download to report. media_play_or_resolve says how to watch it.") + (onlyInJellyfin.some((c) => c.also_called) ? ` ${SAY_BOTH}` : ""),
             ...(notes.length ? { notes: [...new Set(notes)] } : {}), diagnosis: { stuck_stage: null, stuck_reason: null, likely_fix: null, human_action_required: false } }
  }
  const matchesByTitle = async () => {
    const heard = [], found = await libraryMatches({ title: a.title, kind: a.kind }, { library, titled, notes: heard })
    return resolutionOf(heard.length ? withNotes(found, heard) : found, a.title)
  }
  if (!request) {
    const numbered = near || !a.tmdb_id ? [] : heardByNumber(a)
    if (numbered.length && !heard) {
      const here = (await library()).filter((c) => c.tmdb_id === a.tmdb_id && (!a.kind || c.kind === a.kind))
      // With an old request id, nobody has looked on Jellyfin's shelf yet.
      const seen = [], shelved = a.request_id && !requestedOnly && (await libraryMatches({ ...a, title: undefined }, { library, titled, notes: seen })).some((c) => c.in_jellyfin)
      notes.push(...seen.filter((n) => !notes.includes(n)))
      if (!shelved) await answeredAbout(here.length ? here : numbered)
    }
    if (requestedOnly && failed && !heard) throw failed
    const resolution = near ? { library_matches: near, lookup_candidates: [], notes: [] } : a.title ? await matchesByTitle().catch(() => null) : null
    if (resolution && !near && !requestedOnly && !a.tmdb_id && !a.request_id && !passed.length && !resolution.library_matches.some((c) => c.match !== "subject")) {
      const heard = [...(resolution.notes ?? [])], spoken = await spokenMatch(a, await library(), heard, { askSeerr: !silent }).catch(() => null)
      const nearly = spoken?.matches.length ? [] : await nearlyNamed(a, await library(), heard, { askSeerr: !silent }).catch(() => []), offered = spoken?.matches.length ? spoken.matches : nearly
      resolution.library_matches = [...offered, ...resolution.library_matches.filter(notAmong(offered))]
      if (!passed.catalogue?.length) passed.catalogue = spoken?.catalogue
      if (spoken?.matches.length) resolution.lookup_candidates = []
      notes.push(...heard.filter((n) => !notes.includes(n) && !resolution.notes?.includes(n)))
      noticeSilence()
    }
    const left = [], asides = []
    if (resolution) resolution.library_matches = withPassed(resolution.library_matches, passed, left)
    let unreadPart = false, aside = [], nowhere = []
    const alone = !resolution?.library_matches.length // then it can still be here under another name
    if (resolution && !(alone && (requestedOnly || a.tmdb_id)) && !resolution.library_matches.some((c) => c.match === "exact")) {
      const told = [...notes, ...(resolution.notes ?? []), ...((await library()).notes ?? [])], before = told.length
      passed.lookups = resolution.lookup_candidates
      const { here, elsewhere, missing, known, guessed } = await catalogueAside(passed, alone ? [] : resolution.library_matches, await library(), told, a)
      nowhere = missing
      if (guessed) asides.push(guessed)
      notes.push(...told.slice(before))
      if (!alone) aside = told.slice(before) // what they asked about was looked for, so this is only about the others
      unreadPart = partUnread(told)
      resolution.library_matches = withHere(withOtherNames(resolution.library_matches, passed), here, left)
      resolution.lookup_candidates = notKnown(resolution.lookup_candidates, known)
      if (!alone || here.length) resolution.lookup_candidates = [...resolution.lookup_candidates, ...elsewhere.filter((c) => !resolution.lookup_candidates.some((x) => isCatalogued(c, x))).slice(0, 10).map((c) => ({ ...c, ...(unreadPart ? { in_library: null, not_in_library: null } : { in_library: false, not_in_library: true }) }))]
    }
    if (!heard && passed.unlooked && !resolution?.library_matches.length) { // one that may exist under that name isn't called never requested
      if (requestedOnly) throw passed.unlooked
      silent ??= passed.unlooked
      noticeSilence()
    }
    const said = [...new Set([...(resolution?.notes ?? []), ...notes])], some = resolution?.library_matches.length, silentLibrary = notes.some((n) => !n.startsWith("requests_unavailable") && !lookupUnread(n) && !aside.includes(n)) || said.some((n) => n.startsWith("jellyfin_unavailable") && !aside.includes(n))
    // Nobody could look the title up everywhere, and what did answer doesn't know it.
    const unlooked = !some && !resolution?.lookup_candidates.length && said.some(lookupUnread)
    // Nobody requested this one title. With no kind, or another title given, that says nothing about any other, so name it.
    const [only] = numbered
    if (!silent && numbered.length === 1 && only.title && (!a.kind || misfit(only))) {
      said.push(`Jellyseerr has this number as the ${only.kind === "series" ? "show" : "film"} "${only.title}", and nobody has requested it.${misfit(only) ? ` The title given with it was "${a.title}".` : ""}`)
    }
    if (!requestedOnly) said.push(...asides, ...moreFit(left))
    if (!requestedOnly && some && !silentLibrary && !unreadPart && !said.some((n) => n.startsWith("library_unavailable"))) said.push(...await ofItsOwn(nowhere))
    // For playing, which asks more after this: nobody requested the very title, so nothing that fails later makes that unknown.
    passed.nobodyAsked = !silent && (a.tmdb_id ? heard && !numbered.some(misfit) : heard || (!passed.guessed && Boolean(passed.veryName?.length) && passed.veryName.every(neverAsked)))
    return { found: false, reason: silent ? "requests_unavailable" : "no_matching_request", ...(requestedOnly ? { passed, request_unread: outages.getStore().failed.has("request") } : {}), ...(nearEpisode ? { episode_asked: nearEpisode } : {}),
             searched: { request_id: a.request_id ?? null, tmdb_id: a.tmdb_id ?? null, title: a.title ?? null },
             ...(resolution ? { library_matches: resolution.library_matches, lookup_candidates: resolution.lookup_candidates } : {}),
             ...(some ? { note: `None of these is surely the one asked for.${resolution.lookup_candidates.some((c) => c.source === "jellyseerr_search") ? ` lookup_candidates has other titles that may be what they meant, which ${unreadPart ? "may be in the part of the library that couldn't be read (see notes)" : "weren't found in the library"}.` : ""}${resolution.library_matches.some((c) => c.also_called) ? ` ${SAY_BOTH}` : ""} Call again with ${near ? "the same title and" : "only"} the kind and tmdb_id of the one they mean, or use media_search_now with its service_id.` } : {}),
             ...(said.length ? { notes: said } : {}),
             diagnosis: { stuck_stage: silent || (some && !silentLibrary) ? null : "request", stuck_reason: silentLibrary ? "library_unreadable" : silent ? "requests_unavailable" : some ? null : unlooked ? "lookup_unreadable" : "never_requested",
                          likely_fix: silent ? (some ? "Pick the one they mean from library_matches; request status can be checked when Jellyseerr answers." : "Try again when Jellyseerr answers; it may already be requested.") : some ? `Pick the one they mean from library_matches; if it is none of them, ${silentLibrary ? "try again when the library answers (see notes): it may be there already." : "submit it with media_request."}` : silentLibrary ? "Try again when the library answers (see notes): it may be there already." : unlooked ? "Try again in a few minutes: the title couldn't be looked up everywhere (see notes)." : "Submit it with media_request.", human_action_required: false } }
  }
  const status = await statusOf(request, { language, byTitle: a.title && !a.tmdb_id && !a.request_id ? titled : null })
  const unsaid = [...(silent ? notes : []), ...(which?.notes ?? [])]
  if (unsaid.length) status.notes = [...new Set([...(status.notes ?? []), ...unsaid])]
  // A title of the same words can be here under another name, and then it may be the one they mean.
  const beside = a.title && !a.tmdb_id && !a.request_id && !status.file?.on_shelf ? await hereBeside(passed, status.request, await library()) : { here: [], told: [] }
  if (requestedOnly) status.beside = beside
  else Object.assign(status, withBeside(status, beside))
  if (request.otherName && status.request.title && !allShorter(a.title).some((x) => x.episode)) {
    status.notes = [...(status.notes ?? []), `This is about ${status.request.title}, which Jellyseerr's search gives for "${a.title}". Unless you know that as another name for it, ask whether it's the one they mean.`]
  }
  // A request that isn't in Sonarr or Radarr yet, or that they can't be asked about, has only its number.
  if (!status.request.title && status.request.tmdb_id && foundById(a, status.request)) {
    const known = (await findExistingRequest(status.request.tmdb_id, status.request.kind, true, SHORTER_SEARCH_MS).catch(() => null))?.media
    if (known?.title) Object.assign(status.request, { title: known.title, year: status.request.year ?? known.year })
  }
  // For playing, which may set this one aside for the show they named: another of that name couldn't be looked up.
  if (requestedOnly && outages.getStore().first && !a.tmdb_id && !onlyOthersFailed()) status.unread = `requests_unavailable: Jellyseerr couldn't be asked (${outages.getStore().first.message}); request status is unknown.`
  if (a.title && status.request.tmdb_id && foundById(a, status.request)) {
    const itsYear = (await library()).find((c) => c.year && sameTmdb(c, status.request))?.year
    if (itsYear && itsYear !== status.request.year) status.request.other_year ??= itsYear
  }
  if (requestedOnly || !foundById(a, status.request) || !fitsNoYear(a.title, status.request.title, status.request.kind, yearsOf(status.request)) || await givenItsFirstName(a.title, status.request, yearsOf(status.request))) return status
  return { ...status, notes: [...(status.notes ?? []), idIsFor(a.title, status.request.title)] }
}

// What Sonarr and Radarr have under the very title or id asked for, requested or not. `notes` gets whatever didn't answer.
async function trackedAs(a, titled, notes, library) {
  const heard = []
  const named = a.tmdb_id ? (await library()).filter((c) => c.tmdb_id === a.tmdb_id && (!a.kind || c.kind === a.kind))
    : (await libraryMatches({ title: a.title, kind: a.kind }, { library, titled, notes: heard }).catch((e) => { heard.push(`library_unavailable: ${e.message}`); return [] })).filter((c) => c.match === "exact")
  notes.push(...(a.tmdb_id ? (await library()).notes : heard).filter((n) => n.startsWith("library_unavailable")))
  return named.filter((c) => c.service_id)
}
// The shape of a request, for a title that has none.
const asRequest = (c) => ({ type: c.kind === "series" ? "tv" : "movie", media: { tmdbId: c.tmdb_id, tvdbId: c.tvdb_id, externalServiceId: c.service_id } })

// Every stage of one title. `request` is Jellyseerr's, or the same shape with no id for a title Sonarr or Radarr has that nobody requested.
async function statusOf(request, { language = true, byTitle = null } = {}) {
  const kind = request.type === "tv" ? "series" : "movie"
  const media = request.media ?? {}
  let svcId = media.externalServiceId ?? null

  const result = {
    found: true,
    request: {
      id: request.id ? `jellyseerr:${request.id}` : null,
      kind,
      tmdb_id: media.tmdbId ?? null,
      tvdb_id: media.tvdbId ?? null,
      jellyseerr_status: request.id ? requestStatusOf(request, "unknown") : request.unknown ? "unknown" : "never_requested",
      shelf_state: svcId ? "unknown_library_unreadable" : "not_on_shelf",
      submitted_at: request.createdAt,
      sonarr_id: kind === "series" ? svcId : null,
      radarr_id: kind === "movie" ? svcId : null,
    },
    search: null, download: null, file: null, chain: null, diagnosis: null,
  }
  if (media.title) result.request.title = media.title // Sonarr's or Radarr's own name replaces it
  if (media.year) result.request.year = media.year

  const app = kind === "series" ? "Sonarr" : "Radarr"
  let entity = null, queueRecs = [], history = [], historyUnread = null, refused = false
  const noHistory = (e) => { historyUnread = `${app}'s history couldn't be read (${e.message}).`; return [] }
  // Jellyseerr learns a show's number in Sonarr only at a scan, so one that was taken out and added again has a new number, or none yet.
  const byTvdb = async () => (media.tvdbId ? (await sonarr("/series")).find((show) => show.tvdbId === media.tvdbId) : undefined)
  try {
    if (kind === "series" && !svcId) svcId = result.request.sonarr_id = (await byTvdb())?.id ?? null
    if (kind === "series" && svcId) {
      entity = await sonarr(`/series/${svcId}`).catch(async (e) => {
        const again = /_http_404$/u.test(e.code) && await byTvdb()
        if (!again) throw e
        svcId = result.request.sonarr_id = again.id
        return again
      })
    }
    if (kind === "series" && entity) {
      let episodes
      ;[queueRecs, history, episodes] = await Promise.all([itemQueue(kind, svcId), sonarr("/history/series", { query: { seriesId: svcId } }).catch(noHistory), seriesEpisodes(svcId).catch((e) => { result.episode_dates_unread = e.message; return [] })])
      const regular = episodes.filter((e) => e.seasonNumber > 0)
      result.not_out_yet = seriesNotOutYet(entity, regular)
      result.nothing_monitored = seriesNotMonitored(entity, regular)
      result.request.title = entity.title
      const extras = entity.seasons?.find((s) => s.seasonNumber === 0)?.statistics
      result.file = { on_shelf: (entity.statistics?.episodeFileCount ?? 0) > 0,
                      episodes_on_disk: (entity.statistics?.episodeFileCount ?? 0) - (extras?.episodeFileCount ?? 0),
                      episodes_total: (entity.statistics?.episodeCount ?? 0) - (extras?.episodeCount ?? 0),
                      size_bytes: entity.statistics?.sizeOnDisk ?? 0,
                      path: entity.path ?? null }
    }
    if (kind === "movie" && svcId) entity = await radarr(`/movie/${svcId}`)
    if (kind === "movie" && entity) {
      ;[queueRecs, history] = await Promise.all([itemQueue(kind, svcId), radarr("/history/movie", { query: { movieId: svcId } }).catch(noHistory)])
      result.request.title = entity.title
      result.file = { on_shelf: Boolean(entity.hasFile), size_bytes: entity.sizeOnDisk ?? 0, path: entity.path ?? null }
    }
    if (entity) {
      result.request.shelf_state = shelfStateOf(libraryCandidate(kind, entity, queueRecs.length > 0))
      if (entity.year) {
        if (media.year && media.year !== entity.year) result.request.other_year = media.year
        result.request.year = entity.year
      }
    }
  } catch (e) {
    result.chain_error = e.message
    refused = /_http_404$/u.test(e.code ?? "") // it answered, and doesn't have that number
    if (kind === "series" && !svcId) result.request.shelf_state = "unknown_library_unreadable"
  }
  // A file put on the shelf by hand is only in Jellyfin (#452). What Sonarr or Radarr has is theirs to say: Jellyfin can still list a file they just removed.
  let copy = null, shelfUnread = null
  if (!entity && (!result.chain_error || refused) && (media.tmdbId || media.tvdbId) && JELLYFIN.url && JELLYFIN.apiKey) {
    const inJellyfin = (ids) => withinTime(jellyfinCopy(kind, { title: media.title, ...ids })).catch((e) => { shelfUnread = jellyfinSilent(e); return null })
    copy = await inJellyfin({ tmdbId: media.tmdbId, tvdbId: media.tvdbId })
    // Jellyfin can have a show by its TVDB number only, beside an empty entry with the other. Sonarr knows that number when Jellyseerr doesn't (#451).
    if (!copy && !shelfUnread && kind === "series" && media.tmdbId) {
      const known = media.tvdbId || media.title ? media : (await findExistingRequest(media.tmdbId, kind, true, SHORTER_SEARCH_MS).catch(() => null))?.media
      const tvdbId = known?.tvdbId ?? (known?.title ? await tvdbInSonarr(known.title, media.tmdbId).catch((e) => { shelfUnread = sonarrUnsure(e); return 0 }) : 0)
      if (tvdbId) copy = await inJellyfin({ tvdbId })
    }
    if (copy) {
      result.file = { ...copy.file, only_in_jellyfin: true, title_in_jellyfin: copy.title }
      result.request.title ??= copy.title
    }
    if (copy || shelfUnread) result.request.shelf_state = copy ? "available" : "unknown_library_unreadable"
    if (shelfUnread) result.notes = [shelfUnread]
  }
  if (refused) {
    result.request[kind === "series" ? "sonarr_id" : "radarr_id"] = null // nothing is left under that number to act on
    if (!copy && !shelfUnread) result.request.shelf_state = "not_on_shelf"
  }

  const grabs = (history ?? []).filter((h) => h.eventType === "grabbed")
  result.search = {
    grab_attempts: historyUnread ? null : grabs.length,
    ...(historyUnread ? { history_unread: historyUnread } : {}),
    last_grab_at: grabs[0]?.date ?? null,
    last_grab_title: grabs[0]?.sourceTitle ?? null,
    monitored: entity ? Boolean(entity.monitored) : null,
  }
  const statusNow = Date.now()
  result.download = computeDownloadState(queueRecs, statusNow, (r) => observeProgress(progressKey(r, kind), r, statusNow))

  const blocked = await blockedImports(kind, queueRecs, statusNow)
  if (blocked.length) result.download.import_blocked = blocked

  const chain = await chainHealth(kind)
  result.chain = chain
  result.diagnosis = result.chain_error && !refused ? { stuck_stage: null, stuck_reason: "library_unreadable", likely_fix: null, human_action_required: chain.healthy === false,
    summary: `${app} couldn't be read (${result.chain_error}), so how far this has come isn't known. It may be here already; ask again when ${app} answers.${chain.healthy === false ? ` Nothing new can download either: ${chain.problems.map((p) => p.message).join(" ")}` : ""}` } : copy ? readyInJellyfin(result, app) : diagnose({ result, chain, entity, kind })
  if (shelfUnread) Object.assign(result.diagnosis, { stuck_stage: null, stuck_reason: "library_unreadable", likely_fix: null, human_action_required: chain.healthy === false,
    summary: `${shelfUnread.startsWith("jellyfin") ? "Jellyfin couldn't be read, so this may be on the shelf already; ask again when Jellyfin answers." : "Sonarr couldn't say which show this is, so it may be on the shelf already under another name; ask again later."} If it isn't there: ${result.diagnosis.summary}` })
  const titleMatches = byTitle?.().catch(() => [])
  if (language && result.file?.on_shelf && !copy) {
    const starts = await startsIn(kind, entity)
    if (starts) result.file.starts_in = starts
    const say = [starts?.not_known, starts?.tell_them, starts?.not_certain].filter(Boolean).join(" ")
    if (say && result.diagnosis?.summary) result.diagnosis.summary += ` ${say}`
  }
  // A title can match more than one tracked item: on 2026-11-19 "holmes" found the old Sherlock Holmes request while the
  // person meant the Elizabeth Holmes documentary Radarr was waiting on. Name the other matches so the answer can too.
  if (titleMatches) {
    const library = await titleMatches
    if (library.notes) result.notes = [...new Set([...(result.notes ?? []), ...library.notes])]
    const others = library
      .filter((c) => !(c.kind === kind && ((c.tmdb_id && c.tmdb_id === result.request.tmdb_id) || (svcId && c.service_id === svcId))))
      .slice(0, 5)
    if (others.length) {
      result.other_library_matches = others
      result.other_library_matches_note = "The person may mean one of these tracked titles instead of the request above."
    }
  }
  return result
}

function readyInJellyfin({ request, file }, app) {
  const named = bareTitle(request.title) === bareTitle(file.title_in_jellyfin) ? "" : ` as "${file.title_in_jellyfin}"`, n = file.episodes_on_disk
  return { stuck_stage: null, stuck_reason: null, likely_fix: null, human_action_required: false,
           summary: `Ready to watch: it's on the shelf in Jellyfin${named}. Nothing is stuck.${n === undefined ? "" : ` ${n} episode${n === 1 ? " is" : "s are"} there. Whether that's all of them isn't known, because ${app} would have to say.`} ${file.starts_in.not_known}` }
}

// The deterministic core, split out so it can be tested without a live
// Sonarr/Radarr. `computeDownloadState` and `diagnose` are the whole reason the
// media surface can answer "why hasn't this downloaded" without the agent
// guessing, and D-013 (a stalled download read as progress) shipped verified
// only in production because there was no seam to test them through.
//
// A season pack shows up as one queue row per episode, all sharing one
// downloadId. Summing rows would report a 45 GB pack as 450 GB, so size and
// "how many downloads" are counted per distinct download, not per row. A
// torrent that has not moved a byte since it was grabbed is dead, not slow:
// Radarr reports trackedDownloadStatus "ok" for these indefinitely, so
// progress is measured against age rather than trusted from the row.
// The one stall rule: nothing downloaded yet, and older than the stall window.
// A download that never started, or one still unfinished days later (e.g. stuck at
// 99.85% with no seeders for the last piece), will not finish on its own.
const STUCK_INCOMPLETE_AFTER_HOURS = 72

export function isStalledRow(r, nowMs) {
  if (!((r.size ?? 0) > 0) || !r.added) return false
  const ageHours = (nowMs - Date.parse(r.added)) / 3_600_000
  const left = r.sizeleft ?? 0
  if (left >= r.size) return ageHours >= STALL_AFTER_HOURS
  return left > 0 && ageHours >= STUCK_INCOMPLETE_AFTER_HOURS
}

const rowPercent = (r) => ((r.size ?? 0) > 0 ? Math.round((((r.size ?? 0) - (r.sizeleft ?? 0)) / r.size) * 100) : null)

// The one stall classification, shared by the status, diagnosis, queue, fill and blocklist
// surfaces. `previous` is the persisted progress memory for this download (or undefined).
// Returns null while the download may still be moving; otherwise the kind, whether the stall
// is confirmed (only confirmed stalls are acted on) and the facts the owner is told.

export function classifyStall(row, nowMs, previous) {
  const why = stallReason(row, nowMs, previous)
  if (!why) return null
  const unchanged = barelyMoved(previous, row.sizeleft ?? 0) ? previous.at : null
  return {
    kind: why.stall, confirmed: why.confirmed, state: why.confirmed ? "stalled" : "suspected",
    percent_complete: rowPercent(row),
    age_hours: row.added ? Math.round((nowMs - Date.parse(row.added)) / 3_600_000) : null,
    no_eta: !hasEta(row),
    unchanged_since: unchanged === null ? null : new Date(unchanged).toISOString(),
    unchanged_hours: unchanged === null ? null : Math.round((nowMs - unchanged) / 3_600_000),
  }
}

// `previousFor(row)` reads the progress memory for a queue row; without it nothing is confirmed
// beyond the age rules.
export function computeDownloadState(queueRecs, nowMs, previousFor = () => undefined) {
  const byDownload = new Map()
  for (const r of queueRecs) byDownload.set(r.downloadId ?? `row:${r.id}`, r)
  const downloads = [...byDownload.values()]
  const sizeLeft = downloads.reduce((s, r) => s + (r.sizeleft ?? 0), 0)
  const sizeTotal = downloads.reduce((s, r) => s + (r.size ?? 0), 0)
  const classified = downloads
    .map((r) => ({ r, c: classifyStall(r, nowMs, previousFor(r)) }))
    .filter((x) => x.c)
    .map(({ r, c }) => ({
      title: r.title ?? null,
      added_at: r.added ?? null,
      size_gb: Number(((r.size ?? 0) / 1073741824).toFixed(2)),
      queue_id: r.id ?? null,
      ...c,
    }))
  const slowItems = downloads
    .filter((r) => isStalledRow(r, nowMs) && (r.sizeleft ?? 0) < (r.size ?? 0) && !classifyStall(r, nowMs, previousFor(r)))
    .map((r) => ({ title: r.title ?? null, percent_complete: rowPercent(r), timeleft: r.timeleft ?? null, age_hours: Math.round((nowMs - Date.parse(r.added)) / 3_600_000) }))
  const stalledItems = classified.filter((i) => i.confirmed)
  const suspectedItems = classified.filter((i) => !i.confirmed)
  return {
    active_downloads: downloads.length,
    active_items: queueRecs.length,
    states: [...new Set(downloads.map((r) => r.status))],
    tracked_states: [...new Set(downloads.map((r) => r.trackedDownloadState).filter(Boolean))],
    errors: [...new Set(downloads.map((r) => r.errorMessage).filter(Boolean))],
    size_left_bytes: sizeLeft,
    size_total_bytes: sizeTotal,
    percent_complete: sizeTotal > 0 ? Math.round(((sizeTotal - sizeLeft) / sizeTotal) * 100) : null,
    stalled: stalledItems.length > 0,
    stalled_items: stalledItems,
    suspected_items: suspectedItems,
    slow_items: slowItems,
  }
}

/** A finished download that won't import, and the step that can settle it. It counts even when the shelf is full: it may be the better copy. */
function diagnoseBlocked(all, kind, serviceId) {
  const blocked = all.filter((b) => !b.fake)
  if (!blocked.length) {
    return {
      stuck_stage: "import", stuck_reason: "fake_release", likely_fix: "media_queue", human_action_required: false, detail: all, next: { tool: "media_queue", arguments: { kind, service_id: serviceId } },
      summary: `${all.map((b) => `The finished download "${b.title}" is a fake: ${b.fake}.`).join(" ")} media_queue, with the arguments in next, clears and blocklists it. Nobody has to decide anything, and it is never added by hand. ${all.map(shelfWords).join(" ")}`,
    }
  }
  const reasons = [...new Set(blocked.flatMap((b) => b.reasons))].slice(0, 3)
  const unsure = blocked.filter((b) => b.may_be_fake)
  const first = blocked.find((b) => !b.may_be_fake)
  const next = kind === "series" && first?.download_id ? { tool: "media_manual_import", arguments: { mode: "preview", service_id: serviceId, download_id: first.download_id } } : null
  const waited = Math.max(...blocked.map((b) => b.hours_since_added ?? -1))
  return {
    stuck_stage: "import", stuck_reason: "import_blocked", likely_fix: next?.tool ?? null, human_action_required: false, detail: blocked, ...(next ? { next } : {}),
    summary: `${finishedSummary(blocked).trim()}${reasons.length ? ` ${kind === "series" ? "Sonarr" : "Radarr"}'s reason: ${reasons.join("; ")}` : ""}${/[.!?]$/.test(reasons.at(-1) ?? ".") ? "" : "."}`
      + (blocked.some((b) => b.on_shelf || b.episodes?.some((e) => e.on_shelf)) ? " Compare the languages, quality and size of the two copies before choosing one; how long this one runs isn't known until it's imported." : "")
      + (next ? " media_manual_import puts it on the shelf: preview it first, with the arguments in next." : !first ? "" : ` No tool here imports it by hand${kind === "movie" ? "; Radarr does, under Activity, Manual Import" : ""}.`)
      + unsure.map((b) => ` "${b.title}" may be a fake: ${b.may_be_fake}. Don't add it by hand or offer to; somebody has to look at what is in it.`).join("")
      + `${waited >= 0 ? ` It was added ${waited} hours ago.` : ""} Settle it now: a server that clears out old downloads takes this copy too.`,
  }
}

// The deterministic core. The agent must never have to work this out itself.
export function diagnose({ result, chain, entity, kind }) {
  const rest = diagnoseRest({ result, chain, entity, kind })
  const blocked = result.download?.import_blocked ?? []
  if (blocked.length === 0) return rest
  const stuck = diagnoseBlocked(blocked, kind, kind === "series" ? result.request?.sonarr_id : result.request?.radarr_id)
  if (rest.stuck_stage === "download") return { ...rest, import_blocked: stuck, summary: `${rest.summary} ${stuck.summary}` }
  return stuck
}

function diagnoseRest({ result, chain, entity, kind }) {
  const file = result.file ?? {}
  const onShelf = kind === "series" ? (file.episodes_on_disk ?? 0) > 0 : Boolean(file.on_shelf)
  const complete = kind === "series" ? onShelf && (file.episodes_on_disk ?? 0) >= (file.episodes_total ?? Infinity) : onShelf

  if (result.not_out_yet) {
    return { stuck_stage: null, stuck_reason: "not_out_yet", likely_fix: null, human_action_required: false,
             summary: result.not_out_yet.message }
  }
  if (complete) {
    return { stuck_stage: null, stuck_reason: null, likely_fix: null, human_action_required: false,
             summary: "On the shelf and complete. Nothing is stuck." }
  }
  if (result.download.stalled) {
    const items = result.download.stalled_items
    const partials = items.filter((i) => i.kind !== "never_started")
    const neverStarted = items.filter((i) => i.kind === "never_started")
    if (partials.length) {
      // Nobody has to be asked: replace_stalled goes through the tools that hold the safety. A series keeps its partial until a
      // seeded alternative is grabbed; a film's goes only once it is measured dead (2026-10-05: an only copy at 75.9% was lost).
      const facts = partials.map((i) => {
        const since = i.unchanged_since ? ` since ${i.unchanged_since} (${i.unchanged_hours} hours)` : ""
        return `${i.title ?? "A release"} is stuck at ${i.percent_complete}% with no download activity${since}; no seeders are serving the rest`
      })
      return { stuck_stage: "download", stuck_reason: "stalled_partial_download",
               likely_fix: "replace_stalled", human_action_required: false,
               percent_complete: result.download.percent_complete,
               detail: items,
               ...(neverStarted.length ? { never_started: { likely_fix: "blocklist_and_research", items: neverStarted } } : {}),
               summary: `${facts.join(". ")}. media_diagnose_and_fix gets another copy: ${kind === "series" ? "the partial stays until it has moved under 1 MB in 30 minutes and a seeded one is grabbed" : "the partial is cleared once it has moved under 1 MB in 30 minutes, then the search runs again if the film is out"}.${neverStarted.length ? ` The same call looks for another copy of ${neverStarted.length} that never started: ${neverStarted.map((n) => n.title ?? "a release").join(", ")}.` : ""}` }
    }
    const oldest = Math.max(...items.map((i) => i.age_hours))
    return { stuck_stage: "download", stuck_reason: "stalled_no_progress",
             likely_fix: "blocklist_and_research", human_action_required: false,
             percent_complete: result.download.percent_complete,
             detail: items,
             summary: `Stalled, not slow. ${items.length === 1 ? "The release" : `${items.length} releases`} ${items.length === 1 ? "has" : "have"} not downloaded anything in ${oldest} hours, which means no seeders rather than a quiet queue. Nothing was lost by waiting this long; blocklist the release and search again for a different one.` }
  }
  if (result.download.active_downloads > 0) {
    const left = result.download.size_left_bytes
    const total = result.download.size_total_bytes
    const gb = (left / 1073741824).toFixed(1)
    const pct = total > 0 ? Math.round(((total - left) / total) * 100) : null
    const what = result.download.active_downloads === 1 && result.download.active_items > 1
      ? `a ${result.download.active_items}-episode pack`
      : `${result.download.active_downloads} download(s)`
    const suspected = result.download.suspected_items ?? []
    const slow = result.download.slow_items ?? []
    return { stuck_stage: null, stuck_reason: null, likely_fix: null, human_action_required: false,
             percent_complete: pct,
             ...(suspected.length ? { stall_suspected: true, detail: suspected } : {}),
             summary: `Downloading now — ${what}${pct === null ? "" : `, ${pct}% done`}, about ${gb} GB to go.${slow.length ? ` Slow but still moving: ${slow.map((i) => `${i.title ?? "a release"} is ${i.percent_complete}% done after ${i.age_hours} hours with an ETA of ${i.timeleft}`).join("; ")}.` : ""}${suspected.length ? ` It reports no ETA after ${Math.max(...suspected.map((i) => i.age_hours))} hours, so it may be stalled; the next check 30 minutes or more later confirms it. There is no ETA to give yet.` : ""}` }
  }
  if (result.download.errors.length) {
    return { stuck_stage: "download", stuck_reason: "download_client_error", likely_fix: "retry_or_replace_release",
             human_action_required: false, detail: result.download.errors,
             summary: `The download client reported: ${result.download.errors.join("; ")}` }
  }
  if (kind === "series" && result.nothing_monitored) {
    return { stuck_stage: "request", stuck_reason: "not_monitored", likely_fix: "enable_monitoring", human_action_required: false,
             summary: "Nothing is wanted in Sonarr: the show or all its regular episodes are not monitored. No search was started; choose what should stay wanted first." }
  }
  if (chain.healthy === false) {
    return { stuck_stage: "indexers", stuck_reason: "acquisition_chain_down",
             likely_fix: "restore_indexers", human_action_required: true,
             detail: chain.problems,
             summary: `Nothing can download: ${chain.problems.map((p) => p.message).join(" ")} This blocks every request, not just this one.` }
  }
  if (entity && entity.monitored === false) {
    return { stuck_stage: "request", stuck_reason: "not_monitored", likely_fix: "enable_monitoring",
             human_action_required: false, summary: "It is not monitored, so no search will ever run for it." }
  }
  if (kind === "series" && file.on_shelf && file.episodes_on_disk === 0) {
    if (file.episodes_total === 0) {
      return { stuck_stage: null, stuck_reason: null, likely_fix: null, human_action_required: false,
               summary: "Only extras are on the shelf. No regular episodes are due. Nothing is stuck." }
    }
    return { stuck_stage: "import", stuck_reason: "partially_imported", likely_fix: "rescan", human_action_required: false,
             summary: `Only extras are on the shelf: 0 of ${file.episodes_total} regular episodes are here. The rest still need grabbing.` }
  }
  if (result.search.grab_attempts === null && !(onShelf && !complete)) {
    return { stuck_stage: "search", stuck_reason: "history_unreadable", likely_fix: "rescan", human_action_required: false,
             summary: `It isn't here, and nothing is downloading. Whether it was ever grabbed isn't known: ${result.search.history_unread} A fresh search (media_diagnose_and_fix action=rescan) is the next step.${chainUnread(chain)}` }
  }
  if (result.search.grab_attempts === 0) {
    return { stuck_stage: "search", stuck_reason: "no_search_run_or_no_acceptable_release",
             likely_fix: "rescan", human_action_required: false,
             summary: `${chain.healthy ? "Indexers are healthy but nothing" : "Nothing"} has ever been grabbed. A fresh search (media_diagnose_and_fix action=rescan) is the next step.${chainUnread(chain)}` }
  }
  if (onShelf && !complete) {
    return { stuck_stage: "import", stuck_reason: "partially_imported", likely_fix: "rescan",
             human_action_required: false,
             summary: `Partly here: ${file.episodes_on_disk} of ${file.episodes_total} episodes. The rest still need grabbing.${chainUnread(chain)}` }
  }
  return { stuck_stage: "import", stuck_reason: "grabbed_but_not_imported", likely_fix: "rescan",
           human_action_required: false,
           summary: `It was grabbed (${result.search.last_grab_title ?? "unknown release"}) but didn't land on the shelf, and the queue has nothing for it now. A fresh search gets another copy.${chainUnread(chain)}` }
}

// -------------------------------------------------- tool: diagnose_and_fix

/** What a media_fill_missing pass did about a stuck download, in one word. */
function fillResult(outcome) {
  const did = (action) => outcome.actions.some((x) => x.action === action)
  return did("blocklisted_stalled") ? "replaced" : did("grabbed") ? "grabbed" : outcome.goal_met ? (outcome.not_monitored_missing ? "not_monitored" : "already_on_shelf") : "kept_downloads"
}

const FIX_WITHIN_MS = 230_000, FIX_READS_WITHIN_MS = 150_000 // the Butler waits four minutes for this tool
export async function mediaDiagnoseAndFix(a) {
  const startedAt = Date.now()
  const readOnce = once(() => readLibrary(a.kind))
  const readBoth = async () => {
    if (!["movie", "series"].includes(a.kind)) return readOnce()
    const both = await Promise.all([readOnce(), readLibrary(a.kind === "movie" ? "series" : "movie")])
    return withNotes(both.flat(), both.flatMap((l) => l.notes ?? []))
  }
  // What was silent before the change isn't waited for again after it. A slow app gets all its time: what it doesn't say can stop a fix.
  const kept = newWaits({ ms: FIX_READS_WITHIN_MS, questionMs: TIMEOUT_MS, nextMs: Infinity, silentMs: TIMEOUT_MS }), patiently = (work) => waits.run(kept, work)
  const before = await patiently(() => mediaRequestStatus({ request_id: a.request_id, tmdb_id: a.tmdb_id, title: a.title, kind: a.kind }, { language: false, readOnce }))
  kept.until = startedAt + FIX_WITHIN_MS
  // The number and the title disagree, whoever answered: they have to say which, and then this can go ahead.
  if (!before.found && before.reason === "which_title") return { result: "which_title", before, after: null, message: `Nothing was changed. ${before.note}`,
                              candidates: before.library_matches, human_action_required: false, human_action_reason: null, next: "media_diagnose_and_fix" }
  // Only on the shelf in Jellyfin, with Jellyseerr silent: whether anybody requested it isn't known either.
  const unasked = before.reason === "requests_unavailable" || before.notes?.some((n) => n.startsWith("requests_unavailable"))
  if (!before.found && unasked) return { result: "requests_unavailable", before, after: null, human_action_required: false, human_action_reason: null, next: null }
  if (!before.found) return { result: "no_such_request", before, after: null, human_action_required: false,
                              human_action_reason: null, next: isInJellyfin(before) ? null : before.library_matches?.length ? "media_diagnose_and_fix" : ["library_unreadable", "lookup_unreadable"].includes(before.diagnosis.stuck_reason) ? null : "media_request" }
  const { title, kind: k } = before.request
  // Reading about a title that only comes close does no harm. Changing it would.
  const byId = foundById(a, before.request), changes = a.action !== "report_only" && !a.dry_run
  if (before.request_unread && changes && !isRequest(a.request_id, before.request.id)) {
    return { result: "requests_unavailable", title, kind: k, before, after: null, message: `Nothing was changed. Jellyseerr couldn't be asked about the request id given, so it may be for another title than "${title ?? a.title}". Ask whether that is the one they mean, and if so call again with only its kind and tmdb_id.`,
             candidates: [{ title, kind: k, tmdb_id: before.request.tmdb_id }], human_action_required: false, human_action_reason: null, next: "media_diagnose_and_fix" }
  }
  const other = byId && ((k === "movie" && title && namesEpisode(a.title, title)) || (fitsNoYear(a.title, title, k, [before.request.year, before.request.other_year]) ? !(changes && await patiently(async () => await givenItsFirstName(a.title, before.request, [before.request.year, before.request.other_year]) || sameByAnotherName(a.title, before.request, readBoth)))
    : changes && k === "series" && await patiently(() => anotherShowFits(a.title, before.request, a.kind === "series" ? readOnce : undefined))))
  const sure = !other && (!a.title || (byId && (title || onlyEpisode(a.title))) || (bareTitle(title) === bareTitle(a.title) && !before.other_library_matches?.some((m) => [m.title, m.also_called].some((n) => n && bareTitle(n) === bareTitle(a.title)))))
  if (!sure && changes) {
    return { result: "which_title", title, kind: k, before, after: null, message: other ? `Nothing was changed. The id is for "${title}", and the title given with it was "${a.title}". Ask which they mean, then call again with only the kind and tmdb_id for "${title}", or with only the title for the other.`
               : `Nothing was changed. "${a.title}" may mean "${title ?? "this request"}" or another title. Call again with only the kind and tmdb_id of the one they mean.`,
             candidates: [{ title, kind: k, tmdb_id: before.request.tmdb_id }, ...(before.other_library_matches ?? [])], human_action_required: false, human_action_reason: null, next: "media_diagnose_and_fix" }
  }
  return { title, kind: k, ...await fixTitle(a, before, startedAt, patiently) }
}

async function fixTitle(a, before, startedAt, patiently) {
  const unread = before.notes ? { notes: before.notes } : {} // the part of the library that didn't answer
  if (a.action === undefined && before.request.kind === "series" && before.diagnosis?.stuck_reason === null &&
      before.file?.on_shelf && before.file.episodes_on_disk >= before.file.episodes_total) {
    return { action: null, result: "already_on_shelf", before, after: null, human_action_required: false, human_action_reason: null }
  }
  if (a.action !== "report_only" && before.file?.only_in_jellyfin) {
    return { action: null, result: "already_on_shelf", before, after: null, message: `Nothing was changed. ${before.diagnosis.summary}`, human_action_required: false, human_action_reason: null }
  }
  const action = a.action ?? (before.diagnosis?.likely_fix ?? "rescan")

  if (action !== "report_only" && before.request.kind === "series" && before.episode_dates_unread && before.diagnosis?.stuck_reason !== "acquisition_chain_down") {
    return { action, result: "library_unreadable", before, after: null, human_action_required: false, human_action_reason: null,
             message: `Nothing was changed. Sonarr couldn't say whether the wanted episodes have aired (${before.episode_dates_unread}). Try again when Sonarr answers.` }
  }
  if ((before.diagnosis?.stuck_reason === "acquisition_chain_down" || (before.chain_error && before.chain?.healthy === false)) && action !== "report_only") {
    return { action, dry_run: Boolean(a.dry_run), result: "rejected_fix_unsafe", before, after: null,
             human_action_required: true,
             human_action_reason: "The acquisition chain itself is down (see before.chain.problems); a search finds nothing until the indexers are back." }
  }
  // Nothing this tool does imports a finished download, so it hands on the call that can.
  if (action === "media_manual_import" || (a.action === undefined && ["import_blocked", "fake_release"].includes(before.diagnosis?.stuck_reason))) {
    return { action: null, result: before.diagnosis?.stuck_reason === "fake_release" ? "fake_release" : "import_blocked", before, after: null, ...(before.diagnosis.next ? { next: before.diagnosis.next } : {}), message: `Nothing was changed. ${before.diagnosis.summary}`,
             human_action_required: false, human_action_reason: null }
  }
  if (action === "report_only") return { action, result: "reported", before, after: null, human_action_required: false, human_action_reason: null }
  if (before.not_out_yet || (before.request.kind === "series" && before.nothing_monitored && action !== "replace_stalled" && a.action !== "enable_monitoring")) {
    return { action: null, result: before.not_out_yet ? "not_out_yet" : "not_monitored", ...(before.not_out_yet ? { not_out_yet: before.not_out_yet } : {}),
             before, after: null, message: `Nothing was changed. ${before.diagnosis.summary}`, human_action_required: false, human_action_reason: null }
  }
  // Only Jellyfin could say whether it's here already, and there is nothing in Sonarr or Radarr to act on.
  if (before.diagnosis?.stuck_reason === "library_unreadable" && !(before.request.sonarr_id ?? before.request.radarr_id)) {
    return { action, result: "library_unreadable", before, after: null, next: null, message: `Nothing was changed. ${before.diagnosis.summary}`, human_action_required: false, human_action_reason: null }
  }
  const kind = before.request.kind
  const svcId = kind === "series" ? before.request.sonarr_id : before.request.radarr_id
  if (!svcId) return { action, result: "manual_required", before, after: null, human_action_required: true,
                       human_action_reason: "This request is not yet mapped into Sonarr/Radarr, so no search can be triggered." }
  if (a.dry_run) {
    return { action, dry_run: true, result: "would_apply", before,
             would_do: describeAction(action), human_action_required: false }
  }

  if (action === "replace_stalled") {
    // The status read above already spent some of this call's time.
    const outcome = kind === "series" ? await mediaFillMissing({ service_id: svcId }, { deadlineMs: Math.max(0, FILL_BUDGET_MS - (Date.now() - startedAt)) })
      : await mediaBlocklistStalled({ kind, service_id: svcId })
    return { action, dry_run: false, applied_at: new Date().toISOString(), result: outcome.result ?? fillResult(outcome), outcome,
             before: { diagnosis: before.diagnosis }, ...unread, human_action_required: false, human_action_reason: null }
  }

  let silent = null
  const early = await patiently(() => notOutYet(kind, svcId, (e) => { silent = e; return null }, { andMonitor: action === "enable_monitoring" }))
  if (silent) return { action, dry_run: false, result: "library_unreadable", before, after: null, next: null, human_action_required: false, human_action_reason: null,
                       message: kind === "series" ? `Nothing was changed. Sonarr couldn't say whether the wanted episodes have aired (${silent.message}). Try again when Sonarr answers.`
                         : `Nothing was changed. Radarr couldn't say whether this film is out yet (${silent.message}), and a search before then only finds fakes and cinema recordings. Try again when Radarr answers.` }
  const tooBig = action === "rescan" && kind === "movie" && !early ? await filmOverLimit(svcId) : null
  if (tooBig) return { action, dry_run: false, result: "only_over_size_limit", only_over_size_limit: tooBig, before: { diagnosis: before.diagnosis }, ...unread, human_action_required: false, human_action_reason: null }
  let commanded = null, leftOut, sameTorrent = null
  if (action === "rescan" || action === "enable_monitoring") {
    if (action === "enable_monitoring") {
      if (kind === "series") await sonarr(`/series/${svcId}`, { method: "PUT", body: { ...(await sonarr(`/series/${svcId}`)), monitored: true } })
      else await radarr(`/movie/${svcId}`, { method: "PUT", body: { ...(await radarr(`/movie/${svcId}`)), monitored: true } })
    }
    if (!early) ({ command: commanded, left_out: leftOut } = await runSearch(kind, svcId))
  } else if (action === "blocklist_and_research") {
    // Removing with blocklist=true is what stops the same dead release being
    // grabbed straight back. The search that follows is then free to pick a
    // different one.
    // Only a download that never started: a partial holds progress, and replace_stalled handles it.
    const stalled = (before.download.stalled_items ?? []).filter((i) => i.kind === "never_started")
    if (!stalled.length) return { action, result: "nothing_to_blocklist", before, after: null, human_action_required: false,
                                  human_action_reason: "No download has been sitting at zero long enough to call it stalled. A stuck partial download is replaced with action replace_stalled.",
                                  on_shelf: "A copy already on the shelf that is fake or bad is removed with media_blocklist action reject_file." }
    for (const item of stalled) {
      if (item.queue_id === null) continue
      const client = kind === "series" ? sonarr : radarr
      await client(`/queue/${item.queue_id}`, { method: "DELETE", query: { removeFromClient: true, blocklist: true, skipRedownload: true } })
    }
    sameTorrent = await refuseSameTorrents(kind, a.caller)
    if (!early) ({ command: commanded, left_out: leftOut } = await runSearch(kind, svcId))
  } else {
    return { action, result: "unsupported_action", before, after: null, human_action_required: false,
             human_action_reason: `Action "${action}" is not implemented. Supported: rescan, enable_monitoring, blocklist_and_research, replace_stalled, report_only.` }
  }

  if (early) {
    return { action, dry_run: false, result: "not_out_yet", not_out_yet: early, before: { diagnosis: before.diagnosis }, ...(sameTorrent ? { same_torrent_setting: sameTorrent } : {}), ...unread, human_action_required: false, human_action_reason: null }
  }

  if (commanded) await new Promise((r) => setTimeout(r, 12_000))
  // By id: the title was looked up once already, and a slow Jellyfin needn't be waited for again.
  // The change is made by now, so Jellyseerr not answering here doesn't lose the answer.
  const requested = before.request.id ? await patiently(() => mediaRequestStatus({ request_id: before.request.id }, { language: false })).catch(() => null) : null
  const after = requested?.found ? requested
    : await patiently(() => statusOf(asRequest({ kind, tmdb_id: before.request.tmdb_id, tvdb_id: before.request.tvdb_id, service_id: svcId }), { language: false }))
  return {
    action, dry_run: false, applied_at: new Date().toISOString(),
    command: { id: commanded?.id ?? null, name: commanded?.name ?? null }, ...(leftOut ? { not_searched: leftOut } : {}),
    before: { diagnosis: before.diagnosis, grab_attempts: before.search.grab_attempts, active_downloads: before.download.active_downloads },
    after: { diagnosis: after.diagnosis, grab_attempts: after.search.grab_attempts, active_downloads: after.download.active_downloads },
    ...(sameTorrent ? { same_torrent_setting: sameTorrent } : {}), ...unread,
    result: after.download.active_downloads > before.download.active_downloads ? "grabbed_and_downloading"
          : before.search.grab_attempts !== null && after.search.grab_attempts > before.search.grab_attempts ? "grabbed"
          : "queued_for_search",
    human_action_required: Boolean(after.diagnosis?.human_action_required),
    human_action_reason: after.diagnosis?.human_action_required ? after.diagnosis.summary : null,
  }
}

function describeAction(action) {
  return {
    rescan: "Trigger a fresh indexer search and grab the best acceptable release.",
    enable_monitoring: "Mark it monitored, then search.",
    blocklist_and_research: "Blocklist the stalled release so it cannot be grabbed again, then search for a different one.",
    replace_stalled: "Get another copy of a download stuck part way: the partial goes only once it is measured dead, and a series keeps it until a seeded one is grabbed.",
    report_only: "Report only; change nothing.",
  }[action] ?? "Unknown action."
}

// ------------------------------------------- what Jellyfin starts a file with

// "English" only when TMDB says so too: Sonarr and Radarr say English when they don't know.
async function originalLanguage(kind, title) {
  const name = title?.originalLanguage?.name ?? null
  if (name !== "English") return name
  if (!title.tmdbId) return "unclear, not on TMDB"
  const tmdb = await seerr(`/${kind === "series" ? "tv" : "movie"}/${title.tmdbId}`).then((x) => x.originalLanguage ?? "nothing", () => "no answer")
  return tmdb === "en" ? "English" : `unclear, TMDB says ${tmdb}`
}
// One language under two names: "Portuguese (Brazil)", or what Sonarr and Radarr call it against what a track's code is called.
const SAME_LANGUAGE = { "Norwegian Bokmål": "Norwegian", "Norwegian Nynorsk": "Norwegian", Bangla: "Bengali", Filipino: "Tagalog", Cantonese: "Chinese", "Mandarin Chinese": "Chinese", Flemish: "Dutch" }
const baseLanguage = (name) => { const base = String(name ?? "").split(" (")[0]; return SAME_LANGUAGE[base] ?? base }
const knownLanguage = (name) => Boolean(name) && name !== "Unknown" && !name.startsWith("unclear")
const trackLanguage = (t) => (/^[a-z]{2,3}$/i.test(t?.Language ?? "") && !NO_LANGUAGE.includes(t.Language.toLowerCase()) ? LANGUAGE_NAMES.of(t.Language) : null)

// A release's name lists its languages but not which one plays first.
function releaseLanguageNote(languages, original) {
  if (!knownLanguage(original) || !languages?.length || languages.every((l) => baseLanguage(l) === baseLanguage(original))) return null
  return languages.some((l) => baseLanguage(l) === baseLanguage(original))
    ? `It lists ${languages.join(" and ")}, and may start in a dub: the original language is ${original}. Once it's on the shelf, media_request_status says which one it starts in; check before saying it's ready.`
    : `It lists only ${languages.join(" and ")}, not ${original}, the original language. Tell them before they press play.`
}

const STARTS_IN_FILES = 20 // the newest imports, which is what somebody is waiting for
const STARTS_IN_MS = 8000 // the agent's own wait for this tool is 30 seconds, and the rest of the answer matters more

/** The audio and subtitle Jellyfin starts a title's newest imports with, for each person, and what to tell them when it isn't the original language. */
async function startsIn(kind, title) {
  if (!JELLYFIN.url || !JELLYFIN.apiKey || !title?.title) return null
  const notKnown = (why) => ({ not_known: why })
  let timer
  // How long each app took of the time, so a slow Sonarr isn't called Jellyfin (#186).
  const began = Date.now(), took = {}, waiting = []
  const from = (app, answer) => {
    const since = Date.now()
    waiting.push(app)
    return answer.finally(() => { waiting.splice(waiting.indexOf(app), 1); took[app] = Math.max(took[app] ?? 0, Date.now() - since) })
  }
  // Once the first answers are in, only Jellyfin is asked.
  const slowest = () => {
    const firstAnswers = Math.max(0, ...Object.values(took))
    const all = { ...took, Jellyfin: (took.Jellyfin ?? 0) + (Date.now() - began - firstAnswers) }
    return Object.keys(all).sort((x, y) => all[y] - all[x])[0]
  }
  const late = new Promise((done) => { timer = setTimeout(() => done(notKnown(`${[...new Set(waiting)].join(" and ") || slowest()} took too long to answer, so what it starts with wasn't checked.`)), STARTS_IN_MS) })
  // An earlier question that Jellyfin was slow over says little about these, unless nothing answers at all. It can be waking up.
  const before = waitedFor("jellyfin")
  const silent = before?.late.size ? before.known.then(() => (before.gone ? notKnown("Jellyfin took too long to answer, so what it starts with wasn't checked.") : late)) : late
  const read = readStartsIn(kind, title, notKnown, from).catch((e) => notKnown(`What it starts with couldn't be read: ${String(e?.message ?? e).slice(0, 200)}`))
  try { return await Promise.race([read, late, silent]) } finally { clearTimeout(timer) }
}

// The files Sonarr or Radarr has for a title, newest import first, each named the way people name it.
async function importedFiles(kind, title) {
  if (kind === "movie") return title.movieFile ? [{ file: basename(title.movieFile.relativePath ?? title.movieFile.path ?? ""), name: title.title }] : []
  const [files, episodes] = await Promise.all([sonarr("/episodefile", { query: { seriesId: title.id }, timeoutMs: STARTS_IN_MS }), sonarr("/episode", { query: { seriesId: title.id }, timeoutMs: STARTS_IN_MS })])
  return [...files].sort((x, y) => String(y.dateAdded ?? "").localeCompare(String(x.dateAdded ?? "")))
    .map((f) => ({ file: basename(f.relativePath ?? f.path ?? ""), name: episodes.filter((e) => e.episodeFileId === f.id).map(sxe).join("+") || basename(f.relativePath ?? f.path ?? "") }))
}

async function findInJellyfin(kind, title, timeoutMs) {
  const all = { IncludeItemTypes: kind === "series" ? "Series" : "Movie", Recursive: true, Fields: "ProviderIds" }
  const byId = (j) => [["Tmdb", title.tmdbId], ["Tvdb", title.tvdbId]].some(([name, id]) => Boolean(id) && String(j.ProviderIds?.[name] ?? "") === String(id))
  const look = async (more) => ((await jellyfin("/Items", { query: { ...all, ...more }, timeoutMs, wholeList: !more }))?.Items ?? []).find(byId)
  // Jellyfin's search only finds the name as it spells it itself, so when that misses, look through every title for the id.
  return (title.title ? await look({ searchTerm: title.title, Limit: 25 }) : undefined) ?? await look()
}

async function readStartsIn(kind, title, notKnown, from) {
  const ask = (path, query) => jellyfin(path, { query, timeoutMs: STARTS_IN_MS })
  const itemsOf = async (path, query) => (await ask(path, query))?.Items ?? []
  const [original, item, users, imported] = await Promise.all([from("Jellyseerr", originalLanguage(kind, title)), from("Jellyfin", findInJellyfin(kind, title, STARTS_IN_MS)),
    from("Jellyfin", ask("/Users")), from(kind === "series" ? "Sonarr" : "Radarr", importedFiles(kind, title))])
  if (!item) return { original_language: original, ...notKnown("Jellyfin doesn't list this title, so what it starts with can't be read.") }
  if (!imported.length) return { original_language: original, ...notKnown(`${kind === "series" ? "Sonarr" : "Radarr"} names no file for it.`) }
  const wanted = imported.slice(0, STARTS_IN_FILES)
  const fileOf = (x) => basename(x.Path ?? "")
  const listed = kind === "series" ? await itemsOf("/Items", { ParentId: item.Id, IncludeItemTypes: "Episode", Recursive: true, IsMissing: false, Fields: "Path" }) : [item]
  const ids = kind === "series" ? wanted.map((w) => listed.find((j) => fileOf(j) === w.file)?.Id).filter(Boolean) : [item.Id]
  // The API key sees every library, so who can open this one is worked out here. Unknown counts as yes.
  const viewers = (users ?? []).filter((u) => !u.Policy?.IsDisabled)
  let library = null
  if (viewers.some((u) => u.Policy?.EnableAllFolders === false)) {
    const path = kind === "series" ? listed.find((j) => ids.includes(j.Id))?.Path : (await itemsOf("/Items", { Ids: item.Id, Fields: "Path" }))[0]?.Path
    library = (await ask("/Library/VirtualFolders").catch(() => null))?.find((v) => (v.Locations ?? []).some((at) => path?.startsWith(`${at.replace(/\/$/, "")}/`)))?.ItemId ?? null
  }
  const people = viewers.filter((u) => u.Policy?.EnableAllFolders !== false || !library || (u.Policy.EnabledFolders ?? []).includes(library))
  if (!people.length) return { original_language: original, ...notKnown("Nobody on Jellyfin can open this library.") }
  // Jellyfin picks by each person's language settings, and, while it remembers their choices, by the track they last
  // played that file with. So only people who both share settings and have remembering off can be asked as one.
  const groups = new Map()
  for (const u of people) {
    const c = u.Configuration ?? {}
    const forgets = c.RememberAudioSelections === false && c.RememberSubtitleSelections === false
    const key = forgets ? JSON.stringify([c.AudioLanguagePreference || null, c.PlayDefaultAudioTrack ?? null, c.SubtitleLanguagePreference || null, c.SubtitleMode ?? null]) : u.Id
    groups.set(key, [...(groups.get(key) ?? []), u])
  }
  const answers = ids.length ? await Promise.all([...groups.values()].map(async (group) => ({ group, items: await itemsOf(`/Users/${group[0].Id}/Items`, { Ids: ids.join(","), Fields: "MediaSources" }) }))) : []
  const ways = new Map()
  const unread = []
  for (const w of wanted) {
    const perWay = new Map() // for this one file: how it starts, and for whom
    for (const { group, items } of answers) {
      const source = items.flatMap((j) => j.MediaSources ?? []).find((m) => fileOf(m) === w.file)
      if (!source) continue
      const key = JSON.stringify(howItStarts(source, original))
      perWay.set(key, [...(perWay.get(key) ?? []), ...group.map((u) => u.Name)])
    }
    if (!perWay.size) unread.push(w.name)
    for (const [way, names] of perWay) {
      const who = names.length === people.length ? "everyone" : names.sort()
      const key = JSON.stringify([way, who])
      ways.set(key, { ...JSON.parse(way), files: [...(ways.get(key)?.files ?? []), w.name], for: who })
    }
  }
  const names = (list) => `${list.slice(0, 5).join(", ")}${list.length > 5 ? ` and ${list.length - 5} more` : ""}`
  const starts = [...ways.values()]
  const told = starts.filter((w) => w.is_original === false).map((w) => {
    const many = w.files.length > 1
    const other = w.original_in_file ? `They can pick ${original} under Audio while it plays.`
      : w.original_in_file === null ? "Another audio track has no language label, so it may be the original." : `There is no ${original} audio in ${many ? "those files" : "the file"}.`
    return `${kind === "series" ? names(w.files) : "It"} ${many ? "start" : "starts"} in ${w.audio}${w.subtitle ? ` with ${w.subtitle} subtitles` : ""}${w.for === "everyone" ? "" : ` for ${w.for.join(", ")}`}, not ${original}, the original language. ${other}`
  })
  // Nobody can call these right or wrong, and silence would sound like right.
  const unsure = starts.filter((w) => w.is_original === null).map((w) => {
    const many = w.files.length > 1
    const which = kind === "series" ? names(w.files) : "It"
    const whom = w.for === "everyone" ? "" : ` for ${w.for.join(", ")}`
    return w.audio ? `${which} ${many ? "start" : "starts"} in ${w.audio}${whom}, and the original language isn't certain${original ? ` (${original})` : ""}.`
      : `Jellyfin doesn't say which language ${kind === "series" ? names(w.files) : "it"} ${many ? "start" : "starts"} in${whom}.`
  })
  return { original_language: original, files_checked: wanted.length - unread.length, ...(imported.length > wanted.length ? { newest_of: imported.length } : {}), starts,
    ...(unread.length ? { not_known: `Jellyfin hasn't read ${kind === "series" ? names(unread) : "the newest file"} yet, so it can't be played or checked there. Look again before saying it's ready.` } : {}),
    ...(told.length ? { tell_them: `Say this before they press play: ${told.join(" ")}` } : {}),
    ...(unsure.length ? { not_certain: unsure.join(" ") } : {}) }
}

function howItStarts(source, original) {
  const streams = source.MediaStreams ?? []
  const audio = streams.filter((t) => t.Type === "Audio")
  const starts = trackLanguage(audio.find((t) => t.Index === source.DefaultAudioStreamIndex))
  const subtitle = streams.find((t) => t.Type === "Subtitle" && t.Index === source.DefaultSubtitleStreamIndex)
  const isOriginal = (language) => baseLanguage(language) === baseLanguage(original)
  const languages = audio.map(trackLanguage)
  return { audio: starts, subtitle: subtitle ? `${trackLanguage(subtitle) ?? "unlabelled"}${subtitle.IsForced ? " (forced)" : ""}` : null,
    is_original: starts && knownLanguage(original) ? isOriginal(starts) : null,
    original_in_file: !knownLanguage(original) ? null : languages.some((l) => l && isOriginal(l)) ? true : languages.includes(null) ? null : false }
}

// ------------------------------------------------------- tool: play/resolve

// A title can be on the shelf without a request: added straight in Sonarr or Radarr, or put in the folder by hand, which
// only Jellyfin knows. So the libraries are asked first, and Jellyseerr only when they don't have that very title: its
// search also knows a title's other names, and a request says why something hasn't come.
const withoutClaim = (note) => note.replace(", and nobody has requested it.", ".")
// `unread` says that the request id given couldn't be looked up, for the second try without it.
export const mediaPlayOrResolve = (a, how = {}) => waitingOnce(() => withTitleSearches(() => keepingSeerr(async () => {
  const byRequest = await whatRequestIs(a)
  a = withRequest(a, byRequest)
  if (!byRequest.unread) return await filmInstead(a, await playOrResolve(a, how))
  // Said on whatever the answer turns out to be, because it's no reason not to ask Jellyseerr about the title.
  const note = `requests_unavailable: ${requestUnread}`, played = await filmInstead(a, await playOrResolve(a, { ...how, unread: note }))
  return { ...played, notes: [...new Set([...(played.notes ?? []), note])] }
})), { ms: 230_000, reuse: true })
/** They named an episode, and Jellyseerr has said the number is a film. However little else it answered, that film isn't
 *  what to request, so they are asked, unless the number may be the show they named as well. */
async function filmInstead(a, played) {
  if (!a.title || !a.tmdb_id || a.kind === "series" || !isAbsent(played)) return played
  const { numbers } = seerrSaid.getStore(), [film, show] = ["movie", "series"].map((kind) => numbers.get(numberPath({ kind, tmdb_id: a.tmdb_id })))
  if (!film || show || !(namesEpisode(a.title, film.title ?? "") || canBeEpisode(a.title))) return played
  const itself = { kind: "movie", title: film.title ?? null, tmdb_id: a.tmdb_id, in_library: false }
  if (isItsName(a.title, itself)) return played
  if (await maybeTheirShow(a, itself)) return cannotTellWhich(played.notes)
  return { ...whichTitle([{ ...itself, match: "other_kind" }], (played.notes ?? []).map(withoutClaim)), note: filmNotShow(itself) }
}
async function maybeTheirShow(a, film) {
  if (!a.tmdb_id || a[READ] || a.kind === "movie") return false
  const { numbers, failed } = seerrSaid.getStore(), path = numberPath({ kind: "series", tmdb_id: a.tmdb_id })
  if (!numbers.has(path) && !failed.has(path)) await findExistingRequest(a.tmdb_id, "series", false, SHORTER_SEARCH_MS).catch(() => null)
  return showUnheard(a.title, { ...film, tmdb_id: a.tmdb_id })
}
/** The number is some film's, and Jellyseerr hasn't said whether it's also the show they named. Naming the film would mislead. */
const cannotTellWhich = (notes = []) => ({ playable: false, reason: "not_on_shelf", diagnosis: MAY_BE_REQUESTED, human_action_required: false, next: null,
  notes: [...new Set([...notes.filter(aboutRequests), "requests_unavailable: Jellyseerr couldn't be asked whether this number is the show they named."])] })
async function playOrResolve(a, { readOnce = once(() => readLibrary(a.kind)), unread = null } = {}) {
  const again = await byIdWithEpisode(a, (b) => mediaPlayOrResolve(b, { readOnce, unread }), readOnce, { whichOther: true })
  if (again?.film && await maybeTheirShow(a, again.film)) return cannotTellWhich(again.film.notes)
  if (again?.film) {
    // Whether Jellyseerr answered is worked out once, for both tools.
    const about = (n) => n.startsWith("requests_unavailable"), own = again.film.notes ?? []
    const status = a.tmdb_id || a.request_id ? await mediaRequestStatus(a, { language: false, readOnce }).catch(() => null) : null
    const notes = status ? [...own.filter((n) => !about(n)), ...(status.notes ?? []).filter(about)] : own
    // Requesting the film is no advice for somebody who named an episode, and the status knows what it's called.
    const film = !isAbsent(again.film) ? again.film
      : (status?.reason === "which_title" && status.library_matches[0]) || { kind: "movie", title: again.film.title, tmdb_id: a.tmdb_id ?? null, in_library: false }
    return { ...whichTitle([{ ...film, match: "other_kind" }], notes), note: filmNotShow(film) }
  }
  if (again?.either) return { ...whichTitle(again.either, again.notes, true), note: `The id is for "${again.either[0].title}", and the title given with it was "${a.title}". Ask which they mean, then call again with the same title, the kind, and the tmdb_id of that one, or its jellyfin_id when it has no tmdb_id.` }
  if (again?.gone) return mediaPlayOrResolve({ ...a, request_id: undefined }, { readOnce, unread })
  if (again && isAbsent(again.found)) {
    const status = await mediaRequestStatus(a, { language: false, readOnce }).catch(() => null)
    if (status?.reason === "which_title") return { ...whichTitle(status.library_matches.map((m) => ({ ...m, match: "other_kind" })), status.notes ?? []), note: status.note }
  }
  if (again) return again.episode ? playWithEpisode(again.found, again.episode) : again.found
  const notes = unread ? [unread] : []
  const library = libraryOrNotes(readOnce, a.kind)
  const titled = once(async () => findLibraryCandidates(a.title, a.kind, await library()))
  const matches = a.request_id ? [] : await libraryMatches(a, { library, titled, notes })
  // Somebody may have requested the other kind under this number, and then it's as much theirs. A name that fits settles it.
  const ofNumber = (k) => matches.find((m) => m.kind === k && m.tmdb_id === a.tmdb_id)
  let sure = a.title && a.tmdb_id && !a.kind ? matches.find((m) => m.match === "exact" && m.tmdb_id === a.tmdb_id)?.kind : undefined
  if (a.tmdb_id && !a.kind && !a.request_id && !a.jellyfin_id && !matches.some((m) => a.title && m.match === "exact")) {
    const here = ["series", "movie"].filter(ofNumber), kinds = ["series", "movie"].filter((k) => a.title || !here.includes(k))
    const said = kinds.length ? await saidOfNumber(a.tmdb_id, kinds) : [], others = said.filter((x) => !here.includes(x.kind)), theirs = others.filter((x) => x.requested)
    const fits = a.title ? said.filter((x) => { const c = ofNumber(x.kind) ?? x.requested ?? x.declined; return c && fitsNumber(a.title, c, x.detail) }) : []
    // One that was turned down counts only when there is nothing else, as in the status.
    const live = [...here, ...theirs.map((x) => x.kind)], offered = live.length ? theirs.map((x) => x.requested) : others.flatMap((x) => x.declined ?? [])
    const pool = [...here, ...offered.map((c) => c.kind)], other = pool[0] === "series" ? "movie" : "series"
    // A name only Jellyseerr knows could have settled it.
    const quiet = a.title && !fits.length ? said.find((x) => x.error && (here.includes(x.kind) ? !x.detail : x.detail === undefined)) : null
    const couldNotAsk = quiet ? [`requests_unavailable: Jellyseerr couldn't be asked whether the title given is this number's (${quiet.error.message}).`] : []
    const fit = fits.filter((x) => live.includes(x.kind)), [meant] = fit.length ? fit : fits
    if ((fit.length || fits.length) === 1) return mediaPlayOrResolve({ ...a, kind: meant.kind, ...(here.includes(meant.kind) ? { title: undefined } : {}) }, { readOnce, unread })
    if (pool.length > 1) {
      matches.push(...offered.map((c) => ({ ...c, match: a.title ? "id_only" : "exact" })))
      notes.push(...couldNotAsk)
    } else if (live.length && others.some((x) => x.declined)) [sure] = live
    if (a.title && !fits.length && pool.length === 1 && ((await library()).unread.includes(other) || silentJellyfin(notes))) {
      return whichTitle([...matches, ...offered], [...new Set([...notes, ...(await library()).notes, ...couldNotAsk])])
    }
    const named = a.names_episode && !onlyEpisode(a.names_episode) && matches.some((m) => fitsNumber(a.names_episode, m))
    const late = here.length === 1 && !named && others[0].detail === undefined && others[0].error
    if (late) notes.push(`requests_unavailable: Jellyseerr couldn't be asked whether this number is a ${others[0].kind === "series" ? "show" : "film"}'s too (${late.message}).`)
  }
  const exact = matches.filter((m) => m.match === "exact")
  if (a.tmdb_id && !a.kind && !a.jellyfin_id) {
    const own = exact.length ? exact : matches.filter((m) => m.match === "id_only"), named = matches.filter((m) => m.match === "title_only" && (m.has_file || m.in_jellyfin))
    if (new Set(own.map((m) => m.kind)).size > 1) return { ...whichTitle([...named, ...own], notes), note: `${numberIsBoth(a, own)}${named.length ? " candidates also has what goes by the title given, under another number." : ""}` }
  }
  const onShelf = (m) => m.has_file || m.in_jellyfin
  const theirs = a.title && !a.tmdb_id && !a.request_id && !a.jellyfin_id ? await requestOfThatYear(a, exact).catch((e) => { notes.push(`requests_unavailable: Jellyseerr couldn't be asked whether one of the year given is requested (${e.message}).`) }) : null
  if (theirs && !exact.some((m) => (m.tmdb_id && m.tmdb_id === theirs.media?.tmdbId) || (m.service_id && m.service_id === theirs.media?.externalServiceId))) {
    // They asked for another film of that name, and it has been requested, so the one a year off isn't played for it.
    const kind = theirs.type === "tv" ? "series" : "movie", tmdb_id = theirs.media.tmdbId
    // Without an id, the one on the shelf may be the very film, with its year noted differently.
    if (exact.some((m) => !m.tmdb_id && m.kind === kind)) return whichTitle([...exact.map((m) => ({ ...m, match: "other_year" })), { kind, title: theirs.media.title ?? a.title, tmdb_id, match: "request" }], notes)
    const said = await mediaPlayOrResolve({ kind, tmdb_id })
    return { ...said, other_library_matches: [...exact, ...(said.other_library_matches ?? [])].slice(0, 5) }
  }
  const there = exact.filter(onShelf)
  if (there.length > 1) return whichTitle(there, notes)

  let asked = { found: false }
  const answer = async (found, chosen) => {
    const { kind, tmdb_id, title } = found.request ?? found
    const others = found.other_library_matches ?? matches.filter((m) => m !== chosen).slice(0, 5)
    const { file } = found
    const byId = (a.jellyfin_id && exact.length) || foundById(a, { id: asked.request?.id, tmdb_id })
    const years = [found.request?.year ?? chosen?.year, found.request?.other_year, chosen?.year]
    if (byId && fitsNoYear(a.title, title, kind, years) && !(await givenItsFirstName(a.title, { kind, title, tmdb_id }, years))) notes.push(idIsFor(a.title, title))
    return { playable: Boolean(file?.on_shelf), title: title ?? null, kind, tmdb_id: tmdb_id ?? null,
             ...(file ? { episodes_on_disk: file.episodes_on_disk ?? null, episodes_total: file.episodes_total ?? null, path: file.path, size_bytes: file.size_bytes } : {}),
             ...(file?.starts_in ? { starts_in: file.starts_in } : {}),
             play_url: file?.on_shelf && JELLYFIN_WEB ? `${JELLYFIN_WEB}/web/index.html#!/search.html?query=${encodeURIComponent(found.link ?? file.title_in_jellyfin ?? title ?? "")}` : null, // by the name Jellyfin has it under
             diagnosis: found.diagnosis ?? null, ...(others.length ? { other_library_matches: others } : {}), ...(notes.length ? { notes: [...new Set(notes)] } : {}) }
  }
  const statusOfMatch = async (m) => {
    const status = await statusOf(asRequest(m))
    if (status.chain_error && status.request.shelf_state === "unknown_library_unreadable") notes.push(`library_unavailable: ${status.chain_error}`)
    return status
  }
  const inJellyfin = async (kind, title, id) => {
    if (!JELLYFIN.url || !JELLYFIN.apiKey || notes.some((n) => n.startsWith("jellyfin_unavailable"))) return null
    try { return await withinTime(jellyfinCopy(kind, title, id)) } catch (e) { notes.push(jellyfinSilent(e)); return null }
  }

  const [pick] = there
  if (pick?.has_file && pick.service_id) {
    const status = await statusOfMatch(pick)
    if (status.file?.on_shelf) return answer(status, pick)
  } else if (pick) {
    const copy = await inJellyfin(pick.kind, null, pick.jellyfin_id)
    if (copy) return answer({ ...copy, title: pick.title, link: copy.title, tmdb_id: pick.tmdb_id }, pick)
  }

  const near = matches.filter((m) => m.match !== "exact" && onShelf(m))
  // Requested, not here yet and given by what it was first called: what is here under that very name is another title.
  const disagree = a.tmdb_id && a.title && !exact.length && near.length
  const own = disagree && a.kind ? await outages.run(noOutages(), () => findExistingRequest(a.tmdb_id, a.kind, true, SHORTER_SEARCH_MS).catch(() => null)) : null
  const byFirstName = own?.hasRequest && !own.declined && Boolean(await givenItsFirstName(a.title, { kind: a.kind, title: own.media.title, tmdb_id: a.tmdb_id }, [own.media.year]))
  if (disagree && !byFirstName) { // the id and the title disagree
    return whichTitle([...near, ...matches.filter((m) => m.match === "id_only" && !near.includes(m))], notes)
  }
  asked = await mediaRequestStatus(sure ? { ...a, kind: sure } : a, { titled, readOnce, requestedOnly: true }).catch((e) => {
    if (a.request_id && !a.title && !a.tmdb_id) throw e
    notes.push(`requests_unavailable: ${e.message}`)
    return { found: false }
  })
  // Found by its name, and it is another title than the number's.
  if (asked.found && a.tmdb_id && !a[READ] && asked.request.tmdb_id !== a.tmdb_id) {
    asked = { found: false }
    const { numbers, failed } = seerrSaid.getStore(), paths = numbersOf(a)
    const unheard = paths.some((p) => numbers.has(p)) ? null : paths.map((p) => failed.get(p)).find(Boolean)
    if (unheard && !unread) notes.push(`requests_unavailable: Jellyseerr didn't say whether this number is requested (${unheard.message}).`)
  }
  notes.push(...(asked.notes ?? []).map((n) => (unread && !asked.found ? withoutClaim(n) : n)))
  // The library's own, then what Jellyseerr knows that has the same words.
  const whichWith = async (offered, withEpisode = false, requested = []) => {
    const { here, elsewhere, missing, guessed, maybe } = await catalogueAside(asked.passed, offered, await library(), notes, a), left = []
    const all = withHere(withOtherNames(tenOf(offered, [...(asked.passed ?? []), ...requested], left), asked.passed), [...here, ...maybe], left)
    notes.push(...(guessed ? [guessed] : []), ...moreFit(left), ...(partUnread(notes) ? [] : await ofItsOwn(missing)))
    return whichTitle(all, notes, withEpisode, elsewhere, all.length)
  }
  const sameTitle = (m) => m.kind === asked.request.kind && ((m.tmdb_id && m.tmdb_id === asked.request.tmdb_id) || (m.service_id && m.service_id === (asked.request.sonarr_id ?? asked.request.radarr_id)))
  if (!exact.length && (!asked.found || episodeUnread(a, asked.request)) && !near.some((m) => m.match !== "subject")) {
    const catalogue = []
    const named = await showNamed(a, await library(), { askJellyfin: !silentJellyfin(notes), askSeerr: !notes.some((n) => n !== unread && aboutRequests(n)), preferShelved: true, catalogue })
    asked.passed ??= []
    if (!asked.passed.catalogue?.length) asked.passed.catalogue = catalogue
    if (catalogue.missed && !notes.some((n) => n !== unread && aboutRequests(n))) notes.push(`requests_unavailable: Jellyseerr didn't answer a search for part of this title (${catalogue.missed.message}), so other titles they could mean may be missing here.`)
    if (named?.near) return whichWith(named.near, true)
    if (named?.show) {
      const { show, cut, ...how } = named
      const ask = show.tmdb_id ? { tmdb_id: show.tmdb_id } : show.service_id ? { title: show.title } : { jellyfin_id: show.jellyfin_id }
      const [played, episode] = await Promise.all([mediaPlayOrResolve({ kind: "series", ...ask }), episodeAsked(cut, show, how)])
      // Nobody requested this one, but another of that name couldn't be looked up, or nobody could look.
      const unsure = played.diagnosis?.stuck_reason === "never_requested" ? [...notes, asked.unread ?? ""].filter((n) => n.startsWith("requests_unavailable")) : []
      return playWithEpisode(unsure.length ? { ...played, notes: [...new Set([...unsure, ...(played.notes ?? []).map(withoutClaim)])], diagnosis: MAY_BE_REQUESTED } : played, episode)
    }
    if (asked.found) return whichTitle([{ kind: asked.request.kind, title: asked.request.title ?? null, tmdb_id: asked.request.tmdb_id, match: "request" }], notes, true)
  }
  // The film of another year was requested, and they named the year they want.
  const wanted = a.title && !a.tmdb_id && !a.request_id && !exact.length && asked.found ? allShorter(a.title).find((x) => x.year && !x.episode)?.year : null
  if (wanted && near.some((m) => m.match === "other_year" && sameTitle(m) && !yearFits(m, wanted))) return whichTitle(near, notes)
  // A request for something with a similar name doesn't hide the title that was asked for.
  let status = asked.found && (!exact.length || exact.some(sameTitle)) ? asked : null
  if (status?.chain_error && status.request.shelf_state === "unknown_library_unreadable") notes.push(`library_unavailable: ${status.chain_error}`)
  if (status && (!status.file || status.file.only_in_jellyfin)) {
    // Requested, but Jellyseerr doesn't know where it went: Sonarr or Radarr may have it all the same.
    const tracked = (await library()).find(sameTitle)
    notes.push(...(await library()).notes)
    if (tracked) status = { ...await statusOfMatch(tracked), request: { ...asked.request, title: tracked.title } }
  }
  const tracked = exact.find((m) => m.service_id)
  if (!status && tracked) status = await statusOfMatch(tracked)
  if (status?.file?.on_shelf) return answer(status, matches.find((m) => asked.found && sameTitle(m)))
  if (status && !pick) {
    const copy = await inJellyfin(status.request.kind, { title: status.request.title, tmdbId: status.request.tmdb_id, tvdbId: status.request.tvdb_id })
    if (copy) return answer({ ...copy, title: status.request.title ?? copy.title, link: copy.title, tmdb_id: status.request.tmdb_id }, null)
  }
  // The closer title is offered too when it has no file yet.
  if (!exact.length && !asked.found && asked.passed?.length) {
    const nearby = withPassed([...matches.filter((m) => m.match !== "subject"), ...near.filter((m) => m.match === "subject")], asked.passed)
    return whichWith(nearby)
  }
  if (!exact.length && !asked.found && !matches.some((m) => m.match !== "subject")) {
    const byId = a.tmdb_id || a.request_id || a.jellyfin_id
    let spoken = byId ? null : await spokenMatch(a, await library(), notes).catch(() => null)
    if (!byId && !spoken?.matches.length) spoken = { catalogue: spoken?.catalogue, matches: await nearlyNamed(a, await library(), notes).catch(() => []) }
    if (spoken?.matches.length) {
      asked.passed ??= []
      if (!asked.passed.catalogue?.length) asked.passed.catalogue = spoken.catalogue
      const others = near.length ? near : await knownAs(a, library), same = (c) => (m) => m.kind === c.kind && m.tmdb_id === c.tmdb_id
      const shelf = [...spoken.matches, ...others.filter(notAmong(spoken.matches)).filter((c) => !c.tmdb_id || !spoken.matches.some(same(c)))]
      const asks = await whichWith(shelf)
      return { ...asks, note: `${asks.note} If they mean none of these, ${(await requestKnown(a, notes, unread)).state === "unknown" ? "nobody can tell whether theirs is already requested until Jellyseerr answers" : "media_request asks for theirs"}.` }
    }
  }
  if (!exact.length && (a.tmdb_id || a.jellyfin_id) && !a.request_id && !asked.found && !near.length) near.push(...await knownAs(a, library))
  // One of that very name was requested and hasn't come, so there is nothing to ask. One of nearly that name is offered too.
  const requestedItself = Boolean(a.title && status) && (byFirstName || [bareTitle(status.request?.title), normalizeTitle(status.request?.title)].some((n) => [a.title, ...datedNames(a.title).map((x) => x.title)].some((t) => normalizeTitle(t) === n)))
  const awaited = asked.found && asked.request.tmdb_id && !near.some(sameTitle) ? [{ kind: asked.request.kind, title: asked.request.title ?? null, tmdb_id: asked.request.tmdb_id, match: "request" }] : []
  if (!exact.length && near.length && !requestedItself) {
    return whichWith([...awaited, ...near, ...(asked.beside?.here ?? []).filter((c) => !near.some((m) => candidateKey(m) === candidateKey(c)))], false, awaited)
  }
  if (!exact.length && !near.length && !asked.found && a.title && !a.tmdb_id && !a.request_id && !a.jellyfin_id) {
    const { here, maybe } = await catalogueAside(asked.passed, [], await library(), notes)
    if (here.length || maybe.length) return whichWith([], allShorter(a.title).some((x) => x.episode))
  }

  const couldNotCheck = notes.some((n) => /^(library|jellyfin)_unavailable/u.test(n))
  const known = status || couldNotCheck ? null : await requestKnown(a, notes, unread)
  if (known && notes.some((n) => n !== unread && aboutRequests(n)) && known.state !== "unknown") {
    // Something went unanswered, but not about this title, so a note that nobody could tell would be untrue.
    notes.splice(0, notes.length, ...notes.filter((n) => n === unread || !aboutRequests(n)))
    if (seerrSaid.getStore().silent) notes.push("other_requests_unread: Jellyseerr didn't answer everything, so a request for another title they could mean may be missing here.")
  }
  if (known?.note) notes.push(known.note)
  if (known?.state === "requested") return whichWith([...known.titles, ...matches.filter((m) => m.match !== "subject" && !known.titles.some((t) => sameTmdb(t, m)))], false, known.titles)
  const unknown = known?.state === "unknown", close = matches.length > 0
  const unrequested = unknown ? (close ? CLOSE_ONES : known.refused ? NO_SUCH_NUMBER : MAY_BE_REQUESTED)
    : !known?.settled ? asked.diagnosis ?? null : close ? NONE_OF_THESE : unread ? OLD_REQUEST_UNREAD : NEVER_REQUESTED
  const beside = asked.beside ?? (status && a.title && !a.tmdb_id && !a.request_id && !a.jellyfin_id ? await hereBeside(asked.passed, status.request, await library()) : { here: [], told: [] })
  return withBeside({ ...await answer(status ?? { kind: a.kind }, tracked), reason: couldNotCheck ? "unknown_library_unreadable" : a.request_id && !asked.found ? "no_matching_request" : "not_on_shelf",
           diagnosis: status?.diagnosis ?? (couldNotCheck ? null : unrequested), human_action_required: false,
           next: couldNotCheck ? null : status?.request.id ? "media_diagnose_and_fix" : status || close ? "media_search_now" : unknown ? null : "media_request" }, beside)
}
const aboutRequests = (n) => n.startsWith("requests_unavailable")
const unknownRequest = (likely_fix) => ({ stuck_stage: null, stuck_reason: "requests_unavailable", likely_fix, human_action_required: false })
const MAY_BE_REQUESTED = unknownRequest("Try again when Jellyseerr answers; it may already be requested.")
const NO_SUCH_NUMBER = unknownRequest("Jellyseerr has nothing under this number, or couldn't look it up. Check the number and the kind with media_search; it may already be requested.")
const CLOSE_ONES = unknownRequest("Ask whether they mean one of other_library_matches; whether theirs is already requested can be checked when Jellyseerr answers.")
const OLD_REQUEST_UNREAD = unknownRequest("The old request couldn't be looked up, and may be for another title. Nobody has requested the title given with it, so media_request can ask for that one.")
const NONE_OF_THESE = { stuck_stage: null, stuck_reason: null, likely_fix: "Ask whether they mean one of other_library_matches; if it is none of them, submit it with media_request.", human_action_required: false }
const NEVER_REQUESTED = { stuck_stage: "request", stuck_reason: "never_requested", likely_fix: "Submit it with media_request.", human_action_required: false }
// Playing it found nothing here, whether or not anybody could tell if it's requested.
const isAbsent = (x) => x.next === "media_request" || (x.playable === false && x.next === null && x.diagnosis?.stuck_reason === "requests_unavailable")
const numbersOf = ({ kind, tmdb_id }) => (kind && kind !== "any" ? [kind] : ["movie", "series"]).map((k) => numberPath({ kind: k, tmdb_id }))

/** What is known about a request for a title that isn't here. One failed question doesn't make it unknown: what Jellyseerr said
 *  about that very title settles it, and so does its having answered everything. */
async function requestKnown(a, notes, unread) {
  const said = seerrSaid.getStore()
  if (unread && !a.title && !a.tmdb_id) return { state: "unknown" } // the old request was all there was to go by
  // A lookup refused with a 500 has no note, but its search listed that title, so the refusal doesn't say it was never requested.
  const refusedTheirs = () => !a.tmdb_id && Boolean(a.title) && [...said.failed.keys()].some((p) => said.titles.get(p)?.mediaInfo && readingsOf(a.title).some((x) => mayBeNamed(x.title, said.titles.get(p))))
  const noted = notes.some((n) => n !== unread && aboutRequests(n))
  // The title can be another than the number's, or the number no title's of that kind, and then what is known about the number says nothing about it.
  // An episode is looked for by its show's number alone, with the words kept beside it.
  const given = a.title ?? a.names_episode, paths = numbersOf(a), itself = given && a.tmdb_id ? paths.map((p) => [p, said.numbers.get(p)]).filter(([, x]) => x?.title || x?.name) : []
  const noOnes = Boolean(given && a.tmdb_id) && !said.silent && paths.every((p) => said.failed.get(p)?.code === "jellyseerr_http_500" && !said.titles.has(p))
  // An episode with a number that is only a film's is asked about elsewhere.
  const another = itself.length > 0 && (a.title || itself.some(([p]) => p.startsWith("/tv/")))
    && itself.every(([p, x]) => ![x.title ?? x.name, x.originalTitle ?? x.originalName].some((n) => n && !namesOther(given, n, p.startsWith("/tv/") ? "series" : "movie", releasedIn(x))))
  if (noOnes || another) await searchBarest(given)
  if (noOnes || (another && !itself.some(([p, x]) => isItInOtherWords(a.kind, given, p, x)))) {
    const theirs = { title: given, kind: a.kind }
    const found = await requestsNamed(theirs) ?? (noOnes ? null : await requestKnown(theirs, notes, unread))
    if (found?.state === "requested" || found?.state === "unknown" || (unread && !noOnes)) return { ...found, note: noOnes ? noTitleUnder(a, found?.named)
      : `The number ${a.tmdb_id} is for ${itself.map(([p, x]) => `the ${p.startsWith("/tv/") ? "show" : "film"} "${x.title ?? x.name}"`).join(" and ")}, and the title given with it was "${given}".` }
  }
  if (!a.tmdb_id) {
    const lookedAgain = a.title ? await searchBarest(a.title) : false
    // One such note is enough for an answer, so with the old request's there, a later silence may have none of its own.
    if (!noted && !lookedAgain && !said.silent && !refusedTheirs()) return { state: "unrequested", settled: Boolean(unread) }
    const found = a.title ? await requestsNamed(a) : null
    return found ?? (said.silent || said.failed.size ? { state: "unknown" } : { state: "unrequested", settled: true })
  }
  if (!noted && !(unread && !paths.some((p) => said.numbers.has(p)))) return { state: "unrequested", settled: Boolean(unread) }
  const listed = paths.filter((p) => said.titles.has(p))
  // Its search gives a title without any record of its own when nobody has requested it.
  if (given && listed.length && !said.unsearched.has(given) && listed.every((p) => !said.titles.get(p).mediaInfo)) return { state: "unrequested", settled: true }
  const refused = !said.silent && !listed.length && paths.every((p) => said.failed.has(p))
  if (!refused) return { state: "unknown" }
  const found = given ? await requestsNamed({ title: given }) : null
  if (!found) return { state: "unknown", refused }
  return { ...found, note: noTitleUnder(a, found.named) }
}
/** "play Harbour Lights" is that film's own name with words around it, unless Jellyseerr has another title by a fuller part
 *  of the words: "play The Wren" isn't Wren when there is a The Wren. */
function isItInOtherWords(kind, asked, path, itself) {
  const isShow = path.startsWith("/tv/"), year = releasedIn(itself), readings = readingsOf(asked)
  const names = [itself.title, itself.name, itself.originalTitle, itself.originalName].filter(Boolean).flatMap((n) => [n, n.replace(/\s*\((?:19|20)\d\d\)\s*$/u, "")])
  const at = readings.findIndex((x) => (isShow || !x.episode) && (!x.year || !year || yearFits({ kind: isShow ? "series" : "movie", year }, x.year)) && names.some((n) => sameName(x.title, n)))
  const others = [...seerrSaid.getStore().titles].filter(([p, r]) => p !== path && (!kind || kind === "any" || kind === kindOfResult(r)))
  return at >= 0 && !readings.slice(0, at + 1).some((x) => !isTitled(itself, x.title) && others.some(([, r]) => isTitled(r, x.title)))
}
function noTitleUnder({ kind, tmdb_id }, named = []) {
  const names = named.slice(0, 3).map((t) => `"${t.title}" as the ${t.kind === "series" ? "show" : "film"} with tmdb_id ${t.tmdb_id}`).join(", and ")
  return `Jellyseerr has no ${kind === "series" ? "show" : kind === "movie" ? "film" : "title"} under the number ${tmdb_id}.${names ? ` Its search gives ${names}. Use that number and kind.` : ""}`
}
const searchTitle = (query) => seerr("/search", { query: { query, page: 1 }, timeoutMs: SHORTER_SEARCH_MS }).catch(() => null)
/** Every way of reading the words, the fullest name first, so "Open Season 2" is that film before it is a season of Open. */
function readingsOf(title) {
  const said = [{ title }, ...[...allShorter(title), ...spokenTitles(title)].filter((x) => x.title).sort((x, y) => y.title.length - x.title.length)]
  const barer = said.flatMap((x) => titleReadings(x.title).filter((t) => t !== x.title).map((t) => ({ ...x, title: t }))).sort((x, y) => y.title.length - x.title.length)
  return [...said, ...barer]
}
const barestOf = (title) => readingsOf(title).map((x) => x.title).sort((x, y) => readingWeight(x) - readingWeight(y) || titleIdentity(x).length - titleIdentity(y).length || x.length - y.length)[0]
/** Only so many readings are searched for. A search for the barest one shows any of them, so it is asked before saying nobody
 *  requested the title: "Spider-Wren" in "play the Spider-Wren film from 2019". */
async function searchBarest(title) {
  const { titles, searched, unsearched, silent } = seerrSaid.getStore()
  if ([...titles.values()].some((r) => isTitled(r, title))) return false // it gave that very title, article and all
  const barest = barestOf(title)
  if (silent || searched.has(barest) || unsearched.has(barest)) return false
  await searchTitle(barest)
  return true
}
async function requestsNamed({ title, kind }) {
  const { titles, numbers, unsearched, failed } = seerrSaid.getStore()
  const readings = readingsOf(title)
  for (const x of readings) {
    const year = x.year ?? yearInBrackets(x.title), only = kind && kind !== "any" ? kind : x.kind ?? (x.episode ? "series" : null)
    const alike = [...titles].filter(([, r]) => ["movie", "tv"].includes(r.mediaType) && (!only || only === kindOfResult(r)) && namesOf(r).includes(bareTitle(x.title)) && (!year || yearFits({ kind: kindOfResult(r), year: releasedIn(r) }, year)))
    const very = alike.filter(([, r]) => isTitled(r, x.title)), named = very.length ? very : alike
    const thatYear = Boolean(year) && named.some(([, r]) => releasedIn(r) === year)
    if (unsearched.has(x.title) && !thatYear) return null // another of that name may be missing
    if (!named.length) continue
    await Promise.all(named.filter(([path, r]) => r.mediaInfo && !numbers.has(path) && !failed.has(path)).map(([, r]) => findExistingRequest(r.id, kindOfResult(r), false, SHORTER_SEARCH_MS).catch(() => null)))
    const about = (list) => list.map(([, r]) => ({ kind: kindOfResult(r), title: r.title ?? r.name, year: releasedIn(r) || null, tmdb_id: r.id }))
    const requested = named.filter(([path]) => numbers.get(path)?.mediaInfo?.requests?.length)
    if (requested.length) return { state: "requested", settled: true, titles: about(requested).map((t) => ({ ...t, match: "request" })), named: about(named) }
    // One written another way, "Quay II" for "Quay 2", may be theirs too, so while that one went unanswered nobody can tell.
    const written = [...titles].some(([path, r]) => failed.has(path) && !numbers.has(path) && r.mediaInfo && (!only || only === kindOfResult(r)) && (!year || yearFits({ kind: kindOfResult(r), year: releasedIn(r) }, year)) && namesOf(r).some((n) => nameFit(bareTitle(x.title), n) !== null))
    if (written) return null
    return named.every(([path, r]) => !r.mediaInfo || numbers.has(path)) ? { state: "unrequested", settled: true, titles: about(named), named: about(named) } : null
  }
  return null
}

const withNotes = (list, notes) => Object.defineProperty(list, "notes", { value: notes, enumerable: false })
const jellyfinSilent = (e) => `jellyfin_unavailable: ${e.message}, so anything only Jellyfin has is missing here.`

// `catalogue` is what Jellyseerr knows and the library doesn't have. A few of those always have a place, and never one of the library's.
function whichTitle(candidates, notes, withEpisode = false, catalogue = [], most = 10) {
  const beside = catalogue.slice(0, Math.max(3, 10 - candidates.length))
  const known = beside.length ? ` Those with source "jellyseerr_search" ${partUnread(notes) ? "may be in the part of the library that couldn't be read (see notes)" : "weren't found in the library"}.` : ""
  const names = candidates.some((c) => c.also_called) ? ` ${SAY_BOTH}` : ""
  return { playable: false, reason: "which_title", candidates: [...candidates.slice(0, most), ...beside], human_action_required: false, next: "media_play_or_resolve",
           note: `${candidates[0].match === "exact" ? "More than one title on the shelf has this name" : "Nothing on the shelf is exactly that, and these come close"}.${known}${names} Call again with the kind and tmdb_id of the one they mean, or its jellyfin_id when it has no tmdb_id${withEpisode ? ", and the same title, so the episode is checked too" : ""}.`,
           ...(notes.length ? { notes: [...new Set(notes)] } : {}) }
}

// What the libraries have under this title or id. "exact" is the very title asked for; anything else is only close.
async function libraryMatches(a, { library, titled, notes }) {
  const viaJellyfin = async (read) => {
    if (!JELLYFIN.url || !JELLYFIN.apiKey) return []
    try { return await withinTime(read()) } catch (e) { notes.push(jellyfinSilent(e)); return [] }
  }
  const fromJellyfin = (j) => ({ kind: j.Type === "Series" ? "series" : "movie", source: "jellyfin", service_id: null, jellyfin_id: j.Id, title: j.Name, year: j.ProductionYear ?? null,
    tmdb_id: Number(j.ProviderIds?.Tmdb) || null, in_library: true, in_jellyfin: true, has_file: true, match: "exact" })
  if (a.jellyfin_id) return viaJellyfin(async () => ((await jellyfin("/Items", { query: { Ids: a.jellyfin_id, Fields: "ProviderIds" }, timeoutMs: JELLYFIN_TITLE_MS }))?.Items ?? []).map(fromJellyfin))
  if (a.tmdb_id) {
    const all = await library()
    notes.push(...all.notes)
    const ids = all.filter((c) => c.tmdb_id === a.tmdb_id && (!a.kind || c.kind === a.kind)).map(({ overview, ...c }) => ({ ...c, match: "exact" }))
    // Without a kind, the number can be another title too, which only Jellyfin has.
    if (!ids.some((c) => c.has_file) || (!a.kind && ids.length === 1)) {
      const items = await viaJellyfin(() => Promise.all((a.kind ? [a.kind] : ["movie", "series"]).map((kind) => findInJellyfin(kind, { tmdbId: a.tmdb_id }, JELLYFIN_TITLE_MS))))
      for (const item of items.filter(Boolean).map(fromJellyfin)) {
        const twin = ids.find((c) => c.kind === item.kind)
        if (twin) Object.assign(twin, { in_jellyfin: true, jellyfin_id: item.jellyfin_id })
        else ids.push(item)
      }
      if (a.kind === "series" && !ids.length) ids.push(...await byItsTvdbNumber())
    }
    // TMDB numbers films and shows apart, so one id can be both: without a kind, a title given too has to fit.
    const named = a.title && !a.kind ? ids.filter((c) => matchKind(a.title, c.title)) : ids
    if (named.length || !a.title) return named
    return [...ids.map((c) => ({ ...c, match: "id_only" })), ...(await byTitle()).filter((c) => !ids.some((i) => candidateKey(i) === candidateKey(c)))]
      .map((c) => (c.match === "exact" && c.tmdb_id && c.tmdb_id !== a.tmdb_id ? { ...c, match: "title_only" } : c))
  }
  return a.title ? byTitle() : []

  // A show that is here with only its TVDB number.
  async function byItsTvdbNumber() {
    const there = await allHere(await library(), notes)
    if (!there.some((m) => m.kind === "series" && m.tvdb_id && !m.tmdb_id)) return []
    const media = (await findExistingRequest(a.tmdb_id, "series", true).catch((e) => {
      notes.push(`library_unavailable: Jellyseerr didn't say which show has this number (${e.message}), so it may be here under another one.`)
    }))?.media
    if (!media?.title) return []
    const c = { kind: "series", title: media.title, year: media.year, tmdb_id: a.tmdb_id, from: { result: { name: media.title, originalName: media.originalTitle, mediaInfo: { tvdbId: media.tvdbId } } } }
    await numberShows([c], there, notes)
    return there.filter((m) => m.tvdb_id && m.tvdb_id === tvdbOf(c)).slice(0, 1).map((m) => ({ ...m, tmdb_id: a.tmdb_id, match: "exact" }))
  }

  // People write the year after a title, with or without brackets. Some titles end in one of their own, so that is tried first.
  async function byTitle() {
    const plain = /^(.*[^\s(])[\s(]*((?:19|20)\d\d)\)?\s*$/u.exec(a.title) // "Copper Lane-2025"
    const { title: base, year } = (YEAR_AFTER.test(String(a.title).replace(/[\s?!]+$/u, "")) && shorterTitles(a.title).find((x) => x.year && !x.episode)) || (plain ? { title: plain[1], year: Number(plain[2]) } : {})
    const judged = async (found, fits) => { notes.push(...(found.notes ?? [])); return found.map((c) => ({ ...c, match: fits(c) ? "exact" : c.match === "exact" ? "other_year" : c.match })) }
    let found = await judged(await titled(), (c) => bareTitle(c.title) === normalizeTitle(a.title))
    if (!found.some((c) => c.match === "exact") && !a.tmdb_id && !a.request_id && !a.jellyfin_id && /^(?:an?|my|our|that|this)\s/iu.test(a.title)) {
      const known = once(() => searchRequests(a.title, a.kind).catch(() => null))
      const readings = [...new Set([...titleReadings(a.title), ...datedNames(a.title).flatMap((x) => titleReadings(x.title))])]
      for (const title of readings) {
        if (title === a.title) continue
        const more = await findLibraryCandidates(title, a.kind, await library(), { askJellyfin: !silentJellyfin(notes) })
        const wanted = datedNames(a.title).find((x) => titleReadings(x.title).includes(title))?.year
        const sameYearHere = wanted && more.some((c) => c.match === "exact" && c.year === wanted)
        const exact = more.filter((c) => c.match === "exact" && sameTitleReading(title, c.title) && (!wanted || !c.year || (sameYearHere ? c.year === wanted : sameYear(c.year, wanted)))
          && (!/\s+(?:movie|film)$/iu.test(a.title) || /\s+(?:movie|film)$/iu.test(title) || c.kind === "movie"))
        if (!exact.length) continue
        const catalogue = await known()
        if (!catalogue || catalogue.missed || catalogue.unlooked) continue
        const other = catalogue.results.some((r) => ["movie", "tv"].includes(r.mediaType) && (!a.kind || a.kind === kindOfResult(r))
          && [r.title, r.name, r.originalTitle, r.originalName].some((n) => n && readings.some((t) => readingWeight(t) >= readingWeight(title) && sameTitleReading(t, n)))
          && !exact.some((c) => c.kind === kindOfResult(r) && (c.tmdb_id === r.id || [r.title, r.name, r.originalTitle, r.originalName].some((n) => n && bareTitle(n) === bareTitle(c.title)))))
        if (!other) { notes.push(...(more.notes ?? [])); found = more.filter((c) => c.match !== "exact" || exact.includes(c)); break }
        return found
      }
    }
    const itself = found.some((c) => c.match === "exact"), brackets = yearSetApart(a.title)
    if (itself && !brackets) return found
    const dated = base ? await titledYear(base, year) : []
    if (itself) return dated.some((c) => c.match === "exact" && c.year === year) ? dated : found
    let near = dated.length ? dated : found
    if (near.some((c) => c.match === "exact")) return near
    for (const x of allShorter(a.title).filter((t) => !t.episode && !(t.title === base && t.year === year))) {
      const more = (await titledYear(x.title, x.year)).map((c) => (c.match === "exact" ? { ...c, match: saysOther(x, c) ?? c.match } : c)).map((c) => (x.unsure && c.match === "exact" ? { ...c, match: "token" } : c))
      const exact = more.some((c) => c.match === "exact")
      const shows = x.show && more.length ? (await titledYear(x.show, null)).filter((c) => c.kind === "series" && c.match === "exact") : []
      if (shows.length && !exact) continue
      if (exact) return shows.length ? [...more, ...shows].map((c) => ({ ...c, match: "token" })) : more
      if (!near.length) near = more
    }
    return near

    async function titledYear(title, wanted) {
      const list = await findLibraryCandidates(title, a.kind, await library(), { askJellyfin: !silentJellyfin(notes) })
      const named = (c) => bareTitle(c.title) === normalizeTitle(title), thatYear = list.some((c) => named(c) && c.year === wanted)
      return judged(list, (c) => named(c) && (!wanted || (c.year && (thatYear ? c.year === wanted : sameYear(c.year, wanted)))))
    }
  }
}

// What Jellyseerr's search gives for a title, when the libraries have that. Only a suggestion: it can be another title.
async function knownAs(a, library) {
  const results = a.title ? await seerr("/search", { query: { query: a.title, page: 1 } }).then((b) => b?.results ?? [], () => []) : [], year = datedNames(a.title ?? "")[0]?.year
  const hits = results.filter((r) => ["movie", "tv"].includes(r.mediaType)).slice(0, 3), files = hits.length ? (await library()).filter((c) => c.has_file) : []
  return hits.flatMap((r) => files.filter((c) => c.tmdb_id === r.id && c.kind === kindOfResult(r)).map((c) => ({ ...underOtherName(c, r.title ?? r.name), ...(year && !yearFits(c, year) ? { match: "other_year" } : {}) })))
}

// The files Jellyfin has for a title, or null. A show whose files are gone can still be listed, so its episodes are counted.
async function jellyfinCopy(kind, title, knownId) {
  const itemsOf = async (query) => (await jellyfin("/Items", { query: { Fields: "Path,MediaSources", ...query }, timeoutMs: JELLYFIN_TITLE_MS }))?.Items ?? []
  const id = knownId ?? (await findInJellyfin(kind, title, JELLYFIN_TITLE_MS))?.Id
  const item = id ? (await itemsOf({ Ids: id }))[0] : null
  if (!item) return null
  const files = (kind === "series" ? await itemsOf({ ParentId: id, IncludeItemTypes: "Episode", Recursive: true, IsMissing: false }) : [item]).filter((f) => f.Path)
  if (!files.length) return null
  return { kind, title: item.Name, file: { on_shelf: true, ...(kind === "series" ? { episodes_on_disk: files.length } : {}), path: item.Path ?? null,
    size_bytes: files.reduce((sum, f) => sum + (f.MediaSources?.[0]?.Size ?? 0), 0),
    starts_in: { not_known: `These files were read from Jellyfin and not ${kind === "series" ? "Sonarr" : "Radarr"}, so the language it starts in wasn't checked.` } } }
}

// Several questions to a slow Jellyfin, answered or given up on together.
async function withinTime(work) {
  let timer
  const late = new Promise((_, fail) => { timer = setTimeout(() => fail(new Error("Jellyfin took too long to answer")), STARTS_IN_MS) })
  try { return await Promise.race([work, late]) } finally { clearTimeout(timer) }
}

// --------------------------------------------------------- tool: chain health

export async function mediaChainHealth() {
  const chain = await waitingOnce(() => chainHealth(), { questionMs: 30_000, silentMs: 30_000 })
  return {
    healthy: chain.healthy,
    indexers: chain.indexers,
    app_sync: chain.apps,
    problems: chain.problems,
    ...(chain.not_known.length ? { not_known: chain.not_known } : {}),
    summary: chain.healthy === null ? chainUnread(chain).trim() : chain.healthy
      ? `Acquisition chain healthy: ${chain.indexers.ok.length} of ${chain.indexers.enabled} enabled indexers responding${chain.indexers.failing.length ? `, failing: ${chain.indexers.failing.join(", ")}` : ""}.`
      : `Acquisition chain DOWN. ${chain.problems.map((p) => p.message).join(" ")}`,
  }
}

// ------------------------------------- tools: search_now / blocklist_stalled

// Act on an item already in Sonarr/Radarr directly; no Jellyseerr request needed.
// Never adds a library item: an unknown title is reported, not created.
const arrFor = (kind) => (kind === "series" ? sonarr : radarr)

// "Extreme 4x4" and "Open Season 2" are films, whole or in a file's name, and "The Glass Ferry S01E01" is not.
// A file's name has "DTS5.1" and "1920x1080" in it too, so a code counts only as a word of its own.
const EPISODE_WORD = new RegExp(`(?<![\\p{L}\\p{N}])(?:${EPISODE}|${WHICH})(?![\\p{L}\\p{N}])`, "iu")
function namesEpisode(asked, film) {
  if (!asked || sameName(asked, film)) return false
  const [said, name] = [asked, film].map(normalizeTitle)
  const rest = said.startsWith(`${name} `) ? said.slice(name.length) : null
  if (rest) return onlyEpisode(rest.trim()) || NEWEST_AFTER.test(rest) || EPISODE_WORD.test(rest)
  return Boolean(onlyEpisode(asked) || NEWEST_BEFORE.test(asked) || NEWEST_AFTER.test(asked)
    || allShorter(asked).some((x) => x.episode && (episodeIn(x.cut) || sameName(x.title, film))))
}

// How well a title has the words said: as its exact name, as its name but for a year, country or spacing, as whole words together, as whole words apart, or inside longer ones.
// "Slate Cove" is part of Slate Cove Pilot, Watch Slate Cove and Watch SlateCove alike: neither its place nor its spacing makes one the title they mean.
// One step apart is too close to choose: Red Amber Kite has "Red Kite" as much as Old Red Kite does, and "Harbour Doc" is no more Doc of Old Harbour than Harbour Doctor.
const [IN_WORDS, WORDS_APART, HAS_WORDS, NAMED_SO, EXACTLY] = [1, 2, 3, 5, 7]
const UNSPACED_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u
function howNamed(said, title) {
  const [q, t, joined] = [normalizeTitle(said), normalizeTitle(title), unspaced(said)]
  if (!q || !t) return 0
  if (q === t) return EXACTLY
  if (q === bareTitle(title) || [title, bareTitle(title)].some((name) => unspaced(name) === joined)) return NAMED_SO
  if (UNSPACED_SCRIPT.test(q) && unspaced(title).includes(joined)) return HAS_WORDS
  const words = t.replace(/\bvolume\b/gu, "vol").split(" ") // as unspaced has it
  if (words.some((_, i) => { let run = ""; for (let j = i; j < words.length && run.length < joined.length; j += 1) run += words[j]; return run === joined })) return HAS_WORDS
  if (q.replace(/\bvolume\b/gu, "vol").split(" ").every((w) => words.includes(w))) return WORDS_APART
  return ["prefix", "token"].includes(matchKind(said, title)) ? IN_WORDS : 0
}

// "(2019)", "2019-2021" and "2019–" all count as the year they begin with.
const YEAR_RUN = "((?:19|20)\\d\\d)(?:\\s*[-\u2013\u2014]\\s*(?:(?:19|20)\\d\\d)?)?"
const YEARS_IN_BRACKETS = new RegExp(`^(.+?)\\s*[([{\uFF08\uFF3B\uFF5B]\\s*(?:from\\s+)?${YEAR_RUN}(?:\\s+(${KIND_WORD}))?\\s*[)\\]}\uFF09\uFF3D\uFF5D]$`, "iu")
// "(1999)", "(1999–)" and "(1999 film)" only say when. "(1999-2005)" and "(from 1999)" can be a name's own words in brackets.
const ONLY_WHEN = new RegExp(`(?<!\\sfrom\\s*)[([{\uFF08\uFF3B\uFF5B]\\s*(?:19|20)\\d\\d\\s*[-\u2013\u2014]?(?:\\s+(?:${KIND_WORD}))?\\s*[)\\]}\uFF09\uFF3D\uFF5D]$`, "iu")
const isKind = (word, kind) => (/^(?:film|movie)$/iu.test(word) ? "movie" : "series") === kind
// "Road (1999-2005) (US)" and "Road {tmdb-7} (1999-2005)" are Road (1999-2005).
// So is "Road (1999-2005) (Australia)", and "Road (1999-2005) US" with nothing around it.
const ALPHABET = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"], REGIONS = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" })
const BARE_CODES = new Set(["US", "UK", "GB", "AU", "NZ", "IE", "FR", "ES", "JP", "KR", "DE", "BR", "MX", "SE"])
// Countries' codes that are also words, names or labels, so a title that ends in one is asked about.
const CODES_AND_WORDS = "AIA AND ARE ARM BEN BES BIH BRA CAF CAN CHE COD COG COL COM CUB DOM ERI ESP EST ETH GAB GEO GIB GIN GUM GUY IOT IRL JAM JEY KEN LAO LIE LUX MAC MAR MUS NAM NIC PAN PER PNG POL PRI PRY PSE REU SAU SEN SOM SUR TON TUN VAT".split(" ")
const CODES_IN_BRACKETS = new Set([...BARE_CODES, "CA", "CN", "HK", "TW", "NL", "BE", "DK", "FI", "PL", "PT", "RU", "ZA", "CH", "TR", "GR", "HU", "CZ", "AR", "CL", "CO", "IL", "TH", "PH", "SG", "UA", "us", "uk", "au", "nz", "ca",
  ..."ABW AFG AGO AIA ALA ALB AND ARE ARG ARM ASM ATA ATF ATG AUS AUT AZE BDI BEL BEN BES BFA BGD BGR BHR BHS BIH BLM BLR BLZ BMU BOL BRA BRB BRN BTN BVT BWA CAF CAN CCK CHE CHL CHN CIV CMR COD COG COK COL COM CPV CRI CUB CUW CXR CYM CYP CZE DEU DJI DMA DNK DOM DZA ECU EGY ERI ESH ESP EST ETH FIN FJI FLK FRA FRO FSM GAB GBR GEO GGY GHA GIB GIN GLP GMB GNB GNQ GRC GRD GRL GTM GUF GUM GUY HKG HMD HND HRV HTI HUN IDN IMN IND IOT IRL IRN IRQ ISL ISR ITA JAM JEY JOR JPN KAZ KEN KGZ KHM KIR KNA KOR KWT LAO LBN LBR LBY LCA LIE LKA LSO LTU LUX LVA MAC MAF MAR MCO MDA MDG MDV MEX MHL MKD MLI MLT MMR MNE MNG MNP MOZ MRT MSR MTQ MUS MWI MYS MYT NAM NCL NER NFK NGA NIC NIU NLD NOR NPL NRU NZL OMN PAK PAN PCN PER PHL PLW PNG POL PRI PRK PRT PRY PSE PYF QAT REU ROU RUS RWA SAU SDN SEN SGP SGS SHN SJM SLB SLE SLV SMR SOM SPM SRB SSD STP SUR SVK SVN SWE SWZ SXM SYC SYR TCA TCD TGO THA TJK TKL TKM TLS TON TTO TUN TUR TUV TWN TZA UGA UKR UMI URY USA UZB VAT VCT VEN VGB VIR VNM VUT WLF WSM YEM ZAF ZMB ZWE GER".split(" ").filter((code) => !CODES_AND_WORDS.includes(code))])
const REGION_CODES = ALPHABET.flatMap((x) => ALPHABET.map((y) => x + y)).filter((code) => REGIONS.of(code))
// "LA" is a city, "IT" a word and "(TV)" no country, but each can be one, so a title that ends in it is asked about. "VI" is a number.
const MAYBE_CODES = new Set([...REGION_CODES.filter((code) => code !== "VI"), ...CODES_AND_WORDS])
const countryName = (text) => normalizeTitle(text).replace(" and the ", " and ")
const COUNTRIES = new Set([...[...REGION_CODES.map((code) => REGIONS.of(code)), "Bosnia", "Trinidad", "Antigua", "Turks & Caicos", "Svalbard"].flatMap((name) => [name, name.replace(/^St\. /u, "Saint ")]),
  "US", "U.S.", "USA", "U.S.A.", "UK", "U.K.", "UAE", "U.A.E.", "Cabo Verde", "Cape Verde", "Russian Federation", "Viet Nam", "Slovak Republic", "Republic of Korea",
  "America", "United States of America", "Britain", "Great Britain", "England", "Scotland", "Wales", "Northern Ireland", "Korea", "Holland", "The Netherlands", "Turkey", "Czech Republic", "Hong Kong", "Macau", "Macao", "Ivory Coast", "Burma", "Myanmar", "Palestine", "Vatican",
  "Congo", "DR Congo", "Democratic Republic of the Congo", "Republic of the Congo", "Republic of Ireland", "Macedonia", "East Timor", "Swaziland", "Soviet Union", "USSR", "Yugoslavia", "Czechoslovakia", "East Germany", "West Germany"].map(countryName).filter(Boolean))
// Half of a country's name, and a person's or a place's too.
const MAYBE_COUNTRIES = new Set(["St. Vincent", "Saint Vincent", "St. Kitts", "Saint Kitts", "St. Pierre", "Saint Pierre"].map(countryName))
const maybeCountry = (text) => MAYBE_CODES.has(text) || MAYBE_COUNTRIES.has(countryName(text))
const COUNTRY_IN_BRACKETS = /^(.*\S)\s*[([{]\s*([^()[\]{}]+?)\s*[)\]}]\s*$/u, COUNTRY_LAST = /^(.*(?:[)\]}]|(?<!\d)(?:19|20)\d\d))\s+(\p{L}[\p{L}\s.'\u2019&-]*)$/u
const untagged = (title) => String(title ?? "").replace(/\s*[([{](?:tmdb|tvdb|imdb)(?:id)?[-=:\s][^)\]}]*[)\]}]/giu, "").trim()
/** Whether what is in the brackets is a country, or several: "(US / UK)". */
function countryInside(inside, maybe) {
  const isOne = (text) => CODES_IN_BRACKETS.has(text) || COUNTRIES.has(countryName(text))
  const parts = inside.split(/\s*[/,+&|-]\s*|\s+and\s+/u)
  return isOne(inside) || (maybe && maybeCountry(inside)) || (parts.length > 1 && parts.some(isOne) && parts.every((part) => isOne(part) || MAYBE_CODES.has(part) || (maybe && maybeCountry(part))))
}
/** A title without the ids and countries after it. With `maybe`, also without a code that may be a country's. */
function undressed(title, maybe = false) {
  let text = untagged(title)
  for (;;) {
    const [, before, inside] = COUNTRY_IN_BRACKETS.exec(text) ?? [], [, name, last] = COUNTRY_LAST.exec(text) ?? []
    if (inside && countryInside(inside, maybe)) text = before
    else if (last && (BARE_CODES.has(last) || COUNTRIES.has(countryName(last)) || (maybe && maybeCountry(last)))) text = name
    else return text
  }
}
const YEARS_AFTER = new RegExp(`^(.+?)(?:\\s+|\\s*/\\s*)${YEAR_RUN}$`, "iu")
const YEAR_FIRST = /^(?:the\s+)?((?:19|20)\d\d)\s+(.+)$/iu
const ONLY_A_KIND = /^(?:the\s+)?(?:films?|movies?|(?:tv\s+)?(?:shows?|series))$/iu // "1923 film" is about 1923, not a title called Film

const saidPlainly = (said) => said.trim().replace(/[\s?!.]+$/u, "")
/** Every way the words can be a title and its year: "2017 Tin Hill 1999" is 2017 Tin Hill from 1999, or Tin Hill 1999 from 2017.
 *  `apart` when the year is in brackets, so it can't be the title's own unless the title is shelved with it there too. */
function yearReadings(said, kind) {
  const text = saidPlainly(said)
  const named = (title, year) => [title, title.replace(/\s+from$/iu, "")].map((t) => ({ title: t.trim(), year: Number(year) })) // Away From is a name too
  const readings = [], inside = YEARS_IN_BRACKETS.exec(text), after = YEARS_AFTER.exec(text), first = YEAR_FIRST.exec(text)
  if (inside) {
    if (!inside[3] || !kind || isKind(inside[3], kind)) readings.push(...named(inside[1], inside[2]))
    if (first) readings.push({ title: first[2], year: Number(first[1]) }) // "2010 Road (1999-2005)"
  } else {
    if (after) readings.push(...named(after[1], after[2]))
    else if (YEAR_AFTER.test(text)) readings.push(...shorterTitles(text).filter((x) => x.year && !x.episode).slice(0, 1))
    if (first && !ONLY_A_KIND.test(first[2]) && !onlyEpisode(first[2])) readings.push({ title: first[2], year: Number(first[1]), yearFirst: true })
  }
  return { apart: Boolean(inside), readings: readings.filter((x, i) => normalizeTitle(x.title) && readings.findIndex((y) => y.title === x.title && y.year === x.year) === i) }
}
// The name and year in "Road (1999-2005)", for a title shelved that way.
const shelvedYear = (title, maybe) => { const { apart, readings } = yearReadings(undressed(title, maybe)); return apart ? readings[0] : null }

/** A title's letters and apostrophes. Everything else that can differ makes it no other title: Dennys and Denny's are two, "The Denny's!" is the second. */
const spelling = (title) => String(title ?? "").replace(APOSTROPHES, "'").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/&/g, " and ").replace(/[^\p{L}\p{N}']+/gu, " ").trim().replace(/^the /, "")
/** The same however its words are spaced: Nightowl is Night Owl. */
const spelledOut = (title) => spelling(title).replace(/\bvolume\b/gu, "vol").replace(/ /g, "")
const unmarked = (title) => spelledOut(title).replace(/'/g, "")
/** A title on the shelf, and what is left of it as each thing after the name comes off: its id, its country, its year.
 *  With `any`, also other words in brackets, "(Extended)". Those can be the name's own, "(Part 2)", so they never decide between two titles. */
function shelvedNames(title, any = false) {
  const names = [title, untagged(title), undressed(title)]
  for (let name = undressed(title, true); name; name = undressed(any ? LAST_BRACKETS.exec(name)?.[1] : shelvedYear(name)?.title, true)) names.push(name)
  return names
}
/** Whether a title on the shelf is spelled like that, whatever is shelved after its name. */
const spelledAs = (said, title, as = spelledOut, any = false) => shelvedNames(title, any).some((name) => as(name) === as(said))
/** The titles here that only their apostrophe sets apart from what they said, when they gave one: "Denny's", with Dennys here.
 *  They are `aside` when the title spelled as said is here too. When that one has more after its name, "Denny's (Part 2)" or "Denny's 2011" from 2011, it may be another, so all are `unsure`. */
function otherSpellings(said, kind, library) {
  const none = { names: [], aside: [], unsure: [] }
  if (!spelling(said).includes("'")) return none
  const { readings } = yearReadings(said, kind)
  // "Denny's (2011)" is Denny's from 2011, and a title called Denny's 2011 only when that is from 2011 too.
  const names = readings.length && ONLY_WHEN.test(saidPlainly(said)) ? [...readings, ...readings.map(({ year }) => ({ title: withoutLabel(said)?.title ?? said, year }))] : [{ title: said }, ...readings]
  const calls = (c, title, as, any) => spelledAs(title, c.title, as, any) || (any && c.year && shelvedNames(c.title, true).some((name) => as(name) === as(`${title} ${c.year}`)))
  const from = (c, year) => !year || c.year === year || shelvedNames(c.title, true).some((name) => shelvedYear(name)?.year === year)
  const fits = (as, any) => library.filter((c) => names.some(({ title, year }) => calls(c, title, as, any) && from(c, year)))
  const its = fits(spelledOut, false)
  if (its.length) return { ...none, aside: library.filter((c) => !its.includes(c) && names.some(({ title }) => calls(c, title, unmarked, true)) && !names.some(({ title }) => calls(c, title, spelledOut, true))) }
  const maybe = fits(spelledOut, true), others = fits(unmarked, true).filter((c) => !maybe.includes(c))
  return maybe.length && others.length ? { ...none, names, unsure: [...maybe, ...others] } : none
}

/** What Jellyseerr has under exactly these words, and from that year when one is given, other than the title here: "Orbit 2024" can be a film that isn't here, as well as the Orbit from 2024 that is. */
async function namedElsewhere(kind, wanted, here, library, waitMs) {
  if (!SEERR.url || !SEERR.apiKey) return { others: [] }
  const answers = await Promise.all(wanted.map(async ({ title, year }) => {
    const { results, unlooked } = await searchRequests(title, kind, waitMs).catch((e) => ({ results: [], unlooked: e }))
    return { unlooked, found: results.filter((r) => r.mediaType === (kind === "series" ? "tv" : "movie") && r.id
      && [...namesOf(r), ...[r.title, r.name, r.originalTitle, r.originalName].filter(Boolean).flatMap((n) => [normalizeTitle(undressed(n)), normalizeTitle(undressed(n, true))])].some((n) => n === normalizeTitle(title) || (unspaced(n) && unspaced(n) === unspaced(title))) && (!year || releasedIn(r) === year)) }
  }))
  const others = answers.flatMap((x) => x.found).filter((r, i, all) => all.findIndex((x) => x.id === r.id) === i)
    .map((r) => ({ r, tracked: library.find((c) => (c.tmdb_id && c.tmdb_id === r.id) || (c.tvdb_id && c.tvdb_id === r.mediaInfo?.tvdbId)) }))
    .filter((x) => !x.tracked || x.tracked.service_id !== here)
    .map(({ r, tracked }) => {
      if (tracked) { const { overview, ...c } = tracked; return { ...c, match: "other_name" } }
      return { kind, title: r.title ?? r.name, year: releasedIn(r) || null, tmdb_id: r.id, not_in_library: true }
    })
  return { others, unlooked: answers.find((x) => x.unlooked)?.unlooked }
}

/** The same for any tool. Only what is here can be downloading, and a look that goes unanswered is no reason to keep a queue from someone. */
async function otherwiseNamed(a, wanted, here, library, checkCatalog) {
  if (checkCatalog) return namedElsewhere(a.kind, wanted, here, library)
  const { others } = await namedElsewhere(a.kind, wanted, here, library, SHORTER_SEARCH_MS)
  return { others: others.filter((c) => !c.not_in_library) }
}

const LAST_BRACKETS = /^(.*\S)\s*[([{\uFF08\uFF3B\uFF5B]([^()[\]{}\uFF08\uFF09\uFF3B\uFF3D\uFF5B\uFF5D]*)[)\]}\uFF09\uFF3D\uFF5D]$/u
const ENDS_IN_KIND = new RegExp(`(?:^|[\\s,])(${KIND_WORD})$`, "iu")
const KIND_THEN_YEAR = new RegExp(`^(${KIND_WORD})[\\s,]+(?:19|20)\\d\\d(?!\\d)`, "iu")
/** "Copper Vale (2015 British series)" is Copper Vale (2015), said to be a series. */
function withoutLabel(said) {
  const [, name, brackets] = LAST_BRACKETS.exec(saidPlainly(said)) ?? [], inside = brackets?.trim()
  if (!inside) return null
  const year = /(?<!\d)(?:19|20)\d\d(?!\d)/u.exec(inside)?.[0], word = (ENDS_IN_KIND.exec(inside) ?? (year && KIND_THEN_YEAR.exec(inside)))?.[1]
  return word && (year || word === inside) ? { title: year ? `${name} (${year})` : name, year, kind: isKind(word, "movie") ? "movie" : "series" } : null
}

/** `title` with the apostrophe it has in the words said, "Harbor Bob's", when that makes it another name. */
function ownerOf(said, title) {
  const at = said.toLowerCase().indexOf(title.toLowerCase()), ending = at < 0 ? null : /^['\u2019]s?(?![\p{L}\p{N}])/iu.exec(said.slice(at + title.length))?.[0]
  return ending && normalizeTitle(title + ending) !== normalizeTitle(title) ? title + ending : null
}
/** `title` without the "'s" it ends in, when that makes it another name: Harbor Bob for "Harbor Bob's". */
function ownedBy(title) {
  const plain = title.replace(/['\u2019]s?$/iu, "")
  return plain !== title && plain && normalizeTitle(plain) !== normalizeTitle(title) ? plain : null
}
const SEASON_WORDS = new RegExp(`(?<![\\p{L}\\p{N}])(?:(?:season|series)\\.?\\s*${NUMBER}|s\\d{1,2}|${ORDINAL}\\s+(?:season|series))(?![\\p{L}\\p{N}])`, "giu")
/** Whether the words are that show and that season with nothing else: "the last episode of season 1 of Copper Vale" and "Copper Vale season finale season 1" ask for less than the season. */
function onlyThatSeason(said, season, show) {
  return [...said.matchAll(SEASON_WORDS)].some(({ 0: words, index }) => {
    if (episodeIn(words)?.season !== season) return false
    // Only these words come off: the show can be Open Season 2.
    const left = `${said.slice(0, index).replace(/(?<![\p{L}\p{N}])the\s+$/iu, "")} ${said.slice(index + words.length)}`.trim().replace(/^of\s+/iu, ""), name = withoutLabel(left)?.title ?? left
    return [name, name.replace(/['\u2019]s?$/u, ""), ...yearReadings(name, "series").readings.map((x) => x.title)].some((title) => shelvedNames(show, true).some((n) => howNamed(title, n) >= NAMED_SO))
  })
}

/** What the words name once a label or a season comes off them, settled as those words alone would be: "Copper Vale (2019 series)", "Copper Vale (2019) season 1".
 *  The words with it on can be a title too, "Open Season 2", and then that one is offered. */
async function withoutMore(a, library, how) {
  if (a.title.length > LONGEST) return null
  a = { ...a, title: a.title.replace(APOSTROPHES, "'") }
  const { checkCatalog, titleArg } = how
  const settle = (title) => resolveLibraryItem({ ...a, title }, { ...how, library })
  const thenUse = `call again with its service_id and no ${titleArg}`, nothing = checkCatalog ? "Nothing was started. " : ""
  const offer = (found) => (found.item ? library.filter((c) => c.service_id === found.item.id).map(({ overview, ...c }) => ({ ...c, match: "token" })) : found.candidates)
  const askWhich = (found, others) => ({ result: "ambiguous", candidates: [...others, ...offer(found).filter((c) => !others.some((o) => o.service_id && o.service_id === c.service_id))].slice(0, 10),
    message: others.every((c) => !c.not_in_library) ? `${nothing}Ask which title they mean, then ${thenUse}.` : `${nothing}Ask which title they mean; if it is in the library, ${thenUse}, or use media_request if it is not.` })
  const isMore = (found, then) => ({ result: "ambiguous", candidates: offer(found), message: `${nothing}"${a.title}" is more than the name of "${found.item.title}", which is here. ${then}` })

  const label = withoutLabel(a.title)
  if (label && !library.some((c) => howNamed(a.title, c.title) >= NAMED_SO)) {
    const found = await settle(label.title)
    if (found.item && !label.year) {
      const { others, unlooked } = await otherwiseNamed(a, [{ title: a.title }], found.item.id, library, checkCatalog)
      if (others.length) return askWhich(found, others)
      if (unlooked) return { result: "ambiguous", candidates: offer(found), message: `${nothing}Jellyseerr couldn't say whether "${a.title}" is a title of its own (${unlooked.message}). Ask whether they mean "${found.item.title}", then ${thenUse}.` }
    }
    if (found.item && label.kind !== a.kind) return isMore(found, `Ask which they mean, then ${thenUse}.`)
    if (found.item || found.candidates.length) return found
  }

  // Only the one its name ends in: Ada's Kites isn't "Ada's Kite's".
  const hasApostrophe = (c) => /'s?(?=\s*(?:$|[([{]))/iu.test(c.title.replace(APOSTROPHES, "'"))
  const calledBy = (title, among = () => true) => {
    const names = [title, ...yearReadings(title).readings.map((x) => x.title)]
    return library.some((c) => among(c) && shelvedNames(c.title, true).some((n) => names.some((t) => howNamed(t, n) >= NAMED_SO)))
  }
  if (library.some((c) => howNamed(a.title, c.title)) || calledBy(a.title)) return null
  for (const shorter of [shorterTitles(a.title), looserTitles(a.title).filter((x) => !x.unsure)]) {
    // "Copper Vale season 1 episode 2" takes two steps. More than three is no way to say a title, and each is held against the whole library.
    const said = shorter.filter((x) => x.episode).slice(0, 3).map((x) => (x.year && !yearInBrackets(x.title) ? `${x.title} (${x.year})` : x.title))
    // "Harbor Bob's first season" is the first of Harbor Bob, or of a show called Harbor Bob's.
    const plainOf = new Map()
    const steps = said.flatMap((title) => {
      const owner = ownedBy(title) ? title : ownerOf(a.title, title), plain = ownedBy(title) ?? title
      if (!owner || (owner !== title && said.includes(owner))) return [title]
      plainOf.set(owner, plain)
      return owner === title && said.includes(plain) ? [title] : [owner, plain]
    })
    const owners = [...plainOf.keys()], called = (title, among) => calledBy(withoutLabel(title)?.title ?? title, among)
    // Copper Vales has no apostrophe, so "Copper Vale's first season" is Copper Vale's when that is here.
    const at = steps.findIndex((title, i) => called(title) && !(owners.includes(title) && called(plainOf.get(title)) && !called(title, hasApostrophe)))
    if (at < 0) continue
    const found = await settle(steps[at])
    if (!found.item && !found.candidates.length) continue
    // The show called Copper Vale's itself may be elsewhere, when the one found here is Copper Vales.
    const plain = plainOf.get(steps[at]), itself = plain && !called(steps[at], hasApostrophe) ? [steps[at]] : []
    // "Denny's season 1" is that of Denny's when it is here. "Denny's first season" can also be that of a show called Denny.
    const exact = said.includes(steps[at]) && itself.length === 0
    const { others: outside, unlooked } = await namedElsewhere(a.kind, [a.title, ...steps.slice(0, at), ...itself, ...(plain && !exact ? [plain] : [])].map((title) => ({ title })), found.item?.id, library, checkCatalog ? undefined : SHORTER_SEARCH_MS)
    const fits = (names, c) => names.some((name) => howNamed(name, c.title) >= NAMED_SO)
    const others = outside.filter((c) => hasApostrophe(c) || !fits(owners, c) || fits([a.title, ...said.filter((title) => !owners.includes(title))], c))
    // "Harbor Bobs' first season" is as much that of Harbor Bobs as of Harbor Bobs'.
    const bare = steps[at].endsWith("'") ? library.filter((c) => spelledAs(steps[at].slice(0, -1), c.title)).map(({ overview, ...c }) => ({ ...c, match: "exact" })) : []
    const twin = [...(plain && calledBy(plain) ? offer(await settle(plain)) : []), ...bare].filter((c) => c.service_id !== found.item?.id && !others.some((o) => o.service_id === c.service_id))
    if (others.length || twin.length) return askWhich(found, [...twin, ...others])
    if (!found.item || (a.kind === "series" && !checkCatalog)) return found
    // The season in the words is the one that is asked for anyway, so nothing is lost by leaving it off the name.
    if (a.kind === "series" && !unlooked && Number.isInteger(a.season_number) && onlyThatSeason(a.title, a.season_number, found.item.title)) return found
    const unsure = unlooked ? ` Jellyseerr couldn't say whether "${a.title}" is a title of its own (${unlooked.message}).` : ""
    return isMore(found, a.kind === "series" ? `This works on the whole show${titleArg === "series" ? " unless season_number is given" : ", not one season or episode"}. If that is what they want, ${thenUse}.${unsure}` : `Ask which they mean, then ${thenUse}.${unsure}`)
  }
  return null
}

async function resolveLibraryItem(a, { checkCatalog = false, titleArg = "title", library: read } = {}) {
  let candidates
  if ((a.service_id !== undefined && a.service_id !== null) || a.tmdb_id) {
    const list = await arrFor(a.kind)(a.kind === "series" ? "/series" : "/movie").catch(() => null)
    if (!Array.isArray(list)) return { result: "ambiguous", candidates: [], message: "Nothing was changed. The library could not be read to check the id and title. Ask again when it is available." }
    const items = (Array.isArray(list) ? list : []).map((i) => { const { overview, ...c } = libraryCandidate(a.kind, i); return c })
    const hit = items.filter((i) => (a.service_id !== undefined && a.service_id !== null ? i.service_id === Number(a.service_id) : i.tmdb_id === Number(a.tmdb_id)))
    if (hit.length === 1) {
      if (a.kind === "movie" && namesEpisode(a.title, hit[0].title)) return { result: "ambiguous", candidates: hit,
        message: `Nothing was changed. The id is for the film "${hit[0].title}", and the title given with it, "${a.title}", names an episode. Ask which they mean.` }
      if (namesOther(a.title, hit[0].title, a.kind, hit[0].year) ? !(await sameByAnotherName(a.title, hit[0])) : a.kind === "series" && await anotherShowFits(a.title, hit[0])) return { result: "ambiguous", candidates: hit,
        message: `Nothing was changed. The id is for "${hit[0].title}", and the title given with it was "${a.title}". Ask which they mean.` }
      return { item: { id: hit[0].service_id, title: hit[0].title } }
    }
    candidates = hit
  } else if (a.title) {
    // Only what Sonarr or Radarr has can be acted on, so Jellyfin isn't asked.
    const everything = read ?? await readLibrary(a.kind), { names, aside: setAside, unsure } = otherSpellings(a.title, a.kind, everything), library = Object.assign(everything.filter((c) => !setAside.includes(c)), { notes: everything.notes, unread: everything.unread })
    const isAside = (c) => setAside.some((x) => x.service_id === c.service_id)
    const elsewhereNamed = async (wanted, here) => {
      const { others, unlooked } = await otherwiseNamed(a, wanted, here, everything, checkCatalog)
      return { others: others.filter((c) => !c.service_id || !isAside(c)), unlooked }
    }
    if (unsure.length) {
      const here = unsure.map(({ overview, ...c }) => ({ ...c, match: "spacing" })), { others } = await otherwiseNamed(a, names, undefined, everything, checkCatalog)
      return { result: "ambiguous", candidates: [...here, ...others.filter((c) => !here.some((x) => x.service_id === c.service_id))].slice(0, 10),
        message: `${checkCatalog ? "Nothing was started. " : ""}More than one title has those words. Ask which they mean${others.some((c) => c.not_in_library) ? `; if it is in the library, call again with its service_id and no ${titleArg}, or use media_request if it is not.` : `, then call again with its service_id and no ${titleArg}.`}` }
    }
    const without = await withoutMore(a, everything, { checkCatalog, titleArg })
    if (without) return without
    const ranked = await findLibraryCandidates(a.title, a.kind, library, { askJellyfin: false })
    const { apart, readings } = yearReadings(a.title, a.kind)
    if (readings.length) {
      const which = checkCatalog ? `Nothing was started. Ask which title they mean; if it is in the library, call again with its service_id and no ${titleArg}, or use media_request if it is not.` : `Ask which title they mean, then call again with its service_id and no ${titleArg}.`
      const yearsOf = (c) => [c.year, shelvedYear(c.title)?.year].filter(Boolean) // they can differ, and people see the one in the title
      const readAs = (c) => readings.filter((x) => [c.title, shelvedYear(c.title)?.title].some((name) => name && howNamed(x.title, name) >= NAMED_SO))
      const isNamed = (c) => readAs(c).length > 0
      const unknown = (c) => isNamed(c) && !yearsOf(c).length
      // "Orbit 2024" can be a title's whole name, or Orbit from 2024. "Orbit (2024)" is only the second, unless one is shelved with its year in brackets too.
      const onlyWhen = ONLY_WHEN.test(saidPlainly(a.title)), isIt = (c) => normalizeTitle(undressed(c.title)) === normalizeTitle(a.title)
      // Denny's 2011, from 2011, is nearer to "Denny's (2011)" than the Dennys set aside for it.
      const ofThatYear = (c) => setAside.length > 0 && readings.some((x) => x.year === c.year)
      const whole = library.filter((c) => (onlyWhen ? (shelvedYear(c.title) || ofThatYear(c)) && isIt(c) : isIt(c) || howNamed(a.title, c.title) >= NAMED_SO))
      // "Orbit 2024 CA" may be Canada's Orbit 2024, so nothing but a title with exactly these words is chosen over it.
      const maybeWhole = library.filter((c) => !whole.includes(c) && normalizeTitle(undressed(c.title, true)) === normalizeTitle(a.title) && (!onlyWhen || shelvedYear(c.title, true)))
      // "1999 Ferry" is in 1999 Ferry Disaster too, so a Ferry from 1999 isn't surely the one. A year in brackets isn't part of a name.
      const longer = apart ? [] : library.filter((c) => !whole.includes(c) && howNamed(a.title, bareTitle(c.title)))
      const exact = library.filter((c) => readAs(c).some((x) => yearsOf(c).includes(x.year)))
      if (!whole.length || [...exact, ...library.filter(unknown)].some((c) => !whole.includes(c))) {
        const has = (list, c) => list.some((x) => x.service_id === c.service_id)
        const byName = []
        for (const { title } of readings) for (const c of await findLibraryCandidates(title, a.kind, library, { askJellyfin: false })) if (!has(byName, c)) byName.push(c)
        const listed = ({ overview, ...c }) => ranked.find((x) => x.service_id === c.service_id) ?? byName.find((x) => x.service_id === c.service_id) ?? { ...c, match: "spacing" }
        for (const c of library) if (readings.some((x) => howNamed(x.title, c.title)) && !has(byName, c)) byName.push(listed(c))
        // "Away From 1999" names Away From, of whatever year, before it does an Away from 1999. An Away From that is from 1999 is the one, whatever year Away is from.
        const place = (c, fits = () => true) => readings.findIndex((x) => readAs(c).includes(x) && fits(x))
        const otherwise = library.some((c) => isNamed(c) && place(c) < place(exact[0] ?? c, (x) => yearsOf(exact[0] ?? c).includes(x.year)))
        if (exact.length === 1 && !whole.length && !maybeWhole.length && !library.some(unknown) && !otherwise && longer.every((c) => c === exact[0])) {
          const { others, unlooked } = !onlyWhen ? await elsewhereNamed([{ title: a.title }], exact[0].service_id) : { others: [] }
          if (others.length) return { result: "ambiguous", candidates: [listed(exact[0]), ...others].slice(0, 10), message: which }
          // A year in brackets, or a second one, is already set apart from the name, so an outage leaves little doubt.
          const setApart = apart || readAs(exact[0]).some((x) => yearReadings(x.title).readings.length)
          if (unlooked && !setApart) return { result: "ambiguous", candidates: [listed(exact[0])],
            message: `Nothing was started. Jellyseerr couldn't say whether "${a.title}" is a title of its own (${unlooked.message}). Ask whether they mean "${exact[0].title}", then call again with its service_id and no ${titleArg}.` }
          return { item: { id: exact[0].service_id, title: exact[0].title } }
        }
        // Otherwise ask, unless the number is only part of a longer title's own words, which the rest of this settles.
        const partOfLonger = longer.length > 0 && readings.every((x) => x.yearFirst)
        if (library.some(isNamed) || !ranked.length || apart || (!partOfLonger && byName.some((c) => !has(ranked, c)))) {
          const first = [...[...whole, ...maybeWhole].map(listed), ...byName.filter(isNamed), ...longer.map(listed)]
          const choices = [...first, ...byName, ...ranked].filter((c, i, all) => all.findIndex((x) => x.service_id === c.service_id) === i).slice(0, 10)
          if (choices.length) return { result: "ambiguous", candidates: choices,
            message: `${checkCatalog ? "Nothing was started. " : ""}Ask which title they mean, then call again with its service_id and no ${titleArg}${checkCatalog ? ", or use media_request if it is not in the library" : ""}.` }
        }
      } else if (whole.length > 1) {
        // One with exactly the words said is it, whatever id it is tagged with. Between two countries' own, which was not said.
        const asNamed = whole.filter((c) => normalizeTitle(untagged(c.title)) === normalizeTitle(a.title))
        if (asNamed.length === 1) return { item: { id: asNamed[0].service_id, title: asNamed[0].title } }
        const { others } = asNamed.length ? { others: [] } : await elsewhereNamed(onlyWhen ? readings : [{ title: a.title }, ...readings], undefined)
        const here = (asNamed.length ? asNamed : [...whole, ...maybeWhole]).map(({ overview, ...c }) => ranked.find((x) => x.service_id === c.service_id) ?? { ...c, match: "spacing" })
        return { result: "ambiguous", candidates: [...here, ...others.filter((c) => !here.some((x) => x.service_id === c.service_id))].slice(0, 10), message: which }
      } else if (whole.length === 1 && isIt(whole[0])) {
        const [it] = whole, asSaid = (t) => spaced(saidPlainly(t)).toLowerCase()
        // Said without its country or brackets, it can still be the title of that name and year, here or not.
        // A country left unsaid leaves room for the title that has no country, whatever year this one is from.
        const unsaid = normalizeTitle(untagged(it.title)) !== normalizeTitle(a.title), wanted = unsaid && !onlyWhen ? [{ title: a.title }, ...readings] : readings
        const { others: named, unlooked } = unsaid || (asSaid(it.title) !== asSaid(a.title) && !readings.some((x) => x.year === it.year)) ? await elsewhereNamed(wanted, it.service_id) : { others: [] }
        const others = [...(unsaid ? maybeWhole : []).map(({ overview, ...c }) => c), ...named].filter((c, i, all) => !c.service_id || all.findIndex((x) => x.service_id === c.service_id) === i)
        const { overview, ...c } = it, first = ranked.find((x) => x.service_id === it.service_id) ?? { ...c, match: "spacing" }
        if (others.length) return { result: "ambiguous", candidates: [first, ...others].slice(0, 10), message: which }
        if (unlooked) return { result: "ambiguous", candidates: [first],
          message: `Nothing was started. Jellyseerr couldn't say whether "${a.title}" is another title (${unlooked.message}). Ask whether they mean "${it.title}", then call again with its service_id and no ${titleArg}.` }
        return { item: { id: it.service_id, title: it.title } }
      }
    }
    // Act only when one title has the words better than any other, by more than its spelling; otherwise name the candidates and let the caller pick.
    const farFrom = (c) => Math.abs(normalizeTitle(c.title).length - normalizeTitle(a.title).length)
    const scored = library.map((c) => ({ c, how: howNamed(a.title, c.title) })).filter((x) => x.how)
    const most = Math.max(0, ...scored.map((x) => x.how))
    const best = scored.filter((x) => x.how >= most - 1)
    // Said "Dennys", Dennys (2010) counts as much as Denny's does, and the other way round.
    const alike = scored.filter(({ c }) => spelledAs(a.title, c.title, unmarked, true)), asSaid = alike.filter(({ c }) => spelledAs(a.title, c.title, spelledOut, true))
    const both = asSaid.length > 0 && asSaid.length < alike.length
    const listed = scored.filter((x) => best.includes(x) || (both && alike.includes(x))).map(({ c: { overview, ...c } }) => ranked.find((r) => r.service_id === c.service_id) ?? { ...c, match: "spacing" })
      .sort((x, y) => farFrom(x) - farFrom(y))
    const others = ranked.filter((c) => !listed.includes(c))
    const known = [...listed, ...others].slice(0, 10)
    const thenUse = `call again with its service_id and no ${titleArg}`
    if (listed.length) {
      let pick = listed.length === 1 ? listed[0] : null, otherName = false
      // "Doctor Who" is what "Doctor Who (2005)" is called, whatever else has that name.
      const itsName = pick && (pick.match === "exact" || bareTitle(pick.title) === normalizeTitle(a.title))
      // Which of several here has the words for its other name is Jellyseerr's to say, for a queue too.
      if ((checkCatalog ? !itsName : !pick) && SEERR.url && SEERR.apiKey) {
        // An unanswered look can't show that the shorter title doesn't exist.
        const { results, added, missed, unlooked } = await searchRequests(a.title, a.kind, checkCatalog ? undefined : SHORTER_SEARCH_MS).catch((e) => ({ results: [], unlooked: e }))
        const ours = results.filter((r) => r.mediaType === (a.kind === "series" ? "tv" : "movie") && r.id)
        const named = (r, title) => namesOf(r).some((n) => normalizeTitle(title) === n || (unspaced(n) && unspaced(title) === unspaced(n)))
        // The year in "Godzilla 2000" is that title's own, so a Godzilla of another year isn't it.
        const ownNumber = ours.some((r) => !added.has(r) && ["fuzzy", "prefix", "token"].includes(matchKind(a.title, r.title ?? r.name)))
        const dated = datedNames(a.title).filter((x) => !x.unsure)
        const called = ours.filter((r) => named(r, a.title) || dated.some((x) => named(r, x.title) && (releasedIn(r) === x.year || (!ownNumber && sameYear(releasedIn(r), x.year)))))
          .map((r) => ({ r, tracked: everything.find((c) => (c.tmdb_id && c.tmdb_id === r.id) || (c.tvdb_id && c.tvdb_id === r.mediaInfo?.tvdbId)) }))
          .filter((x) => !x.tracked || !isAside(x.tracked))
        const itsOther = listed.filter((c) => called.some((x) => x.tracked?.service_id === c.service_id))
        const elsewhere = called.filter((x) => (x.tracked ? !listed.some((c) => c.service_id === x.tracked.service_id) : checkCatalog)) // only a title that is here can be downloading
          .map(({ r, tracked }) => {
            if (tracked) { const { overview, ...c } = tracked; return { ...c, match: "other_name" } }
            return { kind: a.kind, title: r.title ?? r.name, year: releasedIn(r) || null, tmdb_id: r.id, not_in_library: true }
          })
        if (elsewhere.length) return { result: "ambiguous", candidates: [listed[0], ...elsewhere, ...listed.slice(1), ...others.filter((c) => !elsewhere.some((e) => e.service_id === c.service_id))].slice(0, 10),
          message: checkCatalog ? `Nothing was started. Ask which title they mean; if it is in the library, ${thenUse}, or use media_request if it is not.` : `Ask which title they mean, then ${thenUse}.` }
        if (pick && (missed || unlooked)) return { result: "ambiguous", candidates: known,
          message: `Nothing was started. Jellyseerr couldn't say whether "${a.title}" is a title of its own (${(unlooked ?? missed).message}). Ask whether they mean "${pick.title}", then ${thenUse}.` }
        // Two that are both called that stay two, and a title nothing here could be matched to may be the other one.
        if (most <= HAS_WORDS && !missed && !unlooked && itsOther.length === 1 && called.every((x) => x.tracked)) [pick, otherName] = [itsOther[0], true]
      }
      if (!pick) return { result: "ambiguous", candidates: known,
        message: `${checkCatalog ? "Nothing was started. " : ""}More than one title here has those words. Ask which they mean, then ${thenUse}.` }
      // Words that fit only once they are spaced another way can be another title: "Together" is not To Get Her Home.
      if (!otherName && most === HAS_WORDS && !["prefix", "token"].includes(pick.match)) return { result: "ambiguous", candidates: known, message: `${checkCatalog ? "Nothing was started. " : ""}Ask whether they mean "${pick.title}", then ${thenUse}.` }
      return { item: { id: pick.service_id, title: pick.title } }
    }
    if (!ranked.length) {
      const lookup = (await lookupCandidates(a.title, a.kind)).filter((c) => !c.in_library).map((c) => ({ ...c, not_in_library: true }))
      return { result: "not_found", candidates: lookup }
    }
    candidates = ranked
  } else candidates = []
  return { result: candidates.length ? "ambiguous" : "not_found", candidates: candidates.slice(0, 10) }
}

const QUEUE_PAGE_SIZE = 200
const QUEUE_MAX_PAGES = 20

// The item's queue rows, or every row without a serviceId. Filtered server-side (seriesIds/movieIds) and paged,
// so a long queue cannot hide a row; the client-side filter stays as the backstop.
async function itemQueue(kind, serviceId) {
  const idKey = kind === "series" ? "seriesId" : "movieId"
  const filter = serviceId === undefined ? {} : kind === "series" ? { seriesIds: serviceId, includeSeries: true } : { movieIds: serviceId }
  const rows = []
  for (let page = 1; page <= QUEUE_MAX_PAGES; page++) {
    const q = await arrFor(kind)("/queue", { query: { ...filter, page, pageSize: QUEUE_PAGE_SIZE } })
    const records = q?.records ?? []
    rows.push(...records)
    if (!records.length || !(Number(q?.totalRecords) > page * QUEUE_PAGE_SIZE)) break
  }
  return serviceId === undefined ? rows : rows.filter((r) => r[idKey] === serviceId)
}

function queueReport(rows, kind = "series") {
  const now = Date.now()
  return rows.map((r) => {
    const c = classifyStall(r, now, peekProgress(progressKey(r, kind), r.sizeleft ?? 0, now))
    return { queue_id: r.id ?? null, title: r.title ?? null, status: r.status ?? null,
             size_left_bytes: r.sizeleft ?? 0, stalled: Boolean(c?.confirmed), ...(c ? { stall_kind: c.kind } : {}) }
  })
}

// ------------------------------------------------------------ tool: media_queue

const QUEUE_VIEW_MAX_ROWS = 100

// One queue row as the owner's torrent or usenet client reports it through Sonarr/Radarr.
export function queueRowView(r, nowMs, previous) {
  const c = classifyStall(r, nowMs, previous)
  return {
    queue_id: r.id ?? null, title: r.title ?? null, status: r.status ?? null,
    tracked_download_state: r.trackedDownloadState ?? null, tracked_download_status: r.trackedDownloadStatus ?? null,
    percent: pct(r), timeleft: r.timeleft ?? null, size_left_bytes: r.sizeleft ?? 0, size_bytes: r.size ?? 0,
    protocol: r.protocol ?? null, download_client: r.downloadClient ?? null, indexer: r.indexer ?? null,
    added: r.added ?? null, stalled: Boolean(c?.confirmed),
    ...(c ? { stall: { kind: c.kind, state: c.state, percent_complete: c.percent_complete, age_hours: c.age_hours, no_eta: c.no_eta, unchanged_since: c.unchanged_since,
      ...(c.confirmed ? { fix_with: r.seriesId === undefined ? "media_blocklist_stalled" : "media_fill_missing" } : {}) } } : {}),
    ...(r.errorMessage ? { error_message: String(r.errorMessage).slice(0, 300) } : {}),
  }
}

// A film or show never ships as a program or a zip. A download whose name or files end in one, or that Sonarr/Radarr flag for an
// executable, is a fake release (often malware); the household's standing rule is to clear and blocklist it on sight.
export const FAKE_RELEASE_FILE = /\.(exe|scr|bat|msi|cmd|com|vbs|ps1|lnk|zip)$/iu
const EXECUTABLE_WARNING = /executable file/iu

/** Why a queue row is a fake release, or null when it is not one. */
export function fakeReleaseReason(r, { keepArchives = false } = {}) {
  for (const name of [r.title, r.outputPath]) {
    const m = typeof name === "string" ? name.trim().match(FAKE_RELEASE_FILE) : null
    if (m && !(keepArchives && m[1].toLowerCase() === "zip")) return `its name ends in .${m[1].toLowerCase()}, a program or archive, not a video`
  }
  for (const s of r.statusMessages ?? []) {
    for (const line of [s?.title, ...(s?.messages ?? [])]) {
      if (typeof line !== "string") continue
      const m = line.trim().match(FAKE_RELEASE_FILE)
      if (m && !(keepArchives && m[1].toLowerCase() === "zip")) return `it holds ${line.trim()}, a program or archive, not a video`
      if (EXECUTABLE_WARNING.test(line)) return `${serviceName(r)} flagged it: ${line.trim()}`
    }
  }
  return null
}
const serviceName = (r) => (r.seriesId !== undefined ? "Sonarr" : "Radarr")

const refusedAsSample = (files) => files.length > 0 && files.every((f) => rejectionTexts(f).some((reason) => reason.trim().toLowerCase() === "sample"))
const saysSample = (r) => (r.statusMessages ?? []).some((m) => (m?.messages ?? []).some((line) => String(line).trim().toLowerCase() === "sample"))

// The files a sample may have beside it. Any other could be the episode itself, packed, unless all of those together are too small for one.
const BESIDE_A_SAMPLE = /\.(srt|ass|ssa|sub|idx|sup|vtt|smi|nfo|txt|jpe?g|png|gif|bmp|webp|url|html?|sfv|md5|nzb|srr)$/iu
const BESIDE_MAX_BYTES = 50 * 1024 * 1024
const EPISODE_MIN_BYTES = 5 * 1024 * 1024
const FOLDERS_MAX = 20

/**
 * Whether a finished download holds more than the videos Sonarr listed, harmless extras and files of a known fake kind, such as an
 * episode still packed in .rar files. Null when that can't be told: Sonarr answers for a folder it can't open as if it were empty,
 * so an empty one counts as unread, and each listed video has to be seen there.
 */
async function holdsMore(outputPath, videos, kind = "series") {
  if (!outputPath) return null
  const unseen = new Set(videos.map((v) => v.path))
  if (unseen.size === 1 && unseen.has(outputPath)) return false
  let bytes = 0, others = 0, unread = false
  const folders = [outputPath]
  for (let i = 0; i < folders.length; i += 1) {
    if (i === FOLDERS_MAX) return null
    const inside = await arrFor(kind)("/filesystem", { query: { path: `${folders[i].replace(/\/+$/u, "")}/`, includeFiles: true } })
    const directories = inside?.directories ?? [], files = inside?.files ?? []
    if (!directories.length && !files.length) unread = true
    folders.push(...directories.map((d) => d.path))
    for (const file of files) {
      const name = file.name ?? file.path
      if (unseen.delete(file.path) || (kind === "series" && FAKE_RELEASE_FILE.test(name))) continue
      if (BESIDE_A_SAMPLE.test(name)) bytes += Number(file.size)
      else if (kind === "movie") return true
      else others += Number(file.size)
    }
  }
  if (!(bytes <= BESIDE_MAX_BYTES && others < EPISODE_MIN_BYTES)) return true
  return unread || unseen.size ? null : false
}

/**
 * Whether what a download holds has aired: "aired" when any of its episodes has, "early" when all are still to air, and otherwise
 * "unknown", with why. Also which of its episodes are on the shelf and which aren't, where that was read.
 */
async function whenAired(rows) {
  const shows = [...new Set(rows.map((r) => r.seriesId).filter(Boolean))]
  let episodes
  try { episodes = (await Promise.all(shows.map((seriesId) => sonarr("/episode", { query: { seriesId } })))).flat() } catch { return { state: "unknown", why: "whether it has aired yet couldn't be read", here: [], wanted: [] } }
  const own = rows.map((r) => (r.episodeId ? episodes.find((e) => e?.id === r.episodeId) : undefined))
  const known = [...new Set(own.filter(Boolean))]
  const shelf = { here: known.filter((e) => e.hasFile === true).map(sxe), wanted: known.filter((e) => e.hasFile !== true).map(sxe) }
  const airs = own.map((e) => Date.parse(e?.airDateUtc))
  if (airs.some((at) => at <= Date.now())) return { state: "aired", ...shelf }
  if (own.length && airs.every((at) => at > Date.now())) return { state: "early", own: known, ...shelf }
  return { state: "unknown", why: own.length && own.every(Boolean) ? "Sonarr has no air date for it, so whether it has aired yet isn't known" : "Sonarr hasn't matched it to an episode, so whether it has aired yet isn't known", ...shelf }
}

async function whenReleased(rows) {
  if (!rows.length || rows.some((r) => !r.movieId)) return "unknown"
  try {
    const movies = await Promise.all([...new Set(rows.map((r) => r.movieId))].map((id) => radarr(`/movie/${id}`)))
    const today = Date.parse(new Date().toISOString().slice(0, 10))
    const dates = movies.flatMap((m) => [m?.inCinemas, m?.digitalRelease, m?.physicalRelease]).map((date) => {
      if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}(?:T.*)?$/u.test(date)) return NaN
      const day = Date.parse(date.slice(0, 10))
      return Number.isFinite(day) && Number.isFinite(Date.parse(date)) && new Date(day).toISOString().slice(0, 10) === date.slice(0, 10) ? day : NaN
    })
    if (dates.some((day) => day <= today)) return "released"
    return dates.every((day) => day > today) ? "early" : "unknown"
  } catch { return "unknown" }
}

const shelfParts = ({ here, wanted }) => ({ ...(here.length ? { can_be_watched_now: here } : {}), ...(wanted.length ? { still_wanted: wanted } : {}) })
const shelfWords = ({ can_be_watched_now: here = [], still_wanted: wanted = [] }) => [
  here.length ? `${listed(here)} ${here.length > 1 ? "are" : "is"} already on the shelf and can be watched now.` : "", wanted.length ? `${listed(wanted)} ${wanted.length > 1 ? "stay" : "stays"} wanted.` : ""].filter(Boolean).join(" ")

/**
 * A finished download that Sonarr refused as a sample and that isn't known to have aired: `fake` says why it is one, `unsure` says
 * what couldn't be checked, and null means it is neither. `rows` are all of its queue rows. Real episodes do come out early, so it
 * is a fake only when every video in it is a sample and nothing else in it could be the episode. house-sweep.ts applies the same rule.
 */
async function unairedSample(rows, files, kind = "series") {
  const { seriesId, downloadId, outputPath } = rows[0] ?? {}
  if (!rows.every((r) => (r.sizeleft ?? 0) === 0) || !(files ? refusedAsSample(files) : rows.some(saysSample))) return null
  if (kind === "movie") {
    const released = await whenReleased(rows)
    if (released === "released") return null
    if (released === "unknown") return { unsure: "whether the film is out in cinemas, digitally or on disc isn't known" }
    try {
      const inside = downloadId ? await radarr("/manualimport", { query: { downloadId, filterExistingFiles: false } }) : []
      if (!Array.isArray(inside)) return { unsure: "what is in the download couldn't be read" }
      if (inside.length && !refusedAsSample(inside)) return null
      const more = inside.length ? await holdsMore(outputPath, inside, kind) : null
      return more === false ? { fake: "Radarr finds only a sample in it, and the film isn't released yet" }
        : { unsure: "the film isn't released yet, but the download may hold the film packed or couldn't be read" }
    } catch { return { unsure: "what is in the download couldn't be read" } }
  }
  const aired = await whenAired(rows)
  if (aired.state === "aired") return null
  if (aired.state === "unknown") return { unsure: aired.why }
  const { own } = aired
  const first = own.map((e) => e.airDateUtc.slice(0, 10)).sort()[0]
  const airs = own.length > 1 ? `none of its episodes has aired (the first airs ${first})` : `${sxe(own[0])} hasn't aired (it airs ${first})`
  try {
    const inside = files ?? (downloadId ? await previewRows(seriesId, downloadId).then(({ rows: named, others }) => [...named, ...others]) : [])
    if (inside.length && !refusedAsSample(inside)) return null
    const more = inside.length ? await holdsMore(outputPath, inside) : null
    if (more === false) return { fake: `Sonarr finds only a sample in it, and ${airs}`, ...shelfParts(aired) }
    return { unsure: `${airs}, and ${more ? "beside the sample it holds files Sonarr can't read, which may be the episode still packed" : "what else is in it couldn't be read"}` }
  } catch { return { unsure: `${airs}, and what is in it couldn't be read` } }
}

/**
 * Clears and blocklists the fake releases among rows and returns what it cleared. The app then looks for a real copy, except of an
 * episode that isn't known to have aired or a film not yet released: a search would only find another fake.
 */
export async function clearFakeReleases(kind, rows, { unread = false } = {}) {
  const sampleDownloads = new Set(kind === "movie" ? rows.filter(saysSample).map((r) => r.downloadId ?? `row-${r.id}`) : [])
  const fakes = rows.map((r) => ({ r, reason: fakeReleaseReason(r, { keepArchives: sampleDownloads.has(r.downloadId ?? `row-${r.id}`) }) })).filter((f) => f.reason)
  if (kind === "series") {
    for (const own of Map.groupBy(rows, (r) => r.downloadId ?? `row-${r.id}`).values()) {
      const named = fakes.filter((f) => own.includes(f.r))
      if (named.length) {
        const aired = await whenAired(own)
        // The rest of a pack may be in the part of the queue that couldn't be read.
        const flag = aired.state === "aired" ? {} : aired.state === "early" && !unread ? { not_aired: true } : { air_date_unknown: true }
        if (aired.state !== "aired") for (const f of named) f.noSearch = { ...flag, ...shelfParts(aired) }
        continue
      }
      const { fake, ...shelf } = (unread ? null : await unairedSample(own)) ?? {}
      if (fake) fakes.push({ r: own[0], reason: fake, noSearch: { not_aired: true, ...shelf } })
    }
  }
  if (kind === "movie" && !unread) {
    for (const own of Map.groupBy(rows, (r) => r.downloadId ?? `row-${r.id}`).values()) {
      const { fake } = (await unairedSample(own, undefined, kind)) ?? {}
      if (fake) {
        const named = fakes.filter((f) => own.includes(f.r))
        if (named.length) for (const f of named) f.noSearch = { not_released: true }
        else fakes.push({ r: own[0], reason: fake, noSearch: { not_released: true } })
      }
    }
  }
  if (!fakes.length) return { kept: rows, cleared: [], failed: [] }
  // Before the rows go: Radarr and Sonarr search again as soon as one does.
  const sameTorrent = await refuseSameTorrents(kind, "fake release check")
  const cleared = []
  const failed = []
  const seen = new Set()
  const stuck = new Set()
  const keyOf = (r) => r.downloadId ?? `row-${r.id}`
  // Rows of one season pack share a download: removing one removes it, so each download is removed once.
  for (const { r, reason, noSearch } of fakes) {
    const key = keyOf(r)
    if (seen.has(key)) continue
    seen.add(key)
    try {
      await arrFor(kind)(`/queue/${r.id}`, { method: "DELETE", query: { removeFromClient: true, blocklist: true, skipRedownload: Boolean(noSearch) } })
      cleared.push({ title: r.title ?? null, reason, ...noSearch })
      noteTurnedDown({ kind, caller: "fake release check" }, "media_queue", [r])
    } catch (error) {
      stuck.add(key)
      failed.push({ queue_id: r.id ?? null, title: r.title ?? null, reason, error: String(error?.message ?? error).slice(0, 200) })
    }
  }
  return { kept: rows.filter((r) => !seen.has(keyOf(r)) || stuck.has(keyOf(r))), cleared, failed, ...(sameTorrent ? { sameTorrent } : {}) }
}

const languageNames = (list) => [...new Set((Array.isArray(list) ? list : []).map((l) => l?.name).filter((n) => n && n !== "Unknown"))]
const LANGUAGE_NAMES = new Intl.DisplayNames(["en"], { type: "language" })
// Sonarr and Radarr give a file's audio tracks as codes in the file's order: "ita/eng".
const audioLanguages = (file) => String(file.mediaInfo?.audioLanguages ?? "").split("/").map((c) => c.trim()).filter((c) => /^[a-z]{2,3}$/i.test(c) && c !== "und").map((c) => LANGUAGE_NAMES.of(c))

// A download with nothing left to fetch that isn't on the shelf yet: Sonarr/Radarr's own reason, which episode or film it
// is, and the copy already on the shelf beside it, so nobody has to guess whether it can be watched now or which copy is
// better (2026-12-25: three of four answers missed that the episode was already there). A failed read leaves on_shelf null.
async function finishedDownloads(kind, rows) {
  const finished = rows.filter((r) => (r.size ?? 0) > 0 && (r.sizeleft ?? 0) === 0 && !["importing", "imported"].includes(r.trackedDownloadState))
  const reads = new Map()
  const read = (path, query) => {
    const key = `${path} ${JSON.stringify(query)}`
    if (!reads.has(key)) reads.set(key, arrFor(kind)(path, { query }).catch(() => null))
    return reads.get(key)
  }
  const out = new Map()
  for (const r of finished) {
    let shelf = null, name = null, original = r.series?.originalLanguage?.name ?? null
    if (kind === "series" && r.episodeId) {
      const list = await read("/episode", { seriesId: r.seriesId, seasonNumber: r.seasonNumber, includeEpisodeFile: true })
      shelf = (Array.isArray(list) ? list : []).find((e) => e.id === r.episodeId) ?? null
      if (shelf) name = `${sxe(shelf)}${shelf.title ? ` "${shelf.title}"` : ""}`
    } else if (kind === "movie" && r.movieId) {
      shelf = await read(`/movie/${r.movieId}`, {})
      name = shelf?.title ?? null
      original = shelf?.originalLanguage?.name ?? null
    }
    const file = shelf?.hasFile ? shelf.episodeFile ?? shelf.movieFile ?? {} : null
    const waiting = { languages: languageNames(r.languages), quality: r.quality?.quality?.name ?? null, size_bytes: r.size }
    const onShelf = file && { languages: languageNames(file.languages), audio_tracks: audioLanguages(file), quality: file.quality?.quality?.name ?? null,
      size_bytes: file.size ?? null, runtime_minutes: minutesOf(file.mediaInfo?.runTime) }
    const starts = onShelf?.audio_tracks[0] ?? null
    out.set(r, {
      ...(kind === "series" ? { episode: name } : { film: name }),
      import_blocked: r.trackedDownloadState === "importBlocked" || r.trackedDownloadState === "importFailed" || ["warning", "error"].includes(r.trackedDownloadStatus),
      reasons: [...new Set((r.statusMessages ?? []).flatMap((m) => m?.messages ?? []).filter(Boolean))].slice(0, 5).map((m) => String(m).slice(0, 300)),
      on_shelf: shelf ? shelf.hasFile === true : null, original_language: original, this_copy: waiting, ...(onShelf ? { shelf_copy: onShelf } : {}),
      // The shelf copy's first audio track is a dub, and this copy has the original language.
      ...(original && starts && starts !== original && waiting.languages.includes(original) ? { may_be_better: `The copy on the shelf lists ${starts} audio first and this one is ${waiting.languages.join(" and ")}; the original language is ${original}. Don't clear this one as a leftover.` } : {}),
    })
  }
  return out
}

const listed = (names) => (names.length < 3 ? names.join(" and ") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`)
const downloadKey = (r) => r.downloadId ?? `row:${r.id}`

// Sonarr has one queue row for each episode of a pack, and clearing any of them clears the whole download. So a pack is one
// entry that names each of its episodes, and it counts as on the shelf only when all of them are.
function finishedByDownload(finished) {
  const downloads = new Map()
  for (const [r, f] of finished) downloads.set(downloadKey(r), [...(downloads.get(downloadKey(r)) ?? []), { r, f }])
  return [...downloads.values()].map((rows) => {
    const { r, f } = rows[0]
    const parts = [...new Map(rows.map((x) => [x.r.episodeId ?? `row:${x.r.id}`, x.f])).values()]
    if (parts.length === 1) return { row: r, rows: rows.map((x) => x.r), entry: f }
    const inState = (state) => parts.filter((p) => p.on_shelf === state)
    const missing = inState(false).map((p) => p.episode)
    return { row: r, rows: rows.map((x) => x.r), entry: {
      episodes: parts.map((p) => ({ episode: p.episode, on_shelf: p.on_shelf, ...(p.shelf_copy ? { shelf_copy: p.shelf_copy } : {}), ...(p.may_be_better ? { may_be_better: p.may_be_better } : {}) })),
      import_blocked: parts.some((p) => p.import_blocked), reasons: [...new Set(parts.flatMap((p) => p.reasons))].slice(0, 5),
      on_shelf: missing.length ? false : inState(null).length ? null : true, not_on_shelf: missing, original_language: f.original_language,
      this_copy: f.this_copy, this_copy_is: `the whole download, ${parts.length} episodes`,
    } }
  })
}

function packSummary(f, app) {
  const names = (state) => f.episodes.filter((e) => e.on_shelf === state).map((e) => e.episode).filter(Boolean)
  const here = names(true), missing = names(false), unread = f.episodes.filter((e) => e.on_shelf === null)
  const are = (list) => (list.length === 1 ? "is" : "are")
  const dubbed = Map.groupBy(f.episodes.filter((e) => e.may_be_better), (e) => e.may_be_better)
  const better = [...dubbed].map(([why, list]) => ` For ${listed(list.map((e) => e.episode))}: ${why}`).join("")
  if (!missing.length && !unread.length) return ` ${listed(here)} are already on the shelf and can be watched now; the finished download in the queue is another copy of them that ${app} won't import.${better}`
  return ` A download of ${f.episodes.length} episodes has finished but ${app} hasn't put it on the shelf.`
    + (missing.length ? ` ${listed(missing)} ${are(missing)} in it with no other copy on the shelf, so don't clear it as a leftover.` : "")
    + (unread.length ? ` Whether ${unread.length === f.episodes.length ? "its episodes are" : `${unread.length} of its episodes ${are(unread)}`} on the shelf could not be read.` : "")
    + (here.length ? ` ${listed(here)} ${are(here)} already on the shelf and can be watched now.${better}` : "")
}

const SUMMARY_SPARES = 5

/** What to say about the downloads that finished and weren't imported, one entry for each download. */
function finishedSummary(finished) {
  // Only a plain spare is ever left out, never one that may be the only copy or the better one.
  const spare = (f) => f.on_shelf === true && !f.may_be_better && !f.episodes?.some((e) => e.may_be_better)
  let spares = 0
  const blocked = finished.filter((f) => f.import_blocked)
  const named = blocked.filter((f) => !spare(f) || ++spares <= SUMMARY_SPARES)
  return named.map((f) => {
    const what = f.episode ?? f.film ?? "A download"
    const app = "film" in f ? "Radarr" : "Sonarr"
    if (f.episodes) return packSummary(f, app)
    if (f.on_shelf === null) return ` ${what} has finished downloading but ${app} hasn't put it on the shelf; whether another copy is there could not be read.`
    if (!f.on_shelf) return ` ${what} has finished downloading but ${app} won't put it on the shelf, and no other copy is there.`
    return ` ${what} is already on the shelf and can be watched now; the finished download in the queue is another copy that ${app} won't import.${f.may_be_better ? ` ${f.may_be_better}` : ""}`
  }).join("") + (blocked.length > named.length ? ` Also finished: ${blocked.length - named.length} more, each another copy of what is already on the shelf.` : "")
}

// The finished downloads Sonarr or Radarr won't import, one for each download, with the copy on the shelf beside each.
async function blockedImports(kind, rows, nowMs) {
  const blocked = finishedByDownload(await finishedDownloads(kind, rows)).filter(({ entry }) => entry.import_blocked)
  const samples = await Promise.all(blocked.map((b) => unairedSample(b.rows, undefined, kind)))
  return blocked.map(({ row: r, entry }, i) => (
    { queue_id: r.id ?? null, download_id: r.downloadId ?? null, title: r.title ?? null, added_at: r.added ?? null,
      hours_since_added: r.added ? Math.round((nowMs - Date.parse(r.added)) / 3_600_000) : null, ...entry, ...(samples[i]?.unsure ? { may_be_fake: samples[i].unsure } : samples[i] ?? {}) }))
}

function clearedNote(cleared) {
  const quiet = cleared.filter((f) => f.not_aired || f.air_date_unknown || f.not_released)
  return "These were fake releases. Each is removed from the download client and blocklisted"
    + (quiet.length < cleared.length ? `, and Sonarr/Radarr will look for a real copy${quiet.length ? ` of any without not_aired or air_date_unknown${quiet.some((f) => f.not_released) ? " or not_released" : ""}` : ""}.` : ".")
    + (quiet.some((f) => f.not_aired) ? " One with not_aired is of an episode still to air: no search was started, and none is needed." : "")
    + (quiet.some((f) => f.air_date_unknown) ? " For one with air_date_unknown, whether it has aired isn't known, so no search was started; don't promise one." : "")
    + (quiet.some((f) => f.not_released) ? " One with not_released is a film still to come out: no search was started." : "")
    + (quiet.some((f) => f.not_aired || f.air_date_unknown) ? " can_be_watched_now names the episodes with a copy already there, and still_wanted the ones that stay wanted." : "")
    + " Tell the person in one line which title and why; no decision is needed."
}

// The Sonarr/Radarr download queue (torrent and usenet alike). Its only write is the standing fake-release rule above.
export async function mediaQueue(a) {
  if (a.kind !== "series" && a.kind !== "movie") return { result: "invalid_kind", message: "kind must be 'series' or 'movie'." }
  let rows
  let item = null
  let total = null
  let unread = false
  if ((a.service_id !== undefined && a.service_id !== null) || a.tmdb_id || a.title) {
    const found = await resolveLibraryItem(a)
    if (!found.item) return { result: found.result, kind: a.kind, candidates: found.candidates, ...(found.message ? { message: found.message } : {}) }
    item = found.item
    rows = await itemQueue(a.kind, item.id)
  } else {
    rows = []
    const client = arrFor(a.kind)
    for (let page = 1; page <= QUEUE_MAX_PAGES; page++) {
      let q
      try {
        q = await client("/queue", { query: { page, pageSize: QUEUE_PAGE_SIZE, ...(a.kind === "series" ? { includeSeries: true } : {}) } })
      } catch (error) {
        if (page === 1) throw error
        unread = true // the pages already read still answer
        break
      }
      const records = q?.records ?? []
      rows.push(...records)
      if (Number.isFinite(Number(q?.totalRecords))) total = Number(q.totalRecords)
      if (!records.length || !(Number(q?.totalRecords) > page * QUEUE_PAGE_SIZE)) break
      unread = page === QUEUE_MAX_PAGES
    }
  }
  const earlier = await refuseEarlierTurnedDown(a.kind)
  const fakes = await clearFakeReleases(a.kind, rows, { unread })
  const sameTorrent = earlier?.turned_on_for ? earlier : fakes.sameTorrent ?? earlier
  rows = fakes.kept
  total = Math.max((total ?? 0) - fakes.cleared.length, rows.length)
  const now = Date.now()
  // Looking records the sighting in the local progress memory (never in Sonarr/Radarr), so this call can confirm a stall too.
  const visible = rows.slice(0, QUEUE_VIEW_MAX_ROWS)
  // Every row, not only the ones shown: a pack's other episodes, or a whole blocked download, may be past the last one.
  const finished = await finishedDownloads(a.kind, rows)
  const downloads = finishedByDownload(finished)
  for (const { rows: own, entry } of downloads) {
    if (!entry.episodes) continue
    // The names go on the first row only: repeated on every row, a long season's answer grows past what the agent is given.
    for (const r of own) finished.set(r, { ...finished.get(r), whole_download: { episodes: entry.episodes.length, on_shelf: entry.on_shelf,
      ...(r === own[0] ? { not_on_shelf: entry.not_on_shelf } : { not_on_shelf_count: entry.not_on_shelf.length, named_on_queue_id: own[0].id }),
      note: "This row is one episode of a bigger download. Clearing it clears the whole download." } })
  }
  const shown = visible.map((r) => ({ ...queueRowView(r, now, observeProgress(progressKey(r, a.kind), r, now)), ...(finished.has(r) ? { finished: finished.get(r) } : {}) }))
  return {
    kind: a.kind, ...(item ? { service_id: item.id, title: item.title } : {}),
    count: total, shown: shown.length, ...(total > shown.length ? { truncated: true } : {}), queue: shown,
    ...(fakes.cleared.length ? { cleared_fakes: fakes.cleared, cleared_note: clearedNote(fakes.cleared) } : {}),
    ...(fakes.failed.length ? { fakes_not_cleared: fakes.failed } : {}),
    ...(sameTorrent ? { same_torrent_setting: sameTorrent } : {}),
    summary: !total ? "Nothing for this is in the Sonarr/Radarr queue."
      : `${total} queue row${total === 1 ? "" : "s"}${total > shown.length ? ` (showing ${shown.length})` : ""}; ${shown.filter((r) => r.stalled).length} stalled${shown.some((r) => r.stall?.state === "suspected") ? `, ${shown.filter((r) => r.stall?.state === "suspected").length} suspected (no ETA, to be confirmed by a check 30 minutes later)` : ""}.${finishedSummary(downloads.map((d) => d.entry))}${unread ? " The rest of the queue could not be read, so a download may hold more than is named here; don't clear one as a leftover on this answer." : ""}`,
    note: "Sonarr/Radarr don't report seeders or peers. A row stuck at the same percent with no timeleft is the stall signal; for a release's seeder count use media_indexer_search.",
  }
}

function seriesNotMonitored(series, regular) {
  return series.monitored === false || (regular.length > 0 && regular.every((e) => e.monitored === false))
}

function seriesNotOutYet(series, regular, now = Date.now()) {
  if (seriesNotMonitored(series, regular)) return null
  const airDate = (e) => [e.airDateUtc, e.airDate].find((d) => typeof d === "string" && Number.isFinite(Date.parse(d)))
  const airTime = (e) => Date.parse(airDate(e))
  const missing = regular.filter((e) => e.monitored !== false && !e.hasFile)
  if (missing.some((e) => airTime(e) <= now)) return null
  const future = missing.length > 0 && missing.every((e) => airTime(e) > now)
  const upcoming = series.status === "upcoming" && !regular.some((e) => e.hasFile || airTime(e) <= now)
  if (!future && !upcoming) return null
  const dates = missing.filter((e) => airTime(e) > now).map((e) => airDate(e).slice(0, 10)).sort()
  const first = dates[0] ?? (upcoming && typeof series.firstAired === "string" ? series.firstAired.slice(0, 10) : null)
  const started = regular.some((e) => e.hasFile || airTime(e) <= now)
  return { air_date: first,
           message: `${started ? "The missing wanted episodes haven't aired yet" : "The show hasn't aired yet"}${first ? `; ${started ? "the next airs" : "it starts"} on ${first}` : ", and Sonarr has no air date for it"}. No search is needed. It stays wanted, and Sonarr grabs the episodes when they air.` }
}

// Radarr skips Minimum Availability for API searches; Sonarr searches must wait for wanted episodes to air too.
async function notOutYet(kind, serviceId, unreadable, { andMonitor = false } = {}) {
  if (kind === "series") {
    const read = await Promise.all([sonarr(`/series/${serviceId}`), seriesEpisodes(serviceId)]).catch(unreadable)
    return read ? seriesNotOutYet(andMonitor ? { ...read[0], monitored: true } : read[0], read[1].filter((e) => e.seasonNumber > 0)) : null
  }
  if (kind !== "movie") return null
  const m = await radarr(`/movie/${serviceId}`).catch(unreadable ?? (() => null))
  if (m?.isAvailable !== false) return null
  const day = (d) => (typeof d === "string" ? d.slice(0, 10) : null)
  const digital = day(m.digitalRelease)
  return { in_cinemas: day(m.inCinemas), digital_release: digital,
           message: `It is not out on digital yet${digital ? ` (digital release ${digital})` : ""}, so anything offered now is a fake or a cinema recording. It stays wanted, and Radarr grabs it when it is out.` }
}

// A listing often doesn't say which torrent it is, and the apps then compare only its name with their blocklist. This setting, off by
// default, has them compare the torrent too, except for a copy somebody picks from their own search. A copy pushed to Radarr is compared.
// Prowlarr writes its own value over the apps' at each sync, so it is set there as well.
const SAME_TORRENT = "rejectBlocklistedTorrentHashesWhileGrabbing"
const SAME_TORRENT_SYNCED = "syncRejectBlocklistedTorrentHashesWhileGrabbing"

/**
 * Has Radarr or Sonarr refuse a blocklisted torrent under any name. Never throws. Null when there was nothing to change; else what changed,
 * failed, or was left alone: once it has been turned on for an indexer and is off again, somebody wants it off.
 */
async function refuseSameTorrents(kind, caller) {
  const app = kind === "series" ? "Sonarr" : "Radarr"
  const isOff = (field) => (x) => x.fields?.some((f) => f.name === field && f.value !== true)
  const turnOn = (call, path, x, field) => call(`${path}/${x.id}`, { method: "PUT", query: { forceSave: true }, body: { ...x, fields: x.fields.map((f) => (f.name === field ? { ...f, value: true } : f)) } })
  const failed = []
  const attempt = async (name, fn) => { try { await fn(); return true } catch (e) { failed.push({ name, error: e.message }); return false } }
  let indexers = [], leftOff = [], able = [], done
  if (!await attempt(app, async () => {
    done = new Set(auditLines().filter((l) => l?.action === "same_torrents_setting_on" && l.kind === kind).flatMap((l) => l.indexer_ids ?? []))
    const rows = await arrFor(kind)("/indexer")
    if (!Array.isArray(rows)) throw new Error("its answer wasn't a list of indexers")
    able = rows.filter((x) => x.fields?.some((f) => f.name === SAME_TORRENT))
    indexers = able.filter(isOff(SAME_TORRENT))
    leftOff = indexers.filter((x) => done.has(x.id))
  })) return { not_set: failed }
  if (leftOff.length) return { left_off_for: leftOff.map((x) => x.name), note: `Somebody turned "Reject Blocklisted Torrent Hashes While Grabbing" off in ${app}, so it was left off. ${app} may fetch a turned-down torrent again under another name.` }
  // With the app's own part on, Prowlarr's can still be missing from an earlier try.
  if (!indexers.length && (!able.length || able.some((x) => done.has(x.id)))) return null
  let synced = 0
  // Prowlarr names the indexers it syncs like this. Without its address its part can't be set, so one found off again may be its doing.
  const ownOnly = !PROWLARR.url && !able.some((x) => /\(Prowlarr\)$/u.test(x.name ?? ""))
  if (!PROWLARR.url && !ownOnly && !indexers.length) { // still on: nothing to say, but a later sync can turn it off
    earlierAgainAt.set(kind, Date.now() + EARLIER_AGAIN_MS)
    return null
  }
  const kept = ownOnly || await attempt("Prowlarr", async () => {
    if (!PROWLARR.url) throw new Error(`Prowlarr isn't connected here, and its next sync can turn this off again in ${app}. It is turned on again at a later look.`)
    for (const x of (await prowlarr("/applications")).filter((y) => y.implementation === app).filter(isOff(SAME_TORRENT_SYNCED))) {
      await turnOn(prowlarr, "/applications", x, SAME_TORRENT_SYNCED)
      synced += 1
    }
  })
  if (!indexers.length && !synced && !failed.length) return null
  const set = indexers.length || !synced || !kept ? [] : [{ name: "Prowlarr" }]
  for (const x of indexers) if (await attempt(x.name, () => turnOn(arrFor(kind), "/indexer", x, SAME_TORRENT))) set.push(x)
  // Without Prowlarr's part a sync can turn it off again, so the indexers aren't noted as done and the next call looks again.
  if (set.length) auditChange({ kind, caller }, "media_blocklist", { action: "same_torrents_setting_on", indexers: set.map((x) => x.name), indexer_ids: !kept ? [] : indexers.length ? set.map((x) => x.id) : able.map((x) => x.id), setting: SAME_TORRENT, before: false, after: true })
  return { ...(set.length ? { turned_on_for: set.map((x) => x.name), note: `"Reject Blocklisted Torrent Hashes While Grabbing" is now on in ${app}, so it doesn't fetch a turned-down torrent by itself under another name.` } : {}), ...(failed.length ? { not_set: failed } : {}) }
}

/** The same, once for each app, for copies turned down before the Butler did this. What couldn't be set is tried again after a while. */
const earlierAgainAt = new Map()
const EARLIER_AGAIN_MS = 30 * 60_000
async function refuseEarlierTurnedDown(kind) {
  if (Date.now() < (earlierAgainAt.get(kind) ?? 0) || !turnedDownDownloads().size) return null
  earlierAgainAt.set(kind, Infinity)
  const out = await refuseSameTorrents(kind, "earlier turned-down copies")
  if (out?.not_set) earlierAgainAt.set(kind, Date.now() + EARLIER_AGAIN_MS)
  return out
}

async function runSearch(kind, serviceId) {
  const { command: c, left_out } = kind === "series" ? await searchByNumber(serviceId) : { command: await radarr("/command", { method: "POST", body: { name: "MoviesSearch", movieIds: [serviceId] } }) }
  return { command: c === null && left_out ? null : { id: c?.id ?? null, name: c?.name ?? (kind === "series" ? "SeriesSearch" : "MoviesSearch"), status: c?.status ?? null }, left_out }
}

export async function mediaSearchNow(a) {
  if (a.kind !== "series" && a.kind !== "movie") return { result: "invalid_kind", message: "kind must be 'series' or 'movie'." }
  const found = await resolveLibraryItem(a, { checkCatalog: true })
  if (!found.item) return { result: found.result, kind: a.kind, candidates: found.candidates, ...(found.message ? { message: found.message } : {}) }
  const { item } = found
  let early
  if (a.kind === "series") {
    const [series, episodes] = await Promise.all([sonarr(`/series/${item.id}`), seriesEpisodes(item.id)])
    const regular = episodes.filter((e) => e.seasonNumber > 0)
    if (seriesNotMonitored(series, regular)) return { result: "not_monitored", kind: a.kind, service_id: item.id, title: item.title,
      summary: "No search was started. Nothing is wanted in Sonarr: the show or all its regular episodes are not monitored. Monitoring is unchanged." }
    early = seriesNotOutYet(series, regular)
  } else early = await notOutYet(a.kind, item.id)
  const tooBig = a.kind === "movie" && !early ? await filmOverLimit(item.id) : null
  const sameTorrent = early || tooBig ? null : await refuseEarlierTurnedDown(a.kind)
  const { command, left_out } = early || tooBig ? { command: null } : await runSearch(a.kind, item.id)
  const queue = queueReport(await itemQueue(a.kind, item.id), a.kind)
  if (early) {
    const { message, ...dates } = early
    return { result: "not_out_yet", kind: a.kind, service_id: item.id, title: item.title, ...dates, queue, summary: `No search was started for ${item.title}. ${message}` }
  }
  if (tooBig) return { result: "only_over_size_limit", kind: a.kind, service_id: item.id, title: item.title, only_over_size_limit: tooBig, queue, summary: `Nothing was taken for ${item.title}. ${tooBig.message}` }
  const rows = queue.length
  const summary = `${a.kind === "series" ? "Sonarr" : "Radarr"} started a search for ${item.title}; ${rows === 0 ? "nothing is downloading for it yet" : `${rows} download${rows === 1 ? " is" : "s are"} in its queue`}.`
  return { result: command ? "search_started" : "not_searched_by_number", kind: a.kind, service_id: item.id, title: item.title, command, queue, ...(left_out ? { not_searched: left_out } : {}), ...(sameTorrent ? { same_torrent_setting: sameTorrent } : {}), summary: !left_out ? summary : command ? `${summary} ${left_out.message}` : left_out.message }
}

// Whether a download may be removed unasked: never started past the stall window, or measured moving under 1 MB in
// 30 minutes. Age alone is not enough (a 75.9% pack can finish when a seeder returns); the measure beats a flickering ETA.
const hasEta = (row) => row.timeleft !== undefined && row.timeleft !== null && row.timeleft !== "00:00:00"
export function removalVerdict(row, nowMs, previous) {
  const left = row.sizeleft ?? 0
  if ((row.size ?? 0) > 0 && left >= row.size) return isStalledRow(row, nowMs) ? "dead" : "not_started_yet"
  if (row.status === "failed" || (left > 0 && isActive(row) && stuckFor30(previous, left, nowMs))) return "dead"
  return hasEta(row) ? "still_downloading" : "stall_unconfirmed"
}

export async function mediaBlocklistStalled(a) {
  if (a.kind !== "series" && a.kind !== "movie") return { result: "invalid_kind", message: "kind must be 'series' or 'movie'." }
  if (a.service_id === undefined || a.service_id === null) return { result: "service_id_required" }
  const serviceId = Number(a.service_id)
  const rows = await itemQueue(a.kind, serviceId)
  const now = Date.now()
  let targets
  if (Array.isArray(a.queue_ids) && a.queue_ids.length) {
    const own = new Set(rows.map((r) => r.id))
    const foreign = a.queue_ids.filter((id) => !own.has(id))
    if (foreign.length) return { result: "queue_id_not_for_item", foreign_queue_ids: foreign, queue: queueReport(rows, a.kind) }
    targets = rows.filter((r) => a.queue_ids.includes(r.id))
  } else {
    // Candidates only: removalVerdict below confirms a partial against the progress memory.
    targets = rows.filter((r) => stallReason(r, now, peekProgress(progressKey(r, a.kind), r.sizeleft ?? 0, now)) !== null)
  }
  // A season pack is many queue rows sharing one downloadId; deleting one removes
  // the download for all, so delete once per download.
  const seen = new Set()
  targets = targets.filter((r) => {
    const key = r.downloadId ? `d:${r.downloadId}` : `q:${r.id}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  // Unasked, only a confirmed-dead download goes (2026-10-05: the only copy, a 75.9% pack, went on "yes please get them").
  // Anyone in the household or a family-trust agent may say to clear one (2026-12-19: such an agent's go-ahead was refused).
  const goAhead = typeof a.go_ahead === "string" ? a.go_ahead.trim() : ""
  if (goAhead && !(Array.isArray(a.queue_ids) && a.queue_ids.length)) {
    return { result: "go_ahead_needs_queue_ids", message: "go_ahead removes only the downloads it names: call again with their queue_ids.", queue: queueReport(rows, a.kind) }
  }
  const kept = []
  if (!goAhead) {
    targets = targets.filter((r) => {
      const verdict = removalVerdict(r, now, observeProgress(progressKey(r, a.kind), r, now))
      if (verdict === "dead") return true
      kept.push({ queue_id: r.id, title: r.title ?? null, percent: pct(r), reason: verdict })
      return false
    })
  }
  if (!targets.length && kept.length) {
    return { result: "kept_downloads", kept, queue: queueReport(rows, a.kind),
             message: "Nothing removed: these downloads are not confirmed dead, and removing one deletes its progress. A partial download is dead once it moves under 1 MB in 30 minutes, so call again 30 minutes after the first call to confirm. If someone already told you to clear it (the owner, family, or a family-trust agent), call again with its queue_ids and go_ahead set to their words; 'get them' is not a go-ahead to remove. For missing episodes call media_fill_missing instead: it replaces a stalled download only when a seeded alternative exists." }
  }
  if (!targets.length) return { result: "nothing_to_blocklist", queue: queueReport(rows, a.kind),
                                message: rows.length ? "Nothing removed: no download here looks stalled. To check one, call again with its queue_ids; to clear one someone told you to clear, add go_ahead with their words." : "Nothing removed: nothing for this is in the queue.",
                                on_shelf: "A copy already on the shelf that is fake or bad is removed with media_blocklist action reject_file." }
  // A dry run returns the plan: no DELETE, no blocklist entry, no new search.
  if (a.dry_run === true) {
    return { result: "dry_run", would_remove: targets.map((r) => ({ queue_id: r.id, title: r.title ?? null, percent: pct(r) })), would_search_again: a.research !== false,
             ...(kept.length ? { kept } : {}), ...(goAhead ? { go_ahead: goAhead } : {}), queue: queueReport(rows, a.kind) }
  }
  const removed = []
  const failed = []
  for (const row of targets) {
    try {
      await arrFor(a.kind)(`/queue/${row.id}`, { method: "DELETE", query: { removeFromClient: true, blocklist: true, skipRedownload: true } })
      removed.push(row.id)
    } catch (e) {
      // 404: the row went away (finished or removed with its pack); not a failure to retry.
      if (/_http_404$/.test(e.code ?? "")) removed.push(row.id)
      else failed.push({ queue_id: row.id, error: e.message })
    }
  }
  // Nobody waits for an extra, which is cleared without a new search, and what someone told him to clear is settled.
  if (!goAhead && a.research !== false) for (const row of targets) if (removed.includes(row.id)) noteCleared(a.kind, serviceId, row, rows, now)
  const noted = goAhead && removed.length ? noteTurnedDown(a, "media_blocklist_stalled", targets.filter((r) => removed.includes(r.id)), { go_ahead: goAhead }) : {}
  const sameTorrent = removed.length ? await refuseSameTorrents(a.kind, a.caller) : null
  const early = a.research === false ? null : await notOutYet(a.kind, serviceId)
  const { command, left_out } = a.research === false || early ? { command: null } : await runSearch(a.kind, serviceId)
  return { ...noted, ...(sameTorrent ? { same_torrent_setting: sameTorrent } : {}), result: failed.length ? "partly_removed" : "removed", removed, ...(failed.length ? { failed } : {}), ...(kept.length ? { kept } : {}), ...(goAhead ? { removed_on_go_ahead: goAhead } : {}), command, ...(left_out ? { not_searched: left_out } : {}), ...(early ? { not_out_yet: early } : {}),
           summary: `Removed and blocklisted ${removed.length} download${removed.length === 1 ? "" : "s"}; monitoring is unchanged. ${command ? `A new search started: check media_queue in a few minutes for the new grab, or none if no release is left.${left_out ? ` ${left_out.message}` : ""}` : left_out ? left_out.message : early ? `No new search was started. ${early.message}` : "No new search was started (research false)."}`,
           queue: queueReport(await itemQueue(a.kind, serviceId), a.kind) }
}

// ------------------------------- tools: episodes / releases / blocklist / import

// When an automatic search finds nothing, the Butler works the release by hand:
// list the episodes, read what the indexers offer and how Sonarr parsed it, grab
// the right one with an explicit episode mapping, and map downloaded files by title.
// All scoped to series/movies already in the library; nothing here adds one.

const kindOk = (a) => a.kind === "series" || a.kind === "movie"
const invalidKind = () => ({ result: "invalid_kind", message: "kind must be 'series' or 'movie'." })
const idKeyOf = (kind) => (kind === "series" ? "seriesId" : "movieId")
const code2 = (n) => String(n).padStart(2, "0")
const sxe = (e) => `S${code2(e.seasonNumber)}E${code2(e.episodeNumber)}`

async function seriesEpisodes(seriesId, seasonNumber) {
  const list = await sonarr("/episode", { query: { seriesId, seasonNumber } })
  return Array.isArray(list) ? list : []
}

export async function mediaEpisodes(a) {
  if (a.service_id === undefined || a.service_id === null) return { result: "service_id_required" }
  const seriesId = Number(a.service_id)
  const eps = await seriesEpisodes(seriesId, a.season_number)
  return {
    series_id: seriesId,
    season_number: a.season_number ?? null,
    count: eps.length,
    episodes: eps.map((e) => ({ episode_id: e.id, code: sxe(e), season: e.seasonNumber, episode: e.episodeNumber, title: e.title ?? null,
                                air_date: e.airDate ?? null, has_file: Boolean(e.hasFile), monitored: Boolean(e.monitored),
                                // Release names follow scene (often streaming) numbering; Sonarr's own mapping, when it has one.
                                scene_code: Number.isInteger(e.sceneSeasonNumber) && Number.isInteger(e.sceneEpisodeNumber)
                                  ? `S${String(e.sceneSeasonNumber).padStart(2, "0")}E${String(e.sceneEpisodeNumber).padStart(2, "0")}` : null })),
  }
}

// Season and episode monitoring: what Sonarr searches for on its own. A season's flag lives on the series;
// its episodes carry their own flags, so both are set to match. `andShow` turns the show on too: without that Sonarr leaves out episodes still to air.
export async function mediaMonitor(a, { andShow = false } = {}) {
  if (a.service_id === undefined || a.service_id === null) return { result: "service_id_required" }
  const seasons = Array.isArray(a.season_numbers) ? a.season_numbers.map(Number) : []
  const picked = Array.isArray(a.episode_ids) ? a.episode_ids.map(Number) : []
  if (!seasons.length && !picked.length) return { result: "seasons_or_episodes_required" }
  if (typeof a.monitored !== "boolean") return { result: "monitored_required" }
  const seriesId = Number(a.service_id)
  const episodeIds = [...picked]
  if (seasons.length) {
    const series = await sonarr(`/series/${seriesId}`)
    const has = (series.seasons ?? []).map((x) => x.seasonNumber)
    const unknown = seasons.filter((n) => !has.includes(n))
    if (unknown.length) return { result: "unknown_season", series_id: seriesId, seasons: unknown, has }
    await sonarr(`/series/${seriesId}`, { method: "PUT", body: { ...series, ...(andShow ? { monitored: true } : {}), seasons: series.seasons.map((x) => seasons.includes(x.seasonNumber) ? { ...x, monitored: a.monitored } : x) } })
    for (const e of await seriesEpisodes(seriesId)) if (seasons.includes(e.seasonNumber) && !episodeIds.includes(e.id)) episodeIds.push(e.id)
  }
  if (episodeIds.length) await sonarr("/episode/monitor", { method: "PUT", body: { episodeIds, monitored: a.monitored } })
  const searched = [], notSearched = []
  const search = async (what, name) => {
    const { command, left_out } = await searchByNumber(seriesId, what)
    if (command || !left_out) searched.push(name)
    if (left_out) notSearched.push(left_out)
  }
  if (a.search && a.monitored) {
    for (const seasonNumber of seasons) await search({ seasonNumber }, `season ${seasonNumber}`)
    if (picked.length) await search({ episodeIds: picked }, `episodes ${picked.join(", ")}`)
  }
  return { result: "monitoring_changed", series_id: seriesId, monitored: a.monitored, seasons, episode_ids: episodeIds, searched, ...(notSearched.length ? { not_searched: notSearched } : {}) }
}

const WATCH_STATES = ["all", "played", "in_progress"]
const jellyfin = (path, opts = {}) => req(JELLYFIN.url, path, { key: JELLYFIN.apiKey, header: "X-Emby-Token", ...opts })

// One Jellyfin user's watched and half-watched items, newest first.
export async function mediaWatchHistory(a) {
  if (!JELLYFIN.url || !JELLYFIN.apiKey) return { result: "jellyfin_not_configured", fix: `Add { "jellyfin": { "url", "apiKey" } } to ${CRED_PATH}, with a Jellyfin API key made for the Butler.` }
  const state = a.state ?? "all"
  if (!WATCH_STATES.includes(state)) return { result: "bad_state", states: WATCH_STATES }
  const users = (await jellyfin("/Users", { timeoutMs: JELLYFIN_HISTORY_MS })) ?? []
  const names = users.map((u) => u.Name)
  if (!a.user) return { result: "user_required", users: names }
  const wanted = String(a.user).toLowerCase()
  const user = users.find((u) => u.Id === a.user || String(u.Name).toLowerCase() === wanted)
  if (!user) return { result: "unknown_user", users: names }
  const filters = state === "all" ? ["IsResumable", "IsPlayed"] : [state === "played" ? "IsPlayed" : "IsResumable"]
  const pages = await Promise.all(filters.map((Filters) => jellyfin(`/Users/${user.Id}/Items`, { timeoutMs: JELLYFIN_HISTORY_MS, query: {
    Filters, Recursive: true, IncludeItemTypes: "Episode,Movie", Fields: "UserData", SortBy: "DatePlayed", SortOrder: "Descending", Limit: 500 } })))
  const title = a.title ? normalizeTitle(String(a.title)) : null
  const items = pages.flatMap((page) => page?.Items ?? [])
    .filter((i) => !title || [i.Name, i.SeriesName].some((n) => n && normalizeTitle(n).includes(title)))
    .map((i) => {
      const d = i.UserData ?? {}
      const episode = i.Type === "Episode"
      return { kind: episode ? "episode" : "movie", title: i.Name, series: i.SeriesName ?? null,
               code: episode && Number.isInteger(i.ParentIndexNumber) && Number.isInteger(i.IndexNumber) ? sxe({ seasonNumber: i.ParentIndexNumber, episodeNumber: i.IndexNumber }) : null,
               played: Boolean(d.Played), percent: d.Played ? 100 : Math.round(d.PlayedPercentage ?? 0), play_count: d.PlayCount ?? 0, last_played: d.LastPlayedDate ?? null }
    })
    .sort((x, y) => String(y.last_played ?? "").localeCompare(String(x.last_played ?? "")))
    .slice(0, Number(a.limit) > 0 ? Number(a.limit) : 50)
  return { result: "watch_history", user: user.Name, count: items.length, items }
}

// Free-text search across every Prowlarr indexer: discovery only, it grabs nothing.
// Sonarr's own search only asks for the season/episode codes it expects; this finds
// what exists under any name (another numbering, a "Season 2 (2020)" pack, an episode title).
export async function mediaIndexerSearch(a) {
  const query = typeof a.query === "string" ? a.query.trim() : ""
  if (!query) return { result: "query_required" }
  const raw = await prowlarr("/search", { query: { query, type: "search", limit: 100 }, timeoutMs: SEARCH_TIMEOUT_MS })
  const limit = Math.min(Math.max(Number(a.limit) || 25, 1), 50)
  const rows = (Array.isArray(raw) ? raw : [])
    .map((r) => ({ guid: r.guid ?? null, indexer_id: r.indexerId ?? null, indexer: r.indexer ?? null, title: r.title ?? null, size_bytes: r.size ?? null, seeders: r.seeders ?? null,
                   age_days: r.age ?? null, protocol: r.protocol ?? null }))
    .sort((x, y) => (y.seeders ?? -1) - (x.seeders ?? -1))
  // The link holds Prowlarr's key, so it stays here.
  const links = new Map((Array.isArray(raw) ? raw : []).map((r) => [r.guid, { link: r.downloadUrl ?? r.magnetUrl ?? null, published: r.publishDate ?? null, listing: listingOf(r) }]))
  for (const r of rows.slice(0, limit)) if (r.guid) cacheRelease(`indexer:${r.guid}`, { ...r, ...links.get(r.guid) })
  return { query, count: rows.length, releases: rows.slice(0, limit),
           note: "Nothing was grabbed. A film: media_release_grab with the guid, indexer_id and movie_id (Radarr's id). A book: media_release_grab with kind book, the guid, indexer_id, and the book's own title and author. A show: run media_release_search for it so Sonarr knows the release, then media_release_grab with an explicit episode mapping." }
}

// The last search's compact rows, keyed by kind + guid, so a grab can check what Sonarr parsed.
// Sonarr/Radarr forget a search's releases after about 30 minutes; expire ours a little sooner.
const releaseCache = new Map()
const RELEASE_CACHE_TTL_MS = 25 * 60_000
const RELEASE_CACHE_MAX = 500
const MAX_EPISODE_SEARCHES = 6

// What says which torrent a listing is. The links can hold a key, so this goes no further than the cache.
const listingOf = (r) => r && { guid: r.guid, protocol: r.protocol, infoHash: r.infoHash, magnetUrl: r.magnetUrl, downloadUrl: r.downloadUrl }

function cacheRelease(key, row, nowMs = Date.now()) {
  for (const [k, v] of releaseCache) if (nowMs - v.at > RELEASE_CACHE_TTL_MS) releaseCache.delete(k)
  releaseCache.delete(key)
  releaseCache.set(key, { ...row, at: nowMs })
  while (releaseCache.size > RELEASE_CACHE_MAX) releaseCache.delete(releaseCache.keys().next().value)
}

function releaseRow(kind, r) {
  const rejections = rejectionTexts(r)
  const row = {
    guid: r.guid, indexer_id: r.indexerId ?? null, indexer: r.indexer ?? null, title: r.title ?? null, size_bytes: r.size ?? null,
    seeders: r.seeders ?? null, age_days: r.age ?? null, quality: r.quality?.quality?.name ?? null, protocol: r.protocol ?? null,
    languages: languageNames(r.languages), rejected: Boolean(r.rejected), rejections, blocklisted: rejections.some((x) => /blocklist/i.test(x)),
  }
  if (kind === "series") {
    return { ...row, full_season: Boolean(r.fullSeason), parsed_season: r.seasonNumber ?? null, parsed_episodes: r.episodeNumbers ?? [],
             mapped_episodes: (r.mappedEpisodeInfo ?? []).map((e) => ({ episode_id: e.id ?? null, code: sxe(e), title: e.title ?? null })),
             mapped_series_id: r.mappedSeriesId ?? null }
  }
  return { ...row, mapped_movie_id: r.mappedMovieId ?? null }
}

// The size limit's custom format carries its limit in its name, so the apps' own rejection text says it.
const SIZE_LIMIT_NAME = /^Size limit (\d+)p: ([\d.]+) GB$/
const sizeGb = (bytes) => Number(((bytes ?? 0) / 1e9).toFixed(1))

// The limits in force for one title, with what each takes off a release's score on the title's profile.
async function sizeLimits(kind, serviceId) {
  const formats = (await arrFor(kind)("/customformat")).filter((f) => SIZE_LIMIT_NAME.test(f.name))
  if (!formats.length) return []
  const profile = await getProfile(kind, (await getItem(kind, serviceId))?.qualityProfileId)
  return formats.map((f) => {
    const [, resolution, maxGb] = SIZE_LIMIT_NAME.exec(f.name)
    return { resolution: Number(resolution), max_gb: Number(maxGb), score: profile?.formatItems.find((x) => x.format === f.id)?.score ?? 0, min: profile?.minFormatScore ?? 0 }
  })
}
const limitFor = (release, limits) => limits.find((l) => l.resolution === release.quality?.quality?.resolution)

// Over the limit per film or episode. A pack whose episodes are not known can't be weighed, so it is not held back.
function overLimit(release, limits, episodes = release.mappedEpisodeInfo?.length ?? 0) {
  const limit = limitFor(release, limits)
  return Boolean(limit) && !(release.fullSeason && !episodes) && release.size > limit.max_gb * 1e9 * Math.max(1, episodes)
}

// Whether a rejection is about size and nothing else: other formats the release matches are fine if its score would do without the limit's.
function isAboutSize(text, limit) {
  if (/is larger than maximum allowed/i.test(text)) return true
  const score = Number(/^Custom Formats .*Size limit \d+p: .* have score (-?\d+) below/i.exec(text)?.[1] ?? NaN)
  return Boolean(limit) && score - limit.score >= limit.min
}

// Set when no copy is accepted and at least one is turned down for nothing but its size.
function onlyOverLimit(rows) {
  const tooBig = rows.filter((r) => r.over_size_limit && r.about_size).sort((x, y) => x.size_bytes - y.size_bytes)
  if (!tooBig.length || rows.some((r) => !r.rejected || (r.about_size && !r.over_size_limit))) return null
  const [least] = tooBig
  return { copies: tooBig.length, smallest: { title: least.title, size_gb: sizeGb(least.size_bytes), seeders: least.seeders, guid: least.guid, indexer_id: least.indexer_id },
           message: `Every copy that would do was turned down for its size. The smallest is ${sizeGb(least.size_bytes)} GB. Taking it anyway is the asker's choice: media_release_grab gets it after a media_release_search.` }
}

// Radarr's own search says nothing when it takes nothing, so while a limit is set a film's copies are looked at first.
async function filmOverLimit(movieId) {
  try {
    if (!(await sizeLimits("movie", movieId)).length) return null
    return (await mediaReleaseSearch({ kind: "movie", service_id: movieId })).only_over_size_limit ?? null
  } catch { return null /* the plain search still runs */ }
}

export async function mediaReleaseSearch(a) {
  if (!kindOk(a)) return invalidKind()
  if (a.service_id === undefined || a.service_id === null) return { result: "service_id_required" }
  const serviceId = Number(a.service_id)
  const early = a.kind === "movie" ? await notOutYet(a.kind, serviceId) : null
  let raw = []
  if (a.kind === "movie") {
    raw = await radarr("/release", { query: { movieId: serviceId }, timeoutMs: SEARCH_TIMEOUT_MS })
  } else if (Array.isArray(a.episode_ids) && a.episode_ids.length) {
    // Sonarr searches one episode per call.
    if (a.episode_ids.length > MAX_EPISODE_SEARCHES) return { result: "too_many_episode_ids", max: MAX_EPISODE_SEARCHES, message: "Search the season instead, or fewer episodes at a time." }
    for (const id of a.episode_ids) raw.push(...await sonarr("/release", { query: { episodeId: id }, timeoutMs: SEARCH_TIMEOUT_MS }))
  } else if (a.season_number !== undefined && a.season_number !== null) {
    raw = await sonarr("/release", { query: { seriesId: serviceId, seasonNumber: a.season_number }, timeoutMs: SEARCH_TIMEOUT_MS })
  } else return { result: "season_number_or_episode_ids_required" }
  const seen = new Set()
  const unique = (Array.isArray(raw) ? raw : []).filter((r) => (seen.has(r.guid) ? false : seen.add(r.guid)))
  // Sonarr's override grab needs the release's own quality and languages objects back.
  const rawByGuid = new Map(unique.map((r) => [r.guid, r]))
  const [limits, original] = await Promise.all([sizeLimits(a.kind, serviceId).catch(() => []), getItem(a.kind, serviceId).then((t) => originalLanguage(a.kind, t), () => null)])
  let rows = unique.map((r) => ({ ...releaseRow(a.kind, r), ...(overLimit(r, limits) ? { over_size_limit: true } : {}) }))
  const total = rows.length
  const tooBig = onlyOverLimit(rows.map((row) => ({ ...row, about_size: row.rejections.length > 0 && row.rejections.every((x) => isAboutSize(x, limitFor(rawByGuid.get(row.guid), limits))) })))
  if (a.query) {
    const q = String(a.query).toLowerCase()
    rows = rows.filter((r) => (r.title ?? "").toLowerCase().includes(q))
  }
  rows.sort((x, y) => Number(y.seeders ?? 0) - Number(x.seeders ?? 0))
  const limit = Math.min(Math.max(Number(a.limit) || 40, 1), 100)
  for (const r of rows) {
    const source = rawByGuid.get(r.guid)
    cacheRelease(`${a.kind}:${r.guid}`, { ...r, service_id: serviceId, season_number: a.season_number ?? null, original_language: original,
      quality_raw: source?.quality ?? null, languages_raw: source?.languages ?? null, listing: listingOf(source) })
  }
  const undated = a.kind === "movie" && !rows.some((r) => r.mapped_movie_id === serviceId) && await getItem("movie", serviceId).then((film) => film?.year === 0, () => false)
  return { kind: a.kind, service_id: serviceId, ...(undated ? { no_year: "Radarr has no year for this film, so it never looks for it by name and can't tell that a copy is this film. Look with media_indexer_search, then take the right copy with media_release_grab and movie_id." } : {}),
    ...(early ? { not_out_yet: early } : {}), ...(tooBig ? { only_over_size_limit: tooBig } : {}), original_language: original, total_found: total, matched: rows.length, releases: rows.slice(0, limit) }
}

// Sonarr and Radarr answer a grab with the request they were sent (ReleaseController, `return release`), so the answer says
// nothing about the download. What they really took is in the history, under the release's guid, before that answer returns;
// the queue row follows about five seconds later (DownloadMonitoringService). Read in Sonarr 4.0.16.2944, Radarr 6.0.4.10291.
export const GRAB_LOOK = { forMs: 12_000, everyMs: 1_500 }

async function grabRecords(kind, serviceId) {
  const rows = await (kind === "series" ? sonarr("/history/series", { query: { seriesId: serviceId } }) : radarr("/history/movie", { query: { movieId: serviceId } }))
  return (Array.isArray(rows) ? rows : []).filter((h) => h.eventType === "grabbed")
}

/** The history ids of an item's grabs so far, so a grab that follows can be told from an older one of the same release. Null when unreadable. */
const grabsSoFar = (kind, serviceId) => grabRecords(kind, serviceId).then((rows) => new Set(rows.map((h) => h.id)), () => null)

/** The download id a grab got, or null while the history doesn't show it. */
async function grabbedAs(kind, serviceId, guid, before) {
  if (before === null) return null
  const rows = await grabRecords(kind, serviceId).catch(() => [])
  return rows.find((h) => h.data?.guid === guid && !before.has(h.id))?.downloadId ?? null
}

/** Finds what a grab became: its download id and queue rows. Looks for a few seconds, and leaves out what it didn't see. */
async function findGrab(kind, serviceId, guid, before) {
  const until = Date.now() + GRAB_LOOK.forMs
  let id = null
  for (;;) {
    id ??= await grabbedAs(kind, serviceId, guid, before)
    const rows = id === null ? [] : (await itemQueue(kind, serviceId).catch(() => [])).filter((r) => String(r.downloadId ?? "").toUpperCase() === id.toUpperCase())
    if (rows.length > 0) return { download_id: id, queue_id: rows[0].id, ...(rows.length > 1 ? { queue_ids: rows.map((r) => r.id) } : {}) }
    if (before === null || Date.now() + GRAB_LOOK.everyMs > until) break
    await new Promise((r) => setTimeout(r, GRAB_LOOK.everyMs))
  }
  const app = kind === "series" ? "Sonarr" : "Radarr"
  return id === null ? { not_shown_yet: `${app} accepted it, and it isn't in the history or the queue yet. media_queue for this title shows it once it is there.` }
    : { download_id: id, not_shown_yet: `${app} took it, and its queue doesn't show it yet. media_queue for this title does within a minute.` }
}

const YEARS = /(?<![\p{L}\p{N}])(?:19|20)\d\d(?![\p{L}\p{N}])/gu

/** The first year in a copy's name that isn't a number in the film's own title ("Wonder Woman 1984"), which a copy can give in two languages, and the name without the title and any year. */
function readFilmCopy(name, title) {
  const words = String(title).match(/[\p{L}\p{N}]+/gu) ?? []
  const own = words.length ? new RegExp(`(?<![\\p{L}\\p{N}])${words.join("[^\\p{L}\\p{N}]+")}(?![\\p{L}\\p{N}])`, "iu").exec(name) : null
  const others = own ? `${name.slice(0, own.index)} ${name.slice(own.index + own[0].length)}` : name
  const rest = others.replace(YEARS, " ").replace(/_/gu, " ").replace(/[([][\s.,]*[)\]]/gu, " ").replace(/([([])[\s,]+/gu, "$1").replace(/[.\s]*\s[.\s]*/gu, " ").replace(/^[\s.,)\]-]+/u, "").trim()
  return { year: Number(others.match(YEARS)?.find((y) => !words.includes(y))) || null, rest }
}

/**
 * The name to give Radarr for a film it has no year for. It reads no name without a year, and "[x]" is the one it reads as "no year"; a number
 * in the title that looks like a year would be read first, so that is split, and Radarr drops the space again. A German or TrueFrench name is
 * the exception: Radarr takes all before that word as the title, so the word comes straight after it.
 */
function undatedName(title, rest) {
  const split = String(title).replace(/(?<!\d)(1[89]|20)(\d\d)(?!\d)/gu, "$1 $2")
  const language = /(?<![\p{L}\p{N}])(?:German|TrueFrench)[\p{L}\p{N}]*/iu.exec(rest)
  return language ? `${split} ${language[0]} ${rest.slice(0, language.index)}${rest.slice(language.index + language[0].length).replace(/^[\s.]+/u, "")}` : `${split} [x] ${rest}`
}

/** Whether a queue row is a copy an app is keeping for later, with no download yet. */
const isPending = (row) => !row.downloadId && /^(?:delay|downloadClientUnavailable|fallback)$/iu.test(row.status ?? "")
const whyPending = (row) => (/^delay$/iu.test(row.status) ? "Its delay profile waits for a better copy first." : /^fallback$/iu.test(row.status) ? "It is kept in case a better copy fails." : "Its download client can't be reached.")

/** Whether Radarr is keeping a copy it was handed for later: it turned it down for now, or approved it while its download client can't be reached. */
async function isHeld(answer, film, title) {
  if (!answer?.approved) return answer?.temporarilyRejected === true
  const rows = await itemQueue("movie", film.id).catch(() => [])
  return rows.some((r) => r.title === title && isPending(r))
}

/**
 * Runs `push` with the film monitored and open to any copy, as a copy picked by hand is in Radarr's own screen, then puts both settings
 * back, unless Radarr is holding the copy: it would drop it again with them back. Radarr judges a pushed copy like one it found alone, and a film with no dates never counts as out.
 */
async function asPicked(film, push, held) {
  const pushed = async () => { const said = await push(), answer = Array.isArray(said) ? said[0] : said; return { answer, held: await held(answer) } }
  if (film.monitored !== false && film.isAvailable !== false) return pushed()
  const set = async (fields) => radarr(`/movie/${film.id}`, { method: "PUT", body: { ...(await radarr(`/movie/${film.id}`)), ...fields } })
  let said, failed
  try {
    await set({ monitored: true, minimumAvailability: "announced" })
    said = await pushed()
  } catch (error) { failed = error }
  const back = { monitored: film.monitored, minimumAvailability: film.minimumAvailability }
  if (said?.held) return { ...said, kept: { settings_changed: { monitored: true, minimumAvailability: "announced" }, settings_before: back, settings_note: "The film keeps the changed settings, because Radarr would drop this copy without them." } }
  const kept = await set(back).then(() => null, () => ({ settings_not_put_back: back }))
  if (failed && kept) throw new Error(`${failed.message} The film's settings in Radarr also couldn't be put back to ${JSON.stringify(back)}.`)
  if (failed) throw failed
  return { ...said, ...(kept ? { kept } : {}) }
}

/** The link to hand an app for a copy, and the app's name for its indexer. Prowlarr's link has the address the Butler uses, which the app may not reach, so it gets the one the app has for that indexer. */
async function linkFor(app, found) {
  const at = `/${found.indexer_id}/`
  const own = (await app("/indexer")).map((i) => ({ name: i.name, url: String(i.fields?.find((f) => f.name === "baseUrl")?.value ?? "").replace(/\/*$/u, "/") })).find((i) => i.url.endsWith(at))
  return { link: own && found.link?.includes(`${at}download`) ? own.url + found.link.slice(found.link.indexOf(`${at}download`) + at.length) : found.link, indexer: own?.name }
}

/**
 * Hands Radarr a copy its own search doesn't show, under the film's own name: Radarr matches a copy by name and year. A `picked`
 * copy that Radarr has on its blocklist goes under an indexer name it doesn't know, because it would refuse it by the real one's setting.
 * The name differs each time: a copy blocklisted again is then not refused for having the same one, as one without a name would be.
 */
async function pushToRadarr(found, movieId, picked) {
  const film = await getItem("movie", movieId)
  if (!film) return { result: "movie_not_in_radarr", message: "Radarr has no film with that id. Nothing was grabbed." }
  const { year, rest } = readFilmCopy(found.title ?? "", film.title)
  if (film.year > 0 && year && Math.abs(film.year - year) > 1) {
    return { result: "other_year", film: film.title, film_year: film.year, release_year: year, message: `That copy is of a film from ${year}, and ${film.title} is from ${film.year}. Nothing was grabbed.` }
  }
  const title = film.year > 0 ? `${film.title} ${film.year} ${rest}` : undatedName(film.title, rest)
  const { link, indexer } = await linkFor(radarr, found)
  if (!link) return { result: "no_download_link", message: "The indexer gave no link for this copy. Nothing was grabbed." }
  const before = await grabsSoFar("movie", movieId)
  const { answer, held, kept } = await asPicked(film, () => radarr("/release/push", { method: "POST", body: { title, downloadUrl: link, protocol: found.protocol, publishDate: found.published, size: found.size_bytes, ...(picked ? { indexer: `${indexer ?? found.indexer ?? "Indexer"} (asked for ${new Date().toISOString()})` } : indexer ? { indexer } : {}) } }), (reply) => isHeld(reply, film, title))
  const about = { film: film.title, ...kept }
  if (held || !answer?.approved) {
    const why = { ...about, kind: "movie", title: found.title, reasons: answer?.approved ? ["Radarr can't reach its download client."] : rejectionTexts(answer ?? {}) }
    const listed = !picked && why.reasons.some((x) => /blocklist/iu.test(x))
    return held ? { result: "held", ...why, message: "Radarr is holding this copy, for those reasons, and may download it by itself later. Take no other copy meanwhile." }
      : { result: "rejected_by_radarr", ...why, message: `Radarr didn't take it, for those reasons. Nothing was grabbed.${listed ? ` ${ASK_FOR_IT}` : ""}` }
  }
  const seen = await findGrab("movie", movieId, `PUSH-${link}`, before)
  // Radarr says a pushed copy is approved even when fetching it then fails.
  return seen.download_id ? { result: "grabbed", ...about, ...seen }
    : { result: "not_seen", ...about, not_shown_yet: "Radarr's rules allow this copy, but no download of it has shown up, so fetching it may have failed, or Radarr has this torrent on its blocklist under another name. If media_queue for this film doesn't show it in a minute, it wasn't taken. If somebody asked for this very copy, call again then with turned_down_words set to their words, which gets past the blocklist." }
}

// Bookshelf's lookup services refuse most requests that come close together, know few self-published reprints, and often never answer a title.
// So Open Library gives ISBNs, those of the large English publishers first, and they are asked for one at a time.
const OPEN_LIBRARY = process.env.OPEN_LIBRARY_URL ?? "https://openlibrary.org"
export const BOOK_LOOK = { isbns: 3, tries: 3, againMs: 20_000, forMs: 140_000, titleMs: 30_000 }
const isbnRank = (n) => [/^9780[0-6]/u, /^9780/u, /^9781/u, /^978/u, /^/u].findIndex((known) => known.test(n))

async function isbnsOf(title, author) {
  const url = `${OPEN_LIBRARY}/search.json?${new URLSearchParams({ title: title.split(/[:(]/u)[0].trim() || title, author, sort: "editions", limit: "10", fields: "title,author_name,isbn" })}`
  const found = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(20_000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null)
  if (!found) return null
  // A longer title can be this book with its subtitle, or its workbook, so those come after the exact ones.
  const isbnsWhere = (match) => (found.docs ?? []).filter((d) => bookMatch({ title: d.title, authors: (d.author_name ?? []).join(" & ") }, title) === match && sameAuthor(author, (d.author_name ?? []).join(" & ")))
    .flatMap((d) => (d.isbn ?? []).filter((n) => /^97[89]\d{10}$/u.test(n))).sort((x, y) => isbnRank(x) - isbnRank(y))
  return [...new Set([...isbnsWhere("exact"), ...isbnsWhere("close")])].slice(0, BOOK_LOOK.isbns)
}

const asShelfBook = (b, authors) => ({ ...b, authors: b.author?.authorName ?? authors?.get(b.authorId)?.authorName ?? "" })

/** The book as Bookshelf can add it: `{ book }`, or `{ close }` with books it may be, and `silent` when a service that would know didn't answer. */
async function lookUpBook({ title, author, isbn }) {
  const close = new Map(), until = Date.now() + BOOK_LOOK.forMs
  let failed = false
  const ask = async (term, tries, longestMs) => {
    for (let n = 1; ; n += 1) {
      const rows = await bookshelf("/search", { query: { term }, timeoutMs: Math.max(1_000, Math.min(longestMs, until - Date.now())) }).catch(() => null)
      if (rows) {
        const books = (Array.isArray(rows) ? rows : []).map((r) => r.book).filter((b) => b?.author?.foreignAuthorId).map((b) => asShelfBook(b))
        for (const b of books) if (isbn || bookMatch(b, title, author) === "close") close.set(b.foreignBookId, b)
        return books.find((b) => bookMatch(b, title, author) === "exact")
      }
      if (n >= tries || Date.now() + BOOK_LOOK.againMs >= until) { failed = true; return undefined }
      await new Promise((r) => setTimeout(r, BOOK_LOOK.againMs))
    }
  }
  const isbns = isbn ? [isbn] : await isbnsOf(title, author)
  for (const n of isbns ?? []) {
    const book = Date.now() < until ? await ask(`isbn:${n}`, BOOK_LOOK.tries, BOOK_LOOK.forMs) : undefined
    if (book) return { book }
  }
  if (!isbn) {
    const book = Date.now() < until ? await ask(`${title} ${author}`, 1, BOOK_LOOK.titleMs) : undefined
    if (book) return { book }
  }
  return { ...(close.size ? { close: [...close.values()] } : {}), silent: isbns === null || failed || Date.now() >= until }
}

// A pack of an audiobook with its booklet is the audiobook.
const BOOK_FORMATS = ["EPUB", "AZW3", "MOBI", "M4B", "FLAC", "MP3", "PDF"]
const formatOf = (name) => BOOK_FORMATS.find((f) => new RegExp(`(?<![\\p{L}\\p{N}])${f}(?![\\p{L}\\p{N}])`, "iu").test(name)) ?? null

/**
 * The name to give Bookshelf for a copy. It reads "Title by Author (" before any other form and splits at the last "by", so a title with
 * brackets or a "by" of its own comes through whole. An author's own "by" gets an underscore after it, which makes it no word of its own there, and which Bookshelf drops once it has split the name.
 * Its blocklist knows a copy by this name, so the name ends in a mark of the copy's own, made from the guid its indexer gives it: a copy
 * keeps its mark for as long as its indexer keeps its guid, and another copy gets another. The mark is consonants only, as Bookshelf looks for years and formats in a name.
 */
function bookCopyName(book, name, guid) {
  const mark = createHash("sha256").update(String(guid)).digest("hex").slice(0, 8).replace(/./gu, (d) => "bcdfghjklmnpqrst"[Number.parseInt(d, 16)])
  const copy = `(${formatOf(name) ?? "x"}, copy ${mark})`
  const author = book.authors.replace(/(?<![\p{L}\p{N}\p{M}\p{Pc}])by(?: |(?![\p{L}\p{N}\p{M}\p{Pc}]))/giu, (by) => `${by.trimEnd()}_`)
  return `${book.title} by ${author} ${copy}`
}

const queuedFor = async (bookId) => ((await bookshelf("/queue", { query: { pageSize: 200 } }))?.records ?? []).filter((r) => r.bookId === bookId)
const heldBook = "Bookshelf is holding this copy, for those reasons, and may download it by itself later. Take no other copy meanwhile."
const bookNote = "Bookshelf files the book when the download is done. Call this again the same way to see how far it is."

/** Hands Bookshelf a copy of a book from media_indexer_search, adding the book first when it isn't there. */
async function grabBook(a, found) {
  if (!BOOKSHELF.url) return { result: "bookshelf_not_connected", message: "No book downloader is connected, so nothing was grabbed. If the household has Bookshelf or Readarr, the owner connects it by running the installer again with --media.", human_action_required: true }
  if (!a.title || !a.author) return { result: "title_and_author_required", message: "Pass the book's own title and author. Nothing was grabbed." }
  const isbn = a.isbn === undefined ? undefined : String(a.isbn).replace(/[\s-]/gu, "")
  if (isbn !== undefined && !/^(?:\d{13}|\d{9}[\dXx])$/u.test(isbn)) return { result: "isbn_not_valid", message: "An ISBN has 10 or 13 digits. Nothing was grabbed." }
  const [shelf, people] = await Promise.all([bookshelf("/book"), bookshelf("/author")])
  const authors = new Map(people.map((p) => [p.id, p]))
  const known = shelf.map((b) => asShelfBook(b, authors)).filter((b) => bookMatch(b, a.title, a.author) === "exact")
  let book = known.find((b) => b.statistics?.bookFileCount > 0) ?? known.find((b) => b.monitored) ?? known[0]
  const about = () => ({ kind: "book", book: book.title, author: book.authors })
  if (book?.statistics?.bookFileCount > 0) return { result: "already_there", ...about(), message: "Bookshelf already has a file of this book. Nothing was grabbed." }
  if (book) {
    const rows = await queuedFor(book.id), row = rows.find((r) => !isPending(r)) ?? rows[0]
    if (row && isPending(row)) return { result: "held", ...about(), title: row.title, reasons: [whyPending(row)], message: heldBook }
    if (row) return { result: "already_downloading", ...about(), title: row.title, status: row.status ?? null, state: row.trackedDownloadState ?? null, size_bytes: row.size ?? null, left_bytes: row.sizeleft ?? null, time_left: row.timeleft ?? null,
                      problems: (row.statusMessages ?? []).flatMap((m) => m.messages ?? []), message: "This book is already in Bookshelf's downloads. Nothing more was grabbed." }
  }
  if (!found) return { result: "search_first", ...(book ? about() : {}), message: "Run media_indexer_search first: a copy can only be grabbed from a recent search (within 25 minutes). Nothing was grabbed." }
  if (Number(a.indexer_id) !== Number(found.indexer_id)) return { result: "indexer_mismatch", expected_indexer_id: found.indexer_id }
  const { link, indexer } = await linkFor(bookshelf, found)
  if (!link) return { result: "no_download_link", message: "The indexer gave no link for this copy. Nothing was grabbed." }

  const changed = []
  if (!book) {
    const looked = await lookUpBook({ title: a.title, author: a.author, isbn })
    if (looked.close) return { result: "which_book", candidates: looked.close.slice(0, 8).map((b) => ({ title: b.title, author: b.authors, released: b.releaseDate?.slice(0, 10) ?? null })), message: `${looked.silent ? "Bookshelf found these. The services it looks books up with didn't all answer, so it may know the exact book too." : "Bookshelf knows these, and none has exactly that title and author."} If one is the book, call again with its title and author. If none is, the isbn of a well-known publisher's edition can find it. Nothing was grabbed.` }
    if (!looked.book) return { result: looked.silent ? "book_lookup_unavailable" : "book_not_found", message: `${looked.silent ? "The services Bookshelf looks books up with didn't all answer, so it isn't known whether they have this one. They refuse questions that come too fast: try again in a few minutes." : "Bookshelf found no book with that title and author. It can say so when its lookup service is failing too, so a second try in a few minutes may find it."} The isbn of a well-known publisher's edition can find it. Nothing was grabbed.` }
    const root = (await bookshelf("/rootfolder"))?.[0]
    if (!root) return { result: "no_root_folder", message: "Bookshelf has no root folder to file books in. The owner adds one in Bookshelf under Settings > Media Management. Nothing was grabbed.", human_action_required: true }
    const { authors: by, ...resource } = looked.book
    // Bookshelf asks its lookup service for all of an author's books before it answers.
    // "booksToMonitor" and no "monitor": with "none", its first look through the author's folder turns this book off again.
    book = { authors: by, ...await bookshelf("/book", { method: "POST", timeoutMs: 90_000, body: { ...resource, monitored: true, addOptions: { addType: "automatic", searchForNewBook: false },
      author: { ...resource.author, qualityProfileId: root.defaultQualityProfileId, metadataProfileId: root.defaultMetadataProfileId, rootFolderPath: root.path, monitored: true, monitorNewItems: "none", addOptions: { booksToMonitor: [resource.foreignBookId], searchForMissingBooks: false } } } }) }
    changed.push(`Added "${book.title}" to Bookshelf.`)
  } else if (!book.monitored) {
    await bookshelf("/book/monitor", { method: "PUT", body: { bookIds: [book.id], monitored: true } })
    changed.push(`Set "${book.title}" to monitored in Bookshelf.`)
  }

  // Bookshelf judges a copy it is handed by its name, and an indexer's name for a book is often one it can't read.
  const title = bookCopyName(book, found.title ?? "", a.guid)
  const grabs = async () => ((await bookshelf("/history", { query: { pageSize: 50, sortKey: "date", sortDirection: "descending", bookId: book.id } }))?.records ?? []).filter((h) => h.bookId === book.id && h.eventType === "grabbed")
  const before = new Set((await grabs()).map((h) => h.id))
  const setAuthor = async (monitored) => bookshelf(`/author/${book.authorId}`, { method: "PUT", body: { ...(await bookshelf(`/author/${book.authorId}`)), monitored } })
  const authorOff = (await bookshelf(`/author/${book.authorId}`)).monitored === false
  let answer, failed, pending
  try {
    if (authorOff) await setAuthor(true)
    const said = await bookshelf("/release/push", { method: "POST", body: { title, downloadUrl: link, protocol: found.protocol, publishDate: found.published, size: found.size_bytes, ...(indexer ? { indexer } : {}) } })
    answer = Array.isArray(said) ? said[0] : said
    // It approves a copy while its download client can't be reached, and keeps it for later.
    pending = answer?.approved ? (await queuedFor(book.id).catch(() => [])).find(isPending) : undefined
  } catch (error) { failed = error }
  const held = Boolean(pending) || (!answer?.approved && answer?.temporarilyRejected === true)
  // It drops a copy it is holding when the author isn't monitored.
  if (authorOff && held) changed.push(`Set ${book.authors} to monitored in Bookshelf, so that it keeps the copy it is holding.`)
  else if (authorOff) await setAuthor(false).catch(() => changed.push(`Set ${book.authors} to monitored in Bookshelf, and couldn't set it back.`))
  if (failed) throw new ServiceError(failed.code ?? "bookshelf_failed", `${failed.message}${changed.length ? ` Before that: ${changed.join(" ")}` : ""}`)
  const result = { ...about(), title: found.title, changed }
  if (held) return { result: "held", ...result, reasons: pending ? [whyPending(pending)] : rejectionTexts(answer), message: heldBook }
  if (!answer?.approved) {
    // For 12 hours after a grab Bookshelf refuses another copy that is no better, and its downloads list lags its grabs a little.
    if (rejectionTexts(answer ?? {}).some((reason) => /^recent grab event/iu.test(reason))) {
      // Read again, as another call may have grabbed it meanwhile.
      const at = (await grabs().catch(() => []))[0]?.date, behind = !at || Date.now() - Date.parse(at) < 120_000
      return { result: "already_grabbed", ...about(), changed, grabbed_at: at ?? null, message: `Bookshelf grabbed a copy of this book ${behind ? "not long ago, which may not be the one you asked for now. Its list of downloads can be a minute behind: call this again the same way then to see how far it is." : "within the last 12 hours, but it isn't in the downloads now, so somebody may have removed it. Until those hours are over, Bookshelf takes no other copy that is no better."} Nothing more was grabbed.` }
    }
    const wanted = authorOff ? ` The book is monitored in Bookshelf, but ${book.authors} isn't, so Bookshelf won't look for a copy by itself.` : " The book stays wanted there, so Bookshelf may find a copy by itself."
    return { result: "rejected_by_bookshelf", ...result, reasons: rejectionTexts(answer ?? {}), message: `Bookshelf didn't take this copy, for those reasons. Nothing was grabbed.${changed.length ? wanted : ""}` }
  }
  const until = Date.now() + GRAB_LOOK.forMs
  for (;;) {
    const grab = (await grabs().catch(() => [])).find((h) => !before.has(h.id))
    if (grab) return { result: "grabbed", ...result, download_id: grab.downloadId ?? null, seeders: found.seeders, waiting_for_seeders: found.seeders === 0, note: bookNote }
    if (Date.now() + GRAB_LOOK.everyMs > until) break
    await new Promise((r) => setTimeout(r, GRAB_LOOK.everyMs))
  }
  return { result: "not_seen", ...result, not_shown_yet: "Bookshelf's rules allow this copy, but no download of it has shown up, so fetching it may have failed. Call this again with the same title and author in a minute: if it doesn't say already_grabbed, already_downloading or already_there, it wasn't taken." }
}

const turnedDownWords = (title, as) => `${title ?? "This copy"} is the same torrent somebody turned down before${as && normalizeTitle(as) !== normalizeTitle(title ?? "") ? ` as ${as}` : ""}.`
const ASK_FOR_IT = "Take another copy. If somebody asks for this very one, call again with turned_down_words set to their words."

/**
 * The torrents this film's blocklist stands for, and when each that somebody turned down for this film was. A refusal ends when its
 * blocklist entry is taken off, or when somebody has picked the copy since. A push is a pick too: one that wasn't is refused anew.
 */
async function filmRefusals(movieId) {
  const blocklist = await itemBlocklist("movie", movieId), blocked = new Set(), turnedDown = new Map()
  if (!blocklist.length) return { blocked, turnedDown }
  const names = new Set(blocklist.map((x) => normalizeTitle(x.sourceTitle)))
  const when = turnedDownDownloads()
  for (const [torrent, own] of Map.groupBy((await grabRecords("movie", movieId)).filter((h) => h.downloadId), (h) => upper(h.downloadId))) {
    if (!blocklist.truncated && !own.some((h) => names.has(normalizeTitle(h.sourceTitle)))) continue
    blocked.add(torrent)
    const at = when.get(torrent)
    const picked = (h) => ["InteractiveSearch", "ReleasePush"].includes(h.data?.releaseSource ?? "InteractiveSearch")
    if (own.some((h) => eventTime(h) <= at) && !own.some((h) => eventTime(h) > at && picked(h))) turnedDown.set(torrent, at)
  }
  return { blocked, turnedDown }
}

/** The answer to a grab of a film copy whose torrent somebody turned down, or null when it wasn't, or the listing doesn't say. */
async function refusedFilmCopy(listed, movieId, turnedDown) {
  if (!turnedDown.size || !listed.listing) return null
  const torrent = await listedTorrent(listed.listing, LINK_TIMEOUT_MS, new Map())
  if (!turnedDown.has(torrent)) return null
  const as = await turnedDownName(movieId, torrent, turnedDown)
  return { result: "turned_down_before", kind: "movie", title: listed.title, turned_down_as: as, message: `${turnedDownWords(listed.title, as)} Nothing was grabbed. ${ASK_FOR_IT}` }
}

const turnedDownName = (movieId, torrent, turnedDown) => grabRecords("movie", movieId).then((rows) => rows.filter((h) => upper(h.downloadId) === torrent && eventTime(h) <= turnedDown.get(torrent))
  .sort((x, y) => eventTime(y) - eventTime(x))[0]?.sourceTitle ?? null, () => null)

/** Takes back a film grab that turned out to be a turned-down torrent, unless Radarr had fetched it once more since: then it may be on the shelf already. */
async function takeBackFilmGrab(answer, movieId, before, turnedDown) {
  const torrent = upper(answer.download_id)
  if (!turnedDown.has(torrent)) return answer
  const as = await turnedDownName(movieId, torrent, turnedDown)
  const fetchedSince = await grabRecords("movie", movieId).then((rows) => !before || rows.some((h) => before.has(h.id) && upper(h.downloadId) === torrent && eventTime(h) > turnedDown.get(torrent)), () => true)
  const about = { turned_down_as: as }, words = turnedDownWords(answer.title, as)
  if (!fetchedSince && answer.queue_id !== undefined) {
    const removed = await radarr(`/queue/${answer.queue_id}`, { method: "DELETE", query: { removeFromClient: true, blocklist: true, skipRedownload: true } }).then(() => true, () => false)
    if (removed) noteTurnedDown({ kind: "movie", caller: "film copy check" }, "media_release_grab", [{ downloadId: answer.download_id }])
    if (removed) return { result: "turned_down_before", kind: "movie", title: answer.title, ...about, message: `${words} That showed only once it was fetched, so the download was removed again. ${ASK_FOR_IT}` }
  }
  return { ...answer, ...about, turned_down_note: `${words} It is being downloaded and Radarr will put it on the shelf. Say so, and ask whether they want it; media_blocklist_stalled with its queue_ids and go_ahead removes it.` }
}

export async function mediaReleaseGrab(a) {
  const forBooks = ["title", "author", "isbn"].filter((k) => a[k] !== undefined)
  if (a.kind !== "book" && forBooks.length) return { result: `${forBooks[0]}_is_for_a_book` }
  if (a.kind !== "book" && !kindOk(a)) return invalidKind()
  if (!a.guid || a.indexer_id === undefined || a.indexer_id === null) return { result: "guid_and_indexer_id_required" }
  if (a.movie_id !== undefined && a.kind !== "movie") return { result: "movie_id_is_for_a_film" }
  const fresh = (key) => { const r = releaseCache.get(key); return r && Date.now() - r.at <= RELEASE_CACHE_TTL_MS ? r : null }
  if (a.kind === "book") return grabBook(a, fresh(`indexer:${a.guid}`))
  const asked = typeof a.turned_down_words === "string" && a.turned_down_words.trim() !== ""
  // Radarr takes any copy it is told to, so a turned-down one is caught here. For a series, media_fill_missing does that.
  const refusals = async (movieId) => (a.kind === "movie" && !asked ? filmRefusals(movieId) : { blocked: new Set(), turnedDown: new Map() })
  const searched = a.kind === "movie" ? fresh(`movie:${a.guid}`) : null
  // Radarr's search for one film can list a copy of another.
  const named = a.kind === "movie" && (!searched || a.movie_id !== undefined && Number(a.movie_id) !== Number(searched.service_id)) ? fresh(`indexer:${a.guid}`) : null
  if (named) {
    if (Number(a.indexer_id) !== Number(named.indexer_id)) return { result: "indexer_mismatch", expected_indexer_id: named.indexer_id }
    if (a.movie_id === undefined) return { result: "movie_id_required", title: named.title, message: "Pass movie_id, Radarr's id of the film this copy is of." }
    const movieId = Number(a.movie_id)
    const { blocked, turnedDown } = await refusals(movieId)
    const refused = await refusedFilmCopy(named, movieId, turnedDown)
    if (refused) return refused
    const picked = asked || blocked.size > 0 && named.listing && blocked.has(await listedTorrent(named.listing, LINK_TIMEOUT_MS, new Map()))
    const before = turnedDown.size ? await grabsSoFar("movie", movieId) : null
    const pushed = await pushToRadarr(named, movieId, picked)
    if (pushed.result !== "grabbed" && pushed.result !== "not_seen") return pushed
    return takeBackFilmGrab({ ...pushed, kind: "movie", title: named.title, seeders: named.seeders, waiting_for_seeders: named.seeders === 0 }, movieId, before, turnedDown)
  }
  const cached = releaseCache.get(`${a.kind}:${a.guid}`)
  if (!cached || Date.now() - cached.at > RELEASE_CACHE_TTL_MS) {
    return { result: "search_first", message: "Run media_release_search first; a release can only be grabbed from a recent search (within 25 minutes)." }
  }
  if (cached.indexer_id !== null && Number(a.indexer_id) !== Number(cached.indexer_id)) return { result: "indexer_mismatch", expected_indexer_id: cached.indexer_id }
  const body = { guid: a.guid, indexerId: Number(a.indexer_id) }
  const hasEpisodes = Array.isArray(a.episode_ids) && a.episode_ids.length > 0
  if (a.kind === "movie") {
    if (a.movie_id !== undefined && Number(a.movie_id) !== Number(cached.service_id)) return { result: "movie_mismatch", searched_movie_id: cached.service_id, message: "This release came from a search for another film." }
    const unmatched = cached.rejections.some((r) => /unknown movie|unable to parse/iu.test(r))
    if (cached.mapped_movie_id === null && (unmatched || a.movie_id !== undefined)) {
      if (a.movie_id === undefined) return { result: "movie_id_required", title: cached.title, message: "Radarr can't tell which film this copy is of. If it is the one searched for, pass movie_id." }
      if (!cached.quality_raw) return { result: "release_quality_unknown", message: "Radarr's search did not report this release's quality; search again." }
      Object.assign(body, { movieId: Number(a.movie_id), shouldOverride: true, quality: cached.quality_raw, languages: Array.isArray(cached.languages_raw) ? cached.languages_raw : [] })
    }
  }
  if (a.kind === "series") {
    if (!hasEpisodes) {
      // A pack Sonarr parsed as another season would be mapped to the wrong episodes.
      const target = a.season_number ?? cached.season_number
      if (cached.full_season && (target === undefined || target === null || Number(target) !== Number(cached.parsed_season))) {
        return { result: "season_pack_mismatch", parsed_season: cached.parsed_season, target_season: target ?? null, title: cached.title,
                 message: "Sonarr parsed this season pack as a different season than the target. Pass series_id and episode_ids to say which episodes it holds." }
      }
    } else {
      if (a.series_id === undefined || a.series_id === null) return { result: "series_id_required_with_episode_ids" }
      const seriesId = Number(a.series_id)
      if (seriesId !== Number(cached.service_id)) return { result: "series_mismatch", searched_series_id: cached.service_id, message: "This release came from a search for another series." }
      const own = new Set((await seriesEpisodes(seriesId)).map((e) => e.id))
      const foreign = a.episode_ids.filter((id) => !own.has(id))
      if (foreign.length) return { result: "episode_id_not_for_series", foreign_episode_ids: foreign }
      // Sonarr v4 refuses an override without quality and languages (ArgumentNullException, HTTP 500).
      if (!cached.quality_raw) return { result: "release_quality_unknown", message: "Sonarr's search did not report this release's quality; search again." }
      Object.assign(body, { seriesId, episodeIds: a.episode_ids.map(Number), shouldOverride: true,
        quality: cached.quality_raw, languages: Array.isArray(cached.languages_raw) ? cached.languages_raw : [] })
      if (a.download_client_id !== undefined && a.download_client_id !== null) body.downloadClientId = Number(a.download_client_id)
    }
  }
  const { turnedDown } = await refusals(cached.service_id)
  const refused = await refusedFilmCopy(cached, cached.service_id, turnedDown)
  if (refused) return refused
  const before = await grabsSoFar(a.kind, cached.service_id)
  await arrFor(a.kind)("/release", { method: "POST", body })
  const found = await findGrab(a.kind, cached.service_id, a.guid, before)
  const otherLanguage = releaseLanguageNote(cached.languages, cached.original_language)
  const answer = { result: found.download_id ? "grabbed" : "accepted", kind: a.kind, title: cached.title, ...found, seeders: cached.seeders, waiting_for_seeders: cached.seeders === 0,
           ...(otherLanguage ? { language_note: otherLanguage } : {}),
           ...(cached.over_size_limit ? { over_size_limit: `This copy is ${sizeGb(cached.size_bytes)} GB${cached.mapped_episodes?.length > 1 ? ` for ${cached.mapped_episodes.length} episodes` : ""}, over the size limit. It was taken because it was picked by hand; the limit still holds for everything else.${cached.full_season ? "" : ` If the shelf already has a copy of the same quality within the limit, ${a.kind === "series" ? "Sonarr" : "Radarr"} keeps that one and does not import this.`}` } : {}), request: body }
  return takeBackFilmGrab(answer, cached.service_id, before, turnedDown)
}

const BLOCKLIST_PAGE_SIZE = 100
const BLOCKLIST_MAX_PAGES = 20

async function itemBlocklist(kind, serviceId) {
  const idKey = idKeyOf(kind)
  const filter = kind === "series" ? { seriesIds: serviceId } : { movieIds: serviceId }
  const rows = []
  for (let page = 1; page <= BLOCKLIST_MAX_PAGES; page++) {
    const q = await arrFor(kind)("/blocklist", { query: { ...filter, page, pageSize: BLOCKLIST_PAGE_SIZE } })
    const records = q?.records ?? []
    rows.push(...records)
    if (!records.length || !(Number(q?.totalRecords) > page * BLOCKLIST_PAGE_SIZE)) return rows.filter((r) => r[idKey] === serviceId)
  }
  const own = rows.filter((r) => r[idKey] === serviceId)
  own.truncated = true
  return own
}

const blocklistReport = (rows) => rows.map((r) => ({ blocklist_id: r.id, title: r.sourceTitle ?? null, date: r.date ?? null, indexer: r.indexer ?? null,
  quality: r.quality?.quality?.name ?? null, episode_ids: r.episodeIds ?? [], message: r.message ?? null }))

export async function mediaBlocklist(a) {
  if (!kindOk(a)) return invalidKind()
  if (a.service_id === undefined || a.service_id === null) return { result: "service_id_required" }
  const action = a.action ?? "list"
  if (action === "reject_file") return rejectFile(a)
  if (action !== "list") return { result: "invalid_action", message: "action must be list or reject_file." }
  for (const key of ["episode_ids", "research", "owner_words"]) {
    if (a[key] !== undefined) return { result: "argument_for_reject_file", argument: key, message: `${key} is for action reject_file; action list takes kind, service_id and remove_ids.` }
  }
  const serviceId = Number(a.service_id)
  const rows = await itemBlocklist(a.kind, serviceId)
  if (!Array.isArray(a.remove_ids) || !a.remove_ids.length) {
    return { kind: a.kind, service_id: serviceId, count: rows.length, ...(rows.truncated ? { truncated: true } : {}), entries: blocklistReport(rows) }
  }
  const own = new Set(rows.map((r) => r.id))
  const foreign = a.remove_ids.filter((id) => !own.has(id))
  if (foreign.length) return { result: "blocklist_id_not_for_item", foreign_blocklist_ids: foreign, entries: blocklistReport(rows) }
  await arrFor(a.kind)("/blocklist/bulk", { method: "DELETE", body: { ids: a.remove_ids.map(Number) } })
  const left = await itemBlocklist(a.kind, serviceId)
  return { result: "removed", removed: a.remove_ids, count: left.length, entries: blocklistReport(left) }
}

// ------------------------------------------------- reject a file on the shelf

// A copy already imported that turns out fake or bad: blocklist the release it came from (the apps' history "mark as
// failed") and delete the file, keeping the item wanted. The apps search again on their own when "redownload failed" is
// on; that is switched off for the one call and put back, so a search happens only when the caller asks (research: true).

const looseTitle = (t) => String(t ?? "").toLowerCase().replace(/[^a-z0-9]+/gu, " ").trim()

/**
 * The grab that produced a file: the import event naming the file gives the download id, whose grab is the release.
 * The file id decides when the app recorded one; the path only for an event without one, because an earlier copy at
 * the same path came from a different download. Falls back to a grab with the file's scene name.
 */
export function grabForFile(history, file) {
  const rows = Array.isArray(history) ? history : []
  const imports = rows.filter((h) => h.eventType === "downloadFolderImported"
    && (h.data?.fileId !== undefined && h.data?.fileId !== null ? String(h.data.fileId) === String(file.id) : Boolean(file.path) && h.data?.importedPath === file.path))
  const downloadIds = new Set(imports.map((h) => h.downloadId).filter(Boolean))
  const grabs = rows.filter((h) => h.eventType === "grabbed" && (downloadIds.has(h.downloadId)
    || (!downloadIds.size && file.sceneName && looseTitle(h.sourceTitle) === looseTitle(file.sceneName))))
  return grabs.sort((x, y) => Date.parse(y.date ?? 0) - Date.parse(x.date ?? 0))[0] ?? null
}

const grabView = (g) => (g && { history_id: g.id, release: g.sourceTitle ?? null, indexer: g.data?.indexer ?? null, grabbed_at: g.date ?? null, download_id: g.downloadId ?? null })
const minutesOf = (runTime) => {
  const m = /^(\d+):(\d+)(?::(\d+))?$/u.exec(String(runTime ?? ""))
  if (!m) return null
  return m[3] === undefined ? Number(m[1]) : Number(m[1]) * 60 + Number(m[2])
}
const fileView = (f, episodes = []) => ({ file_id: f.id, path: f.path ?? null, size_bytes: f.size ?? null, release: f.sceneName ?? f.relativePath ?? null,
  runtime_minutes: minutesOf(f.mediaInfo?.runTime), ...(episodes.length ? { episodes: episodes.map((e) => ({ episode_id: e.id, code: sxe(e) })) } : {}) })

/**
 * What the import check on the host (reject_fake_import.sh) refuses unasked, measured on a file already here: a film under
 * 70% or an episode file under 30% of its runtime, or a film not out on digital that nobody picked by hand. As there, only
 * a downloaded file counts, and never one tagged runtime-ok. An unaired episode is no evidence: real ones come out early.
 */
function measuredFault(kind, file, grab, expected, early) {
  const plays = minutesOf(file.mediaInfo?.runTime)
  const source = grab?.data?.releaseSource
  if (grab && plays && (plays + 1) * 100 <= expected * (kind === "movie" ? 70 : 30)) return `plays ${plays} of ${expected} minutes`
  return early && source && source !== "InteractiveSearch" ? "downloaded before its digital release" : undefined
}

/** Runs fn with the app's "redownload failed" switched off and puts it back; fn must not throw. Returns what happened to the setting. */
async function withoutAutoRedownload(arr, fn) {
  const config = await arr("/config/downloadclient")
  const paused = Boolean(config?.autoRedownloadFailed)
  const put = (on) => arr(`/config/downloadclient/${config.id}`, { method: "PUT", body: { ...config, autoRedownloadFailed: on } })
  if (paused) await put(false)
  await fn()
  if (!paused) return { auto_redownload_failed: false, paused }
  const restoreError = await put(true).then(() => null, (e) => e.message)
  const after = restoreError ? null : await arr("/config/downloadclient").catch(() => null)
  return { auto_redownload_failed: true, paused, restored: after?.autoRedownloadFailed === true, ...(restoreError ? { restore_error: restoreError } : {}) }
}

async function rejectFile(a) {
  const kind = a.kind
  const serviceId = Number(a.service_id)
  const arr = arrFor(kind)
  const item = await getItem(kind, serviceId)
  if (!item) return { result: "no_such_item", kind, service_id: serviceId }
  let files
  let episodeIds = []
  if (kind === "movie") {
    if (a.episode_ids !== undefined) return { result: "episode_ids_are_for_series", message: "A movie has one file; leave episode_ids out." }
    if (!item.hasFile || !item.movieFile) return { result: "no_file_on_shelf", service_id: serviceId, title: item.title ?? null, monitored: item.monitored === true }
    files = [{ file: item.movieFile, episodes: [], expected: item.runtime }]
  } else {
    episodeIds = Array.isArray(a.episode_ids) ? [...new Set(a.episode_ids.map(Number))] : []
    if (!episodeIds.length) return { result: "episode_ids_required", message: "Name the episodes whose file is bad (episode_id from media_episodes)." }
    const all = await seriesEpisodes(serviceId)
    const own = new Map(all.map((e) => [e.id, e]))
    const foreign = episodeIds.filter((id) => !own.has(id))
    if (foreign.length) return { result: "episode_id_not_for_series", foreign_episode_ids: foreign }
    const picked = episodeIds.map((id) => own.get(id))
    const withoutFile = picked.filter((e) => !e.hasFile || !e.episodeFileId)
    if (withoutFile.length) return { result: "no_file_on_shelf", series_id: serviceId, episodes: withoutFile.map((e) => ({ episode_id: e.id, code: sxe(e) })) }
    files = []
    for (const fileId of new Set(picked.map((e) => e.episodeFileId))) files.push({ file: await sonarr(`/episodefile/${fileId}`), episodes: picked.filter((e) => e.episodeFileId === fileId),
      expected: all.filter((e) => e.episodeFileId === fileId).reduce((sum, e) => sum + (e.runtime || item.runtime || 0), 0) })
  }
  const history = await (kind === "movie" ? radarr("/history/movie", { query: { movieId: serviceId } }) : sonarr("/history/series", { query: { seriesId: serviceId } }))
  const early = kind === "movie" ? await notOutYet(kind, serviceId) : null
  const exempt = item.tags?.length ? (await arr("/tag")).some((t) => t.label === "runtime-ok" && item.tags.includes(t.id)) : false
  const plan = files.map(({ file, episodes, expected }) => {
    const grab = grabForFile(history, file)
    return { ...fileView(file, episodes), evidence: exempt ? undefined : measuredFault(kind, file, grab, expected, early), grab: grabView(grab) }
  })
  const base = { kind, service_id: serviceId, title: item.title ?? null, files: plan }
  // Every file needs its own evidence, and a guest's call only previews: taking a file off the shelf stays with the family.
  if (!ownerWordsOf(a) && (a.caller_rung === "friend" || !plan.every((f) => f.evidence))) {
    return { result: "owner_words_required", ...base, research: a.research === true,
      message: a.caller_rung === "friend" ? "Nothing was changed. Family can remove this copy." : "Nothing was changed. No measured fault shows in the file(s) above; owner_words holding the family's request removes them." }
  }

  const steps = []
  const step = async (name, fn) => {
    try { const detail = await fn(); steps.push({ step: name, ok: true, ...(detail ? { detail } : {}) }); return true } catch (e) { steps.push({ step: name, ok: false, error: e.message }); return false }
  }
  // A season pack is one grab behind several files: it is marked failed once.
  const grabIds = [...new Set(plan.map((f) => f.grab?.history_id).filter((id) => id !== undefined && id !== null))]
  let setting = null
  if (grabIds.length) {
    try {
      setting = await withoutAutoRedownload(arr, async () => {
        for (const id of grabIds) await step(`blocklist release (history ${id})`, () => arr(`/history/failed/${id}`, { method: "POST" }))
      })
    } catch (e) {
      steps.push({ step: "pause automatic re-search", ok: false, error: e.message })
    }
  }
  // A file whose release could not be blocklisted stays: deleting it would leave the item wanted with the same fake still grabbable.
  if (steps.some((x) => !x.ok)) {
    return { result: "not_rejected", ...base, steps, ...(setting ? { redownload_setting: setting } : {}), ...auditChange(a, "media_blocklist", { action: "reject_file", ...base, result: "not_rejected", steps }),
      message: "The release could not be blocklisted, so no file was deleted: without the blocklist the same copy could be grabbed again. steps says what failed; call again once it is fixed." }
  }
  const sameTorrent = grabIds.length ? await refuseSameTorrents(kind, a.caller) : null
  for (const f of plan) await step(`delete file ${f.file_id}`, () => arr(`/${kind === "movie" ? "moviefile" : "episodefile"}/${f.file_id}`, { method: "DELETE" }))
  if (kind === "movie") {
    await step("keep monitored", async () => {
      const now = await radarr(`/movie/${serviceId}`)
      if (now.monitored === true) return "already monitored"
      await radarr(`/movie/${serviceId}`, { method: "PUT", body: { ...now, monitored: true } })
      return "monitoring turned back on"
    })
  } else {
    const wereOff = files.flatMap(({ episodes }) => episodes).filter((e) => e.monitored !== true).map((e) => e.id)
    await step("keep monitored", () => sonarr("/episode/monitor", { method: "PUT", body: { episodeIds, monitored: true } })
      .then(() => (wereOff.length ? `episodes monitored; turned on for ${wereOff.join(", ")}, which were off` : "episodes monitored")))
  }
  let notSearched = null
  if (a.research === true) {
    await step("search again", async () => {
      if (early) return `not searched: ${early.message}`
      const { command: c, left_out } = kind === "movie" ? { command: await arr("/command", { method: "POST", body: { name: "MoviesSearch", movieIds: [serviceId] } }) } : await searchByNumber(serviceId, { episodeIds })
      notSearched = c ? null : left_out?.message ?? null
      return [c || !left_out ? `command ${c?.id ?? "queued"}` : "", left_out?.message].filter(Boolean).join(". ")
    })
  }

  const audited = { ...auditChange(a, "media_blocklist", { action: "reject_file", ...base, steps }), ...(sameTorrent ? { same_torrent_setting: sameTorrent } : {}) }
  // The same release may also have brought episodes that were not named; they keep their files, and the reply says so.
  const downloadIds = new Set(plan.map((f) => f.grab?.download_id).filter(Boolean))
  const alsoFromRelease = kind === "series"
    ? [...new Set((Array.isArray(history) ? history : []).filter((h) => h.eventType === "grabbed" && downloadIds.has(h.downloadId) && h.episodeId !== undefined && !episodeIds.includes(h.episodeId)).map((h) => h.episodeId))]
    : []
  // Read back what the house now says, rather than trusting the calls above. A failed read-back is reported, not thrown: the changes above happened.
  try {
    return { ...(await readBackRejection({ a, base, arr, grabIds, episodeIds, steps, setting, early, notSearched })), ...audited,
      ...(alsoFromRelease.length ? { also_from_this_release: { episode_ids: alsoFromRelease, note: "These episodes came from the same release and keep their files; name them in episode_ids to remove them too." } } : {}) }
  } catch (e) {
    return { result: "partly_rejected", ...base, steps, ...(setting ? { redownload_setting: setting } : {}), read_back_error: e.message, ...audited,
      message: "The steps above ran, but reading the result back failed; check with media_play_or_resolve and media_blocklist before telling anyone it is gone." }
  }
}

async function readBackRejection({ a, base, arr, grabIds, episodeIds, steps, setting, early, notSearched }) {
  const { kind, service_id: serviceId, files: plan } = base
  const blocklist = await itemBlocklist(kind, serviceId)
  const releases = new Set(plan.map((f) => looseTitle(f.grab?.release)).filter(Boolean))
  const queue = await arr("/queue", { query: kind === "movie" ? { movieIds: serviceId } : { seriesIds: serviceId } }).catch(() => null)
  const queueRows = (queue?.records ?? []).filter((r) => r[idKeyOf(kind)] === serviceId && (kind === "movie" || episodeIds.includes(r.episodeId)))
  let after
  if (kind === "movie") {
    const now = await radarr(`/movie/${serviceId}`)
    after = { file_on_shelf: now.hasFile === true, monitored: now.monitored === true }
  } else {
    const eps = (await seriesEpisodes(serviceId)).filter((e) => episodeIds.includes(e.id))
    after = { file_on_shelf: eps.some((e) => e.hasFile), monitored: eps.every((e) => e.monitored === true), series_monitored: (await sonarr(`/series/${serviceId}`)).monitored === true }
  }
  const blocklisted = blocklist.filter((r) => releases.has(looseTitle(r.sourceTitle)))
  const checks = {
    file_gone: !after.file_on_shelf,
    release_blocklisted: grabIds.length ? blocklisted.length > 0 : null,
    still_monitored: after.monitored,
    nothing_regrabbed: a.research === true ? null : queueRows.length === 0,
    ...(setting?.paused ? { redownload_setting_restored: setting.restored } : {}),
  }
  const ok = steps.every((x) => x.ok) && Object.values(checks).every((v) => v !== false)
  return {
    result: ok ? "rejected" : "partly_rejected", ...base, steps, checks, after,
    blocklist_entries: blocklistReport(blocklisted), queue: queueRows.map((r) => ({ title: r.title ?? null, status: r.status ?? null })),
    ...(setting ? { redownload_setting: setting } : {}),
    ...(grabIds.length ? {} : { no_grab_found: "No grab in the history produced this file (imported by hand?), so there was no release to blocklist; the file was still deleted." }),
    next_step: early && a.research === true ? `No new search was started. ${early.message}` : notSearched ? `No new search was started. ${notSearched}` : a.research === true ? "A new search was started; media_queue shows what it grabs."
      : `It stays wanted and will be grabbed when a good release appears. Pass research: true to search now.${kind === "series" && !after.series_monitored ? " The series itself is not monitored, so Sonarr will not look on its own; media_monitor can change that." : ""}`,
  }
}

// A download's files as Sonarr would import them. Asked by the download alone: given a seriesId too, Sonarr 4 ignores the
// download and lists the files already on that show's shelf (2026-12-26, v4.0.16.2944, ManualImportController). So whose
// files they are is checked here: `others` are the ones Sonarr matched to another show. A file it matched to none stays.
async function previewRows(seriesId, downloadId) {
  const list = await sonarr("/manualimport", { query: { downloadId, filterExistingFiles: false } })
  const files = (Array.isArray(list) ? list : []).filter((r) => String(r.downloadId ?? "").toUpperCase() === String(downloadId).toUpperCase())
  const isOther = (r) => Number.isInteger(r.series?.id) && r.series.id !== seriesId
  return { rows: files.filter((r) => !isOther(r)), others: files.filter(isOther) }
}

const previewReport = (rows) => rows.map((r) => ({ path: r.path, name: r.name ?? null, parsed_season: r.seasonNumber ?? null,
  mapped_episodes: (r.episodes ?? []).map((e) => ({ episode_id: e.id ?? null, code: sxe(e), title: e.title ?? null })),
  quality: r.quality?.quality?.name ?? null, rejections: rejectionTexts(r) }))

export async function mediaManualImport(a) {
  if (a.service_id === undefined || a.service_id === null) return { result: "service_id_required" }
  if (Array.isArray(a.file_ids) && a.file_ids.length) return putNumbersRight(a)
  if (!a.download_id) return { result: "download_id_required" }
  const seriesId = Number(a.service_id)
  const { rows, others } = await previewRows(seriesId, a.download_id)
  if (!rows.length && others.length) {
    const shows = [...new Map(others.map((r) => [r.series.id, { service_id: r.series.id, title: r.series.title ?? null }])).values()]
    return { result: "download_for_other_series", series_id: seriesId, download_id: a.download_id, belongs_to: shows }
  }
  if (!rows.length) {
    return { result: "no_files_in_download", series_id: seriesId, download_id: a.download_id,
             message: "Sonarr has no files for this download: it isn't in Sonarr's queue any more, or it hasn't finished. media_queue shows what is there." }
  }
  const sameDownload = (r) => String(r.downloadId ?? "").toUpperCase() === String(a.download_id).toUpperCase()
  const sample = !refusedAsSample(rows) ? null : await itemQueue("series", seriesId)
    .then((queued) => unairedSample(queued.filter(sameDownload), [...rows, ...others]), () => ({ unread: true, unsure: "Sonarr's queue couldn't be read, so whether it has aired yet isn't known" }))
  const mayBeFake = (why) => ({ result: "may_be_fake", series_id: seriesId, download_id: a.download_id, files: previewReport(rows),
    message: `Nothing was imported: ${why}. Don't offer to add it by hand. If a read failed, ask again later; otherwise somebody has to look at what is in it. If they say themselves which episode it is, send that with mode import: a sample is added only as an episode that has aired.` })
  const isFake = sample?.fake && { result: "fake_release", series_id: seriesId, download_id: a.download_id, files: previewReport(rows),
    message: `Nothing was imported: this is a fake. ${sample.fake}. media_queue for this show clears and blocklists it; don't offer to add it.` }
  // The episodes the person names decide an import below, since Sonarr may have matched the download to none or to another.
  if (sample && (sample.unread || a.mode !== "import")) return isFake || mayBeFake(`Sonarr takes every video in it for a sample, and ${sample.unsure}`)
  if (a.mode !== "import") return { mode: "preview", series_id: seriesId, download_id: a.download_id, files: previewReport(rows) }
  if (!Array.isArray(a.files) || !a.files.length || a.files.some((f) => !f || typeof f.path !== "string")) return { result: "files_required" }
  const paths = a.files.map((f) => f.path)
  if (new Set(paths).size !== paths.length) return { result: "duplicate_path" }
  const byPath = new Map(rows.map((r) => [r.path, r]))
  const unknown = a.files.filter((f) => !byPath.has(f.path)).map((f) => f.path)
  if (unknown.length) return { result: "path_not_in_preview", paths: unknown, files: previewReport(rows) }
  const asSample = a.files.filter((f) => refusedAsSample([byPath.get(f.path)]))
  let seriesEps
  try { seriesEps = await seriesEpisodes(seriesId) } catch (error) {
    if (!asSample.length) throw error
    return isFake || mayBeFake("Sonarr takes it for a sample, and whether it has aired yet couldn't be read")
  }
  const own = new Set(seriesEps.map((e) => e.id))
  const foreign = a.files.flatMap((f) => (f.episode_ids ?? []).filter((id) => !own.has(id)))
  if (foreign.length) return { result: "episode_id_not_for_series", foreign_episode_ids: foreign }
  const empty = a.files.filter((f) => !Array.isArray(f.episode_ids) || !f.episode_ids.length).map((f) => f.path)
  if (empty.length) return { result: "episode_ids_required", paths: empty }
  const targets = a.files.flatMap((f) => f.episode_ids.map(Number))
  if (new Set(targets).size !== targets.length) return { result: "episode_id_on_two_files" }
  const sampled = new Set(asSample.flatMap((f) => f.episode_ids.map(Number)))
  const early = seriesEps.filter((e) => sampled.has(e.id) && !(Date.parse(e.airDateUtc) <= Date.now()))
  if (early.length) return isFake || mayBeFake(`Sonarr takes it for a sample, and ${listed(early.map(sxe))} ${early.length > 1 ? "aren't" : "isn't"} known to have aired`)
  const files = a.files.map((f) => {
    const r = byPath.get(f.path)
    return { path: f.path, seriesId, episodeIds: f.episode_ids.map(Number), quality: r.quality, languages: r.languages, releaseGroup: r.releaseGroup ?? "",
             indexerFlags: r.indexerFlags ?? 0, releaseType: r.releaseType ?? "unknown", downloadId: a.download_id }
  })
  // Episodes that already had a file: Sonarr treats these imports as replacements, which is family-only (spec R12). The harness
  // guard stamps caller_rung; a call with no stamp (run outside the harness) is treated as family, as before.
  const replacing = seriesEps.filter((e) => e.hasFile && targets.includes(e.id)).map((e) => ({ episode_id: e.id, code: sxe(e) }))
  if (a.caller_rung === "friend" && replacing.length) return { result: "family_only", tool: "media_manual_import", argument: "files", replacing }
  const c = await sonarr("/command", { method: "POST", body: { name: "ManualImport", files, importMode: "auto" } })
  return { mode: "import", imported: a.files.map((f) => ({ path: f.path, episode_ids: f.episode_ids })), ...(replacing.length ? { replacing } : {}), command: { id: c?.id ?? null, name: c?.name ?? "ManualImport", status: c?.status ?? null } }
}

// ------------------------------------------------------- tool: fill missing
//
// The whole "get the missing episodes" job as one deterministic pass, so a long
// request no longer depends on the model chaining a dozen calls correctly
// (2026-10-03: The Kite Show took an owner hint, a wrong pack, an invented
// parameter and the step cap). Each call re-reads Sonarr, so it is safe to call
// again: in-flight grabs are never repeated, and once nothing is missing it says
// stop. Release names follow streaming numbering, so a release is matched to
// episodes only on evidence: an episode title, a season plus the air year, or a
// Sonarr parse whose own numbering agrees with the episode's TVDB or scene code.

const FILL_MAX_GRABS = 3
// One call runs up to FILL_MAX_PASSES passes inside FILL_BUDGET_MS; with the action grace that stays inside the 240 s tool timeout.
const FILL_BUDGET_MS = 180_000
const FILL_MAX_PASSES = 3
// A later pass starts only with at least this much of the budget left.
const FILL_MIN_PASS_MS = 20_000
const FILL_RECENT_GRAB_MS = 15 * 60_000
const FILL_EVIDENCE_ROWS = 5
// Under 1 MB in 30 minutes is stalled, not slow (2026-12-19: Wally trickled 16 KB in 45 minutes with 2.7 GB to go).
const FILL_STALL_CONFIRM_MS = 30 * 60_000
const STALL_FLOOR_BYTES = 1024 * 1024
const barelyMoved = (previous, left) => Boolean(previous) && left <= previous.sizeleft && previous.sizeleft - left < STALL_FLOOR_BYTES
const stuckFor30 = (previous, left, nowMs) => barelyMoved(previous, left) && nowMs - previous.at >= FILL_STALL_CONFIRM_MS
const isActive = (row) => row.status === "downloading" || row.status === "warning"

// Years in a release name, ignoring resolutions such as 1920x1080 and 2160p.
const yearsIn = (title) => new Set((String(title ?? "").match(/(?<![0-9x])(?:19|20)[0-9]{2}(?![0-9px])/gi) ?? []).map(Number))
const airYear = (e) => (e.airDate ? Number(String(e.airDate).slice(0, 4)) : null)
const hasWord = (haystack, needle) => needle.length > 0 && ` ${haystack} `.includes(` ${needle} `)
const rejectionTexts = (r) => (Array.isArray(r.rejections) ? r.rejections.map((x) => (typeof x === "string" ? x : x?.reason ?? String(x))) : [])
// "Doctor Why (2005)" and "The Office (US)" are named without the suffix in most releases.
export const seriesBaseTitle = (title) => normalizeTitle(String(title ?? "").replace(/\s*\((?:19|20)[0-9]{2}\)\s*$/, "").replace(/\s*\((?:us|uk|au|nz|ca)\)\s*$/i, ""))

// An episode title is evidence only when it is distinctive enough not to appear by chance:
// several words, or one long word that is not a generic release term.
const GENERIC_TITLE_WORDS = new Set(["special", "specials", "episode", "finale", "premiere", "extended", "complete", "unknown", "untitled", "trailer", "preview", "bonus"])
// Numbers written out, as digits: "week sixteen" and "week 16" are one title. Takes and returns a normalized title.
const UNITS = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"]
const TENS = ["twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"]
const ROMAN = ["i", "ii", "iii", "iv", "v", "vi", "vii", "viii", "ix", "x"]
const WRITTEN_NUMBER = new RegExp(`\\b(?:(${TENS.join("|")})(?: (${UNITS.slice(0, 9).join("|")}))?|(${UNITS.join("|")}))\\b`, "g")
const PART_ROMAN = new RegExp(`\\b(part|pt) (${ROMAN.join("|")})\\b`, "g")
const inDigits = (norm) => norm
  .replace(PART_ROMAN, (_, part, n) => `${part} ${ROMAN.indexOf(n) + 1}`)
  .replace(WRITTEN_NUMBER, (_, ten, one, unit) => String(ten ? (TENS.indexOf(ten) + 2) * 10 + UNITS.indexOf(one) + 1 : UNITS.indexOf(unit) + 1))
// "Week 3", "Part Two": a counter, not a name. Every season can have one, and another season may spell it differently.
const COUNTER_TITLE = /^(?:week|day|night|part|episode|chapter|round|game|hour|audition|auditions) [0-9]+$/
const distinctiveTitle = (t) => (t.includes(" ") ? t.length >= 6 && !COUNTER_TITLE.test(inDigits(t)) : t.length >= 7 && !GENERIC_TITLE_WORDS.has(t) && !/^[0-9]+$/.test(t))
function episodeTitleIn(releaseNorm, episode) {
  const t = normalizeTitle(episode.title)
  return distinctiveTitle(t) && hasWord(releaseNorm, t)
}

// A title split into its words, run together ("Semi-Finals" is "Semifinals"), and its counters.
function titleParts(title) {
  const counters = []
  const words = inDigits(normalizeTitle(title)).replace(/\b(?:(?:part|pt) )?([0-9]+)\b/g, (_, n) => { counters.push(Number(n)); return "" }).replace(/ /g, "")
  return { words, counters: counters.join(",") }
}
// Lists and releases also write "Live Finale (2)" as "Live Finale", so a title without a counter may mean one that has it.
const mayMean = (title, other) => title.words === other.words && (title.counters === other.counters || !title.counters)
// The share of letter pairs two words have in common, from 0 to 1 (Dice).
function likeness(a, b) {
  const pairs = (w) => Array.from({ length: Math.max(0, w.length - 1) }, (_, i) => w.slice(i, i + 2))
  const left = pairs(b)
  const total = pairs(a).length + left.length
  const common = pairs(a).filter((p) => { const i = left.indexOf(p); if (i >= 0) left.splice(i, 1); return i >= 0 }).length
  return total ? (2 * common) / total : 0
}
// 0.75 is a judgement (2026-12-25): it takes "Gray Kites" for "Grey Kites" and keeps "Kite Wedding" from "Kite Weekend".
// When two titles are this close, the numbering decides, so a wrong call costs a title match, never a wrong season.
const nearTitles = (a, b) => (a.counters === b.counters || !a.counters || !b.counters) && (a.words === b.words || likeness(a.words, b.words) >= 0.75)

// The episodes of a series a name identifies by title. `episodes` is the whole series: a title two episodes share
// (2026-12-23: a season 28 release was grabbed for season 29 because both had a "Week 3") says nothing about which one
// it is, and neither does a title that is only part of another episode's longer title found in the same name.
// `numbered` is the episodes the name's own numbering points at. A title beats wrong numbering, unless the numbered
// episode's title is nearly the same (then it is that episode, spelled another way), differs only in its counter in
// another season, or is a bare counter such as "Week 3", which cannot contradict any name.
function episodesTitledIn(nameNorm, episodes, numbered) {
  const found = episodes.filter((e) => episodeTitleIn(nameNorm, e))
  if (!found.length) return []
  const parts = new Map(episodes.map((e) => [e, titleParts(e.title)]))
  const titles = found.map((e) => normalizeTitle(e.title))
  return found.filter((e, i) => episodes.every((other) => other === e || !mayMean(parts.get(e), parts.get(other)))
    && numbered.every((other) => other === e || !(COUNTER_TITLE.test(inDigits(normalizeTitle(other.title))) || nearTitles(parts.get(e), parts.get(other))
      || (other.seasonNumber !== e.seasonNumber && parts.get(other).words === parts.get(e).words)))
    && titles.every((t, j) => i === j || !hasWord(t, titles[i])))
}
// Every episode number a name carries: S01E03, S01.E03, S01E02E03, S01E02-E03 and 1x03, but not 1920x1080.
const codesIn = (name) => [
  ...[...String(name).matchAll(/(?<![a-z0-9])S0*([0-9]{1,2})((?:[\s._-]*E[0-9]{1,3})+)(?![0-9])/gi)].flatMap((m) => [...m[2].matchAll(/[0-9]+/g)].map((n) => [m[1], n[0]])),
  ...[...String(name).matchAll(/(?<![a-z0-9])([0-9]{1,2})x([0-9]{2,3})(?![a-z0-9])/gi)].map((m) => [m[1], m[2]]),
].map(([season, episode]) => `S${code2(Number(season))}E${code2(Number(episode))}`)

// Season named in a release title: "Season 2", "Temporada 2", "S02" (not "S02E01").
export function seasonInTitle(title) {
  const s = String(title ?? "")
  const word = s.match(/\b(?:season|temporada|saison|staffel)\s*0*([0-9]{1,2})\b/i)
  if (word) return Number(word[1])
  const code = s.match(/\bS0*([0-9]{1,2})(?![0-9]|\s*E[0-9])\b/i)
  return code ? Number(code[1]) : null
}

// Sonarr's mapping is trusted only when the numbering in the name is the episode's own or scene code.
function parseAgrees(release, episode) {
  const season = release.seasonNumber
  const numbers = Array.isArray(release.episodeNumbers) ? release.episodeNumbers : []
  const codes = [[episode.seasonNumber, episode.episodeNumber], [episode.sceneSeasonNumber, episode.sceneEpisodeNumber]]
  return codes.some(([s, e]) => Number.isInteger(s) && s === season && (numbers.length ? numbers.includes(e) : Boolean(release.fullSeason)))
}

// Which wanted episodes one release really holds, and on what evidence; or why it is unusable.
// A blocklisted or over-limit release is still rejected, but says which wanted episodes it would
// hold, so it can be offered to the owner.
export function matchReleaseToEpisodes(release, ctx) {
  const rejections = rejectionTexts(release)
  const limits = ctx.limits ?? []
  const limit = limitFor(release, limits)
  const { holds, ...m } = matchUnblocked(release, ctx, rejections.filter((x) => !/blocklist/i.test(x) && !(limit && isAboutSize(x, limit))))
  const tooBig = !m.reject && overLimit(release, limits, holds)
  const reject = rejections.some((x) => /blocklist/i.test(x)) ? "blocklisted" : tooBig ? "over_size_limit" : null
  if (!reject || m.reject === "other_series") return m
  return { reject, ...(m.episode_ids ? { would_match: { episode_ids: m.episode_ids, basis: m.basis, ...(tooBig ? { over_size_limit: true } : {}) } } : {}) }
}

const NUMBER_SAYS_NOTHING = "only_a_number_in_a_season_numbered_two_ways"
// `episodes` is every episode of the series, whatever its season, file or monitoring.
function matchUnblocked(release, { seriesId, seriesTitle, seriesYear, wanted, have, episodes = [...wanted, ...have], twoWays = new Set() }, rejections) {
  // In a season numbered two ways a number says nothing about which episode a copy is. Only a title does, and beside an agreeing
  // number a short one such as "Fog" will do.
  const titleAgrees = (id) => titleRegions(title, seriesTitle).some((words) => titlesAt(words, tellingTitles(episodes, wantedById.get(id).seasonNumber)).ids.includes(id))
  const onlyNumber = (ids) => (ids.some((id) => twoWays.has(wantedById.get(id)?.seasonNumber) && !titleAgrees(id)) ? { reject: NUMBER_SAYS_NOTHING } : null)
  const title = release.title ?? ""
  const norm = normalizeTitle(title)
  const base = seriesBaseTitle(seriesTitle)
  if (!hasWord(norm, base)) return { reject: "other_series" }
  if (release.mappedSeriesId && seriesId && release.mappedSeriesId !== seriesId) return { reject: "other_series" }
  if (rejections.some((x) => /not wanted in profile|below .*minimum|custom format/i.test(x))) return { reject: "quality_not_wanted" }
  const wantedYears = new Set(wanted.map(airYear).filter(Boolean))
  // The series' own premiere year ("Show (2019) Season 2") says nothing about which season it is,
  // unless the missing episodes aired that year too.
  const years = new Set([...yearsIn(title)].filter((y) => y !== seriesYear || wantedYears.has(y)))
  if (years.size && ![...years].some((y) => wantedYears.has(y))) return { reject: "year_mismatch", years: [...years] }
  // Episode titles are looked for in the name with the series name taken out.
  const rest = ` ${norm} `.replace(` ${base} `, " ").trim()
  const wantedById = new Map(wanted.map((e) => [e.id, e]))
  const haveIds = new Set(have.map((e) => e.id))
  // A pack of a season still airing holds only what has aired. `holds` is how many episodes a release's size is spread over.
  const airedOf = (ids) => episodes.filter((e) => ids.includes(e.id) && Date.parse(e.airDateUtc ?? e.airDate) <= Date.now())
  // "Season 2 (2020) Week 3" is one episode, not the season: a title that is no proof by itself still narrows a pack.
  const namedIn = (season) => new Set(episodes.filter((e) => { const t = normalizeTitle(e.title); return e.seasonNumber === season && t.length >= 6 && t !== "complete" && t !== "extended" && hasWord(inDigits(rest), inDigits(t)) }).map((e) => e.id))
  const holdsOthers = (ids) => (ids.some((id) => haveIds.has(id)) ? "holds_episodes_we_have" : "holds_other_episodes")
  const mapped = (release.mappedEpisodeInfo ?? []).map((e) => e.id).filter((id) => id !== undefined && id !== null)
  const codes = codesIn(title)
  const titled = episodesTitledIn(rest, episodes, episodes.filter((e) => mapped.includes(e.id) || codes.includes(sxe(e)))).map((e) => e.id)
  const byTitle = titled.filter((id) => wantedById.has(id))
  if (byTitle.length) return { episode_ids: byTitle, basis: "episode_title", holds: titled.length }
  if (titled.length) return { reject: holdsOthers(titled) }
  const mappedWanted = mapped.filter((id) => wantedById.has(id))
  if (mappedWanted.length) {
    if (mappedWanted.every((id) => parseAgrees(release, wantedById.get(id)))) return onlyNumber(mappedWanted) ?? { episode_ids: mappedWanted, basis: "sonarr_parse", holds: release.fullSeason ? namedIn(release.seasonNumber).size || airedOf(mapped).length || mapped.length : mapped.length }
    return { reject: "parse_disagrees_with_numbering" }
  }
  // A season pack named with the season and the air year of the missing episodes
  // ("The Kite Show [Season 2] (2020)"), whatever Sonarr's scene mapping says it holds.
  const season = seasonInTitle(title) ?? (release.fullSeason ? release.seasonNumber ?? null : null)
  if (season !== null && years.size && !/\bE[0-9]{1,3}\b/i.test(title)) {
    const named = namedIn(season)
    const covered = wanted.filter((e) => e.seasonNumber === season && years.has(airYear(e)) && (!named.size || named.has(e.id)))
    if (covered.length) return onlyNumber(covered.map((e) => e.id)) ?? { episode_ids: covered.map((e) => e.id), basis: "season_and_air_year", holds: named.size || airedOf(episodes.filter((e) => e.seasonNumber === season).map((e) => e.id)).length }
  }
  return { reject: mapped.length ? holdsOthers(mapped) : "no_episode_match" }
}

// Why a download is not going to finish on its own, or null while it may still be moving.
// `confirmed` is false when the only sign is a missing ETA not yet seen to persist; such a
// download is reported but never replaced.
export function stallReason(row, nowMs, previous) {
  const left = row.sizeleft ?? 0
  const noEta = !hasEta(row)
  const stuck = stuckFor30(previous, left, nowMs)
  if (isStalledRow(row, nowMs)) {
    if (left >= (row.size ?? 0)) return { stall: "never_started", confirmed: true }
    // Old and unfinished is not dead by age alone: a slow torrent with a real ETA is still moving.
    return noEta || stuck ? { stall: "unfinished_for_days", confirmed: true } : null
  }
  const ageHours = row.added ? (nowMs - Date.parse(row.added)) / 3_600_000 : 0
  if (!(isActive(row) && left > 0 && (noEta || stuck) && ageHours >= STALL_AFTER_HOURS)) return null
  return { stall: "no_peers", confirmed: stuck }
}

// Remaining size per download when it last moved at least STALL_FLOOR_BYTES, so a later call can tell stopped from slow.
// Kept on disk: every Butler restart starts a new MCP process, and an observation lost with it
// would leave a dead download unconfirmable (or make a fresh one look confirmed too early).
const PROGRESS_FORGET_MS = 14 * 24 * 3_600_000
// Observations further apart than this are not continuous: the download may have been paused
// and resumed in between, so the older one stops counting.
const PROGRESS_CONTINUITY_MS = 6 * 3_600_000
const progressPath = () => process.env.SANCTUARY_MEDIA_STATE ?? BUNDLE_PATHS.progress
let progressSeen = null
function readProgressFile() {
  const out = new Map()
  try {
    for (const [k, v] of Object.entries(JSON.parse(readFileSync(progressPath(), "utf8")))) {
      if (typeof v?.sizeleft === "number" && typeof v?.at === "number") out.set(k, { sizeleft: v.sizeleft, at: v.at, seen: typeof v.seen === "number" ? v.seen : v.at })
    }
  } catch { /* first run, or unreadable: start empty */ }
  return out
}
function loadProgress() {
  if (!progressSeen) progressSeen = readProgressFile()
  return progressSeen
}
// Merge with what another process (an overlapping restart) may have saved, keeping the
// later sighting per download, then replace the file atomically so a crash cannot truncate it.
function saveProgress(nowMs, forgotten) {
  try {
    for (const [k, v] of readProgressFile()) {
      if (k === forgotten) continue
      const mine = progressSeen.get(k)
      if (nowMs - v.seen <= PROGRESS_FORGET_MS && (!mine || v.seen > mine.seen)) progressSeen.set(k, v)
    }
    mkdirSync(dirname(progressPath()), { recursive: true, mode: 0o700 })
    const tmp = `${progressPath()}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(progressSeen)), { mode: 0o600 })
    renameSync(tmp, progressPath())
  } catch (e) {
    // Best effort: confirmation then waits for a later observation in this process.
    process.stderr.write(`media-mcp: download progress not saved: ${e.message}\n`)
  }
}
// Read-only look at the memory: what observeProgress would return, without recording a sighting.
function peekProgress(key, sizeleft, nowMs) {
  const previous = loadProgress().get(key)
  return previous && nowMs - previous.seen <= PROGRESS_CONTINUITY_MS ? previous : undefined
}
export const progressKey = (row, kind = "series") => `${kind}:${row.downloadId ?? `row:${row.id}`}`.toUpperCase()
function observeProgress(downloadId, row, nowMs) {
  const sizeleft = row.sizeleft ?? 0
  const seen = loadProgress()
  for (const [k, v] of seen) if (nowMs - v.seen > PROGRESS_FORGET_MS) seen.delete(k)
  // Paused, queued or without its client, a download can't move, so that time says nothing about whether it is dead.
  if (!isActive(row)) {
    if (seen.delete(downloadId)) saveProgress(nowMs, downloadId)
    return undefined
  }
  let previous = seen.get(downloadId)
  if (previous && nowMs - previous.seen > PROGRESS_CONTINUITY_MS) previous = undefined
  if (!barelyMoved(previous, sizeleft)) seen.set(downloadId, { sizeleft, at: nowMs, seen: nowMs })
  else seen.set(downloadId, { ...previous, seen: nowMs })
  saveProgress(nowMs)
  return previous
}

const importDone = (row) => (row.sizeleft ?? 0) === 0 || row.status === "completed"
const importNeeded = (row) => importDone(row) && ["importPending", "importBlocked", "importFailed"].includes(row.trackedDownloadState)

// The owner's open choices per series: { "<seriesId>": [{ at, blocklist_ids, seeders, fetched, episode_ids }] }, best seeded first.
// A pass replaces what it looked at and leaves other seasons' choices alone.
// Ids and counts only. house_sweep reads each title back from Sonarr, so nothing written here reaches the owner as text.
const choicesPath = () => join(dirname(progressPath()), "blocklisted-choices.json")
function saveChoices(seriesId, choices, scope, nowMs) {
  try {
    let all = {}
    try { all = JSON.parse(readFileSync(choicesPath(), "utf8")) ?? {} } catch { /* first one, or unreadable: start empty */ }
    if (!choices.length && !all[seriesId]) return
    const looked = new Set(scope.map((e) => e.id))
    const others = (Array.isArray(all[seriesId]) ? all[seriesId] : []).filter((c) => !(c?.episode_ids ?? []).some((id) => looked.has(id)))
    all[seriesId] = [...choices.map((c) => ({ at: nowMs, ...c })), ...others]
    if (!all[seriesId].length) delete all[seriesId]
    mkdirSync(dirname(choicesPath()), { recursive: true, mode: 0o700 })
    const tmp = `${choicesPath()}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 })
    renameSync(tmp, choicesPath())
  } catch (e) {
    process.stderr.write(`media-mcp: blocklisted choices not saved: ${e.message}\n`)
  }
}

// What came of stuck downloads, for house_sweep: it asks the owner about one only once it is measured dead with no other copy to
// take, or its replacements keep dying. { looks: { "<progressKey>": { at, sizeleft, dead, no_other_copy } },
// cleared: [{ at, kind, service_id, queue_id, episode_ids }] }. Ids and numbers only, for the reason given at saveChoices.
const STALLS_KEEP_MS = 30 * 24 * 3_600_000
const stallsPath = () => join(dirname(progressPath()), "stalls.json")
function saveStalls(nowMs, change) {
  try {
    let all = {}
    try { all = JSON.parse(readFileSync(stallsPath(), "utf8")) ?? {} } catch { /* first one, or unreadable: start empty */ }
    const recent = (x) => nowMs - x?.at <= STALLS_KEEP_MS
    const next = { looks: Object.fromEntries(Object.entries(all.looks ?? {}).filter(([, x]) => recent(x))), cleared: (Array.isArray(all.cleared) ? all.cleared : []).filter(recent) }
    change(next)
    mkdirSync(dirname(stallsPath()), { recursive: true, mode: 0o700 })
    const tmp = `${stallsPath()}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 })
    renameSync(tmp, stallsPath())
  } catch (e) {
    process.stderr.write(`media-mcp: stalled downloads not saved: ${e.message}\n`)
  }
}
/** `rows` is the item's whole queue: a season pack has a row for each episode, and house_sweep knows it by the lowest id. */
function noteCleared(kind, serviceId, row, rows, nowMs, episodeIds = []) {
  const own = row.downloadId ? rows.filter((r) => r.downloadId === row.downloadId) : [row]
  saveStalls(nowMs, ({ looks, cleared }) => {
    delete looks[progressKey(row, kind)]
    cleared.push({ at: nowMs, kind, service_id: serviceId, queue_id: Math.min(...own.map((r) => r.id)), ...(kind === "series" ? { episode_ids: [...new Set([...episodeIds, ...own.map((r) => r.episodeId)])].filter(Number.isInteger) } : {}) })
  })
}
/** A later look starts a new measure, so what an earlier one found stands until the download moves. */
function noteStallLooks(stalled, searchedAll, nowMs) {
  const open = stalled.filter((s) => !s.replaced)
  if (!open.length) return
  saveStalls(nowMs, ({ looks }) => {
    for (const s of open) {
      const left = s.row.sizeleft ?? 0
      const before = barelyMoved(looks[s.key], left) ? looks[s.key] : undefined
      looks[s.key] = { at: nowMs, sizeleft: before?.sizeleft ?? left, dead: s.confirmed || before?.dead === true,
        no_other_copy: s.alternative || s.alsoGrabbed ? false : searchedAll || before?.no_other_copy === true }
    }
  })
}

async function seriesHistory(seriesId, eventType) {
  const list = await sonarr("/history/series", { query: { seriesId, eventType } })
  return (Array.isArray(list) ? list : []).filter((h) => (h.eventType ?? "grabbed") === eventType)
}

// What came of a copy the times it was fetched for these episodes: how often that was, how many it brought, which it turned
// out to lack, whether it stands turned down, and the names it went by. A torrent is known by its hash when the listing carries one,
// since two can share a name; otherwise by name. `shelf` is every import and every file deleted.
const upper = (id) => String(id ?? "").toUpperCase()
const eventTime = (h) => Date.parse(h.date ?? "") || 0
const latest = (rows) => Math.max(0, ...rows.map(eventTime))
// Sonarr writes one grab as a row for each episode, moments apart.
const ONE_GRAB_MS = 60_000
function pastOf(raw, ids, grabs, shelf, refused) {
  const hash = upper(raw.infoHash)
  const sameName = (h) => normalizeTitle(h.sourceTitle) === normalizeTitle(raw.title)
  const same = (h) => (hash && /^[0-9A-F]{40}$/.test(upper(h.downloadId)) ? upper(h.downloadId) === hash : sameName(h) || (raw.guid && h.data?.guid === raw.guid))
  // Once history shows which torrent a listing is, its grabs under other names count too.
  const torrents = new Set(grabs.filter((h) => h.downloadId && same(h)).map((h) => upper(h.downloadId)))
  const mine = grabs.filter((h) => torrents.has(upper(h.downloadId)))
  const times = (id) => mine.filter((h) => h.episodeId === id).length
  const isImport = (h) => h.eventType === "downloadFolderImported"
  const broughtBy = (g) => shelf.filter((h) => isImport(h) && upper(h.downloadId) === upper(g.downloadId))
  const brought = new Set(mine.flatMap(broughtBy).map((h) => h.episodeId))
  // With no event before then, a file deleted later was already there.
  const hadFile = (id, at) => {
    const events = shelf.filter((h) => h.episodeId === id).sort((x, y) => eventTime(x) - eventTime(y))
    const before = events.findLast((h) => eventTime(h) <= at)
    return before ? isImport(before) : events.length > 0 && !isImport(events[0])
  }
  // A fetch shows that the copy lacks an episode when it was for that episode, others were imported from it and that one
  // wasn't. One that died shows nothing, and neither does an episode that had a file: Sonarr leaves out a file no better.
  const cameWithout = (g) => {
    const next = Math.min(...mine.filter((h) => upper(h.downloadId) === upper(g.downloadId) && eventTime(h) > eventTime(g) + ONE_GRAB_MS).map(eventTime))
    const own = broughtBy(g).filter((h) => eventTime(h) >= eventTime(g) && eventTime(h) < next)
    return own.length > 0 && !hadFile(g.episodeId, latest(own))
  }
  const lacks = ids.filter((id) => !brought.has(id) && mine.some((g) => g.episodeId === id && cameWithout(g)))
  return {
    fetched: Math.max(0, ...ids.filter((id) => !lacks.includes(id)).map(times)), brought: brought.size, lacks,
    // The blocklist gives a copy's name and no hash, so a refusal counts for every torrent of that name.
    turnedDown: refused(hash) || grabs.some((h) => h.downloadId && (same(h) || sameName(h)) && refused(h.downloadId)),
    names: new Set([raw.title, ...mine.map((h) => h.sourceTitle)].filter(Boolean).map(normalizeTitle)), torrents,
  }
}

// The torrent behind a listing that doesn't say which one it is, read from its file or magnet link; null when that can't be told.
// Only links through Prowlarr are opened, at the address the Butler has for it: a tracker's own link would skip the way the household set up.
const TORRENT_FILE_MAX = 10 * 1024 * 1024
const torrentHashes = new Map()
function magnetHash(link) {
  const id = /[?&]xt=urn:btih:([0-9a-f]{40}|[a-z2-7]{32})(?:&|$)/iu.exec(link)?.[1]?.toUpperCase()
  if (!id || id.length === 40) return id ?? null
  const bits = [...id].map((c) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0")).join("")
  return bits.match(/.{8}/gu).map((b) => Number.parseInt(b, 2).toString(16).padStart(2, "0")).join("").toUpperCase()
}
// A torrent is named by the SHA-1 of its "info" part exactly as the file has it.
function torrentFileHash(file) {
  const ends = (mark, at) => {
    const end = file.indexOf(mark, at)
    if (end < 0) throw new Error("not a torrent file")
    return end + 1
  }
  const text = (at) => {
    const from = ends(":", at), size = Number(file.toString("latin1", at, from - 1))
    if (!Number.isSafeInteger(size) || size < 0 || from + size > file.length) throw new Error("not a torrent file")
    return [from, from + size]
  }
  const after = (at) => {
    const kind = String.fromCharCode(file[at] ?? 0)
    if (kind === "i") return ends("e", at)
    if (kind !== "l" && kind !== "d") return text(at)[1]
    let next = at + 1
    while (file[next] !== 0x65) next = after(next)
    return next + 1
  }
  if (file[0] !== 0x64) return null
  for (let at = 1; file[at] !== 0x65;) {
    const [from, value] = text(at), end = after(value)
    if (file.toString("latin1", from, value) === "info") return createHash("sha1").update(file.subarray(value, end)).digest("hex").toUpperCase()
    at = end
  }
  return null
}
// Prowlarr counts each link it opens as a grab, so none is opened on an indexer whose grabs the household limits, or may limit.
async function hasNoGrabLimit(indexerId, timeoutMs) {
  const fields = (await prowlarr(`/indexer/${indexerId}`, { timeoutMs }))?.fields
  return Array.isArray(fields) && !Number(fields.find((f) => f.name === "baseSettings.grabLimit")?.value ?? 0)
}
async function linkHash(link, msLeft, unlimited) {
  if (/^magnet:/iu.test(link)) return magnetHash(link)
  const asked = new URL(link)
  const indexerId = Number(/\/(\d+)\/download$/u.exec(asked.pathname)?.[1])
  if (!PROWLARR.url || !indexerId || !asked.searchParams.has("link")) return null
  if (!unlimited.has(indexerId)) unlimited.set(indexerId, await hasNoGrabLimit(indexerId, msLeft()).catch(() => false))
  if (!unlimited.get(indexerId) || msLeft() < LINK_MIN_MS) return null
  const res = await fetch(`${new URL(PROWLARR.url).origin}${asked.pathname}${asked.search}`, { redirect: "manual", signal: AbortSignal.timeout(msLeft()) })
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel()
    return magnetHash(res.headers.get("location") ?? "")
  }
  if (!res.ok || !res.body) return null
  const parts = []
  let size = 0
  for await (const part of res.body) {
    size += part.length
    if (size > TORRENT_FILE_MAX) return null
    parts.push(part)
  }
  return torrentFileHash(Buffer.concat(parts))
}
// `unlimited` keeps what each indexer's settings said, for the whole call. `forMs` is for everything asked here together.
async function listedTorrent(raw, forMs, unlimited) {
  if (raw.infoHash || raw.protocol === "usenet") return upper(raw.infoHash) || null
  const until = Date.now() + forMs
  const msLeft = () => Math.max(0, until - Date.now())
  for (const link of [raw.magnetUrl, raw.downloadUrl]) {
    if (!link || torrentHashes.get(raw.guid) || msLeft() < LINK_MIN_MS) continue
    // A link that can't be read leaves the torrent unknown until it is fetched. The link holds a key, so it isn't logged.
    const hash = await linkHash(link, msLeft, unlimited).catch(() => null)
    if (hash) torrentHashes.set(raw.guid, hash)
  }
  return torrentHashes.get(raw.guid) ?? null
}

// Torrents a fill grabbed and then recognised as ones that failed before: { "<seriesId>": { "<DOWNLOAD ID>": { at, grab } } }.
// They stay in the client, so without this the next fill would take one for a download in progress. `grab` is the newest
// history id of the fill's own grab: a later grab of the same torrent is somebody's choice, and ends the mark. `fills` has that
// id for each such grab, so none of them is taken for somebody's choice.
// A mark on a torrent somebody turned down is kept for good, as the refusal is.
const REPEATS_FORGET_MS = 90 * 24 * 3_600_000
const repeatsPath = () => join(dirname(progressPath()), "repeated-torrents.json")
function readRepeats() {
  try { return JSON.parse(readFileSync(repeatsPath(), "utf8")) ?? {} } catch { return {} }
}
function saveRepeat(seriesId, downloadId, grab, nowMs) {
  try {
    const all = readRepeats()
    const key = String(downloadId).toUpperCase()
    if (grab === null && !all[seriesId]?.[key]) return
    const turnedDown = turnedDownDownloads()
    const mine = Object.fromEntries(Object.entries(all[seriesId] ?? {}).filter(([k, v]) => k !== key && (nowMs - v.at <= REPEATS_FORGET_MS || turnedDown.has(k))))
    const before = all[seriesId]?.[key]
    all[seriesId] = grab === null ? mine : { ...mine, [key]: { at: nowMs, grab, fills: [...(before?.fills ?? (before ? [before.grab] : [])), grab] } }
    mkdirSync(dirname(repeatsPath()), { recursive: true, mode: 0o700 })
    const tmp = `${repeatsPath()}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 })
    renameSync(tmp, repeatsPath())
  } catch (e) {
    process.stderr.write(`media-mcp: repeated torrents not saved: ${e.message}\n`)
  }
}

// What a fill has to remember about turned-down torrents: { "<seriesId>": { grabs: [{ guid, after, at, named, lostAt }], seen: { "<DOWNLOAD ID>": { at, ids, freed } }, asked: { "<DOWNLOAD ID>": <time> }, waits: { "<DOWNLOAD ID>": { at, title, ids } } } }.
// `grabs` are its own fetches, noted before Sonarr is asked, so none is taken for somebody's choice even when its torrent is only learned
// later. `named` has the blocklist entries somebody named in that call: a torrent of theirs was their choice. `seen` has the blocklist entries a refusal stood under: a torrent can have several names, and taking one off is enough to free it.
// `lostAt` is when Sonarr's answer to that fetch got lost. `asked` says when somebody last asked for a copy that was then on its way: its mark can outlast that, while Sonarr waits for a restart or another torrent has the same name.
// `waits` has the copies somebody asked for that Sonarr ignores until it restarts, and their episodes: its queue doesn't show them.
const refusalsPath = () => join(dirname(progressPath()), "turned-down-torrents.json")
function readRefusals(seriesId) {
  let mine
  try { mine = JSON.parse(readFileSync(refusalsPath(), "utf8"))?.[seriesId] } catch { /* first one, or unreadable: start empty */ }
  return { grabs: mine?.grabs ?? [], seen: mine?.seen ?? {}, asked: mine?.asked ?? {}, waits: mine?.waits ?? {} }
}
function saveRefusals(seriesId, change) {
  const mine = readRefusals(seriesId)
  change(mine)
  try {
    let all = {}
    try { all = JSON.parse(readFileSync(refusalsPath(), "utf8")) ?? {} } catch { /* as above */ }
    mkdirSync(dirname(refusalsPath()), { recursive: true, mode: 0o700 })
    const tmp = `${refusalsPath()}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify({ ...all, [seriesId]: mine }), { mode: 0o600 })
    renameSync(tmp, refusalsPath())
  } catch (e) {
    process.stderr.write(`media-mcp: turned-down torrents not saved: ${e.message}\n`)
  }
}
// Sonarr reads its download client each minute, so a copy it doesn't list this long after a restart is no longer there.
const RESTART_SETTLES_MS = 5 * 60_000
const OWN_GRAB_MS = 5 * 60_000
// How soon after Sonarr's answer got lost its fetch shows in the history.
const LATE_GRAB_MS = 15_000

async function runningImportFor(downloadId) {
  const list = await sonarr("/command")
  return (Array.isArray(list) ? list : []).some((c) => c.name === "ManualImport" && ["queued", "started"].includes(c.status)
    && (c.body?.files ?? []).some((f) => String(f.downloadId ?? "").toUpperCase() === String(downloadId).toUpperCase()))
}

// Map a finished download's files to the wanted episodes by title. Only a file whose name holds exactly one episode's
// title, that episode being wanted, and the only file holding it, is imported. A title other episodes share counts only
// when the name also carries that episode's own number and no other.
async function importByTitle(seriesId, seriesTitle, downloadId, wantedEps, episodes) {
  if (await runningImportFor(downloadId)) return { action: "import_already_running", download_id: downloadId }
  const { rows } = await previewRows(seriesId, downloadId)
  const base = seriesBaseTitle(seriesTitle)
  const picks = []
  const unmatched = []
  for (const r of rows) {
    const rest = ` ${normalizeTitle(`${r.name ?? ""} ${r.relativePath ?? ""}`)} `.replace(` ${base} `, " ").trim()
    const pointed = codesIn(`${r.name ?? ""} ${r.relativePath ?? ""}`)
    const titled = episodesTitledIn(rest, episodes, episodes.filter((e) => pointed.includes(sxe(e))))
    const codes = new Set([...`${r.name ?? ""} ${r.relativePath ?? ""}`.matchAll(/\bS0*([0-9]{1,2})\s*E0*([0-9]{1,3})(?![0-9]|[\s-]*E[0-9]|-[0-9])/gi)].map((m) => `S${code2(Number(m[1]))}E${code2(Number(m[2]))}`))
    const numbered = codes.size === 1 ? episodes.filter((e) => codes.has(sxe(e)) && hasWord(rest, normalizeTitle(e.title))) : []
    const ids = (titled.length ? titled : numbered).map((e) => e.id)
    if (ids.length === 1 && wantedEps.some((e) => e.id === ids[0])) picks.push({ row: r, ids })
    else unmatched.push(r.name ?? r.path)
  }
  const counts = new Map()
  for (const p of picks) counts.set(p.ids[0], (counts.get(p.ids[0]) ?? 0) + 1)
  const unique = picks.filter((p) => counts.get(p.ids[0]) === 1)
  for (const p of picks) if (!unique.includes(p)) unmatched.push(p.row.name ?? p.row.path)
  if (!unique.length) {
    return { action: "import_needs_mapping", download_id: downloadId, unmatched_files: unmatched,
             note: "No file names a title that only one episode has. Map them with media_manual_import (preview, then import by title from media_episodes)." }
  }
  const files = unique.map(({ row: r, ids }) => ({ path: r.path, seriesId, episodeIds: ids, quality: r.quality, languages: r.languages, releaseGroup: r.releaseGroup ?? "",
    indexerFlags: r.indexerFlags ?? 0, releaseType: r.releaseType ?? "unknown", downloadId }))
  const c = await sonarr("/command", { method: "POST", body: { name: "ManualImport", files, importMode: "auto" } })
  return { action: "imported_by_title", download_id: downloadId, command_id: c?.id ?? null,
           files: unique.map(({ row: r, ids }) => ({ file: r.name ?? r.path, episode_ids: ids })), ...(unmatched.length ? { unmatched_files: unmatched } : {}) }
}

/** A Sonarr command once it has ended, or null when it hasn't within `forMs`. */
async function endedCommand(id, forMs) {
  const until = Date.now() + forMs
  for (;;) {
    const c = await sonarr(`/command/${id}`).catch(() => null)
    if (["completed", "failed", "aborted", "cancelled", "orphaned"].includes(c?.status)) return c
    if (Date.now() + GRAB_LOOK.everyMs > until) return null
    await new Promise((done) => setTimeout(done, GRAB_LOOK.everyMs))
  }
}

/** Takes off the blocklist what reached the shelf again after it was marked, such as a file Sonarr was still importing when the asker was answered. One that `unasked` says nobody asked for keeps its mark, and is in `stayed` with its episodes, also when only some of them came. One that `keeps` names keeps its mark too. */
async function liftArrived(seriesId, episodes, unasked = () => false, keeps = () => false) {
  const entries = await itemBlocklist("series", seriesId)
  const onShelf = new Set(episodes.filter((e) => e.hasFile).map((e) => e.id))
  const possible = entries.filter((x) => Date.parse(x.date) && x.episodeIds?.length && x.episodeIds.some((id) => onShelf.has(id)))
  if (!possible.length) return { lifted: [], stayed: new Map() }
  const [grabs, imports] = await Promise.all([seriesHistory(seriesId, "grabbed"), seriesHistory(seriesId, "downloadFolderImported")])
  const newest = new Map()
  for (const h of imports) if (!(eventTime(newest.get(h.episodeId) ?? {}) >= eventTime(h))) newest.set(h.episodeId, h)
  const cameFrom = (x) => {
    const torrents = new Set(grabs.filter((h) => h.downloadId && normalizeTitle(h.sourceTitle) === normalizeTitle(x.sourceTitle)).map((h) => upper(h.downloadId)))
    return x.episodeIds.filter((id) => onShelf.has(id) && torrents.has(upper(newest.get(id)?.downloadId)) && eventTime(newest.get(id)) > Date.parse(x.date))
  }
  const lifted = []
  const stayed = new Map()
  for (const x of possible) {
    const came = cameFrom(x)
    const unwanted = came.filter((id) => unasked(upper(newest.get(id).downloadId)))
    for (const id of unwanted) {
      const key = upper(newest.get(id).downloadId)
      if (!stayed.has(key)) stayed.set(key, { entries: new Set(), episodes: new Set() })
      stayed.get(key).entries.add(x.id)
      stayed.get(key).episodes.add(id)
    }
    if (came.length === x.episodeIds.length && !unwanted.length && !came.some((id) => keeps(upper(newest.get(id).downloadId)))) lifted.push(x)
  }
  if (lifted.length) await sonarr("/blocklist/bulk", { method: "DELETE", body: { ids: lifted.map((x) => x.id) } })
  return { lifted, stayed }
}

// How long a fill waits for Sonarr to put files back on the shelf.
const PUT_BACK_MS = 60_000

const pct = (row) => ((row.size ?? 0) > 0 ? Math.round((((row.size ?? 0) - (row.sizeleft ?? 0)) / row.size) * 1000) / 10 : null)
const fillRunning = new Set()
// When each season or episode of a series was last searched, so repeat calls reach the ones a deadline cut off.
const lastSearched = new Map()
const FILL_ACTION_GRACE_MS = 45_000
const LINK_TIMEOUT_MS = 15_000
const LINK_MIN_MS = 1_000
// How long a fetch is taken to need until one has been timed.
const FETCH_GUESS_MS = 20_000

export async function mediaFillMissing(a, opts = {}) {
  const found = await resolveLibraryItem({ kind: "series", service_id: a.service_id, title: a.series, season_number: a.season_number }, { checkCatalog: true, titleArg: "series" })
  if (!found.item) return { result: found.result, candidates: found.candidates, message: found.message ?? "Name the series by its Sonarr service_id or exact title." }
  const seriesId = found.item.id
  // One pass per series at a time: a retry after a timeout must not grab beside a pass still running.
  if (fillRunning.has(seriesId)) return { result: "already_running", series_id: seriesId, message: "A media_fill_missing call for this series is still running; its result covers this request." }
  fillRunning.add(seriesId)
  try {
    const budgetMs = opts.deadlineMs ?? FILL_BUDGET_MS
    const startedAt = Date.now()
    const actions = []
    // What earlier passes grabbed counts as in flight in later ones, even before Sonarr's queue and history show it.
    const held = []
    const repeated = []
    const queuedRepeats = new Set()
    const unlimited = new Map()
    const notBack = []
    const asked = {}
    // Turned-down copies that any pass removed, so the last one's summary names them all.
    const keptOff = new Map()
    let out
    let passes = 0
    while (passes < FILL_MAX_PASSES) {
      const leftMs = budgetMs - (Date.now() - startedAt)
      if (passes > 0 && leftMs < FILL_MIN_PASS_MS) break
      out = await fillPass(a, seriesId, found.item.title, { ...opts, deadlineMs: leftMs, held, repeated, queuedRepeats, notBack, asked, keptOff, unlimited, lastPass: passes + 1 >= FILL_MAX_PASSES })
      passes += 1
      actions.push(...out.actions)
      held.push(...(out.held ?? []))
      // Another pass helps only when this one ran out of time or grab room; a failed step is reported, not retried.
      if (!out.incomplete || out.errors) break
    }
    const { held: _held, ...result } = out
    // A repeat that was tried again after all has left `repeated`; its retry is what is reported.
    return { ...result, actions: actions.filter((x) => x.action !== "repeated_failed_torrent" || repeated.includes(x)), passes }
  } finally {
    fillRunning.delete(seriesId)
  }
}

async function fillPass(a, seriesId, seriesTitle, { nowMs = Date.now(), deadlineMs, held = [], repeated = [], queuedRepeats = new Set(), notBack = [], asked = {}, keptOff = new Map(), unlimited = new Map(), lastPass = false }) {
  const startedAt = Date.now()
  const remainingMs = () => deadlineMs - (Date.now() - startedAt)
  const timeLeft = () => remainingMs() > 0
  // Grabs and imports may run a little past the search deadline, never past the harness timeout.
  const mayAct = () => remainingMs() > -FILL_ACTION_GRACE_MS
  const errors = []
  // Each step after the first reads is isolated: one failure is reported, the rest of the pass and its record survive.
  const attempt = async (step, fn) => {
    try { return await fn() } catch (e) { errors.push({ step, error: e.code ?? "failed", message: e.message }); return undefined }
  }
  const seriesYear = Number((await attempt("read series", () => sonarr(`/series/${seriesId}`)))?.year) || null
  const season = a.season_number === undefined || a.season_number === null ? null : Number(a.season_number)
  // Every season, even when one was asked for: whether a title names one episode depends on all of them.
  const episodes = await seriesEpisodes(seriesId)
  const scope = episodes.filter((e) => (season === null ? e.seasonNumber > 0 : e.seasonNumber === season))
  const aired = (e) => Boolean(e.airDateUtc ?? e.airDate) && Date.parse(e.airDateUtc ?? e.airDate) <= nowMs
  const missing = scope.filter((e) => !e.hasFile && aired(e))
  const have = scope.filter((e) => e.hasFile)
  let imports
  const readImports = () => (imports ??= seriesHistory(seriesId, "downloadFolderImported"))
  // What is missing may be here under another number. Without that answer a fill could fetch what is on the shelf, so no answer stops it.
  const gaps = missing.filter((e) => e.monitored)
  const numbering = gaps.some((e) => have.some((h) => h.seasonNumber === e.seasonNumber)) ? await readShelfNumbering(seriesId, seriesTitle, episodes, readImports) : { held: new Map(), twoWays: new Set() }
  const heldHere = gaps.filter((e) => numbering.held.has(e.id))
  const wanted = gaps.filter((e) => !numbering.held.has(e.id))
  const heldLine = heldHere.length ? heldSay(heldHere, numbering.held) : ""
  const code = (e) => ({ episode_id: e.id, code: sxe(e), title: e.title ?? null, air_date: e.airDate ?? null })
  // Season 0 holds extras: interviews, shorts, behind the scenes. They are looked for only when somebody asks for them.
  const extras = season === null ? episodes.filter((e) => e.seasonNumber === 0 && e.monitored && !e.hasFile && aired(e)).length : 0
  const base = { series_id: seriesId, series: seriesTitle, season_number: season, checked_at: new Date(nowMs).toISOString(),
                 on_shelf: { count: have.length, of: scope.filter(aired).length },
                 ...(heldHere.length ? { on_shelf_under_other_number: heldHere.map((e) => ({ ...code(e), file: numbering.held.get(e.id).name })) } : {}),
                 ...(missing.length > gaps.length ? { not_monitored_missing: missing.filter((e) => !e.monitored).map(code) } : {}),
                 ...(extras ? { extras_missing: extras } : {}) }
  const actions = []
  // Turned-down copies that Sonarr put on the shelf though nobody asked for them.
  let shelved = new Map()
  const lookForArrived = async (unasked, keeps) => {
    const { lifted, stayed } = await liftArrived(seriesId, episodes, unasked, keeps).catch(() => ({ lifted: [], stayed: new Map() }))
    for (const title of new Set(lifted.map((x) => x.sourceTitle ?? null))) actions.push({ action: "removed_from_blocklist", title, note: "This copy is on the shelf again, so its mark is gone." })
    shelved = stayed
    return new Set(lifted.map((x) => x.id))
  }
  const nothingMissing = () => {
    saveChoices(seriesId, [], scope, nowMs)
    return { ...base, goal_met: true, in_flight: [], not_found: [], actions,
             summary: heldLine ? `Nothing is left to fetch. ${heldLine}` : extras ? `No regular episode that is monitored is missing: ${have.length} of ${base.on_shelf.of} aired are on the shelf. ${extras === 1 ? "One extra is" : `${extras} extras are`} missing.`
               : `Nothing monitored is missing: ${have.length} of ${base.on_shelf.of} aired episodes are on the shelf.`,
             next_step: base.not_monitored_missing ? "Nothing monitored is missing. The episodes in not_monitored_missing are not monitored, so nothing looks for them."
               : extras ? "Goal met: only extras are left, and they stay monitored. If somebody wants them, season_number 0 looks for them." : "Goal met: nothing is left to get." }
  }
  const turnedDown = turnedDownDownloads()
  if (!turnedDown.size) await lookForArrived()
  if (!wanted.length && !turnedDown.size) return nothingMissing()

  const byId = new Map(wanted.map((e) => [e.id, e]))
  const readSonarr = async () => [await itemQueue("series", seriesId), ...await Promise.all([seriesHistory(seriesId, "grabbed"), seriesHistory(seriesId, "downloadFailed")])]
  const read = wanted.length ? await readSonarr() : await attempt("look for turned-down copies that came back", readSonarr)
  if (!read) return { ...nothingMissing(), errors }
  const [queue, history, failedRows] = read
  const failed = failedRows.filter((h) => h.downloadId)
    .sort((x, y) => (Date.parse(y.date) || 0) - (Date.parse(x.date) || 0))
  const failedFor = (id, ids) => id && failed.find((h) => String(h.downloadId).toUpperCase() === String(id).toUpperCase() && ids.includes(h.episodeId))
  const failureView = (h) => ({ date: h.date ?? null, title: h.sourceTitle ?? null, reason: h.data?.message ?? null })
  const repeatedIds = new Set([...Object.entries(readRepeats()[seriesId] ?? {})
    .filter(([key, v]) => !history.some((h) => h.id > v.grab && String(h.downloadId ?? "").toUpperCase() === key)).map(([key]) => key), ...repeated.map((r) => String(r.download_id).toUpperCase())])
  // A refusal holds until somebody picks that download again. Sonarr fetching it by itself doesn't end it, and neither does a
  // fill that only recognised it once it was grabbed. Taking the copy off the blocklist in Sonarr ends it too.
  let blocklistNow = turnedDown.size ? await attempt("read blocklist", () => itemBlocklist("series", seriesId)) : undefined
  const repeats = readRepeats()[seriesId] ?? {}
  const refusals = readRefusals(seriesId)
  const unsureGrabs = new Set()
  const notedGrabs = new Set(refusals.grabs.flatMap((n) => {
    const rows = history.filter((h) => h.data?.guid === n.guid && h.id > n.after && Math.abs(eventTime(h) - n.at) <= OWN_GRAB_MS
      && !n.named?.some((id) => refusals.seen[upper(h.downloadId)]?.ids.includes(id)))
    const first = Math.min(...rows.map(eventTime))
    const own = rows.filter((h) => eventTime(h) - first <= ONE_GRAB_MS)
    // Long after an answer got lost, it may as well be somebody's own pick.
    if (n.lostAt && first > n.lostAt + LATE_GRAB_MS) own.forEach((h) => unsureGrabs.add(h.id))
    return own.map((h) => h.id)
  }))
  const byFill = (h) => {
    if (notedGrabs.has(h.id)) return true
    const mark = repeats[upper(h.downloadId)]
    const own = mark ? mark.fills ?? [mark.grab] : []
    return history.some((g) => own.includes(g.id) && Math.abs(eventTime(g) - eventTime(h)) <= ONE_GRAB_MS)
  }
  const picked = (h) => (h.data?.releaseSource ?? "InteractiveSearch") === "InteractiveSearch" && !byFill(h)
  const grabsOf = (id) => history.filter((h) => upper(h.downloadId) === upper(id))
  const blocklistIdsOf = (id, blocklist, titles = []) => {
    const names = new Set([...grabsOf(id).map((h) => h.sourceTitle), ...titles].filter(Boolean).map(normalizeTitle))
    return blocklist.filter((x) => names.has(normalizeTitle(x.sourceTitle))).map((x) => x.id)
  }
  // Notes which blocklist entries stand for each refusal, and that it ended once one of them is gone.
  const watchBlocklist = (blocklist, titlesOf = () => []) => {
    const changed = {}
    for (const [id, since] of turnedDown) {
      if (!grabsOf(id).length) continue
      const before = refusals.seen[id]?.at >= since ? refusals.seen[id] : undefined
      const ids = blocklistIdsOf(id, blocklist, titlesOf(id))
      if (before?.freed || (before && ids.length === before.ids.length && ids.every((x) => before.ids.includes(x)))) continue
      // Another turned-down torrent has the same name, and one entry of it is left: that may be this one's.
      const shared = (x) => [...turnedDown.keys()].some((other) => other !== id && refusals.seen[other]?.ids.includes(x) && ids.some((y) => before.ids.includes(y) && refusals.seen[other].ids.includes(y)))
      if (before || ids.length) changed[id] = { at: Date.now(), ids, ...(before?.ids.some((x) => !ids.includes(x) && !shared(x)) ? { freed: true } : {}) }
    }
    if (!Object.keys(changed).length) return
    Object.assign(refusals.seen, changed)
    saveRefusals(seriesId, (mine) => Object.assign(mine.seen, changed))
  }
  if (blocklistNow && !blocklistNow.truncated) watchBlocklist(blocklistNow)
  const refused = (id) => {
    const own = grabsOf(id)
    const since = turnedDown.get(upper(id)) ?? 0
    if (since <= latest(own.filter(picked))) return false
    if (refusals.seen[upper(id)]?.freed && refusals.seen[upper(id)].at >= since) return false
    const names = own.map((h) => normalizeTitle(h.sourceTitle))
    return !blocklistNow || blocklistNow.truncated || !own.length || blocklistNow.some((x) => names.includes(normalizeTitle(x.sourceTitle)))
  }
  const askedSince = (id) => refusals.asked[upper(id)] > (turnedDown.get(upper(id)) ?? 0)
  const markAsked = (id) => {
    refusals.asked[upper(id)] = Date.now()
    saveRefusals(seriesId, (mine) => { mine.asked[upper(id)] = refusals.asked[upper(id)] })
  }
  // The name it had when it was turned down: a torrent can be listed under several.
  const turnedDownAs = (id) => history.filter((h) => upper(h.downloadId) === upper(id) && eventTime(h) <= (turnedDown.get(upper(id)) ?? 0))
    .sort((x, y) => eventTime(y) - eventTime(x))[0]?.sourceTitle ?? null
  const fetchedSince = (id) => history.some((h) => upper(h.downloadId) === upper(id) && eventTime(h) > (turnedDown.get(upper(id)) ?? 0))
  const ownerRetry = typeof a.retry_blocklisted === "string" ? a.retry_blocklisted.trim() : ""
  const named = new Set(Array.isArray(a.retry_ids) ? a.retry_ids.map(Number) : [])
  const lifted = new Set()
  // Shared between the passes of a call, so the last one's summary names them all.
  const keptHere = (asked.onShelf ??= new Set())
  const namedFollowed = (asked.inClient ??= new Map())
  if (turnedDown.size) {
    // Sonarr's entries don't say which torrent they are for, so one that stands for another refused torrent too stays.
    const shares = (id) => {
      const ids = blocklistIdsOf(id, blocklistNow ?? [])
      return [...turnedDown.keys()].some((other) => other !== id && refused(other) && blocklistIdsOf(other, blocklistNow ?? []).some((x) => ids.includes(x)))
    }
    // Somebody who wants to keep one names it.
    const wantsToKeep = (id) => Boolean(ownerRetry) && blocklistIdsOf(id, blocklistNow ?? []).some((x) => named.has(x))
    const gone = await lookForArrived((id) => {
      if (!refused(id) || !fetchedSince(id) || askedSince(id)) return false
      if (!wantsToKeep(id)) return true
      markAsked(id)
      keptHere.add(id)
      asked.kept = true
      return false
    }, shares)
    gone.forEach((id) => lifted.add(id))
    if (gone.size) blocklistNow = blocklistNow && Object.assign(blocklistNow.filter((x) => !gone.has(x.id)), { truncated: blocklistNow.truncated })
  }
  const newestName = (id) => grabsOf(id).sort((x, y) => eventTime(y) - eventTime(x))[0]?.sourceTitle ?? "A copy"
  const shelvedLines = () => [...[...keptHere].map((id) => `${newestName(id)} was turned down before and stays on the shelf, because the asker said to.`), ...[...shelved].map(([id, { entries, episodes: came }]) => {
    const name = newestName(id), as = turnedDownAs(id)
    const who = grabsOf(id).some((h) => unsureGrabs.has(h.id)) ? "Whether somebody asked for it can't be told." : "Sonarr put it there without anybody asking for it."
    return `${name} is on the shelf for ${episodes.filter((e) => came.has(e.id)).map(sxe).join(", ")}, though it is the same torrent that was turned down before${as && as !== name ? ` as ${as}` : ""}. ${who} Say so, and ask whether to take it off again. If they want to keep it, call media_fill_missing with retry_blocklisted set to their words and retry_ids set to [${[...entries].join(", ")}].`
  })]
  const grabsBefore = new Set(history.map((h) => h.id))
  const refusing = [...turnedDown.keys()].filter((id) => grabsOf(id).length && refused(id))
  // A client without download ids (e.g. a blackhole) is tracked by release title instead.
  const historyKey = (h) => (h.downloadId ? upper(h.downloadId) : h.sourceTitle ? `TITLE:${normalizeTitle(h.sourceTitle)}` : null)
  const grabbedFor = new Map()
  for (const h of history) {
    const key = historyKey(h)
    if (!key) continue
    if (!grabbedFor.has(key)) grabbedFor.set(key, { ids: new Set(), at: 0, title: h.sourceTitle })
    const g = grabbedFor.get(key)
    g.ids.add(h.episodeId)
    g.at = Math.max(g.at, eventTime(h))
  }
  // A grab that Sonarr has since marked as failed is no longer on its way, however recent it is.
  const failedSinceGrab = (key) => grabbedFor.has(key) && failedRows.some((h) => historyKey(h) === key && eventTime(h) >= grabbedFor.get(key).at)
  // Sonarr re-parses a tracked download's name, so its queue rows can point at the
  // wrong episodes; the grab history keeps the mapping the grab was made with.
  const onItsWay = (key) => askedSince(key) && !failedRows.some((h) => upper(h.downloadId) === key && eventTime(h) > refusals.asked[key])
  const downloads = new Map()
  const failedAgain = new Map()
  for (const r of queue) {
    const key = String(r.downloadId ?? `row:${r.id}`).toUpperCase()
    // One that finished after all is imported like any other, unless it was turned down. A torrent without its file list yet has size 0.
    const down = refused(key) && !askedSince(key)
    if (down || (repeatedIds.has(key) && !onItsWay(key) && !(importDone(r) && ((r.size ?? 0) > 0 || r.status === "completed")))) {
      if (!failedAgain.has(key)) failedAgain.set(key, { row: r, down, ids: new Set(grabbedFor.get(key)?.ids ?? []) })
      if (!grabbedFor.has(key)) failedAgain.get(key).ids.add(r.episodeId)
      continue
    }
    if (!downloads.has(key)) downloads.set(key, { key, row: r, ids: new Set(grabbedFor.get(key)?.ids ?? []) })
    if (!grabbedFor.has(key)) downloads.get(key).ids.add(r.episodeId)
  }
  const queuedTitles = new Set(queue.map((r) => normalizeTitle(r.title)))
  for (const [key, g] of grabbedFor) {
    if (repeatedIds.has(key) || refused(key)) continue
    const recent = nowMs - g.at < FILL_RECENT_GRAB_MS && !failedSinceGrab(key)
    if (recent && !downloads.has(key) && !queuedTitles.has(normalizeTitle(g.title))) downloads.set(key, { key, row: null, ids: g.ids, title: g.title })
  }

  let cutShort = false
  const covered = new Set()
  const stalled = []
  const inFlight = []
  for (const d of downloads.values()) {
    const ids = wanted.map((e) => e.id).filter((id) => d.ids.has(id))
    if (!ids.length) continue
    const entry = { title: d.row?.title ?? d.title ?? null, download_id: d.row?.downloadId ?? d.key, episodes: ids.map((id) => sxe(byId.get(id))) }
    if (!d.row) { inFlight.push({ ...entry, state: "just_grabbed" }); ids.forEach((id) => covered.add(id)); continue }
    if (importNeeded(d.row)) {
      const done = mayAct() ? await attempt(`import ${d.row.downloadId}`, () => importByTitle(seriesId, seriesTitle, d.row.downloadId, ids.map((id) => byId.get(id)), episodes)) : undefined
      if (done) actions.push(done)
      inFlight.push({ ...entry, state: done?.action === "import_needs_mapping" ? "downloaded_needs_mapping" : done ? "importing" : mayAct() ? "downloaded_import_failed" : "downloaded_import_next_call" })
      if (!done) cutShort = true
      ids.forEach((id) => covered.add(id))
      continue
    }
    const seen = observeProgress(progressKey(d.row), d.row, nowMs)
    const why = stallReason(d.row, nowMs, seen)
    const info = { ...entry, percent: pct(d.row), queue_id: d.row.id, added: d.row.added ?? null }
    // Old with no ETA is not dead by itself: a partial is replaced only once measured, as media_blocklist_stalled does.
    if (why) stalled.push({ ...info, ids, row: d.row, key: progressKey(d.row), ...why, confirmed: removalVerdict(d.row, nowMs, seen) === "dead" })
    else { inFlight.push({ ...info, state: importDone(d.row) ? "importing" : "downloading" }); ids.forEach((id) => covered.add(id)) }
  }

  // Blocklist entries somebody named that need no word about being missing.
  const found = new Set()
  // A copy somebody asked for that waits for Sonarr to restart keeps its episodes, until they turn it down or another one they name is fetched for them.
  const waits = []
  let listedNow
  let startedSonarr
  for (const [key, w] of Object.entries(refusals.waits)) {
    if (downloads.has(key)) continue
    startedSonarr ??= await sonarr("/system/status").then((x) => Date.parse(x?.startTime) || 0, () => 0)
    const restarted = startedSonarr > w.at
    const over = (turnedDown.get(key) ?? 0) > w.at || failedRows.some((h) => upper(h.downloadId) === key && eventTime(h) > w.at)
      || (restarted && Date.now() - startedSonarr > RESTART_SETTLES_MS)
    if (over) { saveRefusals(seriesId, (mine) => { delete mine.waits[key] }); continue }
    const ids = wanted.map((e) => e.id).filter((id) => w.ids.includes(id) && !covered.has(id))
    if (!ids.length) continue
    if (ownerRetry && named.size) listedNow ??= blocklistNow ?? await attempt("read blocklist", () => itemBlocklist("series", seriesId)) ?? []
    const own = blocklistIdsOf(key, listedNow ?? []).filter((id) => named.has(id))
    // Naming it again is a yes to what it is already waiting for.
    if (own.length) asked.kept = true
    own.forEach((id) => found.add(id))
    const others = own.length ? [] : (listedNow ?? []).filter((x) => named.has(x.id)).flatMap((x) => x.episodeIds ?? [])
    const open = ids.filter((id) => others.includes(id))
    const entry = { title: w.title, download_id: key, episodes: ids.map((id) => sxe(byId.get(id))), state: "waits_for_sonarr_restart",
      note: `Somebody asked for this copy. ${restarted ? "Sonarr has just restarted and may not have read its downloads yet." : "It is in the download client, and Sonarr ignores it until it restarts."} Nothing else is fetched for these episodes meanwhile. If they want another copy instead, media_release_search and media_release_grab take one.` }
    waits.push({ key, ids, open, entry, restarted })
    inFlight.push(entry)
    ids.filter((id) => !open.includes(id)).forEach((id) => covered.add(id))
  }

  // Reported, but never counted as covering its episodes and never removed.
  for (const [key, f] of failedAgain) {
    f.ids = wanted.map((e) => e.id).filter((id) => f.ids.has(id))
    f.failure = failedFor(key, f.ids)
    f.entry = { title: f.row.title ?? null, download_id: f.row.downloadId, episodes: f.ids.map((id) => sxe(byId.get(id))), percent: pct(f.row), queue_id: f.row.id,
                ...(f.down ? { state: "turned_down", turned_down_as: turnedDownAs(key), note: "Somebody turned this copy down, so it isn't put on the shelf and its episodes are still looked for." }
                  : { state: "failed_before", ...(f.failure ? { last_failure: failureView(f.failure) } : {}), note: "This torrent failed before, so its episodes are still looked for. It was left in the download client." }) }
    if (f.ids.length) inFlight.push(f.entry)
  }

  const askedNow = (key) => {
    const names = new Set((blocklistNow ?? []).filter((x) => lifted.has(x.id) || (ownerRetry && named.has(x.id))).map((x) => normalizeTitle(x.sourceTitle)))
    return grabsOf(key).some((h) => names.has(normalizeTitle(h.sourceTitle)))
  }
  const namedFor = (key) => blocklistIdsOf(key, blocklistNow ?? []).filter((id) => named.has(id))
  // Blocklist entries somebody named whose torrent turned up only once it was fetched.
  // Whatever else is fetched or on the shelf, a copy in the client that somebody named is theirs from now on.
  const namedHere = ownerRetry ? [...failedAgain].filter(([key, f]) => f.down && namedFor(key).length) : []
  for (const [key] of namedHere) markAsked(key)
  // Sonarr puts a finished download on the shelf by itself, so a turned-down copy that came back is turned down again, the way it was the
  // first time. Out of the client it can also be fetched when somebody asks for it: qBittorrent refuses a torrent it still has.
  // One that wasn't fetched since is left alone. A copy fetched just now shows in the queue some seconds later.
  const keepOff = async () => {
    const turnedAway = new Map([...failedAgain].filter(([key, f]) => f.down && f.entry.state === "turned_down" && fetchedSince(key) && !askedNow(key))
      .map(([key, f]) => [key, { title: f.entry.title, as: f.entry.turned_down_as, id: f.entry.download_id, entry: f.entry }]))
    for (const x of repeated) if (x.turned_down) turnedAway.set(upper(x.download_id), { ...turnedAway.get(upper(x.download_id)), title: x.title, as: x.turned_down_as, id: x.download_id, repeat: x, keptOff: x.kept_off })
    // While the blocklist can't be read, somebody may have taken the copy off it, so it is only left alone.
    for (const [key, d] of turnedAway) {
      const last = history.filter((h) => upper(h.downloadId) === key).sort((x, y) => eventTime(y) - eventTime(x))[0]
      if (!d.keptOff && blocklistNow?.truncated) d.held = "Sonarr's blocklist is too long to read to its end, so whether somebody took it off there can't be told and it was left alone. Sonarr can put it on the shelf. Ask whether to remove it."
      else if (!d.repeat && unsureGrabs.has(last?.id)) d.held = "Whether somebody picked it again or an earlier fetch of this tool's went through late can't be told, so it was left alone. Sonarr can put it on the shelf. Ask whether to remove it."
      if (d.held && d.entry) d.entry.note = d.held
      if (d.held && d.repeat) d.repeat.note = d.held
    }
    if (![...turnedAway.values()].some((d) => !d.keptOff && !d.held) || !blocklistNow) return turnedAway
    const step = "keep a turned-down copy off the shelf"
    const rowsNow = async () => new Map((await itemQueue("series", seriesId)).map((r) => [upper(r.downloadId), r.id]))
    let removed = false
    await attempt(step, async () => {
      const until = Date.now() + GRAB_LOOK.forMs
      let rows = await rowsNow()
      while ([...turnedAway].some(([key, d]) => d.repeat && !d.keptOff && !d.held && !rows.has(key)) && mayAct() && Date.now() + GRAB_LOOK.everyMs <= until) {
        await new Promise((done) => setTimeout(done, GRAB_LOOK.everyMs))
        rows = await rowsNow()
      }
      // One that isn't listed yet when the time ends may be a moment later.
      const late = !mayAct()
      for (const [key, d] of turnedAway) {
        if (d.keptOff || d.held) continue
        if (!mayAct() && (late || rows.has(key))) {
          d.late = true
          if (d.repeat) d.repeat.note = "Somebody turned this same torrent down before, but there was no time left to remove it. The next call tries again."
          continue
        }
        if (!rows.has(key)) continue
        d.keptOff = await attempt(step, async () => {
          try { await sonarr(`/queue/${rows.get(key)}`, { method: "DELETE", query: { removeFromClient: true, blocklist: true, skipRedownload: true } }) }
          catch (e) { if ((await rowsNow()).has(key)) throw e }
          return true
        })
        if (!d.keptOff) continue
        removed = true
        keptOff.set(key, d)
        if (d.repeat) d.repeat.kept_off = true
        if (inFlight.includes(d.entry)) inFlight.splice(inFlight.indexOf(d.entry), 1)
        actions.push({ action: "kept_off_shelf", title: d.title, turned_down_as: d.as, download_id: d.id, note: "This copy was turned down before, so it was removed from the download client and put on the blocklist under this name too." })
      }
      // Sonarr leaves a torrent that was on the shelf before out of its queue, and shelves it again when it next starts.
      for (const [key, d] of turnedAway) if (d.repeat && !d.keptOff && !d.late && !d.held && !rows.has(key)) {
        d.unlisted = true
        d.repeat.note = "Somebody turned this same torrent down before, but Sonarr doesn't list the download, so it couldn't be removed. Sonarr can still put it on the shelf when it next starts, unless it is removed in the download client."
      }
    })
    const after = removed ? await itemBlocklist("series", seriesId).catch(() => undefined) : undefined
    if (after && !after.truncated) watchBlocklist(after, (id) => [turnedAway.get(id)?.title])
    return turnedAway
  }
  const followedAgain = (key, f, episodes) => {
    if (f.down) {
      namedFollowed.set(key, f.entry.title)
      asked.kept = true
    }
    actions.push({ action: "retrying_failed_torrent", title: f.entry.title, download_id: f.entry.download_id, episodes, ...(f.down ? { turned_down: true } : {}), ...(f.failure ? { failed_before: failureView(f.failure) } : {}) })
  }
  const followedLines = () => [...namedFollowed.values()].map((title) => `${title ?? "A download"} was turned down before and stays in the download client, because the asker said to.`)
  const turnedAwayLine = (d) => `${d.title ?? "A download"} is the same torrent that was turned down before${d.as && d.as !== d.title ? ` as ${d.as}` : ""}. ${d.held ? d.held : d.late ? "There was no time left to remove it, so Sonarr can still put it on the shelf until the next call removes it." : d.unlisted ? "Sonarr doesn't list the download, so it couldn't be removed: Sonarr can still put it on the shelf when it next starts, unless it is removed in the download client." : d.keptOff ? "It was removed from the download client again and stays off the shelf until somebody asks for it." : "It couldn't be turned away yet, so Sonarr could still put it on the shelf; the next call tries again."}`
  if (!wanted.length) {
    for (const [key, f] of namedHere) {
      const ids = namedFor(key).filter((id) => !lifted.has(id))
      if (ids.length && !(await attempt("remove from blocklist", async () => { await sonarr("/blocklist/bulk", { method: "DELETE", body: { ids } }); return true }))) continue
      ids.forEach((id) => lifted.add(id))
      if (ids.length) actions.push({ action: "removed_from_blocklist", title: f.entry.title, owner_words: ownerRetry })
      followedAgain(key, f, [])
    }
    const lines = [...followedLines(), ...[...new Map([...keptOff, ...await keepOff()]).values()].map(turnedAwayLine), ...shelvedLines()]
    const out = nothingMissing()
    return { ...out, actions, summary: [out.summary, ...lines].join(" "), ...(errors.length ? { errors } : {}) }
  }

  for (const h of held) {
    if (failedSinceGrab(historyKey({ downloadId: h.download_id, sourceTitle: h.title }))) continue
    const ids = wanted.map((e) => e.id).filter((id) => h.ids.includes(id) && !covered.has(id))
    if (!ids.length) continue
    inFlight.push({ title: h.title, download_id: h.download_id, episodes: ids.map((id) => sxe(byId.get(id))), state: "just_grabbed" })
    ids.forEach((id) => covered.add(id))
  }
  const passHeld = []
  // Search for everything not covered by a moving download, stalled ones included.
  const need = wanted.filter((e) => !covered.has(e.id))
  const searched = []
  const searchedSeasons = new Set()
  const searchedEpisodes = new Set()
  const candidates = new Map()
  const rejected = new Map()
  const blockedMatches = new Map()
  const failedMatches = new Map()
  const oversized = []
  const limits = await sizeLimits("series", seriesId)
  const inFlightTitles = new Set([...downloads.values()].map((d) => normalizeTitle(d.row?.title ?? d.title)).filter(Boolean))
  const queuedFor = (id) => { const d = id && downloads.get(String(id).toUpperCase()); return d?.row?.downloadId ? d : undefined }
  // Episodes a download in progress also holds, though it was grabbed for others.
  const alsoHeld = new Map()
  const noteAlsoHeld = (d, ids) => {
    if (stalled.some((x) => x.download_id === d.row.downloadId)) return
    ids.filter((id) => !d.ids.has(id)).forEach((id) => alsoHeld.set(id, d))
  }
  const failedGuid = (guid, ids) => failed.find((f) => ids.includes(f.episodeId) && history.some((h) =>
    h.data?.guid === guid && h.episodeId === f.episodeId && h.downloadId
    && String(h.downloadId).toUpperCase() === String(f.downloadId).toUpperCase()))
  // What each copy brought when it was fetched before. A copy that came without an episode is neither offered nor fetched for
  // it again, and one that was turned down waits until somebody asks for it, however either is listed.
  const shelf = need.length ? await attempt("read import history", async () => [...await readImports(), ...await seriesHistory(seriesId, "episodeFileDeleted")]) : []
  const without = []
  const torrentOf = new Map()
  // The name a listing's torrent was turned down under, when that is another one.
  const otherName = (r) => {
    const as = turnedDownAs(torrentOf.get(r.guid))
    return as && normalizeTitle(as) !== normalizeTitle(r.title) ? { turned_down_as: as } : {}
  }
  const isTurnedDown = (hash) => Boolean(hash) && refusing.includes(upper(hash))
  const consider = (raw) => {
    for (const row of Array.isArray(raw) ? raw : []) {
      const r = isTurnedDown(torrentHashes.get(row?.guid)) ? { ...row, infoHash: torrentHashes.get(row.guid) } : row
      if (!r?.guid || candidates.has(r.guid) || rejected.has(r.guid)) continue
      if (repeated.some((x) => x.guid === r.guid) || queuedRepeats.has(r.guid)) continue
      const m = matchReleaseToEpisodes(r, { seriesId, seriesTitle, seriesYear, wanted: need, have: [...have, ...heldHere], episodes, limits, twoWays: numbering.twoWays })
      const sameAsInFlight = inFlightTitles.has(normalizeTitle(r.title))
      const matched = m.would_match ?? m
      const past = matched.episode_ids && !sameAsInFlight && !queuedFor(r.infoHash) ? pastOf(r, matched.episode_ids, history, shelf ?? [], refused) : undefined
      if (past?.lacks.length) {
        if (!without.some((x) => normalizeTitle(x.title) === normalizeTitle(r.title))) without.push({ title: r.title ?? null, brought: past.brought, ids: past.lacks })
        matched.episode_ids = matched.episode_ids.filter((id) => !past.lacks.includes(id))
        if (!matched.episode_ids.length) { rejected.set(r.guid, { title: r.title ?? null, seeders: r.seeders ?? null, reason: "fetched_before_without_it" }); continue }
      }
      torrentOf.set(r.guid, upper(r.infoHash || failedGuid(r.guid, matched.episode_ids ?? [])?.downloadId))
      const asBlocked = { raw: r, ids: matched.episode_ids, basis: matched.basis, over: matched.over_size_limit, names: past?.names, past, known: Boolean(shelf) }
      if (!m.reject && past?.turnedDown) {
        blockedMatches.set(r.guid, asBlocked)
        rejected.set(r.guid, { title: r.title ?? null, seeders: r.seeders ?? null, reason: "turned_down_before", ...otherName(r) })
        continue
      }
      const previousFailure = !m.reject && (failedFor(r.infoHash, m.episode_ids) || failedGuid(r.guid, m.episode_ids))
      const queued = !m.reject && queuedFor(r.infoHash)
      const again = !m.reject && failedAgain.get(torrentOf.get(r.guid))
      if (m.would_match && m.reject === "over_size_limit") oversized.push({ raw: r, ids: m.would_match.episode_ids })
      else if (m.would_match && !sameAsInFlight && !queuedFor(r.infoHash)) blockedMatches.set(r.guid, asBlocked)
      if (m.reject || sameAsInFlight) { rejected.set(r.guid, { title: r.title ?? null, seeders: r.seeders ?? null, reason: sameAsInFlight ? "same_release_as_stalled_download" : m.reject }); continue }
      if (queued) {
        noteAlsoHeld(queued, m.episode_ids)
        rejected.set(r.guid, { title: r.title ?? null, seeders: r.seeders ?? null, reason: "same_torrent_as_queued_download", download_id: queued.row.downloadId })
        continue
      }
      if (again) again.ids = [...new Set([...again.ids, ...m.episode_ids])]
      if (again && !previousFailure) {
        rejected.set(r.guid, { title: r.title ?? null, seeders: r.seeders ?? null, reason: "same_torrent_as_queued_download", download_id: again.row.downloadId })
        continue
      }
      if (previousFailure) {
        rejected.set(r.guid, { title: r.title ?? null, seeders: r.seeders ?? null, reason: "same_torrent_failed_before", last_failure: failureView(previousFailure) })
        if (!again) torrentOf.set(r.guid, upper(previousFailure.downloadId))
        if (!again) failedMatches.set(r.guid, { raw: r, ids: m.episode_ids, basis: m.basis, failedBefore: previousFailure, past })
        continue
      }
      cacheRelease(`series:${r.guid}`, { ...releaseRow("series", r), service_id: seriesId, season_number: null, quality_raw: r.quality ?? null, languages_raw: r.languages ?? null })
      candidates.set(r.guid, { raw: r, ids: m.episode_ids, basis: m.basis })
    }
  }
  const seededFirst = (x, y) => Number((y.raw.seeders ?? 0) > 0) - Number((x.raw.seeders ?? 0) > 0) || y.ids.length - x.ids.length || (y.raw.seeders ?? 0) - (x.raw.seeders ?? 0)
  // Episodes a search answered for. Only for these does "no fresh copy" mean there is none.
  const answered = new Set()
  const searchTimeout = () => Math.max(5_000, Math.min(SEARCH_TIMEOUT_MS, remainingMs()))
  const hasSeededCandidate = (e) => [...candidates.values()].some((c) => (c.raw.seeders ?? 0) > 0 && c.ids.includes(e.id))
  const searchedAt = (key) => lastSearched.get(`${seriesId}:${key}`) ?? 0
  const markSearched = (key) => lastSearched.set(`${seriesId}:${key}`, Date.now())
  // Least recently searched first, so a deadline never starves the same seasons on every call.
  const seasons = [...new Set(need.map((e) => e.seasonNumber))].sort((x, y) => searchedAt(`s${x}`) - searchedAt(`s${y}`) || x - y)
  for (const s of seasons) {
    if (!timeLeft()) break
    searchedSeasons.add(s)
    markSearched(`s${s}`)
    searched.push(`Sonarr season search S${code2(s)}`)
    const rows = await attempt(`season search S${code2(s)}`, () => sonarr("/release", { query: { seriesId, seasonNumber: s }, timeoutMs: searchTimeout() }))
    if (rows !== undefined) need.filter((e) => e.seasonNumber === s).forEach((e) => answered.add(e.id))
    consider(rows)
  }
  const episodeOrder = need.filter((x) => !hasSeededCandidate(x)).sort((x, y) => searchedAt(`e${x.id}`) - searchedAt(`e${y.id}`))
  for (const e of episodeOrder.slice(0, MAX_EPISODE_SEARCHES)) {
    if (!timeLeft()) break
    searchedEpisodes.add(e.id)
    markSearched(`e${e.id}`)
    searched.push(`Sonarr episode search ${sxe(e)}`)
    const rows = await attempt(`episode search ${sxe(e)}`, () => sonarr("/release", { query: { episodeId: e.id }, timeoutMs: searchTimeout() }))
    if (rows !== undefined) answered.add(e.id)
    consider(rows)
  }

  // Episodes whose only matching releases are on the blocklist. With the owner's words such a
  // release joins the candidates and its blocklist entry is lifted only once it is actually being
  // grabbed (an unseeded one then waits for peers and is kept); without, it is reported.
  const covers = (id) => [...candidates.values()].some((c) => c.ids.includes(id))
  // A yes to one copy is no yes to another that was turned down: that one is taken back only when it is named by its ids.
  const retryFailed = ownerRetry && !named.size
  const isNamed = (ids) => (ids ?? []).some((id) => named.has(id))
  const mayTakeBack = (b, ids) => (named.size ? isNamed(ids) : !b.past.turnedDown)
  const blockedLeft = new Map()
  let unlisted = []
  const uncovered = (b) => b.ids.some((id) => !covers(id))
  const blocked = [...blockedMatches.values()]
  if (named.size || blocked.some(uncovered)) {
    const read = blocklistNow ?? (await attempt("read blocklist", () => itemBlocklist("series", seriesId)))
    const entries = read ?? []
    // Read once in a call, because taking a copy back changes the ids.
    if (read) asked.absent ??= [...named].filter((id) => !lifted.has(id) && !read.some((x) => x.id === id))
    const idsOf = (b) => entries.filter((x) => b.names.has(normalizeTitle(x.sourceTitle))).map((x) => x.id)
    unlisted = entries.filter((x) => named.has(x.id) && !blocked.some((b) => b.names.has(normalizeTitle(x.sourceTitle))))
    // The copy somebody named is the one they get, also when another would do.
    for (const { b, ids } of blocked.map((b) => ({ b, ids: idsOf(b), only: uncovered(b) })).filter((x) => x.only || (ownerRetry && isNamed(x.ids)))) {
      blockedLeft.set(b.raw.guid, { b, blocklist_ids: ids })
      if (ownerRetry && ids.length && b.known && mayTakeBack(b, ids)) {
        cacheRelease(`series:${b.raw.guid}`, { ...releaseRow("series", b.raw), ...(b.over ? { over_size_limit: true } : {}), service_id: seriesId, season_number: null, quality_raw: b.raw.quality ?? null, languages_raw: b.raw.languages ?? null })
        candidates.set(b.raw.guid, { ...b, blocklistIds: ids })
      }
    }
  }
  // A copy asked for again leaves the blocklist only once it is on the shelf or on its way. Sonarr can refuse to fetch what is
  // still listed there, so the entry may have to go first; when that doesn't help, `markAgain` puts it back.
  const torrentsOf = (c) => new Set([torrentOf.get(c.raw.guid), ...(c.past?.torrents ?? [])].filter(Boolean))
  const lift = async (c) => {
    const ids = (c.blocklistIds ?? []).filter((id) => !lifted.has(id))
    if (ids.length && !(await attempt("remove from blocklist", async () => { await sonarr("/blocklist/bulk", { method: "DELETE", body: { ids } }); return true }))) return false
    ids.forEach((id) => lifted.add(id))
    return ids.length > 0
  }
  const isLifted = (c) => Boolean(c.blocklistIds?.length) && c.blocklistIds.every((id) => lifted.has(id))
  const isMarked = (c) => Boolean(c.blocklistIds?.length) && !isLifted(c)
  const noteLift = (c) => actions.some((x) => x.action === "removed_from_blocklist" && x.title === (c.raw.title ?? null)) || actions.push({ action: "removed_from_blocklist", title: c.raw.title ?? null, owner_words: ownerRetry })
  const liftFor = async (c) => { if (await lift(c)) noteLift(c) }
  // Sonarr marks a copy through a grab in its history, one for each torrent of that name.
  const marksOf = (c) => {
    const own = history.filter((h) => h.downloadId && (torrentsOf(c).has(upper(h.downloadId)) || c.names?.has(normalizeTitle(h.sourceTitle))))
    const died = own.filter((h) => failed.some((f) => upper(f.downloadId) === upper(h.downloadId)))
    const newest = new Map()
    for (const h of died.length ? died : own) if (!(eventTime(newest.get(upper(h.downloadId)) ?? {}) >= eventTime(h))) newest.set(upper(h.downloadId), h)
    return [...newest.values()].map((h) => h.id)
  }
  let research = null
  /** Puts back an entry that was lifted for nothing. */
  const markAgain = async (c) => {
    // Its new entry has another id, which must not read as somebody having taken the old one off.
    const same = Object.keys(refusals.seen).filter((id) => refusals.seen[id].ids.some((x) => c.blocklistIds.includes(x)))
    for (const id of same) delete refusals.seen[id]
    if (same.length) saveRefusals(seriesId, (mine) => { for (const id of same) delete mine.seen[id] })
    const mark = async () => { for (const id of marksOf(c)) await attempt("put back on blocklist", () => sonarr(`/history/failed/${id}`, { method: "POST" })) }
    const setting = await withoutAutoRedownload(sonarr, mark).catch(async () => { await mark(); return null })
    if (!setting) research ??= "Sonarr's setting to look for another copy after a failed download couldn't be changed first, so it may fetch another one by itself."
    else if (setting.paused && !setting.restored) research = "Sonarr no longer looks for another copy by itself after a failed download, for any show: that setting was turned off for a moment and couldn't be turned on again. It is \"Redownload Failed\" in Sonarr's download client settings."
    const entries = await attempt("read blocklist", () => itemBlocklist("series", seriesId))
    c.markUnread = !entries
    if (!entries) return
    const idsFor = (names) => entries.filter((x) => names?.has(normalizeTitle(x.sourceTitle))).map((x) => x.id)
    for (const x of candidates.values()) if (x.blocklistIds) x.blocklistIds = idsFor(x.names)
    for (const x of blockedLeft.values()) x.blocklist_ids = idsFor(x.b.names)
  }
  // A torrent that failed before is fetched again only on the owner's words, and only for episodes nothing else covers.
  // One still in the client needs no new grab: from now on it counts as a download in progress.
  const resumed = new Set()
  // A torrent that is being tried again is not also reported as skipped or repeated, under any of its listings.
  const retried = (key) => {
    if (!key) return
    for (const [guid, id] of torrentOf) if (id === key) rejected.delete(guid)
    saveRepeat(seriesId, key, null, nowMs)
    for (let i = repeated.length - 1; i >= 0; i--) if (upper(repeated[i].download_id) === key) repeated.splice(i, 1)
  }
  const resume = (key, f, ids) => {
    ids.forEach((id) => resumed.add(id))
    retried(key)
    const episodes = ids.map((id) => sxe(byId.get(id)))
    if (!inFlight.includes(f.entry)) inFlight.push(f.entry)
    Object.assign(f.entry, { state: "retrying", episodes: [...new Set([...f.entry.episodes, ...episodes])], note: `This torrent ${f.down ? "was turned down" : "failed"} before and is being tried again because the asker said to.` })
    followedAgain(key, f, episodes)
  }
  // Copies taken only on the owner's words.
  const fresh = (c) => !c.failedBefore && !c.blocklistIds
  if (retryFailed) {
    const freshly = (id) => [...candidates.values()].some((c) => fresh(c) && c.ids.includes(id))
    for (const [key, f] of failedAgain) {
      if (refused(key)) continue
      // One that is also on the blocklist waits for its turn below, where its file may only need putting back.
      const listed = new Set([...candidates.values()].filter((c) => c.blocklistIds && torrentsOf(c).has(key)).flatMap((c) => c.ids))
      const ids = f.ids.filter((id) => !covered.has(id) && answered.has(id) && !freshly(id) && !listed.has(id))
      if (ids.length) resume(key, f, ids)
    }
  }
  // A turned-down copy that somebody named and that is in the client already is theirs, also when no search lists it.
  for (const [key, f] of namedHere) {
    const ids = f.ids.filter((id) => !covered.has(id))
    if (ids.length && [...candidates.values()].some((c) => c.blocklistIds && torrentsOf(c).has(key))) continue
    const own = namedFor(key)
    resume(key, f, ids)
    own.forEach((id) => found.add(id))
    await liftFor({ raw: { title: f.entry.title }, blocklistIds: own })
  }
  const failedOnly = [...failedMatches].filter(([, f]) => f.ids.some((id) => !resumed.has(id) && !covers(id)))
  if (retryFailed) {
    for (const [guid, f] of failedOnly) {
      cacheRelease(`series:${guid}`, { ...releaseRow("series", f.raw), service_id: seriesId, season_number: null, quality_raw: f.raw.quality ?? null, languages_raw: f.raw.languages ?? null })
      const ids = f.ids.filter((id) => answered.has(id))
      if (ids.length) candidates.set(guid, { ...f, ids })
    }
  }
  const heldBy = (c) => [...failedAgain].find(([k]) => torrentsOf(c).has(k))
  // A copy that was named first. Others taken only on the owner's words last, those still in the client before others; then seeded releases first, then the ones that cover the most, then the best seeded.
  const ranked = [...candidates.values()].sort((x, y) =>
    Number(isNamed(y.blocklistIds)) - Number(isNamed(x.blocklistIds)) || Number(fresh(y)) - Number(fresh(x)) || (fresh(x) ? 0 : Number(Boolean(heldBy(y))) - Number(Boolean(heldBy(x)))) || seededFirst(x, y))
  const remaining = new Set(need.map((e) => e.id).filter((id) => !resumed.has(id)))
  const stalledIds = new Set(stalled.flatMap((s) => s.ids))
  // Until a stall is confirmed on a later call, its episodes are not fetched a second time.
  const unconfirmedIds = new Set(stalled.filter((s) => !s.confirmed).flatMap((s) => s.ids))
  for (const s of stalled.filter((x) => !x.confirmed)) {
    s.alternative = ranked.some((c) => !c.failedBefore && (c.raw.seeders ?? 0) > 0 && s.ids.every((id) => c.ids.includes(id)))
  }
  const deferred = new Set()
  // The history has a grab before Sonarr answers it, so only a failed or late read is worth another look.
  const grabId = async (guid) => {
    const until = Date.now() + GRAB_LOOK.forMs
    for (;;) {
      const rows = await grabRecords("series", seriesId).catch(() => [])
      const row = rows.find((h) => h.data?.guid === guid && !grabsBefore.has(h.id))
      if (row) return { id: row.downloadId ?? null, grab: Math.max(...rows.filter((h) => h.downloadId === row.downloadId).map((h) => h.id)) }
      if (!mayAct() || Date.now() + GRAB_LOOK.everyMs > until) return { id: null }
      await new Promise((done) => setTimeout(done, GRAB_LOOK.everyMs))
    }
  }
  // Many listings don't say which torrent they are, so one that was turned down can come back under another name. Sonarr may put it on
  // the shelf by itself once it is fetched, so a copy is looked up right before it would be, and another one is taken instead.
  const canLookUp = refusing.some((id) => /^[0-9A-F]{40}$/u.test(id))
  const passedOver = new Set()
  const askedFor = (c) => Boolean(c.blocklistIds) && named.size > 0
  // Looking takes only the time that no fetch still to come needs, in this pass or, when it can't make them all, in the next. The last one
  // has to end with time left to take a turned-down copy off again.
  const searchMs = Date.now() - startedAt
  let slowestFetch = 0
  const spareMs = (rank) => {
    const others = ranked.slice(rank).filter((o) => o.ids.some((id) => remaining.has(id)))
    const all = Math.min(others.length, new Set(others.flatMap((o) => o.ids.filter((id) => remaining.has(id)))).size)
    const now = Math.min(all, FILL_MAX_GRABS - attempts), each = slowestFetch || FETCH_GUESS_MS
    const left = remainingMs() + FILL_ACTION_GRACE_MS - each - GRAB_LOOK.forMs
    const here = left - (now - 1) * each
    const later = lastPass || all === now ? 0 : Math.min(remainingMs() - FILL_MIN_PASS_MS - now * each, left - searchMs - (all - 1) * each)
    return (later > 0 ? Math.min(here, later) : here) - LINK_MIN_MS
  }
  const isTurnedDownListing = async (rank, c) => {
    if (!canLookUp || c.raw.infoHash || askedFor(c)) return false
    return isTurnedDown(await listedTorrent(c.raw, Math.min(LINK_TIMEOUT_MS, spareMs(rank)), unlimited))
  }
  // Only the note of the fetch just tried: an earlier one of the same listing was still his own.
  const changeNote = (note, change) => { if (note) saveRefusals(seriesId, (mine) => { mine.grabs = mine.grabs.flatMap((n) => (n.guid === note.guid && n.at === note.at && n.after === note.after ? change(n) : [n])) }) }
  const forgetGrab = (note) => changeNote(note, () => [])
  // The files a copy brought before, put on the shelf again from where the download client keeps them. Only an import after the
  // torrent's last grab counts: Sonarr doesn't say whether one fetched since is finished. Asked by path, since Sonarr forgets a
  // failed download when it restarts, and copied, so the client keeps seeding its own.
  const putBack = async (c, ids) => {
    const files = new Map()
    const whys = new Map(ids.map((id) => [id, "Sonarr has no record of a finished file for it"]))
    // One reason when it is the same for all, else one for each.
    const why = (left) => {
      const by = new Map()
      for (const id of left) by.set(whys.get(id), [...(by.get(whys.get(id)) ?? []), sxe(byId.get(id))])
      return [...by].map(([w, codes]) => (by.size > 1 ? `for ${codes.join(", ")} ${w}` : w)).join(", and ")
    }
    for (const id of ids) {
      const h = (shelf ?? []).filter((x) => x.eventType === "downloadFolderImported" && x.episodeId === id && torrentsOf(c).has(upper(x.downloadId)) && x.data?.droppedPath)
        .sort((x, y) => eventTime(y) - eventTime(x))[0]
      if (!h || history.some((g) => upper(g.downloadId) === upper(h.downloadId) && eventTime(g) > eventTime(h))) continue
      const path = h.data.droppedPath
      files.set(path, { downloadId: h.downloadId, ids: [...(files.get(path)?.ids ?? []), id] })
    }
    if (!files.size) return { ids: [], why }
    const rows = []
    let late = false
    for (const [path, f] of files) {
      if (!mayAct()) { late = true; break }
      const list = await sonarr("/manualimport", { query: { folder: path, filterExistingFiles: false } }).catch(() => [])
      const r = (Array.isArray(list) ? list : []).find((x) => x.path === path && x.quality)
      if (r) rows.push({ r, ...f })
      else for (const id of f.ids) whys.set(id, "the file it brought before is no longer there")
    }
    if (!rows.length) return { ids: [], late, why }
    const own = rows.flatMap((x) => x.ids)
    const busy = (await sonarr("/command").catch(() => [])) ?? []
    let running = Array.isArray(busy) && busy.some((x) => x.name === "ManualImport" && ["queued", "started"].includes(x.status) && (x.body?.files ?? []).some((f) => files.has(f.path)))
    let ended
    if (!running) {
      const command = await attempt(`put back ${c.raw.title}`, () => sonarr("/command", { method: "POST", body: { name: "ManualImport", importMode: "copy", files: rows.map(({ r, downloadId, ids: episodeIds }) => ({
        path: r.path, seriesId, episodeIds, quality: r.quality, languages: r.languages, releaseGroup: r.releaseGroup ?? "", indexerFlags: r.indexerFlags ?? 0, releaseType: r.releaseType ?? "unknown", downloadId })) } }))
      if (!command?.id) { own.forEach((id) => whys.set(id, "Sonarr didn't take the file it brought before")); return { ids: [], late, why } }
      ended = await endedCommand(command.id, Math.min(PUT_BACK_MS, remainingMs() + FILL_ACTION_GRACE_MS))
      running = !ended
    }
    // The shelf decides, not the command: after a restart Sonarr imports the file and still calls the command failed.
    const now = await attempt("read episodes", () => seriesEpisodes(seriesId)) ?? []
    const back = own.filter((id) => now.some((e) => e.id === id && e.hasFile))
    if (!running) for (const id of own) if (!back.includes(id)) whys.set(id, `Sonarr couldn't import the file it brought before${ended.message ? ` (${ended.message})` : ""}`)
    return { ids: running ? own : back, late, why, running: running && back.length < own.length, downloadId: rows[0].downloadId }
  }
  // A client can accept a torrent it already has, while Sonarr goes on ignoring it as one that failed. False only when Sonarr
  // looked at its clients again and still doesn't show it.
  const followed = async (key) => {
    const until = Date.now() + GRAB_LOOK.forMs
    let looked = false
    for (;;) {
      const c = await sonarr("/command", { method: "POST", body: { name: "RefreshMonitoredDownloads" } }).catch(() => null)
      const done = c?.id ? await endedCommand(c.id, Math.max(0, until - Date.now())) : null
      const rows = await itemQueue("series", seriesId).catch(() => null)
      if (!rows || rows.some((r) => upper(r.downloadId) === key)) return true
      looked ||= done?.status === "completed"
      if (!mayAct() || Date.now() + GRAB_LOOK.everyMs > until) break
      await new Promise((r) => setTimeout(r, GRAB_LOOK.everyMs))
    }
    const known = new Set((shelf ?? []).map((h) => h.id))
    return !looked || (await seriesHistory(seriesId, "downloadFolderImported").catch(() => [])).some((h) => upper(h.downloadId) === key && !known.has(h.id))
  }
  // What Sonarr's refusal says about the torrent. qBittorrent turns away one it already has without saying so, and Sonarr then
  // reports a failed connection or a torrent that couldn't be added. Sonarr's own test of that client tells the first from an outage.
  // Sonarr's own refusals are a 4xx, a 500 or its 503 while it starts. Any other 5xx, or a web page, comes from something in front of it,
  // so the fetch may have gone through.
  const unanswered = (e) => /_(?:no_reply|reply_cut_short|bad_reply|http_5(?!00)\d\d)$/u.test(e.code ?? "") && !/is starting up/iu.test(e.body ?? "")
  const readRefusal = async (e, c) => {
    if (unanswered(e)) return { kind: "unknown", said: e.message }
    const said = (/"message":\s*"((?:[^"\\]|\\.)*)/u.exec(e.message)?.[1] ?? e.message).replace(/\\[\s\S]*$/u, "").replace(/[\s.]+$/u, "")
    if (/already (?:in session|exist|added)|duplicate torrent/iu.test(e.message)) return { kind: "in_client", said }
    if (e.code === "sonarr_http_409") return { kind: "indexer", said }
    const unreached = /(?:failed|unable) to connect|authenticat|log ?in/iu.test(said)
    if (!unreached && !/failed to add torrent/iu.test(said)) return { kind: "other", said }
    const works = !unreached || (/to qBittorrent/iu.test(said) && await clientWorks("QBittorrent"))
    if (works === false) return { kind: "client_down", said }
    return { kind: works && [...torrentsOf(c)].some((k) => grabbedFor.has(k)) ? "maybe_in_client" : "not_taken", said }
  }
  // Sonarr answers 400 when any of its clients fails, with a result for each. Null when it doesn't tell.
  const clientWorks = async (implementation) => {
    const [clients, tests] = await Promise.all([sonarr("/downloadclient").catch(() => null),
      sonarr("/downloadclient/testall", { method: "POST" }).catch((e) => { try { return JSON.parse(e.body) } catch { return null } })])
    if (!Array.isArray(clients) || !Array.isArray(tests)) return null
    const own = clients.filter((x) => x.enable && x.implementation === implementation).map((x) => tests.find((t) => t.id === x.id))
    return own.length && own.every(Boolean) ? own.every((t) => t.isValid) : null
  }
  const ONCE_GONE = "It can be fetched again only once that torrent is gone from there, and this tool doesn't remove it. If none of your other tools reaches the download client, say so plainly and offer another copy. Never remove it unless the asker says to, and never send anybody to remove it by hand."
  const whyRefused = ({ kind, said }, why) => ({
    in_client: `Its torrent is still in the download client, which doesn't take the same one twice, and ${why}. ${ONCE_GONE}`,
    maybe_in_client: `The download client didn't take it (Sonarr says: ${said}), most likely because it still has this torrent, and ${why}. If so: ${ONCE_GONE}`,
    client_down: `Sonarr couldn't hand it to the download client: ${said}. That is about the client, not about this copy.`,
    not_taken: `The download client didn't take it (Sonarr says: ${said}), and ${why}. Sonarr doesn't say whether the client is failing or already has this torrent.`,
    indexer: `Sonarr couldn't get it from the indexer: ${said}, and ${why}. The link there may be dead, or the download client may still have its torrent; Sonarr doesn't say which.`,
    unknown: `Sonarr didn't answer (${said}), and no download of it has been seen, so whether it is being fetched isn't known. Look again in a few minutes before anything else is fetched for this.`,
    other: `Sonarr couldn't fetch it again: ${said}.`,
  })[kind]
  // Each copy is reported once, under whichever of its listings was tried last.
  const triedFor = new Map()
  const sameCopy = (x, c) => x.guid === c.raw.guid || normalizeTitle(x.title) === normalizeTitle(c.raw.title)
  const forget = (c) => { for (let i = notBack.length - 1; i >= 0; i--) if (sameCopy(notBack[i], c)) notBack.splice(i, 1) }
  const couldNot = (c, ids, why, more = {}) => {
    forget(c)
    rejected.delete(c.raw.guid)
    const x = { guid: c.raw.guid, title: c.raw.title ?? null, episodes: ids.map((id) => sxe(byId.get(id))), why, ...more }
    notBack.push(x)
    triedFor.set(x, c)
  }
  const backOnShelf = new Set()
  const settled = (c) => {
    forget(c)
    blockedLeft.delete(c.raw.guid)
    for (const [g, x] of blockedLeft) if (normalizeTitle(x.b.raw.title) === normalizeTitle(c.raw.title)) blockedLeft.delete(g)
  }
  // Copies Sonarr may be fetching though its answer got lost.
  const unsure = []
  let attempts = 0
  let grabs = 0
  const waitsAgain = new Set()
  const onlyNamed = new Set(waits.flatMap((w) => w.open))
  for (const [rank, c] of ranked.entries()) {
    const seeded = (c.raw.seeders ?? 0) > 0
    // An unseeded release is no better than a stalled download: never fetch those episodes twice that way.
    let ids = c.ids.filter((id) => remaining.has(id) && !unconfirmedIds.has(id) && (seeded || !stalledIds.has(id)) && (askedFor(c) || !onlyNamed.has(id)))
    if (!ids.length || !c.raw.quality) continue
    const full = attempts >= FILL_MAX_GRABS
    if (!full && mayAct() && await isTurnedDownListing(rank, c)) {
      // The next pass knows this one: it searches for these episodes by themselves, and offers it if there is nothing else.
      ids.forEach((id) => passedOver.add(id))
      candidates.delete(c.raw.guid)
      consider([c.raw])
      continue
    }
    if (full || !mayAct()) { ids.forEach((id) => deferred.add(id)); cutShort ||= !mayAct(); continue }
    const note = refusing.length && !askedFor(c) ? { guid: c.raw.guid, after: Math.max(0, ...grabsBefore), at: Date.now(), ...(ownerRetry && named.size ? { named: [...named] } : {}) } : null
    if (note) saveRefusals(seriesId, (mine) => { mine.grabs.push(note) })
    const lostIt = () => changeNote(note, (n) => [{ ...n, lostAt: Date.now() }])
    const body = { guid: c.raw.guid, indexerId: c.raw.indexerId, seriesId, episodeIds: ids, shouldOverride: true, quality: c.raw.quality, languages: Array.isArray(c.raw.languages) ? c.raw.languages : [] }
    const post = async () => (await sonarr("/release", { method: "POST", body })) ?? {}
    const askedAt = Date.now()
    let res
    let sentNothing = false
    if (fresh(c)) {
      res = await post().catch(async (e) => {
        if (unanswered(e)) {
          if ((await grabId(c.raw.guid)).id) return {}
          lostIt()
          unsure.push({ title: c.raw.title ?? null, episodes: ids.map((id) => sxe(byId.get(id))) })
          ids.forEach((id) => remaining.delete(id))
        } else sentNothing = true
        errors.push({ step: `grab ${c.raw.title}`, error: e.code ?? "failed", message: e.message })
        return undefined
      })
    } else {
      if (notBack.some((x) => x.guid === c.raw.guid)) continue
      const back = await putBack(c, ids)
      if (back.ids.length) {
        const episodes = back.ids.map((id) => sxe(byId.get(id)))
        if (back.running) markAsked(back.downloadId)
        if (back.running) inFlight.push({ title: c.raw.title ?? null, download_id: back.downloadId, episodes, state: "importing", note: "Its file is being put back on the shelf. It stays on the blocklist until then; the next media_fill_missing for this show takes it off once the file is there." })
        else {
          back.ids.forEach((id) => backOnShelf.add(id))
          actions.push({ action: "put_back_on_shelf", title: c.raw.title ?? null, download_id: back.downloadId, episodes })
          retried(upper(back.downloadId))
        }
        back.ids.forEach((id) => remaining.delete(id))
        const held = failedAgain.get(upper(back.downloadId))
        if (held) {
          held.ids = held.ids.filter((id) => !back.ids.includes(id))
          held.entry.episodes = held.ids.map((id) => sxe(byId.get(id)))
          if (!held.ids.length && inFlight.includes(held.entry)) inFlight.splice(inFlight.indexOf(held.entry), 1)
        }
        ids = ids.filter((id) => !back.ids.includes(id))
        rejected.delete(c.raw.guid)
        if (!ids.length) {
          if (!back.running) { await liftFor(c); settled(c) }
          continue
        }
        body.episodeIds = ids
      }
      if (back.late) { ids.forEach((id) => deferred.add(id)); cutShort = true; continue }
      const [heldKey, inQueue] = heldBy(c) ?? []
      if (inQueue) {
        resume(heldKey, inQueue, ids)
        await liftFor(c)
        settled(c)
        rejected.delete(c.raw.guid)
        ids.forEach((id) => remaining.delete(id))
        continue
      }
      let refusal
      const fetchAgain = async () => {
        try { return await post() } catch (e) {
          refusal = await readRefusal(e, c)
          refusal.error = e
          sentNothing = refusal.kind !== "unknown"
          // It may have gone through though the answer got lost.
          if (refusal.kind !== "unknown") return undefined
          if ((await grabId(c.raw.guid)).id) return {}
          lostIt()
          return undefined
        }
      }
      res = await fetchAgain()
      // Sonarr can refuse what is still on its blocklist, so the entry goes first, unless the refusal was about something else.
      if (!res && ["indexer", "other"].includes(refusal.kind) && await lift(c)) res = await fetchAgain()
      if (!res) {
        // A download that did start would end if its torrent were marked now.
        if (isLifted(c) && refusal.kind !== "unknown") await markAgain(c)
        if (["client_down", "not_taken", "unknown", "other"].includes(refusal.kind)) errors.push({ step: `grab ${c.raw.title}`, error: refusal.error.code ?? "failed", message: refusal.error.message })
        couldNot(c, ids, whyRefused(refusal, back.why(ids)), /in_client$/u.test(refusal.kind) ? { in_client: true } : refusal.kind === "unknown" ? { outcome_unknown: true } : {})
        // It may be on its way, so nothing else is fetched for these now.
        if (refusal.kind === "unknown") ids.forEach((id) => remaining.delete(id))
      }
    }
    if (!res) {
      // Sonarr said no, so there is no fetch of ours to remember. A silent Sonarr may still have done it.
      if (sentNothing) forgetGrab(note)
      slowestFetch = Math.max(slowestFetch, Date.now() - askedAt)
      continue
    }
    if (!fresh(c)) forget(c)
    attempts += 1
    const { id: downloadId, grab } = await grabId(c.raw.guid)
    slowestFetch = Math.max(slowestFetch, Date.now() - askedAt)
    const key = String(downloadId ?? "").toUpperCase()
    // Somebody can name a turned-down copy that no listing could be told to be, so only the fetch shows it's theirs.
    const theirs = isTurnedDown(key) && (askedFor(c) || askedNow(key) || askedSince(key))
    const down = isTurnedDown(key) && !theirs
    if (theirs) namedFor(key).forEach((id) => found.add(id))
    if (key && !down) forgetGrab(note)
    if (theirs) markAsked(key)
    const again = failedAgain.get(key)
    const previousFailure = failedFor(downloadId, ids) || c.failedBefore
    // A listing can turn out to be the failed torrent only once grabbed. With the owner's words that is the retry, for the episodes no fresh copy is left for.
    const retryIds = down ? [] : theirs || !(previousFailure || again) || !fresh(c) ? ids
      : ownerRetry && !refused(downloadId) ? ids.filter((id) => !ranked.slice(rank + 1).some((o) => fresh(o) && o.ids.includes(id))) : []
    const queued = queuedFor(downloadId) ?? (previousFailure || retryIds.length || down ? undefined : again)
    if (key && grabbedFor.has(key) && (previousFailure || !fresh(c)) && retryIds.length && !again && !queued && !(await followed(key))) {
      // The mark for a fill's own grab keeps this one from ending a refusal, and from counting as on its way.
      saveRepeat(seriesId, key, grab, nowMs)
      markAsked(key)
      waitsAgain.add(key)
      saveRefusals(seriesId, (mine) => { mine.waits[key] = { at: refusals.asked[key], title: c.raw.title ?? null, ids: [...new Set([...(mine.waits[key]?.ids ?? []), ...retryIds])] } })
      // Marking it now would end this download too, so an entry that had to go first stays off.
      couldNot(c, retryIds, "The download client has its torrent, but Sonarr goes on ignoring that download, because it failed before, until Sonarr restarts. After a restart it reaches the shelf by itself once it is complete. Asking for it again before that changes nothing.", { waits_for_sonarr_restart: true })
      retryIds.forEach((id) => remaining.delete(id))
      continue
    }
    if (c.blocklistIds) {
      if (isLifted(c)) noteLift(c)
      else await liftFor(c)
      settled(c)
    }
    if (queued) {
      queuedRepeats.add(c.raw.guid)
      if (queued === again) saveRepeat(seriesId, key, grab, nowMs)
      else noteAlsoHeld(queued, ids)
      actions.push({ action: "repeated_queued_torrent", title: c.raw.title ?? null, download_id: downloadId,
        episodes: ids.map((id) => sxe(byId.get(id))), note: "This is the same torrent already in the queue, not a replacement." })
      continue
    }
    if (!retryIds.length) {
      const repeat = { action: "repeated_failed_torrent", guid: c.raw.guid, title: c.raw.title ?? null, download_id: downloadId,
        episodes: ids.map((id) => sxe(byId.get(id))), ...(previousFailure ? { last_failure: failureView(previousFailure) } : {}),
        ...(down ? { turned_down: true, turned_down_as: turnedDownAs(downloadId), note: "Somebody turned this same torrent down before, so it isn't put on the shelf." }
          : { note: "The same torrent failed before. It was not removed from the download client; no data was removed." }) }
      actions.push(repeat)
      repeated.push(repeat)
      saveRepeat(seriesId, downloadId, grab, nowMs)
      continue
    }
    ids = retryIds
    if (theirs && !c.blocklistIds) await liftFor({ raw: c.raw, blocklistIds: namedFor(key) })
    if (again) {
      resume(key, again, ids)
      rejected.delete(c.raw.guid)
      ids.forEach((id) => remaining.delete(id))
      continue
    }
    if (theirs || previousFailure || !fresh(c)) retried(key || torrentOf.get(c.raw.guid))
    else if (downloadId) saveRepeat(seriesId, downloadId, null, nowMs)
    grabs += 1
    rejected.delete(c.raw.guid)
    for (const x of notBack) if (!sameCopy(x, c) && ids.some((id) => x.episodes.includes(sxe(byId.get(id))))) x.fetched_instead = c.raw.title ?? null
    ids.forEach((id) => remaining.delete(id))
    actions.push({ action: "grabbed", ...(previousFailure ? { failed_before: failureView(previousFailure) } : {}), title: c.raw.title ?? null, indexer: c.raw.indexer ?? null, seeders: c.raw.seeders ?? null, matched_by: c.basis,
                   episodes: ids.map((id) => sxe(byId.get(id))), download_id: downloadId, ...(seeded ? {} : { may_never_finish: true }),
                   ...(downloadId ? {} : { note: "Sonarr's history didn't show which download this became, so it couldn't be compared with earlier ones. Nothing was removed for it." }) })
    inFlight.push({ title: c.raw.title ?? null, download_id: downloadId, episodes: ids.map((id) => sxe(byId.get(id))), state: "just_grabbed" })
    passHeld.push({ title: c.raw.title ?? null, download_id: downloadId, ids })
    // Only after the replacement is grabbed, and only for a confirmed stall it fully covers with a seeded release known to be another torrent that hasn't failed.
    if (!seeded || !downloadId || previousFailure) continue
    for (const s of stalled.filter((x) => !x.replaced && x.confirmed && x.ids.every((id) => ids.includes(id)))) {
      const removed = await attempt(`blocklist ${s.title}`, async () => { await sonarr(`/queue/${s.queue_id}`, { method: "DELETE", query: { removeFromClient: true, blocklist: true, skipRedownload: true } }); return true })
      if (!removed) continue
      s.replaced = true
      noteCleared("series", seriesId, s.row, queue, nowMs, s.ids)
      actions.push({ action: "blocklisted_stalled", title: s.title, percent: s.percent, stall: s.stall })
    }
  }
  const turnedAway = await keepOff()
  const unknown = new Set(notBack.filter((x) => x.outcome_unknown).flatMap((x) => x.episodes))
  for (const w of waits.filter((x) => x.open.length)) {
    const taken = waitsAgain.has(w.key) ? [] : w.open.filter((id) => !remaining.has(id) && !unknown.has(sxe(byId.get(id))))
    w.open.forEach((id) => remaining.delete(id))
    if (!taken.length) continue
    w.entry.episodes = w.ids.filter((id) => !taken.includes(id)).map((id) => sxe(byId.get(id)))
    if (!w.entry.episodes.length) inFlight.splice(inFlight.indexOf(w.entry), 1)
    saveRefusals(seriesId, ({ waits: kept }) => {
      if (!kept[w.key]) return
      kept[w.key].ids = kept[w.key].ids.filter((id) => !taken.includes(id))
      if (!kept[w.key].ids.length) delete kept[w.key]
    })
  }
  for (const id of passedOver) if (remaining.has(id)) deferred.add(id)
  for (const [x, c] of triedFor) {
    if (!notBack.includes(x) || !c.blocklistIds) continue
    if (c.markUnread) { x.why += " Whether it is on the blocklist again couldn't be read."; continue }
    const marked = isMarked(c)
    if (!marked) noteLift(c)
    Object.assign(x, { still_on_blocklist: marked, ...(c.past?.turnedDown ? { turned_down: marked } : {}) })
  }
  // Whoever named a copy hears that it is gone, also when another was fetched.
  for (const x of unlisted) {
    if (!grabs || found.has(x.id) || notBack.some((y) => y.blocklist_id === x.id)) continue
    const own = (x.episodeIds ?? []).filter((id) => byId.has(id)).map((id) => sxe(byId.get(id)))
    const instead = actions.filter((y) => y.action === "grabbed" && (!own.length || own.some((code) => y.episodes.includes(code))))
    const other = instead.filter((y) => normalizeTitle(y.title) !== normalizeTitle(x.sourceTitle))
    notBack.push({ blocklist_id: x.id, title: x.sourceTitle ?? null, episodes: own.length ? own : [...new Set(instead.flatMap((y) => y.episodes))],
      why: instead.length > other.length ? "That torrent wasn't among the copies this look could fetch. One with the same name, which seems to be another torrent, was fetched." : "It wasn't among the copies this look could fetch.",
      still_on_blocklist: true, ...(other.length ? { fetched_instead: other.map((y) => y.title).join("; ") } : {}) })
  }
  // For an episode that was just fetched, a blocklisted copy is no longer the only one.
  for (const [guid, { b }] of blockedLeft) {
    b.ids = b.ids.filter((id) => remaining.has(id))
    if (!b.ids.length) blockedLeft.delete(guid)
  }
  // One that was listed too, but whose turn didn't come because another download for its episodes may still move.
  for (const [key, f] of namedHere) if (f.entry.state === "turned_down" && inFlight.includes(f.entry)) {
    resume(key, f, [])
    await liftFor({ raw: { title: f.entry.title }, blocklistIds: namedFor(key) })
    for (const c of candidates.values()) if (c.blocklistIds && torrentsOf(c).has(key)) settled(c)
  }
  for (const s of stalled.filter((x) => !x.replaced)) {
    const alsoGrabbed = s.ids.every((id) => !remaining.has(id))
    s.alsoGrabbed = alsoGrabbed
    inFlight.push({ title: s.title, download_id: s.download_id, episodes: s.episodes, percent: s.percent, queue_id: s.queue_id, added: s.added, state: "stalled", stall: s.stall,
                    ...(s.confirmed ? {} : { stall_confirmed: false, ...(s.alternative ? { seeded_alternative: true } : {}) }),
                    note: !s.confirmed && s.alternative ? "A seeded alternative exists; a later call replaces this download once the stall is confirmed (no progress for 30 minutes)."
                      : alsoGrabbed ? "Releases for some of these episodes were grabbed; this download was kept for the rest."
                      : "No other usable release was found, so this download was kept in case peers return." })
    s.ids.forEach((id) => remaining.delete(id))
  }

  for (const [id, d] of alsoHeld) {
    if (!remaining.delete(id)) continue
    let entry = inFlight.find((x) => x.download_id === d.row.downloadId)
    if (!entry) inFlight.push(entry = { title: d.row.title ?? null, download_id: d.row.downloadId, episodes: [], state: "downloading" })
    entry.also_holds = [...(entry.also_holds ?? []), sxe(byId.get(id))]
  }

  const open = need.filter((e) => remaining.has(e.id) && !deferred.has(e.id))
  const unsearched = open.filter((e) => !searchedSeasons.has(e.seasonNumber) && !searchedEpisodes.has(e.id))
  const notFound = open.filter((e) => !unsearched.includes(e)).map(code)
  const timing = inFlight.filter((x) => x.seeded_alternative)
  const stuck = inFlight.filter((x) => x.state === "stalled" && !x.seeded_alternative)
  let evidence
  if ((notFound.length || stuck.length) && timeLeft()) {
    // What exists on the indexers under any name, so a "can't find it" is backed by a listing. Best effort.
    evidence = []
    const target = notFound.length ? need.filter((e) => notFound.some((n) => n.episode_id === e.id)) : wanted
    const ys = [...new Set(target.map((e) => e.airDate?.slice(0, 4)).filter(Boolean))].slice(0, 2)
    const scene = [...new Set(target.map((e) => e.sceneSeasonNumber).filter((n) => Number.isInteger(n)))].slice(0, 1)
    const queries = [...(ys.length ? ys : [""]).map((y) => `${seriesTitle} ${y}`.trim()), ...scene.map((n) => `${seriesTitle} S${code2(n)}`)]
    for (const q of queries) {
      if (!timeLeft()) break
      const raw = await attempt(`indexer evidence "${q}"`, () => prowlarr("/search", { query: { query: q, type: "search", limit: 100 }, timeoutMs: searchTimeout() }))
      if (!Array.isArray(raw)) continue
      // Indexers answer free text loosely ("Vegas Kite Prizefight"); keep only releases named for this series.
      const own = raw.filter((r) => hasWord(normalizeTitle(r.title), seriesBaseTitle(seriesTitle)))
      const rows = own.sort((x, y) => (y.seeders ?? -1) - (x.seeders ?? -1)).slice(0, FILL_EVIDENCE_ROWS)
      evidence.push({ query: q, results: own.length, top: rows.map((r) => ({ title: r.title ?? null, seeders: r.seeders ?? null, indexer: r.indexer ?? null })) })
    }
  }
  const blockedReport = []
  for (const { b, blocklist_ids } of blockedLeft.values()) {
    if (blockedReport.some((x) => normalizeTitle(x.title) === normalizeTitle(b.raw.title))) continue
    blockedReport.push({ title: b.raw.title ?? null, seeders: b.raw.seeders ?? null, ...(b.over ? { over_size_limit: `${sizeGb(b.raw.size)} GB` } : {}), episodes: b.ids.map((id) => sxe(byId.get(id))), blocklist_ids,
                         ...(b.past.fetched ? { fetched_before: b.past.fetched } : {}), ...(b.past.turnedDown ? { turned_down: true, ...otherName(b.raw) } : {}) })
  }
  // Seeded copies he may take only with the owner's yes. The next house_sweep reads them and puts each in the digest.
  const openIds = new Set(open.map((e) => e.id))
  // One that was turned down waits until somebody asks for it, and one whose history can't be read waits for the next look.
  const choices = [...blockedLeft.values()].filter(({ b, blocklist_ids }) => (b.raw.seeders ?? 0) > 0 && b.known && !b.past.turnedDown && blocklist_ids.length && b.ids.some((id) => openIds.has(id)))
    .sort((x, y) => y.b.raw.seeders - x.b.raw.seeders)
    .map(({ b, blocklist_ids }) => ({ blocklist_ids, seeders: b.raw.seeders, fetched: b.past.fetched, episode_ids: b.ids.filter((id) => openIds.has(id)) }))
  saveChoices(seriesId, choices, scope, nowMs)
  const blockedCodes = new Set(blockedReport.flatMap((x) => x.episodes))
  // Episodes with no copy left but ones over the size limit, smallest first.
  const tooBig = oversized.map(({ raw, ids }) => ({ title: raw.title ?? null, size_gb: sizeGb(raw.size), seeders: raw.seeders ?? null,
    episodes: notFound.filter((e) => ids.includes(e.episode_id) && !blockedCodes.has(e.code)).map((e) => e.code) }))
    .filter((x) => x.episodes.length).sort((x, y) => x.size_gb - y.size_gb)
  const cannotHold = without.map(({ title, brought, ids }) => ({ title, episodes_it_brought: brought, episodes: notFound.filter((e) => ids.includes(e.episode_id)).map((e) => e.code) })).filter((x) => x.episodes.length)
  const tooBigCodes = [...new Set(tooBig.flatMap((x) => x.episodes))]
  const tried = new Set(notBack.filter((x) => !x.blocklist_id).flatMap((x) => x.episodes))
  const onlyNumbered = [...rejected.values()].some((r) => r.reason === NUMBER_SAYS_NOTHING) ? [...numbering.twoWays].filter((n) => notFound.some((e) => byId.get(e.episode_id)?.seasonNumber === n)) : []
  const nowhere = notFound.filter((e) => !blockedCodes.has(e.code) && !tried.has(e.code) && !tooBigCodes.includes(e.code))
  const incomplete = cutShort || deferred.size > 0 || unsearched.length > 0 || !timeLeft() || errors.length > 0
  noteStallLooks(stalled, !incomplete, nowMs)
  const moving = inFlight.filter((x) => !["stalled", "failed_before", "turned_down", "waits_for_sonarr_restart"].includes(x.state)).length
  const unseeded = actions.filter((x) => x.action === "grabbed" && x.may_never_finish)
  const knownFailures = [...rejected.values()].filter((r) => r.reason === "same_torrent_failed_before")
  const retriedFailures = actions.filter((x) => x.failed_before)
  const sameFailure = (title, f) => `${title ?? "A release"} is the same torrent that failed before${f.date ? ` on ${f.date}` : ""}${f.reason ? `: ${f.reason}` : ""}`
  const repeatedFailures = repeated.filter((x) => !x.turned_down)
  const onShelf = have.length + backOnShelf.size
  const stillMissing = wanted.length - backOnShelf.size
  // One that this call itself found out about is already told in notBack.
  const waitsNow = waits.map(({ entry, restarted }) => ({ title: entry.title, episodes: entry.episodes, restarted })).filter((x) => x.episodes.length && !notBack.some((n) => n.waits_for_sonarr_restart && n.title === x.title))
  const summary = [
    heldLine,
    `${onShelf} of ${base.on_shelf.of} aired episodes are on the shelf${heldLine ? " under their own number" : ""}; ${stillMissing}${heldLine ? " more" : ""} monitored ${stillMissing === 1 ? "episode is" : "episodes are"} missing.`,
    ...actions.filter((x) => x.action === "put_back_on_shelf").map((x) => `Put ${x.title} back on the shelf for ${x.episodes.join(", ")}: its file was still there, so nothing was downloaded.`),
    ...notBack.map((x) => `${x.title} couldn't be taken back${x.episodes.length ? ` for ${x.episodes.join(", ")}` : ""}. ${x.why}${x.still_on_blocklist === undefined ? "" : x.turned_down ? " It is still marked as turned down." : x.still_on_blocklist ? " It is still on the blocklist." : " It is no longer on the blocklist."}${x.fetched_instead ? ` Another copy was fetched instead: ${x.fetched_instead}.` : ""}`),
    ...unsure.map((x) => `Sonarr didn't answer when asked to fetch ${x.title} for ${x.episodes.join(", ")}, so whether it is being fetched isn't known.`),
    ...waitsNow.map((x) => `${x.title}, which somebody asked for, ${x.restarted ? "should show up in Sonarr within a few minutes of its restart" : "waits for Sonarr to restart"}, so nothing else is fetched for ${x.episodes.join(", ")}.`),
    research ?? "",
    grabs ? `Grabbed ${grabs} release${grabs === 1 ? "" : "s"} now.` : "",
    retriedFailures.length ? `${retriedFailures.map((x) => sameFailure(x.title, x.failed_before)).join("; ")}; tried again because the asker said to.` : "",
    ...[...new Map([...keptOff, ...turnedAway]).values()].map(turnedAwayLine),
    ...followedLines(),
    ...shelvedLines(),
    ...[...failedAgain].filter(([key, f]) => f.ids.length && f.entry.state === "turned_down" && !turnedAway.has(key)).map(([, f]) => `${f.entry.title ?? "A download"} was turned down and is still in the download client, so another copy is looked for.`),
    repeatedFailures.length ? `${repeatedFailures.map((r) => sameFailure(r.title, r.last_failure)).join("; ")}. It was not removed from the download client; no data was removed.` : "",
    [...failedAgain.values()].some((f) => f.ids.length && f.entry.state === "failed_before") ? `${[...failedAgain.values()].filter((f) => f.ids.length && f.entry.state === "failed_before").map((f) => f.entry.title ?? "A download").join("; ")} is still in the download client but failed before, so another copy is looked for.` : "",
    knownFailures.length ? `${knownFailures.map((r) => sameFailure(r.title, r.last_failure)).join("; ")}; skipped before grabbing.` : "",
    unseeded.length ? `${unseeded.map((x) => x.title).join("; ")} ${unseeded.length === 1 ? "has no seeders: it waits" : "have no seeders: they wait"} for peers and may not finish.` : "",
    moving ? `${moving} download(s) in progress.` : "",
    stuck.length ? `${stuck.length} download(s) stalled with no peers and no other usable release (${stuck.map((s) => `${s.title} at ${s.percent}%`).join("; ")}).` : "",
    timing.length ? `${timing.length} download(s) look stalled and a seeded copy exists (${timing.map((s) => `${s.title} at ${s.percent}%`).join("; ")}); the 30-minute measure has started.` : "",
    nowhere.length ? `No usable release found for ${nowhere.map((e) => e.code).join(", ")}.` : "",
    onlyNumbered.length ? `Copies that carry only a number weren't taken for ${seasonsSay(onlyNumbered)}: the files there are numbered two ways, so a number doesn't say which episode a copy is. Somebody who knows can take one with media_release_grab.` : "",
    tooBig.length ? `Every copy that would do for ${tooBigCodes.join(", ")} is over the size limit; the smallest is ${tooBig[0].title} at ${tooBig[0].size_gb} GB. Taking one anyway is the asker's choice: media_release_search, then media_release_grab.` : "",
    blockedReport.length ? `The only matching release${blockedReport.length === 1 ? " is" : "s are"} on the blocklist: ${blockedReport.map((x) => `${x.title} (${x.seeders ?? 0} seeders${x.over_size_limit ? `, ${x.over_size_limit}, over the size limit` : ""}${x.turned_down ? `, turned down before${x.turned_down_as ? ` as ${x.turned_down_as}` : ""}` : ""}) for ${x.episodes.join(", ")}`).join("; ")}.${choices.length ? " Whether to try a seeded one again is the owner's choice; house_sweep now lists it as a finding." : ""}` : "",
    ...cannotHold.map((x) => `${x.title} was fetched before and didn't bring ${x.episodes.join(", ")}, so it isn't tried for ${x.episodes.length === 1 ? "it" : "them"} again.`),
    deferred.size || unsearched.length ? `${deferred.size + unsearched.length} episode(s) not handled yet in this pass.` : "",
    errors.length ? `${errors.length} step(s) failed: ${errors.map((x) => x.step).join("; ")}.` : "",
  ].filter(Boolean).join(" ")
  const nextStep = !stillMissing ? "Goal met: nothing is left to get."
    : unsure.length || notBack.some((x) => x.outcome_unknown)
    ? `Whether ${[...unsure, ...notBack.filter((x) => x.outcome_unknown)].map((x) => x.title).join("; ")} is being fetched isn't known. Wait a few minutes, then call media_fill_missing again to see; that also retries the steps that failed.`
    : incomplete && errors.length
    ? "Some steps failed (listed in errors); calling media_fill_missing again retries them."
    : incomplete
    ? "Time ran out before every episode was handled; calling media_fill_missing again continues from the ones listed as deferred or unsearched."
    : waitsNow.length || notBack.some((x) => x.waits_for_sonarr_restart || x.in_client)
      ? `What could be requested is requested.${notBack.some((x) => x.in_client) ? " Calling this again for a copy whose torrent is still in the download client changes nothing." : ""}`
    : timing.length
      ? "Calling media_fill_missing again in 30 minutes to 6 hours swaps in the seeded copy if the download still hasn't moved; an await_condition watch can bring this back."
    : stuck.length || notFound.length
      ? "Everything findable is requested; what is still missing is listed with why. Calling media_fill_missing later retries those."
      : unseeded.length
        ? "Everything findable is requested; the unseeded grab waits for peers and may not finish. An await_condition watch can bring this back to media_fill_missing later."
        : "Work is in progress: everything findable is requested and downloading. Calling media_fill_missing later imports and confirms it."
  // One left alone because the yes wasn't for it is no failure.
  const notTaken = [...blockedLeft.values()].some(({ b, blocklist_ids }) => !b.known || mayTakeBack(b, blocklist_ids))
  const blockedHint = !blockedReport.length ? ""
    : ownerRetry ? !notTaken ? "" : " The owner's retry could not take the blocklisted release back (see errors, could_not_take_back and blocklisted_matches)."
    : blockedReport.every((x) => x.turned_down) ? ""
    : " The only matching release is on the blocklist; media_fill_missing with retry_blocklisted set to the asker's own words takes it off and grabs it."
  const turnedDownHint = blockedReport.some((x) => x.turned_down && !notBack.some((n) => n.title === x.title)) ? " A copy marked turned_down is taken back only when the asker means that very copy: call media_fill_missing with retry_blocklisted set to their words and retry_ids set to its blocklist_ids." : ""
  const putBackNow = actions.some((x) => x.action === "put_back_on_shelf") || inFlight.some((x) => x.state === "importing" && x.note)
  const noneFor = named.size && !asked.kept && !grabs && !held.length && !notBack.length && !putBackNow && ![...lifted].some((id) => named.has(id)) && ![...blockedLeft.values()].some(({ blocklist_ids }) => blocklist_ids.some((id) => named.has(id)))
  const stray = asked.absent?.length ? asked.absent : noneFor ? [...named] : []
  const strayIds = stray.length ? ` No copy listed now has the id ${stray.join(" or ")} from retry_ids, so none was fetched for it; a call without retry_blocklisted gives the current ones.` : ""
  const failedHint = !ownerRetry && [...failedOnly.map(([, f]) => f), ...[...failedAgain].filter(([key]) => !refused(key)).map(([, f]) => f)].some((f) => f.ids.some((id) => openIds.has(id)))
    ? " The only copy left is a torrent that failed before; media_fill_missing with retry_blocklisted set to the asker's own words fetches it again." : ""
  // The answer comes before the lists: a long series lists hundreds of unmonitored episodes.
  const waiting = [...notBack.filter((x) => x.waits_for_sonarr_restart), ...waitsNow.filter((x) => !x.restarted)]
  const restartHint = waiting.length ? ` ${waiting.map((x) => x.title).join("; ")} is only waiting for Sonarr to restart: unraid_restart_container on Sonarr's container does that, with the owner's yes. Then call media_fill_missing again.` : ""
  return { summary, next_step: nextStep + blockedHint + turnedDownHint + strayIds + failedHint + restartHint, ...base, on_shelf: { ...base.on_shelf, count: onShelf }, goal_met: !stillMissing, in_flight: inFlight, not_found: notFound, actions,
           ...(deferred.size ? { deferred: need.filter((e) => deferred.has(e.id)).map(code) } : {}), ...(unsearched.length ? { unsearched: unsearched.map(code) } : {}),
           searched, ...(blockedReport.length ? { blocklisted_matches: blockedReport } : {}), ...(notBack.length ? { could_not_take_back: notBack } : {}), ...(unsure.length ? { outcome_unknown: unsure } : {}), ...(cannotHold.length ? { copies_without_them: cannotHold } : {}), ...(tooBig.length ? { only_over_size_limit: tooBig.slice(0, 12) } : {}), ...(rejected.size ? { rejected_releases: [...rejected.values()].slice(0, 12) } : {}), ...(evidence ? { indexer_evidence: evidence } : {}),
           ...(errors.length ? { errors } : {}), ...(incomplete ? { incomplete: true } : {}), held: passHeld }
}

// ------------------------------------------------------- tool: episode numbering
//
// A season can be numbered two ways: some files follow Sonarr's numbers and others a release's own. Sonarr files a copy by its
// number, so "S05E03 Early Tide and Waiting and Fog" becomes episode 3 whatever episode 3 is called, and the episodes the file
// really holds count as missing and are fetched again. So each file's name is compared with the titles Sonarr has.

const VIDEO_EXTENSION = /\.(?:mkv|mp4|m4v|avi|ts|m2ts|wmv|mov|webm|mpg|mpeg)$/i
const fileName = (path) => String(path ?? "").split(/[\\/]/).at(-1)
// S05E03, S05E03-E05, S05E03-05 and 5x03.
const EPISODE_CODE = /(?<![a-z0-9])(?:S0*[0-9]{1,2}(?:[\s._-]*E[0-9]{1,3})+(?:-[0-9]{1,3}(?![0-9p]))?|[0-9]{1,2}x[0-9]{2,3}(?:-[0-9]{2,3}(?![0-9p]))?)(?![a-z0-9])/gi
// Where a release name stops being about the episode. The second list can also be words of a title, so those only end one.
const RELEASE_START = /^(?:[0-9]{3,4}[pi]|[0-9]{3,4}x[0-9]{3,4}|4k|uhd|webdl|webrip|bluray|bdrip|brrip|dvdrip|hdtv|pdtv|sdtv|[xh]26[45]|hevc|xvid|av1|aac[0-9]*|ddp?[0-9]+|eac3|ac3|dts|truehd|remux)$/
const RELEASE_WORD = /^(?:web|dvd|amzn|nf|dsnp|hulu|max|hmax|atvp|pcok|it|proper|repack|internal|multi|dubbed|subbed|uncut|extended|real|dv|hdr|english|german|french|spanish|italian)$/
// Titles that stand for not knowing one.
const UNNAMED_EPISODE = new Set(["tba", "tbd", "to be announced", "to be determined", "title tba"])

// A name or title as words, with everything that joins two titles turned into "and".
const titleWords = (text) => inDigits(normalizeTitle(String(text ?? "")
  .replace(/web[\s._-]?dl/gi, " webdl ").replace(/web[\s._-]?rip/gi, " webrip ").replace(/blu[\s._-]?ray/gi, " bluray ").replace(/\b([xh])[\s._-]?26([45])\b/gi, " $126$2 ")
  .replace(/[&+,;|/]/g, " and ").replace(/[\s._]+[-\u2013\u2014][\s._]+/g, " and "))).split(" ").filter(Boolean)
const bareWords = (title) => inDigits(normalizeTitle(title)).split(" ").filter(Boolean)
// Words that come and go between two spellings of one title, and say nothing about which title it is.
const SMALL_WORDS = new Set(["the", "a", "an", "and", "of"])
const bigWords = (words) => words.filter((w) => !SMALL_WORDS.has(w))
const onlyReleaseWords = (words) => bigWords(words).every((w) => RELEASE_WORD.test(w) || RELEASE_START.test(w))
const startsWith = (words, part, at) => part.length > 0 && part.every((w, i) => words[at + i] === w)

// The parts of a file's name that can hold titles: what follows its number, and what stands between the show's name and it.
function titleRegions(name, seriesTitle) {
  const bare = fileName(name).replace(VIDEO_EXTENSION, "")
  const codes = [...bare.matchAll(EPISODE_CODE)]
  const base = seriesBaseTitle(seriesTitle).split(" ")
  const clean = (text, before) => {
    let words = titleWords(text)
    if (before) {
      const skip = words[0] === "the" ? 1 : 0
      if (startsWith(words, base, skip)) words = words.slice(skip + base.length)
    }
    while (words.length && /^(?:and|(?:19|20)[0-9]{2})$/.test(words[0])) words = words.slice(1)
    const end = words.findIndex((w) => RELEASE_START.test(w))
    if (end >= 0) words = words.slice(0, end)
    while (words.at(-1) === "and") words = words.slice(0, -1)
    return words
  }
  if (!codes.length) return [clean(bare, true)]
  const last = codes.at(-1)
  return [clean(bare.slice(last.index + last[0].length), false), clean(bare.slice(0, codes[0].index), true)]
}

// The titles in one part of a name. A title counts only when it stands by itself there or next to another one, so "Lanterns" isn't
// read out of "Lanterns Burning Out". `complete` is true when nothing else is left in it.
function titlesAt(words, titles) {
  const spots = titles.flatMap(({ id, forms }) => forms.flatMap((form) => words.flatMap((_, at) => (startsWith(words, form, at)
    ? [{ id, from: at > 0 && words[at - 1] === "the" ? at - 1 : at, to: at + form.length }] : []))))
  const whole = spots.filter((s) => !spots.some((o) => o !== s && o.from <= s.from && o.to >= s.to && o.to - o.from > s.to - s.from))
  const ends = (to) => to === words.length || words[to] === "and" || words.slice(to).every((w) => RELEASE_WORD.test(w))
  const spread = (touches, next) => {
    const ok = new Set(whole.filter(touches))
    for (let grew = true; grew;) {
      grew = false
      for (const s of whole) if (!ok.has(s) && [...ok].some((o) => next(o, s))) { ok.add(s); grew = true }
    }
    return ok
  }
  const left = spread((s) => s.from === 0 || words[s.from - 1] === "and", (o, s) => o.to === s.from)
  const right = spread((s) => ends(s.to), (o, s) => o.from === s.to)
  const found = whole.filter((s) => left.has(s) && right.has(s))
  let end = words.length
  while (end > 0 && RELEASE_WORD.test(words[end - 1]) && !found.some((s) => s.to >= end)) end -= 1
  return { ids: [...new Set(found.map((s) => s.id))], without: (ids) => words.filter((_, i) => !found.some((s) => ids.includes(s.id) && i >= s.from && i < s.to)), complete: found.length > 0 && words.slice(0, end).every((w, i) => w === "and" || found.some((s) => i >= s.from && i < s.to)) }
}

// An episode's number, and its scene number when Sonarr has one.
const codesOf = (e) => [sxe(e), ...(Number.isInteger(e.sceneSeasonNumber) && Number.isInteger(e.sceneEpisodeNumber) ? [sxe({ seasonNumber: e.sceneSeasonNumber, episodeNumber: e.sceneEpisodeNumber })] : [])]

// The titles of a season that can tell which episode a name is about. One that two episodes share can't, and neither can one that is
// also a word of release names, such as "Max" or "The Web".
function tellingTitles(episodes, season) {
  return episodes.filter((e) => e.seasonNumber === season).flatMap((e) => {
    const plain = normalizeTitle(e.title), words = bareWords(e.title), parts = titleParts(e.title)
    const usable = words.length && !onlyReleaseWords(words) && !UNNAMED_EPISODE.has(plain) && !GENERIC_TITLE_WORDS.has(plain) && !COUNTER_TITLE.test(inDigits(plain)) && !/^[0-9 ]+$/.test(words.join(" "))
    if (!usable || episodes.some((o) => o !== e && mayMean(parts, titleParts(o.title)))) return []
    const joined = titleWords(e.title)
    return [{ id: e.id, forms: joined.join(" ") === words.join(" ") ? [words] : [words, joined] }]
  })
}

// Whether the name has the title Sonarr has for the file, spelled a little differently: "Fire and Ice" for "Of Fire and Ice". Returns
// the other titles in the name that are no part of it, and whether anything else is left; or null when it isn't there. A title is a
// part of it when the name is less like it without that one.
function besideOwnTitle({ words, ids, without }, assigned) {
  const parts = (list) => titleParts(bigWords(list).join(" "))
  const own = assigned.map((e) => titleWords(e.title)), mine = [...own, own.flat()].map(parts).filter((t) => t.words)
  const trimmed = (list) => parts(list.slice(0, list.findLastIndex((w) => !RELEASE_WORD.test(w)) + 1))
  const like = (list) => Math.max(0, ...mine.map((t) => likeness(trimmed(list).words, t.words)))
  const others = ids.filter((id) => like(without([id])) > like(words))
  const left = without(others), rest = trimmed(left)
  if (!rest.words || !mine.some((t) => nearTitles(rest, t))) return null
  const pieces = left.join(" ").split(" and ").map((piece) => piece.split(" "))
  return { others, more: pieces.some((piece, i) => !mine.some((t) => nearTitles(trimmed(piece), t)) && like(pieces.filter((_, j) => j !== i).flat()) > like(left)) }
}

// Which titles of a name read only in part still count. A short one may be a piece of a longer title, and so may any title beside
// words of the file's own, or one that stands in a longer title of that season.
const inLongerTitle = (id, titles) => titles.some((t) => t.id !== id && t.forms.some((long) => titles.find((x) => x.id === id).forms.some((form) => long.length > form.length && hasWord(long.join(" "), form.join(" ")))))
function countsInPart(words, assigned, others) {
  const own = new Set(assigned.flatMap((e) => bigWords(titleWords(e.title))).filter((w) => w.length > 2))
  return words.some((w) => own.has(w)) ? [] : others.filter((e) => distinctiveTitle(normalizeTitle(e.title))).map((e) => e.id)
}

// What Sonarr's episodes say and what the files' names say, file by file. `imports` is the series' import history: the name a file
// came with is better evidence than the one it has now, which Sonarr may have given it from the number. `settled` is what somebody
// put right, by file id. A file whose own name carries no title can't be told from here.
export function compareNumbering({ seriesTitle, episodes, files, imports = [], settled = {} }) {
  const inSeason = new Map()
  const titlesOf = (season) => {
    if (!inSeason.has(season)) inSeason.set(season, tellingTitles(episodes, season))
    return inSeason.get(season)
  }
  const byId = new Map(episodes.map((e) => [e.id, e]))
  const rows = []
  for (const file of files) {
    const assigned = episodes.filter((e) => e.episodeFileId === file.id)
    if (!assigned.length) continue
    const season = assigned[0].seasonNumber
    const came = imports.filter((h) => Number(h.data?.fileId) === file.id || (h.data?.importedPath && h.data.importedPath === file.path)).sort((x, y) => eventTime(y) - eventTime(x))
    const original = [...new Set([came[0]?.data?.droppedPath, file.sceneName].filter(Boolean).map(fileName))]
    const now = fileName(file.relativePath ?? file.path)
    const names = original.length ? original : [now]
    const reads = names.map((name) => ({ name, ...(titleRegions(name, seriesTitle).map((words) => ({ words, ...titlesAt(words, titlesOf(season)) })).find((r) => r.ids.length) ?? { words: [], ids: [], without: () => [], complete: false }) }))
    const read = reads.find((r) => r.ids.length) ?? reads[0]
    const own = new Set(assigned.map((e) => e.id))
    // "Gray Kites" and "Grey Kites" are one episode spelled two ways, so that is no disagreement.
    const beside = read.ids.some((id) => own.has(id)) ? null : besideOwnTitle(read, assigned)
    const says = [...(beside ? own : []), ...(beside?.others ?? read.ids).filter((id) => own.has(id) || !assigned.some((e) => !read.ids.includes(e.id) && nearTitles(titleParts(byId.get(id).title), titleParts(e.title))))]
    const others = says.filter((id) => !own.has(id)).map((id) => byId.get(id))
    const count = read.complete ? others.map((e) => e.id)
      : beside ? (beside.more ? [] : others.map((e) => e.id))
      : countsInPart(read.words, assigned, others).filter((id) => !inLongerTitle(id, titlesOf(season)))
    const named = says.filter((id) => own.has(id) || count.includes(id)), maybe = says.filter((id) => !named.includes(id))
    const isSettled = Array.isArray(settled[file.id]) && settled[file.id].length === own.size && settled[file.id].every((id) => own.has(id))
    const wrong = !isSettled && named.some((id) => !own.has(id))
    const itsCodes = new Set(assigned.flatMap(codesOf))
    const otherNumber = isSettled || (named.length > 0 && codesIn(read.name).some((c) => !itsCodes.has(c)))
    rows.push({ file, name: read.name, now, season, assigned: [...own], named, complete: read.complete && !beside && named.length === read.ids.length, wrong, two_ways: wrong || otherNumber,
      untitled: !isSettled && !named.length && !maybe.length, ...(maybe.length && !isSettled ? { maybe } : {}) })
  }
  const wrong = rows.filter((r) => r.wrong)
  const held = new Map(wrong.flatMap((r) => r.named.filter((id) => !r.assigned.includes(id)).map((id) => [id, r])))
  const twoWays = new Set(rows.filter((r) => r.two_ways).map((r) => r.season))
  return { rows, wrong, held, twoWays, untitled: rows.filter((r) => r.untitled && twoWays.has(r.season)), unsure: rows.filter((r) => r.maybe) }
}

// What was found, for house_sweep, and which files somebody put right: { series: { "<seriesId>": { at, files: [{ file_id, episode_ids,
// named_ids }] } }, settled: { "<seriesId>": { "<file id>": [episode ids] } } }. Ids only, for the reason given at saveChoices.
const numberingPath = () => join(dirname(progressPath()), "shelf-numbering.json")
function readNumbering() {
  try {
    const all = JSON.parse(readFileSync(numberingPath(), "utf8")) ?? {}
    return { series: all.series ?? {}, settled: all.settled ?? {} }
  } catch { return { series: {}, settled: {} } }
}
function saveNumbering(change) {
  try {
    const all = readNumbering(), before = JSON.stringify(all)
    change(all)
    if (JSON.stringify(all) === before) return
    mkdirSync(dirname(numberingPath()), { recursive: true, mode: 0o700 })
    const tmp = `${numberingPath()}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 })
    renameSync(tmp, numberingPath())
  } catch (e) {
    process.stderr.write(`media-mcp: episode numbering not saved: ${e.message}\n`)
  }
}

// An import history that can't be read is no answer: a file Sonarr renamed would look right, and its episodes would be fetched again.
async function readShelfNumbering(seriesId, seriesTitle, episodes, readImports = () => seriesHistory(seriesId, "downloadFolderImported")) {
  const [list, imports] = await Promise.all([sonarr("/episodefile", { query: { seriesId } }), readImports()])
  const found = compareNumbering({ seriesTitle, episodes, files: Array.isArray(list) ? list : [], imports, settled: readNumbering().settled[seriesId] })
  saveNumbering(({ series }) => {
    const files = found.wrong.map((r) => ({ file_id: r.file.id, episode_ids: r.assigned, named_ids: r.named }))
    if (files.length) series[seriesId] = { at: Date.now(), files }
    else delete series[seriesId]
  })
  return found
}

const seasonsSay = (seasons) => `${seasons.length === 1 ? "season" : "seasons"} ${listed([...seasons].sort((x, y) => x - y).map(String))}`
const heldSay = (episodes, held) => {
  const rows = [...new Set(episodes.map((e) => held.get(e.id)))]
  return `${rows.map((r) => { const own = episodes.filter((e) => held.get(e.id) === r); return `${listed(own.map((e) => `${sxe(e)} "${e.title}"`))} ${own.length === 1 ? "is" : "are"} on the shelf already, in the file ${r.name}` }).join("; ")}. Sonarr has ${rows.length === 1 ? "that file" : "those files"} under another number, so nothing is fetched for ${episodes.length === 1 ? "it" : "them"}. media_episode_numbering shows what would put that right.`
}

// Sonarr's own searches go by number alone. In a season numbered two ways that fetches what is here already, and takes a copy for an
// episode it isn't, so there media_fill_missing looks instead: it goes by title. Returns the command and what was left out of it.
async function searchByNumber(seriesId, { seasonNumber, episodeIds } = {}) {
  const post = async (body) => sonarr("/command", { method: "POST", body })
  const asked = episodeIds ? { name: "EpisodeSearch", episodeIds } : seasonNumber !== undefined ? { name: "SeasonSearch", seriesId, seasonNumber } : { name: "SeriesSearch", seriesId }
  const episodes = await seriesEpisodes(seriesId)
  const withFiles = new Set(episodes.filter((e) => e.hasFile).map((e) => e.seasonNumber))
  const inSearch = (e) => (episodeIds ? episodeIds.includes(e.id) : seasonNumber !== undefined ? e.seasonNumber === seasonNumber : e.monitored)
  const looked = episodes.filter((e) => inSearch(e) && !e.hasFile && withFiles.has(e.seasonNumber) && Date.parse(e.airDateUtc ?? e.airDate) <= Date.now())
  if (!looked.length) return { command: await post(asked) }
  const title = (await sonarr(`/series/${seriesId}`))?.title ?? ""
  const { held, twoWays } = await readShelfNumbering(seriesId, title, episodes)
  const left = looked.filter((e) => twoWays.has(e.seasonNumber))
  if (!left.length) return { command: await post(asked) }
  const here = left.filter((e) => held.has(e.id)), rest = left.filter((e) => !held.has(e.id))
  const seasons = [...new Set(left.map((e) => e.seasonNumber))]
  const left_out = { seasons, ...(here.length ? { on_shelf_under_other_number: here.map(sxe) } : {}), ...(rest.length ? { to_look_for_by_title: rest.map(sxe) } : {}),
    message: `Sonarr wasn't asked to search ${seasonsSay(seasons)}: the files there are numbered two ways, and Sonarr goes by number alone.${here.length ? ` ${heldSay(here, held)}` : ""}${rest.length ? ` media_fill_missing looks for ${listed(rest.map(sxe))} by title.` : ""}` }
  let command = null
  if (episodeIds) {
    const gone = new Set(episodes.filter((e) => twoWays.has(e.seasonNumber)).map((e) => e.id)), others = episodeIds.filter((id) => !gone.has(id))
    if (others.length) command = await post({ name: "EpisodeSearch", episodeIds: others })
  } else if (seasonNumber === undefined) {
    for (const other of new Set(episodes.filter((e) => e.monitored && !seasons.includes(e.seasonNumber)).map((e) => e.seasonNumber))) command = await post({ name: "SeasonSearch", seriesId, seasonNumber: other })
  }
  return { command, left_out }
}

// Which of the files can move to the episodes their names say. One that can't says why, and nothing is guessed: every part of the name
// has to be a title, no two files may claim one episode, and an episode's own file has to move away as well.
function planNumbering({ rows, wrong }, episodes, fileIds) {
  const byId = new Map(episodes.map((e) => [e.id, e]))
  let moves = wrong.filter((r) => !fileIds || fileIds.includes(r.file.id))
  const blocked = []
  for (let before = -1; before !== moves.length;) {
    before = moves.length
    moves = moves.filter((r) => {
      const other = (id) => rows.find((o) => o !== r && o.named.includes(id) && (o.wrong || o.assigned.includes(id)))
      const taken = (id) => rows.find((o) => o !== r && o.assigned.includes(id) && !moves.includes(o))
      const clash = r.named.find(other), full = r.named.find(taken)
      const why = !r.complete ? "Part of its name isn't the title of an episode of that season, so what else it holds isn't known."
        : clash !== undefined ? `${fileName(other(clash).name)} is named for ${sxe(byId.get(clash))} as well. Which of them it is has to be looked at.`
        : full !== undefined ? `${sxe(byId.get(full))} has another file, ${fileName(taken(full).name)}, which would lose its place.` : null
      if (why) blocked.push({ row: r, why })
      return !why
    })
  }
  return { moves, blocked }
}

// Subtitles and other files that go with a video. When Sonarr takes a file under other episodes, it throws away the ones it knows of.
// It knows them by the number in their own name or folder, whatever the video is called, anywhere in the show's folder. Its API
// doesn't list them, so these are all that could be: the same name or number, and subtitles whose number isn't read here, since
// Sonarr reads more ways of writing one, such as "Season 5 Episode 3" or 503.
const SUBTITLE_EXTENSION = /\.(?:srt|sub|idx|ass|ssa|vtt|smi|sup|psb|txt|utf|utf8|utf-8)$/i
// A show's folder has one folder a season and a few inside those. Past this many the answer is that it isn't known.
const SIDE_FOLDERS_MAX = 150
async function sideFiles(rows, episodes, showPath) {
  // With the slash at its end: without it Sonarr lists the folder above.
  const folderOf = (path) => String(path).slice(0, Math.max(String(path).lastIndexOf("/"), String(path).lastIndexOf("\\")) + 1)
  const seen = new Map()
  const walk = async (folder) => {
    if (seen.has(folder)) return
    if (seen.size >= SIDE_FOLDERS_MAX) throw new Error("the show has too many folders to list")
    seen.set(folder, [])
    const list = await sonarr("/filesystem", { query: { path: folder, includeFiles: true } })
    const names = (list?.files ?? []).map((f) => String(f.name)), inside = (list?.directories ?? []).map((d) => String(d.name))
    seen.set(folder, names)
    for (const name of inside) await walk(`${folder}${name}${folder.includes("/") ? "/" : "\\"}`)
  }
  const folders = new Set(rows.map((r) => folderOf(r.file.path)))
  if (showPath) await walk(/[\\/]$/.test(showPath) ? showPath : `${showPath}${String(showPath).includes("/") ? "/" : "\\"}`)
  for (const folder of folders) await walk(folder)
  const out = new Map()
  for (const r of rows) {
    const home = folderOf(r.file.path), video = fileName(r.file.path), stem = video.replace(VIDEO_EXTENSION, "")
    // Sonarr answers with an empty list for a folder it can't read, so the video has to be in it for the list to mean anything.
    if (!seen.get(home).includes(video)) throw new Error("the folder couldn't be listed")
    const codes = new Set(episodes.filter((e) => r.assigned.includes(e.id)).flatMap(codesOf)), seasons = new Set([...codes].map((c) => Number(c.slice(1, c.indexOf("E")))))
    const goesWith = (folder, name) => {
      const named = codesIn(name), numbers = named.length ? named : codesIn(folder)
      return (folder === home && name.startsWith(stem)) || numbers.some((c) => codes.has(c)) || (!numbers.length && SUBTITLE_EXTENSION.test(name) && seasons.has(seasonInTitle(name) ?? seasonInTitle(folder) ?? r.season))
    }
    out.set(r.file.id, [...seen].flatMap(([folder, names]) => names.filter((name) => !VIDEO_EXTENSION.test(name) && goesWith(folder, name)).map((name) => (folder.startsWith(home) ? folder.slice(home.length) + name : folder + name))))
  }
  return out
}

const episodeView = (e) => ({ episode_id: e.id, code: sxe(e), title: e.title ?? null })

export async function mediaEpisodeNumbering(a) {
  const found = await resolveLibraryItem({ kind: "series", service_id: a.service_id, title: a.series, season_number: a.season_number }, { checkCatalog: true, titleArg: "series" })
  if (!found.item) return { result: found.result, candidates: found.candidates, message: found.message ?? "Name the series by its Sonarr service_id or exact title." }
  const seriesId = found.item.id
  const episodes = await seriesEpisodes(seriesId)
  const all = await readShelfNumbering(seriesId, found.item.title, episodes)
  const asked = (r) => a.season_number === undefined || a.season_number === null || r.season === Number(a.season_number)
  const byId = new Map(episodes.map((e) => [e.id, e]))
  const views = (ids) => ids.map((id) => episodeView(byId.get(id)))
  const wrong = all.wrong.filter(asked), untitled = all.untitled.filter(asked), unsure = all.unsure.filter(asked)
  const { moves, blocked } = planNumbering(all, episodes, wrong.map((r) => r.file.id))
  const sides = moves.length ? await sonarr(`/series/${seriesId}`).then((show) => sideFiles(moves, episodes, show?.path)).catch(() => null) : new Map()
  const placed = new Set(moves.flatMap((r) => r.named))
  const emptied = moves.flatMap((r) => r.assigned).filter((id) => !placed.has(id))
  const twoWays = [...all.twoWays].filter((n) => asked({ season: n }))
  const canMove = moves.map((r) => r.file.id)
  const summary = [!twoWays.length ? (unsure.length ? "" : "No file's name disagrees with the episode Sonarr has it under. A file whose name has no title can't be checked this way.")
    : wrong.length ? `${wrong.length} ${wrong.length === 1 ? "file is" : "files are"} under another number than the name says, in ${seasonsSay([...new Set(wrong.map((r) => r.season))])}.`
      : `The files in ${seasonsSay(twoWays)} are numbered two ways, and Sonarr has each that can be told under the right episode.`,
  untitled.length ? `${untitled.length} more ${untitled.length === 1 ? "carries" : "carry"} only a number, so which episode ${untitled.length === 1 ? "it is" : "they are"} can't be told from the name.` : "",
  unsure.length ? `The ${unsure.length === 1 ? "name of 1 file" : `names of ${unsure.length} files`} can be read only in part and may mean another episode, so somebody has to look.` : "",
  emptied.length ? `Once put right, ${listed(views(emptied).map((e) => `${e.code} "${e.title}"`))} would have no file.` : ""].filter(Boolean).join(" ")
  return { series_id: seriesId, series: found.item.title, season_number: a.season_number ?? null, summary, seasons_numbered_two_ways: twoWays,
    wrong_number: wrong.map((r) => ({ file_id: r.file.id, file: r.now, ...(r.name === r.now ? {} : { came_as: r.name }), sonarr_says: views(r.assigned), name_says: views(r.named),
      ...(canMove.includes(r.file.id) ? { can_be_put_right: true, ...(sides?.get(r.file.id)?.length ? { side_files: sides.get(r.file.id) } : {}) } : { can_be_put_right: false, why_not: blocked.find((b) => b.row === r)?.why }) })),
    ...(untitled.length ? { only_a_number: untitled.map((r) => ({ file_id: r.file.id, file: r.now, sonarr_says: views(r.assigned) })) } : {}),
    ...(unsure.length ? { read_only_in_part: unsure.map((r) => ({ file_id: r.file.id, file: r.now, sonarr_says: views(r.assigned), name_may_say: views(r.maybe) })) } : {}),
    ...(emptied.length ? { would_have_no_file: views(emptied) } : {}),
    ...(canMove.length ? { next_step: `Nothing was changed. Show this to whoever asked. After their yes, media_manual_import with mode import, file_ids [${canMove.join(", ")}] and owner_words changes which episodes Sonarr has these files under. No video is moved, renamed or split.${!sides ? " Which subtitles go with them couldn't be read." : [...sides.values()].some((x) => x.length) ? " Sonarr throws away the side_files it knows of when it does that, subtitles among them, so say so first; if that is fine, add side_files_may_go: true." : ""}` } : {}) }
}

// How long a change of numbers waits for Sonarr to finish it.
const RENUMBER_MS = 60_000
/** media_manual_import for files on the shelf: each goes to the episodes its name says, as media_episode_numbering showed them. */
async function putNumbersRight(a) {
  const seriesId = Number(a.service_id), fileIds = [...new Set(a.file_ids.map(Number))]
  if (a.caller_rung === "friend") return { result: "family_only", tool: "media_manual_import", argument: "file_ids" }
  if (a.mode !== "import") return mediaEpisodeNumbering({ service_id: seriesId })
  if (!ownerWordsOf(a)) return { result: "owner_words_required", message: "Nothing was changed. Show what media_episode_numbering found, and pass the words of their yes in owner_words." }
  if (fillRunning.has(seriesId)) return { result: "already_running", series_id: seriesId, message: "media_fill_missing is at work on this series. Nothing was changed; try again when it has ended." }
  fillRunning.add(seriesId)
  try {
    const show = await sonarr(`/series/${seriesId}`), title = show?.title ?? ""
    const episodes = await seriesEpisodes(seriesId)
    const found = await readShelfNumbering(seriesId, title, episodes)
    const unknown = fileIds.filter((id) => !found.wrong.some((r) => r.file.id === id))
    if (unknown.length) return { result: "file_not_under_wrong_number", file_ids: unknown, message: "Nothing was changed. media_episode_numbering doesn't list these files, or no longer does." }
    const { moves, blocked } = planNumbering(found, episodes, fileIds)
    if (blocked.length) return { result: "cannot_tell", files: blocked.map(({ row, why }) => ({ file_id: row.file.id, file: row.now, why })), message: "Nothing was changed." }
    const sides = await sideFiles(moves, episodes, show?.path).catch(() => null)
    const going = sides ? [...new Set([...sides.values()].flat())] : []
    if (a.side_files_may_go !== true && (!sides || going.length)) return { result: "side_files_would_go", ...(sides ? { side_files: going } : {}),
      message: `Nothing was changed. ${sides ? "Sonarr throws away the subtitles and other files it knows of beside a video when it takes it under other episodes" : "Which subtitles lie beside these files couldn't be read, and Sonarr throws away the ones it knows of"}. If they say that is fine, pass side_files_may_go: true.` }
    const files = moves.map((r) => ({ path: r.file.path, seriesId, episodeIds: r.named, quality: r.file.quality, languages: r.file.languages, releaseGroup: r.file.releaseGroup ?? "",
      indexerFlags: r.file.indexerFlags ?? 0, releaseType: r.named.length > 1 ? "multiEpisode" : "singleEpisode" }))
    const command = await sonarr("/command", { method: "POST", body: { name: "ManualImport", files, importMode: "auto" } })
    const audit = auditChange({ ...a, kind: "series" }, "media_manual_import", { action: "files_put_under_other_episodes", series_id: seriesId, files: moves.map((r) => ({ file_id: r.file.id, before: r.assigned, after: r.named })) })
    const ended = command?.id ? await endedCommand(command.id, RENUMBER_MS) : null
    const base = { series_id: seriesId, command: { id: command?.id ?? null, status: ended?.status ?? command?.status ?? null }, ...audit }
    if (!ended) return { result: "started", ...base, message: "Sonarr hasn't finished it yet. media_episode_numbering shows in a few minutes whether it worked." }
    const [now, list] = await Promise.all([seriesEpisodes(seriesId), sonarr("/episodefile", { query: { seriesId } })])
    const done = moves.map((r) => {
      const file = (Array.isArray(list) ? list : []).find((f) => f.path === r.file.path)
      const has = now.filter((e) => file && e.episodeFileId === file.id).map((e) => e.id)
      return { row: r, file, ok: has.length === r.named.length && r.named.every((id) => has.includes(id)) }
    })
    // Sonarr keeps no trace of the name a file came with once it has a new record, so what was settled is remembered here.
    saveNumbering(({ settled }) => { settled[seriesId] = { ...settled[seriesId], ...Object.fromEntries(done.filter((d) => d.ok).map((d) => [d.file.id, d.row.named])) } })
    const after = await readShelfNumbering(seriesId, title, now).catch(() => null)
    const failed = done.filter((d) => !d.ok)
    const empty = now.filter((e) => !e.hasFile && moves.some((r) => r.assigned.includes(e.id))).map(episodeView)
    return { result: failed.length ? "partly_done" : "numbers_put_right", ...base, files: done.map((d) => ({ file_id: d.file?.id ?? null, file: d.row.now, episodes: d.row.named.map((id) => episodeView(now.find((e) => e.id === id))), done: d.ok })),
      ...(empty.length ? { have_no_file_now: empty } : {}), still_under_wrong_number: after ? after.wrong.length : null,
      message: failed.length ? `Sonarr didn't take ${failed.length} of ${done.length} files under the episodes their names say. No video was moved or removed.` : `Sonarr has ${done.length === 1 ? "the file" : "the files"} under the episodes the names say. No video was moved, renamed or split.${empty.length ? " media_fill_missing looks for the episodes that have no file now." : ""}` }
  } finally {
    fillRunning.delete(seriesId)
  }
}

// ------------------------------------------------- tool: quality profiles

// Radarr and Sonarr keep the upgrade rules (whether a better release may replace a file, and the quality at which they
// stop) in a quality profile. The Butler once told the owner this was "config-screen-only"; it is an ordinary API, so it
// is a typed tool: read profiles, set cutoff and upgradeAllowed, and put a movie or series on a profile. Writes are a
// dry run unless dry_run is false, and return before, after and applied_at like media_diagnose_and_fix.

const itemQualityId = (i) => i.quality?.id ?? i.id
const itemQualityName = (i) => i.quality?.name ?? i.name

function profileView(p) {
  const items = p.items ?? []
  const cutoffItem = items.find((i) => itemQualityId(i) === p.cutoff)
  return { id: p.id, name: p.name, upgrade_allowed: Boolean(p.upgradeAllowed), cutoff: p.cutoff ?? null,
           cutoff_name: cutoffItem ? itemQualityName(cutoffItem) : null,
           qualities: items.map((i) => ({ id: itemQualityId(i), name: itemQualityName(i), allowed: Boolean(i.allowed), ...(i.items?.length ? { group: true } : {}) })) }
}

const profileNotFound = (id) => ({ result: "no_such_profile", profile_id: id, message: "No quality profile has that id; call media_quality_profile with action read to list them." })
const isHttp404 = (e) => /_http_404$/.test(e?.code ?? "")

async function getProfile(kind, id) {
  try { return await arrFor(kind)(`/qualityprofile/${id}`) } catch (e) { if (isHttp404(e)) return null; throw e }
}

async function getItem(kind, serviceId) {
  try { return await arrFor(kind)(`/${kind === "series" ? "series" : "movie"}/${serviceId}`) } catch (e) { if (isHttp404(e)) return null; throw e }
}

// One line per applied change: what changed, the owner's words that asked for it, who called, and when. Returns what the reply says of it.
const auditPath = () => process.env.SANCTUARY_MEDIA_AUDIT ?? BUNDLE_PATHS.qualityAudit
const ownerWordsOf = (a) => (typeof a.owner_words === "string" ? a.owner_words.trim() : "")
function auditChange(a, tool, entry) {
  const path = auditPath()
  const words = ownerWordsOf(a)
  const line = { at: new Date().toISOString(), tool, kind: a.kind, ...(words ? { owner_words: words, owner_words_note: "claimed by the caller; not verified" } : {}), caller: typeof a.caller === "string" ? a.caller : "unknown", ...entry }
  const note = words ? { owner_words_note: "owner_words is logged as the caller's claim in the audit file; the tool cannot verify the owner said it." } : {}
  try {
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, `${JSON.stringify(line)}\n`)
    return note
  } catch (e) { return { ...note, audit_error: `${e.code ?? e.message}` } }
}
const auditLines = () => {
  let text = ""
  try { text = readFileSync(auditPath(), "utf8") } catch { /* no record */ }
  return text.split("\n").flatMap((l) => { try { return [JSON.parse(l)] } catch { return [] } })
}
// Sonarr's record of a download removed on somebody's word, or cleared as a fake, looks like that of one that died, so it is
// noted here: the daily sweep never asks whether to try such a copy again.
const noteTurnedDown = (a, tool, rows, entry = {}) => auditChange(a, tool, { action: "turned_down", download_ids: rows.map((r) => r.downloadId).filter(Boolean), ...entry })
// When each download was last turned down: removed or cleared as above, or its file rejected off the shelf.
function turnedDownDownloads() {
  const when = new Map()
  for (const l of auditLines()) {
    const ids = l?.action === "turned_down" ? l.download_ids : l?.action === "reject_file" && l.result !== "not_rejected" ? l.files?.map((f) => f.grab?.download_id) : []
    for (const id of ids ?? []) if (id) when.set(upper(id), Math.max(when.get(upper(id)) ?? 0, Date.parse(l.at) || 0))
  }
  return when
}
const titlesUsing = async (kind, profileId) => (await arrFor(kind)(kind === "series" ? "/series" : "/movie")).filter((t) => t.qualityProfileId === profileId).length
const OWNER_WORDS_REQUIRED = { result: "owner_words_required", message: "Pass owner_words with the owner's own words asking for this change (a verbatim quote), or leave dry_run true. Nothing was changed." }

const itemView = (item) => ({ service_id: item.id, title: item.title ?? null, quality_profile_id: item.qualityProfileId ?? null })
const UPGRADE_NEXT_STEP = "The profile now allows the upgrade. Call media_search_now (or media_release_search) for the item so Radarr/Sonarr looks for a better release; there is no settings page left for the owner to open."

// Release profiles are the apps' own rules for which releases to take: a release whose title holds an ignored term is never
// grabbed, and one missing a required term is skipped. Writes follow media_quality_profile: dry run first, owner_words to apply.
const releaseProfileView = (p) => ({ id: p.id, name: p.name ?? null, enabled: p.enabled !== false,
  ignored: [].concat(p.ignored ?? []), required: [].concat(p.required ?? []) })
const termList = (v) => (Array.isArray(v) ? v : typeof v === "string" ? [v] : []).map((x) => String(x).trim()).filter(Boolean)

export async function mediaReleaseProfile(a) {
  if (!kindOk(a)) return invalidKind()
  const action = a.action ?? "read"
  const client = arrFor(a.kind)
  const profiles = await client("/releaseprofile")
  if (action === "read") return { kind: a.kind, result: "release_profiles", profiles: profiles.map(releaseProfileView) }
  if (action !== "set") return { result: "invalid_action", message: "action must be 'read' or 'set'." }
  const name = typeof a.name === "string" ? a.name.trim() : ""
  if (!name) return { result: "name_required", message: "Pass name: the release profile to create or change (matched case-insensitively)." }
  const ignored = termList(a.ignored)
  const required = termList(a.required)
  if (!ignored.length && !required.length && a.enabled === undefined) {
    return { result: "no_change_requested", message: "Pass ignored terms, required terms or enabled." }
  }
  const current = profiles.find((p) => String(p.name ?? "").toLowerCase() === name.toLowerCase())
  const before = current ? releaseProfileView(current) : null
  const next = { ...(current ?? { name, indexerId: 0, tags: [] }),
    enabled: a.enabled ?? current?.enabled ?? true,
    ignored: a.ignored !== undefined ? ignored : [].concat(current?.ignored ?? []),
    required: a.required !== undefined ? required : [].concat(current?.required ?? []) }
  const after = releaseProfileView({ ...next, id: current?.id ?? null })
  if (a.dry_run !== false) return { kind: a.kind, result: "dry_run", before, after, message: "Nothing changed. Pass dry_run false with owner_words to apply." }
  if (!ownerWordsOf(a)) return OWNER_WORDS_REQUIRED
  const saved = current
    ? await client(`/releaseprofile/${current.id}`, { method: "PUT", body: next })
    : await client("/releaseprofile", { method: "POST", body: next })
  return { kind: a.kind, result: current ? "updated" : "created", before, after: releaseProfileView({ ...next, ...(saved ?? {}) }),
    applied_at: new Date().toISOString(), ...auditChange(a, "media_release_profile", { action, before, after }) }
}

// A size limit for one resolution, on films and single episodes: a custom format that matches anything bigger, scored just
// under each profile's minimum. Sonarr can't weigh a pack per episode, so it still takes packs, and house_sweep names one that
// came in over the limit. The apps score shelf files too, so the score at which a profile stops looking for a better file is
// lowered with it: a file already here is not replaced for its size.
const GIB = 1024 ** 3
const SIZE_LIMIT_RESOLUTIONS = [720, 1080, 2160]
const limitScore = (p, formatId) => (p.minFormatScore ?? 0) - 1 - p.formatItems.reduce((sum, f) => sum + (f.format === formatId ? 0 : Math.max(0, f.score)), 0)

async function readSizeLimit(kind, resolution) {
  const client = arrFor(kind)
  const formats = (await client("/customformat")).filter((f) => SIZE_LIMIT_NAME.test(f.name))
  const format = formats.find((f) => Number(SIZE_LIMIT_NAME.exec(f.name)[1]) === resolution) ?? null
  const profiles = await client("/qualityprofile")
  const view = { max_gb: format ? Number(SIZE_LIMIT_NAME.exec(format.name)[2]) : null,
    profiles: profiles.map((p) => ({ id: p.id, name: p.name, score: p.formatItems.find((f) => f.format === format?.id)?.score ?? null, cutoff_format_score: p.cutoffFormatScore ?? 0 })) }
  return { format, otherLimits: formats.length > (format ? 1 : 0), profiles, view }
}

function limitAudit(kind) {
  return auditLines().filter((l) => l.action === "set_size_limit" && l.kind === kind)
}

// Through 0.2.0-alpha.64 a limit also lowered Sonarr's sizes per minute, which turned down normal copies of short episodes.
// Each number still as that version set it goes back to what the audit file says it was; one changed since stays. A call may
// have stopped half way, so every size it planned counts, up to the line that says they were put back.
async function sizesToPutBack(resolution) {
  const all = limitAudit("series").filter((l) => l.resolution === resolution)
  const lines = all.slice(all.findLastIndex((l) => l.mb_per_minute_put_back) + 1).filter((l) => l.planned?.mb_per_minute)
  if (!lines.length) return []
  return (await sonarr("/qualitydefinition")).flatMap((d) => {
    let own = null
    let lowered = []
    for (const l of lines) {
      const [was, set] = [l.before, l.planned].map((x) => x.mb_per_minute?.find((one) => one.id === d.id))
      if (!was || !set) continue
      // Without a limit these are the server's own sizes, unless a limit removed by hand left its lowered ones behind.
      if (l.before.max_gb === null && !lowered.some((x) => x.max === was.max)) { own = was; lowered = [] }
      if (own && set.max !== own.max) lowered.push(set)
    }
    const from = { min: d.minSize ?? null, preferred: d.preferredSize ?? null, max: d.maxSize ?? null }
    const to = Object.fromEntries(Object.entries(from).map(([key, now]) => [key, lowered.some((x) => x[key] === now) ? own[key] : now]))
    // Sonarr turns down a minimum over the preferred size, or either over the maximum, so a number somebody chose comes first.
    if (to.max && to.preferred > to.max) to.preferred = to.max
    if (to.min) to.min = Math.min(to.min, to.preferred || Infinity, to.max || Infinity)
    const changed = Object.keys(from).filter((key) => from[key] !== to[key])
    const only = (sizes) => Object.fromEntries(changed.map((key) => [key, sizes[key]]))
    return changed.length ? [{ body: { ...d, minSize: to.min, preferredSize: to.preferred, maxSize: to.max }, shown: { quality: d.quality.name, from: only(from), to: only(to) } }] : []
  })
}

async function setSizeLimit(kind, resolution, maxGb, a) {
  const client = arrFor(kind)
  const { format, otherLimits, profiles, view: before } = await readSizeLimit(kind, resolution)
  const entry = { kind }
  // How things stood before any limit, so taking the last one off puts them back.
  const beforeAny = before.max_gb === null ? null : limitAudit(kind).filter((l) => l.before?.max_gb === null && !l.other_limits).at(-1)?.before
  const putBack = kind === "series" ? await sizesToPutBack(resolution) : []
  const sizes = putBack.length ? { mb_per_minute_put_back: putBack.map((x) => x.shown) } : {}
  if (kind === "series" && maxGb) entry.season_packs = "Not limited: Sonarr can't weigh a pack per episode, so it may take one that averages more. house_sweep names those Sonarr picked itself, and media_fill_missing leaves them."
  // A profile that already chases a higher format score keeps doing so, and may then replace a shelf file over the limit.
  const nextProfile = (p) => {
    const score = maxGb ? limitScore(p, format?.id) : 0
    const min = p.minFormatScore ?? 0
    const cutoff = p.cutoffFormatScore ?? 0
    const lowered = format && !otherLimits && cutoff === p.formatItems.find((f) => f.format === format.id)?.score
    return { score, cutoff: maxGb ? (cutoff <= min ? Math.min(cutoff, score) : cutoff) : lowered ? beforeAny?.profiles.find((x) => x.id === p.id)?.cutoff_format_score ?? min : cutoff }
  }
  const chasing = maxGb ? profiles.filter((p) => p.upgradeAllowed && nextProfile(p).cutoff > nextProfile(p).score).map((p) => p.name) : []
  if (chasing.length) entry.may_replace_shelf_files = `These profiles upgrade files for a better format score, so a file already here that is over the limit may be replaced: ${chasing.join(", ")}.`
  const planned = { max_gb: maxGb || null, profiles: profiles.map((p) => ({ id: p.id, name: p.name, score: maxGb ? nextProfile(p).score : null, cutoff_format_score: nextProfile(p).cutoff })) }
  if (!putBack.length && JSON.stringify(planned) === JSON.stringify(before)) return { ...entry, result: "unchanged", before, after: before }
  if (a.dry_run !== false) return { ...entry, ...sizes, result: "would_apply", before, after: planned }

  const audit = (more) => auditChange({ ...a, kind }, "media_quality_profile", { action: "set_size_limit", resolution, max_gb: maxGb, ...(otherLimits ? { other_limits: true } : {}), before, ...more })
  // Written first: a call cut short must not lose how things stood before the limit.
  const logged = audit({ planned })
  let restored = {}
  try {
    let formatId = format?.id
    if (maxGb) {
      const spec = (name, implementation, fields, required = true) => ({ name, implementation, negate: false, required, fields: Object.entries(fields).map(([key, value]) => ({ name: key, value })) })
      const body = { ...(format ? { id: format.id } : {}), name: `Size limit ${resolution}p: ${maxGb} GB`, includeCustomFormatWhenRenaming: false, specifications: [
        // The apps count a GB as 1024^3 bytes; the limit is in GB of 1000^3. The upper bound only has to be out of reach.
        spec("Bigger than the limit", "SizeSpecification", { min: (maxGb * 1e9) / GIB, max: 1_000_000 }),
        spec(`${resolution}p`, "ResolutionSpecification", { value: resolution }),
        ...(kind === "series" ? [
          // Either one. A daily show's episode, named by its date, has no release type (0) in Sonarr.
          spec("Single episode", "ReleaseTypeSpecification", { value: 1 }, false), spec("Unnumbered episode", "ReleaseTypeSpecification", { value: 0 }, false)] : []),
      ] }
      const saved = await client(format ? `/customformat/${format.id}` : "/customformat", { method: format ? "PUT" : "POST", body })
      formatId = saved.id
    }
    for (const p of await client("/qualityprofile")) {
      const next = nextProfile(profiles.find((x) => x.id === p.id) ?? p)
      await client(`/qualityprofile/${p.id}`, { method: "PUT", body: { ...p, cutoffFormatScore: next.cutoff, formatItems: p.formatItems.map((f) => (f.format === formatId ? { ...f, score: next.score } : f)) } })
    }
    // One at a time: Sonarr's bulk update leaves its cached sizes in force.
    for (const { body } of putBack) await client(`/qualitydefinition/${body.id}`, { method: "PUT", body })
    if (putBack.length) audit(restored = sizes)
    if (!maxGb && format) await client(`/customformat/${format.id}`, { method: "DELETE" })
    const { view: after } = await readSizeLimit(kind, resolution)
    return { ...entry, ...sizes, result: "applied", before, after, ...logged }
  } catch (e) {
    return { ...entry, ...restored, result: "failed", before, error: e.code ?? "failed", message: `${e.message}. Part of it may be set; the same call again finishes it.`, ...audit({ error: e.message }) }
  }
}

async function mediaSizeLimit(a) {
  const resolution = Number(a.resolution)
  if (!SIZE_LIMIT_RESOLUTIONS.includes(resolution)) return { result: "resolution_required", message: `Pass resolution: ${SIZE_LIMIT_RESOLUTIONS.join(", ")}. Each has its own limit.` }
  if (typeof a.max_gb !== "number" || !(a.max_gb >= 0)) return { result: "max_gb_required", message: "Pass max_gb: the most one film or episode may weigh, in GB. 0 takes the limit off." }
  const apps = []
  for (const kind of a.kind ? [a.kind] : ["movie", "series"]) {
    apps.push(await setSizeLimit(kind, resolution, a.max_gb, a).catch((e) => ({ kind, result: "failed", error: e.code ?? "failed", message: `${e.message}. Nothing was changed here.` })))
  }
  const results = [...new Set(apps.map((x) => x.result))]
  return { action: "set_size_limit", dry_run: a.dry_run !== false, resolution, max_gb: a.max_gb, result: results.length === 1 ? results[0] : results.includes("failed") ? "partly_failed" : a.dry_run !== false ? "would_apply" : "applied", apps,
    applies_to: "What Radarr and Sonarr pick from now on. Files already on the shelf and other resolutions stay as they are, downloads under way carry on, and a copy picked by hand with media_release_grab is still taken." }
}

export async function mediaQualityProfile(a) {
  const action = a.action ?? "read"
  if (!kindOk(a) && !(action === "set_size_limit" && a.kind === undefined)) return invalidKind()
  const dryRun = a.dry_run !== false
  const hasProfileId = a.profile_id !== undefined && a.profile_id !== null
  const hasServiceId = a.service_id !== undefined && a.service_id !== null
  const client = arrFor(a.kind)
  if (!dryRun && action !== "read" && !ownerWordsOf(a)) return OWNER_WORDS_REQUIRED
  const audit = (entry) => auditChange(a, "media_quality_profile", { action, ...entry })
  if (action === "set_size_limit") return mediaSizeLimit(a)

  if (action === "read") {
    let profiles
    if (hasProfileId) {
      const one = await getProfile(a.kind, Number(a.profile_id))
      if (!one) return profileNotFound(Number(a.profile_id))
      profiles = [one]
    } else {
      profiles = await client("/qualityprofile")
    }
    const limits = (await client("/customformat")).filter((f) => SIZE_LIMIT_NAME.test(f.name)).map((f) => {
      const [, resolution, maxGb] = SIZE_LIMIT_NAME.exec(f.name)
      const without = profiles.filter((p) => !(p.formatItems.find((x) => x.format === f.id)?.score <= limitScore(p, f.id))).map((p) => p.name)
      return { resolution: Number(resolution), max_gb: Number(maxGb), ...(without.length ? { not_in_force_on: without, fix: "The same set_size_limit call again covers these profiles." } : {}) }
    })
    const out = { kind: a.kind, result: "profiles", size_limits: limits, profiles: profiles.map(profileView) }
    if (hasServiceId) {
      const item = await getItem(a.kind, Number(a.service_id))
      if (!item) return { result: "no_such_item", kind: a.kind, service_id: Number(a.service_id) }
      out.item = itemView(item)
    }
    return out
  }

  if (action === "set_upgrade") {
    if (!hasProfileId) return { result: "profile_id_required" }
    const wantsCutoff = a.cutoff !== undefined || a.cutoff_name !== undefined
    if (!wantsCutoff && a.upgrade_allowed === undefined) {
      return { result: "no_change_requested", message: "Pass upgrade_allowed and/or cutoff (a quality id) or cutoff_name." }
    }
    const current = await getProfile(a.kind, Number(a.profile_id))
    if (!current) return profileNotFound(Number(a.profile_id))
    const next = { ...current }
    if (wantsCutoff) {
      const wanted = (current.items ?? []).find((i) => (a.cutoff !== undefined ? itemQualityId(i) === Number(a.cutoff) : String(itemQualityName(i)).toLowerCase() === String(a.cutoff_name).toLowerCase()))
      if (!wanted) return { result: "cutoff_not_in_profile", profile_id: current.id, qualities: profileView(current).qualities }
      next.cutoff = itemQualityId(wanted)
    }
    if (a.upgrade_allowed !== undefined) next.upgradeAllowed = Boolean(a.upgrade_allowed)
    const before = profileView(current)
    const after = profileView(next)
    if (before.cutoff === after.cutoff && before.upgrade_allowed === after.upgrade_allowed) return { action, dry_run: dryRun, result: "unchanged", before, after: before }
    if (dryRun) {
      const shared = await titlesUsing(a.kind, current.id)
      return { action, dry_run: true, result: "would_apply", before, after, titles_using_profile: shared,
               warning: `This profile is used by ${shared} ${a.kind === "series" ? "series" : "movie"} title(s) and the change applies to all of them. To change one title only, use action assign with that title's service_id and another profile.`,
               would_do: `Set ${a.kind === "series" ? "Sonarr" : "Radarr"} profile "${current.name}" to upgrade_allowed=${after.upgrade_allowed} with cutoff ${after.cutoff_name ?? after.cutoff}. Call again with dry_run false to apply.` }
    }
    const saved = await client(`/qualityprofile/${current.id}`, { method: "PUT", body: next })
    const appliedAfter = profileView(saved ?? next)
    return { action, dry_run: false, applied_at: new Date().toISOString(), result: "applied", before, after: appliedAfter, ...audit({ profile_id: current.id, before, after: appliedAfter }), next_step: UPGRADE_NEXT_STEP }
  }

  if (action === "assign") {
    if (!hasServiceId) return { result: "service_id_required" }
    if (!hasProfileId) return { result: "profile_id_required" }
    const item = await getItem(a.kind, Number(a.service_id))
    if (!item) return { result: "no_such_item", kind: a.kind, service_id: Number(a.service_id) }
    const profile = await getProfile(a.kind, Number(a.profile_id))
    if (!profile) return profileNotFound(Number(a.profile_id))
    const before = itemView(item)
    const after = itemView({ ...item, qualityProfileId: profile.id })
    if (before.quality_profile_id === profile.id) return { action, dry_run: dryRun, result: "unchanged", before, after: before }
    if (dryRun) {
      return { action, dry_run: true, result: "would_apply", before, after, profile: profileView(profile),
               would_do: `Put "${item.title ?? item.id}" on the "${profile.name}" profile. Call again with dry_run false to apply.` }
    }
    const saved = await client(`/${a.kind === "series" ? "series" : "movie"}/${item.id}`, { method: "PUT", body: { ...item, qualityProfileId: profile.id } })
    const assignedAfter = itemView(saved ?? { ...item, qualityProfileId: profile.id })
    return { action, dry_run: false, applied_at: new Date().toISOString(), result: "applied", before, after: assignedAfter,
             ...audit({ service_id: item.id, profile_id: profile.id, before, after: assignedAfter }), profile: profileView(profile), next_step: UPGRADE_NEXT_STEP }
  }

  return { result: "invalid_action", message: "action must be read, set_upgrade, assign or set_size_limit." }
}

// --------------------------------------------------------------- audio rule
//
// The owner's rule for dubs, kept by Unmanic: a title made in English starts in English and loses its other dubs. Off until
// the owner asks. Unmanic runs this plugin on every new file; it lives in this file because a release installs this one file.

const AUDIO_RULE_ID = "household_audio_rule"
export const AUDIO_RULE_PLUGIN = String.raw`"""Household audio rule for Unmanic: a title made in English starts in English and loses its other dubs.

Installed and set by the Butler (media_audio_rule). Audio and flags only: every kept stream is copied, never encoded.
A title made in another language, or whose language isn't certain, is left alone, and so is a file with no English track.
A track with no language tag always stays.
"""
import filecmp
import hashlib
import json
import os
import re
import struct
import subprocess
import urllib.request
from collections import Counter

from unmanic.libs.unplugins.settings import PluginSettings

# A file that came only for its audio travels under this suffix, so the encoder, which only opens video names, passes it by.
SUFFIX = "-audio"
MUXERS = {".mkv": "matroska", ".mp4": "mp4", ".m4v": "mp4"}
REORDER = "reorder_audio_streams_by_language"
ENGLISH = {"eng", "en"}
UNTAGGED = {"", "und", "mul", "mis", "zxx", "unk", "qaa"}


class Settings(PluginSettings):
    settings = {"titles_url": "", "titles_api_key": "", "tmdb_url": "", "tmdb_api_key": "", "shelf_file": ""}
    form_settings = {
        "titles_url": {"label": "Sonarr or Radarr list of titles, for each title's original language"},
        "titles_api_key": {"label": "API key", "input_type": "text"},
        "tmdb_url": {"label": "Jellyseerr address for one title, which says what TMDB has as its language"},
        "tmdb_api_key": {"label": "API key", "input_type": "text"},
        "shelf_file": {"label": "The file the Butler is queueing for its audio alone", "display": "hidden"},
    }


def language(stream):
    code = re.split("[-_]", (stream.get("tags") or {}).get("language", "").strip().lower())[0]
    return "eng" if code == "english" else code if len(code) in (2, 3) else "" # not a language code: as good as untagged


def aside(stream):
    """A commentary or a described track: never the one a film starts in."""
    flags = stream.get("disposition") or {}
    handler = next((v for k, v in (stream.get("tags") or {}).items() if k.lower() == "handler_name"), "") # where some tools name an MP4's tracks
    return bool(flags.get("comment") or flags.get("visual_impaired") or re.search(r"comment|descri|director|\bcast\b|crew|\bscore\b|isolated", titled(stream) + " " + handler, re.I))


def flagged(stream, *names):
    return any((stream.get("disposition") or {}).get(name) for name in names)


def plan(streams):
    """What to change so an English title starts in English: the audio to keep, in order, the audio to drop, and the
    foreign subtitles to quieten. None when the file is right already, or has no English track to start in."""
    audio = [s for s in streams if s.get("codec_type") == "audio"]
    if any(s.get("unsure") for s in audio):
        return None # one of them may be a commentary, so every track stays
    english = [s for s in audio if language(s) in ENGLISH and not aside(s)]
    if not english:
        return None
    first = next((s for s in english if flagged(s, "default")), english[0])
    keep = [first] + [s for s in audio if s is not first and language(s) in ENGLISH | UNTAGGED]
    quiet = [s for s in streams if s.get("codec_type") == "subtitle" and flagged(s, "default", "forced")
             and language(s) not in ENGLISH | UNTAGGED]
    if keep == audio and not quiet and not any(flagged(s, "default") for s in keep[1:]):
        return None
    return {"keep": keep, "drop": [s for s in audio if s not in keep], "quiet": quiet}


def begins(streams):
    """The audio track a player starts in."""
    audio = [s for s in streams if s.get("codec_type") == "audio"]
    return next((s for s in audio if flagged(s, "default")), audio[0] if audio else None)


def titled(stream):
    return (stream.get("tags") or {}).get("title", "")


def like_english(stream):
    """Whether Unmanic's reorder step, set to "eng", moves this track to the front. It looks in titles too, "engineer" included."""
    return language(stream) in ENGLISH or "eng" in titled(stream).lower()


def worse(stream, english):
    """How wrong it is for a title to start in this track. An English one: 1 for another language, 2 for a commentary."""
    if not english:
        return int(like_english(stream))
    return 2 if aside(stream) else int(language(stream) not in ENGLISH | UNTAGGED)


def pairs(came, now):
    """Each audio track that came, with what it is now. None when that isn't certain."""
    old, audio = ([s for s in streams if s.get("codec_type") == "audio"] for streams in (came, now))
    code = lambda s: "" if language(s) in UNTAGGED else language(s)
    named = lambda s: (code(s), titled(s))
    # Tracks that share language and title are still in the order they came. Where the titles are lost, so are those that share a
    # language, unless the reorder step told them apart by title.
    name = named if sorted(map(named, old)) == sorted(map(named, audio)) else code
    apart = {(code(s), like_english(s)) for s in old}
    if sorted(map(name, old)) != sorted(map(name, audio)) or (name is code and len(apart) > len(set(map(code, old)))):
        return None
    return [(was, audio.pop(next(n for n, s in enumerate(audio) if name(s) == name(was)))) for was in old]


def lost(came, now):
    """Whether Unmanic's work hid a commentary: its reorder step clears that flag, and ffmpeg drops an MP4's track names."""
    asides = lambda streams: sum(s.get("codec_type") == "audio" and aside(s) for s in streams)
    return asides(now) < asides(came)


def recall(came, now):
    """Gives each track back the title and the commentary flag it came with. Without them a commentary looks like the main
    track. Fails when a commentary was hidden and it isn't certain which track it is now."""
    found = pairs(came, now)
    if found is None and lost(came, now):
        raise LookupError("which track is the commentary")
    for was, track in found or []:
        if titled(was) and not titled(track):
            track.update(tags={**(track.get("tags") or {}), "title": titled(was)}, recalled=[])
        if aside(was):
            flags = [f for f in ("comment", "visual_impaired") if flagged(was, f)] or ["comment"]
            missing = [f for f in flags if not flagged(track, f)]
            if missing and not (aside(track) and "recalled" not in track):
                track.update(disposition={**(track.get("disposition") or {}), **{f: 1 for f in missing}}, recalled=missing)
    return now


def renamed(streams):
    """A plan that changes nothing but the names and flags of a file whose commentary lost its own. The next look would take it
    for the main track."""
    if not any("recalled" in s and aside(s) for s in streams):
        return None
    return {"keep": [s for s in streams if s.get("codec_type") == "audio"], "drop": [], "quiet": [], "first": begins(streams)}


def arrived(came, now, english):
    """For a file the rule itself has nothing to do to: a plan that undoes what Unmanic's work did to where it starts. A title
    that now starts in a worse track than it did gets the audio order it came with, and a subtitle that didn't come up by itself
    doesn't now. None when there is nothing to undo."""
    of = lambda streams, kind: [s for s in streams if s.get("codec_type") == kind]
    old, audio, subtitles, before = of(came, "audio"), of(now, "audio"), of(now, "subtitle"), of(came, "subtitle")
    if not old or not audio:
        return None
    keep, first = audio, begins(audio)
    if worse(first, english) > worse(begins(old), english):
        found = pairs(came, now)
        if found:
            keep, first = [track for _, track in found], next(track for was, track in found if was is begins(old))
    code = lambda s: "" if language(s) in UNTAGGED else language(s)
    marks = []
    if [code(s) for s in subtitles] == [code(s) for s in before]:
        marks = [(s, "".join("-" + flag for flag in ("default", "forced") if flagged(s, flag) and not flagged(was, flag)))
                 for s, was in zip(subtitles, before)]
    marks = [(s, off) for s, off in marks if off]
    if keep == audio and first is begins(audio) and not marks:
        return None
    return {"keep": keep, "drop": [], "quiet": [], "first": first, "marks": marks}


def names_in_mp4(path):
    """An MP4's own track names, by track number. ffmpeg writes them but never reads them."""
    def boxes(data):
        at = 0
        while at + 8 <= len(data):
            size, kind = struct.unpack(">I4s", data[at:at + 8])
            head = 8
            if size == 1:
                size, head = struct.unpack(">Q", data[at + 8:at + 16])[0], 16
            size = size or len(data) - at
            if size < head:
                return
            yield kind, data[at + head:at + size]
            at += size
    names, end = None, os.path.getsize(path)
    with open(path, "rb") as film:
        at = 0
        while at + 8 <= end:
            film.seek(at)
            size, kind = struct.unpack(">I4s", film.read(8))
            head = 8
            if size == 1:
                size, head = struct.unpack(">Q", film.read(8))[0], 16
            size = size or end - at
            if size < head:
                break
            if kind == b"moov" and size < 1 << 28: # a damaged size must not read a whole film into memory
                names = {}
                for part, track in boxes(film.read(size - head)):
                    inside = dict(boxes(track)) if part == b"trak" else {}
                    name = dict(boxes(inside.get(b"udta", b""))).get(b"name", b"").decode("utf-8", "replace").strip("\0 ")
                    if name:
                        header = inside[b"tkhd"]
                        names[struct.unpack(">I", header[20:24] if header[0] else header[12:16])[0]] = name
            at += size
    if names is None:
        raise LookupError("no list of tracks")
    return names


def probe(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-show_streams", "-show_format", "-show_chapters", "-of", "json", path],
                         capture_output=True, check=True).stdout
    found = json.loads(out)
    if path.lower().endswith((".mp4", ".m4v")):
        # An MP4 always has one subtitle marked default, so its subtitle flags say nothing and can't be cleared.
        try:
            names = names_in_mp4(path)
        except (struct.error, LookupError):
            names = {} # not laid out as an MP4 should be
            for stream in found["streams"]:
                stream["unsure"] = True
        for stream in found["streams"]:
            if stream.get("codec_type") == "subtitle":
                stream["disposition"] = {}
            name = names.get(int(stream.get("id", "0"), 16))
            if name:
                stream["tags"] = {"title": name, **(stream.get("tags") or {})}
    return found


class NoAnswer(Exception):
    """A service that knows the title's language didn't answer, or the rule is off: then there is no address to ask."""


def ask(url, key):
    # Inside a bridged container the server itself is the default gateway, so its own address is tried there too.
    with open("/proc/net/route") as routes:
        gateway = next((r.split()[2] for r in routes if r.split()[1] == "00000000"), "0100007F")
    address = ".".join(str(b) for b in reversed(bytes.fromhex(gateway)))
    for host in (url, re.sub(r"//(localhost|127\.0\.0\.1)\b", "//" + address, url)):
        try:
            with urllib.request.urlopen(urllib.request.Request(host, headers={"X-Api-Key": key}), timeout=30) as reply:
                return json.load(reply)
        except (OSError, ValueError):
            continue
    raise NoAnswer(url)


def made_in(path, library_id):
    """The title's original language, by the folder Sonarr or Radarr keeps it in; None when not known. "English" only when
    TMDB says so too: Sonarr and Radarr say English when they don't know the language or have no name for it."""
    setting = Settings(library_id=library_id).get_setting
    folders = [name for name in path.split("/")[:-1] if name]
    found = [t for t in ask(setting("titles_url"), setting("titles_api_key"))
             if os.path.basename((t.get("path") or "").rstrip("/")) in folders]
    names = {(t.get("originalLanguage") or {}).get("name") for t in found}
    if len(names) != 1:
        return None
    if names != {"English"}:
        return names.pop()
    if not all(t.get("tmdbId") for t in found):
        return "unclear, not on TMDB"
    codes = {ask("{}{}".format(setting("tmdb_url"), t.get("tmdbId")), setting("tmdb_api_key")).get("originalLanguage") for t in found}
    return "English" if codes == {"en"} else "unclear, TMDB says {}".format(", ".join(sorted(str(c) for c in codes)))


def mark(kind, path, library_id):
    """Where this plugin notes something about one file, between Unmanic's steps: "queued" (it asked for the task; holds
    the stamp of a file the Butler queued for its audio alone) or "failed" (its fix didn't pass the checks; holds the
    file's stamp, so a new file gets a new try)."""
    folder = os.path.join(Settings(library_id=library_id).get_profile_directory(), kind)
    os.makedirs(folder, exist_ok=True)
    return os.path.join(folder, hashlib.sha256(path.encode()).hexdigest())


def read(path):
    try:
        with open(path) as note:
            return note.read()
    except FileNotFoundError:
        return None


def write(path, text):
    with open(path, "w") as note:
        note.write(text)


def due(path, library_id, besides=None):
    """Whether Unmanic would have taken this file without the rule, for a re-encode say. It stops at the first step with an
    answer, and this plugin is the first, so the others are asked here, in the same way. Not the one named "besides"."""
    from unmanic.libs.plugins import PluginsHandler
    handler, step = PluginsHandler(), "library_management.file_test"
    shared = {}
    for plugin in handler.get_enabled_plugin_modules_by_type(step, library_id=library_id):
        asked = {"library_id": library_id, "path": path, "issues": [], "priority_score": 0,
                 "shared_info": shared, "add_file_to_pending_tasks": None}
        if plugin.get("plugin_id") not in ("household_audio_rule", besides) and handler.exec_plugin_runner(asked, plugin.get("plugin_id"), step):
            if asked["add_file_to_pending_tasks"] is not None:
                return asked["add_file_to_pending_tasks"]
    return False


def reorders(library_id, streams):
    """Whether Unmanic's own reorder step is used here and will put English first. It can also look up a title's original
    language, and then a file with several others may still need it."""
    from unmanic.libs.plugins import PluginsHandler
    from unmanic.libs.unplugins import PluginExecutor
    if not any(p.get("plugin_id") == REORDER for p in PluginsHandler().get_enabled_plugin_modules_by_type("worker.process", library_id=library_id)):
        return False
    chosen = PluginExecutor().get_plugin_settings(REORDER, library_id=library_id)[0]
    others = {language(s) for s in streams if s.get("codec_type") == "audio" and not like_english(s)}
    return (str(chosen.get("Search String")).strip().lower() in ENGLISH
            and (len(others) < 2 or not (chosen.get("use_radarr") or chosen.get("use_sonarr"))))


def on_library_management_file_test(data, **_kwargs):
    path = data["path"]
    if os.path.splitext(path)[1].lower() not in MUXERS or not Settings(library_id=data["library_id"]).get_setting("titles_url"):
        return
    streams = probe(path)["streams"]
    found = plan(streams)
    # The move undoes what the reorder step does to these, so a file that only that step wants would come by at every scan.
    front, start = next((s for s in streams if s.get("codec_type") == "audio" and like_english(s)), None), begins(streams)
    undone = lambda english: front is not None and worse(front, english) > worse(start, english)
    pointless = lambda english: undone(english) and reorders(data["library_id"], streams) and not due(path, data["library_id"], besides=REORDER)
    if not found:
        try:
            if (undone(True) or undone(False)) and pointless(made_in(path, data["library_id"]) == "English"):
                data["add_file_to_pending_tasks"] = False
        except NoAnswer:
            pass
        return
    names = lambda tracks: ", ".join(language(t) or "untagged" for t in tracks) or "none"
    answered = True
    try:
        made = made_in(path, data["library_id"])
    except NoAnswer:
        made, answered = "not known, a service didn't answer", False
    if made != "English":
        says = "left alone, original language {}".format(made or "not known")
        if answered and pointless(False):
            data["add_file_to_pending_tasks"] = False
    elif read(mark("failed", path, data["library_id"])) == stamp(path):
        says = "left alone, an earlier try didn't pass the checks"
    else:
        data["add_file_to_pending_tasks"] = True
        queued = mark("queued", path, data["library_id"])
        if path == Settings(library_id=data["library_id"]).get_setting("shelf_file"):
            write(queued, stamp(path))
        elif read(queued) != stamp(path): # a look at a file the Butler queued must not undo that
            write(queued, "")
        says = "keep {}; remove {}; foreign subtitles to quieten: {}".format(names(found["keep"]), names(found["drop"]), len(found["quiet"]))
    data["issues"].append({"id": "household_audio_rule", "message": "Audio: " + says})


def stamp(path):
    facts = os.stat(path)
    return "{} {}".format(facts.st_size, facts.st_mtime_ns)


def pictures(streams):
    return [s for s in streams if s.get("codec_type") == "video" and flagged(s, "attached_pic")]


def on_worker_process(data, **_kwargs):
    # Only a file that came for its audio alone. Any other is here for Unmanic's own work, and its audio is put right in the
    # move, on whatever that work made of it.
    source = data["original_file_path"]
    extension = os.path.splitext(source)[1].lower()
    queued = mark("queued", source, data["library_id"])
    if extension not in MUXERS or not os.path.exists(queued):
        return
    note = read(queued)
    os.remove(queued)
    before = stamp(source) # before the look at its tracks: a file swapped in between must not get this file's plan
    if note != before and due(source, data["library_id"]):
        return
    streams = probe(source)["streams"]
    found = plan(streams)
    try:
        wanted = found and read(mark("failed", source, data["library_id"])) != before and made_in(source, data["library_id"]) == "English"
    except NoAnswer:
        wanted = False
    data["file_out"] = os.path.splitext(data["file_out"])[0] + extension + SUFFIX
    folder = os.path.dirname(data["file_out"])
    os.makedirs(folder, exist_ok=True) # Unmanic makes it only once a step has run
    write(os.path.join(folder, "source-stamp"), before if wanted else "nothing to put back")
    # When the reason it came no longer holds, stepping aside would have its picture re-encoded. So a copy goes on, which the
    # encoder passes by and the move throws away. A whole one, whatever happens to it.
    data["exec_command"] = rewrite(source, streams, found, data["file_out"], extension) if wanted else ["cp", source, data["file_out"]]


def rewrite(source, streams, found, out, extension):
    """The ffmpeg command that carries out a plan. Every kept stream is copied, never encoded."""
    matroska = MUXERS[extension] == "matroska"
    command = ["ffmpeg", "-hide_banner", "-nostdin", "-y", "-i", source, "-map", "0:V?" if matroska else "0:v?"]
    for track in found["keep"]:
        command += ["-map", "0:{}".format(track["index"])]
    command += ["-map", "0:s?", "-map", "0:t?", "-c", "copy", "-strict", "-2", "-max_muxing_queue_size", "4096"]
    first = found.get("first", found["keep"][0])
    for position, track in enumerate(found["keep"]):
        command += ["-disposition:a:{}".format(position), ("+default" if track is first else "-default") + "".join("+" + flag for flag in track.get("recalled", []))]
    subtitles = [s for s in streams if s.get("codec_type") == "subtitle"]
    for kind, tracks in ("a", found["keep"]), ("s", subtitles):
        for position, track in enumerate(tracks):
            if titled(track) and (not matroska or "recalled" in track): # ffmpeg carries an MKV's own over by itself
                command += ["-metadata:s:{}:{}".format(kind, position), "title=" + titled(track)]
    for track, off in found.get("marks") or [(s, "-default-forced") for s in found["quiet"]]:
        command += ["-disposition:s:{}".format(subtitles.index(track)), off]
    if matroska:
        command += ["-default_mode", "passthrough"]
        # ffmpeg reads an attached cover as a video track and would write it back as one, so covers are attached again.
        attached = sum(s.get("codec_type") == "attachment" for s in streams)
        for position, cover in enumerate(pictures(streams)):
            image = os.path.join(os.path.dirname(out), "cover-{}".format(position))
            subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-y", "-i", source, "-map", "0:{}".format(cover["index"]),
                            "-c", "copy", "-frames:v", "1", "-f", "image2pipe", image], check=True)
            command += ["-attach", image]
            for tag in ("filename", "mimetype"):
                command += ["-metadata:s:t:{}".format(attached + position), "{}={}".format(tag, (cover.get("tags") or {}).get(tag, ""))]
    return command + ["-f", MUXERS[extension], out]


def seconds(stream):
    clock = (stream.get("tags") or {}).get("DURATION", "")
    if re.fullmatch(r"\d+:\d+:[\d.]+", clock):
        hours, minutes, rest = clock.split(":")
        return int(hours) * 3600 + int(minutes) * 60 + float(rest)
    return float(stream.get("duration") or 0)


def sound(source, fixed, change=plan, came=None):
    """Whether the fixed file may replace the source: same picture, covers, subtitles, attachments, chapters and length, exactly the
    audio that was meant to stay, and nothing is left of what "change" would do."""
    old, new = probe(source), probe(fixed)
    if came:
        recall(came, old["streams"])
    meant = change(old["streams"])
    count = lambda found: [len(found.get("chapters", [])), len(pictures(found["streams"]))] + [
        sum(s.get("codec_type") == kind for s in found["streams"]) for kind in ("video", "subtitle", "attachment")]
    track = lambda s: ("" if language(s) in UNTAGGED else language(s), s.get("codec_name"), s.get("channels"))
    length = float(old["format"]["duration"])
    if meant and any(seconds(s) > length - 2 for s in meant["drop"]):
        # The dub going out may be what made the file this long.
        length = max((seconds(s) for s in old["streams"] if s not in meant["drop"]), default=0) or length
    return (meant is not None and count(old) == count(new)
            and [track(s) for s in meant["keep"]] == [track(s) for s in new["streams"] if s.get("codec_type") == "audio"]
            and abs(length - float(new["format"]["duration"])) < 2
            and change(new["streams"]) is None)


def turn_down_bigger(data):
    """Has Unmanic's own size step, where it is used, put the original back over a bigger result. It comes after this one, and
    the audio has to be put right in the file that is really going to the shelf."""
    from unmanic.libs.plugins import PluginsHandler
    handler, step, size = PluginsHandler(), "postprocessor.file_move", "reject_files_larger_than_original"
    if any(plugin.get("plugin_id") == size for plugin in handler.get_enabled_plugin_modules_by_type(step, library_id=data["library_id"])):
        handler.exec_plugin_runner(dict(data), size, step)


def finish(data, cached, source):
    """After Unmanic's own work on a file: puts right the audio, and the subtitle an encoder marks to come up by itself, in what
    that work made. A title the rule leaves alone starts as it came.
    If that can't be done, Unmanic's result goes to the shelf as it is, as without the rule, unless that hides which track is
    a commentary: then the original stays."""
    if not Settings(library_id=data["library_id"]).get_setting("titles_url"):
        return
    hidden = False
    try:
        turn_down_bigger(data)
        # The original put back under a changed kind of name, an mp4 called .mkv, is fixed as what it is, where it is.
        back = os.path.splitext(cached)[1] != os.path.splitext(source)[1] and filecmp.cmp(cached, source, shallow=False)
        made = source if back else cached
        extension = os.path.splitext(made)[1].lower()
        if extension not in MUXERS:
            return
        fixed = os.path.join(os.path.dirname(cached), "fixed" + extension)
        came, streams = probe(source)["streams"], probe(made)["streams"]
        code = lambda s: "" if language(s) in UNTAGGED else language(s)
        count = lambda found, only: Counter(code(s) for s in found if s.get("codec_type") == "audio" and only(s))
        every = lambda s: True
        # Another step may take a commentary out. One that lost only its mark is still there: more marks went than tracks.
        gone = count(came, every) - count(streams, every)
        hidden = any(marks > gone[c] for c, marks in (count(came, aside) - count(streams, aside)).items())
        recall(came, streams)
        if not (plan(streams) or renamed(streams) or arrived(came, streams, True) or arrived(came, streams, False)):
            return
        try:
            english = made_in(source, data["library_id"]) == "English"
            # A dub goes only when every track is known to be one that came. Otherwise they all stay.
            sure = pairs(came, streams) is not None and not any(s.get("unsure") for s in came)
            ours = english and sure and (plan(streams) or plan(came))
            change = lambda now: (plan(now) if ours else arrived(came, now, english)) or renamed(now)
        except NoAnswer:
            change = renamed # needs no language
        found = change(streams)
        if not found:
            return
        command = rewrite(made, streams, found, fixed, extension)
        subprocess.run(command[:1] + ["-v", "error"] + command[1:], check=True)
        if not sound(made, fixed, change, came):
            raise ValueError("the fix didn't pass its checks")
    except (subprocess.CalledProcessError, OSError, LookupError, ValueError):
        if hidden:
            # On the shelf the commentary would pass for the main track, and a later look would drop the real one.
            data["remove_source_file"] = data["run_default_file_copy"] = data["copy_file"] = False
        return
    # Nothing may move or go until the last step that can fail is done: with another kind of file, Unmanic removes the original.
    remove = data["remove_source_file"]
    data["remove_source_file"] = data["run_default_file_copy"] = False
    write(cached, "x") # as below
    data.update(copy_file=True, file_in=fixed, remove_source_file=remove and not back)
    if back:
        data["file_out"] = source


def on_postprocessor_file_movement(data, **_kwargs):
    cached, source = data["file_in"], data["source_data"]["abspath"]
    if not cached.endswith(SUFFIX):
        return finish(data, cached, source)
    # First, so nothing below can cost the household its file: Unmanic's own move would put the suffixed name on the shelf.
    data["remove_source_file"] = data["run_default_file_copy"] = data["copy_file"] = False
    fixed = os.path.join(os.path.dirname(cached), "fixed" + os.path.splitext(source)[1])
    os.rename(cached, fixed)
    # Later steps look at the cached name. One byte keeps "larger than the original" from undoing the fix or marking the file.
    write(cached, "x")
    if read(os.path.join(os.path.dirname(cached), "source-stamp")) != stamp(source):
        return
    try:
        passed = sound(source, fixed)
    except (subprocess.CalledProcessError, LookupError, ValueError):
        passed = False # a file that can't even be read or measured
    if passed:
        data.update(copy_file=True, file_in=fixed, file_out=source)
    else:
        write(mark("failed", source, data["library_id"]), stamp(source))
`
const AUDIO_RULE_VERSION = `1.${createHash("sha256").update(AUDIO_RULE_PLUGIN).digest("hex").slice(0, 8)}`

const unmanic = (path, body) => req(UNMANIC_URL, `/unmanic/api/v2${path}`, body === undefined ? {} : { method: "POST", body, timeoutMs: 90_000, question: !/\/(?:update|save|write|create)$/u.test(path) })

// Unmanic installs a plugin from a zip. Stored, not compressed: two small files need no library.
function zip(files) {
  const parts = []
  const index = []
  let offset = 0
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text)
    const common = Buffer.alloc(26)
    common.writeUInt16LE(20, 0)
    common.writeUInt16LE(0x21, 8) // 1980-01-01, the format's first day
    common.writeUInt32LE(crc32(data), 10)
    common.writeUInt32LE(data.length, 14)
    common.writeUInt32LE(data.length, 18)
    common.writeUInt16LE(name.length, 22)
    const tail = Buffer.alloc(14)
    tail.writeUInt32LE(offset, 10)
    index.push(Buffer.from("PK\x01\x02\x14\x00", "latin1"), common, tail, Buffer.from(name))
    const local = Buffer.concat([Buffer.from("PK\x03\x04", "latin1"), common, Buffer.from(name), data])
    parts.push(local)
    offset += local.length
  }
  const directory = Buffer.concat(index)
  const end = Buffer.alloc(22)
  end.write("PK\x05\x06", "latin1")
  end.writeUInt16LE(parts.length, 8)
  end.writeUInt16LE(parts.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, directory, end])
}

async function installAudioPlugin() {
  const info = { id: AUDIO_RULE_ID, name: "Household audio rule", author: "The Butler", version: AUDIO_RULE_VERSION, tags: "audio", icon: "", platform: ["all"], compatibility: [2], priorities: {},
    description: "Starts titles made in English in English and removes their other dubs. Audio only: nothing is re-encoded." }
  // Built by hand: Unmanic reads the first part's three header lines by position from one chunk, and can't read Node's FormData.
  const body = Buffer.concat([Buffer.from(`--ouro\r\nContent-Disposition: form-data; name="fileName"; filename="${AUDIO_RULE_ID}.zip"\r\nContent-Type: application/zip\r\n\r\n`),
    zip({ "plugin.py": AUDIO_RULE_PLUGIN, "info.json": JSON.stringify(info) }), Buffer.from("\r\n--ouro--\r\n")])
  const refused = (why) => new ServiceError("unmanic_refused_plugin", `Unmanic didn't install the audio plugin (${why})`)
  const saved = await req(UNMANIC_URL, "/unmanic/api/v2/upload/plugin/file", { method: "POST", type: "multipart/form-data", body })
    .catch((e) => { throw /^unmanic_http_/u.test(e.code ?? "") ? refused(e.code.slice("unmanic_http_".length)) : e })
  if (!saved?.success) throw refused("it said no")
}

// Where the plugin asks for each title's original language: Sonarr or Radarr, and TMDB through Jellyseerr. Both must say
// English, because Sonarr and Radarr also say it when they don't know (7 of 1,308 titles on 2026-12-26).
const titlesSettings = (kind) => ({ ...(kind === "series" ? { titles_url: `${SONARR.url}/api/v3/series`, titles_api_key: SONARR.apiKey } : { titles_url: `${RADARR.url}/api/v3/movie`, titles_api_key: RADARR.apiKey }),
  tmdb_url: `${SEERR.url}/api/v1/${kind === "series" ? "tv" : "movie"}/`, tmdb_api_key: SEERR.apiKey })
const audioPluginInfo = (libraryId) => unmanic("/plugins/info", { plugin_id: AUDIO_RULE_ID, library_id: libraryId })

// Unmanic's libraries by what they hold, with each step's plugins in running order. version: the plugin's, once it is in
// this library. rule: null (off), "on" or "stale" (an older release's plugin, or one that can't ask for a title's language).
async function unmanicLibraries() {
  const { results: types } = await unmanic("/plugins/flow/types")
  const libraries = []
  for (const { id, name, path } of (await unmanic("/settings/libraries")).libraries) {
    const kind = /tv|show|series/iu.test(name) ? "series" : /movie|film/iu.test(name) ? "movie" : null
    const flow = {}
    let version = null
    for (const type of types) {
      const { results } = await unmanic("/plugins/flow", { library_id: id, plugin_type: type })
      flow[type] = results.map((p) => p.plugin_id)
      version = results.find((p) => p.plugin_id === AUDIO_RULE_ID)?.version ?? version
    }
    let rule = null
    // A plugin Unmanic can't load is missing from the steps, though the library still has it, or is listed without settings.
    let unread = Boolean(kind && !version) && (await unmanic("/settings/library/read", { id })).plugins.enabled_plugins.some((p) => p.plugin_id === AUDIO_RULE_ID)
    if (version && kind) {
      const { settings } = await audioPluginInfo(id)
      const has = (key) => settings.find((x) => x.key === key)?.value
      unread = has("titles_url") === undefined
      if (has("titles_url")) rule = version === AUDIO_RULE_VERSION && Object.entries(titlesSettings(kind)).every(([key, value]) => has(key) === value) ? "on" : "stale"
    }
    libraries.push({ id, name, path, kind, flow, version, rule, unread })
  }
  return libraries
}

const libraryView = (l) => ({ library: l.name, holds: l.kind, rule: l.unread ? "can't tell: Unmanic has the rule but doesn't show its settings" : l.rule === "stale" ? "on, but not up to date" : l.rule ?? "off", steps_in_order: l.flow["worker.process"] })

// The rule decides first whether a file needs work, and its own move comes first. Among the steps it goes before the encoder,
// which then passes by a file that came only for its audio. The step that puts back an original over a bigger result is
// usually last; when other steps follow it, the encoder may be one of them, and the rule goes between.
function flowWithRule(flow) {
  const next = Object.fromEntries(Object.entries(flow).map(([type, ids]) => [type, ids.filter((id) => id !== AUDIO_RULE_ID)]))
  next["library_management.file_test"].unshift(AUDIO_RULE_ID)
  next["postprocessor.file_move"].unshift(AUDIO_RULE_ID)
  const steps = next["worker.process"]
  const after = steps.indexOf("reject_files_larger_than_original") + 1
  steps.splice(after === steps.length ? 0 : after, 0, AUDIO_RULE_ID)
  return next
}

// now: the steps as Unmanic has them, where flow is the order the household had before a save was cut short.
const inPlace = (l) => JSON.stringify(flowWithRule(l.flow)) === JSON.stringify(l.now ?? l.flow)

// What an update of the rule still waits for, next to the audit file. The house sweep (src/repertoire/house-sweep.ts) reads it.
// move: the libraries where the rule's step still has to move. flows: a library's steps as they were before its move began,
// because Unmanic drops the old order before it saves the new one.
const besideAudit = (name) => join(dirname(auditPath()), name)
const readState = (name) => { try { return JSON.parse(readFileSync(besideAudit(name), "utf8")) } catch { return null } }
function writeState(name, value) {
  mkdirSync(dirname(auditPath()), { recursive: true })
  const tmp = `${besideAudit(name)}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(value))
  renameSync(tmp, besideAudit(name))
}
const UPDATE_NOTE = "audio-rule-update.json"
const noteUpdate = (entry) => writeState(UPDATE_NOTE, { since: readState(UPDATE_NOTE)?.since ?? new Date().toISOString(), ...entry })
const clearUpdateNote = () => { try { rmSync(besideAudit(UPDATE_NOTE), { force: true }) } catch { /* only a note */ } }
const withNotedFlows = (libraries) => {
  const { flows = {}, move = [] } = readState(UPDATE_NOTE) ?? {}
  return libraries.map((l) => (!l.version || !(flows[l.id] || move.includes(l.id)) ? l : !flows[l.id] ? { ...l, noted: true } : { ...l, noted: true, now: l.flow, flow: Object.fromEntries(Object.entries(l.flow).map(([type, ids]) => {
    const before = (flows[l.id][type] ?? []).filter((id) => ids.includes(id))
    return [type, [...before, ...ids.filter((id) => !before.includes(id))]]
  })) }))
}

// What the owner last asked for. Written before anything waits, so whatever is already running sees an "off" and gives way.
// done: it went through. An "off" that didn't is finished by the next look, never forgotten.
const ASKED = "audio-rule-asked.json"
const lastAsked = () => readState(ASKED) ?? {}
const markAsked = (more) => { try { writeState(ASKED, { ...lastAsked(), ...more }) } catch { /* it can be asked again */ } }
const RULE_OFF = { titles_url: "" }
// An older release keeps no such record, so its later "on" shows only in the audit file.
function offUnfinished() {
  const asked = lastAsked()
  if (asked.enabled !== false || asked.done) return false
  const set = lastSetInAudit((l) => !l.asked)
  return !(set?.enabled && set.at > asked.at)
}
// One write that turns the rule on in a library. An "off" that came while Unmanic was slow to take it has the last word.
async function unlessTurnedOff(l, overtaken, write) {
  try { return await write() } finally {
    if (overtaken() && lastAsked().enabled === false) {
      const { id, done = false } = lastAsked()
      markAsked({ done: false }) // this library's write went past an "off" that may already have gone through
      await saveRuleSettings(l, RULE_OFF)
      if (lastAsked().id === id) markAsked({ done })
    }
  }
}

// Several Butler processes each run this server, and Unmanic only takes a plugin's settings all at once.
const LOCK_STALE_MS = 10 * 60_000
const lockAudioRule = () => takeLock(besideAudit("audio-rule.lock"), LOCK_STALE_MS)
/** Takes a lock other processes see too, or returns null while somebody holds it. */
function takeLock(path, staleMs) {
  const mine = randomUUID()
  const holder = () => { try { return readFileSync(path, "utf8") } catch { return null } }
  mkdirSync(dirname(path), { recursive: true })
  try {
    const held = holder()
    if (held !== null && Date.now() - statSync(path).mtimeMs > staleMs && holder() === held) rmSync(path, { force: true })
    writeFileSync(path, mine, { flag: "wx" })
  } catch (e) { if (["EEXIST", "ENOENT"].includes(e.code)) return null; throw e }
  return () => { try { if (holder() === mine) rmSync(path, { force: true }) } catch { /* goes stale */ } }
}
// For what somebody asked for: waits its turn, but a holder that hangs or died doesn't stop it.
async function withAudioRuleLock(work, { waitMs = 60_000, must = false } = {}) {
  const lock = () => { try { return lockAudioRule() } catch (e) { if (must) throw e; return () => {} } }
  let unlock = lock()
  for (const until = Date.now() + waitMs; !unlock && Date.now() < until; unlock = lock()) await new Promise((r) => setTimeout(r, 250))
  if (!unlock && must) throw new Error("The audio rule is being changed right now, so try this file again in a few minutes")
  try { return await work() } finally { unlock?.() }
}

const RULE_UNREAD = "Unmanic has the audio rule but doesn't show its settings, so nobody can tell whether it is on. Unmanic may need a restart."
const filesOnTheirWay = async () => (await unmanic("/pending/tasks", { start: 0, length: 1 })).recordsTotal

async function installRule() {
  await installAudioPlugin()
  await audioPluginInfo(0) // Unmanic can't save a new plugin's settings until it has read them once.
}
async function saveRuleSettings(l, wanted, { onlyIfOn = false } = {}) {
  const { settings } = await audioPluginInfo(l.id)
  if (onlyIfOn && !settings.find((x) => x.key === "titles_url")?.value) return false
  await unmanic("/plugins/settings/update", { plugin_id: AUDIO_RULE_ID, library_id: l.id, settings: settings.map((x) => ({ ...x, value: wanted[x.key] ?? x.value })) })
  return true
}
// Moves steps with Unmanic's order call, which leaves the plugins themselves in the library whatever happens. Says whether they moved.
async function saveRuleOrder(l) {
  const wanted = flowWithRule(l.flow)
  let moved = true
  for (const [type, ids] of Object.entries(wanted)) {
    if (JSON.stringify(ids) === JSON.stringify((l.now ?? l.flow)[type])) continue
    const { results } = await unmanic("/plugins/flow", { library_id: l.id, plugin_type: type })
    await unmanic("/plugins/flow/save", { library_id: l.id, plugin_type: type, plugin_flow: ids.flatMap((id) => results.find((p) => p.plugin_id === id) ?? []) })
    const { results: now } = await unmanic("/plugins/flow", { library_id: l.id, plugin_type: type })
    moved &&= JSON.stringify(now.map((p) => p.plugin_id)) === JSON.stringify(ids)
  }
  return moved
}
// Before a library's first move, never earlier: until then the order is the household's to change.
const noteFlow = (l, entry) => noteUpdate({ ...entry, flows: { ...readState(UPDATE_NOTE)?.flows, [l.id]: l.flow } })

// Versions from before 0.2.0-alpha.96, which can drop a film's main track for a commentary (#121).
const LOSES_MAIN_TRACK = ["1.1d44f3bb", "1.27acca2d", "1.21ee36cc"]

// The owner's yes to the rule covers its later versions, so a release brings a rule that is on up to date by itself, in the
// libraries where it is on. One that is off stays off. Answers "off", "current", "updated", "busy", "elsewhere" or "failed",
// and throws when Unmanic can't be read, which is never taken for "off".
let settled = false
export async function updateAudioRule() {
  const unlock = lockAudioRule()
  if (!unlock) return "elsewhere"
  try {
    const asked = lastAsked()
    const overtaken = () => lastAsked().id !== asked.id
    const read = async () => {
      const libraries = (await unmanicLibraries()).filter((l) => l.kind)
      if (libraries.some((l) => l.unread)) throw new ServiceError("unmanic_rule_unread", RULE_UNREAD)
      return libraries
    }
    const audit = (entry) => auditChange({ caller: "release update" }, "media_audio_rule", { action: "update", version: AUDIO_RULE_VERSION, ...entry })
    let libraries = withNotedFlows(await read())
    if (offUnfinished()) {
      const left = libraries.filter((l) => l.rule)
      for (const l of left) if (!overtaken()) await saveRuleSettings(l, RULE_OFF)
      if (overtaken()) return "elsewhere"
      libraries = withNotedFlows(await read())
      if (libraries.some((l) => l.rule)) throw new Error("Unmanic took the off but doesn't show it")
      markAsked({ done: true })
      ruleIsOff()
      if (left.length) audit({ finished: "off", after: libraries.map(libraryView) })
    }
    const on = libraries.filter((l) => l.rule)
    // Keys and addresses are checked once: two servers started with different ones would undo each other for ever.
    const stale = on.filter((l) => l.rule === "stale" && (!settled || l.version !== AUDIO_RULE_VERSION))
    // The order of the steps is the household's own, except where an older release put the rule or a save was cut short.
    const moving = libraries.filter((l) => (l.noted || stale.includes(l)) && !inPlace(l))
    if (!stale.length && !moving.length) {
      clearUpdateNote()
      settled = true
      return on.length ? "current" : "off"
    }
    const install = stale.some((l) => l.version !== AUDIO_RULE_VERSION)
    const logged = Boolean(readState(UPDATE_NOTE)?.logged)
    // Without a reason the note only keeps an order, and the house sweep has nothing to say.
    let move = moving.map((l) => l.id)
    const note = (reason, more) => ({ ...(on.length ? { reason } : {}), logged, move, flows: readState(UPDATE_NOTE)?.flows ?? {}, ...more })
    const risky = on.some((l) => LOSES_MAIN_TRACK.includes(l.version)) ? { risky: true } : {}
    // As in setAudioRule: never the plugin or its place under files on their way through.
    const busy = async (more) => {
      const waiting = await filesOnTheirWay()
      if (waiting && !overtaken()) noteUpdate(note("busy", { waiting, ...more }))
      return waiting > 0
    }
    if ((install || moving.length) && await busy(risky)) return "busy"
    if (overtaken()) return "elsewhere"
    noteUpdate(note("failed", { ...risky, logged: true })) // until it has been read back
    if (!logged) audit({ before: libraries.map(libraryView) })
    try {
      if (install) await installRule()
      const saved = []
      for (const l of stale) {
        if (overtaken()) return "elsewhere"
        if (await unlessTurnedOff(l, overtaken, () => saveRuleSettings(l, titlesSettings(l.kind), { onlyIfOn: true }))) saved.push(l.id)
      }
      for (const l of moving) {
        if (await busy({ logged: true })) return "busy"
        if (overtaken()) return "elsewhere"
        noteFlow(l, note("failed", { logged: true }))
        if (!await saveRuleOrder(l)) throw new Error("Unmanic took the new order of its steps but doesn't show it")
        // Moved, so from here on this library's order is the household's again.
        const { [l.id]: _, ...flows } = readState(UPDATE_NOTE)?.flows ?? {}
        move = move.filter((id) => id !== l.id)
        noteUpdate(note("failed", { logged: true, flows }))
      }
      if (overtaken()) return "elsewhere"
      const now = withNotedFlows(await read())
      if (!now.every((l) => (!saved.includes(l.id) || l.rule === "on") && (!moving.some((m) => m.id === l.id) || inPlace(l)))) throw new Error("Unmanic took the update but doesn't show it")
      if (overtaken()) return "elsewhere"
      clearUpdateNote()
      audit({ after: now.map(libraryView) })
      settled = true
      return "updated"
    } catch (e) {
      if (!logged) audit({ error: e.message })
      return "failed"
    }
  } finally { unlock() }
}

// With the rule off, an update has nothing left to say, but an order that was cut short is still put back.
function ruleIsOff() {
  const { since, flows } = readState(UPDATE_NOTE) ?? {}
  if (Object.keys(flows ?? {}).length) writeState(UPDATE_NOTE, { since, flows })
  else clearUpdateNote()
}

// One try, for the timer. A rule that can't be read is worth a word only in a home that has it on.
export async function tryAudioRuleUpdate() {
  try { return await updateAudioRule() } catch {
    try {
      const note = readState(UPDATE_NOTE)
      if (offUnfinished()) noteUpdate({ ...note, since: lastAsked().at, reason: "off" })
      else if (note?.reason || (lastAsked().enabled ?? lastSetInAudit()?.enabled)) noteUpdate({ ...note, reason: "unread" })
    } catch (e) { process.stderr.write(`media-mcp: audio rule update not noted: ${e.message}\n`) }
    return "unread"
  }
}
function lastSetInAudit(which = () => true) {
  try {
    const lines = readFileSync(auditPath(), "utf8").split("\n").flatMap((line) => { try { return [JSON.parse(line)] } catch { return [] } })
    return lines.findLast((l) => l.tool === "media_audio_rule" && l.action === "set" && !l.error && which(l))
  } catch { return undefined }
}

const OVERTAKEN = { action: "set", result: "overtaken", message: "Another request to turn the rule on or off came in while this one waited, and that one counts. Read the rule to see how it stands." }
async function setAudioRule(a) {
  if (a.dry_run !== false || !ownerWordsOf(a)) return setAudioRuleLocked(a)
  let id = randomUUID()
  try { writeState(ASKED, { id, at: new Date().toISOString(), enabled: a.enabled !== false }) } catch { id = lastAsked().id } // the lock still keeps an update out
  const overtaken = () => lastAsked().id !== id
  return withAudioRuleLock(async () => {
    const out = await setAudioRuleLocked(a, overtaken, id)
    if (["applied", "unchanged"].includes(out.result) && !overtaken()) markAsked({ done: true })
    return out
  })
}

async function setAudioRuleLocked(a, overtaken = () => false, id = undefined) {
  const on = a.enabled !== false
  const dryRun = a.dry_run !== false
  if (!dryRun && !ownerWordsOf(a)) return OWNER_WORDS_REQUIRED
  const libraries = withNotedFlows((await unmanicLibraries()).filter((l) => l.kind))
  if (!libraries.length) return { action: "set", result: "no_library", message: "Unmanic has no library whose name says it holds films or TV shows, so there is nowhere to set the rule." }
  const before = libraries.map(libraryView)
  if (libraries.some((l) => l.unread)) return { action: "set", dry_run: dryRun, result: "failed", libraries: before, error: "unmanic_rule_unread", message: `${RULE_UNREAD} Nothing was changed.${on || dryRun ? "" : " The rule is turned off by itself within an hour of Unmanic showing it again."}` }
  if (overtaken()) return OVERTAKEN
  if (libraries.every((l) => l.rule === (on ? "on" : null) && (!on || inPlace(l)))) return { action: "set", dry_run: dryRun, result: "unchanged", libraries: before }
  const does = on ? "Every new film and episode made in English starts in English and loses its other dubs, small files too, and never re-encodes for it: a file Unmanic re-encodes anyway gets this done to the result. Titles made in another language or where TMDB disagrees, untagged tracks and files with no English stay as they are, and in the order they came. Files already here change only through fix_shelf." : "Unmanic stops changing audio by this rule at once, files already waiting included; only one being rewritten this minute still finishes. The step stays in its list and does nothing. Dubs already removed don't come back."
  if (dryRun) return { action: "set", dry_run: true, result: "would_apply", does, before, after: libraries.map((l) => libraryView({ ...l, rule: on ? "on" : null, flow: on ? flowWithRule(l.flow) : l.flow })) }
  const current = libraries.find((l) => l.version)?.version
  const install = on && current !== AUDIO_RULE_VERSION
  if (on && current && (install || !libraries.every(inPlace))) {
    // A file on its way through must meet the same plugin at every step, or its result lands on the shelf unchecked.
    const running = await filesOnTheirWay()
    if (running) return { action: "set", result: "busy", libraries: before, message: `Unmanic has ${running} files on their way through, and the plugin can't be replaced or moved under them. Call again when it's idle.` }
  }
  // Written first: a call cut short must not lose how things stood.
  const audit = (entry) => auditChange(a, "media_audio_rule", { action: "set", enabled: on, ...(id ? { asked: id } : {}), ...entry })
  const logged = audit({ before })
  try {
    if (install) await installRule()
    const moving = on ? libraries.filter((l) => l.version && !inPlace(l)) : []
    for (const l of libraries) {
      if (overtaken()) return OVERTAKEN
      // Once in a library the plugin never leaves it, for the same reason. Off is a setting it reads itself.
      if (l.version) await (on ? unlessTurnedOff(l, overtaken, () => saveRuleSettings(l, titlesSettings(l.kind))) : saveRuleSettings(l, RULE_OFF))
      // An older release put it after the encoder, which then took small files too.
      if (moving.includes(l)) {
        noteFlow(l, { reason: "failed" })
        await saveRuleOrder(l)
      }
      if (on && !l.version) {
        const { library_config: config, plugins } = await unmanic("/settings/library/read", { id: l.id })
        const enabled = [...plugins.enabled_plugins.filter((p) => p.plugin_id !== AUDIO_RULE_ID).map((p) => ({ plugin_id: p.plugin_id })), { plugin_id: AUDIO_RULE_ID, has_config: true, settings: titlesSettings(l.kind) }]
        await unlessTurnedOff(l, overtaken, () => unmanic("/settings/library/write", { library_config: config, plugins: { enabled_plugins: enabled, plugin_flow: flowWithRule(l.flow) } }))
      }
    }
  } catch (e) {
    return { action: "set", result: "failed", before, error: e.code ?? "failed", message: `${e.message}. Part of it may be set; the same call again finishes it.`, ...audit({ error: e.message }) }
  }
  if (overtaken()) return OVERTAKEN
  const now = (await unmanicLibraries()).filter((l) => l.kind)
  const after = now.map(libraryView)
  const held = now.every((l) => l.rule === (on ? "on" : null) && (!on || inPlace(l)))
  if (held && on) clearUpdateNote()
  if (held && !on) ruleIsOff()
  return { action: "set", dry_run: false, result: held ? "applied" : "not_in_force", does, before, after, ...logged, ...(held ? {} : { message: "Unmanic took the change but doesn't show it. Read it again before telling anyone it's set." }) }
}

const ENGLISH_TAGS = ["eng", "en"]
const NO_LANGUAGE = ["", "und", "mul", "mis", "zxx", "unk", "qaa"]

// Files with English and another language, from Sonarr's and Radarr's records of each file's audio, in track order.
async function dubbedFiles(kind, serviceId) {
  const client = arrFor(kind)
  const path = kind === "series" ? "/series" : "/movie"
  const titles = serviceId === undefined ? await client(path) : [await client(`${path}/${serviceId}`)]
  const inTens = async (list, one) => {
    const out = []
    for (let i = 0; i < list.length; i += 10) out.push(...await Promise.all(list.slice(i, i + 10).map(one)))
    return out
  }
  const found = (await inTens(titles, async (t) => (kind === "series" ? await client(`/episodefile?seriesId=${t.id}`) : t.movieFile ? [t.movieFile] : []).map((f) => ({ title: t,
    file: f.path.slice(dirname(t.path).length + 1), audio: (f.mediaInfo?.audioLanguages ?? "").split("/") })))).flat()
    .filter((f) => serviceId !== undefined || (f.audio.some((l) => ENGLISH_TAGS.includes(l)) && f.audio.some((l) => !ENGLISH_TAGS.includes(l) && !NO_LANGUAGE.includes(l))))
  // As the plugin decides it: English only when TMDB agrees.
  const madeIn = new Map(await inTens([...new Set(found.map((f) => f.title))], async (t) => [t, await originalLanguage(kind, t)]))
  return found.map(({ title: t, ...f }) => ({ kind, title: t.title, service_id: t.id, made_in: madeIn.get(t), ...f }))
}
const startsInAnother = (f) => !ENGLISH_TAGS.includes(f.audio[0])
const madeInEnglish = (f) => f.made_in === "English"

// What the plugin itself says of one file as it is now. Nothing is queued.
async function testFile(libraries, f) {
  const library = libraries.find((l) => l.kind === f.kind)
  const answer = await unmanic("/pending/test", { path: join(library.path, f.file), library_id: library.id }).catch((e) => {
    // A re-encode can turn an mp4 into an mkv, and Sonarr and Radarr keep the old name until they look again.
    if (/Path does not exist/u.test(e.message)) return null
    throw e
  })
  if (!answer) return { library, gone: true, says: "Not where Sonarr or Radarr last saw it" }
  const says = answer.issues?.find((i) => i.id === AUDIO_RULE_ID)?.message
  const failed = answer.issues?.some((i) => i.id === "blacklisted")
  return { library, failed, leftAlone: says?.startsWith("Audio: left alone"), wanted: answer.decision_plugin?.plugin_id === AUDIO_RULE_ID && Boolean(says?.startsWith("Audio: keep")), says: says ?? (failed ? "Unmanic failed on this file before and won't try it again" : "Audio: nothing to change") }
}

async function readAudioRule(a) {
  const libraries = await unmanicLibraries()
  const out = { action: "read", libraries: libraries.map(libraryView), ...(libraries.some((l) => l.rule === "stale") ? { update: updateWaitsFor(libraries) } : {}) }
  if (a.service_id !== undefined) {
    if (!kindOk(a)) return invalidKind()
    const files = await dubbedFiles(a.kind, Number(a.service_id))
    const on = libraries.some((l) => l.kind === a.kind && l.rule)
    out.files = []
    for (const f of files) {
      const { results } = await unmanic("/history/tasks", { start: 0, length: 5, search_value: f.file.split("/").at(-1).replace(/\.[^.]+$/u, ""), order_by: "finish_time", order_direction: "desc" })
      out.files.push({ file: f.file, made_in: f.made_in, audio_when_last_scanned: f.audio, ...(on ? { rule_says_now: (await testFile(libraries, f)).says } : {}), unmanic_runs: results.map((t) => ({ finished: t.finish_time, worked: t.task_success })) })
    }
    return out
  }
  const files = [...await dubbedFiles("movie"), ...await dubbedFiles("series")]
  const count = (list) => ({ films: list.filter((f) => f.kind === "movie").length, episodes: list.filter((f) => f.kind === "series").length })
  const english = files.filter(madeInEnglish)
  out.shelf = { counted_from: "Sonarr's and Radarr's last scan of each file, so a file fixed today may still count", start_in_another_language: count(english.filter(startsInAnother)), have_other_dubs: count(english) }
  out.left_alone = { why: "Made in another language, or not certain, so every track stays as it is.", count: count(files.filter((f) => !madeInEnglish(f))), titles: [...new Set(files.filter((f) => !madeInEnglish(f)).map((f) => `${f.title} (${f.made_in ?? "unknown"})`))] }
  return out
}

// Why a rule that is on isn't up to date yet, in words he can pass on.
function updateWaitsFor(libraries) {
  const { reason, waiting } = readState(UPDATE_NOTE) ?? {}
  if (reason === "busy") return `It updates by itself once Unmanic has no files on their way through (${waiting} at the last look).`
  if (reason === "failed") return "Unmanic didn't take the last update; it is tried again every ten minutes."
  if (libraries.every((l) => l.rule !== "stale" || l.version === AUDIO_RULE_VERSION)) return "Only its keys or addresses for Sonarr, Radarr or Jellyseerr differ from the Butler's. Setting the rule again puts his in."
  return "It updates by itself within the hour, or once Unmanic has no files on their way through."
}

const shelfFile = (library, path, overtaken) => unlessTurnedOff(library, overtaken, () => saveRuleSettings(library, { shelf_file: path }))

async function fixShelf(a) {
  const dryRun = a.dry_run !== false
  if (!dryRun && !ownerWordsOf(a)) return OWNER_WORDS_REQUIRED
  const wanted = a.count ?? 5
  const asked = lastAsked().id
  const overtaken = () => lastAsked().id !== asked
  const libraries = await unmanicLibraries()
  if (libraries.some((l) => l.unread)) return { action: "fix_shelf", result: "failed", error: "unmanic_rule_unread", message: RULE_UNREAD }
  if (libraries.some((l) => l.kind && l.rule === "stale")) return { action: "fix_shelf", result: "rule_out_of_date", message: `The rule is on, but not up to date. ${updateWaitsFor(libraries)} Then this works.` }
  if (!["movie", "series"].every((kind) => libraries.some((l) => l.kind === kind && l.rule === "on"))) return { action: "fix_shelf", result: "rule_off", message: "Set the rule first (action set), so every new file follows it too." }
  const files = [...await dubbedFiles("series"), ...await dubbedFiles("movie")].filter(madeInEnglish).sort((x, y) => startsInAnother(y) - startsInAnother(x))
  const playing = new Set((await jellyfin("/Sessions")).flatMap((s) => (s.NowPlayingItem?.Path ? [s.NowPlayingItem.Path.split("/").at(-1)] : [])))
  const out = { action: "fix_shelf", dry_run: dryRun, result: dryRun ? "would_queue" : "queued", files: [], skipped_playing: [], left_alone: [], failed_before: [], already_waiting: [], not_queued: [], already_right: 0 }
  const rescan = new Map()
  const deadline = Date.now() + 200_000
  let looked = 0
  for (const f of files) {
    if (out.files.length >= wanted || Date.now() > deadline) break
    looked += 1
    if (playing.has(f.file.split("/").at(-1))) { out.skipped_playing.push(f.file); continue }
    const { library, gone, wanted: needed, says, failed, leftAlone } = await testFile(libraries, f)
    if (gone) { out.not_queued.push({ file: f.file, says }); rescan.set(`${f.kind}:${f.service_id}`, f); continue }
    if (failed) { out.failed_before.push(f.file); continue }
    if (leftAlone) { out.left_alone.push({ file: f.file, says }); continue }
    // Fixed since the last scan: Unmanic can't tell Sonarr or Radarr, so ask them to look again and it stops being counted.
    if (!needed) { out.already_right += 1; rescan.set(`${f.kind}:${f.service_id}`, f); continue }
    const path = join(library.path, f.file)
    // Its turn is coming anyway, with whatever else Unmanic means to do to it.
    if ((await unmanic("/pending/tasks", { start: 0, length: 1, search_value: path })).recordsFiltered) { out.already_waiting.push(f.file); continue }
    if (!dryRun) {
      // The owner agreed to an audio fix, so the plugin is told that this file comes for nothing else. The test makes it note that.
      try {
        const noted = await withAudioRuleLock(async () => {
          if (overtaken()) throw new Error("The rule was set anew meanwhile")
          try {
            await shelfFile(library, path, overtaken)
            return await testFile(libraries, f)
          } finally { await shelfFile(library, "", overtaken) }
        }, { waitMs: 5000, must: true })
        if (overtaken()) throw new Error("The rule was set anew meanwhile")
        if (!noted.wanted) { out.not_queued.push({ file: f.file, says: noted.says }); continue }
        await unmanic("/pending/create", { path, library_id: library.id })
      } catch (e) { out.not_queued.push({ file: f.file, says: e.message }); continue }
    }
    out.files.push({ file: f.file, says })
  }
  if (!dryRun) {
    for (const { kind, service_id: id } of rescan.values()) await arrFor(kind)("/command", { method: "POST", body: kind === "series" ? { name: "RescanSeries", seriesId: id } : { name: "RescanMovie", movieId: id } })
    if (out.files.length) Object.assign(out, auditChange(a, "media_audio_rule", { action: "fix_shelf", files: out.files.map((f) => f.file) }))
  }
  return { ...out, not_looked_at: files.length - looked, next_step: dryRun ? "Call again with dry_run false and the owner's words to queue these." : "Unmanic works through them one at a time. Read a title (action read with its kind and service_id) to see how each came out." }
}

export async function mediaAudioRule(a) {
  const action = a.action ?? "read"
  if (action === "read") return readAudioRule(a)
  if (action === "set") return setAudioRule(a)
  if (action === "fix_shelf") return fixShelf(a)
  return { result: "invalid_action", message: "action must be read, set or fix_shelf." }
}

// ------------------------------------------------------------------- schema

// The harness waits 30 s for a tool call unless the tool declares longer; indexer searches can take minutes.
const TIMEOUT_META_KEY = "ouro.bot/timeoutMs"
const TIMEOUT_DEFAULT_MS = 30_000
// The answer goes this long before the harness stops waiting, because after that nobody hears which app was the trouble.
const ANSWER_EARLY_MS = 1_500
export const answerBy = (name) => (TOOL_LIST.find((t) => t.name === name)?._meta?.[TIMEOUT_META_KEY] ?? TIMEOUT_DEFAULT_MS) - ANSWER_EARLY_MS

function outOfTime(call, ms) {
  const app = slowestApp(call, ms), seconds = (n) => `${Math.round(n / 1000)} s`
  if (!app) return new ServiceError("took_too_long", `The call ran out of time after ${seconds(ms)}.`)
  return app.waiting ? new ServiceError(`${app.service}_unreachable`, `${app.service} did not respond: it was asked ${seconds(app.ms)} ago, and the call ran out of time.`)
    : new ServiceError(`${app.service}_slow`, `${app.service} took ${seconds(app.ms)} to answer, and the call ran out of time.`)
}

// What someone asks for in a chat and hears back about at once, with nothing deleted. On the v2 engine a chat has only the tools
// that read and the ones marked like this; the rest are in the job he hands off from it, so one that deletes, replaces or takes
// minutes stays without. v1 reads no hint but readOnlyHint.
const IN_CHAT = { destructiveHint: false, openWorldHint: false }

const TOOL_LIST = [
  {
    name: "media_search",
    _meta: { [TIMEOUT_META_KEY]: 180_000 },
    annotations: { readOnlyHint: true },
    description: "For a book, pass kind 'book' with its title as query: in_library says whether the household's book library has it (null when nobody can say, and note says why), and when it doesn't, lookup_candidates are copies that can be added. For films and series: search or browse the household media catalogue. Use `query` for a title lookup: partial and misspelled titles, or a title with an episode or year, are matched against the library first (Sonarr, Radarr, Jellyfin) and returned as `library_matches` with their kind, service id, has_file and monitored, and when nothing in the library matches, `lookup_candidates` (TVDB/TMDB) cover titles not in the library. An empty result is not proof a title is missing when notes say a source could not be asked. Use `genres`/`keywords`/`year_range` to browse by mood (e.g. keywords ['autumn','thanksgiving'] for cozy fall films). `on_shelf: true` restricts to what is already downloaded, `false` to what is not, omit for both. Every item carries on_shelf and shelf_state, read from Radarr/Sonarr this call (library_matches show the has_file and queued they come from): available (a file is on disk), downloading (a queue row), in_radarr_not_downloading/in_sonarr_not_downloading, not_on_shelf, or unknown_library_unreadable. episode_asked, when the query names an episode or season, says whether that one is on the shelf. before_saying_ready, when a title was searched by name, is what to tell them about the language it starts in. Items carry their tmdb_id so a follow-up media_request needs no second lookup. also_called is another name of that same title: say both.",
    inputSchema: { type: "object", properties: {
      query: { type: "string", description: "Title or free text. Omit to browse by filters." },
      kind: { type: "string", enum: ["movie", "series", "any", "book"], description: "Default any, which is films and series. Books only with book." },
      author: { type: "string", description: "Books only. Keep it out of query." },
      year_range: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2, description: "[minYear, maxYear]" },
      genres: { type: "array", items: { type: "string" }, description: "TMDB genre names, e.g. ['Romance','Drama']." },
      keywords: { type: "array", items: { type: "string" }, description: "TMDB keywords, e.g. ['autumn','small town']. Best lever for mood/vibe requests." },
      on_shelf: { type: "boolean", description: "true = only what we already have; false = only what we don't; omit = both." },
      limit: { type: "number", description: "1-20, default 12." },
      sort: { type: "string", enum: ["relevance", "release_year"] },
    } },
  },
  {
    name: "media_request",
    _meta: { [TIMEOUT_META_KEY]: 600_000 },
    annotations: IN_CHAT, // a film or series; a book can take minutes, but it is the same tool
    description: "Get a film, series or book. For a book, pass kind 'book', title and author: it finds a good copy, adds it to the household's book library in this one call, which can take minutes, and `changed` says what it did. A book that is there already is left alone. It isn't sent to anybody's reader. For a film or series, this requests it so it gets downloaded. Give tmdb_id when known (from media_search), otherwise title plus optional year. Reason 'which_title' means nothing was requested, because the title or year isn't the id's, nothing found surely has that name and year, or more than one thing does: ask which they mean, from `candidates` when it's there. Idempotent: if it was already requested you get approval_state 'already_requested' and duplicate_of instead of a second request. With season_number it is about that season: one nobody has asked for is requested even when others were, and season_asked says how much of it is on the shelf. Aired episodes missing from it that nothing is getting are searched for, even when it was already requested, and `note` says how many are here and how many are being looked for. Returns the downstream sonarr_id/radarr_id so media_request_status needs no re-resolution. Someone asking is the request, with no trip to Jellyseerr or another screen.",
    inputSchema: { type: "object", properties: {
      tmdb_id: { type: "number" },
      title: { type: "string" },
      year: { type: "number" },
      kind: { type: "string", enum: ["movie", "series", "book"], description: "Give it with tmdb_id: a film and a show can have the same number." },
      author: { type: "string", description: "Books only." },
      series: { type: "string", description: "Books only: the series it belongs to, with series_index." },
      series_index: { type: "number", description: "Books only: its number in the series." },
      md5: { type: "string", description: "Books only: one copy, from media_search. Omit to take the best one." },
      season_number: { type: "number", description: "Series only. Omit to request all seasons." },
    } },
  },
  {
    name: "media_request_status",
    _meta: { [TIMEOUT_META_KEY]: 120_000 }, // a slow app gets its time; a silent one is given up on well inside 30 s
    annotations: { readOnlyHint: true },
    description: "What is wrong with a film or series, or how far it is, whether or not anybody requested it. A null request.id can also mean Jellyseerr could not be asked: check jellyseerr_status and notes before saying it was never requested. jellyseerr_status completed only means Jellyseerr is done with the request: file and shelf_state say whether it is here now. unknown_status_N is a state these tools don't know, with Jellyseerr's own number. One call, every stage: request, indexer search, download, file on disk, plus acquisition-chain health and a deterministic `diagnosis` block naming what is stuck, why, and the fix. Use this for any 'is it here yet?' or 'why hasn't X downloaded?' question. A queue row is not proof of progress: a release sitting at zero bytes comes back as stalled, not as downloading. diagnosis.summary names the cause from what each stage reports. When the title is given with an episode or season, episode_asked says whether that one is on the shelf; the rest is about the whole show. For something on the shelf, file.starts_in says which audio and subtitle Jellyfin starts its newest files with, and for whom. When tell_them is there, say it before they press play. Only is_original: true means it starts in the original language. When not_known is there, or is_original is null, say you couldn't check. also_called is another name of that same title: say both.",
    inputSchema: { type: "object", properties: {
      request_id: { type: "string", description: "e.g. jellyseerr:42" },
      tmdb_id: { type: "number" },
      title: { type: "string" },
      kind: { type: "string", enum: ["series", "movie"], description: "When a film and a show share the title or tmdb_id." },
    } },
  },
  {
    name: "media_diagnose_and_fix",
    _meta: { [TIMEOUT_META_KEY]: 240_000 },
    description: "Fix a film or series that is stuck or missing, whether or not anybody requested it, and say what was done. Omit `action` to apply the fix that media_request_status already identified, including 'blocklist_and_research' for a release that has stalled at zero bytes and 'replace_stalled' for one stuck part way. For a finished download that Sonarr or Radarr left out of the library it changes nothing: the result is 'import_blocked', with the media_manual_import call to make in next. Returns 'rejected_fix_unsafe' without acting when the acquisition chain itself is down, because re-searching does nothing then. dry_run shows the fix without acting.",
    inputSchema: { type: "object", properties: {
      request_id: { type: "string" }, tmdb_id: { type: "number" }, title: { type: "string" },
      kind: { type: "string", enum: ["series", "movie"], description: "When a film and a show share the title or tmdb_id." },
      action: { type: "string", enum: ["rescan", "enable_monitoring", "blocklist_and_research", "replace_stalled", "report_only"] },
      dry_run: { type: "boolean" },
    } },
  },
  {
    name: "media_chain_health",
    _meta: { [TIMEOUT_META_KEY]: 120_000 },
    annotations: { readOnlyHint: true },
    description: "Health of the whole acquisition chain: Prowlarr indexers, their failure state, and whether Prowlarr is syncing to Sonarr/Radarr. A dead chain blocks every title at once and is the likeliest cause when several are stuck; an empty queue, or a provider that seems out of credit, can be the same thing.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "media_play_or_resolve",
    _meta: { [TIMEOUT_META_KEY]: 240_000 }, // a slow app gets its time
    annotations: IN_CHAT,
    description: "Resolve something on the shelf to a playable link plus what is actually on disk (episode counts, size, path) and starts_in, the audio and subtitle Jellyfin starts it with. When starts_in.tell_them is there, say it before they press play; when starts_in.not_known is there, say you couldn't check, and when starts_in.not_certain is there, say that. It finds anything Sonarr, Radarr or Jellyfin has, requested or not. If it is not playable you get the same diagnosis block explaining why. reason not_on_shelf means the libraries answered and it isn't there; unknown_library_unreadable means one didn't answer, so say you couldn't check. diagnosis.stuck_reason requests_unavailable means Jellyseerr didn't answer: say you can't tell whether it's already requested, and request it only once Jellyseerr answers. When a title is given with an episode or season, episode_asked says whether that one is on the shelf; the rest is about the whole show, and reason episode_not_on_shelf means the show is here without it. reason which_title lists candidates: ask which, then call again with that one's id. also_called is another name of that same title: say both.",
    inputSchema: { type: "object", properties: {
      request_id: { type: "string" }, tmdb_id: { type: "number" }, title: { type: "string" },
      kind: { type: "string", enum: ["series", "movie"], description: "When a film and a show share the title or tmdb_id." },
      jellyfin_id: { type: "string", description: "From a which_title candidate that has no tmdb_id." },
    } },
  },
  {
    name: "media_queue",
    description: "View of the Sonarr/Radarr download queue, torrent and usenet alike: for each row the title, status, trackedDownloadState, percent, timeleft, size left, download client and whether it is stalled. A finished download that isn't on the shelf yet also has `finished`: which episode or film it is, Sonarr/Radarr's reason, whether another copy is already on the shelf to watch now, and how the two copies compare. When the row is one episode of a bigger download, `whole_download` names the episodes in it that aren't on the shelf: clearing one row clears them all. Use this to see whether a series or movie download is progressing (this is the tool for torrent downloads; sanctuary_get_download_queue only sees the usenet/SABnzbd queue). Give service_id, tmdb_id or title for one item, or omit them for the whole queue of that kind. It grabs nothing. Its one write is the household's standing rule: a download that is a program rather than a video (.exe, .scr, .bat, .msi, .cmd, .com, .vbs, .ps1, .lnk, .zip, or flagged by Sonarr/Radarr as an executable), or a finished download of an episode still to air in which Sonarr finds only a sample, is a fake release, so it is removed, blocklisted and listed in cleared_fakes; that needs no one's decision. Seeders and peers are not reported by Sonarr/Radarr; use media_indexer_search for a release's seeders. A download still in the queue has not landed, so a watch on it is a resolve_await 'no' until media_fill_missing reports goal_met.",
    inputSchema: { type: "object", properties: {
      kind: { type: "string", enum: ["series", "movie"] },
      service_id: { type: "number", description: "Sonarr series id or Radarr movie id." },
      tmdb_id: { type: "number" },
      title: { type: "string", description: "Exact or near-exact library title." },
    }, required: ["kind"] },
  },
  {
    name: "media_search_now",
    _meta: { [TIMEOUT_META_KEY]: 200_000 },
    annotations: IN_CHAT,
    description: "Asks Sonarr or Radarr to search again for a series or movie already in the library (by service_id, tmdb_id or title) and returns what it started and the item's queue. A film not out on digital yet is not searched for (result not_out_yet, with its dates): it stays wanted and Radarr grabs it when it is out. While a size limit is set, a film's copies are looked at first, which can take a minute or more: when all that would do are too big the result is only_over_size_limit. For a series, media_fill_missing says that.",
    inputSchema: { type: "object", properties: {
      kind: { type: "string", enum: ["series", "movie"] },
      service_id: { type: "number", description: "Sonarr series id or Radarr movie id." },
      title: { type: "string" },
      tmdb_id: { type: "number" },
    }, required: ["kind"] },
  },
  {
    name: "media_blocklist_stalled",
    description: "Clear stuck downloads for a series or movie already in Sonarr/Radarr: remove stalled queue rows from the download client, blocklist those releases so they are not grabbed again, then search again (research, default true). Use this to clear stuck or stalled downloads; no Jellyseerr request id is needed. Without queue_ids it targets the item's stalled rows; with queue_ids only those, and each must belong to the item. A download still moving, or stalled but not yet confirmed dead, is kept (result kept_downloads) because removing it deletes its progress: a partial download counts as dead once two calls at least 30 minutes apart see it move under 1 MB. When someone has told you to clear a download (the owner, family, or a family-trust agent), pass its queue_ids and go_ahead with their words: it is removed whatever its state. For missing episodes use media_fill_missing instead. Rows of one season pack are removed once; a delete that fails is reported in `failed` and the re-search still runs.",
    inputSchema: { type: "object", properties: {
      kind: { type: "string", enum: ["series", "movie"] },
      service_id: { type: "number", description: "Sonarr series id or Radarr movie id (media_search_now returns it)." },
      queue_ids: { type: "array", items: { type: "number" } },
      research: { type: "boolean", description: "Search again afterwards. Default true." },
      go_ahead: { type: "string", description: "The words of whoever told you to clear these downloads: the owner, family, or a family-trust agent. Requires queue_ids. 'Get them' is not a go-ahead to remove." },
      dry_run: { type: "boolean", description: "true returns the plan (would_remove) and changes nothing. Default false." },
    }, required: ["kind", "service_id"] },
  },
  {
    name: "media_fill_missing",
    _meta: { [TIMEOUT_META_KEY]: 240_000 },
    description: "Gets a series' missing episodes in one call: it re-reads Sonarr, searches the indexers, grabs the best seeded release for each monitored aired episode (matched by episode title and air year as well as Sonarr's numbering), imports finished downloads, and replaces a stalled download it keeps by itself once a seeded alternative exists, over up to 3 passes in 3 minutes. It leaves what is already in flight alone. Returns on_shelf, in_flight, not_found, actions, indexer_evidence, summary and next_step; goal_met is true when nothing is left to get, and blocklisted_matches lists episodes whose only release is blocklisted, and on_shelf_under_other_number those a file on the shelf already holds, which aren't fetched.",
    inputSchema: { type: "object", properties: {
      series: { type: "string", description: "Series title as the owner said it." },
      service_id: { type: "number", description: "Sonarr series id, when known." },
      season_number: { type: "number", description: "Limit to one season. Omit for the whole series without its extras, which are season 0." },
      retry_blocklisted: { type: "string", description: "The asker's words asking for the episodes whose only matching release is on the blocklist (reported in blocklisted_matches). Puts their files back on the shelf when the download client still has them finished, and otherwise grabs them, except one marked turned_down. They leave the blocklist only when that works; could_not_take_back says which didn't, and why. Also fetches again a torrent that failed before (same_torrent_failed_before in rejected_releases) when no other copy is left." },
      retry_ids: { type: "array", items: { type: "number" }, description: "With retry_blocklisted: the blocklist_ids of the copies the asker means, from blocklisted_matches of a call without retry_blocklisted. Only those are fetched again. Needed when they said yes to one copy or episode and more than one is listed, and for a copy marked turned_down. Also keeps a turned-down copy that Sonarr put on the shelf by itself, with the ids the summary gives." },
    } },
  },
  {
    name: "media_episodes",
    annotations: { readOnlyHint: true },
    description: "List a Sonarr series' episodes (optionally one season): episode_id, SxxEyy code, scene_code (the numbering release names use, when Sonarr has a mapping), title, air date, has_file. Use it to see what the TVDB numbering calls each episode before searching for releases by hand.",
    inputSchema: { type: "object", properties: {
      service_id: { type: "number", description: "Sonarr series id." },
      season_number: { type: "number" },
    }, required: ["service_id"] },
  },
  {
    name: "media_episode_numbering",
    annotations: { readOnlyHint: true },
    description: "Says which files of a series are on the shelf under the wrong episode number: it compares the titles in each file's name with the titles Sonarr has for the episodes it is filed under. Use it when an episode plays as another one, when a show's numbers look mixed up, or when media_fill_missing says an episode is on the shelf under another number. wrong_number lists each such file with what Sonarr says and what the name says, only_a_number the ones that can't be told by name, and would_have_no_file what would be missing once it is put right. It changes nothing; next_step says how to.",
    inputSchema: { type: "object", properties: {
      series: { type: "string", description: "Series title as the owner said it." },
      service_id: { type: "number", description: "Sonarr series id, when known." },
      season_number: { type: "number", description: "Limit to one season." },
    } },
  },
  {
    name: "media_monitor",
    annotations: { readOnlyHint: false, ...IN_CHAT },
    description: "Turn Sonarr monitoring on or off for whole seasons (season_numbers) or single episodes (episode_ids, from media_episodes). Monitored is what Sonarr searches for on its own. search: true also searches what was just monitored.",
    inputSchema: { type: "object", properties: {
      service_id: { type: "number", description: "Sonarr series id." },
      season_numbers: { type: "array", items: { type: "number" } },
      episode_ids: { type: "array", items: { type: "number" } },
      monitored: { type: "boolean" },
      search: { type: "boolean" },
    }, required: ["service_id", "monitored"] },
  },
  {
    name: "media_watch_history",
    annotations: { readOnlyHint: true },
    description: "What a Jellyfin user has watched or is partway through: episodes and movies with completion percent, play count and last played, newest first. Filter by title (a series or movie) and state (all, played, in_progress).",
    inputSchema: { type: "object", properties: {
      user: { type: "string", description: "Jellyfin user name or id." },
      title: { type: "string" },
      state: { type: "string", enum: WATCH_STATES },
      limit: { type: "number" },
    }, required: [] },
  },
  {
    name: "media_indexer_search",
    annotations: { readOnlyHint: true },
    _meta: { [TIMEOUT_META_KEY]: 200_000 },
    description: "Free-text search across every indexer (Prowlarr), sorted by seeders. It grabs nothing itself; a film found here can be taken with media_release_grab and movie_id, also when Radarr has no year for it, and a book or audiobook with media_release_grab, kind book, title and author. Use it when Sonarr/Radarr's own search finds nothing: try the scene code from media_episodes, 'Season N', the year, or an episode title, to learn whether any release exists and how it is named. Zero seeders means it cannot download right now.",
    inputSchema: { type: "object", properties: {
      query: { type: "string" },
      limit: { type: "number", description: "1-50, default 25." },
    }, required: ["query"] },
  },
  {
    name: "media_release_search",
    annotations: { readOnlyHint: true },
    _meta: { [TIMEOUT_META_KEY]: 240_000 },
    description: "Interactive release search for a series or movie already in the library: what the indexers offer and how Sonarr/Radarr parsed each release (full_season, parsed_season, parsed_episodes, mapped_episodes), its languages, whether it is rejected and why, and whether it is blocklisted. original_language is the title's own: prefer a release in that language alone, because one that also lists a dub may start in the dub. A name that gives no language is listed as the original, so look for MULTi or DUAL in the title too. Series: give season_number or episode_ids. Can take a minute or more. `query` filters returned titles. Use it when the automatic search found nothing: compare each release title with its parse, the scene_code from media_episodes and the blocklist, then grab with media_release_grab.",
    inputSchema: { type: "object", properties: {
      kind: { type: "string", enum: ["series", "movie"] },
      service_id: { type: "number", description: "Sonarr series id or Radarr movie id." },
      season_number: { type: "number" },
      episode_ids: { type: "array", items: { type: "number" } },
      query: { type: "string", description: "Case-insensitive text the release title must contain." },
      limit: { type: "number", description: "1-100, default 40." },
    }, required: ["kind", "service_id"] },
  },
  {
    name: "media_release_grab",
    description: "Grab one release from the last media_release_search by guid and indexer_id. For a book, pass kind 'book' with a copy from media_indexer_search whose name shows it is that book, and the book's own title and author: Bookshelf adds the book if it isn't there, downloads the copy and files it, and calling again says how far it is. A film's copy can come from media_indexer_search too: pass movie_id, once its name shows it is that film. movie_id is also needed when Radarr's search lists a copy without knowing its film ('Unknown Movie', or a name it couldn't parse). For a release Sonarr mis-parsed (streaming numbering vs TVDB), pass series_id plus episode_ids to override the mapping; episode_ids must belong to the series. Without episode_ids, a season pack that Sonarr parsed as a different season than season_number returns 'season_pack_mismatch'. A torrent with zero seeders can be grabbed and starts when someone seeds it (waiting_for_seeders in the result). Returns the download's download_id and queue_id, as media_queue shows them; result 'accepted' with not_shown_yet means it was taken but can't be seen there yet; 'not_seen' means the download may have failed; 'held' means Radarr or Bookshelf is waiting and may take it later; 'turned_down_before' means somebody turned this film copy down, under this name or another: say which one it is, and take another.",
    inputSchema: { type: "object", properties: {
      kind: { type: "string", enum: ["series", "movie", "book"] },
      guid: { type: "string" },
      indexer_id: { type: "number" },
      movie_id: { type: "number", description: "Radarr's id of the film this copy is of." },
      turned_down_words: { type: "string", description: "Films only: the asker's words asking for this very copy, after result turned_down_before said somebody turned it down, or not_seen or rejected_by_radarr said Radarr has it, or may have it, on its blocklist." },
      series_id: { type: "number", description: "Required with episode_ids." },
      episode_ids: { type: "array", items: { type: "number" }, description: "Episodes this release really holds." },
      season_number: { type: "number", description: "Target season, checked against a season pack's parsed season when episode_ids is omitted." },
      download_client_id: { type: "number" },
      title: { type: "string", description: "Books only: the book's own title, not the copy's name." },
      author: { type: "string", description: "Books only." },
      isbn: { type: "string", description: "Books only: a well-known publisher's edition, when title and author don't find the book." },
    }, required: ["kind", "guid", "indexer_id"] },
    _meta: { [TIMEOUT_META_KEY]: 300_000 }, // finding and adding a new book waits for lookup services that refuse and stall
  },
  {
    name: "media_blocklist",
    description: "The blocklist of a series or movie in Sonarr/Radarr: releases it will not grab again. action list (default) lists it, and remove_ids takes entries off so the release can be grabbed again (each id must belong to the item). action reject_file is for a copy already on the shelf that is fake or bad (a film that plays 26 minutes, a cam, the wrong language): it blocklists the release the file came from, deletes the file, keeps the movie or episodes monitored so a good copy is still wanted, and starts no new search unless research is true. Series: name the episodes in episode_ids. It acts without asking when every file carries measured evidence: a downloaded film under 70% (an episode file under 30%) of its runtime, or a film downloaded before its digital release. Anything else (a cam, the wrong language, a title tagged runtime-ok) is a judgement call: without owner_words it changes nothing and shows what it would remove. After acting it reads back file_gone, release_blocklisted, still_monitored and nothing_regrabbed. same_torrent_setting says when it also turned on Radarr's or Sonarr's setting that keeps the same torrent from being fetched under another name: tell the owner.",
    inputSchema: { type: "object", properties: {
      kind: { type: "string", enum: ["series", "movie"] },
      service_id: { type: "number", description: "Radarr movie id or Sonarr series id (media_search returns it)." },
      action: { type: "string", enum: ["list", "reject_file"], description: "Default list." },
      remove_ids: { type: "array", items: { type: "number" }, description: "list: blocklist ids to take off." },
      episode_ids: { type: "array", items: { type: "number" }, description: "reject_file, series only: the episodes whose file is bad (from media_episodes)." },
      research: { type: "boolean", description: "reject_file: search for another release straight away. Default false: it stays wanted and is grabbed when a good release appears." },
      owner_words: { type: "string", description: "reject_file: the owner's own words asking to remove this copy. Only needed when the files carry no measured evidence." },
    }, required: ["kind", "service_id"] },
  },
  {
    name: "media_quality_profile",
    description: "Read and change what Radarr and Sonarr accept: the quality profiles that decide whether a better release may replace a file ('Quality Profile does not allow upgrades'), and how big a download may be ('never a 1080p video over 5 GB'). It works through the apps' API, with no settings screen for the owner to click through. action read (default) lists the profiles for the kind with their cutoff, upgrade flag and ordered qualities, or one profile with profile_id; add service_id to also see which profile a movie or series is on. action set_upgrade changes upgrade_allowed and/or the cutoff (a quality id from the profile, or cutoff_name) of profile_id. action assign puts the movie or series service_id on profile_id. action set_size_limit sets max_gb, the most one film or episode may weigh, for a resolution; without kind it covers films and series in one call, and the reply says what a season pack can still let through. Every write is a dry run that shows before and after and changes nothing until dry_run is false; a change to a shared profile affects every title on it, so prefer assign to move one title when the owner asked about one title. Applying takes owner_words, the owner's words asking for the change. media_search_now then looks for the better copy.",
    inputSchema: { type: "object", properties: {
      kind: { type: "string", enum: ["movie", "series"], description: "movie = Radarr, series = Sonarr. Required, except for set_size_limit, where leaving it out means both." },
      action: { type: "string", enum: ["read", "set_upgrade", "assign", "set_size_limit"], description: "Default read." },
      profile_id: { type: "number", description: "Quality profile id (from action read)." },
      service_id: { type: "number", description: "Radarr movie id or Sonarr series id (media_search returns it)." },
      upgrade_allowed: { type: "boolean", description: "set_upgrade: whether a better release may replace the file." },
      cutoff: { type: "number", description: "set_upgrade: quality id from the profile at which upgrades stop." },
      cutoff_name: { type: "string", description: "set_upgrade: the same, by quality name (for example Bluray-1080p)." },
      resolution: { type: "number", enum: [720, 1080, 2160], description: "set_size_limit: the resolution the limit is for (2160 is 4K)." },
      max_gb: { type: "number", description: "set_size_limit: the limit in GB. 0 takes it off." },
      dry_run: { type: "boolean", description: "Writes only. Default true: report before and after without changing anything. Pass false to apply." },
      owner_words: { type: "string", description: "Required to apply (dry_run false): the owner's exact words asking for this change. Quoted as the owner wrote them." },
    } },
  },
  {
    name: "media_release_profile",
    description: "Read and set the Radarr/Sonarr release profiles: the apps' own standing rules for which releases to take. A release whose title holds an ignored term isn't grabbed; one missing a required term is skipped. Use it for household rules such as turning down fake releases that are programs (ignored: a regex like /\\.(exe|scr|bat|msi)$/i, end-anchored so titles like Scream or Batman stay fine). action read (default) lists them. action set creates or changes the profile called name; ignored and required replace that list when given. A set is a dry run showing before and after until dry_run is false; applying takes owner_words, the owner's words asking for it. The fake-release rule in media_queue runs regardless; this keeps such releases from being grabbed at all.",
    inputSchema: { type: "object", properties: {
      kind: { type: "string", enum: ["movie", "series"], description: "movie = Radarr, series = Sonarr." },
      action: { type: "string", enum: ["read", "set"], description: "Default read." },
      name: { type: "string", description: "set: the release profile's name; an existing one is changed, otherwise it is created." },
      ignored: { type: "array", items: { type: "string" }, description: "set: terms or /regex/ that a release title must not contain." },
      required: { type: "array", items: { type: "string" }, description: "set: terms or /regex/ that a release title must contain." },
      enabled: { type: "boolean", description: "set: whether the profile is in force. Default: unchanged, or true for a new one." },
      dry_run: { type: "boolean", description: "Default true: report before and after without changing anything. Pass false to apply." },
      owner_words: { type: "string", description: "Required to apply: the owner's exact words asking for this change." },
    }, required: ["kind"] },
  },
  {
    name: "media_manual_import",
    description: "Map downloaded files to episodes by hand when their names carry the wrong numbering (Sonarr only). mode 'preview' lists the files of a download with the parsed and mapped episodes and rejections. mode 'import' takes files [{path, episode_ids}]: paths must come from that download's preview and episode_ids must belong to the series; quality and languages come from the preview. Match files to episodes by title using media_episodes. It also puts right files on the shelf that media_episode_numbering lists under the wrong number: mode 'import' with file_ids and owner_words moves them, in Sonarr's list only, to the episodes their names say.",
    inputSchema: { type: "object", properties: {
      mode: { type: "string", enum: ["preview", "import"], description: "Default preview." },
      service_id: { type: "number", description: "Sonarr series id." },
      download_id: { type: "string", description: "Download client id of the completed download (queue row downloadId)." },
      files: { type: "array", items: { type: "object", properties: { path: { type: "string" }, episode_ids: { type: "array", items: { type: "number" } } }, required: ["path", "episode_ids"] } },
      file_ids: { type: "array", items: { type: "number" }, description: "Instead of download_id and files: the file_id of each file on the shelf to put right, from media_episode_numbering." },
      owner_words: { type: "string", description: "With file_ids: the words of the yes to what media_episode_numbering showed." },
      side_files_may_go: { type: "boolean", description: "With file_ids: true once they know that Sonarr throws away the subtitles listed as side_files, and said that is fine." },
    }, required: ["service_id"] },
  },
  {
    name: "media_audio_rule",
    description: "Make films and shows start in English and lose their other dubs, for an owner who asked for that ('strip the wrong audio', 'why is this in Italian'). Unmanic applies it to every new file by itself, small ones too, copying the tracks without re-encoding. It only touches titles made in English, by Sonarr or Radarr and TMDB alike: one made in another language keeps everything, and so does a track with no language tag or a file with no English. action read (default) says whether the rule is on, how many shelf files start in another language, and which foreign titles were left alone; with kind and service_id it says what the rule makes of each of that title's files and what Unmanic did with them. action set turns the rule on, or off with enabled false. action fix_shelf applies it to files already here, a few at a time, skipping anything being played. A removed track can't be put back, only downloaded again. The rule is this owner's choice: never set it unasked. After an upgrade a rule that is on updates by itself.",
    _meta: { [TIMEOUT_META_KEY]: 240_000 },
    inputSchema: { type: "object", properties: {
      action: { type: "string", enum: ["read", "set", "fix_shelf"], description: "Default read." },
      kind: { type: "string", enum: ["movie", "series"], description: "read, with service_id: movie = Radarr, series = Sonarr." },
      service_id: { type: "number", description: "read: one title, by its Radarr movie id or Sonarr series id (media_search returns it)." },
      enabled: { type: "boolean", description: "set: default true. false takes the rule off, and stops it at once, files already waiting included." },
      count: { type: "number", description: "fix_shelf: how many files to queue. Default 5." },
      dry_run: { type: "boolean", description: "set and fix_shelf. Default true: report what would change without changing anything. Pass false to apply." },
      owner_words: { type: "string", description: "Required to apply: the owner's exact words asking for this." },
    } },
  },
]

// Every schema is closed: an argument the tool does not define (an invented dry_run,
// a misspelled id) is refused with its name, never silently ignored.
function closeSchema(schema) {
  if (!schema || typeof schema !== "object" || schema.type !== "object") return schema
  const properties = Object.fromEntries(Object.entries(schema.properties ?? {}).map(([k, v]) => [k, v?.type === "array" && v.items ? { ...v, items: closeSchema(v.items) } : closeSchema(v)]))
  return { ...schema, properties, additionalProperties: false }
}

export const TOOLS = TOOL_LIST.map((t) => ({ ...t, inputSchema: closeSchema(t.inputSchema) }))

// The same check inside the server, for any caller that does not validate against the schema.
// The harness adds who is asking after the model's call, so those names are accepted here and not advertised.
const RUNTIME_ARGUMENTS = { media_blocklist: ["caller", "caller_rung"], media_quality_profile: ["caller"], media_release_profile: ["caller"], media_audio_rule: ["caller"], media_manual_import: ["caller_rung"] }
export function unknownArguments(toolName, args) {
  const tool = TOOLS.find((t) => t.name === toolName)
  const allowed = Object.keys(tool?.inputSchema?.properties ?? {})
  const unknown = Object.keys(args ?? {}).filter((k) => !allowed.includes(k) && !RUNTIME_ARGUMENTS[toolName]?.includes(k))
  return unknown.length ? { error: "unknown_parameter", unknown, allowed,
    message: `${toolName} does not take ${unknown.map((k) => `'${k}'`).join(", ")}. It accepts only: ${allowed.join(", ") || "no parameters"}. Call it again without the unknown parameter.` } : null
}

const HANDLERS = {
  media_search: mediaSearch,
  media_request: mediaRequest,
  media_request_status: mediaRequestStatus,
  media_diagnose_and_fix: mediaDiagnoseAndFix,
  media_chain_health: mediaChainHealth,
  media_play_or_resolve: mediaPlayOrResolve,
  media_search_now: mediaSearchNow,
  media_queue: mediaQueue,
  media_blocklist_stalled: mediaBlocklistStalled,
  media_episodes: mediaEpisodes,
  media_episode_numbering: mediaEpisodeNumbering,
  media_monitor: mediaMonitor,
  media_watch_history: mediaWatchHistory,
  media_fill_missing: mediaFillMissing,
  media_indexer_search: mediaIndexerSearch,
  media_release_search: mediaReleaseSearch,
  media_release_grab: mediaReleaseGrab,
  media_blocklist: mediaBlocklist,
  media_manual_import: mediaManualImport,
  media_quality_profile: mediaQualityProfile,
  media_release_profile: mediaReleaseProfile,
  media_audio_rule: mediaAudioRule,
}

// ------------------------------------------------------------ jsonrpc stdio

function send(msg) { process.stdout.write(JSON.stringify(msg) + "\n") }

// Runs one tool and answers once: with its result, its error, or, after `ms`, the app it was waiting for.
// It returns when the tool has ended, which can be later, so that a change under way isn't cut off.
export async function answerCall(fn, args, ms, reply) {
  const call = newCall()
  const answer = (body, isError) => { if (!call.over) reply({ ...(isError ? { isError } : {}), content: [{ type: "text", text: JSON.stringify(body, null, 1) }] }) }
  const fail = (e) => answer({ error: e.code ?? "tool_failed", retryable: !call.writes && /_(?:unreachable|slow|http_(?:429|5\d\d))$/u.test(e.code ?? ""),
    message: call.writes ? `${e.message.replace(/\.$/u, "")}. A change may have been made already, so look before asking for it again.` : e.message }, true)
  const timer = setTimeout(() => { fail(outOfTime(call, ms)); call.over = true }, ms)
  try { answer(await calls.run(call, () => fn(args))) } catch (e) { fail(e) } finally { clearTimeout(timer) }
}

async function handle(msg) {
  const { id, method, params } = msg
  if (method === "initialize") {
    return send({ jsonrpc: "2.0", id, result: {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "sanctuary-media", version: "1.0.0" },
    } })
  }
  if (method === "initialized" || method === "notifications/initialized") return
  if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools: TOOLS } })
  if (method === "tools/call") {
    const fn = HANDLERS[params?.name]
    if (!fn) return send({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: `Unknown tool: ${params?.name}` }] } })
    if (credError && params.arguments?.kind !== "book") { // books have their own
      const payload = { error: "credentials_unavailable", message: credError, human_action_required: true,
                        human_action_reason: credError }
      return send({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: JSON.stringify(payload, null, 1) }] } })
    }
    const unknown = unknownArguments(params.name, params.arguments)
    if (unknown) return send({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: JSON.stringify(unknown, null, 1) }] } })
    return answerCall(fn, params.arguments ?? {}, answerBy(params.name), (result) => send({ jsonrpc: "2.0", id, result }))
  }
  if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } })
}

let buf = ""
let inFlight = 0
let stdinClosed = false

// Exit only when stdin is closed AND nothing is still running. Exiting on 'end'
// alone drops in-flight tool calls, which silently truncates a slow answer.
function exitWhenIdle() {
  if (stdinClosed && inFlight === 0) process.exit(0)
}

// One look at the audio rule, in a process of its own. src/heart/daemon/audio-rule-timer.ts starts it from the moment he
// starts, because this server only starts with his first turn. --settled: an earlier look since then found the rule up to date or off.
async function lookOnce() {
  settled = process.argv.includes("--settled")
  process.stdout.write(credError ? "no-credentials" : await tryAudioRuleUpdate())
}

// Only run the stdio server when invoked directly (node media-mcp.mjs, exactly
// how agent.json launches it). Guarding this lets the test suite import the
// module for computeDownloadState/diagnose without attaching to stdin or exiting
// the test process. The launch is a plain node <abs-path>, so argv[1] is the
// file's own path and this comparison holds.
const invoked = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (invoked && process.argv.includes("--update-audio-rule")) await lookOnce()
else if (invoked) {
  process.stdin.setEncoding("utf8")
  process.stdin.on("data", (chunk) => {
    buf += chunk
    let nl
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      inFlight += 1
      handle(msg)
        .catch((e) => {
          if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: e.message } })
        })
        .finally(() => { inFlight -= 1; exitWhenIdle() })
    }
  })
  process.stdin.on("end", () => { stdinClosed = true; exitWhenIdle() })
}
