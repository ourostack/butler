// Issue 133: a book found and added, and a film or show nobody requested looked at and fixed, all through his own tools.
// Real Sonarr and Radarr; Jellyseerr and the house's books command are stand-ins. Ways to go wrong, listed before running:
// a book that's there, there under an accent, a hyphen or no "The", by another author, not there; the library, the search, the fetch or the
// adding failing; asked twice; one copy chosen; no books command. A film that isn't watched, one that's complete, part of a show, one with
// a name like another's, one nobody has; by title and by TMDB id; looked at without changing it; Jellyseerr off.
import fs from "node:fs"
import { addFilm, addShow, ask, command, radarr, say, setupArr, sh, sleep, sonarr, until, W, HERE } from "./lib.mjs"
const clip = `${W}/files/clip.mkv`, B = `${W}/bundle/books`
sh("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=1920x1080:r=5:d=180", "-f", "lavfi", "-i", "sine=f=300:d=180", "-c:v", "libx264", "-preset", "veryfast", "-c:a", "aac", clip])
await setupArr(sonarr, "/tv"); await setupArr(radarr, "/movies")
const put = (rel) => { const f = `${W}/media/${rel}`; fs.mkdirSync(f.replace(/\/[^/]*$/, ""), { recursive: true }); fs.copyFileSync(clip, f) }
const lantern = await addShow(990001, "Lantern Road"), bell = await addFilm(770009, "Harvest Bell"), orchard = await addFilm(770002, "Quiet Orchard"), tin = await addFilm(770003, "Tin Compass")
await until("episodes", async () => (await sonarr(`/episode?seriesId=${lantern.id}`)).length === 10)
for (const e of [1, 2, 3]) put(`tv/Lantern Road/Season 01/Lantern Road - S01E0${e} - WEBDL-1080p.mkv`); put("movies/Harvest Bell (2024)/Harvest Bell (2024) WEBDL-1080p.mkv"); sh("chmod", ["-R", "777", `${W}/media`])
await command(sonarr, { name: "RescanSeries", seriesId: lantern.id }); await command(radarr, { name: "RescanMovie", movieId: bell.id })
const watch = async (f, monitored) => { await radarr(`/movie/${f.id}`, { method: "PUT", body: { ...(await radarr(`/movie/${f.id}`)), monitored } }) }
await watch(orchard, false); await watch(tin, false)
// A working indexer, in Prowlarr and in both apps, so "nothing can be found" isn't the answer to everything.
sh("docker", ["run", "-d", "--name", "indexer", "--network", "see", "-v", `${HERE}:/see118:ro`, "node:22-bookworm-slim", "node", "/see118/indexer.mjs"]); await sleep(4000)
const cf = `${W}/bundle/mcp/media-credentials.json`; fs.writeFileSync(cf, JSON.stringify({ ...JSON.parse(fs.readFileSync(cf, "utf8")), prowlarr: { url: "http://indexer:5056", apiKey: "x" } }))
for (const [app, categories] of [[sonarr, [5000]], [radarr, [2000]]]) {
  const d = (await app("/indexer/schema")).find((x) => x.implementation === "Torznab"), set = { baseUrl: "http://indexer:5056", apiPath: "/api", apiKey: "x", categories }
  await app("/indexer?forceSave=true", { method: "POST", body: { ...d, name: "Stand-in", enableRss: true, enableAutomaticSearch: true, enableInteractiveSearch: true, fields: d.fields.map((f) => f.name in set ? { ...f, value: set[f.name] } : f) } })
  await command(app, { name: "CheckHealth" }); console.log("its health:", JSON.stringify((await app("/health")).map((h) => `${h.type} ${h.source} ${h.message}`)))
}
const state = async () => ({ books: fs.existsSync(`${B}/db.json`) ? JSON.parse(fs.readFileSync(`${B}/db.json`, "utf8")).map((b) => `${b.title}/${b.authors}`) : null, watched: Object.fromEntries((await radarr("/movie")).map((m) => [m.title, m.monitored])), searches: [...await radarr("/command"), ...await sonarr("/command")].filter((c) => /Search/.test(c.name)).map((c) => c.name).sort() })
const mode = (m) => { fs.writeFileSync(`${B}/mode.txt`, m); sh("chown", ["-R", "10001:10001", B]) }
const out = []
async function one(what, tool, args, want) {
  const before = await state(), r = ask([{ who: "friend", tool, args }])[0].result; await sleep(1500); const after = await state(), text = JSON.stringify(r)
  let ok = false; try { ok = Boolean(want(r, before, after, text)) } catch {}
  out.push({ what, ok }); const moved = JSON.stringify(before) === JSON.stringify(after) ? "nothing changed" : `now ${JSON.stringify(after)}`
  console.log(`${ok ? "as wanted" : "WRONG    "} | ${what} | ${tool} ${JSON.stringify(args)} | ${moved} | ${text.slice(0, 900)}`)
}
const same = (b, a) => JSON.stringify(b) === JSON.stringify(a), find = (query, author) => ["media_search", { kind: "book", query, ...(author ? { author } : {}) }], get = (title, more = {}) => ["media_request", { kind: "book", title, ...more }]
say("no books command"); await one("look for a book", ...find("The Copper Tide"), (r, b, a, t) => /no_books_command|no books command/.test(t)); await one("add a book", ...get("The Copper Tide"), (r, b, a, t) => /no_books_command|no books command/.test(t))
fs.mkdirSync(B, { recursive: true }); fs.copyFileSync(`${HERE}/bookshelf.cjs`, `${B}/books`); fs.chmodSync(`${B}/books`, 0o755)
fs.writeFileSync(`${B}/db.json`, JSON.stringify([{ id: 1, title: "Café Meridian", authors: "Ana Sól" }, { id: 2, title: "The Half-Lit House", authors: "Jo Brandt" }, { id: 3, title: "Lanternfall", authors: "Someone Else" }])); mode("ok")
say("books")
await one("a book that is there", ...find("The Half-Lit House", "Jo Brandt"), (r, b, a) => r.in_library === true && same(b, a))
await one("without its hyphen or The", ...find("Half Lit House"), (r) => r.in_library === true); await one("without its accent", ...find("Cafe Meridian"), (r) => r.in_library === true)
await one("one that isn't there", ...find("The Copper Tide", "Mina Quill"), (r, b, a) => r.in_library === false && r.lookup_candidates.length > 0 && same(b, a))
await one("the title is there, by somebody else", ...find("Lanternfall", "Ode Varr"), (r) => r.in_library !== true)
await one("adding that one asks first", ...get("Lanternfall", { author: "Ode Varr" }), (r, b, a) => r.resolved === false && same(b, a))
mode("library-down"); await one("the library doesn't answer", ...find("The Copper Tide"), (r) => r.in_library === null); await one("nor when adding", ...get("The Copper Tide", { author: "Mina Quill" }), (r, b, a, t) => /Nothing was added/.test(t) && same(b, a))
mode("search-down"); await one("the search doesn't answer", ...find("The Copper Tide"), (r, b, a, t) => r.in_library === false && /book_search_unavailable/.test(t))
mode("get-fails"); await one("no copy can be fetched", ...get("The Copper Tide", { author: "Mina Quill" }), (r, b, a, t) => /Nothing was added/.test(t) && same(b, a))
mode("add-fails"); await one("the library refuses it", ...get("The Copper Tide", { author: "Mina Quill" }), (r, b, a, t) => /refused|may or may not/i.test(t) && r.approval_state !== "added" && same(b, a))
mode("ok"); await one("add it", ...get("The Copper Tide", { author: "Mina Quill" }), (r, b, a) => r.resolved && r.changed.length === 1 && a.books.length === b.books.length + 1)
await one("ask for it again", ...get("The Copper Tide", { author: "Mina Quill" }), (r, b, a) => r.approval_state === "already_available" && same(b, a)); await one("now it is there", ...find("The Copper Tide"), (r) => r.in_library === true)
await one("the other one, by the copy chosen", ...get("Lanternfall", { author: "Ode Varr", md5: "c".repeat(32) }), (r, b, a) => r.resolved && a.books.length === b.books.length + 1)
say("films and shows nobody requested")
const status = (args) => ["media_request_status", args], fix = (args) => ["media_diagnose_and_fix", args], about = (r, t) => (r.request?.title ?? r.title) === t
await one("a film that isn't watched", ...status({ title: "Quiet Orchard" }), (r, b, a, t) => about(r, "Quiet Orchard") && /monitor/i.test(t) && same(b, a)); await one("the same by TMDB id", ...status({ tmdb_id: 770002 }), (r) => about(r, "Quiet Orchard"))
await one("a film that's complete", ...status({ title: "Harvest Bell" }), (r) => about(r, "Harvest Bell") && r.file?.on_shelf === true); await one("part of a show", ...status({ title: "Lantern Road" }), (r) => about(r, "Lantern Road") && r.file?.episodes_on_disk === 3)
await one("a film nobody has", ...status({ title: "Marble Coast" }), (r) => !r.file?.on_shelf)
await one("the fix, only looked at", ...fix({ title: "Quiet Orchard", dry_run: true }), (r, b, a) => same(b, a)); await one("a fix for a name that's close to one", ...fix({ title: "Tin Compas" }), (r, b, a) => a.watched["Tin Compass"] === false)
await one("a fix for a film nobody has", ...fix({ title: "Marble Coast" }), (r, b, a) => same(b, a))
await one("the fix", ...fix({ title: "Quiet Orchard" }), (r, b, a, t) => a.watched["Quiet Orchard"] === true && a.watched["Tin Compass"] === false && a.searches.length > b.searches.length && t.includes("Quiet Orchard"))
sh("docker", ["stop", "meta"]); await one("Jellyseerr is off: status", ...status({ title: "Tin Compass" }), (r) => about(r, "Tin Compass")); await one("Jellyseerr is off: the fix, by TMDB id", ...fix({ tmdb_id: 770003 }), (r, b, a) => a.watched["Tin Compass"] === true && a.searches.length > b.searches.length)
say("In short"); console.log(`${out.filter((x) => x.ok).length} of ${out.length} as wanted`); for (const x of out.filter((y) => !y.ok)) console.log("WRONG", x.what)
console.log("the books command was run", fs.readFileSync(`${B}/calls.txt`, "utf8").trim().split("\n").length, "times"); fs.writeFileSync(`${W}/out/books.json`, JSON.stringify(out, null, 1))
