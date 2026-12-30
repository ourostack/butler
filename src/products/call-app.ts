/**
 * What the Butler's call_app tool does (#85): one call to an app on the server, with the app's saved key added here, so he never handles one.
 * SABnzbd's settings get more help than the other apps' do, because telling him how they work was tried twice and he still broke them: it names what exists, keeps a server's quota count, and says what each change replaced.
 */
import * as fs from "node:fs"

type Entry = Record<string, unknown>
type Answer = { ok: boolean; text: string; body?: Entry }

const no = (text: string): Answer => ({ ok: false, text })
const json = (value: unknown): string => JSON.stringify(value, null, 1)
const parsed = (text: string): Entry | undefined => { try { return JSON.parse(text) as Entry } catch { return undefined } }

type Send = (url: string, init?: RequestInit) => Promise<Response>

async function answerOf(reply: Response): Promise<Answer> {
  const text = await reply.text()
  if (reply.status >= 300 && reply.status < 400) return no(`It sent this on to ${withoutSecrets(reply.headers.get("location"))} instead of answering, so that path isn't in its API.`)
  const page = /^\s*<(?:!doctype|html)/iu.test(text)
  if (!reply.ok) return no(`It refused this (HTTP ${reply.status}). ${page ? "It gave no reason, only a web page." : text}`)
  if (page) return no("It answered with its web page, so that path isn't in its API.")
  return { ok: true, text: text.trim() || `It took this (HTTP ${reply.status}) and sent nothing back.`, body: parsed(text) }
}

/** SABnzbd keeps its settings in sections. These hold a list of named entries; the others hold plain settings. */
const NAMED = ["servers", "categories", "rss", "sorters", "indexers"]
const LISTS = ["sort_type", "sort_cats"]
/** What a feed and each of its filters both have. */
const SHARED = ["cat", "pp", "script", "priority"]
const PRIORITIES = new Map([["-100", "default"], ["-2", "paused"], ["-1", "low"], ["0", "normal"], ["1", "high"], ["2", "force"]])
const meant = (number: string) => `${PRIORITIES.get(number)} (${number})`
/** Without this he set 0 when they asked for high. */
const PRIORITY = `The priority of a category, a feed or a feed's filter is one of ${[...PRIORITIES.keys()].map(meant).join(", ")}. Default is no priority of its own: a feed takes its category's, and a category takes that of *.`
const SECRET = /password$|pwd$|api_?key$|nzb_?key$|user_?key$|token$|secret$|^apprise_(?!.*enable)/iu

/** What stands for a saved key in what he is shown, here and in the harness, also as an address writes it. Saved in an app, it would replace the real key. */
const STAND_IN = /(?:\[|%5B)hidden(?:[\]:]|%5D|%3A)/iu

/** A copy without keys and passwords, whether they are fields of their own or inside an address. */
function withoutSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutSecrets)
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, SECRET.test(key) && inner ? "[hidden]" : withoutSecrets(inner)]))
  return typeof value === "string" ? value.replace(/([?&](?:api_?key|passkey|password|token|r)=)[^&\s]+/giu, "$1[hidden]").replace(/(:\/\/)[^/\s]*@/gu, "$1[hidden]@") : value
}

/** An entry of a section as he reads it. With -100 for default he named that as the lowest, also with a note beside it (#412), so each priority says what it means. */
function readable(value: unknown, section: string): unknown {
  if (!["categories", "rss"].includes(section)) return withoutSecrets(value)
  if (Array.isArray(value)) return value.map((entry) => readable(entry, section))
  const worded = (priority: unknown) => PRIORITIES.has(String(priority)) ? meant(String(priority)) : priority
  // A filter is a list, with its priority sixth.
  return withoutSecrets(Object.fromEntries(Object.entries(value as Entry).map(([field, inner]) => [field, field === "priority" ? worded(inner) : /^filter\d+$/u.test(field) && Array.isArray(inner) ? inner.map((item, at) => at === 5 ? worded(item) : item) : inner])))
}

/** The number SABnzbd takes for a priority, however he writes it: "-1", "low" or "low (-1)". */
const numbered = (priority: string): string => [...PRIORITIES.keys()].find((number) => [number, PRIORITIES.get(number), meant(number)].includes(priority.trim().toLowerCase())) ?? priority

/** What a change did, as SABnzbd reads now: each field asked for, and any other that changed with it. */
function changed(name: string, before: Entry, now: Entry, asked: Map<string, string>, section: string): Answer {
  const differs = (field: string) => json(before[field]) !== json(now[field])
  // A removed feed filter is in what was there before, and not in what is there now.
  const fields = Object.keys({ ...before, ...now }).filter((field) => asked.has(field) || differs(field))
  const pick = (from: Entry) => readable(Object.fromEntries(fields.map((field) => [field, from[field] ?? null])), section)
  // SABnzbd drops the spaces around the commas of a list.
  const plain = (value: unknown) => String(value).replace(/\s*,\s*/gu, ",")
  const other = fields.filter((field) => asked.has(field) && !SECRET.test(field) && plain(now[field]) !== plain(asked.get(field)))
  // A saved password reads as stars before and after, so it can't be compared.
  const notes = [
    fields.every((field) => !differs(field) && !SECRET.test(field)) && "Nothing is different from before.",
    other.length && `SABnzbd didn't take what was sent for ${other.join(", ")} as it is: see now.`,
    fields.includes("priority") && section !== "servers" && PRIORITY,
    differs("quota") && "The quota changed, so SABnzbd counts its use from now on. Tell them.",
  ].filter(Boolean)
  return { ok: true, text: json({ name, before: pick(before), now: pick(now), ...(notes.length && { note: notes.join(" ") }) }) }
}

async function sabnzbd(send: Send, base: string, key: string, path: string, body: string): Promise<Answer> {
  const ask = async (question: URLSearchParams): Promise<Answer> => {
    const all = new URLSearchParams(question)
    all.set("output", "json")
    all.set("apikey", key)
    const answer = await answerOf(await send(`${base}/api?${all}`))
    if (!answer.body) return answer
    if (answer.body.error === "not implemented") return no(`SABnzbd doesn't know that mode, or the name sent with it. mode=get_config reads its settings, mode=set_config changes them, and mode=queue lists its downloads.`)
    return { ok: answer.body.status !== false, text: json(withoutSecrets(answer.body)), body: answer.body }
  }
  // Only the question is taken from the path: SABnzbd answers /api/ with a redirect that drops it. It reads no JSON, so a body's fields join the question.
  const asked = new URLSearchParams(path.replace(/^[^?]*\?|^\/(?:api\b\/?)?/u, ""))
  for (const [field, value] of Object.entries(parsed(body) ?? {})) asked.set(field, String(value))
  const create = asked.get("create") === "1"
  asked.delete("create")
  const mode = String(asked.get("mode"))
  // Of a setting's field sent twice, SABnzbd takes the last, so that is the one to check. It takes the first value, and every item of a list.
  if (mode.endsWith("_config")) for (const field of new Set(asked.keys())) if (![...LISTS, "uri", "value"].includes(field)) asked.set(field, asked.getAll(field).at(-1)!)
  const section = asked.get("section")
  // A server's priority is a plain number. A download's is sent as value2. Sent twice, the last one counts.
  const urgency = mode === "queue" && asked.get("name") === "priority" ? "value2" : "priority"
  if (section !== "servers" && asked.has(urgency)) asked.set(urgency, numbered(asked.getAll(urgency).at(-1)!))
  if ((mode === "config" && asked.get("name") === "set_apikey") || (mode === "set_config" && asked.getAll("section").includes("misc") && asked.getAll("keyword").includes("api_key"))) return no("Nothing was changed. That is the key you reach SABnzbd with, so a new one would lock you out. They can change it on SABnzbd's own page, and then the saved one here has to be changed too.")
  if (!section || !["get_config", "set_config", "del_config"].includes(mode)) {
    const answer = await ask(asked)
    // All the settings at once hold the categories and feeds too. It comes first, because only the start of a long answer is shown.
    if (!answer.body?.config || mode !== "get_config") return answer
    const all = Object.fromEntries(Object.entries(answer.body.config as Entry).map(([name, value]) => [name, readable(value, name)]))
    return { ...answer, text: json({ note: PRIORITY, ...(withoutSecrets({ ...answer.body, config: all }) as Entry) }) }
  }

  const settings = () => ask(new URLSearchParams({ mode: "get_config" }))
  const read = await settings()
  const config = read.body?.config as Record<string, Entry | Entry[]> | undefined
  if (!config) return no(`SABnzbd didn't give its settings, so nothing was changed. ${read.text}`)
  const named = NAMED.includes(section), keyword = asked.get("keyword") ?? (named ? asked.get("name") : null)
  const refuse = (why: string) => no(mode === "get_config" ? why : `Nothing was changed. ${why}`)
  if (!named && !(section in config)) return refuse(`SABnzbd has no section "${section}". It has ${[...new Set([...NAMED, ...Object.keys(config)])].join(", ")}.`)
  const shows = (value: unknown): Answer => ({ ok: true, text: `${json(readable(value, section))}${["categories", "rss"].includes(section) ? `\n${PRIORITY}` : ""}` })
  if (!keyword) return mode === "get_config" ? shows(config[section] ?? []) : refuse(`Add &keyword= with the name of the ${named ? "entry" : "setting"}.`)

  // Saved, either would replace the real password; SABnzbd itself ignores stars, which would look like a change that worked.
  if (mode === "set_config" && [...asked.values()].some((value) => STAND_IN.test(value) || /^\*{2,}$/u.test(value))) return refuse("[hidden] and stars stand for a saved key or password, so they can't be sent as a value. Leave that field out and it stays as it is.")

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
    return answer.ok ? { ok: true, text: json({ removed: readable(found, section) }) } : answer
  }

  const fields = [...asked.keys()].filter((field) => !["mode", "section", "keyword", "output", "apikey"].includes(field))
  // A feed also takes the fields of its filters, which it doesn't list.
  const strange = found && section !== "rss" ? fields.filter((field) => !(field in found)) : []
  if (strange.length || !fields.length) return refuse(`${strange.length ? `"${name}" has no field ${strange.join(", ")}` : "No field was given"}. Change one with &<field>=<new>.${found ? ` It has ${Object.keys(found).join(", ")}.` : ""}`)
  // A filter may have no priority of its own.
  const priority = asked.get("priority") ?? "0"
  if (["categories", "rss"].includes(section) && !PRIORITIES.has(priority) && !(priority === "" && asked.has("filter_action"))) return refuse(PRIORITY)
  if (fields.some((field) => /^filter\d+$/u.test(field))) return refuse("Sent like that, a filter replaces all the feed's others. Change one with filter_action=update&index=<its number> and its fields, such as filter_text, all of them, and remove one with filter_action=delete&index=<its number>.")
  // SABnzbd saves "0,1" as one item, and then can't read any of its settings.
  for (const field of LISTS) {
    const items = asked.getAll(field).flatMap((value) => value.split(",")).map((item) => item.trim())
    asked.delete(field)
    if (field === "sort_type" && items.some((item) => !/^\d+$/u.test(item))) return refuse("sort_type takes only numbers, with commas between them.")
    for (const item of items) asked.append(field, item)
  }
  // SABnzbd takes a missing quota for a changed one, and starts that server's count again.
  if (section === "servers" && found && !asked.has("quota")) asked.set("quota", String(found.quota))
  const answer = await ask(asked)
  if (!answer.ok) return answer
  // SABnzbd gives what is sent for a filter to its feed as well, so the feed's own are put back.
  const forFilter = found && asked.has("filter_action") ? SHARED.filter((field) => fields.includes(field)) : []
  if (forFilter.length) await ask(new URLSearchParams({ mode, section, keyword: name, ...Object.fromEntries(forFilter.map((field) => [field, String(found![field])])) }))
  const now = ((await settings()).body?.config as Record<string, Entry[]> | undefined)?.[section]?.find((entry) => entry.name === name)
  if (!now) return no(`SABnzbd took the change, but "${name}" can't be read back. Read it again before you say it worked.`)
  return found ? changed(name, found, now, new Map(fields.filter((field) => !forFilter.includes(field)).map((field) => [field, asked.getAll(field).join()])), section) : { ok: true, text: json({ added: readable(now, section) }) }
}

/** Deluge takes calls only from a session, which its password opens. */
async function deluge(send: Send, base: string, password: string, body: string): Promise<Answer> {
  const call = parsed(body)
  if (!call?.method) return no(`Deluge takes only POST /json with {"method":"<name>","params":[...]}.`)
  const post = (content: Entry, cookie: string) => send(`${base}/json`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie }, body: json({ params: [], id: 1, ...content }) })
  const login = await post({ method: "auth.login", params: [password] }, "")
  const opened = await answerOf(login)
  if (opened.body?.result !== true) return no(`Deluge refused the saved password. ${opened.text}`)
  const answer = await answerOf(await post(call, login.headers.getSetCookie().map((cookie) => cookie.split(";")[0]).join("; ")))
  // Deluge sends its errors as an ordinary answer.
  return answer.body?.error ? no(`Deluge refused this. ${answer.text} If it doesn't know a core method, its web page has lost Deluge itself: web.connected says so, web.get_hosts lists it, and web.connect with its id connects it.`) : answer
}

export async function callApp(credentialsPath: string, app: string, path: string, method = "", body = "", signal?: AbortSignal): Promise<Answer> {
  // A redirect may lead to another host, which must never get the key, so none is followed.
  const send: Send = (url, init) => fetch(url, { ...init, redirect: "manual", signal })
  try {
    // Unmanic has no key, so the installer doesn't ask for it.
    const saved = { unmanic: { url: "http://127.0.0.1:8888" }, ...(fs.existsSync(credentialsPath) ? JSON.parse(fs.readFileSync(credentialsPath, "utf8")) as object : {}) } as Record<string, { url?: string; apiKey?: string; password?: string } | null>
    const { url, apiKey = "", password = "" } = saved[app] ?? {}
    if (!url) return no(`"${app}" isn't connected. These are: ${Object.keys(saved).sort().join(", ")}.`)
    const base = url.replace(/\/\/[^/]*@/u, "//").replace(/[?#].*$/u, "").replace(/\/+$/u, "")
    // The small model copies the quotes and angle brackets that examples have around a path.
    const plain = path.replace(/^['"<\s]+|['">\s]+$/gu, "")
    const within = plain.startsWith(`${base}/`) ? plain.slice(base.length) : plain.replace(/^(?!\/)/u, "/")
    if (/^\/\w+:\/\//u.test(within)) return no(`Give only the path after ${base}.`)
    if (app !== "sabnzbd" && STAND_IN.test(within + body)) return no(`Nothing was sent. [hidden] stands for a saved key, and the app could save it in place of the real one. Leave that field out if the app keeps what isn't sent. If it needs the whole entry, make this one call from the shell, with the key read from ${credentialsPath} into a variable and never printed.`)
    if (app === "sabnzbd") return await sabnzbd(send, base, apiKey, within, body)
    if (app === "deluge") return await deluge(send, base, password, body)
    if (method === "GET" && body) return no("Nothing was sent. GET takes no body. If this path reads what you ask from a body, send the same call again with method POST. Otherwise put the question in the path.")
    return await answerOf(await send(base + within, {
      method: method || (body ? "POST" : "GET"),
      headers: { Accept: "application/json", [app === "jellyfin" ? "X-Emby-Token" : "X-Api-Key"]: apiKey, ...(body && { "Content-Type": "application/json" }) },
      ...(body && { body }),
    }))
  } catch (error) {
    // Its message can hold the address it tried, and SABnzbd's has the key in it.
    const { name, cause } = error as Error & { cause?: { code?: string } }
    return no(`The call to ${app} failed (${cause?.code ?? name}). If this was a change, read it back before you try again.`)
  }
}
