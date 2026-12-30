import * as fs from "node:fs"
import * as path from "node:path"
import { randomBytes } from "node:crypto"
import { getAgentRoot } from "@ouro.bot/cli/heart/identity"
import { assertRelationshipToolOwner } from "@ouro.bot/cli/repertoire/tool-arguments"
import { withCode } from "@ouro.bot/cli/repertoire/tool-error-code"
import type { ToolDefinition } from "@ouro.bot/cli/repertoire/tools-base"
import { callApp } from "./call-app"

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

/** What one answer shows at most; the harness cuts a tool's result at 32,000 characters. */
const SHOWN = 30_000

/** As the harness judges it: a password that could be an ordinary word, such as Deluge's own "deluge", would be hidden in folder names too. The harness hides those where they are labelled as a password. */
const ordinary = (value: string): boolean => value.length < 8 || (value.length < 16 && /^[A-Za-z]?[a-z]*$/u.test(value))

/** An answer too long to show whole is saved beside the shell's own long outputs, so he can search it there. Keys are hidden before either, since the cut could split one. */
function fitted(text: string, agentRoot: string): string {
  if (text.length <= SHOWN) return text
  const keys = savedKeys(agentRoot).filter(({ value }) => !ordinary(value)).flatMap(({ value }) => [value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)])
  const safe = keys.reduce((left, key) => left.replaceAll(key, "[hidden]"), text)
  const folder = path.join(agentRoot, "state", "tool-output")
  const file = path.join(folder, `${Date.now()}-${randomBytes(3).toString("hex")}.txt`)
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(file, safe, { mode: 0o600 })
  return `[Only the first ${SHOWN} of ${safe.length} characters are shown. All of it is in ${file}, to search with the shell.]\n${safe.slice(0, SHOWN)}`
}

/** One tool that calls any app on the server with its saved key (#85). Each turn's copy is described by `withApps`. */
export const callAppToolDefinition: ToolDefinition = {
  tool: {
    type: "function",
    function: {
      name: "call_app",
      description: "Read or change anything in one of the server's apps, through the app's own web API.",
      parameters: {
        type: "object",
        properties: {
          app: { type: "string", description: "The app's name." },
          path: { type: "string", description: "The path after the app's address, with its question, such as /api/v3/system/status." },
          method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE"], description: "GET when left out, or POST when there is a body." },
          body: { type: "string", description: "JSON to send, as text." },
        },
        required: ["app", "path"],
        additionalProperties: false,
      },
    },
  },
  handler: async ({ app, path: where, method, body }, ctx) => {
    assertRelationshipToolOwner(ctx)
    const agentRoot = ctx?.agentRoot ?? getAgentRoot(ctx?.agentName)
    // An app may take more than a minute to search, and a turn must not hang on one that never answers.
    const limit = AbortSignal.timeout(300_000)
    const { ok, text } = await callApp(appsFile(agentRoot), app, where, method, body, ctx?.signal ? AbortSignal.any([ctx.signal, limit]) : limit)
    return ok ? fitted(text, agentRoot) : withCode(fitted(text, agentRoot), "app-call-failed")
  },
  ax: {
    id: "tool:call_app", group: "turn-sanctuary", effect: "write", eager: true,
    when: "Pick this over curl in the shell for Sonarr, SABnzbd, Unmanic and the rest, when no narrower tool does the job.",
    errors: [{ code: "app-call-failed", means: "The app refused the call, couldn't be reached, or the call was wrong; the message says which.", fix: "Correct what the message names. If a change may have gone out, read the setting back before sending it again." }],
  },
  summaryKeys: ["app", "method", "path"],
  // As the same call from the shell is judged: a change here is the owner's own request, and most of these apps read with POST too.
  riskProfile: { mutates: "none", risk: "low" },
}

/**
 * The shell and, before it, call_app: offered together, so that he has the app's saved key added wherever he could reach the app at all. He is given the addresses because he opened the file to find one, and so printed
 * its keys (#226). The connected apps are read each time, so the list is never out of date. How each app works is left to the app, except Unmanic, SABnzbd and Deluge, which he can't find out from the app itself (#85). No key is ever quoted.
 */
export function withApps(shell: ToolDefinition, credentialsPath: string): ToolDefinition[] {
  const connected = connectedApps(credentialsPath)
  const has = (name: string) => connected.some((app) => app.name === name)
  const words = [
    "Before you say you can't see or change something in an app, or that a tool for it is missing, ask the app itself with this. It adds the app's saved key, so never look for a key or print one; [hidden] in an answer stands for a saved key, not a missing one, and is never sent back.",
    connected.length > 0 && `The owner connected ${connected.map((app) => `${app.name} at ${app.url}`).join(", ")}.`,
    "Find an app's paths in its API docs instead of guessing. A blank or refused reply is a failed call, never an answer. Before any change, read the setting and tell them what it was, so it can be put back exactly. Never do that with a key or password: say you can't show it or put it back. After it, read the setting back before you say it worked, except after SABnzbd's mode=set_config, whose answer is already read back.",
    has("sabnzbd") && "SABnzbd's settings are in sections. /api?mode=get_config&section=misc lists its general ones, and /api?mode=set_config&section=misc&keyword=NAME&value=NEW changes one. Its news servers, its RSS feeds, and its categories with their priority, folder and script, are entries with fields: /api?mode=get_config&section=rss lists the feeds, section=categories the categories and section=servers the news servers, which are not feeds. /api?mode=set_config&section=servers&keyword=NAME&FIELD=NEW changes a field, such as enable=0 to turn a server off, and mode=del_config with its section and keyword removes one. URL-encode names and values. The answer to a change gives each field before and now: tell them both, and any note with them.",
    has("deluge") && `Deluge has one path, /json, and takes only POST with {"method":"NAME","params":[...]}. {"method":"system.listMethods","params":[]} lists the methods.`,
    `Unmanic is the app unmanic, connected or not. /unmanic/api/v2/settings/libraries lists its libraries, and /unmanic/api/v2/settings/library/read with the body {"id":LIBRARY_ID} gives the plugins each one runs, which are what it does to those files. /unmanic/swagger/swagger.json describes the rest. Where a narrower tool of yours does the job, use that tool.`,
  ]
  const { function: call } = callAppToolDefinition.tool
  const { properties } = call.parameters as { properties: Record<string, object> }
  const apps = [...new Set([...connected.map((app) => app.name), "unmanic"])]
  const described = (tool: ToolDefinition, more: object): ToolDefinition => ({ ...tool, tool: { ...tool.tool, function: { ...tool.tool.function, ...more } } })
  return [
    described(callAppToolDefinition, {
      description: [call.description, ...words].filter(Boolean).join(" "),
      parameters: { ...call.parameters, properties: { ...properties, app: { ...properties.app, enum: apps } } },
    }),
    described(shell, { description: `${shell.tool.function.description} To read or change something in one of the server's apps (${apps.join(", ")}), use call_app instead of this: it adds the app's saved key, so never look for one. Any other app on this server is usually at http://127.0.0.1 and its port, and curl reaches it.` }),
  ]
}
