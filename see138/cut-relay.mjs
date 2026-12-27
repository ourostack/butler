// Stands in front of each real app and breaks its replies the way /files/cut.json says for that app.
import http from "node:http"; import fs from "node:fs"
for (const [app, port] of [["jellyfin", 8096], ["sonarr", 8989], ["radarr", 7878], ["unmanic", 8888], ["meta", 5055]]) http.createServer((req, res) => {
  const how = JSON.parse(fs.readFileSync("/files/cut.json", "utf8"))[app] ?? "ok", write = !["GET", "HEAD"].includes(req.method), m = how.startsWith("write-") ? (write ? how.slice(6) : "ok") : how
  console.log(app, how, req.method, req.url.split("?")[0])
  if (m === "refuse") return req.socket.destroy()
  if (m === "silent") return // takes the question and never says a word
  if (m === "empty") { res.writeHead(200, { "Content-Type": "application/json", "Content-Length": 0 }); return res.end() }
  if (m === "page") { res.writeHead(200, { "Content-Type": "text/html" }); return res.end("<!doctype html><html><body>Sign in</body></html>") }
  if (m === "headers") { res.writeHead(200, { "Content-Type": "application/json" }); return res.flushHeaders() }
  const up = http.request({ host: app, port, path: req.url, method: req.method, headers: { ...req.headers, "accept-encoding": "identity" } }, (r) => {
    const c = []; r.on("data", (d) => c.push(d)).on("end", () => {
      const all = Buffer.concat(c), half = all.subarray(0, Math.max(1, Math.floor(all.length / 2))), h = { ...r.headers }; delete h["content-length"]; delete h["transfer-encoding"]
      if (m === "ok" || !all.length) { res.writeHead(r.statusCode, h); return res.end(all) }
      if (m === "slow") return setTimeout(() => { res.writeHead(r.statusCode, h); res.end(all) }, 8000)
      if (m === "late") return setTimeout(() => { if (!res.destroyed) { res.writeHead(r.statusCode, h); res.end(all) } }, 60000)
      res.writeHead(r.statusCode, h); res.write(half) // hold: half a reply, then nothing
      if (m === "drop") setTimeout(() => res.destroy(), 300); if (m === "short") res.end()
    }) }).on("error", () => res.destroy())
  req.pipe(up)
}).listen(port)
