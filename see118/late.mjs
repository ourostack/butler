// Stands in front of the real Jellyfin. /files/late.txt says how: a number of ms to wait first, or refuse, error, stall.
import http from "node:http"; import fs from "node:fs"
http.createServer((req, res) => {
  const m = fs.readFileSync("/files/late.txt", "utf8").trim(); console.log(m, req.method, req.url.split("?")[0])
  if (m === "refuse") return req.socket.destroy()
  if (m === "error") { res.writeHead(503); return res.end("busy") }
  if (m === "stall") { res.writeHead(200, { "Content-Type": "application/json" }); return void res.write('{"Items":[') }
  setTimeout(() => { if (res.destroyed) return
    req.pipe(http.request({ host: "jellyfin", port: 8096, path: req.url, method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res) }).on("error", () => res.destroy()))
  }, +m)
}).listen(8096)
