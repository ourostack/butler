import { execFile, execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useRelationshipRoles } from "../test-helpers/relationship-roles"

useRelationshipRoles()

const OWNER = "we can just strip the wrong audio"
const RULE = "household_audio_rule"
const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) })
const ENGLISH = { name: "English" }

/** Unmanic 0.4.0 as read live: a new plugin's settings can't be saved until they have been read once without a library. */
function fakeUnmanic() {
  const base = { "library_management.file_test": ["ignore_under_size", "encoder"], "worker.process": ["reorder", "reject_files_larger_than_original", "encoder"], "postprocessor.file_move": ["reject_files_larger_than_original"] }
  const u = {
    libraries: [{ id: 1, name: "Movies", path: "/library/movies" }, { id: 2, name: "TV Shows", path: "/library/tv" }, { id: 3, name: "Home videos", path: "/library/home" }],
    flow: { 1: structuredClone(base), 2: structuredClone(base), 3: structuredClone(base) } as Record<number, Record<string, string[]>>,
    version: null as string | null, zip: null as Buffer | null, readOnce: false,
    settings: {} as Record<number, Record<string, string>>, noted: [] as string[],
    wants: new Set<string>(), queued: [] as unknown[], tasks: 0, blacklisted: new Set<string>(), waiting: new Set<string>(), forgets: new Set<string>(), refuses: new Set<string>(), gone: new Set<string>(), breakWrite: false, ignoreWrite: false,
    answer(path: string, body: any): unknown {
      if (path === "/plugins/flow/types") return { results: Object.keys(base) }
      if (path === "/settings/libraries") return { libraries: u.libraries }
      if (path === "/plugins/flow") return { results: (u.flow[body.library_id]![body.plugin_type]!).map((plugin_id) => ({ plugin_id, version: plugin_id === RULE ? u.version : "1" })) }
      if (path === "/plugins/info") {
        if (!body.library_id) u.readOnce = true
        return { settings: Object.entries(u.settings[body.library_id] ?? { titles_url: "", titles_api_key: "", tmdb_url: "", tmdb_api_key: "", shelf_file: "" }).map(([key, value]) => ({ key, value })) }
      }
      if (path === "/pending/tasks") return { recordsTotal: u.tasks, recordsFiltered: u.waiting.has(body.search_value) ? 1 : 0 }
      if (path === "/plugins/settings/update") {
        if (!u.ignoreWrite) u.settings[body.library_id] = Object.fromEntries(body.settings.map((x: any) => [x.key, x.value]))
        return { success: true }
      }
      if (path === "/plugins/flow/save") {
        if (!u.ignoreWrite) u.flow[body.library_id]![body.plugin_type] = body.plugin_flow.map((p: any) => p.plugin_id)
        return { success: true }
      }
      if (path === "/settings/library/read") return { library_config: u.libraries.find((l) => l.id === body.id), plugins: { enabled_plugins: ["encoder", ...(u.flow[body.id]!["worker.process"]!.includes(RULE) ? [RULE] : [])].map((plugin_id) => ({ plugin_id, name: plugin_id })) } }
      if (path === "/settings/library/write") {
        if (u.breakWrite) throw new Error("reset")
        if (u.ignoreWrite) return { success: true }
        const { library_config: { id }, plugins } = body
        u.flow[id] = plugins.plugin_flow
        const ours = plugins.enabled_plugins.find((p: any) => p.plugin_id === RULE)
        if (ours && !u.readOnce) throw new Error("settings.json: No such file or directory")
        if (ours) u.settings[id] = { ...ours.settings, shelf_file: "" }
        return { success: true }
      }
      if (path === "/pending/test" && u.gone.has(body.path)) throw new Error(`400: Path does not exist: '${body.path}'`)
      if (path === "/pending/test" && u.settings[body.library_id]?.shelf_file) {
        if (u.forgets.has(body.path)) return { decision_plugin: null, issues: [{ id: RULE, message: "Audio: left alone, original language not known, a service didn't answer" }] }
        u.noted.push(u.settings[body.library_id]!.shelf_file!)
      }
      if (path === "/pending/test" && u.blacklisted.has(body.path)) return { decision_plugin: null, issues: [{ id: "blacklisted", message: "already failed in history" }] }
      if (path === "/pending/test" && body.path.includes("Film Nine")) return { decision_plugin: null, issues: [{ id: RULE, message: "Audio: left alone, an earlier try didn't pass the checks" }] }
      if (path === "/pending/test") return u.wants.has(body.path) ? { decision_plugin: { plugin_id: RULE }, issues: [{ id: RULE, message: "Audio: keep eng; remove ita; foreign subtitles to quieten: 0" }] } : { decision_plugin: null, issues: [] }
      if (path === "/pending/create" && u.refuses.has(body.path)) throw new Error("A task already exists")
      if (path === "/pending/create") { u.queued.push(body); return { id: 1 } }
      if (path === "/history/tasks") return { results: [{ finish_time: "today", task_success: true, task_label: "x" }] }
      throw new Error(`unexpected ${path}`)
    },
  }
  return u
}

describe("media MCP: the owner's audio rule", () => {
  let mod: any
  let unmanic: ReturnType<typeof fakeUnmanic>
  let auditPath: string
  let commands: unknown[]
  let sessions: unknown[]
  const film = (id: number, title: string, audioLanguages: string, originalLanguage: unknown = ENGLISH) => ({ id, title, tmdbId: id * 100, path: `/media/${title}`, originalLanguage, movieFile: { path: `/media/${title}/${title}.mkv`, mediaInfo: { audioLanguages } } })
  const films = [film(1, "Film One", "ita/eng"), film(2, "Film Two", "eng/ita"), film(3, "Film Three", "jpn/eng", { name: "Japanese" }), film(4, "Film Four", "ita"), film(5, "Film Five", "und/eng"), { id: 7, title: "Not here", path: "/media/Not here" }, film(8, "Film Eight", "ita/eng"), film(9, "Film Nine", "fre/eng", null)]

  beforeEach(async () => {
    unmanic = fakeUnmanic()
    commands = []
    sessions = [{ NowPlayingItem: { Path: "/media/movies/Film Eight/Film Eight.mkv" } }, {}]
    const dir = mkdtempSync(join(tmpdir(), "media-cred-"))
    const credPath = join(dir, "c.json")
    const app = (name: string) => ({ url: `http://${name}`, apiKey: `${name}-key` })
    writeFileSync(credPath, JSON.stringify({ jellyseerr: app("seerr"), sonarr: app("sonarr"), radarr: app("radarr"), prowlarr: app("prowlarr"), jellyfin: app("jellyfin") }))
    process.env.SANCTUARY_MEDIA_CREDENTIALS = credPath
    auditPath = join(dir, "audit.ndjson")
    process.env.SANCTUARY_MEDIA_AUDIT = auditPath
    vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
      const [, host, path] = /^http:\/\/([^/]+)(.*)$/u.exec(url)!
      if (path!.endsWith("/upload/plugin/file")) {
        if (unmanic.breakWrite) return json({ success: false })
        // As Unmanic 0.4.0 reads it: three header lines by position, then the closing line cut off by length.
        const [first, disposition, type] = init.body.toString("latin1").split("\r\n")
        expect(disposition).toMatch(/filename="household_audio_rule\.zip"$/u)
        unmanic.zip = init.body.subarray(`${first}\r\n${disposition}\r\n${type}\r\n\r\n`.length, init.body.length - `\r\n${first}--\r\n`.length)
        unmanic.version = /"version":"([^"]+)"/u.exec(unmanic.zip!.toString("latin1"))![1]!
        return json({ success: true })
      }
      const body = init.body ? JSON.parse(init.body) : undefined
      if (host === "127.0.0.1:8888") return json(unmanic.answer(path!.replace("/unmanic/api/v2", ""), body))
      if (host === "seerr") {
        if (path!.endsWith("/movie/1000")) throw new Error("timeout")
        return json({ originalLanguage: path!.endsWith("/movie/600") ? "tl" : path!.endsWith("/movie/1100") ? undefined : "en" })
      }
      if (path === "/Sessions") return json(sessions)
      if (path!.endsWith("/command")) { commands.push(body); return json({}) }
      if (host === "radarr") return json(path!.endsWith("/movie") ? films : films.find((f) => path!.endsWith(`/movie/${f.id}`)))
      const show = { id: 1, title: "Show", tmdbId: 1, path: "/media/Show", originalLanguage: ENGLISH }
      if (path!.endsWith("/series")) return json([show])
      if (path!.endsWith("/series/1")) return json(show)
      if (path!.includes("/episodefile")) return json([{ path: "/media/Show/Season 1/e1.mkv", mediaInfo: { audioLanguages: "ita/eng" } }, { path: "/media/Show/Season 1/e2.mkv" }])
      throw new Error(`unexpected ${url}`)
    })
    vi.resetModules()
    mod = await import("../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")
  })
  afterEach(() => { vi.unstubAllGlobals(); delete process.env.SANCTUARY_MEDIA_CREDENTIALS; delete process.env.SANCTUARY_MEDIA_AUDIT })
  const set = (more = {}) => mod.mediaAudioRule({ action: "set", dry_run: false, owner_words: OWNER, ...more })

  it("previews, needs the owner's words, then sets the rule on both libraries and reads it back", async () => {
    const dry = await mod.mediaAudioRule({ action: "set" })
    expect(dry).toMatchObject({ result: "would_apply", before: [{ library: "Movies", rule: "off" }, { library: "TV Shows", rule: "off" }], after: [{ rule: "on" }, { rule: "on" }] })
    expect(unmanic.zip).toBeNull()
    expect(await set({ owner_words: " " })).toMatchObject({ result: "owner_words_required" })
    const out = await set()
    expect(out).toMatchObject({ result: "applied", after: [{ library: "Movies", rule: "on", steps_in_order: ["reorder", "reject_files_larger_than_original", RULE, "encoder"] }, { library: "TV Shows", rule: "on" }] })
    expect(unmanic.flow[1]).toEqual({ "library_management.file_test": [RULE, "ignore_under_size", "encoder"], "worker.process": ["reorder", "reject_files_larger_than_original", RULE, "encoder"], "postprocessor.file_move": [RULE, "reject_files_larger_than_original"] })
    expect(unmanic.settings).toEqual({
      1: { titles_url: "http://radarr/api/v3/movie", titles_api_key: "radarr-key", tmdb_url: "http://seerr/api/v1/movie/", tmdb_api_key: "seerr-key", shelf_file: "" },
      2: { titles_url: "http://sonarr/api/v3/series", titles_api_key: "sonarr-key", tmdb_url: "http://seerr/api/v1/tv/", tmdb_api_key: "seerr-key", shelf_file: "" },
    })
    const line = readFileSync(auditPath, "utf8")
    expect(JSON.parse(line)).toMatchObject({ tool: "media_audio_rule", enabled: true, owner_words: OWNER, before: [{ rule: "off" }, { rule: "off" }] })
    expect(line + JSON.stringify(out)).not.toContain("-key")
    expect(await set()).toMatchObject({ result: "unchanged" })
  })

  it("goes before an encoder that comes first, so a small file never reaches it", async () => {
    unmanic.flow[1]!["worker.process"] = ["encoder", "reorder", "reject_files_larger_than_original"]
    unmanic.flow[2]!["worker.process"] = ["encoder"]
    expect(await set()).toMatchObject({ after: [{ steps_in_order: [RULE, "encoder", "reorder", "reject_files_larger_than_original"] }, { steps_in_order: [RULE, "encoder"] }] })
  })

  it("moves the step an older release put after the encoder", async () => {
    const flow = { "library_management.file_test": ["encoder"], "worker.process": ["encoder", "reject_files_larger_than_original"], "postprocessor.file_move": ["reject_files_larger_than_original"] }
    unmanic.flow[1] = structuredClone(flow)
    await set()
    unmanic.flow[1]!["worker.process"] = ["encoder", "reject_files_larger_than_original", RULE]
    // Never under a file on its way through, and also when an upgrade got no further than the plugin itself.
    unmanic.tasks = 1
    expect(await set()).toMatchObject({ result: "busy" })
    unmanic.tasks = 0
    expect(await set()).toMatchObject({ result: "applied", after: [{ rule: "on", steps_in_order: [RULE, "encoder", "reject_files_larger_than_original"] }, { rule: "on" }] })
  })

  it("queues from the shelf only what it could note as audio only, and goes on past the rest", async () => {
    await set()
    const [one, two, eight] = ["One", "Two", "Eight"].map((n) => `/library/movies/Film ${n}/Film ${n}.mkv`) as [string, string, string]
    for (const path of [one, two, eight]) unmanic.wants.add(path)
    unmanic.waiting.add(one)
    unmanic.forgets.add(two)
    unmanic.refuses.add(eight)
    sessions = []
    expect(await mod.mediaAudioRule({ action: "fix_shelf", dry_run: false, owner_words: OWNER })).toMatchObject({ files: [], already_waiting: ["Film One/Film One.mkv"],
      not_queued: [{ file: "Film Eight/Film Eight.mkv", says: expect.stringContaining("A task already exists") }, { file: "Film Two/Film Two.mkv", says: expect.stringContaining("a service didn't answer") }] })
    expect([unmanic.queued, unmanic.settings[1]!.shelf_file]).toEqual([[], ""])
  })

  it("goes on past a file that isn't where Radarr last saw it, and has Radarr look again", async () => {
    await set()
    unmanic.gone.add("/library/movies/Film One/Film One.mkv")
    unmanic.wants.add("/library/movies/Film Two/Film Two.mkv")
    expect(await mod.mediaAudioRule({ action: "fix_shelf", dry_run: false, owner_words: OWNER })).toMatchObject({ files: [{ file: "Film Two/Film Two.mkv" }], not_queued: [{ file: "Film One/Film One.mkv", says: expect.stringContaining("last saw it") }] })
    expect(commands).toContainEqual({ name: "RescanMovie", movieId: 1 })
    const answer = unmanic.answer
    unmanic.answer = (path, body) => { if (path === "/pending/test") throw new Error("reset"); return answer(path, body) }
    await expect(mod.mediaAudioRule({ kind: "movie", service_id: 1 })).rejects.toThrow("reset")
  })

  it("says so when Unmanic didn't move the step", async () => {
    await set()
    unmanic.flow[1]!["worker.process"] = ["encoder", "reorder", "reject_files_larger_than_original", RULE]
    unmanic.ignoreWrite = true
    expect(await set()).toMatchObject({ result: "not_in_force" })
  })

  it("packs the plugin into a zip Python opens", async () => {
    await set()
    const path = join(mkdtempSync(join(tmpdir(), "zip-")), "p.zip")
    writeFileSync(path, unmanic.zip!)
    const [names, bad, code] = JSON.parse(execFileSync("python3", ["-c", "import json,sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); print(json.dumps([z.namelist(), z.testzip(), z.read('plugin.py').decode()]))", path], { encoding: "utf8" }))
    expect([names, bad]).toEqual([["plugin.py", "info.json"], null])
    expect(code).toBe(mod.AUDIO_RULE_PLUGIN)
  })

  it("says it's behind when the plugin is an older one or can't ask for a title's language", async () => {
    await set()
    unmanic.settings[2]!.titles_api_key = "old"
    expect((await mod.mediaAudioRule({})).libraries).toMatchObject([{ rule: "on" }, { rule: "on, but not up to date" }, { library: "Home videos", holds: null, rule: "off" }])
    expect(await mod.mediaAudioRule({ action: "fix_shelf" })).toMatchObject({ result: "rule_out_of_date" })
    expect(await set()).toMatchObject({ result: "applied" })
    unmanic.version = "1.older"
    expect((await mod.mediaAudioRule({ action: "read" })).libraries[0]).toMatchObject({ rule: "on, but not up to date" })
  })

  it("takes the rule off at once, with files waiting too, and never takes the plugin from under one", async () => {
    unmanic.tasks = 3
    expect(await set()).toMatchObject({ result: "applied" }) // nothing of ours can be on its way the first time
    const flow = structuredClone(unmanic.flow)
    expect(await mod.mediaAudioRule({ action: "set", enabled: false })).toMatchObject({ result: "would_apply", after: [{ rule: "off", steps_in_order: flow[1]!["worker.process"] }, { rule: "off" }] })
    expect(await set({ enabled: false })).toMatchObject({ result: "applied", after: [{ rule: "off" }, { rule: "off" }] })
    expect(unmanic.flow).toEqual(flow)
    expect(unmanic.settings[1]).toMatchObject({ titles_url: "", tmdb_url: "http://seerr/api/v1/movie/" })
    expect(await set({ enabled: false })).toMatchObject({ result: "unchanged" })
    unmanic.zip = null
    expect(await set()).toMatchObject({ result: "applied", after: [{ rule: "on" }, { rule: "on" }] })
    expect(unmanic.zip).toBeNull()
    unmanic.version = "1.older"
    expect(await set()).toMatchObject({ result: "busy", message: expect.stringContaining("3 files") })
    unmanic.tasks = 0
    expect(await set()).toMatchObject({ result: "applied" })
    expect(unmanic.zip).not.toBeNull()
  })

  it("says so when Unmanic refuses, forgets or has nowhere to put it", async () => {
    unmanic.breakWrite = true
    expect(await set()).toMatchObject({ result: "failed", error: "unmanic_refused_plugin", message: expect.stringContaining("the same call again finishes it") })
    unmanic.breakWrite = false
    unmanic.ignoreWrite = true
    expect(await set()).toMatchObject({ result: "not_in_force" })
    unmanic.libraries.splice(0, 2)
    expect(await set()).toMatchObject({ result: "no_library" })
  })

  const stateFile = (name: string) => join(dirname(auditPath), name)

  it("brings a rule that is on up to date by itself after an upgrade, once, with a line in the audit file", async () => {
    await set()
    unmanic.version = "1.older"
    unmanic.settings[1]!.titles_api_key = "old"
    unmanic.flow[1]!["worker.process"] = ["encoder", "reject_files_larger_than_original", RULE]
    expect(await mod.updateAudioRule()).toBe("updated")
    expect((await mod.mediaAudioRule({})).libraries).toMatchObject([{ rule: "on", steps_in_order: [RULE, "encoder", "reject_files_larger_than_original"] }, { rule: "on" }, { rule: "off" }])
    expect(unmanic.settings[1]!.titles_api_key).toBe("radarr-key")
    const lines = readFileSync(auditPath, "utf8")
    expect(JSON.parse(lines.trim().split("\n").at(-1)!)).toMatchObject({ tool: "media_audio_rule", action: "update", caller: "release update" })
    expect(lines).not.toContain("-key")
    expect([existsSync(stateFile("audio-rule-update.json")), existsSync(stateFile("audio-rule.lock"))]).toEqual([false, false])
    unmanic.zip = null
    // The order of the steps is the household's own once the rule is current.
    unmanic.flow[2]!["worker.process"]!.reverse()
    const order = structuredClone(unmanic.flow[2])
    expect(await mod.updateAudioRule()).toBe("current")
    expect([unmanic.zip, unmanic.flow[2]]).toEqual([null, order])
  })

  it("takes one look and ends when his daemon runs it for that, as it does from the moment he starts", async () => {
    await set()
    unmanic.version = "1.older"
    const server = createServer((request, response) => {
      const parts: Buffer[] = []
      request.on("data", (part) => parts.push(part)).on("end", async () => {
        const upload = request.url!.endsWith("/upload/plugin/file")
        const raw = Buffer.concat(parts)
        const answer = await fetch(`http://127.0.0.1:8888${request.url}`, { body: upload ? raw : raw.toString() } as any)
        response.setHeader("content-type", "application/json").end(await answer.text())
      })
    })
    await new Promise<void>((done) => { server.listen(0, "127.0.0.1", done) })
    const credentials = process.env.SANCTUARY_MEDIA_CREDENTIALS!
    const saved = JSON.parse(readFileSync(credentials, "utf8"))
    writeFileSync(credentials, JSON.stringify({ ...saved, unmanic: { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` } }))
    const look = (...more: string[]) => new Promise<string>((done, fail) => {
      execFile(process.execPath, [join(import.meta.dirname, "../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs"), "--update-audio-rule", ...more], (error, stdout) => { if (error) fail(error); else done(stdout) })
    })
    try {
      expect(await look()).toBe("updated")
      expect((await mod.mediaAudioRule({})).libraries).toMatchObject([{ rule: "on" }, { rule: "on" }, { rule: "off" }])
      // Once settled, another server's keys stay.
      unmanic.settings[1]!.titles_api_key = "another server's"
      expect(await look("--settled")).toBe("current")
      expect(unmanic.settings[1]!.titles_api_key).toBe("another server's")
      await set({ enabled: false })
      unmanic.version = "1.older"
      expect(await look()).toBe("off")
      expect(unmanic.version).toBe("1.older")
      rmSync(credentials)
      expect(await look()).toBe("no-credentials")
    } finally { server.close() }
  }, 60_000)

  it("never turns on a rule that is off, in one library or in all of them", async () => {
    expect(await mod.updateAudioRule()).toBe("off")
    expect([unmanic.zip, unmanic.settings]).toEqual([null, {}])
    await set()
    unmanic.version = "1.older"
    unmanic.settings[2]!.titles_url = ""
    expect(await mod.updateAudioRule()).toBe("updated")
    expect((await mod.mediaAudioRule({})).libraries).toMatchObject([{ rule: "on" }, { rule: "off" }, { rule: "off" }])
    await set({ enabled: false })
    unmanic.version = "1.older"
    expect(await mod.updateAudioRule()).toBe("off")
    expect([unmanic.version, unmanic.settings[1]!.titles_url]).toEqual(["1.older", ""])
  })

  const note = () => JSON.parse(readFileSync(stateFile("audio-rule-update.json"), "utf8"))
  /** Answers one path in another way, for as long as "when" says so. */
  const instead = (path: string, answer: (real: () => unknown, body: any) => unknown) => {
    const real = unmanic.answer
    unmanic.answer = (asked, body) => (asked === path ? answer(() => real(asked, body), body) : real(asked, body))
    return () => { unmanic.answer = real }
  }

  it("waits for files on their way through, notes since when, and says when the old version can lose a main track", async () => {
    await set()
    unmanic.version = "1.older"
    unmanic.zip = null
    unmanic.tasks = 3
    expect(await mod.updateAudioRule()).toBe("busy")
    expect(unmanic.zip).toBeNull()
    expect(note()).toEqual({ since: expect.any(String), flows: {}, move: [], reason: "busy", waiting: 3, logged: false })
    expect((await mod.mediaAudioRule({})).update).toContain("(3 at the last look)")
    const { since } = note()
    unmanic.version = "1.21ee36cc"
    expect(await mod.updateAudioRule()).toBe("busy")
    expect(note()).toMatchObject({ since, risky: true })
    // The owner may turn it off in the meantime, and then nothing is left to say.
    expect(await set({ enabled: false })).toMatchObject({ result: "applied" })
    expect(existsSync(stateFile("audio-rule-update.json"))).toBe(false)
  })

  it("puts back every step when an update was cut short, also with the rule turned off since", async () => {
    await set()
    const cut = async () => {
      unmanic.version = "1.older"
      unmanic.flow[1]!["worker.process"] = ["encoder", "reorder", RULE]
      // Unmanic drops the order first. The plugins stay, listed by name.
      const undo = instead("/plugins/flow/save", (_, body) => { unmanic.flow[1]![body.plugin_type]!.reverse(); throw new Error("reset") })
      expect(await mod.updateAudioRule()).toBe("failed")
      undo()
      expect(note()).toMatchObject({ reason: "failed", flows: { 1: { "worker.process": ["encoder", "reorder", RULE] } } })
      expect(unmanic.flow[1]!["worker.process"]).toEqual([RULE, "reorder", "encoder"])
    }
    await cut()
    expect(readFileSync(auditPath, "utf8").trim().split("\n").at(-1)).toContain("reset")
    expect(await mod.updateAudioRule()).toBe("updated")
    expect(unmanic.flow[1]!["worker.process"]).toEqual([RULE, "encoder", "reorder"])
    expect(existsSync(stateFile("audio-rule-update.json"))).toBe(false)
    await cut()
    await set({ enabled: false })
    expect(await mod.updateAudioRule()).toBe("updated")
    expect([unmanic.flow[1]!["worker.process"], unmanic.settings[1]!.titles_url]).toEqual([[RULE, "encoder", "reorder"], ""])
  })

  it("gives way to an owner who turns the rule off while a slow Unmanic takes the update", async () => {
    await set()
    unmanic.version = "1.older"
    // The "off" of another process, which waited its minute for the lock and went ahead while a save hung.
    const undo = instead("/plugins/settings/update", (real) => {
      undo()
      writeFileSync(stateFile("audio-rule-asked.json"), JSON.stringify({ id: "later", enabled: false }))
      for (const id of [1, 2]) unmanic.settings[id]!.titles_url = ""
      return real()
    })
    expect(await mod.updateAudioRule()).toBe("elsewhere")
    expect([unmanic.settings[1]!.titles_url, unmanic.settings[2]!.titles_url]).toEqual(["", ""])
    expect(await mod.updateAudioRule()).toBe("off")
  })

  it("lets a later off win over an on that Unmanic is slow to take", async () => {
    const undo = instead("/settings/library/write", (real) => {
      undo()
      const done = real()
      writeFileSync(stateFile("audio-rule-asked.json"), JSON.stringify({ id: "later", enabled: false }))
      return done
    })
    expect(await set()).toMatchObject({ result: "overtaken" })
    expect((await mod.mediaAudioRule({})).libraries).toMatchObject([{ rule: "off" }, { rule: "off" }, { rule: "off" }])
  })

  it("finishes an off that was cut short instead of updating the rule, and leaves a later on alone", async () => {
    await set()
    unmanic.version = "1.older"
    const undo = instead("/plugins/settings/update", (real, body) => { if (body.library_id === 2) throw new Error("reset"); return real() })
    expect(await set({ enabled: false })).toMatchObject({ result: "failed" })
    undo()
    expect(unmanic.settings[2]!.titles_url).not.toBe("")
    expect(await mod.updateAudioRule()).toBe("off")
    expect([unmanic.version, unmanic.settings[1]!.titles_url, unmanic.settings[2]!.titles_url]).toEqual(["1.older", "", ""])
    // Turned on in Unmanic itself since: an off that went through once is not repeated.
    unmanic.settings[2]!.titles_url = "http://sonarr/api/v3/series"
    expect(await mod.updateAudioRule()).toBe("updated")
    expect(unmanic.settings[2]!.titles_url).toBe("http://sonarr/api/v3/series")
    // Or by an older release, which leaves only its line in the audit file.
    writeFileSync(auditPath, JSON.stringify({ at: new Date().toISOString(), tool: "media_audio_rule", action: "set", enabled: true }))
    const asked = { id: "x", enabled: false, at: "2026-01-01T00:00:00.000Z" }
    writeFileSync(stateFile("audio-rule-asked.json"), JSON.stringify(asked))
    expect(await mod.updateAudioRule()).toBe("current")
  })

  it("keeps an off unfinished when only one library heard it, and says so", async () => {
    await set()
    unmanic.version = "1.older"
    const asked = { id: "later", enabled: false, at: new Date().toISOString() }
    const undo = instead("/plugins/settings/update", (real) => { undo(); writeFileSync(stateFile("audio-rule-asked.json"), JSON.stringify(asked)); return real() })
    expect(await mod.updateAudioRule()).toBe("elsewhere")
    expect([unmanic.settings[1]!.titles_url, unmanic.settings[2]!.titles_url === ""]).toEqual(["", false])
    const back = instead("/plugins/flow/types", () => { throw new Error("down") })
    expect(await mod.tryAudioRuleUpdate()).toBe("unread")
    expect(note()).toMatchObject({ reason: "off", since: asked.at })
    back()
    expect(await mod.tryAudioRuleUpdate()).toBe("off")
    expect([unmanic.settings[2]!.titles_url, existsSync(stateFile("audio-rule-update.json"))]).toEqual(["", false])
  })

  it("turns the rule off also when it can't keep a record of the request", async () => {
    await set()
    rmSync(stateFile("audio-rule-asked.json"))
    mkdirSync(stateFile("audio-rule-asked.json"))
    expect(await set({ enabled: false })).toMatchObject({ result: "applied", after: [{ rule: "off" }, { rule: "off" }] })
  })

  it("queues nothing from the shelf while the rule is being changed, and doesn't undo an off", async () => {
    await set()
    unmanic.wants.add("/library/movies/Film One/Film One.mkv")
    const fix = () => mod.mediaAudioRule({ action: "fix_shelf", count: 1, dry_run: false, owner_words: OWNER })
    const undo = instead("/plugins/settings/update", (real) => { undo(); writeFileSync(stateFile("audio-rule-asked.json"), JSON.stringify({ id: "later", enabled: false, done: true })); return real() })
    expect(await fix()).toMatchObject({ files: [] })
    expect(unmanic.settings[1]).toMatchObject({ titles_url: "", shelf_file: "" })
    await set()
    writeFileSync(stateFile("audio-rule.lock"), "another")
    expect(await fix()).toMatchObject({ files: [], not_queued: expect.arrayContaining([{ file: "Film One/Film One.mkv", says: expect.stringContaining("being changed right now") }]) })
    expect(unmanic.queued).toEqual([])
  }, 20_000)

  it("gives a library's order back to the household once its step has moved", async () => {
    await set()
    unmanic.version = "1.older"
    for (const id of [1, 2]) unmanic.flow[id]!["worker.process"] = ["encoder", "reorder", RULE]
    let saves = 0
    const undo = instead("/plugins/flow/save", (real) => { if (++saves > 1) throw new Error("reset"); return real() })
    expect(await mod.updateAudioRule()).toBe("failed")
    undo()
    expect(Object.keys(note().flows)).toEqual(["2"])
    unmanic.flow[1]!["worker.process"] = ["reorder", "encoder", RULE]
    expect(await mod.updateAudioRule()).toBe("updated")
    expect([unmanic.flow[1]!["worker.process"], unmanic.flow[2]!["worker.process"]]).toEqual([["reorder", "encoder", RULE], [RULE, "encoder", "reorder"]])
  })

  it("never calls the rule off when Unmanic doesn't show its settings", async () => {
    await set()
    const undo = instead("/plugins/info", () => ({ settings: [] }))
    expect((await mod.mediaAudioRule({})).libraries[0]).toMatchObject({ rule: expect.stringContaining("can't tell") })
    expect(await set({ enabled: false })).toMatchObject({ result: "failed", error: "unmanic_rule_unread" })
    expect(await mod.mediaAudioRule({ action: "fix_shelf" })).toMatchObject({ result: "failed" })
    undo()
    expect(await mod.updateAudioRule()).toBe("off")
  })

  it("checks keys once after a start, so two servers with different ones don't undo each other for ever", async () => {
    await set()
    unmanic.settings[1]!.titles_api_key = "old"
    expect(await mod.updateAudioRule()).toBe("updated")
    unmanic.settings[1]!.titles_api_key = "another server's"
    expect(await mod.updateAudioRule()).toBe("current")
    expect(unmanic.settings[1]!.titles_api_key).toBe("another server's")
    unmanic.version = "1.older"
    expect(await mod.updateAudioRule()).toBe("updated")
  })

  it("keeps an order the household chose after an update that never got to the steps", async () => {
    await set()
    unmanic.version = "1.older"
    unmanic.flow[1]!["worker.process"] = ["encoder", "reorder", RULE]
    const undo = instead("/plugins/settings/update", () => { throw new Error("reset") })
    expect(await mod.updateAudioRule()).toBe("failed")
    undo()
    unmanic.flow[1]!["worker.process"] = ["reorder", "encoder", RULE]
    expect(await mod.updateAudioRule()).toBe("updated")
    expect(unmanic.flow[1]!["worker.process"]).toEqual([RULE, "reorder", "encoder"])
  })

  it("never takes an Unmanic it can't read for a rule that is off", async () => {
    // In a home that never had the rule, there's nothing to say about it.
    let undo = instead("/plugins/flow/types", () => { throw new Error("down") })
    expect(await mod.tryAudioRuleUpdate()).toBe("unread")
    expect(existsSync(stateFile("audio-rule-update.json"))).toBe(false)
    undo()
    await set()
    // Set by a release that kept no other record of it than the audit file.
    rmSync(stateFile("audio-rule-asked.json"))
    unmanic.version = "1.older"
    undo = instead("/plugins/info", () => ({ settings: [] }))
    expect(await mod.tryAudioRuleUpdate()).toBe("unread")
    expect(note()).toMatchObject({ reason: "unread" })
    undo()
    undo = instead("/plugins/flow", (real) => ({ results: (real() as any).results.filter((p: any) => p.plugin_id !== RULE) }))
    expect(await mod.tryAudioRuleUpdate()).toBe("unread")
    undo()
    expect(await mod.tryAudioRuleUpdate()).toBe("updated")
    expect(existsSync(stateFile("audio-rule-update.json"))).toBe(false)
  })

  it("lets one process at a time change the rule, and takes over from one that died", async () => {
    await set()
    unmanic.version = "1.older"
    const lock = stateFile("audio-rule.lock")
    writeFileSync(lock, "1")
    expect(await mod.updateAudioRule()).toBe("elsewhere")
    expect(unmanic.version).toBe("1.older")
    const old = new Date(Date.now() - 3_600_000)
    utimesSync(lock, old, old)
    expect(await mod.updateAudioRule()).toBe("updated")
  })

  it("counts the shelf and names the foreign titles it leaves alone", async () => {
    // Radarr says English for these too: TMDB says Tagalog, doesn't answer, or doesn't know.
    films.push(film(6, "Film Six", "tgl/eng"), film(10, "Film Ten", "spa/eng"), film(11, "Film Eleven", "spa/eng"))
    const out = await mod.mediaAudioRule({})
    expect(out.shelf).toMatchObject({ start_in_another_language: { films: 2, episodes: 1 }, have_other_dubs: { films: 3, episodes: 1 } })
    expect(out.left_alone).toMatchObject({ count: { films: 5, episodes: 0 }, titles: ["Film Three (Japanese)", "Film Nine (unknown)", "Film Six (unclear, TMDB says tl)", "Film Ten (unclear, TMDB says no answer)", "Film Eleven (unclear, TMDB says nothing)"] })
    films.splice(-3)
  })

  it("says what the rule makes of one title's files", async () => {
    expect((await mod.mediaAudioRule({ kind: "movie", service_id: 1 })).files).toEqual([{ file: "Film One/Film One.mkv", made_in: "English", audio_when_last_scanned: ["ita", "eng"], unmanic_runs: [{ finished: "today", worked: true }] }])
    await set()
    unmanic.wants.add("/library/tv/Show/Season 1/e1.mkv")
    expect((await mod.mediaAudioRule({ kind: "series", service_id: 1 })).files).toMatchObject([{ rule_says_now: "Audio: keep eng; remove ita; foreign subtitles to quieten: 0" }, { rule_says_now: "Audio: nothing to change", audio_when_last_scanned: [""] }])
    expect(await mod.mediaAudioRule({ kind: "book", service_id: 1 })).toMatchObject({ result: "invalid_kind" })
  })

  it("fixes the shelf a few at a time: English titles that start wrong first, nothing being played", async () => {
    expect(await mod.mediaAudioRule({ action: "fix_shelf" })).toMatchObject({ result: "rule_off" })
    await set()
    for (const path of ["/library/movies/Film One/Film One.mkv", "/library/movies/Film Two/Film Two.mkv", "/library/movies/Film Three/Film Three.mkv", "/library/movies/Film Eight/Film Eight.mkv"]) unmanic.wants.add(path)
    expect(await mod.mediaAudioRule({ action: "fix_shelf", count: 1 })).toMatchObject({ result: "would_queue", files: [{ file: "Film One/Film One.mkv" }], already_right: 1, not_looked_at: 2 })
    expect([unmanic.queued, commands, unmanic.noted]).toEqual([[], [], []])
    expect(await mod.mediaAudioRule({ action: "fix_shelf", dry_run: false })).toMatchObject({ result: "owner_words_required" })
    const out = await mod.mediaAudioRule({ action: "fix_shelf", dry_run: false, owner_words: OWNER })
    expect(out).toMatchObject({ result: "queued", skipped_playing: ["Film Eight/Film Eight.mkv"], already_right: 1, not_looked_at: 0 })
    expect(unmanic.queued).toEqual([{ path: "/library/movies/Film One/Film One.mkv", library_id: 1 }, { path: "/library/movies/Film Two/Film Two.mkv", library_id: 1 }])
    // Each was noted as coming for its audio alone, and the note taken away again.
    expect(unmanic.noted).toEqual(["/library/movies/Film One/Film One.mkv", "/library/movies/Film Two/Film Two.mkv"])
    expect(unmanic.settings[1]!.shelf_file).toBe("")
    // The episode was fixed since Sonarr's last scan, and Unmanic can't tell Sonarr itself.
    expect(commands).toEqual([{ name: "RescanSeries", seriesId: 1 }])
    unmanic.wants.clear()
    sessions = []
    await mod.mediaAudioRule({ action: "fix_shelf", dry_run: false, owner_words: OWNER })
    expect(commands).toContainEqual({ name: "RescanMovie", movieId: 8 })
    expect(unmanic.queued).toHaveLength(2)
  })

  it("doesn't call a file right when Unmanic gave up on it or the plugin left it alone, and goes on to the next", async () => {
    films.find((f) => f.id === 9)!.originalLanguage = ENGLISH
    await set()
    unmanic.blacklisted.add("/library/movies/Film One/Film One.mkv")
    unmanic.wants.add("/library/movies/Film Two/Film Two.mkv")
    expect(await mod.mediaAudioRule({ action: "fix_shelf", count: 1 })).toMatchObject({ files: [{ file: "Film Two/Film Two.mkv" }], failed_before: ["Film One/Film One.mkv"], left_alone: [{ file: "Film Nine/Film Nine.mkv", says: "Audio: left alone, an earlier try didn't pass the checks" }], already_right: 1 })
    expect((await mod.mediaAudioRule({ kind: "movie", service_id: 1 })).files[0].rule_says_now).toBe("Unmanic failed on this file before and won't try it again")
    films.find((f) => f.id === 9)!.originalLanguage = null
  })

  it("knows only its three actions", async () => {
    expect(await mod.mediaAudioRule({ action: "strip" })).toMatchObject({ result: "invalid_action" })
  })
})

// The plugin itself, run by Python with a stand-in for Unmanic's settings class and an ffprobe that prints a prepared answer.
describe("the audio plugin", () => {
  const audio = (index: number, language?: string, more: object = {}) => ({ index, codec_type: "audio", tags: { ...(language ? { language } : {}), ...(more as any).tags }, disposition: (more as any).disposition ?? {} })
  const subtitle = (index: number, language: string, disposition: object) => ({ index, codec_type: "subtitle", tags: { language }, disposition })
  const chosen = { disposition: { default: 1 } }
  let run: (code: string) => any

  beforeEach(async () => {
    vi.resetModules()
    const { AUDIO_RULE_PLUGIN } = await import("../../../deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs") as any
    const dir = mkdtempSync(join(tmpdir(), "audio-plugin-"))
    mkdirSync(join(dir, "unmanic/libs/unplugins"), { recursive: true })
    writeFileSync(join(dir, "unmanic/libs/unplugins/settings.py"), "class PluginSettings:\n    def __init__(self, library_id=None): pass\n    def get_setting(self, key): return self.settings[key]\n    def get_profile_directory(self): return '.'\n")
    writeFileSync(join(dir, "unmanic/libs/unplugins/__init__.py"), `reorder = {"Search String": "eng", "use_radarr": False, "use_sonarr": False}
class PluginExecutor:
    def get_plugin_settings(self, plugin_id, library_id=None): return reorder, {}
`)
    // Unmanic's own way to run its steps. "others" is what each step after this plugin answers: True, False or nothing.
    writeFileSync(join(dir, "unmanic/libs/plugins.py"), `others = []
reorders = False
movers = ["household_audio_rule", "reject_files_larger_than_original"]
size_step = lambda data: True
class PluginsHandler:
    def get_enabled_plugin_modules_by_type(self, step, library_id=None):
        if step == "postprocessor.file_move": return [{"plugin_id": i} for i in movers]
        if step == "worker.process": return [{"plugin_id": "reorder_audio_streams_by_language"}] if reorders else []
        assert step == "library_management.file_test"
        return [{"plugin_id": "household_audio_rule"}] + [{"plugin_id": i} for i in range(len(others))] + ([{"plugin_id": "reorder_audio_streams_by_language"}] if reorders else [])
    def exec_plugin_runner(self, data, plugin_id, step):
        if step == "postprocessor.file_move":
            assert plugin_id == "reject_files_larger_than_original"
            return size_step(data)
        assert plugin_id != "household_audio_rule"
        data["add_file_to_pending_tasks"] = True if plugin_id == "reorder_audio_streams_by_language" else others[plugin_id]
        return True
`)
    writeFileSync(join(dir, "rule.py"), AUDIO_RULE_PLUGIN)
    run = (code) => JSON.parse(execFileSync("python3", ["-c", `import json, os, rule, unmanic.libs.plugins as steps\nimport unmanic.libs.unplugins; steps.unplugins = unmanic.libs.unplugins\n${code}`], { cwd: dir, encoding: "utf8" }))
  })
  const plan = (...streams: unknown[]) => run(`found = rule.plan(json.loads(r'''${JSON.stringify(streams)}'''))\nprint(json.dumps(found and {k: [s["index"] for s in v] for k, v in found.items()}))`)

  it("puts English first, drops the other dubs and keeps untagged tracks", () => {
    expect(plan(audio(1, "ita", chosen), audio(2, "eng"), audio(3), audio(4, "und"))).toEqual({ keep: [2, 3, 4], drop: [1], quiet: [] })
    expect(plan(audio(1, "en-US", chosen), audio(2, "spa"))).toEqual({ keep: [1], drop: [2], quiet: [] })
  })
  it("never starts in a commentary or a described track", () => {
    expect(plan(audio(1, "eng", { ...chosen, tags: { title: "Commentary" } }), audio(2, "eng", { disposition: { visual_impaired: 1 } }), audio(3, "eng"))).toEqual({ keep: [3, 1, 2], drop: [], quiet: [] })
  })
  it("leaves a file alone when it is right already or has no English to start in", () => {
    expect(plan(audio(1, "eng"), audio(2))).toBeNull()
    expect(plan(audio(1, "ita", chosen), audio(2, "fre"))).toBeNull()
    expect(plan(audio(1, "ita"), audio(2, "eng", { tags: { title: "Director's commentary" } }))).toBeNull()
    expect(plan(audio(1), audio(2))).toBeNull()
    // Commentaries that don't say so, and a tag that isn't a language code.
    expect(plan(audio(1, "ita"), audio(2, "eng", { tags: { title: "Director Jo Sample and cast" } }))).toBeNull()
    expect(plan(audio(1, "eng", chosen), audio(2, "English"), audio(3, "original"))).toBeNull()
  })
  it("quietens a foreign subtitle that would come up by itself, never an English one", () => {
    expect(plan(audio(1, "eng"), subtitle(2, "ita", { default: 1, forced: 1 }), subtitle(3, "eng", { forced: 1 }), subtitle(4, "fre", {}))).toEqual({ keep: [1], drop: [], quiet: [2] })
  })

  const setUp = (titles: unknown) => `
import io, urllib.request
asked = []
def urlopen(request, timeout):
    asked.append(request.full_url)
    if "127.0.0.1" in request.full_url and DOWN: raise OSError("refused")
    if "seerr" in request.full_url:
        if TMDB is None: raise OSError("timeout")
        return io.BytesIO(json.dumps({"originalLanguage": TMDB}).encode())
    return io.BytesIO(json.dumps(json.loads(r'''${JSON.stringify(titles)}''')).encode())
DOWN = False
TMDB = "en"
rule.urllib.request.urlopen = urlopen
rule.Settings.settings = {"titles_url": "http://127.0.0.1:7878/api/v3/movie", "titles_api_key": "k", "tmdb_url": "http://seerr/api/v1/movie/", "tmdb_api_key": "s", "shelf_file": ""}
routes = open
for name in ("l/Film One/a.mkv", "l/Film Two/a.mkv"):
    os.makedirs(os.path.dirname(name), exist_ok=True)
    routes(name, "w").close()
rule.open = lambda path, *mode: io.StringIO("Iface Destination Gateway\\neth0 00000000 010011AC\\n") if path == "/proc/net/route" else routes(path, *mode)
streams = json.loads(r'''${JSON.stringify([{ index: 0, codec_type: "video", tags: {} }, audio(1, "ita", chosen), audio(2, "eng"), subtitle(3, "ita", { forced: 1 })])}''')
fixed = json.loads(r'''${JSON.stringify([{ index: 0, codec_type: "video", tags: {} }, audio(1, "eng", chosen), subtitle(2, "ita", {})])}''')
rule.probe = lambda path: {"streams": fixed if "fixed" in path else streams, "format": {"duration": "60.0"}}
def message(path):
    data = {"path": path, "library_id": 1, "issues": []}
    rule.on_library_management_file_test(data)
    return [data.get("add_file_to_pending_tasks"), [i["message"] for i in data["issues"]]]
`
  const oneFilm = [{ path: "/media/Film One", tmdbId: 7, originalLanguage: ENGLISH }, { path: "/media/Film Two", originalLanguage: { name: "Italian" } }]

  it("asks where a title was made, through the container's gateway when its own address doesn't answer", () => {
    expect(run(`${setUp(oneFilm)}
DOWN = True
print(json.dumps([rule.made_in("/library/movies/Film One/a.mkv", 1), rule.made_in("/library/movies/Film Two/a.mkv", 1), rule.made_in("/library/movies/Elsewhere/a.mkv", 1), asked[1], asked[2]]))`)).toEqual(["English", "Italian", null, "http://172.17.0.1:7878/api/v3/movie", "http://seerr/api/v1/movie/7"])
    // Two folders of one name that disagree, and an entry with no folder at all.
    expect(run(`${setUp([...oneFilm, { path: "/media/b/Film One", originalLanguage: { name: "Dutch" } }, { originalLanguage: { name: "Dutch" } }])}
print(json.dumps([rule.made_in("/library/movies/Film One/a.mkv", 1), rule.made_in("/library/movies/Film Two/a.mkv", 1)]))`)).toEqual([null, "Italian"])
  })

  it("queues only a title made in English, and says why it leaves another alone", () => {
    expect(run(`${setUp(oneFilm)}
out = [message(path) for path in ("l/Film One/a.mkv", "l/Film Two/a.mkv", "l/Film One/a.avi")]
for TMDB in ("tl", None):
    out.append(message("l/Film One/a.mkv"))
rule.ask = lambda url, key: [{"path": "/x/Film One", "tmdbId": 0, "originalLanguage": {"name": "English"}}]
out.append(message("l/Film One/a.mkv"))
print(json.dumps(out))`)).toEqual([[true, ["Audio: keep eng; remove ita; foreign subtitles to quieten: 1"]], [null, ["Audio: left alone, original language Italian"]], [null, []],
      // Sonarr and Radarr say English when they don't know.
      [null, ["Audio: left alone, original language unclear, TMDB says tl"]], [null, ["Audio: left alone, original language not known, a service didn't answer"]],
      [null, ["Audio: left alone, original language unclear, not on TMDB"]]])
  })

  // What each way of handing the fixed file back does to the shelf file.
  const move = (between: string, first = "") => run(`${setUp(oneFilm)}
os.makedirs("shelf/Film One", exist_ok=True) # and no cache folder: Unmanic makes it only once a step has run
source, cache = "shelf/Film One/a.mkv", "cache/a-WORKING.mkv"
routes(source, "w").write("original")
message(source)
${first}
data = {"original_file_path": source, "file_in": source, "file_out": cache, "library_id": 1}
rule.on_worker_process(data)
routes(data["file_out"], "w").write("a longer fixed file")
${between}
moved = {"file_in": data["file_out"], "source_data": {"abspath": source}, "library_id": 1, "remove_source_file": True, "run_default_file_copy": True, "copy_file": False}
rule.on_postprocessor_file_movement(moved)
again = message(source)
print(json.dumps([data["exec_command"], data["file_out"], moved, os.path.getsize(data["file_out"]), again]))`)

  it("copies every kept stream, hides its result from the encoder, and puts it back over the original itself", () => {
    const [command, out, moved, left] = move("")
    expect(command.join(" ")).toBe("ffmpeg -hide_banner -nostdin -y -i shelf/Film One/a.mkv -map 0:V? -map 0:2 -map 0:s? -map 0:t? -c copy -strict -2 -max_muxing_queue_size 4096 -disposition:a:0 +default -disposition:s:0 -default-forced -default_mode passthrough -f matroska cache/a-WORKING.mkv-audio")
    expect(out).toBe("cache/a-WORKING.mkv-audio")
    expect(moved).toMatchObject({ copy_file: true, file_in: "cache/fixed.mkv", file_out: "shelf/Film One/a.mkv", run_default_file_copy: false, remove_source_file: false })
    // One byte, so the step that compares sizes neither undoes the fix nor marks the file.
    expect(left).toBe(1)
  })
  it.each([
    ["the shelf file was replaced meanwhile", `routes(source, "w").write("a new download")`],
    ["the result still starts in Italian", "fixed = streams"],
    ["the result lost a subtitle", "fixed = fixed[:2]"],
    ["the result lost a track that was meant to stay", "streams.append({**streams[1], 'index': 4, 'tags': {}})"],
    ["the result holds another recording", "fixed[1]['channels'] = 1"],
    ["the result lost its cover", "streams.append({'index': 4, 'codec_type': 'video', 'disposition': {'attached_pic': 1}}); fixed.append({'index': 4, 'codec_type': 'video'})"],
    ["the result can't be measured", "rule.probe = lambda path: {'streams': fixed if 'fixed' in path else streams, 'format': {} if 'fixed' in path else {'duration': '60'}}"],
    ["the result is shorter", "rule.probe = lambda path: {'streams': fixed if 'fixed' in path else streams, 'format': {'duration': '30' if 'fixed' in path else '60'}}"],
  ])("changes nothing when %s, and tries that same file only once", (why, between) => {
    const [, , moved, , again] = move(between)
    expect(moved).toMatchObject({ copy_file: false, run_default_file_copy: false, remove_source_file: false })
    expect(again).toEqual(/replaced/u.test(why) ? [true, ["Audio: keep eng; remove ita; foreign subtitles to quieten: 1"]] : [null, ["Audio: left alone, an earlier try didn't pass the checks"]])
  })
  it("accepts a shorter file when the dub that went was the long one", () => {
    const [, , moved] = move(`streams[1]["tags"]["DURATION"] = "00:01:10.000000000"; streams[2]["duration"] = "60"
rule.probe = lambda path: {"streams": fixed if "fixed" in path else streams, "format": {"duration": "60" if "fixed" in path else "70"}}`)
    expect(moved.copy_file).toBe(true)
  })
  it("looks at the file's age before its tracks, so a file swapped in between doesn't get the old one's plan", () => {
    expect(move("", `look = rule.probe
def probe(path):
    found = look(path)
    if path.startswith("shelf"): routes(path, "a").write("swapped")
    return found
rule.probe = probe`)[2].copy_file).toBe(false)
  })
  it.each([
    ["nobody can say where it was made", "TMDB = None"],
    ["the rule was turned off", "rule.Settings.settings['titles_url'] = ''"],
    ["another file with nothing to fix took its place", "kept = streams; streams = fixed"],
  ])("hands on a whole copy of a file it queued when %s, so the picture isn't re-encoded instead", (_why, first) => {
    const [command, out, moved, , again] = move("TMDB = 'en'; rule.Settings.settings['titles_url'] = 'http://radarr'; streams = globals().get('kept', streams)", first)
    expect(command).toEqual(["cp", "shelf/Film One/a.mkv", "cache/a-WORKING.mkv-audio"])
    expect(out).toBe("cache/a-WORKING.mkv-audio")
    expect(moved).toMatchObject({ copy_file: false, run_default_file_copy: false, remove_source_file: false })
    expect(again[0]).toBe(true)
  })
  // A file that came for Unmanic's own work, such as a re-encode: "cached" is what that work made of it.
  const reencode = (first = "", cachedName = "cache/a.mkv") => run(`${setUp(oneFilm)}
source, cached = "l/Film One/a.mkv", "${cachedName}"
os.makedirs("cache", exist_ok=True)
routes(source, "w").write("the film as it came, which is bigger")
routes(cached, "w").write("the re-encoded film")
steps.others = [None, True, False]
made = []
def ffmpeg(command, check):
    made.append(command)
    routes(command[-1], "w").write("re-encoded, audio fixed")
rule.subprocess.run = ffmpeg
${first}
queued = message(source)[0]
data = {"original_file_path": source, "file_in": source, "file_out": "cache/a-WORKING.mkv", "library_id": 1}
rule.on_worker_process(data)
moved = {"file_in": cached, "file_out": "l/Film One/a.mkv", "source_data": {"abspath": source}, "library_id": 1, "remove_source_file": False, "run_default_file_copy": True, "copy_file": False}
rule.on_postprocessor_file_movement(moved)
print(json.dumps([queued, data.get("exec_command"), made, moved, routes(cached).read()]))`)

  it("leaves a film that is due a re-encode to the encoder, then fixes the audio of what the encoder made", () => {
    const [queued, step, made, moved, left] = reencode()
    expect([queued, step]).toEqual([true, null])
    expect(made).toHaveLength(1)
    expect(made[0].join(" ")).toBe("ffmpeg -v error -hide_banner -nostdin -y -i cache/a.mkv -map 0:V? -map 0:2 -map 0:s? -map 0:t? -c copy -strict -2 -max_muxing_queue_size 4096 -disposition:a:0 +default -disposition:s:0 -default-forced -default_mode passthrough -f matroska cache/fixed.mkv")
    expect(moved).toMatchObject({ copy_file: true, file_in: "cache/fixed.mkv", file_out: "l/Film One/a.mkv", run_default_file_copy: false, remove_source_file: false })
    expect(left).toBe("x")
  })
  it("quietens a foreign subtitle that only the encoder marked", () => {
    // On the shelf there is nothing to fix; the encoder's result has the Italian subtitle on.
    const [queued, step, made, moved] = reencode(`before, encoded = [streams[0], streams[2], {**streams[3], "disposition": {}}], [streams[0], streams[2], {**streams[3], "disposition": {"default": 1}}]
rule.probe = lambda path: {"streams": before if path == source else fixed if "fixed" in path else encoded, "format": {"duration": "60"}}`)
    expect([queued, step]).toEqual([null, null])
    expect(made[0].join(" ")).toContain("-map 0:2 -map 0:s? -map 0:t? -c copy -strict -2 -max_muxing_queue_size 4096 -disposition:a:0 +default -disposition:s:0 -default-forced")
    expect(moved.copy_file).toBe(true)
  })
  it.each([
    ["the title was made in Italy", `rule.ask = lambda url, key: [{"path": "/x/Film One", "originalLanguage": {"name": "Italian"}}]`],
    ["nobody can say where it was made", "TMDB = None"],
    ["the rule is off", "rule.Settings.settings['titles_url'] = ''"],
    ["the re-encode needs nothing", "streams = fixed"],
    ["the fix fails its checks", "fixed = fixed[:2]"],
    ["ffmpeg fails", `def ffmpeg(command, check): raise rule.subprocess.CalledProcessError(1, command)
rule.subprocess.run = ffmpeg`],
  ])("hands on Unmanic's own result untouched when %s", (_why, first) => {
    const [, step, , moved, left] = reencode(first)
    expect(step).toBeNull()
    expect(moved).toMatchObject({ copy_file: false, run_default_file_copy: true, file_in: "cache/a.mkv" })
    expect(left).toBe("the re-encoded film")
  })
  // An Italian film as it came, and as Unmanic's reorder step and encoder leave it.
  const italian = `steps.reorders = True
rule.ask = lambda url, key: [{"path": "/x/Film One", "originalLanguage": {"name": "Italian"}}]
picture, ita, eng = streams[0], {**streams[1], "disposition": {}}, streams[2]
sign, full = streams[3], {**streams[3], "index": 4, "tags": {"language": "eng"}, "disposition": {}}
on = {"disposition": {"default": 1}}
came = [picture, ita, eng, sign, full]
encoded = [picture, {**eng, **on, "index": 1}, {**ita, "index": 2}, {**sign, "disposition": {"default": 1, "forced": 1}}, full]
right = [picture, {**ita, **on}, eng, sign, full]
rule.probe = lambda path: {"streams": came if path == source else right if "fixed" in path else encoded, "format": {"duration": "60"}}`
  it("gives a foreign film its own order back, and switches off a subtitle that wasn't on when it came", () => {
    const [, step, made, moved] = reencode(italian)
    expect(step).toBeNull()
    expect(made[0].join(" ")).toContain("-map 0:V? -map 0:2 -map 0:1 -map 0:s? -map 0:t? -c copy -strict -2 -max_muxing_queue_size 4096 -disposition:a:0 +default -disposition:a:1 -default -disposition:s:0 -default -default_mode passthrough")
    expect(moved).toMatchObject({ copy_file: true, file_in: "cache/fixed.mkv", run_default_file_copy: false })
    // The same for one whose language Radarr and TMDB don't agree on.
    expect(reencode(`${italian}\nrule.made_in = lambda path, library: "unclear, TMDB says tl"`)[3].copy_file).toBe(true)
  })
  it("starts a foreign film in the track it started in, also when that wasn't its first", () => {
    const [, , made] = reencode(`${italian}\ncame = [picture, eng, {**ita, **on}, sign, full]\nencoded = [picture, {**eng, **on}, ita, sign, full]\nright = came`)
    expect(made[0].join(" ")).toContain("-map 0:2 -map 0:1 -map 0:s? -map 0:t? -c copy -strict -2 -max_muxing_queue_size 4096 -disposition:a:0 -default -disposition:a:1 +default -default_mode")
  })
  it("switches off a foreign subtitle the encoder marked on an English film with no English tag", () => {
    const [, , made, moved] = reencode(`${italian}\nrule.made_in = lambda path, library: "English"\nplain = {**ita, "tags": {}}\ncame, encoded, right = [picture, plain, full], [picture, plain, {**full, **on}], [picture, plain, full]`)
    expect(made[0].join(" ")).toContain("-disposition:s:0 -default -default_mode")
    expect(moved.copy_file).toBe(true)
  })
  it.each([
    ["it came out as it came", "encoded = came"],
    ["two of its tracks can't be told apart", "came = [picture, ita, {**ita, 'index': 5, 'tags': {'language': 'ita', 'title': 'Sound engineer'}}, eng]\nencoded = [picture, eng, ita, {**ita, 'index': 5}]"],
    ["the reorder step follows the original language", "came = [picture, {**eng, **on}, ita, full]\nencoded = [picture, {**ita, **on}, eng, full]"],
    ["a track was added", "encoded = encoded[:3] + [{**eng, 'index': 5}]"],
    ["a track changed language", "encoded = encoded[:3]\nencoded[2] = {**ita, 'tags': {'language': 'fre'}}"],
    ["the result is still in the wrong order", "right = encoded"],
    ["nobody can say where it was made", "def nobody(path, library): raise rule.NoAnswer(path)\nrule.made_in = nobody"],
  ])("leaves a foreign film as Unmanic made it when %s", (_why, first) => {
    expect(reencode(`${italian}\n${first}`)[3]).toMatchObject({ copy_file: false, run_default_file_copy: true })
  })
  it("doesn't let the reorder step alone take a foreign film, which it would do at every scan", () => {
    const foreign = `rule.ask = lambda url, key: [{"path": "/x/Film One", "originalLanguage": {"name": "Italian"}}]\nsteps.reorders = True`
    expect(reencode(`${foreign}\nsteps.others = [None]`)[0]).toBe(false)
    expect(reencode(foreign)[0]).toBeNull() // the encoder wants it too
    expect(reencode("steps.reorders = True")[0]).toBe(true)
  })
  it("tells tracks in one language apart by title, because the reorder step also looks for eng in titles", () => {
    const [, , made, moved] = reencode(`${italian}
titled = lambda track, index, title: {**track, "index": index, "tags": {**track["tags"], "title": title}}
main, talk = titled(ita, 1, "Main"), titled(ita, 3, "Commentary by the sound engineer")
came, encoded = [picture, {**main, **on}, eng, talk], [picture, {**eng, "index": 1, **on}, {**talk, "index": 2}, {**main, "index": 3}]
right = came`)
    expect(made[0].join(" ")).toContain("-map 0:3 -map 0:1 -map 0:2 -map 0:s?")
    expect(moved.copy_file).toBe(true)
  })
  it("gives untagged tracks their order back by title", () => {
    const [, , made] = reencode(`${italian}
named = lambda index, title, **more: {**ita, "index": index, "tags": {"title": title}, **more}
came, encoded = [picture, named(1, "Italian", **on), named(2, "English")], [picture, named(1, "English", **on), named(2, "Italian")]
right = came`)
    expect(made[0].join(" ")).toContain("-map 0:2 -map 0:1 -map 0:s?")
  })
  it("only switches the subtitle off where the reorder step follows the original language", () => {
    const [, , made] = reencode(`${italian}\ncame, right = [picture, eng, ita, sign, full], [picture, {**ita, **on}, eng, sign, full]\nencoded = [picture, {**ita, **on, "index": 1}, {**eng, "index": 2}, {**sign, **on}, full]`)
    expect(made[0].join(" ")).toContain("-map 0:1 -map 0:2 -map 0:s? -map 0:t? -c copy -strict -2 -max_muxing_queue_size 4096 -disposition:a:0 +default -disposition:a:1 -default -disposition:s:0 -default -default_mode")
  })
  it("doesn't let the reorder step alone take a file whose only English is a commentary", () => {
    const commentary = `steps.reorders, steps.others = True, [None]\nstreams = [streams[0], streams[1], {**streams[2], "tags": {"language": "eng", "title": "Commentary"}}]\nrule.probe = lambda path: {"streams": streams, "format": {"duration": "60"}}`
    expect(reencode(commentary)[0]).toBe(false)
    expect(reencode(`${commentary}\nsteps.others = [True]`)[0]).toBeNull()
    expect(reencode(`${commentary}\nsteps.unplugins.reorder["Search String"] = "ita"`)[0]).toBeNull()
    expect(reencode(`${commentary}\ndef nobody(path, library): raise rule.NoAnswer(path)\nrule.made_in = nobody`)[0]).toBeNull()
  })
  it("puts an English film that came out starting in its commentary back in its main track", () => {
    const [, , made] = reencode(`${italian}\nrule.made_in = lambda path, library: "English"\ntalk = {**eng, "tags": {"language": "eng", "title": "Commentary"}}\ncame = right = [picture, {**ita, **on}, talk]\nencoded = [picture, {**talk, **on, "index": 1}, {**ita, "index": 2}]`)
    expect(made[0].join(" ")).toContain("-map 0:2 -map 0:1 -map 0:s?")
  })
  it("lets the reorder step start an English film in a track only its title calls English", () => {
    const untagged = `${italian}\nrule.made_in = lambda path, library: "English"\nnamed = lambda index, title, **more: {**ita, "index": index, "tags": {"title": title}, **more}\ncame, encoded = [picture, named(1, "Italian", **on), named(2, "English")], [picture, named(1, "English", **on), named(2, "Italian")]\nsteps.others = [None]`
    const [queued, , made, moved] = reencode(untagged)
    expect([queued, made, moved.copy_file]).toEqual([null, [], false])
    expect(reencode(`${untagged}\nrule.made_in = lambda path, library: "Italian"`)[0]).toBe(false)
  })
  it("gives a foreign film its order back when an mp4 lost the titles, or a subtitle", () => {
    const [, , made] = reencode(`${italian}\nmain, talk = [{**ita, "index": n, "tags": {"language": "ita", "title": t}} for n, t in ((1, "Main"), (5, "Commento"))]\ncame = [picture, main, eng, talk, sign, full]\nencoded = [picture, {**eng, **on, "index": 1}, {**ita, "index": 2}, {**ita, "index": 3}, {**sign, "index": 4}]\nright = [picture, {**ita, **on}, eng, ita, sign]`)
    expect(made[0].join(" ")).toContain("-map 0:2 -map 0:1 -map 0:3 -map 0:s? -map 0:t? -c copy -strict -2 -max_muxing_queue_size 4096 -disposition:a:0 +default -disposition:a:1 -default -disposition:a:2 -default+comment -metadata:s:a:0 title=Main -metadata:s:a:2 title=Commento -default_mode")
  })
  it("puts an English film back in its untagged main track when a title with eng in it went first", () => {
    const [, , made] = reencode(`${italian}\nrule.made_in = lambda path, library: "English"\nplain, ben = {**ita, "tags": {}}, {**eng, "tags": {"language": "ben", "title": "Bengali"}}\ncame = right = [picture, {**plain, **on}, ben]\nencoded = [picture, {**ben, **on, "index": 1}, {**plain, "index": 2}]`)
    expect(made[0].join(" ")).toContain("-map 0:2 -map 0:1 -map 0:s?")
  })
  it("still lets a reorder step that looks up languages choose between two foreign tracks", () => {
    const three = `${italian}\nsteps.others = [None]\ncame = [picture, {**ita, "tags": {"language": "fre"}}, {**ita, "index": 5}, eng]`
    expect(reencode(three)[0]).toBe(false)
    expect(reencode(`${three}\nsteps.unplugins.reorder["use_radarr"] = True`)[0]).toBeNull()
  })
  // An mkv whose only English track is a commentary, turned into an mp4, which hides the titles.
  const hidden = `${italian}\nrule.made_in = lambda path, library: "English"\ntalk = {**eng, "tags": {"language": "eng", "title": "Commentary"}}\ncame = right = [picture, {**ita, **on}, talk]\nencoded = [picture, {**eng, **on, "index": 1}, {**ita, "index": 2}]`
  it("never keeps only the commentary when an mp4 hides which track that is", () => {
    const [, , made, moved] = reencode(hidden, "cache/a.mp4")
    expect(made[0].join(" ")).toContain("-map 0:2 -map 0:1 -map 0:s?")
    expect(made[0].join(" ")).toContain("-metadata:s:a:1 title=Commentary")
    expect(moved.copy_file).toBe(true)
    // Not certain which is which: the film stays as it came, unless another step may have taken the commentary itself out.
    const unsure = (tracks: string) => reencode(`${hidden}\nencoded = ${tracks}`, "cache/a.mp4")
    expect(unsure('encoded + [{**eng, "index": 5}]')[3]).toMatchObject({ copy_file: false, run_default_file_copy: false, remove_source_file: false })
    expect(unsure("[picture, {**eng, **on}]\ncame = [came[0], came[1], {**ita, 'index': 5, 'tags': {'language': 'fre'}}, talk]")[3]).toMatchObject({ copy_file: false, run_default_file_copy: false })
    expect(unsure("[picture, {**eng, **on}, ita]\ncame = [came[0], came[1], talk, {**talk, 'index': 5}]")[3]).toMatchObject({ copy_file: false, run_default_file_copy: false })
    expect(unsure("[picture, {**ita, **on}]")[3]).toMatchObject({ copy_file: false, run_default_file_copy: true })
  })
  it("puts a commentary's name back when that is all a change from mp4 to mkv cost", () => {
    const [, , made, moved] = reencode(`${hidden}\nencoded = [picture, {**ita, **on}, eng]`)
    expect(made[0].join(" ")).toContain("-map 0:1 -map 0:2 -map 0:s? -map 0:t? -c copy -strict -2 -max_muxing_queue_size 4096 -disposition:a:0 +default -disposition:a:1 -default+comment -metadata:s:a:1 title=Commentary -default_mode")
    expect(moved.copy_file).toBe(true)
  })
  // Unmanic's reorder step sets the flags of the track it puts first, so a commentary known by its flag alone loses it.
  const unflagged = `${hidden}\ncame = right = [picture, {**ita, **on}, {**eng, "disposition": {"comment": 1}}]`
  it("knows a commentary by the flag it came with", () => {
    const [, , made, moved] = reencode(unflagged)
    expect(made[0].join(" ")).toContain("-map 0:2 -map 0:1 -map 0:s? -map 0:t? -c copy -strict -2 -max_muxing_queue_size 4096 -disposition:a:0 +default -disposition:a:1 -default+comment")
    expect(moved.copy_file).toBe(true)
    const [, , three] = reencode(`${unflagged}\ncame = came + [{**eng, "index": 5}]\nencoded = [picture, {**eng, **on, "index": 1}, {**eng, "index": 2}, {**ita, "index": 3}]\nright = [picture, {**eng, **on}, {**eng, "disposition": {"comment": 1}}]`)
    expect(three[0].join(" ")).toContain("-map 0:2 -map 0:1 -map 0:s?")
  })
  it("marks the commentary again even when nobody can say where the film was made, or keeps the film as it came", () => {
    const silent = `${unflagged}\ndef nobody(path, library): raise rule.NoAnswer(path)\nrule.made_in = nobody`
    const [, , made, moved] = reencode(`${silent}\nright = [picture, {**eng, "disposition": {"comment": 1, "default": 1}}, ita]`)
    expect(made[0].join(" ")).toContain("-map 0:1 -map 0:2 -map 0:s? -map 0:t? -c copy -strict -2 -max_muxing_queue_size 4096 -disposition:a:0 +default+comment -disposition:a:1 -default")
    expect(moved.copy_file).toBe(true)
    expect(reencode(`${silent}\nright = encoded[:2]`)[3]).toMatchObject({ copy_file: false, run_default_file_copy: false, remove_source_file: false })
  })
  it("knows a commentary by the name some tools give an MP4's track", () => {
    expect(plan(audio(1, "ita", chosen), audio(2, "eng", { tags: { handler_name: "Director's commentary" } }))).toBeNull()
  })
  it("drops no track when it can't tell which is which", () => {
    // Another step gave the English track a different language and the Italian one another name.
    const [, , made, moved] = reencode(`encoded = [streams[0], {**streams[1], "tags": {"language": "fre"}}, streams[2], streams[3]]\nrule.probe = lambda path: {"streams": streams if path == source else encoded, "format": {"duration": "60"}}\nsteps.others = [True]`)
    expect(made).toEqual([])
    expect(moved).toMatchObject({ copy_file: false, run_default_file_copy: true })
    // An MP4 whose list of tracks can't be read.
    expect(run(`answer = {"streams": [{"id": "0x1", "codec_type": "audio", "tags": {"language": "ita"}}, {"id": "0x2", "codec_type": "audio", "tags": {"language": "eng"}}]}
rule.subprocess.run = lambda *a, **k: type("Done", (), {"stdout": json.dumps(answer)})
open("a.mp4", "wb").write(b"not an MP4 at all")
print(json.dumps([rule.plan(answer["streams"]) is None, rule.plan(rule.probe("a.mp4")["streams"])]))`)).toEqual([false, null])
  })
  it("reads an MP4's own track names, which ffmpeg doesn't", () => {
    const [names, found, broken] = run(`import struct
box = lambda kind, data: struct.pack(">I4s", 8 + len(data), kind) + data
track = lambda number, name, old: box(b"trak", box(b"tkhd", (bytes(12) if old else b"\\x01" + bytes(19)) + struct.pack(">I", number) + bytes(8)) + box(b"udta", box(b"name", name)))
film = box(b"ftyp", b"isom") + struct.pack(">I4sQ", 1, b"mdat", 20) + bytes(4) + box(b"moov", box(b"mvhd", bytes(9)) + track(2, b"Main 2000", True) + track(3, b"Commentary\\0", False))
open("a.mp4", "wb").write(film)
answer = {"streams": [{"id": "0x2", "codec_type": "audio"}, {"id": "0x3", "codec_type": "audio", "tags": {"language": "eng"}}, {"codec_type": "subtitle", "disposition": {"default": 1}}]}
rule.subprocess.run = lambda *a, **k: type("Done", (), {"stdout": json.dumps(answer)})
found = rule.probe("a.mp4")["streams"]
open("b.mp4", "wb").write(film[:-12] + b"\\0\\0\\0\\1name")
print(json.dumps([rule.names_in_mp4("a.mp4"), found, len(rule.probe("b.mp4")["streams"])]))`)
    expect(names).toEqual({ 2: "Main 2000", 3: "Commentary" })
    expect(found).toMatchObject([{ tags: { title: "Main 2000" } }, { tags: { language: "eng", title: "Commentary" } }, { disposition: {} }])
    expect(broken).toBe(3)
  })
  it("asks Unmanic's own size step first, so a bigger re-encode is turned down and the original's audio is fixed", () => {
    // The step puts the original back over the bigger result; what is fixed then is that.
    const back = `def size_step(data):
    routes(data["file_in"], "w").write("the original again")
    data["file_in"] = "not for us"
steps.size_step = size_step
looked = []
look = rule.probe
def probe(path):
    if path == cached: looked.append(routes(path).read())
    return look(path)
rule.probe = probe
made = looked`
    const [, , looked, moved] = reencode(back)
    expect(looked[0]).toBe("the original again")
    expect(moved).toMatchObject({ copy_file: true, file_in: "cache/fixed.mkv" })
    // With nothing to fix in the original, that is what goes back, and never the bigger result.
    expect(reencode(`${back}\nstreams = fixed`)[4]).toBe("the original again")
    // Off, or without that step, Unmanic is on its own.
    expect(reencode(`${back}\nsteps.movers = []`)[2][0]).toBe("the re-encoded film")
    expect(reencode(`${back}\nrule.Settings.settings['titles_url'] = ''`)[2]).toEqual([])
  })
  it("fixes an mp4 as an mp4, where it is, when its bigger mkv was turned down", () => {
    const [, , made, moved] = reencode(`source = "l/Film One/a.mp4"
def size_step(data):
    routes(data["file_in"], "w").write(routes(source).read())
steps.size_step = size_step
routes(source, "w").write("an mp4")
move = rule.on_postprocessor_file_movement
rule.on_postprocessor_file_movement = lambda data: (data.update(remove_source_file=True), move(data))`)
    expect(made[0].join(" ")).toContain("-i l/Film One/a.mp4")
    expect(moved).toMatchObject({ copy_file: true, file_in: "cache/fixed.mp4", file_out: "l/Film One/a.mp4", remove_source_file: false })
  })
  it("keeps the original when the disk fills up at the last moment", () => {
    const [, , , moved] = reencode(`whole = rule.write
def write(path, text):
    if path == cached: raise OSError("No space left on device")
    whole(path, text)
rule.write = write
move = rule.on_postprocessor_file_movement
def guarded(data):
    data["remove_source_file"] = True # an mp4 that became an mkv
    try: move(data)
    except OSError: pass
rule.on_postprocessor_file_movement = guarded`)
    expect(moved).toMatchObject({ copy_file: false, run_default_file_copy: false, remove_source_file: false })
  })
  it("still lets Unmanic remove an original that changed its kind of file", () => {
    expect(reencode(`move = rule.on_postprocessor_file_movement
rule.on_postprocessor_file_movement = lambda data: (data.update(remove_source_file=True), move(data))`)[3]).toMatchObject({ copy_file: true, remove_source_file: true })
  })
  it("leaves another container's result to Unmanic", () => {
    expect(reencode("", "cache/a.avi")[3]).toMatchObject({ copy_file: false, run_default_file_copy: true })
  })
  it.each([
    ["is too small for the encoder", "steps.others = [None, False, True]"],
    ["nothing else wants", "steps.others = [None]"],
    ["the Butler queued from the shelf", `rule.Settings.settings["shelf_file"] = source`],
  ])("keeps a file that %s away from the encoder", (_why, first) => {
    const [queued, step] = reencode(first)
    expect(queued).toBe(true)
    expect(step.join(" ")).toContain("-i l/Film One/a.mkv")
    expect(step.at(-1)).toBe("cache/a-WORKING.mkv-audio")
  })
  it("doesn't hold a film that is due a re-encode to a note left by an earlier look", () => {
    const small = "steps.others = [False]\nmessage(source)\nsteps.others = [True]\n"
    expect(reencode(small)[1]).toBeNull()
    expect(reencode(`${small}streams = fixed`)[1]).toBeNull()
    expect(reencode(`${small}rule.Settings.settings['titles_url'] = ''`)[1]).toBeNull()
    const shelf = `rule.Settings.settings["shelf_file"] = source\nmessage(source)\nrule.Settings.settings["shelf_file"] = ""\n`
    expect(reencode(shelf)[1]).not.toBeNull() // and another look at it changes nothing
    expect(reencode(`${shelf}routes(source, "w").write("a new and bigger download of the film")`)[1]).toBeNull()
  })
  it("attaches covers again, because ffmpeg would turn them into video tracks", () => {
    const [command] = move("", `streams += [{"index": 4, "codec_type": "attachment"}, {"index": 5, "codec_type": "video", "disposition": {"attached_pic": 1}, "tags": {"filename": "cover.jpg", "mimetype": "image/jpeg"}}]
made = []
rule.subprocess.run = lambda command, check: made.append(command)`)
    expect(command.join(" ")).toContain("-attach cache/cover-0 -metadata:s:t:1 filename=cover.jpg -metadata:s:t:1 mimetype=image/jpeg -f matroska")
  })
  it("steps aside for a title made elsewhere, another container and another plugin's result", () => {
    expect(run(`${setUp(oneFilm)}
out = []
for path in ("l/Film Two/a.mkv", "l/Film One/a.avi"):
    data = {"original_file_path": path, "file_in": path, "file_out": "cache/x.mkv", "library_id": 1}
    rule.on_worker_process(data)
    out.append("exec_command" in data)
# Another step queued these: one failed its checks before, one can't be asked about, one isn't on TMDB, and then the rule is off.
again = {"original_file_path": "l/Film One/a.mkv", "file_out": "cache/x.mkv", "library_id": 1}
rule.write(rule.mark("failed", "l/Film One/a.mkv", 1), rule.stamp("l/Film One/a.mkv")); rule.on_worker_process(again)
rule.write(rule.mark("failed", "l/Film One/a.mkv", 1), "older"); TMDB = None; rule.on_worker_process(again)
rule.Settings.settings["titles_url"] = ""; rule.on_worker_process(again)
out.append("exec_command" in again)
out.append(message("l/Film One/a.mkv") == [None, []])
moved = {"file_in": "cache/x.mkv", "source_data": {"abspath": "l/Film One/a.mkv"}, "library_id": 1, "run_default_file_copy": True}
rule.on_postprocessor_file_movement(moved)
print(json.dumps([out, moved["run_default_file_copy"]]))`)).toEqual([[false, false, false, true], true])
  })
})
