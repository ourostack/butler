// Stand-in for Telegram: https on 443 as api.telegram.org for the installer and the root service, plain http on 8788 for the test.
import https from "node:https"; import http from "node:http"; import fs from "node:fs"
let next = 100, message = 1000; const queue = [], sent = [], sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const people = { 4242: { id: 4242, is_bot: false, first_name: "Robin", username: "robin_made_up" }, 5353: { id: 5353, is_bot: false, first_name: "Sol", username: "sol_made_up" } }
const read = (req) => new Promise((ok) => { const c = []; req.on("data", (d) => c.push(d)).on("end", () => { const b = Buffer.concat(c).toString(); try { ok(JSON.parse(b || "{}")) } catch { ok(Object.fromEntries([...b.matchAll(/name="([^"]+)"\r\n\r\n([\s\S]*?)\r\n--/g)].map((m) => [m[1], m[2]]))) } }) })
const json = (res, o, c = 200) => { res.writeHead(c, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)) }
https.createServer({ key: fs.readFileSync("/srv/tls/key.pem"), cert: fs.readFileSync("/srv/tls/cert.pem") }, async (req, res) => {
  const u = new URL(req.url, "https://x"), m = u.pathname.match(/^\/bot[^/]+\/(\w+)$/)?.[1]; if (!m) return json(res, { ok: false, description: "Not Found", error_code: 404 }, 404)
  const b = { ...Object.fromEntries(u.searchParams), ...(req.method === "POST" ? await read(req) : {}) }, ok = (result) => json(res, { ok: true, result })
  if (m !== "getUpdates" || !globalThis.polled) console.log(new Date().toISOString(), m); if (m === "getUpdates") globalThis.polled = true
  if (m === "getMe") return ok({ id: 1, is_bot: true, first_name: "Butler", username: "see_test_bot" })
  if (m === "getUpdates") { while (b.offset && queue[0]?.update_id < +b.offset) queue.shift(); const end = Date.now() + Math.min(+(b.timeout ?? 0), 20) * 1000; while (!queue.length && Date.now() < end && !res.destroyed) await sleep(200); return ok(queue.slice(0, 50)) }
  if (m === "sendMessage" || m === "sendPhoto" || m === "sendDocument") { const x = { message_id: ++message, at: Date.now(), method: m, chat: String(b.chat_id), text: b.text ?? b.caption ?? "", markup: b.reply_markup }; sent.push(x); return ok({ message_id: message, date: Math.floor(Date.now() / 1000), chat: { id: +b.chat_id, type: "private" }, from: { id: 1, is_bot: true, first_name: "Butler" }, text: x.text }) }
  if (m === "editMessageText") { sent.push({ message_id: +b.message_id, at: Date.now(), method: m, chat: String(b.chat_id), text: b.text ?? "", markup: b.reply_markup }); return ok({ message_id: +b.message_id, date: Math.floor(Date.now() / 1000), chat: { id: +b.chat_id, type: "private" }, text: b.text }) }
  if (m === "getWebhookInfo") return ok({ url: "", has_custom_certificate: false, pending_update_count: 0 })
  return ok(true)
}).listen(443, "127.0.0.1")
http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x")
  if (u.pathname === "/sent") return json(res, sent)
  const b = await read(req), from = people[b.from ?? 4242], chat = { id: from.id, type: "private", first_name: from.first_name }, date = Math.floor(Date.now() / 1000)
  if (u.pathname === "/say") queue.push({ update_id: ++next, message: { message_id: ++message, from, chat, date, text: b.text } })
  if (u.pathname === "/press") queue.push({ update_id: ++next, callback_query: { id: String(++next), from, chat_instance: "1", data: b.data, message: { message_id: b.message_id, date, chat, from: { id: 1, is_bot: true, first_name: "Butler" }, text: b.text } } })
  json(res, { ok: true })
}).listen(8788, "127.0.0.1")
