// Stand-ins for issue 182: Jellyseerr's search, browse and title pages (from /files/seerr.json), Prowlarr, and a pass-through in front of the real
// Jellyfin (5082) and Sonarr (5081) that writes down each request and can be told, in /files/pass.json, to answer late or with an error.
import http from "node:http"; import fs from "node:fs"
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(`/files/${f}`, "utf8")) } catch { return d } }
http.createServer((req, res) => {
  const u = new URL(req.url, "http://x"), p = u.pathname, q = u.searchParams; console.log("5070", req.method, req.url); let m
  const json = (b, c = 200) => { res.writeHead(c, { "Content-Type": "application/json" }); res.end(JSON.stringify(b)) }
  if (p.startsWith("/prowlarr/")) return json(/indexer$/.test(p) ? [{ id: 1, name: "See", enable: true }] : /applications$/.test(p) ? [{ name: "Sonarr", syncLevel: "fullSync" }, { name: "Radarr", syncLevel: "fullSync" }] : [])
  const all = Object.entries(read("seerr.json", {})), info = (t) => t.svc ? { mediaInfo: { id: 1, tvdbId: t.tvdb ?? null, status: 5, externalServiceId: t.svc } } : {}
  const row = ([k, t]) => { const tv = k.startsWith("tv/"); return { id: +k.split("/")[1], mediaType: tv ? "tv" : "movie", [tv ? "name" : "title"]: t.title, [tv ? "firstAirDate" : "releaseDate"]: `${t.year}-01-01`, originalLanguage: t.lang, genreIds: [18], overview: t.title, voteAverage: 7, ...info(t) } }
  const page = (rows) => json({ page: 1, totalPages: 1, totalResults: rows.length, results: rows })
  if ((m = p.match(/^\/seerr\/api\/v1\/(tv|movie)\/(\d+)$/))) { const t = Object.fromEntries(all)[`${m[1]}/${m[2]}`]; if (!t) return json({}, 404); const r = row([`${m[1]}/${m[2]}`, t]); if (r.mediaInfo) r.mediaInfo.requests = [{ id: +m[2], status: 2, createdAt: "2025-06-01T00:00:00Z" }]; return json(r) }
  if (/\/seerr\/api\/v1\/search$/.test(p)) { const w = (q.get("query") ?? "").toLowerCase().replace(/ \(\d{4}\)$/, ""); return page(all.filter(([, t]) => [t.title, ...(t.also ?? [])].some((n) => n.toLowerCase().includes(w))).map(row)) }
  if ((m = p.match(/^\/seerr\/api\/v1\/discover\/(tv|movies)$/))) return page(all.filter(([k]) => k.startsWith("tv/") === (m[1] === "tv")).map(row))
  json({}, 404)
}).listen(5070)
for (const [port, host, to] of [[5081, "sonarr", 8989], [5082, "jellyfin", 8096]]) http.createServer((req, res) => {
  console.log(port, req.method, req.url.replace(/api_?key=[^&]*/i, "")); const rule = read("pass.json", []).find((r) => r.port === port && new RegExp(r.match).test(req.url))
  if (rule?.status) { res.writeHead(rule.status); return res.end("no") }
  setTimeout(() => { const up = http.request({ host, port: to, path: req.url, method: req.method, headers: { ...req.headers, host: `${host}:${to}` } }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res) }); up.on("error", () => res.destroy()); req.pipe(up) }, rule?.late ?? 0)
}).listen(port)
