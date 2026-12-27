// #151 rewired the upload that installs the audio rule's plugin: set the rule on a real Unmanic, once with the upload's reply cut in half.
import fs from "node:fs"
import { ask, env, HERE, radarr, setupArr, sh, sleep, sonarr, W } from "./lib.mjs"
import { U } from "./unmanic.mjs"
await setupArr(sonarr, "/tv"); await setupArr(radarr, "/movies")
const cred = `${W}/bundle/mcp/media-credentials.json`, c = JSON.parse(fs.readFileSync(cred, "utf8"))
c.unmanic.url = c.unmanic.url.replace("//unmanic", "//relay"); fs.writeFileSync(cred, JSON.stringify(c))
const cut = (o) => fs.writeFileSync(`${W}/files/cut.json`, JSON.stringify(o)); cut({})
sh("docker", ["run", "-d", "--name", "relay", "--network", "see", "-v", `${W}/files:/files:ro`, "-v", `${HERE}:/see138:ro`, "node:22-bookworm-slim", "node", "/see138/cut-relay.mjs"]); await sleep(3000)
const on = async () => { const o = []; for (const l of (await U("/settings/libraries")).libraries) o.push(`${l.name}: ${(await U("/settings/library/read", { id: l.id })).plugins.enabled_plugins.map((p) => p.plugin_id).filter((p) => /household/.test(p)).join() || "rule off"}`); return o.join("; ") }
const set = (more = {}) => ({ who: "self", tool: "media_audio_rule", args: { action: "set", dry_run: false, owner_words: "Start them in English and lose the dubs", ...more } })
console.log(env.IMG); console.log("before:", await on())
for (const how of ["upload-short", "ok"]) { cut({ unmanic: how }); const [a] = ask([set()]); cut({}); console.log(`set, ${how}:`, a.ms, "ms", JSON.stringify(a.result).slice(0, 900)); console.log("   Unmanic now:", await on()) }
