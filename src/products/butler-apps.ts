import * as fs from "node:fs"
import * as path from "node:path"
import type { ToolDefinition } from "@ouro.bot/cli/repertoire/tools-base"

type Saved = Record<string, { url?: unknown; apiKey?: unknown; password?: unknown } | null>

/** Where the installer saves the address and key of each app the owner connects. */
export const appsFile = (agentRoot: string): string => path.join(agentRoot, "mcp", "media-credentials.json")

/** An address safe to show: a sign-in or key someone saved inside it stays out. */
const withoutLogin = (url: string): string => url.replace(/\/\/[^/]*@/u, "//").replace(/[?#].*$/u, "")

/** The apps the owner connected, by the names their entries have. An unreadable file or an entry without an address counts as none. */
function connectedApps(credentialsPath: string): { name: string; url: string }[] {
  try {
    const saved = JSON.parse(fs.readFileSync(credentialsPath, "utf8")) as Saved
    return Object.keys(saved).sort().flatMap((name) => {
      const url = saved[name]?.url
      return typeof url === "string" && url !== "" ? [{ name, url: withoutLogin(url) }] : []
    })
  } catch { return [] }
}

/**
 * Every saved key and password, for the harness to hide in what a tool returns (#226). A file that exists but can't be read throws, and the harness then holds the tool's output back, since it can't tell what to hide.
 */
export function savedKeys(agentRoot: string): { name: string; value: string }[] {
  const file = appsFile(agentRoot)
  if (!fs.existsSync(file)) return []
  const saved = (JSON.parse(fs.readFileSync(file, "utf8")) ?? {}) as Saved
  return Object.entries(saved).flatMap(([app, entry]) => {
    const found = [{ name: `${app}'s apiKey`, value: entry?.apiKey }, { name: `${app}'s password`, value: entry?.password }]
    if (typeof entry?.url === "string" && URL.canParse(entry.url)) {
      const { password, searchParams } = new URL(entry.url)
      // Read as a query value, since decodeURIComponent throws on a stray "%".
      found.push({ name: `the password in ${app}'s url`, value: new URLSearchParams(`p=${password.replaceAll("+", "%2B").replaceAll("&", "%26")}`).get("p") })
      for (const [key, value] of searchParams) if (/key|token|pass/iu.test(key)) found.push({ name: `the ${key} in ${app}'s url`, value })
    }
    return found.flatMap(({ name, value }) => typeof value === "string" && value !== "" ? [{ name, value }] : [])
  })
}

/**
 * The shell tool, saying that it reaches the server's own apps, at which addresses, and the command that calls them with their saved keys (call-app.ts). He is given the addresses because he opened the file to find one, and so printed
 * its keys (#226). The connected apps are read each time, so the list is never out of date. How each app works is left to the app, except Unmanic, SABnzbd and Deluge, which he can't find out from the app itself (#85). No key is ever quoted.
 */
export function withApps(shell: ToolDefinition, credentialsPath: string): ToolDefinition {
  const connected = connectedApps(credentialsPath)
  const has = (name: string) => connected.some((app) => app.name === name)
  const call = `node ${path.join(__dirname, "call-app.js")} ${credentialsPath}`
  const words = [
    `The server's apps answer this shell. Before you say you can't see or change something in an app, or that a tool for it is missing, ask that app's own web API with this command, not curl: ${call} <app> '<path>'. Keep the quotes around the path. It adds the app's saved key itself, so never look for a key, open that file or print a key; a key shown as [hidden] is a saved one, not a missing one. To send something, add the method and its JSON: ${call} <app> '<path>' POST '<json>'.`,
    connected.length > 0 && `The owner connected ${connected.map((app) => `${app.name} at ${app.url}`).join(", ")}.`,
    "Find an app's paths in its API docs instead of guessing; curl can read those, without a key. A blank or refused reply is a failed call, never an answer. Before any change, read the setting and tell them what it was, so it can be put back exactly. Never do that with a key or password: say you can't show it or put it back. After it, read the setting back before you say it worked, except after SABnzbd's mode=set_config, whose answer is already read back.",
    has("sabnzbd") && `SABnzbd's settings are in sections. '/api?mode=get_config&section=misc' lists its general ones, and '/api?mode=set_config&section=misc&keyword=<name>&value=<new>' changes one. Its servers, and its categories with their priority, folder and script, are entries with fields: '/api?mode=get_config&section=servers' lists the servers, '/api?mode=set_config&section=servers&keyword=<its name>&<field>=<new>' changes a field, such as enable=0 to turn a server off, and mode=del_config with its section and keyword removes one. URL-encode names and values. The answer to a change gives each field before and now: tell them both, and any note with them.`,
    has("deluge") && `Deluge has one path, '/json', and takes only POST with {"method":"<name>","params":[...]}. {"method":"system.listMethods","params":[]} lists the methods.`,
    `Unmanic is the app unmanic, connected or not. '/unmanic/api/v2/settings/libraries' lists its libraries, and '/unmanic/api/v2/settings/library/read' with POST and {"id":<library id>} gives the plugins each one runs, which are what it does to those files. '/unmanic/swagger/swagger.json' describes the rest; it's long, so list its paths first. Any other app on this server is usually at http://127.0.0.1 and its port: use curl for those. Where a tool of yours does the job, use that tool.`,
  ].filter(Boolean).join(" ")
  return { ...shell, tool: { ...shell.tool, function: { ...shell.tool.function, description: `${shell.tool.function.description} ${words}` } } }
}
