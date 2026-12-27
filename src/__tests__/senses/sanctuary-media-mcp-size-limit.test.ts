import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const OWNER = "i never want a >5gb 1080p video"
const GIB = 1024 ** 3
const MIB = 1024 ** 2
const json = (body: unknown, status = 200) => ({ ok: status < 300, status, json: async () => structuredClone(body), text: async () => JSON.stringify(body) })
const fieldOf = (spec: any, name: string) => spec.fields.find((f: any) => f.name === name)?.value

/** The parts of Radarr and Sonarr a size limit touches, with their own rules (read from v6.0.4 and v4.0.16 source). */
class App {
  formats: any[] = [{ id: 1, name: "Not English", specifications: [] }]
  profiles: any[]
  definitions: any[]
  releases: any[] = []
  commands: any[] = []
  grabbed: any[] = []
  constructor(readonly service: "radarr" | "sonarr") {
    this.profiles = [["HD-1080p", 4], ["Ultra-HD", 5]].map(([name, id]) => ({ id, name, upgradeAllowed: service === "sonarr", cutoff: 7, items: [], minFormatScore: 0, cutoffFormatScore: 0, minUpgradeFormatScore: 1, formatItems: [{ format: 1, name: "Not English", score: -10000 }] }))
    this.definitions = [[9, "HDTV-1080p", 1080, 4, 50, 150], [15, "WEBDL-1080p", 1080, 4, 50, 150], [17, "Bluray-1080p Remux", 1080, 35, 95, null], [18, "WEBDL-2160p", 2160, 15, 95, 350]]
      .map(([id, name, resolution, minSize, preferredSize, maxSize]) => ({ id, quality: { id, name, resolution }, minSize, preferredSize, maxSize }))
  }
  matches(format: any, r: any) {
    const hit = (s: any) => s.implementation === "SizeSpecification" ? r.size > Math.round(fieldOf(s, "min") * GIB) && r.size <= fieldOf(s, "max") * GIB
      : s.implementation === "ResolutionSpecification" ? r.resolution === fieldOf(s, "value") : (r.type ?? 0) === fieldOf(s, "value")
    // One group per kind of condition: every required one has to match, and at least one of them.
    const kinds = [...new Set(format.specifications.map((s: any) => s.implementation))]
    return kinds.length > 0 && kinds.every((kind) => {
      const group = format.specifications.filter((s: any) => s.implementation === kind)
      return group.every((s: any) => !s.required || hit(s)) && group.some(hit)
    })
  }
  score(r: any, profileId = 4) {
    const profile = this.profiles.find((p) => p.id === profileId)
    const hit = this.formats.filter((f) => this.matches(f, r) || r.formats?.includes(f.name)).sort((x, y) => x.name.localeCompare(y.name))
    return { hit, profile, score: hit.reduce((sum, f) => sum + profile.formatItems.find((i: any) => i.format === f.id).score, 0) }
  }
  rejections(r: any) {
    const out: string[] = [...(r.also ?? [])]
    const { hit, profile, score } = this.score(r)
    if (score < profile.minFormatScore) out.push(`Custom Formats ${hit.map((f) => f.name).join(", ")} have score ${score} below ${this.service === "radarr" ? "Movie's" : "Series"} profile minimum ${profile.minFormatScore}`)
    const max = this.service === "sonarr" && this.definitions.find((d) => d.quality.resolution === r.resolution)?.maxSize
    if (max && r.size > max * MIB * r.minutes) out.push(`${(r.size / GIB).toFixed(1)} GB is larger than maximum allowed ${((max * MIB * r.minutes) / GIB).toFixed(1)} GB (for ${r.minutes}min)`)
    return out
  }
  offer(r: any) {
    const rejections = this.rejections(r)
    return { guid: r.title, indexerId: 2, title: r.title, size: r.size, seeders: r.seeders ?? 9, quality: { quality: { id: 15, name: `WEBDL-${r.resolution}p`, resolution: r.resolution } }, languages: [{ id: 1 }], rejected: rejections.length > 0, rejections, ...(r.sonarr ?? {}) }
  }
  answer(method: string, path: string, body: any): any {
    const id = Number(/\/(\d+)$/.exec(path)?.[1])
    if (path === "/customformat" && method === "POST") {
      const saved = { ...body, id: Math.max(...this.formats.map((f) => f.id)) + 1 }
      this.formats.push(saved)
      for (const p of this.profiles) p.formatItems.unshift({ format: saved.id, name: saved.name, score: 0 })
      return json(saved, 201)
    }
    if (path === "/customformat") return json(this.formats)
    if (path.startsWith("/customformat/")) {
      if (method === "PUT") Object.assign(this.formats.find((f) => f.id === id), body)
      if (method === "DELETE") { this.formats = this.formats.filter((f) => f.id !== id); for (const p of this.profiles) p.formatItems = p.formatItems.filter((i: any) => i.format !== id) }
      return json(this.formats.find((f) => f.id === id) ?? {})
    }
    if (path === "/qualityprofile") return json(this.profiles)
    if (path.startsWith("/qualityprofile/")) {
      if (method === "GET") return json(this.profiles.find((p) => p.id === id))
      // "All Custom Formats and no extra ones need to be present inside your Profile!"
      if (this.formats.some((f) => !body.formatItems.some((i: any) => i.format === f.id))) return json({ message: "formats missing" }, 400)
      this.profiles[this.profiles.findIndex((p) => p.id === id)] = body
      return json(body, 202)
    }
    if (path === "/qualitydefinition") return json(this.definitions)
    if (path.startsWith("/qualitydefinition/")) {
      if ((body.maxSize ?? 1000) > 1000 || body.preferredSize > (body.maxSize ?? 1000) || body.minSize > (body.preferredSize ?? 1000)) return json({ message: "LessThanOrEqualTo" }, 400)
      this.definitions[this.definitions.findIndex((d) => d.id === id)] = body
      return json(body, 202)
    }
    if (path === "/release" && method === "POST") { this.grabbed.push(body); return json({ ...body, approved: false }) }
    if (path === "/release") return json(this.releases.map((r) => this.offer(r)))
    if (path === "/command") { this.commands.push(body); return json({ id: 1, name: body.name, status: "queued" }) }
    if (path === "/queue") { const records = this.grabbed.map((g, n) => ({ id: 800 + n, downloadId: `DL-${n}`, seriesId: 20, movieId: 7, status: "queued" })); return json({ records, totalRecords: records.length }) }
    if (path === "/blocklist" || path === "/history") return json({ records: [], totalRecords: 0 })
    if (path === "/history/series" || path === "/history/movie") return json(this.grabbed.map((g, n) => ({ id: 700 + n, eventType: "grabbed", downloadId: `DL-${n}`, date: new Date().toISOString(), data: { guid: g.guid } })))
    if (path === "/movie") return json([{ id: 7, title: "The Cartographer and Pip", qualityProfileId: 4 }])
    if (path === "/movie/7") return json({ id: 7, title: "The Cartographer and Pip", year: 2020, qualityProfileId: 4, hasFile: false, isAvailable: true, monitored: true })
    if (path === "/series") return json([22, 25, 45, 53, 93].map((runtime, i) => ({ id: 20 + i, title: i ? `Show ${i}` : "The Kite Show", year: 2020, runtime })))
    if (path === "/series/20") return json({ id: 20, title: "The Kite Show", year: 2020, runtime: 22, qualityProfileId: 4 })
    if (path === "/episode") return json([{ id: 201, seriesId: 20, seasonNumber: 1, episodeNumber: 1, title: "Tangled Lines", airDate: "2020-03-01", airDateUtc: "2020-03-01T00:00:00Z", monitored: true, hasFile: false }])
    throw new Error(`unexpected ${method} ${path}`)
  }
}

describe("media MCP: a size limit", () => {
  let mod: any
  let auditPath: string
  let apps: Record<string, App>
  let writes: string[]
  let fail: (method: string, url: string) => boolean
  const film = (title: string, gb: number, over: any = {}) => ({ title, size: gb * 1e9, resolution: 1080, ...over })
  const set = (over: any = {}) => mod.mediaQualityProfile({ action: "set_size_limit", resolution: 1080, max_gb: 5, dry_run: false, owner_words: OWNER, ...over })

  beforeEach(async () => {
    apps = { radarr: new App("radarr"), sonarr: new App("sonarr") }
    writes = []
    fail = () => false
    const dir = mkdtempSync(join(tmpdir(), "media-size-"))
    writeFileSync(join(dir, "c.json"), JSON.stringify(Object.fromEntries(["jellyseerr", "sonarr", "radarr", "prowlarr"].map((name) => [name, { url: `http://${name}`, apiKey: "k" }]))))
    process.env.SANCTUARY_MEDIA_CREDENTIALS = join(dir, "c.json")
    process.env.SANCTUARY_MEDIA_STATE = join(dir, "progress.json")
    auditPath = join(dir, "audit.ndjson")
    process.env.SANCTUARY_MEDIA_AUDIT = auditPath
    vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
      const method = init.method ?? "GET"
      const { hostname, pathname } = new URL(url)
      if (method !== "GET") writes.push(`${method} ${hostname} ${pathname.replace("/api/v3", "")}`)
      if (fail(method, url)) return json({ message: "no" }, 500)
      if (hostname === "prowlarr") return json([])
      return apps[hostname]!.answer(method, pathname.replace("/api/v3", ""), init.body ? JSON.parse(init.body) : undefined)
    })
    vi.resetModules()
    mod = await import("../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    for (const name of ["CREDENTIALS", "STATE", "AUDIT"]) delete process.env[`SANCTUARY_MEDIA_${name}`]
  })

  it("previews both apps without changing anything, then sets exactly what it previewed", async () => {
    const preview = await set({ dry_run: undefined })
    expect(preview).toMatchObject({ result: "would_apply", dry_run: true, max_gb: 5, resolution: 1080, apps: [{ kind: "movie", result: "would_apply" }, { kind: "series", result: "would_apply" }] })
    expect(writes).toEqual([])
    const applied = await set()
    expect(applied).toMatchObject({ result: "applied", dry_run: false })
    expect(applied.apps.map((x: any) => x.after)).toEqual(preview.apps.map((x: any) => x.after))
    expect(applied.apps[1].season_packs).toContain("it may take one that averages more. house_sweep names those Sonarr picked itself")
    expect(applied.applies_to).toContain("Files already on the shelf")
    const before = writes.length
    expect(await set()).toMatchObject({ result: "unchanged" })
    expect(writes).toHaveLength(before)
    const audit = readFileSync(auditPath, "utf8").trim().split("\n").map((l) => JSON.parse(l))
    expect(audit.map((l) => [l.kind, l.max_gb, l.owner_words, l.before.max_gb, l.planned.max_gb])).toEqual([["movie", 5, OWNER, null, 5], ["series", 5, OWNER, null, 5]])
  })

  it("holds an episode named by its date, and takes a short one under the limit", async () => {
    await set()
    expect(apps.sonarr!.rejections(film("daily", 5.4, { minutes: 60 }))).toEqual([expect.stringContaining("Size limit 1080p: 5 GB")])
    expect(apps.sonarr!.rejections(film("short", 1.11, { type: 1, minutes: 11 }))).toEqual([])
  })

  it.each([[1080, 2160], [2160, 1080]])("keeps shelf files safe while a second limit stands, and puts the cutoff back after both (%i off first)", async (first, second) => {
    await set({ resolution: 2160, max_gb: 60 })
    await set()
    await set({ resolution: first, max_gb: 0 })
    expect(apps.sonarr!.profiles[0].cutoffFormatScore).toBe(-1)
    await set({ resolution: second, max_gb: 0 })
    expect(apps.sonarr!.formats).toHaveLength(1)
    expect(apps.sonarr!.profiles[0].cutoffFormatScore).toBe(0)
  })

  it("turns down films and single episodes over the limit, and leaves the limit itself, 4K and normal packs alone", async () => {
    await set()
    expect(apps.radarr!.rejections(film("a", 5))).toEqual([])
    expect(apps.radarr!.rejections(film("b", 5.01))).toEqual(["Custom Formats Size limit 1080p: 5 GB have score -1 below Movie's profile minimum 0"])
    expect(apps.radarr!.rejections(film("c", 60, { resolution: 2160 }))).toEqual([])
    const episode = { type: 1, minutes: 60 }
    expect(apps.sonarr!.rejections(film("d", 4.9, episode))).toEqual([])
    expect(apps.sonarr!.rejections(film("e", 5.2, episode))).toHaveLength(1)
    const pack = { type: 3, minutes: 530 }
    expect(apps.sonarr!.rejections(film("f", 30, pack))).toEqual([])
    // Sonarr can't weigh a pack per episode: only its own maximum, untouched by the limit, holds one back.
    expect(apps.sonarr!.rejections(film("g", 70, pack))).toEqual([])
    expect(apps.sonarr!.rejections(film("h", 80, { ...pack, resolution: 2160 }))).toEqual([])
  })

  it("does not give a profile a reason to replace a shelf file over the limit", async () => {
    await set()
    const { score, profile } = apps.sonarr!.score(film("on the shelf", 9, { type: 1 }))
    expect(score).toBe(-1)
    expect(profile.cutoffFormatScore).toBe(-1)
    expect(apps.sonarr!.score({ formats: ["Not English"] }).score).toBeLessThan(profile.cutoffFormatScore)
  })

  it("outweighs formats a profile likes, and names a profile that may still replace files for its score", async () => {
    apps.radarr!.formats.push({ id: 2, name: "Nice", specifications: [] })
    for (const p of apps.radarr!.profiles) p.formatItems.push({ format: 2, name: "Nice", score: 40 })
    Object.assign(apps.radarr!.profiles[0], { upgradeAllowed: true, minFormatScore: 10, cutoffFormatScore: 30 })
    const { apps: [movies] } = await set({ kind: "movie" })
    expect(apps.radarr!.score(film("x", 6, { formats: ["Nice"] })).score).toBe(9)
    expect(apps.radarr!.profiles[0].cutoffFormatScore).toBe(30)
    expect(movies.may_replace_shelf_files).toContain("HD-1080p")
    expect(movies.may_replace_shelf_files).not.toContain("Ultra-HD")
    expect(apps.sonarr!.formats).toHaveLength(1)
  })

  it("changes and takes off a limit, leaving Sonarr's own sizes alone throughout", async () => {
    const original = structuredClone({ profiles: apps.sonarr!.profiles, definitions: apps.sonarr!.definitions })
    await set()
    await set({ max_gb: 8 })
    expect(apps.sonarr!.formats.map((f) => f.name)).toEqual(["Not English", "Size limit 1080p: 8 GB"])
    expect(await set({ max_gb: 0 })).toMatchObject({ result: "applied" })
    expect({ profiles: apps.sonarr!.profiles, definitions: apps.sonarr!.definitions }).toEqual(original)
    expect(apps.sonarr!.formats).toHaveLength(1)
    expect(await set({ max_gb: 0 })).toMatchObject({ result: "unchanged" })
    expect(writes.filter((w) => w.includes("qualitydefinition"))).toEqual([])
  })

  it("takes a limit off without the record of what was there before it", async () => {
    await set()
    writeFileSync(auditPath, "not json\n")
    await set({ max_gb: 0, kind: "series" })
    expect(apps.sonarr!.profiles[0].cutoffFormatScore).toBe(0)
  })

  // Through 0.2.0-alpha.64 a limit lowered Sonarr's sizes per minute too, and wrote both down before changing either.
  const sizes = () => apps.sonarr!.definitions.slice(0, 3).map((d) => ({ id: d.id, quality: d.quality.name, min: d.minSize, preferred: d.preferredSize, max: d.maxSize }))
  const oldLine = (from: number | null, max_gb: number, before: any, planned: any) =>
    writeFileSync(auditPath, `${JSON.stringify({ action: "set_size_limit", kind: "series", resolution: 1080, max_gb, before: { max_gb: from, profiles: [], mb_per_minute: before }, planned: { max_gb: max_gb || null, mb_per_minute: planned } })}\n`, { flag: "a" })
  const at = (own: any[], max: number) => own.map((x) => ({ ...x, preferred: Math.min(x.preferred, max), max: Math.min(x.max ?? max, max) }))
  const put = (wanted: any[]) => wanted.forEach((x, i) => Object.assign(apps.sonarr!.definitions[i], { minSize: x.min, preferredSize: x.preferred, maxSize: x.max }))
  const oldLimit = () => { const own = sizes(); oldLine(null, 5, own, at(own, 90)); put(at(own, 90)); return own }

  it.each([5, 0])("puts back the sizes per minute an earlier version lowered, in one call (max_gb %i)", async (max_gb) => {
    await set()
    const own = oldLimit()
    const back = [{ quality: "HDTV-1080p", from: { max: 90 }, to: { max: 150 } }, { quality: "WEBDL-1080p", from: { max: 90 }, to: { max: 150 } }, { quality: "Bluray-1080p Remux", from: { preferred: 90, max: 90 }, to: { preferred: 95, max: null } }]
    expect((await set({ max_gb, dry_run: true })).apps[1]).toMatchObject({ result: "would_apply", mb_per_minute_put_back: back })
    expect((await set({ max_gb })).apps[1]).toMatchObject({ result: "applied", mb_per_minute_put_back: back })
    expect(sizes()).toEqual(own)
    // Put back once: the same numbers set by hand afterwards are somebody's choice.
    put(at(own, 90))
    expect((await set({ max_gb })).apps[1]).not.toHaveProperty("mb_per_minute_put_back")
    expect(sizes()).toEqual(at(own, 90))
  })

  it("finishes putting them back when the first call stops half way", async () => {
    await set()
    const own = oldLimit()
    fail = (method, url) => method === "PUT" && url.includes("/qualitydefinition/15")
    const stopped = (await set()).apps[1]
    expect(stopped.result).toBe("failed")
    expect(stopped).not.toHaveProperty("mb_per_minute_put_back")
    fail = () => false
    expect((await set()).apps[1].mb_per_minute_put_back.map((x: any) => x.quality)).toEqual(["WEBDL-1080p", "Bluray-1080p Remux"])
    expect(sizes()).toEqual(own)
  })

  it.each([["changing it", 5, 8, 144], ["taking it off", 5, 0, null], ["the limit was removed by hand and set again", null, 5, 90]] as const)("finds the sizes from before the limit when %s left the lowered ones", async (_why, from, max_gb, planned) => {
    await set()
    const own = oldLimit()
    oldLine(from, max_gb, sizes(), planned ? at(own, planned) : own)
    expect((await set()).apps[1].result).toBe("applied")
    expect(sizes()).toEqual(own)
  })

  it("leaves each number somebody changed since, and a quality the record does not cover", async () => {
    await set()
    oldLimit()
    Object.assign(apps.sonarr!.definitions[0], { maxSize: 120 })
    Object.assign(apps.sonarr!.definitions[1], { minSize: 6, preferredSize: 60 })
    Object.assign(apps.sonarr!.definitions[2], { maxSize: 92 })
    apps.sonarr!.definitions.push({ id: 99, quality: { id: 99, name: "New-1080p", resolution: 1080 } })
    await set()
    // A preferred size can't be above the maximum somebody chose.
    expect(sizes().map((x) => [x.min, x.preferred, x.max])).toEqual([[4, 50, 120], [6, 60, 150], [35, 92, 92]])
    expect(apps.sonarr!.definitions.at(-1)).not.toHaveProperty("maxSize")
  })

  it("keeps the order Sonarr asks for when somebody raised only the maximum", async () => {
    await set()
    Object.assign(apps.sonarr!.definitions[0], { minSize: 187, preferredSize: 300, maxSize: 400 })
    const own = sizes()
    const low = own.map((x) => ({ ...x, min: Math.min(x.min, 90), preferred: Math.min(x.preferred, 90), max: 90 }))
    oldLine(null, 5, own, low)
    put(low)
    apps.sonarr!.definitions[0].maxSize = 120
    expect((await set()).apps[1].result).toBe("applied")
    expect(sizes()[0]).toMatchObject({ min: 120, preferred: 120, max: 120 })
  })

  it("says the sizes were put back when a later step fails", async () => {
    await set()
    const own = oldLimit()
    fail = (method, url) => method === "DELETE" && url.includes("sonarr")
    expect((await set({ max_gb: 0 })).apps[1]).toMatchObject({ result: "failed", mb_per_minute_put_back: expect.any(Array) })
    expect(sizes()).toEqual(own)
  })

  it("puts nothing back when the record lost what was there before", async () => {
    await set()
    oldLine(8, 5, sizes(), at(sizes(), 90))
    put(at(sizes(), 90))
    expect((await set()).apps[1].result).toBe("unchanged")
  })

  it("says which app failed, and the same call again finishes it", async () => {
    fail = (method, url) => method === "PUT" && url.includes("sonarr") && url.includes("/qualityprofile/5")
    expect(await set()).toMatchObject({ result: "partly_failed", apps: [{ result: "applied" }, { result: "failed", message: expect.stringContaining("the same call again finishes it") }] })
    fail = () => false
    expect(await set()).toMatchObject({ result: "applied", apps: [{ result: "unchanged" }, { result: "applied" }] })
    await set({ max_gb: 0 })
    fail = (_method, url) => url.includes("sonarr")
    expect(await set()).toMatchObject({ result: "partly_failed", apps: [{ result: "applied" }, { result: "failed", message: expect.stringContaining("Nothing was changed here") }] })
  })

  it("asks for what it needs, and for the asker's words before it applies", async () => {
    expect(await set({ resolution: undefined })).toMatchObject({ result: "resolution_required" })
    expect(await set({ max_gb: undefined })).toMatchObject({ result: "max_gb_required" })
    expect(await set({ max_gb: -1 })).toMatchObject({ result: "max_gb_required" })
    expect(await set({ owner_words: " " })).toMatchObject({ result: "owner_words_required" })
    expect(await set({ kind: "music" })).toMatchObject({ result: "invalid_kind" })
    expect(await mod.mediaQualityProfile({ action: "read" })).toMatchObject({ result: "invalid_kind" })
    expect(writes).toEqual([])
  })

  it("reads the limit back, and says when a newer profile is outside it", async () => {
    await set()
    expect((await mod.mediaQualityProfile({ kind: "movie" })).size_limits).toEqual([{ resolution: 1080, max_gb: 5 }])
    apps.radarr!.profiles[1].formatItems[0].score = 0
    expect((await mod.mediaQualityProfile({ kind: "movie" })).size_limits[0]).toMatchObject({ not_in_force_on: ["Ultra-HD"] })
    expect(await set()).toMatchObject({ apps: [{ result: "applied" }, { result: "unchanged" }] })
    expect((await mod.mediaQualityProfile({ kind: "movie" })).size_limits).toEqual([{ resolution: 1080, max_gb: 5 }])
  })

  it("says when every copy of a film is over the limit, and takes one picked by hand", async () => {
    await set()
    apps.radarr!.releases = [film("Cartographer 9GB", 9), film("Cartographer 6GB", 6.2), film("Cartographer foreign", 2, { formats: ["Not English"] })]
    const found = await mod.mediaReleaseSearch({ kind: "movie", service_id: 7 })
    expect(found.only_over_size_limit).toMatchObject({ copies: 2, smallest: { title: "Cartographer 6GB", size_gb: 6.2 }, message: expect.stringContaining("The smallest is 6.2 GB") })
    expect(found.releases.map((r: any) => Boolean(r.over_size_limit))).toEqual([true, true, false])
    apps.sonarr!.releases = [kite("The Kite Show S01E01 1080p", 3)]
    expect((await mod.mediaReleaseSearch({ kind: "series", service_id: 20, season_number: 1 })).only_over_size_limit).toBeUndefined()
    const now = await mod.mediaSearchNow({ kind: "movie", service_id: 7 })
    expect(now).toMatchObject({ result: "only_over_size_limit", summary: expect.stringContaining("Nothing was taken for The Cartographer and Pip. Every copy that would do was turned down for its size.") })
    expect(apps.radarr!.commands).toEqual([])
    const grab = await mod.mediaReleaseGrab({ kind: "movie", guid: "Cartographer 6GB", indexer_id: 2 })
    expect(grab).toMatchObject({ result: "grabbed", download_id: "DL-0", queue_id: 800, over_size_limit: expect.stringContaining("6.2 GB, over the size limit") })
    expect(apps.radarr!.grabbed).toHaveLength(1)
  })

  it("searches as before when a copy fits, when there is no limit, and when the look at the copies fails", async () => {
    apps.radarr!.releases = [film("Cartographer 9GB", 9)]
    expect(await mod.mediaSearchNow({ kind: "movie", service_id: 7 })).toMatchObject({ result: "search_started" })
    await set()
    apps.radarr!.releases.push(film("Cartographer 3GB", 3))
    expect(await mod.mediaSearchNow({ kind: "movie", service_id: 7 })).toMatchObject({ result: "search_started" })
    expect((await mod.mediaReleaseSearch({ kind: "movie", service_id: 7 })).only_over_size_limit).toBeUndefined()
    expect((await mod.mediaReleaseGrab({ kind: "movie", guid: "Cartographer 3GB", indexer_id: 2 })).over_size_limit).toBeUndefined()
    fail = (method, url) => method === "GET" && url.includes("/release")
    expect(await mod.mediaSearchNow({ kind: "movie", service_id: 7 })).toMatchObject({ result: "search_started" })
    expect(apps.radarr!.commands).toHaveLength(3)
  })

  it("does not fill an episode with a copy over the limit, and says that is all there is", async () => {
    await set()
    const episode = (title: string, gb: number, over: any = {}) => film(title, gb, { type: 1, minutes: 22, sonarr: { mappedSeriesId: 20, seasonNumber: 1, episodeNumbers: [1], mappedEpisodeInfo: [{ id: 201, seasonNumber: 1, episodeNumber: 1 }] }, ...over })
    apps.sonarr!.releases = [episode("The Kite Show S01E01 1080p BIG", 7), episode("The Kite Show S01E01 1080p LESS BIG", 5.5), episode("The Kite Show S01E01 1080p foreign BIG", 6, { formats: ["Not English"] })]
    const out = await mod.mediaFillMissing({ service_id: 20 })
    expect(apps.sonarr!.grabbed).toEqual([])
    expect(out.only_over_size_limit).toEqual([{ title: "The Kite Show S01E01 1080p LESS BIG", size_gb: 5.5, seeders: 9, episodes: ["S01E01"] }, { title: "The Kite Show S01E01 1080p BIG", size_gb: 7, seeders: 9, episodes: ["S01E01"] }])
    expect(out.summary).toContain("Every copy that would do for S01E01 is over the size limit; the smallest is The Kite Show S01E01 1080p LESS BIG at 5.5 GB.")
    expect(out.summary).not.toContain("No usable release")
    expect(out.rejected_releases.map((r: any) => r.reason)).toEqual(["over_size_limit", "over_size_limit", "quality_not_wanted"])
    apps.sonarr!.releases.push(episode("The Kite Show S01E01 1080p small", 4.5))
    await mod.mediaFillMissing({ service_id: 20 })
    expect(apps.sonarr!.grabbed.map((g) => g.guid)).toEqual(["The Kite Show S01E01 1080p small"])
  })

  const kite = (title: string, gb: number, over: any = {}) => film(title, gb, { type: 1, minutes: 22, sonarr: { mappedSeriesId: 20, seasonNumber: 1, episodeNumbers: [1], mappedEpisodeInfo: [{ id: 201, seasonNumber: 1, episodeNumber: 1 }] }, ...over })

  it("fills as before when no limit is set, whatever Sonarr's own maximum says, and at resolutions without one", async () => {
    apps.sonarr!.releases = [kite("The Kite Show S01E01 1080p", 4)]
    await mod.mediaFillMissing({ service_id: 20 })
    await set()
    apps.sonarr!.releases = [kite("The Kite Show S01E01 2160p", 9, { resolution: 2160 })]
    await mod.mediaFillMissing({ service_id: 20 })
    expect(apps.sonarr!.grabbed.map((g) => g.guid)).toEqual(["The Kite Show S01E01 1080p", "The Kite Show S01E01 2160p"])
  })

  it("still says it when the copy matches a harmless format too", async () => {
    for (const app of Object.values(apps)) {
      app.formats.push({ id: 2, name: "DD5.1", specifications: [] })
      for (const p of app.profiles) p.formatItems.push({ format: 2, name: "DD5.1", score: 0 })
    }
    await set()
    apps.radarr!.releases = [film("Cartographer 6GB", 6, { formats: ["DD5.1"] })]
    expect(await mod.mediaSearchNow({ kind: "movie", service_id: 7 })).toMatchObject({ result: "only_over_size_limit" })
    apps.sonarr!.releases = [kite("The Kite Show S01E01 1080p", 6, { formats: ["DD5.1"] })]
    expect((await mod.mediaFillMissing({ service_id: 20 })).only_over_size_limit).toHaveLength(1)
  })

  it("weighs a pack per episode, and gives the size of a blocklisted copy over the limit", async () => {
    await set()
    const pack = (gb: number, episodes: number) => ({ title: "The Kite Show S01 1080p", fullSeason: true, seasonNumber: 1, size: gb * 1e9, quality: { quality: { resolution: 1080 } }, mappedEpisodeInfo: Array.from({ length: episodes }, (_, i) => ({ id: 201 + i })) })
    const season = (airDate: string) => Array.from({ length: 10 }, (_, i) => ({ id: 201 + i, seasonNumber: 1, episodeNumber: i + 1, title: i ? `Week ${i}` : "Tangled Lines", airDate: i < 3 ? "2020-03-01" : airDate }))
    const match = (release: any, episodes: any[] = season("2020-04-01")) => mod.matchReleaseToEpisodes(release, { seriesId: 20, seriesTitle: "The Kite Show", seriesYear: 2019, wanted: episodes.slice(0, 1), have: [], episodes, limits: [{ resolution: 1080, max_gb: 5, score: -1, min: 0 }] })
    expect(match(pack(40, 10)).reject).toBeUndefined()
    expect(match(pack(60, 10)).reject).toBe("over_size_limit")
    // A season still airing, and one episode Sonarr took for the season.
    expect(match(pack(30, 10), season("2999-01-01")).reject).toBe("over_size_limit")
    expect(match({ ...pack(30, 10), title: "The Kite Show Season 1 (2020) Tangled Lines 1080p" }).reject).toBe("over_size_limit")
    expect(match({ ...pack(30, 0), fullSeason: false, title: "The Kite Show Season 1 (2020) 1080p" }).reject).toBeUndefined()
    apps.sonarr!.releases = [kite("The Kite Show S01E01 1080p", 7, { also: ["Release is blocklisted"] })]
    const out = await mod.mediaFillMissing({ service_id: 20 })
    expect(out.blocklisted_matches[0]).toMatchObject({ over_size_limit: "7 GB" })
    expect(out.summary).toContain("9 seeders, 7 GB, over the size limit")
  })
})
