import fs from "node:fs"; import { spawnSync, execFileSync } from "node:child_process"; import { dirname } from "node:path"; import { fileURLToPath } from "node:url"
export const HERE = dirname(fileURLToPath(import.meta.url))
export const env = Object.fromEntries(fs.readFileSync("/srv/see/env", "utf8").trim().split("\n").map((l) => l.split(/=(.*)/s).slice(0, 2)))
export const W = env.W
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export const sh = (f, a, o = {}) => execFileSync(f, a, { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "inherit"], ...o })
export const say = (...x) => console.log("\n###", ...x)
export const show = (x) => console.log(JSON.stringify(x, null, 1))
export async function http(url, { method = "GET", body, headers = {}, ok = false } = {}) {
  const r = await fetch(url, { method, headers: { Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) })
  const t = await r.text(); let j; try { j = JSON.parse(t) } catch { j = t }
  if (!r.ok && !ok) throw new Error(`${method} ${url} ${r.status} ${t.slice(0, 600)}`)
  return j
}
const KEY = { "X-Api-Key": "0123456789abcdef0123456789abcdef" }
export const sonarr = (p, o = {}) => http(`http://sonarr:8989/api/v3${p}`, { ...o, headers: KEY })
export const radarr = (p, o = {}) => http(`http://radarr:7878/api/v3${p}`, { ...o, headers: KEY })
export async function until(what, fn, { tries = 60, every = 3000, soft = false } = {}) {
  let last
  for (let i = 0; i < tries; i++) { try { last = await fn(); if (last) return last } catch (e) { last = e } await sleep(every) }
  const m = `gave up waiting for ${what}: ${last instanceof Error ? last.message : JSON.stringify(last)}`
  if (soft) { console.log(m); return null } throw new Error(m)
}
let img = env.IMG, bundle = "bundle"
export const upgrade = () => { fs.copyFileSync(`${W}/bundle/mcp/media-credentials.json`, `${W}/bundle-next/mcp/media-credentials.json`); img = env.NEXT; bundle = "bundle-next" }
export const useImage = (x) => { img = x }
export function ask(calls) {
  const r = spawnSync("docker", ["run", "--rm", "-i", "--network", "see", "--user", "10001:10001", "--mount", `type=bind,src=${W}/${bundle},dst=/home/ouro/AgentBundles/${env.AGENT}.ouro`, "--mount", `type=bind,src=${HERE},dst=/see118,ro`, "--entrypoint", "node", img, "/see118/ask.cjs", env.AGENT], { input: JSON.stringify(calls), encoding: "utf8", maxBuffer: 1 << 28 })
  const line = r.stdout.split("\n").find((l) => l.startsWith("@@RESULT@@"))
  if (!line) throw new Error(`the Butler's program gave no answer: ${r.stdout.slice(-2000)} ${r.stderr.slice(-3000)}`)
  return JSON.parse(line.slice(10))
}
export async function setupArr(app, root) {
  await until("the app", () => app("/system/status"))
  const st = await app("/system/status"); console.log(st.appName, st.version)
  const host = await app("/config/host"); await app(`/config/host/${host.id}`, { method: "PUT", body: { ...host, certificateValidation: "disabled", authenticationRequired: "enabled" } })
  await app("/rootfolder", { method: "POST", body: { path: root } })
  const defs = await app("/qualitydefinition"); await app("/qualitydefinition/update", { method: "PUT", body: defs.map((d) => ({ ...d, minSize: 0 })) })
}
export const addShow = async (tvdbId, title) => sonarr("/series", { method: "POST", body: { tvdbId, title, qualityProfileId: 1, languageProfileId: 1, rootFolderPath: "/tv", seasonFolder: true, monitored: true, seasons: [], addOptions: { monitor: "all", searchForMissingEpisodes: false } } })
export const addFilm = async (tmdbId, title) => radarr("/movie", { method: "POST", body: { tmdbId, title, year: 2024, qualityProfileId: 1, rootFolderPath: "/movies", monitored: true, minimumAvailability: "released", addOptions: { searchForMovie: false } } })
export async function command(app, body) { const c = await app("/command", { method: "POST", body }); return until(`command ${body.name}`, async () => { const x = await app(`/command/${c.id}`); return ["completed", "failed", "aborted"].includes(x.status) && x }, { every: 1000, tries: 120 }) }
