// More stand-ins: Jellyseerr with its requests, Prowlarr, and an indexer (Torznab) whose releases are /files/indexer.json.
import http from "node:http"; import fs from "node:fs"
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(`/files/${f}`, "utf8")) } catch { return d } }
const x = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;")
http.createServer((req, res) => {
  const u = new URL(req.url, "http://x"), p = u.pathname, q = u.searchParams; console.log(req.method, req.url); let m
  const json = (b, c = 200) => { res.writeHead(c, { "Content-Type": "application/json" }); res.end(JSON.stringify(b)) }
  if (p.startsWith("/prowlarr/")) return json(/indexer$/.test(p) ? [{ id: 1, name: "See", enable: true }] : /applications$/.test(p) ? [{ name: "Sonarr", syncLevel: "fullSync" }, { name: "Radarr", syncLevel: "fullSync" }] : [])
  if ((m = p.match(/^\/seerr\/api\/v1\/(tv|movie)\/(\d+)$/))) { const t = read("seerr.json", {})[`${m[1]}/${m[2]}`]; return t ? json({ id: +m[2], [m[1] === "tv" ? "name" : "title"]: t.title, originalLanguage: t.lang, mediaInfo: { id: 1, tmdbId: +m[2], tvdbId: t.tvdb ?? null, status: 5, externalServiceId: t.svc, requests: [{ id: +m[2], status: 2, createdAt: "2025-06-01T00:00:00Z" }] } }) : json({}, 404) }
  if (/\/seerr\/api\/v1\/search$/.test(p)) { const w = (q.get("query") ?? "").toLowerCase(); return json({ page: 1, totalPages: 1, results: Object.entries(read("seerr.json", {})).filter(([, t]) => t.title.toLowerCase().includes(w)).map(([k, t]) => ({ id: +k.split("/")[1], mediaType: k.split("/")[0], title: t.title, name: t.title, mediaInfo: { status: 5 } })) }) }
  if (p === "/torznab/api") {
    res.writeHead(200, { "Content-Type": "application/xml" })
    if (q.get("t") === "caps") return res.end('<?xml version="1.0"?><caps><server title="See"/><limits max="100" default="100"/><searching><search available="yes" supportedParams="q"/><tv-search available="yes" supportedParams="q,season,ep"/><movie-search available="yes" supportedParams="q"/></searching><categories><category id="2000" name="Movies"><subcat id="2040" name="HD"/></category><category id="5000" name="TV"><subcat id="5040" name="HD"/></category></categories></caps>')
    const tv = q.get("t") === "tvsearch" || /^5/.test(q.get("cat") ?? "")
    const s = q.get("season"), e = q.get("ep"), tag = s ? `S${s.padStart(2, "0")}${e ? `E${e.padStart(2, "0")}` : ""}` : "", words = (q.get("q") ?? "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
    const hit = read("indexer.json", []).filter((r) => (r.cat < 5000) !== tv && words.every((w) => r.title.toLowerCase().includes(w)) && r.title.includes(tag))
    return res.end(`<?xml version="1.0"?><rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel><title>See</title>${(hit.length || q.get("q") || s ? hit : read("indexer.json", []).filter((r) => (r.cat < 5000) !== tv)).map((r) => `<item><title>${x(r.title)}</title><guid>http://meta:5055/files/${r.file}</guid><link>http://extra:5070/get/${r.file}</link><pubDate>${new Date(Date.now() - 36e5).toUTCString()}</pubDate><size>${r.size}</size><category>${r.cat}</category><enclosure url="http://extra:5070/get/${r.file}" length="${r.size}" type="application/x-bittorrent"/><torznab:attr name="category" value="${r.cat}"/><torznab:attr name="seeders" value="9"/><torznab:attr name="peers" value="12"/></item>`).join("")}</channel></rss>`)
  }
  if (p.startsWith("/get/")) { const f = `/files/${p.slice(5).replaceAll("/", "")}`; if (!fs.existsSync(f)) return json({}, 404); res.writeHead(200, { "Content-Type": "application/x-bittorrent" }); return res.end(fs.readFileSync(f)) }
  // Jellyfin that never answers in time
  if (p.startsWith("/slow/")) return setTimeout(() => json({ Items: [] }), 60000)
  json({}, 404)
}).listen(5070)
