// Stand-in for the title catalogues (Sonarr's and Radarr's, and TMDB as Jellyseerr passes it on), and a file server for torrents.
import http from "node:http"; import https from "node:https"; import fs from "node:fs"
const eps = (show, list) => list.map(([s, e, t], i) => ({ tvdbShowId: show, tvdbId: show * 100 + i + 1, seasonNumber: s, episodeNumber: e, title: t, airDate: `2025-01-${String(i + 1).padStart(2, "0")}`, airDateUtc: `2025-01-${String(i + 1).padStart(2, "0")}T02:00:00Z`, runtime: 3, overview: "" }))
const show = (id, tmdbId, title, lang, list) => ({ tvdbId: id, tmdbId, title, overview: title, slug: title.toLowerCase().replaceAll(" ", "-"), originalCountry: lang === "ita" ? "ita" : "usa", originalLanguage: lang, language: "eng", firstAired: "2025-01-01", lastAired: "2025-01-20", status: "Ended", runtime: 3, network: "None", genres: ["Drama"], rating: { count: 1, value: "7" }, alternativeTitles: [], actors: [], images: [], malIds: [], aniListIds: [], seasons: [...new Set(list.map((x) => x[0]))].map((seasonNumber) => ({ seasonNumber, images: [] })), episodes: eps(id, list) })
const shows = [
  show(990001, 880001, "Lantern Road", "eng", [[1, 1, "The Gate"], [1, 2, "The Frost"], [1, 3, "The Well"], [1, 4, "The Orchard Wall"], [1, 5, "The Ferry Bell"], [1, 6, "The Long Table"], [1, 7, "The Blue Door"], [1, 8, "The Last Lamp"], [2, 1, "The Return"], [2, 2, "The Quarry"]]),
  show(990002, 880002, "Copper Lane", "eng", Array.from({ length: 12 }, (_, i) => [1, i + 1, `Chapter ${"ABCDEFGHIJKL"[i]}`])),
  show(990003, 880003, "Strada Lontana", "ita", [[1, 1, "Il Ponte"], [1, 2, "La Riva"]]),
  // For issue 182: two shows with one name, years apart, and one that nobody has added.
  { ...show(990004, 880004, "Hollow Bay", "eng", [[1, 1, "Tide"]]), firstAired: "2005-01-01" }, { ...show(990005, 880005, "Hollow Bay (2021)", "eng", [[1, 1, "Ebb"]]), firstAired: "2021-01-01" },
  { ...show(990007, 880007, "The Glass Ferry", "eng", [[1, 1, "Slip"]]), overview: "A show with a film's name." }, show(990006, 880006, "Copper Lanes", "eng", [[1, 1, "One"]]),
]
const film = (id, title, lang, tmdbLang = lang) => ({ tmdbLang, TmdbId: id, ImdbId: null, Title: title, Overview: title, Tagline: "", OriginalTitle: title, OriginalLanguage: lang, TitleSlug: String(id), Runtime: 3, Popularity: 1, Year: 2024, InCinema: "2024-02-01T00:00:00Z", DigitalRelease: "2024-04-01T00:00:00Z", PhysicalRelease: null, Images: [], Ratings: [], MovieRatings: { Tmdb: { Count: 1, Value: 7, Type: "User" } }, Genres: ["Drama"], Keywords: [], Collection: null, Homepage: "", YoutubeTrailerId: "", AlternativeTitles: [], Translations: [], Studio: "None", Certifications: [], Credits: { Cast: [], Crew: [] }, Recommendations: [], Status: "Released" })
const films = [film(770001, "The Paper Harbour", "en"), film(770002, "Quiet Orchard", "en"), film(770003, "Tin Compass", "en"), film(770004, "Il Faro Spento", "it"), film(770005, "The Glass Ferry", "en"), film(770006, "Blue Kite Hill", "en", "tl"), film(770007, "Amber Signal", "en"),
  // For issue 182.
  film(770008, "Amber Signals", "en"), film(770009, "Silver Mill", "en"), film(770010, "Silver Gate", "en"), film(770011, "Silver Oak", "en"), { ...film(770012, "Lost Weather", "en"), Overview: "A travelling theatre of marionettes crosses the mountains." }]
const send = (res, code, body) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)) }
shows.find((x) => x.tvdbId === 990002).overview = "Two sisters keep a repair shop."
// For issues 185 to 192: titles that differ by country, by a word or a number, and episodes that haven't aired yet. eps: [season, episode, days from today].
const day = (d) => new Date(Date.now() + d * 864e5).toISOString()
const later = (id, tmdb, title, year, list) => { const s = show(id, tmdb, title, "eng", list.map(([a, b]) => [a, b, `Part ${a}.${b}`])); s.firstAired = `${year}-01-01`; s.status = "Continuing"; s.episodes.forEach((e, i) => { const d = list[i][2]; if (d !== undefined) { e.airDate = day(d).slice(0, 10); e.airDateUtc = day(d) } }); return s }
shows.push(
  later(990020, 880020, "Marble Street", 2025, [[1, 1], [1, 2], [1, 3], [1, 4], [1, 5], [1, 6], [1, 7], [1, 12, 7]]),
  later(990021, 880021, "Bright Harbour (UK)", 2001, [[1, 1], [1, 2]]), later(990022, 880022, "Bright Harbour (US)", 2005, [[1, 1], [7, 1], [7, 2]]),
  later(990023, 880023, "Comet Wars The Long Siege", 2008, [[1, 1], [1, 2]]), later(990024, 880024, "Winter Ferry", 2020, [[1, 1], [1, 2]]),
  later(990025, 880025, "Ember Vale", 2019, [[1, 1], [1, 2]]), later(990026, 880026, "Answer 1988", 2015, [[1, 1], [1, 2]]), later(990027, 880027, "Answer", 2012, [[1, 1], [1, 2]]))
films.push(film(770020, "Winter Season 2", "en"), film(770021, "Iron Race 2000", "en"), film(770022, "Paper Runner 2049", "en"), film(770023, "Paper Runner", "en"), film(770024, "Marble Streets", "en"), film(770025, "Ember Valley", "en"))
const handler = (port) => (req, res) => {
  const p = new URL(req.url, "http://x").pathname; let m
  console.log(port, req.method, req.headers.host, req.url)
  if ((m = p.match(/^\/v1\/tvdb\/shows\/en\/(\d+)$/))) { const s = shows.find((x) => x.tvdbId === +m[1]); return s ? send(res, 200, s) : send(res, 404, {}) }
  const term = (new URL(req.url, "http://x").searchParams.get("term") ?? new URL(req.url, "http://x").searchParams.get("q") ?? "").toLowerCase()
  if (/^\/v1\/tvdb\/search\/en/.test(p)) return send(res, 200, shows.filter((x) => x.title.toLowerCase().includes(term)))
  if (/^\/v1\/search/.test(p)) return send(res, 200, films.filter((x) => x.Title.toLowerCase().includes(term)))
  if (/\/v1\/movie\/bulk/.test(p)) { let b = ""; req.on("data", (d) => b += d).on("end", () => send(res, 200, films.filter((f) => JSON.parse(b || "[]").includes(f.TmdbId)))); return }
  if ((m = p.match(/^\/v1\/movie\/(\d+)$/))) { const f = films.find((x) => x.TmdbId === +m[1]); return f ? send(res, 200, f) : send(res, 404, {}) }
  if ((m = p.match(/^\/api\/v1\/movie\/(\d+)$/))) { const f = films.find((x) => x.TmdbId === +m[1]); return f ? send(res, 200, { id: f.TmdbId, title: f.Title, originalLanguage: f.tmdbLang }) : send(res, 404, {}) }
  if ((m = p.match(/^\/api\/v1\/tv\/(\d+)$/))) { const s = shows.find((x) => x.tmdbId === +m[1]); return s ? send(res, 200, { id: s.tmdbId, name: s.title, originalLanguage: { eng: "en", ita: "it" }[s.originalLanguage] }) : send(res, 404, {}) }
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
