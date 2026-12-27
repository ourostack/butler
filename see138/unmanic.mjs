// A real Unmanic 0.4.0 set up as a home has it: two libraries, a re-encoder, a reorder step and a size check. The set-up is from see-118.
import { http, sleep, until } from "./lib.mjs"
// ---- Unmanic, set up as in the report
export const U = (p, body) => http(`http://unmanic:8888/unmanic/api/v2${p}`, body === undefined ? {} : { method: "POST", body })
await until("Unmanic", () => U("/version/read"), { tries: 80 }); console.log("Unmanic", (await U("/version/read")).version)
const PL = ["ignore_under_size", "video_transcoder", "reorder_audio_streams_by_language", "reject_files_larger_than_original"]
for (const id of PL) {
  const index = await http(`https://api.github.com/repos/Unmanic/unmanic-plugins/contents/${id}?ref=repo`, { headers: { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } })
  const f = index.find((x) => x.name.endsWith(".zip")); const zip = Buffer.from(await (await fetch(f.download_url)).arrayBuffer())
  const body = Buffer.concat([Buffer.from(`--see\r\nContent-Disposition: form-data; name="fileName"; filename="${f.name}"\r\nContent-Type: application/zip\r\n\r\n`), zip, Buffer.from("\r\n--see--\r\n")])
  await until(`plugin ${f.name}`, async () => { const r = await fetch("http://unmanic:8888/unmanic/api/v2/upload/plugin/file", { method: "POST", headers: { "Content-Type": "multipart/form-data" }, body }); console.log("plugin", f.name, r.status); return r.ok }, { tries: 40 })
}
const lib = async (id, name, path) => U("/settings/library/write", { library_config: { id, name, path, enable_scanner: false, enable_inotify: true, priority_score: 0, tags: [], locked: false, enable_remote_only: false }, plugins: { enabled_plugins: PL.map((plugin_id) => ({ library_id: id, plugin_id, name: plugin_id, description: "", icon: "", has_config: false })) } })
// Unmanic takes a moment to know a plugin it was just given
const made = async () => (await U("/settings/libraries")).libraries.some((l) => l.name === "Movies")
await until("the TV library", async () => { await lib(1, "TV Shows", "/library/tv"); return true }, { tries: 10 }); await until("the film library", async () => { if (!(await made())) await lib(0, "Movies", "/library/movies"); return made() }, { tries: 10 })
const libs = (await U("/settings/libraries")).libraries; console.log("libraries", libs.map((l) => `${l.id} ${l.name} ${l.path}`).join("; "))
const set = async (plugin_id, library_id, values) => { const { settings } = await U("/plugins/info", { plugin_id, library_id }); for (const s of settings) if (s.key in values) s.value = values[s.key]; await U("/plugins/settings/update", { plugin_id, library_id, settings }) }
for (const { id } of libs) {
  await set("ignore_under_size", id, { minimum_file_size: "4MB" })
  await set("video_transcoder", id, { video_codec: "hevc", video_encoder: "libx265", mode: "standard", preset: "ultrafast", constant_quality_scale: id === 1 ? "8" : "36", ...(false ? { keep_container: false, dest_container: "mkv" } : {}) }) // episodes come out bigger, films smaller
  await set("reorder_audio_streams_by_language", id, { "Search String": "eng" })
  await set("reject_files_larger_than_original", id, { if_end_result_file_is_still_larger_mark_as_ignore: true })
  const order = { "library_management.file_test": PL, "worker.process": false ? ["reorder_audio_streams_by_language", "reject_files_larger_than_original", "video_transcoder"] : ["video_transcoder", "reorder_audio_streams_by_language", "reject_files_larger_than_original"], "postprocessor.file_move": ["reject_files_larger_than_original"] }
  for (const [plugin_type, want] of Object.entries(order)) {
    const { results } = await U("/plugins/flow", { library_id: id, plugin_type }); const by = Object.fromEntries(results.map((r) => [r.plugin_id, r]))
    const plugin_flow = want.filter((w) => by[w]).map((w) => by[w]); await U("/plugins/flow/save", { library_id: id, plugin_type, plugin_flow })
    console.log(id, plugin_type, plugin_flow.map((x) => x.plugin_id).join(" > "))
  }
}
const group = (await U("/settings/worker_groups")).worker_groups[0] ?? {} // a fresh Unmanic has none, and nothing runs without one
await U("/settings/worker_group/write", { ...group, id: group.id ?? 0, locked: false, name: group.name ?? "see", number_of_workers: 2, worker_event_schedules: [], tags: [] })
await until("Unmanic's workers", async () => (await U("/workers/status")).workers_status.length > 0, { tries: 40 })
if (false) show((await U("/plugins/info", { plugin_id: "video_transcoder", library_id: 1 })).settings.filter((s) => ["video_codec", "video_encoder", "constant_quality_scale", "mode"].includes(s.key)).map((s) => `${s.key}=${s.value}`))
