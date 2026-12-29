import * as fs from "node:fs"
import type { ToolDefinition } from "@ouro.bot/cli/repertoire/tools-base"

type Saved = Record<string, { url?: unknown; apiKey?: unknown } | null>

/** An address safe to show: a sign-in or key someone saved inside it stays out. */
const withoutLogin = (url: string): string => url.replace(/\/\/[^/]*@/u, "//").replace(/[?#].*$/u, "")

/** The apps the owner connected, by the names their entries have. An unreadable file or an entry without an address counts as none. */
function connectedApps(credentialsPath: string): { name: string; url: string; secret: string }[] {
  try {
    const saved = JSON.parse(fs.readFileSync(credentialsPath, "utf8")) as Saved
    return Object.keys(saved).sort().flatMap((name) => {
      const url = saved[name]?.url
      return typeof url === "string" && url !== "" ? [{ name, url: withoutLogin(url), secret: saved[name]?.apiKey ? "apiKey" : "password" }] : []
    })
  } catch { return [] }
}

/**
 * The shell tool, saying that it reaches the server's own apps, at which addresses, and where their keys are. He is given the addresses because he opened the file to find one, and so printed its keys (#226). The connected apps are
 * read each time, so the list is never out of date. How each app works is left to the app, except Unmanic and SABnzbd: he guessed wrong at both APIs every time he was tried (#85). No key is ever quoted.
 */
export function withApps(shell: ToolDefinition, credentialsPath: string): ToolDefinition {
  const connected = connectedApps(credentialsPath)
  const address = (name: string) => connected.find((app) => app.name === name)?.url.replace(/\/+$/u, "")
  const unmanic = address("unmanic") ?? "http://127.0.0.1:8888", sabnzbd = address("sabnzbd")
  const [first, ...rest] = connected.filter((app) => app.name !== "unmanic")
  const words = [
    "The server's apps answer this shell. Before you say you can't see or change something in an app, or that a tool for it is missing, ask that app's own web API with curl.",
    "Find its paths in its own API docs or web page instead of guessing. A blank or refused reply is a failed call, never an answer.",
    first && `The owner connected ${[first, ...rest].map((app) => `${app.name} at ${app.url}`).join(", ")}. ${credentialsPath} has the apiKey (or password) of each. Never print that file or a key. Read it into a variable in the same command: KEY=$(node -p 'JSON.parse(fs.readFileSync("${credentialsPath}"))["${first.name}"].${first.secret}')`,
    sabnzbd && `SABnzbd's API is ${sabnzbd}/api: mode=get_config&section=misc&keyword=<name>&output=json reads a setting, and mode=set_config with &value=<new> added changes it. Without a keyword it answers with that whole section, and without a section with all of them. Named entries work differently: mode=get_config&section=servers&keyword=<server name>&output=json reads a server, and mode=set_config&section=servers&keyword=<server name>&connections=4&quota=<its quota now> changes its connections (not &value=4), and its other fields the same way. Send &quota= with every change to a server, exactly as you read it and empty if it has none, or SABnzbd restarts that server's quota count. Only when they ask for a new quota, send that one instead, and say the count starts again. Other named sections such as categories use the same pattern, without the quota: &<field>=<new>. First list the section and confirm the exact existing name (its name field, not displayname); a wrong name can create an entry. URL-encode names and values. Responses can contain keys or passwords: print only names or the requested non-secret field. Before any change, read the value and tell them what it was, so it can be put back exactly. Never do that with a key or password: say you can't show it or put it back. After any change, read the setting back and confirm its value before saying it worked.`,
    `Unmanic needs no key. Its API is ${unmanic}/unmanic/api/v2: GET /settings/libraries lists its libraries, and POST /settings/library/read with {"id":<library id>} gives the plugins each one runs, which are what it does to those files. ${unmanic}/unmanic/swagger/swagger.json describes the rest; it's long, so list its paths first. Another app on this server is usually at http://127.0.0.1 and its port. Where a tool of yours does the job, use that tool.`,
  ].filter(Boolean).join(" ")
  return { ...shell, tool: { ...shell.tool, function: { ...shell.tool.function, description: `${shell.tool.function.description} ${words}` } } }
}
