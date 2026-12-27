// Stand-in for Prowlarr with one working indexer, and for that indexer itself (Torznab), offering one release of nothing we look for.
import http from "node:http"
const item = `<item><title>Something.Else.2020.1080p.WEB-DL.H264-SEE</title><guid>http://indexer:5056/1</guid><link>http://indexer:5056/1.torrent</link><pubDate>Mon, 01 Dec 2025 00:00:00 +0000</pubDate><size>1000000000</size><category>2000</category><category>5000</category><enclosure url="http://indexer:5056/1.torrent" length="1000000000" type="application/x-bittorrent"/><torznab:attr name="category" value="2000"/><torznab:attr name="category" value="5000"/><torznab:attr name="seeders" value="5"/></item>`
http.createServer((req, res) => {
  const u = new URL(req.url, "http://x"), json = (o) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)) }
  console.log(req.method, req.url)
  if (u.pathname === "/api/v1/indexer") return json([{ id: 1, name: "Stand-in", enable: true }])
  if (u.pathname === "/api/v1/applications") return json([{ id: 1, name: "Sonarr", syncLevel: "fullSync" }, { id: 2, name: "Radarr", syncLevel: "fullSync" }])
  if (u.pathname.startsWith("/api/v1/")) return json([])
  res.writeHead(200, { "Content-Type": "application/xml" })
  if (u.searchParams.get("t") === "caps") return res.end(`<?xml version="1.0"?><caps><server title="Stand-in"/><limits max="100" default="100"/><searching><search available="yes" supportedParams="q"/><tv-search available="yes" supportedParams="q,season,ep"/><movie-search available="yes" supportedParams="q"/></searching><categories><category id="2000" name="Movies"/><category id="5000" name="TV"/></categories></caps>`)
  res.end(`<?xml version="1.0"?><rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel><title>Stand-in</title>${item}</channel></rss>`)
}).listen(5056)
