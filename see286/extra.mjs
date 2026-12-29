// Stand-ins for issue 182: Jellyseerr's search, browse and title pages (from /files/seerr.json), Prowlarr, and a pass-through in front of the real
// Jellyfin (5082) and Sonarr (5081) that writes down each request and can be told, in /files/pass.json, to answer late or with an error.
import http from "node:http"; import fs from "node:fs"
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(`/files/${f}`, "utf8")) } catch { return d } }
const made = []
http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x"), p = u.pathname, q = u.searchParams; console.log("5070", req.method, req.url); let m
  const json = (b, c = 200) => { res.writeHead(c, { "Content-Type": "application/json" }); res.end(JSON.stringify(b)) }
  if (p === "/torznab/api") { // an indexer Sonarr and Radarr really search; what it has is never what they want
    res.writeHead(200, { "Content-Type": "application/xml" }); if (q.get("t") === "caps") return res.end(`<?xml version="1.0"?><caps><server title="See"/><limits max="100" default="50"/><searching><search available="yes" supportedParams="q"/><tv-search available="yes" supportedParams="q,season,ep,tvdbid"/><movie-search available="yes" supportedParams="q,tmdbid"/></searching><categories><category id="5000" name="TV"><subcat id="5030" name="SD"/><subcat id="5040" name="HD"/></category><category id="2000" name="Movies"><subcat id="2040" name="HD"/></category></categories></caps>`)
    return res.end(`<?xml version="1.0"?><rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel><title>See</title>${[["5040", "Quiet.Plank.S01E01.1080p.WEB.h264-NONE"], ["2040", "Quiet.Plank.2001.1080p.WEB.h264-NONE"]].map(([c, t]) => `<item><title>${t}</title><guid>http://extra:5070/${t}</guid><link>http://extra:5070/${t}.torrent</link><pubDate>Thu, 01 Oct 2026 00:00:00 GMT</pubDate><size>1000000000</size><category>${c}</category><enclosure url="http://extra:5070/${t}.torrent" length="1000000000" type="application/x-bittorrent"/><torznab:attr name="category" value="${c}"/><torznab:attr name="seeders" value="5"/><torznab:attr name="peers" value="6"/></item>`).join("")}</channel></rss>`)
  }
  if (p.startsWith("/prowlarr/")) return json(/indexer$/.test(p) ? [{ id: 1, name: "See", enable: true }] : /applications$/.test(p) ? [{ name: "Sonarr", syncLevel: "fullSync" }, { name: "Radarr", syncLevel: "fullSync" }] : [])
  const all = Object.entries(read("seerr.json", {})), info = (t) => t.asked ? { mediaInfo: { id: 2, tmdbId: t.asked, tvdbId: t.tvdb ?? null, status: 3, externalServiceId: null } } : t.svc ? { mediaInfo: { id: 1, tvdbId: t.tvdb ?? null, status: 5, externalServiceId: t.svc } } : {}
  const row = ([k, t]) => { const tv = k.startsWith("tv/"); return { id: +k.split("/")[1], mediaType: tv ? "tv" : "movie", [tv ? "name" : "title"]: t.title, [tv ? "firstAirDate" : "releaseDate"]: `${t.year}-01-01`, originalLanguage: t.lang, [tv ? "originalName" : "originalTitle"]: t.orig ?? t.title, genreIds: [18], overview: "Made up.", voteAverage: 7, ...info(t) } }
  // A request is really taken and remembered, until /forget. /made says what was asked for. A rule for 5070 with a path makes a page late or fail.
  if (p === "/made") return json(made)
  if (p === "/forget") { made.length = 0; return json([]) }
  const bad = read("pass.json", []).find((r) => r.port === 5070 && r.page && new RegExp(r.page).test(p)); if (bad?.status) return json({ message: "Something went wrong." }, bad.status); if (bad?.late) return void setTimeout(() => json({}, 500), bad.late)
  if (req.method === "POST" && /\/seerr\/api\/v1\/request$/.test(p)) { let b = ""; return void req.on("data", (d) => b += d).on("end", () => { const x = JSON.parse(b), id = 500 + made.length, k = `${x.mediaType}/${x.mediaId}`, t = read("seerr.json", {})[k]; made.push({ ...x, id, title: t?.title ?? null }); json({ id, status: 2, type: x.mediaType, createdAt: "2026-01-01T00:00:00Z", media: { id: 9, tmdbId: x.mediaId, tvdbId: t?.tvdb ?? null, status: 3, externalServiceId: null } }, 201) }) }
  const page = (rows) => json({ page: 1, totalPages: 1, totalResults: rows.length, results: rows })
  if ((m = p.match(/^\/seerr\/api\/v1\/(tv|movie)\/(\d+)$/))) { const t = Object.fromEntries(all)[`${m[1]}/${m[2]}`]; if (!t) return json({}, 404); const r = row([`${m[1]}/${m[2]}`, t]); if (r.mediaInfo) r.mediaInfo.requests = [{ id: t.asked ? 77 : +m[2], status: 2, createdAt: "2025-06-01T00:00:00Z" }]; return json(r) }
  if ((m = p.match(/^\/seerr\/api\/v1\/request\/(\d+)$/))) { const hit = all.find(([k, t]) => (t.asked ? 77 : t.svc ? +k.split("/")[1] : -1) === +m[1]); if (!hit) return json({ message: "Request not found." }, 404)
    const [k, t] = hit, tv = k.startsWith("tv/"); return json({ id: +m[1], status: 2, type: tv ? "tv" : "movie", createdAt: "2025-06-01T00:00:00Z", media: { id: 1, tmdbId: +k.split("/")[1], tvdbId: t.tvdb ?? null, mediaType: tv ? "tv" : "movie", status: t.asked ? 3 : 5, externalServiceId: t.svc ?? null } }) }
  if (/\/seerr\/api\/v1\/request$/.test(p)) return json({ pageInfo: { pages: 1, results: 1 }, results: all.filter(([, t]) => t.asked).map(([, t]) => ({ id: 77, status: 2, type: "tv", createdAt: "2025-06-01T00:00:00Z", media: { id: 2, tmdbId: t.asked, tvdbId: t.tvdb, mediaType: "tv", status: 3 } })) })
  // Every word asked for must be in the title, as it stands: nothing is taken off first. "down" in pass.json makes it fail.
  if (/\/seerr\/api\/v1\/search$/.test(p)) { if (read("pass.json", []).some((r) => r.port === 5070 && !r.loose && !r.keep)) return json({ message: "down" }, 500)
    const rule = read("pass.json", []).find((r) => r.port === 5070 && r.keep), asked = q.get("query") ?? ""
    if (rule?.second && !rule.waited && !/[^\p{L}\p{N}\s]/u.test(asked)) { if (rule.second === "fail") return json({ message: "down" }, 500); if (rule.second === "cut") return req.socket.destroy(); if (rule.second === "junk") return void res.end("<html>busy</html>"); await new Promise((ok) => setTimeout(ok, rule.second)) }
    const w = (q.get("query") ?? "").toLowerCase().split(/\s+/).filter(Boolean); const people = rule?.person ? [{ id: 7, mediaType: "person", name: asked.replace(/[^\p{L}\p{N}\s]/gu, " ").trim(), knownFor: [] }] : []; return page([...people, ...all.filter(([, t]) => { const n = `${t.title} ${t.orig ?? ""}`.toLowerCase().split(/\s+/); return w.length && w[read("pass.json", []).some((r) => r.loose) ? "some" : "every"]((x) => n.some((y) => y.startsWith(x))) }).map(row)]) }
  if ((m = p.match(/^\/seerr\/api\/v1\/discover\/(tv|movies)$/))) return page(all.filter(([k]) => k.startsWith("tv/") === (m[1] === "tv")).map(row))
  json({}, 404)
}).listen(5070)
for (const [port, host, to] of [[5081, "sonarr", 8989], [5082, "jellyfin", 8096], [5083, "radarr", 7878]]) http.createServer((req, res) => {
  console.log(port, req.method, req.url.replace(/api_?key=[^&]*/i, "")); const rule = read("pass.json", []).find((r) => r.port === port && new RegExp(r.match).test(req.url))
  if (port !== 5082 && req.method === "GET" && /^\/api\/v3\/health(\?|$)/.test(req.url) && !rule) { res.writeHead(200, { "Content-Type": "application/json" }); return res.end("[]") } // as with a working indexer, or no fix is ever tried
  if (rule?.status) { res.writeHead(rule.status); return res.end("no") }
  setTimeout(() => { const up = http.request({ host, port: to, path: req.url, method: req.method, headers: { ...req.headers, host: `${host}:${to}` } }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res) }); up.on("error", () => res.destroy()); req.pipe(up) }, rule?.late ?? 0)
}).listen(port)
