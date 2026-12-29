// Asking again about a book just grabbed, over the released image, with a real Bookshelf, Prowlarr and qBittorrent. Old public-domain books, made-up files. Prints; judges nothing.
import fs from "node:fs"; import { spawn } from "node:child_process"; import readline from "node:readline"; import { env, HERE, http, say, sh, sleep, until, W } from "./lib.mjs"
const X = "0123456789abcdef0123456789abcdef", H = { "X-Api-Key": X }
const prowlarr = (p, o = {}) => http(`http://prowlarr:9696/api/v1${p}`, { ...o, headers: H }), shelf = (p, o = {}) => http(`http://127.0.0.1:8787/api/v1${p}`, { ...o, headers: H })
const step = async (label, fn) => { say(label); try { await fn() } catch (e) { console.log(`!! ${label} DID NOT RUN:`, e.stack.slice(0, 1800)) } }
const cut = (x, n = 1500) => JSON.stringify(x)?.slice(0, n)
fs.writeFileSync(`${W}/files/pass.json`, "[]")
const copies = [], offers = []
const make = (n, title, by, ext, broken) => { const i = copies.push([n, title, by, ext]) - 1; fs.mkdirSync(`${W}/files/${n}`, { recursive: true }); const file = `${W}/files/${n}/${n}.${ext}`
  if (ext === "m4b") sh("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=f=300:d=120", "-c:a", "aac", "-metadata", `album=${title}`, "-metadata", `title=${title}`, "-metadata", `artist=${by}`, "-f", "mp4", file])
  else sh("python3", ["-c", `import zipfile,sys
z=zipfile.ZipFile(sys.argv[1],"w");z.writestr("mimetype","application/epub+zip")
z.writestr("META-INF/container.xml",'<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="c.opf" media-type="application/oebps-package+xml"/></rootfiles></container>')
z.writestr("c.opf",'<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="i"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>'+sys.argv[2]+'</dc:title><dc:creator>'+sys.argv[3]+'</dc:creator><dc:identifier id="i">see${i}</dc:identifier><dc:language>en</dc:language></metadata><manifest><item id="a" href="a.html" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>')
z.writestr("a.html","<html><body>"+"made up ${i} "*20000+"</body></html>")`, file, title, by])
  const [, size] = sh("python3", [`${HERE}/torrent.py`, `${W}/files/${n}`, `${W}/files/book${i}.torrent`, "http://meta:5055/files/"]).trim().split(" "); offers.push(["7020", n, +size, broken ? "http://meta:5055/files/gone.torrent" : `http://meta:5055/files/book${i}.torrent`]); fs.writeFileSync(`${W}/files/offers.json`, JSON.stringify(offers)); sh("chmod", ["-R", "777", `${W}/files`]); return i }
make("Stoker Dracula retail EPUB", "Dracula", "Bram Stoker", "epub"); make("Stoker Dracula second EPUB", "Dracula", "Bram Stoker", "epub"); sh("chmod", ["-R", "777", `${W}/downloads`]); fs.mkdirSync(`${W}/media/books`, { recursive: true }); fs.chmodSync(`${W}/media/books`, 0o777)
sh("docker", ["run", "-d", "--name", "extra", "--network", "see", "-v", `${W}/files:/files:ro`, "-v", `${HERE}:/see229:ro`, "node:22-bookworm-slim", "node", "/see229/extra.mjs"])
fs.mkdirSync(`${W}/cfg/bookshelf`, { recursive: true }); fs.writeFileSync(`${W}/cfg/bookshelf/config.xml`, `<Config><ApiKey>${X}</ApiKey><AuthenticationMethod>External</AuthenticationMethod><AuthenticationRequired>DisabledForLocalAddresses</AuthenticationRequired><AnalyticsEnabled>False</AnalyticsEnabled><LogLevel>debug</LogLevel></Config>`); sh("chmod", ["-R", "777", `${W}/cfg/bookshelf`])
sh("docker", ["run", "-d", "--name", "bookshelf", "--network", "see", "-p", "8787:8787", "-e", "PUID=1001", "-e", "PGID=1001", "-v", `${W}/cfg/bookshelf:/config`, "-v", `${W}/media/books:/books`, "-v", `${W}/downloads:/downloads`, `ghcr.io/pennydreadful/bookshelf:${process.argv[2]}`])
await until("Bookshelf", () => shelf("/system/status")); console.log(cut(await shelf("/system/status"), 200))
await step("root folder, download client, indexer", async () => {
  console.log("profiles:", (await shelf("/qualityprofile")).map((p) => `${p.id} ${p.name}`).join())
  await shelf("/rootfolder", { method: "POST", body: { name: "Books", path: "/books", defaultQualityProfileId: 1, defaultMetadataProfileId: 1, defaultMonitorOption: "none", defaultNewItemMonitorOption: "none", defaultTags: [], isCalibreLibrary: false } })
  const x = (await shelf("/downloadclient/schema")).find((s) => s.implementation === "QBittorrent"); for (const f of x.fields) { if (f.name === "host") f.value = "qbit"; if (f.name === "port") f.value = 8080; if (f.name === "musicCategory") f.value = "books" } await shelf("/downloadclient", { method: "POST", body: { ...x, name: "qbit", enable: true, priority: 1, tags: [] } })
  await until("Prowlarr", () => prowlarr("/system/status"))
  const all = await prowlarr("/indexer/schema"), i = all.find((s) => s.implementation === "Torznab" && /generic/i.test(s.name ?? "")) ?? all.find((s) => s.implementation === "Torznab"); for (const f of i.fields) { if (f.name === "baseUrl") f.value = "http://extra:5070/torznab"; if (f.name === "apiPath") f.value = "/api"; if (f.name === "apiKey") f.value = "indexersecret" } await prowlarr("/indexer", { method: "POST", body: { ...i, name: "See", enable: true, appProfileId: 1, priority: 25, tags: [] } })
  const a = (await prowlarr("/applications/schema")).find((s) => s.implementation === "Readarr"); for (const f of a.fields) { if (f.name === "prowlarrUrl") f.value = "http://prowlarr:9696"; if (f.name === "baseUrl") f.value = "http://bookshelf:8787"; if (f.name === "apiKey") f.value = X } await prowlarr("/applications", { method: "POST", body: { ...a, name: "Bookshelf", syncLevel: "fullSync", tags: [] } })
  await sleep(8000); console.log("Bookshelf's indexers:", (await shelf("/indexer")).map((x) => x.name).join())
})

const t0 = Date.now(), at = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`
fs.writeFileSync(`${W}/bundle/mcp/media-credentials.json`, JSON.stringify({ sonarr: { url: "http://sonarr:8989", apiKey: X }, radarr: { url: "http://radarr:7878", apiKey: X }, jellyseerr: { url: "http://extra:5070/seerr", apiKey: "x" }, prowlarr: { url: "http://prowlarr:9696", apiKey: X }, bookshelf: { url: "http://bookshelf:8787", apiKey: X } }))
let n = 0
async function open() { // one running Butler program
  const id = `butler${++n}`, c = spawn("docker", ["run", "--rm", "-i", "--name", id, "--network", "see", "--user", "10001:10001", "--mount", `type=bind,src=${W}/bundle,dst=/home/ouro/AgentBundles/${env.AGENT}.ouro`, "--mount", `type=bind,src=${HERE},dst=/see229,ro`, "--entrypoint", "node", env.IMG, "/see229/session.cjs", env.AGENT], { stdio: ["pipe", "pipe", "inherit"] })
  const it = readline.createInterface({ input: c.stdout })[Symbol.asyncIterator](), next = async () => { for (;;) { const { value, done } = await it.next(); if (done) throw new Error("ended"); if (value.startsWith("@@")) return JSON.parse(value.slice(2)) } }
  await next()
  const ask = async (tool, args, quiet) => { const sent = at(); c.stdin.write(JSON.stringify({ tool, args }) + "\n"); const { result: r, seconds } = await next(); if (!quiet) console.log(`[${sent} +${seconds}s ${id}]`, tool, args.title ?? args.query, "|", args.guid?.slice(18) ?? "", "\n    ", cut(tool === "media_indexer_search" ? { count: r.count } : r, 1100)); return r }
  return { ask, end: () => c.stdin.end(), kill: () => sh("docker", ["kill", id]) }
}
const guid = (i) => `http://extra:5070/${copies[i][0]}`
const take = (b, i, title, author) => b.ask("media_release_grab", { kind: "book", guid: guid(i), indexer_id: 1, title: title ?? copies[i][1], author: author ?? copies[i][2] })
const look = async (id) => { const b = await shelf(`/book/${id}`).catch(() => null), q = (await shelf("/queue?includeUnknownAuthorItems=true&pageSize=50")).records.filter((r) => r.bookId === id), h = (await shelf(`/history?pageSize=200&sortKey=date&sortDirection=descending`)).records.filter((r) => r.bookId === id); return { files: b?.statistics?.bookFileCount, queue: q.map((r) => [r.title, r.status, r.trackedDownloadState]), history: h.map((r) => `${r.eventType} ${r.sourceTitle} ${r.date.slice(11, 19)}`) } }
const truth = async (id, why = "") => console.log(`   [${at()}] Bookshelf itself${why}:`, cut(await look(id), 1500))
// asks again and again, printing each answer, until the book is filed
const follow = async (b, i, id, { every = 1000, max = 40 } = {}) => { for (let k = 0; k < max; k++) { const r = await take(b, i); if (r.result === "already_there") break; await sleep(every) } await truth(id) }
const qbit = (p, body) => fetch(`http://qbit:8080/api/v2${p}`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) }).then(async (r) => `${r.status} ${await r.text()}`)

const A = await open()
let first; for (let k = 0; k < 8; k++) { await A.ask("media_indexer_search", { query: "stoker dracula" }); first = await take(A, 0); if (first.result === "grabbed") break; await sleep(90000) }
if (first.result !== "grabbed") { console.log("!! the public lookup never answered, so nothing could be grabbed"); process.exit(0) }
say("1. reported: the same copy straight away, then every second until it is filed")
const id0 = (await shelf("/book")).find((b) => /^dracula\.?$/i.test(b.title)).id; await follow(A, 0, id0)
const by = (await shelf("/author")).find((a) => /stoker/i.test(a.authorName))
const rest = (await shelf("/book")).filter((b) => b.authorId === by.id && !b.monitored && /^[\x20-\x7e]+$/.test(b.title)); console.log("his other books:", rest.map((b) => `${b.id} ${b.title}`).join(" | "))
// titles nothing else on the shelf could be taken for go first
const plain = (b) => !/^(dracula|drakula|dracula's guest)$/i.test(b.title), pool = [...rest.filter(plain), ...rest.filter((b) => !plain(b))]; let used = 0
const pick = async (tags, search, ext = "epub") => { const b = pool[used++]; if (!b) throw new Error("no book left"); const is = tags.map((t) => make(`Stoker ${t} ${ext === "m4b" ? "Unabridged M4B" : "EPUB"}`, b.title, by.authorName, ext)); await A.ask("media_indexer_search", { query: `stoker ${search}` }); return [b, ...is] }

await step("2. another copy of the book, straight after", async () => { const [b, i, j] = await pick(["pear one", "pear two"], "pear"); await take(A, i); await take(A, j); await follow(A, j, b.id) })
await step("3. the Butler restarted straight after the grab", async () => { const [b, i] = await pick(["plum one"], "plum"); const C = await open(), D = await open(); await C.ask("media_indexer_search", { query: "stoker plum" }, true); await take(C, i); C.kill(); await take(D, i); await follow(D, i, b.id); D.end() })
await step("4. a slow download, and then somebody removes it", async () => { const [b, i, j] = await pick(["lime one", "lime two"], "lime"); console.log("   limit:", await qbit("/transfer/setDownloadLimit", { limit: "1024" })); const g = await take(A, i), h = g.download_id?.toLowerCase(); const start = Date.now(); await follow(A, i, b.id, { every: 4000, max: 6 })
  while (Date.now() - start < 135000) await sleep(1000); console.log("   over two minutes since the grab"); await take(A, i); await truth(b.id)
  console.log("   removed from qBittorrent:", await qbit("/torrents/delete", { hashes: h, deleteFiles: "true" })); await qbit("/transfer/setDownloadLimit", { limit: "0" }); await take(A, i); await sleep(15000); await truth(b.id); await take(A, i); await take(A, j); await follow(A, j, b.id, { every: 5000, max: 12 }) })
await step("5. a bad copy thrown out in Bookshelf soon after the grab, and another asked for", async () => { const [b, i, j] = await pick(["nut one", "nut two"], "nut"); await qbit("/transfer/setDownloadLimit", { limit: "1024" }); await take(A, i); const q = await until("it to be listed", async () => (await shelf("/queue?includeUnknownAuthorItems=true&pageSize=50")).records.find((r) => r.bookId === b.id), { every: 1000 }); await shelf(`/queue/${q.id}?removeFromClient=true&blocklist=true&skipRedownload=true`, { method: "DELETE" }); await truth(b.id, ", thrown out"); await qbit("/transfer/setDownloadLimit", { limit: "0" }); await take(A, i); await take(A, j); await follow(A, j, b.id, { every: 5000, max: 40 }) })
await step("6. a copy in a format the household doesn't take, with nothing grabbed", async () => { const [b, i] = await pick(["melon"], "melon", "m4b"); await take(A, i); await take(A, i); await truth(b.id) })
await step("7. Bookshelf took a copy by itself, then the Butler is asked", async () => { const [b, i] = await pick(["kiwi one"], "kiwi"); await shelf("/book/monitor", { method: "PUT", body: { bookIds: [b.id], monitored: true } }); const r = await shelf("/release/push", { method: "POST", body: { title: `Bram Stoker - ${b.title} [EPUB]`, downloadUrl: `http://meta:5055/files/book${i}.torrent`, protocol: "torrent", publishDate: "2026-10-01T00:00:00Z", indexer: "See" } }).catch((e) => e.message); console.log("   pushed:", cut(r?.[0] ? { approved: r[0].approved, rejections: r[0].rejections } : r, 500)); await truth(b.id); await follow(A, i, b.id) })
await step("8. two people ask at the same moment", async () => { const [b, i] = await pick(["fig one"], "fig"); const C = await open(); await C.ask("media_indexer_search", { query: "stoker fig" }, true); await Promise.all([take(A, i), take(C, i)]); await truth(b.id); await follow(A, i, b.id); C.end() })
A.end()
console.log(sh("find", [`${W}/media/books`, "-type", "f"]))
