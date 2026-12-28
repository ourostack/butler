// Stand-in for the title catalogues (Sonarr's and Radarr's, and TMDB as Jellyseerr passes it on), and a file server for torrents.
import http from "node:http"; import https from "node:https"; import fs from "node:fs"
const eps = (show, list) => list.map(([s, e, t], i) => ({ tvdbShowId: show, tvdbId: show * 100 + i + 1, seasonNumber: s, episodeNumber: e, title: t, airDate: `2025-01-${String(i + 1).padStart(2, "0")}`, airDateUtc: `2025-01-${String(i + 1).padStart(2, "0")}T02:00:00Z`, runtime: 3, overview: "" }))
const show = (id, tmdbId, title, lang, list) => ({ tvdbId: id, tmdbId, title, overview: title, slug: title.toLowerCase().replaceAll(" ", "-"), originalCountry: lang === "ita" ? "ita" : "usa", originalLanguage: lang, language: "eng", firstAired: "2025-01-01", lastAired: "2025-01-20", status: "Ended", runtime: 3, network: "None", genres: ["Drama"], rating: { count: 1, value: "7" }, alternativeTitles: [], actors: [], images: [], malIds: [], aniListIds: [], seasons: [...new Set(list.map((x) => x[0]))].map((seasonNumber) => ({ seasonNumber, images: [] })), episodes: eps(id, list) })
const run = (n, season = 1) => Array.from({ length: n }, (_, i) => [season, i + 1, `Chapter ${"ABCDEFGHIJKL"[i]}${season}`])
const from = (year, s) => ({ ...s, firstAired: `${year}-01-01`, lastAired: `${year}-12-01`, episodes: s.episodes.map((e) => { const y = year + e.seasonNumber - 1; return { ...e, airDate: e.airDate.replace("2025", y), airDateUtc: e.airDateUtc.replace("2025", y) } }) })
const shows = [
  from(2025, show(990002, 880002, "Copper Lane", "eng", [...run(6), ...run(3, 2)])), from(2025, show(990001, 880001, "Lantern Road", "eng", [...run(4), ...run(1, 3)])),
  from(2005, show(990004, 880004, "Hollow Bay", "eng", run(2))), from(2021, show(990005, 880005, "Hollow Bay (2021)", "eng", run(2))),
  from(2015, show(990008, 880008, "Signal 1988", "eng", run(3))), from(2012, show(990009, 880009, "Signal", "eng", run(3))),
  from(2020, show(990010, 880010, "Open Season", "eng", run(3))), from(2025, show(990007, 880007, "The Glass Ferry", "eng", run(3))),
  from(2023, show(990014, 880014, "The Green House", "ita", run(3))), from(2000, show(990015, 880015, "Comet Run", "eng", run(3))), from(2008, show(990016, 880016, "Kite Wars: The Long Wind", "eng", run(3))),
  from(2019, show(990018, 880018, "The Ninth Season", "eng", run(3))), from(2018, show(990019, 880019, "Letters from 1950", "eng", run(3))), from(2016, show(990020, 880020, "Muddy 4x4", "eng", run(3))), from(2016, show(990023, 880023, "Muddy", "eng", run(3))), from(2022, show(990024, 880024, "1931", "eng", run(3))), from(2015, show(990025, 880025, "The Finale", "eng", run(3))), 
  from(2015, show(990030, 880030, "Season Finale", "eng", run(3))), from(2019, show(990031, 880031, "The Finale of 2015", "eng", run(3))), from(2014, show(990032, 880032, "2015", "eng", run(3))), from(2015, show(990033, 880033, "Extreme", "eng", run(3))), from(2005, show(990034, 880034, "Extras", "eng", run(3))), from(2011, show(990035, 880035, "New Heron", "eng", run(3))), from(2003, show(990036, 880036, "Heron", "eng", run(3))), from(2015, show(990037, 880037, "Extreme 4x4", "eng", run(3))), from(2020, show(990038, 880038, "Paper Boats", "eng", run(3))),
  from(2017, show(990021, 880021, "The Last Season", "eng", run(3))), from(2018, show(990022, 880022, "The Latest Episode", "eng", run(3))),
  from(2024, show(990011, 880011, "Empty Quay", "eng", run(3))), from(2023, show(990012, 880012, "Amber Wharf", "eng", run(3))),
]
const film = (id, title, lang, tmdbLang = lang) => ({ tmdbLang, TmdbId: id, ImdbId: null, Title: title, Overview: title, Tagline: "", OriginalTitle: title, OriginalLanguage: lang, TitleSlug: String(id), Runtime: 3, Popularity: 1, Year: 2024, InCinema: "2024-02-01T00:00:00Z", DigitalRelease: "2024-04-01T00:00:00Z", PhysicalRelease: null, Images: [], Ratings: [], MovieRatings: { Tmdb: { Count: 1, Value: 7, Type: "User" } }, Genres: ["Drama"], Keywords: [], Collection: null, Homepage: "", YoutubeTrailerId: "", AlternativeTitles: [], Translations: [], Studio: "None", Certifications: [], Credits: { Cast: [], Crew: [] }, Recommendations: [], Status: "Released" })
const films = [film(770003, "Tin Compass", "en"), film(770005, "The Glass Ferry", "en"), { ...film(770020, "Harbour 2049", "en"), Year: 2017 }, { ...film(770021, "Harbour", "en"), Year: 1982 }, { ...film(770022, "Comet Run 2000", "en"), Year: 1975 }, { ...film(770023, "Summer '25", "en"), Year: 2023 }, { ...film(770024, "Internal", "en"), Year: 2021 }, { ...film(770025, "Winter of 2019", "en"), Year: 2022 }, { ...film(770026, "Winter", "en"), Year: 2010 }, { ...film(770027, "[DUSK] Hollow", "en"), Year: 2019 }, { ...film(770028, "Hollow", "en"), Year: 2011 }, { ...film(770029, "Fern/Gate", "en"), Year: 2015 }, { ...film(770030, "Gate", "en"), Year: 2009 }, { ...film(770031, "The 2025 Club", "en"), Year: 2023 }, { ...film(770032, "Club", "en"), Year: 2003 }, { ...film(770040, "Kettles", "en"), Year: 2010 }, { ...film(770041, "Kite Collection", "en"), Year: 2012 }, { ...film(770042, "The Lamp of Us", "en"), Year: 2013 }, { ...film(770044, "The Last Orchard", "en"), Year: 2018 }, { ...film(770045, "Football", "en"), Year: 2016 }, { ...film(770050, "Vive la Fra", "en"), Year: 2014 }, { ...film(770051, "Vive la", "en"), Year: 2013 }]
const send = (res, code, body) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)) }
for (const x of shows) x.overview = "A made-up show."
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
