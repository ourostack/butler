// Stand-in for the title catalogues (Sonarr's and Radarr's, and TMDB as Jellyseerr passes it on), and a file server for torrents.
import http from "node:http"; import https from "node:https"; import fs from "node:fs"
const day = (i) => new Date(Date.UTC(2025, 0, i + 1)).toISOString().slice(0, 10)
const eps = (show, list) => list.map(([s, e, t], i) => ({ tvdbShowId: show, tvdbId: show * 100 + i + 1, seasonNumber: s, episodeNumber: e, title: t, airDate: day(i), airDateUtc: `${day(i)}T02:00:00Z`, runtime: 3, overview: "" }))
const show = (id, tmdbId, title, lang, list) => ({ tvdbId: id, tmdbId, title, overview: title, slug: title.toLowerCase().replaceAll(" ", "-"), originalCountry: lang === "ita" ? "ita" : "usa", originalLanguage: lang, language: "eng", firstAired: "2025-01-01", lastAired: "2025-01-20", status: "Ended", runtime: 3, network: "None", genres: ["Drama"], rating: { count: 1, value: "7" }, alternativeTitles: [], actors: [], images: [], malIds: [], aniListIds: [], seasons: [...new Set(list.map((x) => x[0]))].map((seasonNumber) => ({ seasonNumber, images: [] })), episodes: eps(id, list) })
const shows = [
  show(990001, 880001, "Lantern Road", "eng", [[1, 1, "The Gate"], [1, 2, "The Frost"], [1, 3, "The Well"], [1, 4, "The Orchard Wall"], [1, 5, "The Ferry Bell"], [1, 6, "The Long Table"], [1, 7, "The Blue Door"], [1, 8, "The Last Lamp"], [2, 1, "The Return"], [2, 2, "The Quarry"]]),
  show(990002, 880002, "Copper Lane", "eng", Array.from({ length: 12 }, (_, i) => [1, i + 1, `Chapter ${"ABCDEFGHIJKL"[i]}`])),
  show(990004, 880004, "Slate Harbor", "eng", [[1, 1, "The Slip"], [1, 2, "The Mooring"], [1, 3, "The Tide Table"]]),
  show(990005, 880005, "Fern Valley", "eng", [[1, 1, "The Path"], [1, 2, "The Brook"]]),
  show(990006, 880006, "Long Meadow", "eng", Array.from({ length: +(process.env.LONG || 110) }, (_, i) => [1, i + 1, `Day ${i + 1}`])),
  show(990007, 880007, "Birch Point", "eng", [[1, 1, "The Cabin"], [1, 2, "The Jetty"]]),
  show(990008, 880008, "Twin Bells", "eng", [[1, 1, "The First Bell"], [1, 2, "The Second Bell"]]),
  show(990010, 880010, "Kite Parade", "eng", [[1, 1, "One"], [1, 2, "Two"]]),
  show(990003, 880003, "Strada Lontana", "ita", [[1, 1, "Il Ponte"], [1, 2, "La Riva"]]),
]
const film = (id, title, lang, tmdbLang = lang) => ({ tmdbLang, TmdbId: id, ImdbId: null, Title: title, Overview: title, Tagline: "", OriginalTitle: title, OriginalLanguage: lang, TitleSlug: String(id), Runtime: 3, Popularity: 1, Year: 2024, InCinema: "2024-02-01T00:00:00Z", DigitalRelease: "2024-04-01T00:00:00Z", PhysicalRelease: null, Images: [], Ratings: [], MovieRatings: { Tmdb: { Count: 1, Value: 7, Type: "User" } }, Genres: ["Drama"], Keywords: [], Collection: null, Homepage: "", YoutubeTrailerId: "", AlternativeTitles: [], Translations: [], Studio: "None", Certifications: [], Credits: { Cast: [], Crew: [] }, Recommendations: [], Status: "Released" })
const films = [film(770001, "The Paper Harbour", "en"), film(770002, "Quiet Orchard", "en"), film(770003, "Tin Compass", "en"), film(770004, "Il Faro Spento", "it"), film(770005, "The Glass Ferry", "en"), film(770006, "Blue Kite Hill", "en", "tl"), film(770008, "Lago Nero", "it"), film(770009, "Harvest Bell", "en"), film(770010, "Cobalt Pier", "en"), film(770011, "Silver Monsoon", "en", "tl"), film(770012, "Willow Gate", "it"), film(770013, "Marble Coast", "en"), film(770014, "Winter Ferryman", "en"), film(770015, "Little Beacon", "en"), film(770007, "Amber Signal", "en"), film(770016, "Stone Lantern", "en"), film(770017, "Night Tram", "en"), film(770018, "Oak Whistle", "en"), film(770019, "Paper Moth", "en"), film(770020, "Grey Heron", "en"), film(770021, "Red Kettle", "en"), film(770022, "Notte Lunga", "it"), film(770023, "Sera Quieta", "it"), { ...film(770024, "Night Tram", "en"), Year: 2019, InCinema: "2019-02-01T00:00:00Z", DigitalRelease: "2019-04-01T00:00:00Z" }]
// Which titles were asked for in Jellyseerr, by TMDB id: { "tv/880001": <Sonarr's id> }. Written by the test; no file means none.
const asked = () => { try { return JSON.parse(fs.readFileSync("/files/asked.json", "utf8")) } catch { return {} } }
const media = (kind, tmdb) => { const svc = asked()[`${kind}/${tmdb}`]; return svc ? { mediaInfo: { id: tmdb, tmdbId: tmdb, tvdbId: kind === "tv" ? shows.find((x) => x.tmdbId === tmdb)?.tvdbId : null, mediaType: kind, status: 3, externalServiceId: svc, requests: [{ id: tmdb, status: 2, createdAt: "2025-06-01T00:00:00Z" }] } } : {} }
const send = (res, code, body) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)) }
const handler = (port) => (req, res) => {
  const p = new URL(req.url, "http://x").pathname; let m
  console.log(port, req.method, req.headers.host, req.url)
  if ((m = p.match(/^\/v1\/tvdb\/shows\/en\/(\d+)$/))) { const s = shows.find((x) => x.tvdbId === +m[1]); return s ? send(res, 200, s) : send(res, 404, {}) }
  if (/\/v1\/movie\/bulk/.test(p)) { let b = ""; req.on("data", (d) => b += d).on("end", () => send(res, 200, films.filter((f) => JSON.parse(b || "[]").includes(f.TmdbId)))); return }
  if ((m = p.match(/^\/v1\/movie\/(\d+)$/))) { const f = films.find((x) => x.TmdbId === +m[1]); return f ? send(res, 200, f) : send(res, 404, {}) }
  if ((m = p.match(/^\/api\/v1\/movie\/(\d+)$/))) { const f = films.find((x) => x.TmdbId === +m[1]); return f ? send(res, 200, { id: f.TmdbId, title: f.Title, originalLanguage: f.tmdbLang, ...media("movie", f.TmdbId) }) : send(res, 404, {}) }
  if ((m = p.match(/^\/api\/v1\/tv\/(\d+)$/))) { const s = shows.find((x) => x.tmdbId === +m[1]); return s ? send(res, 200, { id: s.tmdbId, name: s.title, originalLanguage: { eng: "en", ita: "it" }[s.originalLanguage], ...media("tv", s.tmdbId) }) : send(res, 404, {}) }
  if ((m = p.match(/^\/api\/v1\/request\/(\d+)$/))) { const k = Object.keys(asked()).find((x) => x.endsWith(`/${m[1]}`)); return k ? send(res, 200, { id: +m[1], status: 2, createdAt: "2025-06-01T00:00:00Z", type: k.split("/")[0], media: media(k.split("/")[0], +m[1]).mediaInfo }) : send(res, 404, {}) }
  if (/^\/api\/v1\/search/.test(p)) {
    // Slate Harbor was asked for, but the search misses it, so he has to find it through his own libraries
    const q = (new URL(req.url, "http://x").searchParams.get("query") ?? "").toLowerCase()
    const results = q ? [...shows.filter((x) => x.title !== "Slate Harbor" && x.title.toLowerCase().includes(q)).map((x) => ({ id: x.tmdbId, mediaType: "tv", name: x.title, firstAirDate: "2025-01-01", ...media("tv", x.tmdbId) })), ...films.filter((x) => x.Title.toLowerCase().includes(q)).map((x) => ({ id: x.TmdbId, mediaType: "movie", title: x.Title, releaseDate: "2024-02-01", ...media("movie", x.TmdbId) }))] : []
    return send(res, 200, { page: 1, totalPages: 1, totalResults: results.length, results }) }
  if (/^\/api\/v1\/(search|request)/.test(p)) return send(res, 200, { page: 1, totalPages: 1, totalResults: 0, results: [], pageInfo: { pages: 1, results: 0 } })
  if (p.startsWith("/files/")) {
    const f = "/files/" + decodeURIComponent(p.slice(7)); if (f.includes("..") || !fs.existsSync(f)) return send(res, 404, {})
    const size = fs.statSync(f).size; const r = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? ""); const a = r ? +r[1] : 0; const b = r && r[2] ? +r[2] : size - 1
    res.writeHead(r ? 206 : 200, { "Content-Type": "application/octet-stream", "Content-Length": b - a + 1, "Accept-Ranges": "bytes", ...(r ? { "Content-Range": `bytes ${a}-${b}/${size}` } : {}) }); return fs.createReadStream(f, { start: a, end: b }).pipe(res)
  }
  send(res, 404, {})
}
https.createServer({ key: fs.readFileSync("/tls/key.pem"), cert: fs.readFileSync("/tls/cert.pem") }, handler(443)).listen(443)
http.createServer(handler(5055)).listen(5055)
