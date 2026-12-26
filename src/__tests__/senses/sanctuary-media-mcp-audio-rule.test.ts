import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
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
    settings: {} as Record<number, Record<string, string>>,
    wants: new Set<string>(), queued: [] as unknown[], breakWrite: false, ignoreWrite: false,
    answer(path: string, body: any): unknown {
      if (path === "/plugins/flow/types") return { results: Object.keys(base) }
      if (path === "/settings/libraries") return { libraries: u.libraries }
      if (path === "/plugins/flow") return { results: (u.flow[body.library_id]![body.plugin_type]!).map((plugin_id) => ({ plugin_id, version: plugin_id === RULE ? u.version : "1" })) }
      if (path === "/plugins/info") {
        if (!body.library_id) u.readOnce = true
        return { settings: Object.entries(u.settings[body.library_id] ?? { titles_url: "", titles_api_key: "" }).map(([key, value]) => ({ key, value })) }
      }
      if (path === "/settings/library/read") return { library_config: u.libraries.find((l) => l.id === body.id), plugins: { enabled_plugins: ["encoder", ...(u.flow[body.id]!["worker.process"]!.includes(RULE) ? [RULE] : [])].map((plugin_id) => ({ plugin_id, name: plugin_id })) } }
      if (path === "/settings/library/write") {
        if (u.breakWrite) throw new Error("reset")
        if (u.ignoreWrite) return { success: true }
        const { library_config: { id }, plugins } = body
        u.flow[id] = plugins.plugin_flow
        const ours = plugins.enabled_plugins.find((p: any) => p.plugin_id === RULE)
        if (ours && !u.readOnce) throw new Error("settings.json: No such file or directory")
        if (ours) u.settings[id] = ours.settings
        return { success: true }
      }
      if (path === "/pending/test") return u.wants.has(body.path) ? { decision_plugin: { plugin_id: RULE }, issues: [{ id: RULE, message: "Audio: keep eng; remove ita; foreign subtitles to quieten: 0" }] } : { decision_plugin: null, issues: [] }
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
  const film = (id: number, title: string, audioLanguages: string, originalLanguage: unknown = ENGLISH) => ({ id, title, path: `/media/${title}`, originalLanguage, movieFile: { path: `/media/${title}/${title}.mkv`, mediaInfo: { audioLanguages } } })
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
        if (unmanic.breakWrite) return { ok: true, status: 200, json: async () => ({ success: false }) }
        // As Unmanic 0.4.0 reads it: three header lines by position, then the closing line cut off by length.
        const [first, disposition, type] = init.body.toString("latin1").split("\r\n")
        expect(disposition).toMatch(/filename="household_audio_rule\.zip"$/u)
        unmanic.zip = init.body.subarray(`${first}\r\n${disposition}\r\n${type}\r\n\r\n`.length, init.body.length - `\r\n${first}--\r\n`.length)
        unmanic.version = /"version":"([^"]+)"/u.exec(unmanic.zip!.toString("latin1"))![1]!
        return json({ success: true })
      }
      const body = init.body ? JSON.parse(init.body) : undefined
      if (host === "127.0.0.1:8888") return json(unmanic.answer(path!.replace("/unmanic/api/v2", ""), body))
      if (path === "/Sessions") return json(sessions)
      if (path!.endsWith("/command")) { commands.push(body); return json({}) }
      if (host === "radarr") return json(path!.endsWith("/movie") ? films : films.find((f) => path!.endsWith(`/movie/${f.id}`)))
      const show = { id: 1, title: "Show", path: "/media/Show", originalLanguage: ENGLISH }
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
    expect(unmanic.settings).toEqual({ 1: { titles_url: "http://radarr/api/v3/movie", titles_api_key: "radarr-key" }, 2: { titles_url: "http://sonarr/api/v3/series", titles_api_key: "sonarr-key" } })
    const line = readFileSync(auditPath, "utf8")
    expect(JSON.parse(line)).toMatchObject({ tool: "media_audio_rule", enabled: true, owner_words: OWNER, before: [{ rule: "off" }, { rule: "off" }] })
    expect(line + JSON.stringify(out)).not.toContain("-key")
    expect(await set()).toMatchObject({ result: "unchanged" })
  })

  it("packs the plugin into a zip Python opens", async () => {
    await set()
    const path = join(mkdtempSync(join(tmpdir(), "zip-")), "p.zip")
    writeFileSync(path, unmanic.zip!)
    const [names, bad, code] = JSON.parse(execFileSync("python3", ["-c", "import json,sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); print(json.dumps([z.namelist(), z.testzip(), z.read('plugin.py').decode()]))", path], { encoding: "utf8" }))
    expect([names, bad]).toEqual([["plugin.py", "info.json"], null])
    expect(code).toBe(mod.AUDIO_RULE_PLUGIN)
  })

  it("asks to be set again when the plugin is an older one or can't ask for a title's language", async () => {
    await set()
    unmanic.settings[2]!.titles_api_key = "old"
    expect((await mod.mediaAudioRule({})).libraries).toMatchObject([{ rule: "on" }, { rule: "on, but out of date: set it again" }, { library: "Home videos", holds: null, rule: "off" }])
    expect(await mod.mediaAudioRule({ action: "fix_shelf" })).toMatchObject({ result: "rule_off" })
    expect(await set()).toMatchObject({ result: "applied" })
    unmanic.version = "1.older"
    expect((await mod.mediaAudioRule({ action: "read" })).libraries[0]).toMatchObject({ rule: "on, but out of date: set it again" })
  })

  it("takes the rule off and leaves the other steps as they were", async () => {
    const before = structuredClone(unmanic.flow)
    await set()
    expect(await set({ enabled: false })).toMatchObject({ result: "applied", after: [{ rule: "off" }, { rule: "off" }] })
    expect(unmanic.flow).toEqual(before)
    expect(await set({ enabled: false })).toMatchObject({ result: "unchanged" })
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

  it("counts the shelf and names the foreign titles it leaves alone", async () => {
    const out = await mod.mediaAudioRule({})
    expect(out.shelf).toMatchObject({ start_in_another_language: { films: 2, episodes: 1 }, have_other_dubs: { films: 3, episodes: 1 } })
    expect(out.left_alone).toMatchObject({ count: { films: 2, episodes: 0 }, titles: ["Film Three (Japanese)", "Film Nine (unknown)"] })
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
    expect([unmanic.queued, commands]).toEqual([[], []])
    expect(await mod.mediaAudioRule({ action: "fix_shelf", dry_run: false })).toMatchObject({ result: "owner_words_required" })
    const out = await mod.mediaAudioRule({ action: "fix_shelf", dry_run: false, owner_words: OWNER })
    expect(out).toMatchObject({ result: "queued", skipped_playing: ["Film Eight/Film Eight.mkv"], already_right: 1, not_looked_at: 0 })
    expect(unmanic.queued).toEqual([{ path: "/library/movies/Film One/Film One.mkv", library_id: 1 }, { path: "/library/movies/Film Two/Film Two.mkv", library_id: 1 }])
    // The episode was fixed since Sonarr's last scan, and Unmanic can't tell Sonarr itself.
    expect(commands).toEqual([{ name: "RescanSeries", seriesId: 1 }])
    unmanic.wants.clear()
    sessions = []
    await mod.mediaAudioRule({ action: "fix_shelf", dry_run: false, owner_words: OWNER })
    expect(commands).toContainEqual({ name: "RescanMovie", movieId: 8 })
    expect(unmanic.queued).toHaveLength(2)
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
    writeFileSync(join(dir, "unmanic/libs/unplugins/settings.py"), "class PluginSettings:\n    def __init__(self, library_id=None): pass\n    def get_setting(self, key): return self.settings[key]\n")
    writeFileSync(join(dir, "rule.py"), AUDIO_RULE_PLUGIN)
    run = (code) => JSON.parse(execFileSync("python3", ["-c", `import json, os, rule\n${code}`], { cwd: dir, encoding: "utf8" }))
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
    return io.BytesIO(json.dumps(json.loads(r'''${JSON.stringify(titles)}''')).encode())
DOWN = False
rule.urllib.request.urlopen = urlopen
rule.Settings.settings = {"titles_url": "http://127.0.0.1:7878/api/v3/movie", "titles_api_key": "k"}
routes = open
rule.open = lambda path, *mode: io.StringIO("Iface Destination Gateway\\neth0 00000000 010011AC\\n") if path == "/proc/net/route" else routes(path, *mode)
streams = json.loads(r'''${JSON.stringify([{ index: 0, codec_type: "video", tags: {} }, audio(1, "ita", chosen), audio(2, "eng"), subtitle(3, "ita", { forced: 1 })])}''')
fixed = json.loads(r'''${JSON.stringify([{ index: 0, codec_type: "video", tags: {} }, audio(1, "eng", chosen), subtitle(2, "ita", {})])}''')
rule.probe = lambda path: {"streams": fixed if "fixed" in path else streams, "format": {"duration": "60.0"}}
`
  const oneFilm = [{ path: "/media/Film One", originalLanguage: ENGLISH }, { path: "/media/Film Two", originalLanguage: { name: "Italian" } }]

  it("asks where a title was made, through the container's gateway when its own address doesn't answer", () => {
    expect(run(`${setUp(oneFilm)}
DOWN = True
print(json.dumps([rule.made_in("/library/movies/Film One/a.mkv", 1), rule.made_in("/library/movies/Film Two/a.mkv", 1), rule.made_in("/library/movies/Elsewhere/a.mkv", 1), asked[1]]))`)).toEqual(["English", "Italian", null, "http://172.17.0.1:7878/api/v3/movie"])
    expect(run(`${setUp([...oneFilm, { path: "/media/b/Film One", originalLanguage: { name: "Dutch" } }])}
both = rule.made_in("/library/movies/Film One/a.mkv", 1)
rule.urllib.request.urlopen = lambda request, timeout: io.BytesIO(b"not json")
print(json.dumps([both, rule.made_in("/library/movies/Film One/a.mkv", 1)]))`)).toEqual([null, null])
  })

  it("queues only a title made in English, and says why it leaves another alone", () => {
    expect(run(`${setUp(oneFilm)}
out = []
for path in ("/l/Film One/a.mkv", "/l/Film Two/a.mkv", "/l/Film One/a.avi"):
    data = {"path": path, "library_id": 1, "issues": []}
    rule.on_library_management_file_test(data)
    out.append([data.get("add_file_to_pending_tasks"), [i["message"] for i in data["issues"]]])
print(json.dumps(out))`)).toEqual([[true, ["Audio: keep eng; remove ita; foreign subtitles to quieten: 1"]], [null, ["Audio: left alone, original language Italian"]], [null, []]])
  })

  // What each way of handing the fixed file back does to the shelf file.
  const move = (between: string) => run(`${setUp(oneFilm)}
os.makedirs("shelf/Film One", exist_ok=True) # and no cache folder: Unmanic makes it only once a step has run
source, cache = "shelf/Film One/a.mkv", "cache/a-WORKING.mkv"
routes(source, "w").write("original")
data = {"original_file_path": source, "file_in": source, "file_out": cache, "library_id": 1}
rule.on_worker_process(data)
routes(data["file_out"], "w").write("a longer fixed file")
${between}
moved = {"file_in": data["file_out"], "source_data": {"abspath": source}, "library_id": 1, "remove_source_file": True, "run_default_file_copy": True, "copy_file": False}
rule.on_postprocessor_file_movement(moved)
print(json.dumps([data["exec_command"], data["file_out"], moved, os.path.getsize(data["file_out"])]))`)

  it("copies every kept stream, hides its result from the encoder, and puts it back over the original itself", () => {
    const [command, out, moved, left] = move("")
    expect(command.join(" ")).toBe("ffmpeg -hide_banner -nostdin -y -i shelf/Film One/a.mkv -map 0:v? -map 0:2 -map 0:s? -map 0:t? -c copy -strict -2 -max_muxing_queue_size 4096 -disposition:a:0 +default -disposition:s:0 -default-forced -default_mode passthrough -f matroska cache/a-WORKING.mkv-audio")
    expect(out).toBe("cache/a-WORKING.mkv-audio")
    expect(moved).toMatchObject({ copy_file: true, file_in: "cache/fixed.mkv", file_out: "shelf/Film One/a.mkv", run_default_file_copy: false, remove_source_file: false })
    // One byte, so the step that compares sizes neither undoes the fix nor marks the file.
    expect(left).toBe(1)
  })
  it.each([
    ["the shelf file was replaced meanwhile", `routes(source, "w").write("a new download")`],
    ["the result still starts in Italian", "fixed = streams"],
    ["the result lost a subtitle", "fixed = fixed[:2]"],
  ])("changes nothing when %s", (_why, between) => {
    expect(move(between)[2]).toMatchObject({ copy_file: false, run_default_file_copy: false, remove_source_file: false })
  })
  it("steps aside for a title made elsewhere, another container and another plugin's result", () => {
    expect(run(`${setUp(oneFilm)}
out = []
for path in ("/l/Film Two/a.mkv", "/l/Film One/a.avi"):
    data = {"original_file_path": path, "file_in": path, "file_out": "cache/x.mkv", "library_id": 1}
    rule.on_worker_process(data)
    out.append("exec_command" in data)
moved = {"file_in": "cache/x.mkv", "source_data": {"abspath": "/l/Film One/a.mkv"}, "library_id": 1, "run_default_file_copy": True}
rule.on_postprocessor_file_movement(moved)
print(json.dumps([out, moved["run_default_file_copy"]]))`)).toEqual([[false, false], true])
  })
})
