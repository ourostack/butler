// As see87/ask.cjs, but one connection stays open, so a search is followed by a grab in the same program: a call a line, an answer a line.
const fs = require("fs"), readline = require("readline")
const root = ["/opt/ouro/node_modules/@ouro.bot/cli/dist", "/opt/ouro/dist"].find((d) => fs.existsSync(`${d}/repertoire/mcp-manager.js`))
const { McpManager } = require(`${root}/repertoire/mcp-manager.js`), { mcpToolsAsDefinitions } = require(`${root}/repertoire/mcp-tools.js`)
const agentName = process.argv[2], agentRoot = `/home/ouro/AgentBundles/${agentName}.ouro`
const friend = (id, name, trustLevel) => ({ context: { friend: { id, name, trustLevel } } })
const who = { self: {}, family: friend("see-family", "Fern", "family"), friend: friend("see-friend", "Sol", "friend") }
;(async () => {
  const owner = { agentName, agentRoot }, view = await new McpManager().start(owner, { media: JSON.parse(fs.readFileSync(`${agentRoot}/agent.json`, "utf8")).mcpServers.media })
  const tools = mcpToolsAsDefinitions(view)
  fs.writeSync(1, `\n@@${JSON.stringify({ tools: tools.map((t) => ({ name: t.tool.function.name, parameters: t.tool.function.parameters })) })}\n`)
  for await (const line of readline.createInterface({ input: process.stdin })) {
    const c = JSON.parse(line), t = tools.find((x) => x.tool.function.name === c.tool), at = Date.now(); let r
    if (!t) r = { no_such_tool: c.tool }; else try { r = await t.handler(c.args ?? {}, { ...owner, ...who[c.who ?? "family"] }) } catch (e) { r = { refused: `${e.name}: ${e.message}` } }
    if (typeof r === "string") try { r = JSON.parse(r) } catch {}
    fs.writeSync(1, `\n@@${JSON.stringify({ result: r, seconds: Math.round((Date.now() - at) / 100) / 10 })}\n`)
  }
  process.exit(0)
})().catch((e) => { console.error(e); process.exit(1) })
