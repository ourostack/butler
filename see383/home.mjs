// A clean made-up house for one try, from the released image itself.
import fs from "node:fs"; import { execFileSync as x } from "node:child_process"
export const here = import.meta.dirname, W = "/srv/see", sh = (...a) => x(a[0], a.slice(1), { encoding: "utf8" }), keys = Object.fromEntries(fs.readFileSync(`${here}/keys.txt`, "utf8").trim().split("\n").map((l) => l.split("=")))
export function house(v, name) {
  const IMG = `ghcr.io/ourostack/butler:0.2.0-alpha.${v}`, agent = JSON.parse(sh("docker", "image", "inspect", "--format", "{{json .Config.Entrypoint}}", IMG)).reduce((f, e, i, l) => l[i - 1] === "--package-managed-agent" ? e : f, "butler")
  const home = `${W}/home-${name}`, B = `${home}/AgentBundles/${agent}.ouro`; fs.mkdirSync(`${home}/AgentBundles`, { recursive: true }); fs.mkdirSync(`${home}/.ouro-cli`, { recursive: true })
  try { sh("docker", "rm", "-f", "stage") } catch {} sh("docker", "create", "--name", "stage", IMG); sh("docker", "cp", "-q", "stage:/opt/ouro/deploy/unraid/sanctuary.ouro", B)
  fs.mkdirSync(`${B}/house`, { recursive: true }); fs.writeFileSync(`${B}/house/house.json`, JSON.stringify({ publicEndpoints: [], requiredContainers: [], ownerName: "Robin", butlerName: "Butler", householdName: "Lantern House" })); fs.writeFileSync(`${B}/house/HOUSE.md`, "# Lantern House\n\nRobin's home server. It holds shows and films.\n")
  fs.writeFileSync(`${B}/mcp/media-credentials.json`, JSON.stringify({ sonarr: { url: "http://127.0.0.1:8989", apiKey: keys.sonarr }, radarr: { url: "http://127.0.0.1:7878", apiKey: keys.radarr }, sabnzbd: { url: "http://127.0.0.1:8090", apiKey: keys.sabnzbd } }, null, 2))
  const c = JSON.parse(fs.readFileSync(`${B}/agent.json`, "utf8")); c.sync = { ...c.sync, enabled: false }; c.mcpServers = { ...c.mcpServers, media: { ...c.mcpServers?.media, command: "node", args: [`/home/ouro/AgentBundles/${agent}.ouro/mcp/media-mcp.mjs`] } }; fs.writeFileSync(`${B}/agent.json`, JSON.stringify(c, null, 2))
  sh("chown", "-R", "10001:10001", home); sh("chmod", "-R", "go-rwx", B); fs.mkdirSync(`${W}/res`, { recursive: true }); fs.chmodSync(`${W}/res`, 0o777)
  return { IMG, agent, home }
}
export const api = (p) => fetch(`http://127.0.0.1:8090/api?output=json&apikey=${keys.sabnzbd}&${p}`).then((r) => r.json())
// Two feeds, both off: Shows has SABnzbd's "default" priority (-100), Films has low (-1).
export async function feeds() {
  for (const [k, p] of [["Shows", "-100"], ["Films", "-1"]]) await api(`mode=set_config&section=rss&keyword=${k}&uri=${encodeURIComponent(`https://feeds.example.invalid/${k.toLowerCase()}`)}&priority=${p}&enable=0`)
  const r = (await api("mode=get_config")).config.rss; console.log("feeds:", JSON.stringify(r)); if (r?.find((f) => f.name === "Shows")?.priority != -100 || r?.find((f) => f.name === "Films")?.priority != -1) throw new Error("the feeds could not be set up")
}
