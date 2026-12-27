// Runs inside the Butler's image. Calls his media tools the way his own program does (its tool list, its guard on arguments, its
// connection to the media server), leaving out only the model that would choose the call. stdin: [{who, tool, args}]
const fs = require("fs"), path = require("path")
const root = ["/opt/ouro/node_modules/@ouro.bot/cli/dist", "/opt/ouro/dist"].find((d) => fs.existsSync(`${d}/repertoire/mcp-manager.js`))
const { McpManager } = require(`${root}/repertoire/mcp-manager.js`), { mcpToolsAsDefinitions } = require(`${root}/repertoire/mcp-tools.js`)
const agentName = process.argv[2], agentRoot = `/home/ouro/AgentBundles/${agentName}.ouro`
const friend = (id, name, trustLevel) => ({ context: { friend: { id, name, trustLevel } } })
const who = { self: {}, family: friend("see-family", "Fern", "family"), friend: friend("see-friend", "Sol", "friend") }
;(async () => {
  const manager = new McpManager(), owner = { agentName, agentRoot }
  const view = await manager.start(owner, { media: JSON.parse(fs.readFileSync(`${agentRoot}/agent.json`, "utf8")).mcpServers.media })
  const tools = mcpToolsAsDefinitions(view), out = []
  for (const c of JSON.parse(fs.readFileSync(0, "utf8"))) {
    const t = tools.find((x) => x.tool.function.name === c.tool)
    let result; const t0 = Date.now()
    if (c.tool === "house_sweep (its report only)") { const r = await require("/opt/ouro/dist/repertoire/house-sweep.js").runHouseSweep({ agentRoot, replay: true }); result = { queue: r.queue, findings: r.findings.filter((f) => f.refs).map((f) => f), all: r.findings.filter((f) => !f.refs) } }
    else if (!t) result = { no_such_tool: c.tool }
    else try { result = await t.handler(c.args ?? {}, { ...owner, ...who[c.who ?? "self"] }) } catch (e) { result = { refused: `${e.name}: ${e.message}` } }
    if (typeof result === "string") try { result = JSON.parse(result) } catch {}
    out.push({ ...c, ms: Date.now() - t0, result })
  }
  fs.writeSync(1, `\n@@RESULT@@${JSON.stringify(out)}\n`); process.exit(0)
})().catch((e) => { console.error(e); process.exit(1) })
