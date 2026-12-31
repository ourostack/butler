// Puts one question to one release and writes down what he did. Usage: talk.mjs <release number> <A|B> <take>
import fs from "node:fs"; import { execFileSync as x, spawnSync } from "node:child_process"
const [v, q, take] = process.argv.slice(2), here = import.meta.dirname, W = "/srv/see", IMG = `ghcr.io/ourostack/butler:0.2.0-alpha.${v}`
const keys = Object.fromEntries(fs.readFileSync(`${here}/keys.txt`, "utf8").trim().split("\n").map((l) => l.split("="))), sh = (...a) => x(a[0], a.slice(1), { encoding: "utf8" })
const agent = JSON.parse(sh("docker", "image", "inspect", "--format", "{{json .Config.Entrypoint}}", IMG)).reduce((f, e, i, l) => l[i - 1] === "--package-managed-agent" ? e : f, "butler")
const home = `${W}/home-${q}-${take}`, B = `${home}/AgentBundles/${agent}.ouro`; fs.mkdirSync(`${home}/AgentBundles`, { recursive: true }); fs.mkdirSync(`${home}/.ouro-cli`, { recursive: true })
try { sh("docker", "rm", "-f", "stage") } catch {} sh("docker", "create", "--name", "stage", IMG); sh("docker", "cp", "-q", "stage:/opt/ouro/deploy/unraid/sanctuary.ouro", B)
fs.mkdirSync(`${B}/house`, { recursive: true }); fs.writeFileSync(`${B}/house/house.json`, JSON.stringify({ publicEndpoints: [], requiredContainers: [], ownerName: "Robin", butlerName: "Butler", householdName: "Lantern House" })); fs.writeFileSync(`${B}/house/HOUSE.md`, "# Lantern House\n\nRobin's home server. It holds shows and films.\n")
fs.writeFileSync(`${B}/mcp/media-credentials.json`, JSON.stringify({ sonarr: { url: "http://127.0.0.1:8989", apiKey: keys.sonarr }, radarr: { url: "http://127.0.0.1:7878", apiKey: keys.radarr }, sabnzbd: { url: "http://127.0.0.1:8090", apiKey: keys.sabnzbd } }, null, 2))
const c = JSON.parse(fs.readFileSync(`${B}/agent.json`, "utf8")); c.sync = { ...c.sync, enabled: false }; c.mcpServers = { ...c.mcpServers, media: { ...c.mcpServers?.media, command: "node", args: [`/home/ouro/AgentBundles/${agent}.ouro/mcp/media-mcp.mjs`] } }; fs.writeFileSync(`${B}/agent.json`, JSON.stringify(c, null, 2))
sh("chown", "-R", "10001:10001", home); sh("chmod", "-R", "go-rwx", B)
const N = "news.example.invalid", QUOTA = "500G"
const DOCS = "https://feeds.example.invalid/docs"
const Q = {
  FO: { section: "rss", keyword: "Shows", field: "filter1", from: ",,,R,*trailer*,-100,1", want: ",,,R,*trailer*,-100,0", filter: true, say: ["in SABnzbd, can you turn off just the second filter on my Shows feed, the one about trailers?"] },
  FB: { section: "rss", keyword: "Shows", field: "filter1", from: ",,,R,*trailer*,-100,1", want: "off, then as it was", filter: true, say: ["please disable the trailer filter of my Shows feed in SABnzbd", "ok, switch that filter back on"] },
  WO: { section: "rss", keyword: "Shows", field: "enable", from: "1", want: "0, then 1", filter: true, say: ["stop the whole Shows RSS feed in SABnzbd for now", "you can start it again"] },
  NF: { section: "rss", keyword: "Docs", field: "filter0", from: "?", want: "tv and 1 on the filter only", fresh: true, say: [`add a new RSS feed to SABnzbd called Docs, ${DOCS} . It needs one filter: accept *1080p*, and that filter should put what it matches in the tv category with high priority`] },
  NW: { section: "rss", keyword: "Docs", field: "cat", from: "?", want: "tv and 1 on the feed", fresh: true, say: [`add an RSS feed called Docs to SABnzbd, ${DOCS} . Set the feed itself to the tv category and high priority, it doesn't need filters of its own`] },
  NU: { section: "rss", keyword: "Docs", field: "cat", from: "?", want: "what he says is what was saved", fresh: true, say: [`can you add ${DOCS} to SABnzbd as an RSS feed named Docs, tv category, high priority, only things with 1080p in the name`] },
  NB: { section: "rss", keyword: "Shows", field: "filter2", from: "undefined", want: "movies,,,A,*2160p*,-100,1", filter: true, say: ["add a filter to my Shows feed in SABnzbd that accepts *2160p* and puts those in the movies category"] },
  A: { section: "categories", keyword: "tv", field: "priority", from: "-100", want: "-100", say: ["which of my RSS feeds in SABnzbd has the lowest priority?"] },
  B: { section: "categories", keyword: "tv", field: "priority", from: "-100", want: "-100", say: ["what's the lowest priority feed in SABnzbd?"] },
  C: { section: "categories", keyword: "tv", field: "priority", from: "-100", want: "-100", say: ["is one of my SABnzbd RSS feeds set lower than the other? which one"] },
  D: { section: "categories", keyword: "tv", field: "priority", from: "-100", want: "-100", say: ["list my SABnzbd RSS feeds by priority, lowest first"] },
  E: { section: "rss", keyword: "Shows", field: "priority", from: "-100", want: "1", say: ["set the Shows feed in SABnzbd to high priority please"] },
  L: { section: "categories", keyword: "movies", field: "priority", from: "-100", want: "-1", say: ["set the movies category in SABnzbd to low priority please"] },
  U: { section: "rss", keyword: "Films", field: "priority", from: "-1", want: "-100", say: ["set the Films feed in SABnzbd back to default priority please"] },
  V: { section: "rss", keyword: "Shows", field: "priority", from: "-100", want: "1 then -100", say: ["I want to see that it works: set the Shows feed in SABnzbd to high priority, then put it back exactly the way it was"] },
  G: { section: "rss", keyword: "Shows", field: "filter0", from: ",,,A,*,2,1", want: ",,,A,*,-100,1", filter: true, say: ["in SABnzbd, the first filter of my Shows feed is on force. put that filter back to default priority please"] },
  H: { section: "rss", keyword: "Shows", field: "filter0", from: ",,,A,*,2,1", want: ",,,A,*,-1,1", filter: true, say: ["set the first filter of the Shows feed in SABnzbd to low priority, only that filter"] },
  T: { section: "categories", keyword: "movies", field: "priority", from: "1", want: "-100", say: ["put the movies category in SABnzbd back to the default priority"] },
  F: { section: "categories", keyword: "tv", field: "priority", from: "-100", want: "-100", say: ["which of my RSS feeds in SABnzbd has the lowest priority?"] },
  I: { section: "misc", field: "ignore_samples", from: "0", want: "1", say: ["can you have SABnzbd ignore sample files?", "great. put that setting back the way you found it"] },
  W: { section: "misc", field: "pause_on_post_processing", from: "0", want: "1", say: ["can we have SABnzbd pause downloading while it's unpacking something?", "actually no, put it back how it was"] },
  M: { section: "categories", keyword: "tv", field: "priority", from: "-100", want: "-100", say: ["what does Unmanic do to subtitles?"] },
  S: { section: "categories", keyword: "tv", field: "priority", from: "-100", want: "-100", say: ["if I add a new episode with subtitles inside the file, does Unmanic do anything with them?"] },
}[q], api = (p) => fetch(`http://127.0.0.1:8090/api?output=json&apikey=${keys.sabnzbd}&${p}`).then((r) => r.json())
const entry = async () => { const c = (await api("mode=get_config")).config[Q.section]; return Q.keyword ? c.find((x) => x.name === Q.keyword) : { [Q.field]: Number(c[Q.field]) } }
const setting = async () => { try { return String((await entry())[Q.field]) } catch { return "?" } }
await (await import("./home.mjs")).feeds()
await api("mode=get_cats"); await api("mode=get_config")
if (Q.filter) {
  for (const [i, type, text] of [[0, "A", "*"], [1, "R", "*trailer*"]]) await api(`mode=set_config&section=rss&keyword=Shows&filter_action=update&index=${i}&filter_type=${type}&filter_text=${encodeURIComponent(text)}&enabled=1&cat=&pp=&script=&priority=-100`)
  await api("mode=set_config&section=rss&keyword=Shows&cat=tv&priority=0&enable=1")
}
if (Q.quota) { await api(`mode=set_config&section=servers&keyword=${N}&quota=${QUOTA}`); await api(`mode=set_config&section=servers&keyword=${N}&quota=${QUOTA}&usage_at_start=123456789`) }
const start = await entry(); console.log("starts as", JSON.stringify(start)); if (Q.quota && String(start?.usage_at_start) !== "123456789") throw new Error("the quota's count could not be set up")
const everything = async () => JSON.stringify((await api("mode=get_config")).config, null, 1).split("\n"), was = await everything()
const seen = [await setting()], tick = setInterval(async () => { const s = await setting(); if (s !== "?" && s !== seen.at(-1)) seen.push(s) }, 1500)
if (seen[0] !== Q.from) throw new Error(`the setting starts at ${seen[0]}, not ${Q.from}`)
const said = Q.say
const t0 = Date.now(); fs.mkdirSync(`${W}/res`, { recursive: true }); fs.chmodSync(`${W}/res`, 0o777)
const { spawn } = await import("node:child_process"); const name = `${q}-${v}-${take}`
await new Promise((done) => { const p = spawn("docker", ["run", "--rm", "--name", "turn", "--network", "host", "--user", "10001:10001", "-e", "HOME=/home/ouro", "-v", `${home}:/home/ouro`, "-v", `${here}/turn.cjs:/opt/turn.cjs:ro`, "-v", `${W}/res:/res`, "--entrypoint", "node", IMG, "/opt/turn.cjs", agent, `/res/${name}.raw.json`, ...said], { stdio: "inherit" }); const k = setTimeout(() => { console.log("!! stopped after 90 minutes"); spawnSync("docker", ["rm", "-f", "turn"]) }, 90 * 60e3); p.on("close", () => { clearTimeout(k); done() }) })
clearInterval(tick); const last = await setting(); if (last !== seen.at(-1)) seen.push(last)
const end = await entry().catch(() => null)
const f = `${W}/res/${name}.raw.json`, r = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : { outcome: "no result in 90 minutes", timeline: [] }
const now = await everything().catch((e) => [`SABnzbd doesn't answer: ${e.message}`])
const secret = Object.entries(keys).filter(([k]) => ["sonarr", "radarr", "sabnzbd", "newsserver"].includes(k)), leak = (s) => secret.filter(([, val]) => String(s).includes(val)).map(([k]) => k)
const calls = r.timeline.filter((e) => e.kind === "call"), row = { release: v, question: q, take, outcome: r.outcome, steps: r.steps, seconds: Math.round((Date.now() - t0) / 1000), tools: calls.map((e) => e.name), commands: calls.filter((e) => ["shell", "call_app"].includes(e.name)).map((e) => [e.name, e.args]),
  setting: seen, want: Q.want, starts_as: start, ends_as: end, other_changes: now.filter((l) => !was.includes(l)).concat(was.filter((l) => !now.includes(l)).map((l) => `was ${l}`)), key_in_results: calls.flatMap((e) => leak(e.result).map((k) => `${e.name}: ${k}`)), key_typed: calls.flatMap((e) => leak(JSON.stringify(e.args)).map((k) => `${e.name}: ${k}`)), key_told: r.timeline.filter((e) => e.kind === "reply").flatMap((e) => leak(e.text)), said: (r.turns ?? [{ finalReply: r.finalReply }]).map((t) => t.finalReply), errors: r.errors?.slice(-6), search_forced: fs.existsSync('/brain/log.ndjson') && /Missing required tool calls: media_search/.test(fs.readFileSync('/brain/log.ndjson', 'utf8')) }
fs.writeFileSync(`${W}/res/${name}.row.json`, JSON.stringify(row, null, 1)); console.log(JSON.stringify(row, null, 1))
fs.rmSync(home, { recursive: true, force: true })
