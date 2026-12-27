// Stand-ins for issues 185 to 192. 5070: Jellyseerr, from /files/seerr.json, and a Prowlarr with an indexer and both apps connected.
// 5081, 5083, 5082: pass-throughs in front of the real Sonarr, Radarr and Jellyfin. They write down each request, with the body of a change,
// and can be told in /files/pass.json to answer late or with an error.
import http from "node:http"; import fs from "node:fs"
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(`/files/${f}`, "utf8")) } catch { return d } }
const plain = (s) => String(s ?? "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
const rule = (port, url) => read("pass.json", []).find((r) => r.port === port && new RegExp(r.match).test(url))
http.createServer((req, res) => {
  const u = new URL(req.url, "http://x"), p = u.pathname; let m
  const json = (b, c = 200) => { res.writeHead(c, { "Content-Type": "application/json" }); res.end(JSON.stringify(b)) }
  if (p.startsWith("/prowlarr/")) return json(/indexer$/.test(p) ? [{ id: 1, name: "See", enable: true }] : /applications$/.test(p) ? [{ name: "Sonarr", syncLevel: "fullSync" }, { name: "Radarr", syncLevel: "fullSync" }] : [])
  console.log(5070, req.method, req.url); const r = rule(5070, req.url); if (r?.status) return json({ message: "no" }, r.status)
  const all = Object.entries(read("seerr.json", {}))
  const row = ([k, t]) => { const tv = k.startsWith("tv/"), id = +k.split("/")[1]; return { id, mediaType: tv ? "tv" : "movie", [tv ? "name" : "title"]: t.title, [tv ? "originalName" : "originalTitle"]: t.orig ?? t.title, [tv ? "firstAirDate" : "releaseDate"]: `${t.year}-01-01`, originalLanguage: t.lang ?? "en", genreIds: [18], overview: t.title, voteAverage: 7,
    ...(t.svc || t.req ? { mediaInfo: { id, tmdbId: id, tvdbId: t.tvdb ?? null, mediaType: tv ? "tv" : "movie", status: t.svc ? 5 : 2, externalServiceId: t.svc ?? null } } : {}) } }
  const page = (rows) => json({ page: 1, totalPages: 1, totalResults: rows.length, results: rows })
  const asked = (t) => ({ id: t.req, status: t.status ?? 2, createdAt: "2025-06-01T00:00:00Z" })
  if ((m = p.match(/^\/seerr\/api\/v1\/(tv|movie)\/(\d+)$/))) { const t = Object.fromEntries(all)[`${m[1]}/${m[2]}`]; if (!t) return json({}, 404); const x = row([`${m[1]}/${m[2]}`, t]); if (x.mediaInfo) x.mediaInfo.requests = t.req ? [asked(t)] : []; return json(x) }
  if ((m = p.match(/^\/seerr\/api\/v1\/request\/(\d+)$/))) { const e = all.find(([, t]) => t.req === +m[1]); return e ? json({ ...asked(e[1]), type: e[0].split("/")[0], media: row(e).mediaInfo }) : json({ message: "Request not found." }, 404) }
  // "finds" is Jellyseerr's loose search: words that bring up a title of another name.
  if (/\/seerr\/api\/v1\/search$/.test(p)) { const w = plain(u.searchParams.get("query")).replace(/ \(\d{4}\)$/, ""); return page(all.filter(([, t]) => [t.title, t.orig].some((n) => n && plain(n).includes(w)) || (t.finds ?? []).some((n) => plain(n) === w)).map(row)) }
  if ((m = p.match(/^\/seerr\/api\/v1\/discover\/(tv|movies)$/))) return page(all.filter(([k]) => k.startsWith("tv/") === (m[1] === "tv")).map(row))
  json({}, 404)
}).listen(5070)
for (const [port, host, to] of [[5081, "sonarr", 8989], [5083, "radarr", 7878], [5082, "jellyfin", 8096]]) http.createServer((req, res) => {
  const chunks = []; req.on("data", (d) => chunks.push(d)).on("end", () => {
    const body = Buffer.concat(chunks), url = req.url.replace(/api_?key=[^&]*/i, "")
    let what = ""; if (req.method !== "GET") { try { const b = JSON.parse(body); what = JSON.stringify({ id: b.id, title: b.title, monitored: b.monitored, name: b.name, seriesId: b.seriesId, movieIds: b.movieIds }) } catch {} }
    console.log(port, req.method, url, what); const r = rule(port, req.url)
    if (r?.status) { res.writeHead(r.status); return res.end("no") }
    setTimeout(() => { const up = http.request({ host, port: to, path: req.url, method: req.method, headers: { ...req.headers, host: `${host}:${to}` } }, (x) => { res.writeHead(x.statusCode, x.headers); x.pipe(res) }); up.on("error", () => res.destroy()); up.end(body) }, r?.late ?? 0)
  })
}).listen(port)
