// Passes Sonarr and Radarr on, except their lists of episodes and films: those answer with an error, or a minute late.
import http from "node:http"
for (const [port, app] of [[8989, "sonarr"], [7878, "radarr"]]) http.createServer((req, res) => {
  const library = /\/api\/v3\/(episode|movie|series)(\/|\?|$)/.test(req.url), go = () => { const up = http.request({ host: app, port, path: req.url, method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res) }); up.on("error", () => { res.writeHead(502); res.end() }); req.pipe(up) }
  if (library) console.log(process.env.MODE, app, req.method, req.url)
  if (!library) return go(); if (process.env.MODE === "error") { res.writeHead(500, { "Content-Type": "application/json" }); return res.end('{"message":"database is locked"}') } setTimeout(go, 60000)
}).listen(port)
