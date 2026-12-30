// One owner conversation with the released Butler: his own words, tools and shell, through the released runner. Only Telegram, Unraid and the model are stand-ins.
// Runs in his image. Usage: node turn.cjs <agent> <out.json> <message> [later message]...
const fs = require("fs"), [agent, out, first, ...later] = process.argv.slice(2), O = "/opt/ouro", P = O + "/node_modules/@ouro.bot/cli/dist/", R = `${process.env.HOME}/AgentBundles/${agent}.ouro`
const names = ["sonarr", "radarr", "sabnzbd", "unmanic"], errors = [];
(async () => {
  const cfg = { apiKey: "stand-in-key-not-real", baseUrl: "http://127.0.0.1:8787" }, model = "claude-opus-5-5"
  const n = require(P + "nerves/index.js"); require(P + "nerves/runtime.js").setRuntimeLogger(n.createLogger({ level: "warn", sinks: [(e) => errors.push(`${e.event} ${e.message} ${JSON.stringify(e.meta ?? {}).slice(0, 300)}`)] }))
  try { require(P + "heart/provider-credentials.js").cacheProviderCredentialRecords(agent, [{ provider: "anthropic", revision: "see208", updatedAt: new Date().toISOString(), credentials: { apiKey: cfg.apiKey }, config: { baseUrl: cfg.baseUrl }, provenance: { source: "manual", updatedAt: new Date().toISOString() } }]) } catch (e) { errors.push("cache: " + e.message) }
  await require(P + "heart/product/active.js").loadProduct(O + "/dist/products/butler.js")
  const { createUnraidReadTools } = require(O + "/dist/repertoire/tools-unraid.js"), { SANCTUARY_ANSWER_GATES } = require(O + "/dist/senses/sanctuary-runtime.js")
  const containers = names.map((x) => ({ id: "see:" + x, names: ["/" + x], state: "RUNNING", status: "Up 3 days", autoStart: true }))
  const reads = createUnraidReadTools({ read: async (doc) => { if (/logs/.test(doc) || !/containers/.test(doc) || /shares/.test(doc)) throw new Error("not available on this machine"); return { docker: { containers } } } })
  const media = require(O + "/dist/senses/sanctuary-media-optimization.js").createSanctuaryMediaOptimizationClient({})
  const no = async () => ({ ok: false, error: { code: "unavailable", message: "not available on this machine" } })
  const sanctuary = new Proxy({}, { get: (_t, k) => k === "then" ? undefined : k === "listContainers" ? () => reads.listContainers() : k === "getMediaOptimization" ? async () => { const f = Object.values(media).find((x) => typeof x === "function"); return f.call(media) } : no })
  const profiles = JSON.parse(fs.readFileSync(R + "/tool-profiles.json", "utf8")), owner = Object.keys(profiles.profiles ?? profiles).find((k) => /owner/.test(k)) ?? "sanctuary-owner"
  const rt = require(P + "heart/providers/anthropic.js").createAnthropicProviderRuntime(model, cfg), T0 = Date.now(); let r
  try { r = await require(P + "eval/transport/telegram-turn.js").runTelegramTurn({ agentRoot: R, prefix: [], userText: first, followUps: later, providerRuntime: rt, house: { agentName: agent, ownerProfileId: owner, toolContext: { answerGates: SANCTUARY_ANSWER_GATES, sanctuary } } }) }
  catch (e) { r = { outcome: "FAILED " + String(e.stack).slice(0, 1200), timeline: [], steps: 0 } }
  fs.writeFileSync(out, JSON.stringify({ asked: [first, ...later], owner, seconds: Math.round((Date.now() - T0) / 1000), ...r, errors: errors.slice(-40) }, null, 1)); process.exit(0)
})().catch((e) => { fs.writeFileSync(out, JSON.stringify({ outcome: "CRASH " + e.stack.slice(0, 1500), timeline: [], errors })); process.exit(0) })
