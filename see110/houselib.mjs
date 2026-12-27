import fs from "node:fs"; import { execFileSync, spawn } from "node:child_process"
export const env = Object.fromEntries(fs.readFileSync("/srv/see/house.env", "utf8").trim().split("\n").map((l) => l.split(/=(.*)/s).slice(0, 2)))
export const B = env.B, V = +env.IMAGE.split(".").pop(), HOME = `/home/ouro/AgentBundles/${env.AGENT}.ouro`, card = `${env.CARD}/.well-known/agent-card.json`
export const say = (...x) => console.log("\n###", ...x), sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export const cli = (a, o = {}) => execFileSync("docker", ["exec", "-u", o.user ?? "10001:10001", "ouro-butler", "node", "/opt/ouro/dist/heart/daemon/ouro-entry.js", ...a], { encoding: "utf8", timeout: 400000, stdio: ["ignore", "pipe", "pipe"] }).trim()
export const plan = (p) => fs.writeFileSync("/srv/brain/plan.json", JSON.stringify(p))
export const brainLog = () => fs.existsSync("/srv/brain/log.ndjson") ? fs.readFileSync("/srv/brain/log.ndjson", "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []
// Another person's agent, let in the way the owner lets one in.
export function person(name, trust, more = []) {
  const file = `/tmp/${name}.json`, did = JSON.parse(cli(["a2a", "identity", "--identity-file", file, "--json"])).did
  const id = /friend id:\s*(\S+)/.exec(cli(["a2a", "onboard", "--agent", env.AGENT, "--did", did, "--name", name, "--trust", trust]))[1]
  cli(["friend", "update", id, "--agent", env.AGENT, "--admission", "active", "--initiative", "reactive_only", "--profile", "sanctuary-agent-peer", ...more]); return { name, id, file }
}
export const send = (who, text, context) => new Promise((ok) => { const c = spawn("docker", ["exec", "-u", "10001:10001", "ouro-butler", "node", "/opt/ouro/dist/heart/daemon/ouro-entry.js", "a2a", "message", "--to", card, "--text", text, "--context", context, "--identity-file", who.file, "--why", "a throwaway test", "--json"]); let o = "", e = ""; c.stdout.on("data", (d) => o += d); c.stderr.on("data", (d) => e += d); c.on("close", (code) => { let t; try { t = JSON.parse(o.trim().split("\n").at(-1)).text } catch {} ok({ code, text: t ?? o.slice(-400), err: e.slice(-600) }) }) })
export function session(context) { const root = `${B}/state/sessions`; for (const d of fs.existsSync(root) ? fs.readdirSync(root) : []) { const f = `${root}/${d}/a2a/${context}.json`; if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, "utf8")) } return null }
export function trace(context) { const ev = session(context)?.events ?? [], r = new Map(ev.filter((e) => e.role === "tool").map((e) => [e.toolCallId, typeof e.content === "string" ? e.content : JSON.stringify(e.content)])); return ev.flatMap((e) => (e.toolCalls ?? []).map((c) => ({ name: c.function.name, args: c.function.arguments, result: r.get(c.id) }))) }
