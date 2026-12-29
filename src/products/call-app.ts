/**
 * The command the Butler's shell calls a connected app with (#85). It adds the app's saved key itself, so he never handles one.
 *   node call-app.js <credentials file> <app> '<path>' [POST|PUT|DELETE] ['<JSON>']
 * SABnzbd's settings get more help than the other apps' do, because telling him how they work was tried twice and he still broke them: it names what exists, keeps a server's quota count, and says what each change replaced.
 */
import * as fs from "node:fs"

type Entry = Record<string, unknown>
type Answer = { ok: boolean; text: string; body?: Entry }

const no = (text: string): Answer => ({ ok: false, text })
const json = (value: unknown): string => JSON.stringify(value, null, 1)
const parsed = (text: string): Entry | undefined => { try { return JSON.parse(text) as Entry } catch { return undefined } }

/** One call, for as long as the shell gives it. A redirect may lead to another host, which must never get the key, so none is followed. */
const send = (url: string, init: RequestInit = {}): Promise<Response> => fetch(url, { ...init, redirect: "manual" })

async function answerOf(reply: Response): Promise<Answer> {
  const text = await reply.text()
  if (reply.status >= 300 && reply.status < 400) return no(`It sent this on to ${withoutSecrets(reply.headers.get("location"))} instead of answering, so that path isn't in its API.`)
  if (!reply.ok) return no(`It refused this (HTTP ${reply.status}). ${text.slice(0, 2000)}`)
  if (/^\s*<(?:!doctype|html)/iu.test(text)) return no("It answered with its web page, so that path isn't in its API.")
  return { ok: true, text: text.trim() || `It took this (HTTP ${reply.status}) and sent nothing back.`, body: parsed(text) }
}

/** SABnzbd keeps its settings in sections. These hold a list of named entries; the others hold plain settings. */
const NAMED = ["servers", "categories", "rss", "sorters", "indexers"]
const PRIORITIES = ["-100", "-2", "-1", "0", "1", "2"]
/** Without this he read -100 as low, and set 0 when they asked for high. */
const PRIORITY = "For a category or a feed, priority is -100 for default, -2 paused, -1 low, 0 normal, 1 high or 2 force."
const SECRET = /password$|pwd$|api_?key$|nzb_?key$|user_?key$|token$|secret$|^apprise_(?!.*enable)/iu

/** A copy without keys and passwords, whether they are fields of their own or inside an address. */
function withoutSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutSecrets)
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, SECRET.test(key) && inner ? "[hidden]" : withoutSecrets(inner)]))
  return typeof value === "string" ? value.replace(/([?&](?:api_?key|passkey|password|token|r)=)[^&\s]+/giu, "$1[hidden]").replace(/(:\/\/)[^/\s]*@/gu, "$1[hidden]@") : value
}

/** What a change did, as SABnzbd reads now: each field asked for, and any other that changed with it. */
function changed(name: string, before: Entry, now: Entry, asked: Map<string, string>, section: string): Answer {
  const differs = (field: string) => json(before[field]) !== json(now[field])
  // A removed feed filter is in what was there before, and not in what is there now.
  const fields = Object.keys({ ...before, ...now }).filter((field) => asked.has(field) || differs(field))
  const pick = (from: Entry) => withoutSecrets(Object.fromEntries(fields.map((field) => [field, from[field] ?? null])))
  const other = fields.filter((field) => asked.has(field) && !SECRET.test(field) && String(now[field]) !== asked.get(field))
  // A saved password reads as stars before and after, so it can't be compared.
  const notes = [
    fields.every((field) => !differs(field) && !SECRET.test(field)) && "Nothing is different from before.",
    other.length && `SABnzbd didn't take what was sent for ${other.join(", ")} as it is: see now.`,
    fields.includes("priority") && section !== "servers" && PRIORITY,
    differs("quota") && "The quota changed, so SABnzbd counts its use from now on. Tell them.",
  ].filter(Boolean)
  return { ok: true, text: json({ name, before: pick(before), now: pick(now), ...(notes.length && { note: notes.join(" ") }) }) }
}

async function sabnzbd(base: string, key: string, path: string): Promise<Answer> {
  const ask = async (question: URLSearchParams): Promise<Answer> => {
    const all = new URLSearchParams(question)
    all.set("output", "json")
    all.set("apikey", key)
    const answer = await answerOf(await send(`${base}/api?${all}`))
    if (!answer.body) return answer
    if (answer.body.error === "not implemented") return no(`SABnzbd doesn't know that mode, or the name sent with it. mode=get_config reads its settings, mode=set_config changes them, and mode=queue lists its downloads.`)
    return { ok: answer.body.status !== false, text: json(withoutSecrets(answer.body)), body: answer.body }
  }
  // Only the question is taken from the path: SABnzbd answers /api/ with a redirect that drops it.
  const asked = new URLSearchParams(path.replace(/^[^?]*\??/u, ""))
  const create = asked.get("create") === "1"
  asked.delete("create")
  const mode = String(asked.get("mode")), section = asked.get("section")
  if (!section || !["get_config", "set_config", "del_config"].includes(mode)) return ask(asked)

  const settings = () => ask(new URLSearchParams({ mode: "get_config" }))
  const read = await settings()
  const config = read.body?.config as Record<string, Entry | Entry[]> | undefined
  if (!config) return no(`SABnzbd didn't give its settings, so nothing was changed. ${read.text}`)
  const named = NAMED.includes(section), keyword = asked.get("keyword") ?? (named ? asked.get("name") : null)
  const refuse = (why: string) => no(mode === "get_config" ? why : `Nothing was changed. ${why}`)
  if (!named && !(section in config)) return refuse(`SABnzbd has no section "${section}". It has ${[...new Set([...NAMED, ...Object.keys(config)])].join(", ")}.`)
  const shows = (value: unknown): Answer => ({ ok: true, text: `${json(withoutSecrets(value))}${section === "categories" ? `\n${PRIORITY}` : ""}` })
  if (!keyword) return mode === "get_config" ? shows(config[section] ?? []) : refuse(`Add &keyword= with the name of the ${named ? "entry" : "setting"}.`)

  // Saved, either would replace the real password; SABnzbd itself ignores stars, which would look like a change that worked.
  if (mode === "set_config" && [...asked.values()].some((value) => /\[hidden\]|^\*{2,}$/u.test(value))) return refuse("[hidden] and stars stand for a saved key or password, so they can't be sent as a value. Leave that field out and it stays as it is.")

  if (!named) {
    const before = config[section] as Entry
    if (!(keyword in before)) return refuse(`"${section}" has no setting "${keyword}". It has ${Object.keys(before).join(", ")}.`)
    if (mode === "get_config") return shows({ [keyword]: before[keyword] })
    if (mode === "del_config" || !asked.has("value")) return refuse("A setting can't be removed, only changed: mode=set_config with &value=<new>.")
    const answer = await ask(asked)
    return answer.ok ? changed(keyword, before, { ...before, ...(answer.body?.config as Record<string, Entry> | undefined)?.[section] }, new Map([[keyword, String(asked.get("value"))]]), section) : answer
  }

  const entries = (config[section] ?? []) as Entry[]
  const wanted = section === "categories" ? keyword.toLowerCase() : keyword
  // SABnzbd's own pages show a server's display name, but its API takes that for the name of a new server.
  const shown = entries.filter((entry) => String(entry.displayname).toLowerCase() === wanted.toLowerCase())
  const found = entries.find((entry) => entry.name === wanted) ?? (shown.length === 1 ? shown[0] : undefined)
  if (!found && !(create && mode === "set_config")) {
    const names = entries.map((entry) => `${entry.name}${entry.displayname && entry.displayname !== entry.name ? ` (shown as "${entry.displayname}")` : ""}`)
    return refuse(`There is no "${keyword}" in ${section}. It has: ${names.join(", ") || "nothing"}.${mode === "set_config" ? " Only if they asked for a new one, add &create=1." : ""}`)
  }
  if (mode === "get_config") return shows(found)
  const name = String(found?.name ?? wanted)
  asked.delete("name")
  asked.set("keyword", name)
  if (mode === "del_config") {
    const answer = await ask(asked)
    return answer.ok ? { ok: true, text: json({ removed: withoutSecrets(found) }) } : answer
  }

  const fields = [...asked.keys()].filter((field) => !["mode", "section", "keyword", "output", "apikey"].includes(field))
  // A feed also takes the fields of its filters, which it doesn't list.
  const strange = found && section !== "rss" ? fields.filter((field) => !(field in found)) : []
  if (strange.length || !fields.length) return refuse(`${strange.length ? `"${name}" has no field ${strange.join(", ")}` : "No field was given"}. Change one with &<field>=<new>.${found ? ` It has ${Object.keys(found).join(", ")}.` : ""}`)
  if (section === "categories" && !PRIORITIES.includes(asked.get("priority") ?? "0")) return refuse(PRIORITY)
  if (fields.some((field) => /^filter\d+$/u.test(field))) return refuse("Sent like that, a filter replaces all the feed's others. Change one with filter_action=update&index=<its number> and its fields, such as filter_text, all of them, and remove one with filter_action=delete&index=<its number>.")
  // SABnzbd saves "0,1" as one item, and then can't read any of its settings.
  for (const field of ["sort_type", "sort_cats"]) {
    const items = asked.getAll(field).flatMap((value) => value.split(",")).map((item) => item.trim())
    asked.delete(field)
    if (field === "sort_type" && items.some((item) => !/^\d+$/u.test(item))) return refuse("sort_type takes only numbers, with commas between them.")
    for (const item of items) asked.append(field, item)
  }
  // SABnzbd takes a missing quota for a changed one, and starts that server's count again.
  if (section === "servers" && found && !asked.has("quota")) asked.set("quota", String(found.quota))
  const answer = await ask(asked)
  if (!answer.ok) return answer
  const now = ((await settings()).body?.config as Record<string, Entry[]> | undefined)?.[section]?.find((entry) => entry.name === name)
  if (!now) return no(`SABnzbd took the change, but "${name}" can't be read back. Read it again before you say it worked.`)
  return found ? changed(name, found, now, new Map(fields.map((field) => [field, asked.getAll(field).join()])), section) : { ok: true, text: json({ added: withoutSecrets(now) }) }
}

/** Deluge takes calls only from a session, which its password opens. */
async function deluge(base: string, password: string, body: string): Promise<Answer> {
  const call = parsed(body)
  if (!call?.method) return no(`Deluge takes only POST /json with {"method":"<name>","params":[...]}.`)
  const post = (content: Entry, cookie: string) => send(`${base}/json`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie }, body: json({ params: [], id: 1, ...content }) })
  const login = await post({ method: "auth.login", params: [password] }, "")
  const opened = await answerOf(login)
  if (opened.body?.result !== true) return no(`Deluge refused the saved password. ${opened.text}`)
  return answerOf(await post(call, login.headers.getSetCookie().map((cookie) => cookie.split(";")[0]).join("; ")))
}

export async function callApp(credentialsPath: string, app: string, path: string, method = "GET", body = ""): Promise<Answer> {
  try {
    // Unmanic has no key, so the installer doesn't ask for it.
    const saved = { unmanic: { url: "http://127.0.0.1:8888" }, ...(fs.existsSync(credentialsPath) ? JSON.parse(fs.readFileSync(credentialsPath, "utf8")) as object : {}) } as Record<string, { url?: string; apiKey?: string; password?: string } | null>
    const { url, apiKey = "", password = "" } = saved[app] ?? {}
    if (!url) return no(`"${app}" isn't connected. These are: ${Object.keys(saved).sort().join(", ")}.`)
    const base = url.replace(/\/\/[^/]*@/u, "//").replace(/[?#].*$/u, "").replace(/\/+$/u, "")
    const within = path.startsWith(`${base}/`) ? path.slice(base.length) : path.replace(/^(?!\/)/u, "/")
    if (/^\/\w+:\/\//u.test(within)) return no(`Give only the path after ${base}.`)
    if (app === "sabnzbd") return await sabnzbd(base, apiKey, within)
    if (app === "deluge") return await deluge(base, password, body)
    return await answerOf(await send(base + within, {
      method: method.toUpperCase(),
      headers: { Accept: "application/json", [app === "jellyfin" ? "X-Emby-Token" : "X-Api-Key"]: apiKey, ...(body && { "Content-Type": "application/json" }) },
      ...(body && { body }),
    }))
  } catch (error) {
    // Its message can hold the address it tried, and SABnzbd's has the key in it.
    const { name, cause } = error as Error & { cause?: { code?: string } }
    return no(`The call to ${app} failed (${cause?.code ?? name}). If this was a change, read it back before you try again.`)
  }
}

/* v8 ignore next 6 -- the entry point, which a test runs as a program once it's built @preserve */
if (require.main === module) {
  const [credentialsPath = "", app = "", path = "", ...rest] = process.argv.slice(2)
  void callApp(credentialsPath, app, path, ...rest).then(({ ok, text }) => {
    process.stdout.write(`${text}\n`)
    process.exitCode = ok ? 0 : 1
  })
}
