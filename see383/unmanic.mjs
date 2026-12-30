// A real Unmanic with a true answer about subtitles: on the TV library it saves text subtitles out to .srt files; films only get a size check.
const B = "http://127.0.0.1:8888/unmanic/api/v2", sleep = (s) => new Promise((r) => setTimeout(r, s * 1000))
const U = async (p, body) => { const r = await fetch(B + p, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); if (!r.ok) throw new Error(`${p} ${r.status} ${(await r.text()).slice(0, 200)}`); return r.json() }
const until = async (what, f, n = 60) => { for (let i = 0; ; i++) { try { if (await f()) return } catch (e) { if (i >= n) throw new Error(`${what}: ${e.message}`) } if (i >= n) throw new Error(`never: ${what}`); await sleep(3) } }
await until("Unmanic", () => U("/version/read"), 100); console.log("Unmanic", (await U("/version/read")).version)
for (const id of ["extract_srt_subtitles_to_files", "ignore_under_size"]) {
  const index = await (await fetch(`https://api.github.com/repos/Unmanic/unmanic-plugins/contents/${id}?ref=repo`, { headers: { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } })).json()
  const f = index.find((x) => x.name.endsWith(".zip")), zip = Buffer.from(await (await fetch(f.download_url)).arrayBuffer())
  const body = Buffer.concat([Buffer.from(`--see\r\nContent-Disposition: form-data; name="fileName"; filename="${f.name}"\r\nContent-Type: application/zip\r\n\r\n`), zip, Buffer.from("\r\n--see--\r\n")])
  await until(f.name, async () => { const r = await fetch(`${B}/upload/plugin/file`, { method: "POST", headers: { "Content-Type": "multipart/form-data; boundary=see" }, body }); console.log("plugin", f.name, r.status); return r.ok }, 40)
}
const lib = (id, name, path, ids) => U("/settings/library/write", { library_config: { id, name, path, enable_scanner: false, enable_inotify: false, priority_score: 0, tags: [], locked: false, enable_remote_only: false }, plugins: { enabled_plugins: ids.map((plugin_id) => ({ library_id: id, plugin_id, name: plugin_id, description: "", icon: "", has_config: false })) } })
await until("the TV library", async () => { await lib(1, "TV Shows", "/library/tv", ["extract_srt_subtitles_to_files"]); return true }, 10)
await lib(0, "Movies", "/library/movies", ["ignore_under_size"]); await sleep(3)
for (const { id, name } of (await U("/settings/libraries")).libraries) { const r = await U("/settings/library/read", { id }); console.log(id, name, JSON.stringify(r.plugins?.enabled_plugins?.map((p) => p.plugin_id))) }
