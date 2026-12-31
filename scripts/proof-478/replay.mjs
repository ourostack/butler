let edits = 0
const seenResults = new Set()
function replay(body) {
  if (lastTold(body).includes("still holding something from an earlier")) return null
  const messages = body.messages ?? []
  const from = messages.findLastIndex(m => m.role === "user" && /Do the long job/.test(JSON.stringify(m.content)))
  const asked = JSON.stringify(messages.filter(m => m.role === "user"))
  if (from < 0 || asked.lastIndexOf("Are you there") > asked.lastIndexOf("Do the long job")) return null
  const tools = body.tools ?? []
  if (!tools.some(t => t.name === "settle")) return null
  const blocks = messages.slice(from).flatMap(m => Array.isArray(m.content) ? m.content : [])
  const uses = blocks.filter(b => b.type === "tool_use")
  const did = name => uses.filter(b => b.name === name)
  const resultFor = use => blocks.find(b => b.type === "tool_result" && b.tool_use_id === use.id)
  for (const result of blocks.filter(b => b.type === "tool_result")) {
    const use = uses.find(u => u.id === result.tool_use_id)
    if (use && !seenResults.has(use.id)) {
      seenResults.add(use.id)
      fs.appendFileSync("/srv/try/out/tool-results.txt", `${new Date().toISOString()} ${use.name} ${JSON.stringify(use.input)}\n${JSON.stringify(result.content)}\n\n`)
    }
  }
  const call = (name, input) => {
    const tool = tools.find(t => t.name === name)
    return (!tool || tool.defer_loading) && !JSON.stringify(uses).includes(`select:${name}`)
      ? { type: "tool_use", name: "find_tools", input: { query: `select:${name}` } }
      : { type: "tool_use", name, input }
  }
  if (!did("speak").length && !edits) return call("speak", { message: "I am testing an edit to my released tool while a multi-step job runs, then checking that the turn and file survive as expected." })
  if (!did("edit_file").length && !did("query_active_work").length) {
    if (edits) return call("query_active_work", { section: "health" })
    const line = "// Where this server's files live inside the bundle it ships in"
    const use = call("edit_file", { path: "mcp/media-mcp.mjs", old_string: line, new_string: `// Disposable release verification edit.\n${line}` })
    if (use.name === "edit_file") edits++
    return use
  }
  if (did("query_active_work").length) return { type: "tool_use", name: "settle", input: { answer: "The long job restarted.", intent: "complete" } }
  const completed = did("shell").filter(use => /^"proof-step-\d+\\n"$/.test(JSON.stringify(resultFor(use)?.content)))
  if (completed.length < 12) {
    const message = `The disposable job has completed ${completed.length} of 12 steps; I am continuing the next step.`
    if (!did("speak").some(use => use.input.message === message)) return call("speak", { message })
    return call("shell", { command: `sleep 20; echo proof-step-${completed.length + 1}` })
  }
  return { type: "tool_use", name: "settle", input: { answer: "The long job completed in one turn.", intent: "complete" } }
}
