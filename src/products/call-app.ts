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
/** A filter's fields, in the order SABnzbd keeps them. */
const FILTER = ["cat", "pp", "script", "filter_type", "filter_text", "priority", "enabled"]
const FILTERS = `Each filter is [${FILTER.join(", ")}]. Change one with mode=set_config&section=rss&keyword=<feed>&filter_action=update&index=<its number> and the fields to change, such as enabled=0 or 1 to switch it off or on. Add one with filter_action=add and its filter_text. With filter_action, cat, pp, script and priority are the filter's. Without it they are the feed's own, and enable is the whole feed's switch.`
/** What a feed takes. A server or category lists all its fields, so those need no list. */
const FEED = ["uri", ...SHARED, "enable", "fetch_duplicates"]
/** What SABnzbd gives a new feed: nothing of its own, and one filter that accepts everything. */
const NEW_FEED: Entry = { cat: "", pp: "", script: "", priority: -100, filter0: ["", "", "", "A", "*", -100, "1"] }
const OFF = " The feed is off: enable=1 without filter_action switches it on."
const TYPES = 'filter_type is A to accept, R to reject, M for must contain, C for must be in the category, > for at least and < for at most a size, F for from an episode on, S for from an episode of a show on, or G for an age, such as <3d for at most three days or >3d for at least.'
const PRIORITIES = ["-100", "-2", "-1", "0", "1", "2"]
/** Without this he read -100 as low, and set 0 when they asked for high. */
const PRIORITY = "For a category or a feed, priority is -100 for default, -2 paused, -1 low, 0 normal, 1 high or 2 force."
const SECRET = /password$|pwd$|api_?key$|nzb_?key$|user_?key$|token$|secret$|^apprise_(?!.*enable)/iu

/** Shown a bare number, he took the biggest for the highest priority. SABnzbd's status page has a server's as serverpriority. */
const ORDER_PRIORITY = {
  servers: "0 is the highest and 99 the lowest: the server with the lowest number is used first.",
  indexers: "1 is the highest and 50 the lowest. It decides only between equally good releases; every enabled indexer is searched.",
}

/** A copy that says beside each entry's priority what the number stands for. */
function withOrder(value: unknown, kind: keyof typeof ORDER_PRIORITY): unknown {
  if (Array.isArray(value)) return value.map((entry) => withOrder(entry, kind))
  if (!value || typeof value !== "object") return value
  return Object.fromEntries(Object.entries(value).flatMap(([field, inner]) => [
    [field, inner],
    ...(/^(?:server)?priority$/u.test(field) && /^\d+$/u.test(String(inner)) ? [["priority_meaning", ORDER_PRIORITY[kind]]] : []),
  ]))
}

/** The address without the key he put in it, or nothing when it has none. Names are read as the app will read them. */
function withoutKey(address: string): string | undefined {
  const url = new URL(address)
  const fields = url.search.slice(1).split("&")
  const kept = fields.filter((field) => ![...new URLSearchParams(field).keys()].some((name) => name.toLowerCase() === "apikey"))
  if (kept.length === fields.length) return undefined
  url.search = kept.join("&")
  return url.href
}

/** What stands for a saved key in what he is shown, here and in the harness, also as an address writes it. Saved in an app, it would replace the real key. */
const STAND_IN = /(?:\[|%5B)hidden(?:[\]:]|%5D|%3A)/iu

/** A copy without keys and passwords, whether they are fields of their own or inside an address. */
function withoutSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutSecrets)
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, SECRET.test(key) && inner ? "[hidden]" : withoutSecrets(inner)]))
  return typeof value === "string" ? value.replace(/([?&](?:api_?key|passkey|password|token|r)=)[^&\s]+/giu, "$1[hidden]").replace(/(:\/\/)[^/\s]*@/gu, "$1[hidden]@") : value
}

/** What he is shown of a section's entries. */
const shownIn = (section: string, value: unknown) => (section === "servers" ? withOrder(withoutSecrets(value), "servers") : withoutSecrets(value))

/** What a change did, as SABnzbd reads now: each field asked for, and any other that changed with it. */
function changed(name: string, before: Entry, now: Entry, asked: Map<string, string>, section: string, more = ""): Answer {
  const differs = (field: string) => json(before[field]) !== json(now[field])
  // A removed feed filter is in what was there before, and not in what is there now.
  const fields = Object.keys({ ...before, ...now }).filter((field) => asked.has(field) || differs(field))
  const pick = (from: Entry) => shownIn(section, Object.fromEntries(fields.map((field) => [field, from[field] ?? null])))
  // SABnzbd drops the spaces around the commas of a list.
  const plain = (value: unknown) => String(value).replace(/\s*,\s*/gu, ",")
  const other = fields.filter((field) => asked.has(field) && !SECRET.test(field) && plain(now[field]) !== plain(asked.get(field)))
  // A saved password reads as stars before and after, so it can't be compared.
  const notes = [
    fields.every((field) => !differs(field) && !SECRET.test(field)) && "Nothing is different from before.",
    other.length && `SABnzbd didn't take what was sent for ${other.join(", ")} as it is: see now.`,
    fields.includes("priority") && section !== "servers" && PRIORITY,
    differs("quota") && "The quota changed, so SABnzbd counts its use from now on. Tell them.",
    more,
  ].filter(Boolean)
  return { ok: true, text: json({ name, before: pick(before), now: pick(now), ...(notes.length && { note: notes.join(" ") }) }) }
}

/**
 * Says when a changed filter doesn't do what it seems to: an earlier one already accepts everything, or none is left that accepts anything.
 * The first filter that decides wins, and only A and S accept. The others only keep things out.
 */
function effect(feed: Entry, asked: URLSearchParams): string {
  const filters = Object.keys(feed).filter((field) => /^filter\d+$/u.test(field)).map((_, i) => feed[`filter${i}`] as unknown[])
  const on = (filter: unknown[]) => filter[6] !== "0"
  const accepts = (filter: unknown[]) => !/^[RMC<>FG]$/u.test(String(filter[3]))
  if (filters.every((filter) => !on(filter) || !accepts(filter))) return "No filter that is on accepts anything, so the feed downloads nothing. If that isn't what they want, add one that accepts what the others let through: filter_action=add&filter_type=A&filter_text=*."
  const at = Number(asked.get("new_index") ?? asked.get("index"))
  const all = filters.findIndex((filter) => filter[3] === "A" && on(filter) && /^(?:\*+|re:\.\*)$/u.test(String(filter[4]).trim()))
  if (asked.get("filter_action") === "delete" || !on(filters[at])) return ""
  if (all < 0 || all >= at) {
    if (accepts(filters[at]) || filters.slice(at + 1).some((filter) => on(filter) && accepts(filter))) return ""
    return `Filter ${at} has no effect: the first filter that fits a title decides, and none after this one accepts anything. Tell them. To let it keep things out, move it before every other with filter_action=update&index=${at}&new_index=0.`
  }
  const move = (to: number) => `filter_action=update&index=${at}&new_index=${to}`
  const how = /^[AS]$/u.test(String(filters[at][3])) ? `If only what filter ${at} accepts should download, switch ${all} off with filter_action=update&index=${all}&enabled=0. If everything else should too, move it before that one with ${move(all)}.` : `To let it keep things out, move it before every other with ${move(0)}, and leave ${all} on.`
  return `Filter ${at} has no effect: filter ${all} comes before it and accepts everything, so the feed still downloads everything. Tell them. ${how}`
}

const isOff = (word: string) => /^(?:0|false|no|off)$/iu.test(word)
const isOn = (word: string) => /^(?:1|true|yes|on)$/iu.test(word)

/**
 * Makes a change to a feed one that SABnzbd takes as it was meant, or says why it can't be sent (#434, #435). SABnzbd ignores a field
 * it doesn't know, changes filter 0 when no number is sent, and keeps nothing of a filter that isn't sent, its switch included.
 */
function asMeant(asked: URLSearchParams, fields: string[], found: Entry | undefined): string | undefined {
  const own = ["filter_action", "index", "new_index", "filter_type", "filter_text", "enabled"]
  const strange = fields.filter((field) => ![...FEED, ...own, ...Object.keys({ ...found })].includes(field))
  if (strange.length) return `A feed has no field ${strange.join(", ")}. It has ${FEED.join(", ")}. ${FILTERS}`
  const action = asked.get("filter_action")
  if (action === null) {
    const strays = fields.filter((field) => own.includes(field))
    return strays.length ? `${strays.join(", ")} can only be sent for a filter, with filter_action=update. ${FILTERS}` : undefined
  }
  if (!["update", "add", "delete"].includes(action)) return `filter_action is update, add or delete. ${FILTERS}`
  const feed = found ?? NEW_FEED
  const saved = Object.keys(feed).filter((field) => /^filter\d+$/u.test(field)).map((_, i) => feed[`filter${i}`] as unknown[])
  const has = `It has ${saved.map((filter, i) => `${i} (${filter[3]} "${filter[4]}"${filter[6] === "0" ? ", off" : ""})`).join(", ") || "no filters"}.`
  // A new feed's first filter accepts everything, so one added after it would never decide anything.
  const index = asked.get("index") ?? (found ? action === "add" ? String(saved.length) : null : "0")
  if (index === null) return `Add &index= with the number of the filter that is meant, and ask them if that isn't clear. ${has}`
  const at = /^\d+$/u.test(index) ? Number(index) : NaN
  if (!found && (at !== 0 || action === "delete")) return "A new feed's first filter is number 0: send filter_action=add without index, and add any others after that."
  if (action === "add" && found && at < saved.length) return `Filter ${at} is there already, and adding doesn't replace one. Leave index out to add it as ${saved.length}, or change that one with filter_action=update. ${has}`
  if (!(at < saved.length + (action === "delete" ? 0 : 1))) return `There is no filter ${index}. ${has}`
  if (action === "delete") {
    for (const field of fields) if (!["filter_action", "index"].includes(field)) asked.delete(field)
    return undefined
  }
  const filter = found ? saved[at] : undefined
  const to = asked.get("new_index")
  if (to !== null && !(/^\d+$/u.test(to) && Number(to) < Math.max(saved.length, at + 1))) return `new_index is the number the filter moves to. ${has}`
  // Beside a filter, the feed's switch means the filter's. SABnzbd would switch the whole feed.
  const feedSwitch = asked.get("enable")
  if (found && feedSwitch !== null) {
    if (asked.has("enabled") && feedSwitch !== String(found.enable)) return `This would switch the whole feed too. Change a filter and its feed in calls of their own. ${FILTERS}`
    if (!asked.has("enabled")) asked.set("enabled", feedSwitch)
    asked.delete("enable")
  }
  const text = asked.get("filter_text"), type = asked.get("filter_type")?.toUpperCase()
  if (text?.trim() === "" || (!filter && text === null)) return "A filter needs its filter_text, such as * for everything. Leave it out of a change and it stays as it is."
  if (type !== undefined && !/^[ARMC<>FSG]$/u.test(type)) return TYPES
  if (type !== undefined) asked.set("filter_type", type)
  asked.set("index", String(at))
  FILTER.forEach((field, i) => {
    // Without its type SABnzbd keeps null for it, so one that has none stays that way.
    if (asked.has(field) || (filter && field === "filter_type" && filter[i] === null)) return
    asked.set(field, String((filter && i in filter ? filter[i] : (NEW_FEED.filter0 as unknown[])[i]) ?? ""))
  })
  return undefined
}

const ONE_CALL = "To make a feed with its filter, send keyword=<name>&create=1&uri=<address>&filter_action=add&filter_text=<words>, and beside them the cat and priority they want for that filter. A cat or priority they want for the whole feed goes in a call without filter_action: keyword=<name>&cat=<category>."
const ONE_FILTER = "Switch a filter off or on with mode=set_config&filter_action=update&index=<its number>&enabled=0 or 1, and change it with the fields to change in place of enabled. Only if they asked to remove it, use mode=set_config&filter_action=delete&index=<its number>."

const withServers = (all: Entry) => ({ ...(withoutSecrets(all) as Entry), ...("servers" in all && { servers: shownIn("servers", all.servers) }) })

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
  // He may send back an entry as he was shown it, and SABnzbd has no such field.
  asked.delete("priority_meaning")
  const create = asked.get("create") === "1"
  asked.delete("create")
  const mode = String(asked.get("mode")), names = new Set(asked.getAll("keyword"))
  // Of a setting's field sent twice, SABnzbd takes the last, so that is the one to check. It takes the first value, and every item of a list.
  if (mode.endsWith("_config")) for (const field of new Set(asked.keys())) if (![...LISTS, "uri", "value"].includes(field)) asked.set(field, asked.getAll(field).at(-1)!)
  const section = asked.get("section")
  if ((mode === "config" && asked.get("name") === "set_apikey") || (mode === "set_config" && asked.getAll("section").includes("misc") && asked.getAll("keyword").includes("api_key"))) return no("Nothing was changed. That is the key you reach SABnzbd with, so a new one would lock you out. They can change it on SABnzbd's own page, and then the saved one here has to be changed too.")
  if (!section || !["get_config", "set_config", "del_config"].includes(mode)) {
    const answer = await ask(asked)
    // All the settings at once hold the categories, feeds and servers. The note comes first, because only the start of a long answer is shown.
    const { config, status } = (answer.body ?? {}) as Record<string, Entry | undefined>
    if (config && mode === "get_config") return { ...answer, text: json({ note: `${PRIORITY} For a news server, priority ${ORDER_PRIORITY.servers}`, ...(withoutSecrets(answer.body) as Entry), config: withServers(config) }) }
    return status?.servers ? { ...answer, text: json({ ...(withoutSecrets(answer.body) as Entry), status: withServers(status) }) } : answer
  }

  const settings = () => ask(new URLSearchParams({ mode: "get_config" }))
  const read = await settings()
  const config = read.body?.config as Record<string, Entry | Entry[]> | undefined
  if (!config) return no(`SABnzbd didn't give its settings, so nothing was changed. ${read.text}`)
  const named = NAMED.includes(section), keyword = asked.get("keyword") ?? (named ? asked.get("name") : null)
  const refuse = (why: string) => no(mode === "get_config" ? why : `Nothing was changed. ${why}`)
  if (!named && !(section in config)) return refuse(`SABnzbd has no section "${section}". It has ${[...new Set([...NAMED, ...Object.keys(config)])].join(", ")}.`)
  const shows = (value: unknown): Answer => ({ ok: true, text: `${json(shownIn(section, value))}${["categories", "rss"].includes(section) ? `\n${PRIORITY}` : ""}${section === "rss" ? `\n${FILTERS}` : ""}` })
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
  // SABnzbd would save a feed's address as a news server. This comes before any word of create=1, or he makes that server.
  if (mode === "set_config" && section === "servers" && (keyword.includes("://") || asked.get("host")?.includes("/") || asked.get("value")?.includes("://") || asked.has("uri") || asked.has("url"))) return refuse(`These are news servers, and a server's host is a name such as news.example.com. An RSS feed is in section=rss. ${ONE_CALL}`)
  if (mode === "set_config" && (names.size > 1 || (/^(?:name|keyword)=/iu.test(keyword) && !entries.some((entry) => entry.name === keyword)))) return refuse(`keyword is only the entry's name, sent once, and each field goes as &<field>=<new>.${section === "rss" ? ` ${ONE_CALL}` : ""}`)
  // SABnzbd drops these from the ends of a name, so a new "[Feed]" would be the "Feed" there is.
  const wanted = section === "categories" ? keyword.toLowerCase() : section === "rss" ? keyword.replace(/^[[\]]+|[[\]]+$/gu, "") : keyword
  if (!wanted) return refuse("A feed's name can't be only brackets.")
  // SABnzbd's own pages show a server's display name, but its API takes that for the name of a new server.
  const shown = entries.filter((entry) => String(entry.displayname).toLowerCase() === wanted.toLowerCase())
  const found = entries.find((entry) => entry.name === wanted) ?? (shown.length === 1 ? shown[0] : undefined)
  if (!found && !(create && mode === "set_config")) {
    const there = entries.map((entry) => `${entry.name}${entry.displayname && entry.displayname !== entry.name ? ` (shown as "${entry.displayname}")` : ""}`)
    return refuse(`There is no "${keyword}" in ${section}. It has: ${there.join(", ") || "nothing"}.${mode === "set_config" ? ` Only if they asked for a new one, add &create=1.${section === "rss" ? ` ${ONE_CALL} ${FILTERS}` : section === "servers" ? " These are news servers; an RSS feed is in section=rss." : ""}` : ""}`)
  }
  if (mode === "get_config") return shows(found)
  if (found && create && section === "rss") return refuse(`There is a feed "${wanted}" already. Give the new one another name, or leave out create to change that one.`)
  const name = String(found?.name ?? wanted), other = asked.get("name")
  // SABnzbd would make a feed called "add" of keyword=add&name=Docs, and say nothing of the name.
  if (mode === "set_config" && other && ![name, wanted, keyword, String(found?.displayname)].some((one) => one.toLowerCase() === other.toLowerCase())) return refuse(!found ? `keyword is the entry's name, so send keyword=${other} for "${other}".`
    : `The name "${name}" can't be changed.${section === "servers" ? " displayname is the name it is shown by, and that can." : ""} Leave name out to change something else of it.`)
  asked.delete("name")
  asked.set("keyword", name)
  const fields = [...asked.keys()].filter((field) => !["mode", "section", "keyword", "output", "apikey"].includes(field))
  if (mode === "del_config") {
    if (fields.length) return refuse(`mode=del_config removes all of "${name}", so it takes only section and keyword.${section === "rss" ? ` ${ONE_FILTER}` : ""}`)
    const answer = await ask(asked)
    return answer.ok ? { ok: true, text: json({ removed: shownIn(section, found) }) } : answer
  }

  if (fields.some((field) => /^filter\d+$/u.test(field))) return refuse(`Sent like that, a filter replaces all the feed's others. ${ONE_FILTER}`)
  if (section === "rss" && asked.get("filter_action") === "delete" && fields.some((field) => /^enabled?$/u.test(field))) return refuse(`That would remove the filter, not switch it. ${ONE_FILTER}`)
  // Of most words SABnzbd makes off for an entry, "true" too, and on for a filter, "false" too.
  for (const field of ["enable", ...(section === "rss" ? ["enabled", "fetch_duplicates"] : [])]) {
    const word = asked.get(field)
    if (word === null) continue
    if (!isOff(word) && !isOn(word)) return refuse(`${field} is 1, true, yes or on, or 0, false, no or off.`)
    asked.set(field, isOn(word) ? "1" : "0")
  }
  const ofFilter = section === "rss" && asked.has("filter_action")
  // SABnzbd makes a feed without an address, which never gets anything.
  if (section === "rss" && !found && !asked.get("uri")?.trim()) return refuse(`A new feed needs its address: &uri=<address>.${ofFilter ? " filter_text is only the words a title must have." : ""}`)
  const meant = section === "rss" && fields.length ? asMeant(asked, fields, found) : undefined
  if (meant) return refuse(meant)
  // A new entry has the fields the others have. SABnzbd makes one without those it doesn't know, so a feed's address would make a server with none.
  const known = [...new Set((found ? [found] : entries).flatMap((entry) => Object.keys(entry)))]
  const strange = known.length && section !== "rss" ? fields.filter((field) => !known.includes(field)) : []
  if (strange.length || !fields.length) return refuse(`${strange.length ? `"${name}" has no field ${strange.join(", ")}` : "No field was given"}. Change one with &<field>=<new>.${known.length ? ` It has ${known.join(", ")}.` : ""}`)
  // A filter may have no priority of its own.
  const priority = asked.get("priority") ?? "0"
  if (["categories", "rss"].includes(section) && !PRIORITIES.includes(priority) && !(ofFilter && ["", "None"].includes(priority))) return refuse(PRIORITY)
  // SABnzbd saves "0,1" as one item, and then can't read any of its settings.
  for (const field of LISTS) {
    const items = asked.getAll(field).flatMap((value) => value.split(",")).map((item) => item.trim())
    asked.delete(field)
    if (field === "sort_type" && items.some((item) => !/^\d+$/u.test(item))) return refuse("sort_type takes only numbers, with commas between them.")
    for (const item of items) asked.append(field, item)
  }
  // SABnzbd takes a missing quota for a changed one, and starts that server's count again.
  if (section === "servers" && found && !asked.has("quota")) asked.set("quota", String(found.quota))
  const entryNow = async () => ((await settings()).body?.config as Record<string, Entry[]> | undefined)?.[section]?.find((entry) => entry.name === name)
  // SABnzbd gives what is sent for a filter to its feed as well, even when it then refuses the filter.
  const shared = ofFilter ? SHARED.filter((field) => asked.has(field)) : []
  if (shared.length) {
    const reached = <T>(call: Promise<T>) => call.catch((error: Error) => no(`It couldn't be reached (${error.name}).`))
    const answer = await reached(ask(asked))
    const feedNow = () => entryNow().catch(() => undefined)
    const feed = found ?? NEW_FEED, was = Object.fromEntries(shared.map((field) => [field, String(feed[field] ?? "")]))
    const shouldBe = (wrong: string[]) => `The feed's own should be ${wrong.map((field) => `${field}=${was[field]}`).join("&")}`
    // To put back a feed that was never made would make it.
    if (!found && !await feedNow() && !await feedNow()) return no(`${answer.ok ? "SABnzbd took this." : answer.text} "${name}" can't be read back. If it was made, the feed may have been given what was meant for its filter. ${shouldBe(shared)}. Read the feeds before you say what became of it, and send those without filter_action if it differs.`)
    let now: Entry | undefined, wrong = shared
    for (let tries = 0; tries < 2 && wrong.length; tries += 1) {
      // A filter's change without its text changes no filter, and has SABnzbd judge what the feed lists again.
      await reached(ask(new URLSearchParams({ mode, section, keyword: name, filter_action: "update", ...was })))
      now = await feedNow()
      wrong = shared.filter((field) => !now || String(now[field] ?? "") !== was[field])
    }
    if (wrong.length) return no(`${answer.ok ? "" : `${answer.text} `}SABnzbd may have given the feed "${name}" what was meant for its filter, and it couldn't be put back. ${shouldBe(wrong)}${now ? `, and now it has ${wrong.map((field) => `${field}=${String(now![field])}`).join("&")}` : ""}. Read the feed, and send those without filter_action. Tell them if that fails too.`)
    if (!answer.ok) return no(`${answer.text} The feed's own settings are as they were. Read the feed before you say what became of the filter.`)
    // Only a feed that still has just the filter it was made with can have been made in this same request.
    const fresh = json(found?.filter0) === json(NEW_FEED.filter0) && !found?.filter1
    const both = shared.filter((field) => fresh && fields.includes(field) && String(now![field]) === asked.get(field) && asked.get(field) !== String(NEW_FEED[field]))
    const twice = both.length ? `The whole feed has ${both.map((field) => `${field}=${asked.get(field)}`).join("&")} too. If you put any of that there for this request and they said it only of this filter, take just that off the feed again, without filter_action: ${both.map((field) => `${field}=${NEW_FEED[field]}`).join(" or ")}. Leave what the feed had before, and what they want for all of it. ` : ""
    if (found) return changed(name, found, now!, new Map(), section, `${twice}${effect(now!, asked)}`.trim())
    return { ok: true, text: json({ added: withoutSecrets(now), note: `What was sent is on the filter only. The feed's own category, processing, script and priority are the default ones. ${effect(now!, asked)}${now!.enable ? "" : OFF}`.trim() }) }
  }
  const answer = await ask(asked)
  if (!answer.ok) return answer
  const now = await entryNow()
  if (!now) return no(`SABnzbd took the change, but "${name}" can't be read back. Read it again before you say it worked.`)
  if (found) return changed(name, found, now, new Map(fields.filter((field) => asked.has(field)).map((field) => [field, asked.getAll(field).join()])), section)
  return { ok: true, text: json({ added: shownIn(section, now), ...(section === "rss" && { note: `What was sent is the feed's own.${SHARED.some((field) => asked.has(field)) ? ` If they said any of it only of a filter, take just that off the feed again, without filter_action: ${SHARED.filter((field) => asked.has(field)).map((field) => `${field}=${NEW_FEED[field]}`).join(" or ")}. Leave what they want for the whole feed.` : ""} Its one filter, 0, accepts everything. To download only certain titles, change it with filter_action=update&index=0&filter_text=<them>. To keep some out, by title, size, age or episode, leave it and add one before it with filter_action=add&new_index=0&filter_type=<type>&filter_text=<what>.${now.enable ? "" : OFF}` }) }) }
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
    if (app === "sabnzbd") return await sabnzbd(send, base, apiKey, within, body)
    const asked = base + within
    const keyless = withoutKey(asked)
    const hidden = keyless !== undefined && STAND_IN.test(within) && !STAND_IN.test(keyless)
    if (STAND_IN.test((hidden ? keyless : within) + body)) return no(`Nothing was sent. [hidden] stands for a saved key, and the app could save it in place of the real one. Leave that field out if the app keeps what isn't sent. If it needs the whole entry, make this one call from the shell, with the key read from ${credentialsPath} into a variable and never printed.`)
    if (app === "deluge") return await deluge(send, base, password, body)
    if (method === "GET" && body) return no("Nothing was sent. GET takes no body. If this path reads what you ask from a body, send the same call again with method POST. Otherwise put the question in the path.")
    const call = (to: string) => send(to, {
      method: method || (body ? "POST" : "GET"),
      headers: { Accept: "application/json", [app === "jellyfin" ? "X-Emby-Token" : "X-Api-Key"]: apiKey, ...(body && { "Content-Type": "application/json" }) },
      ...(body && { body }),
    })
    // Sonarr and its kin take a key in the address over the saved one, even an empty one. A 401 comes before anything is changed, so the same call can go again without it.
    let reply = await call(hidden ? keyless : asked)
    const again = !hidden && keyless !== undefined && reply.status === 401
    if (again) reply = await call(keyless)
    const answer = await answerOf(reply)
    const text = answer.ok && answer.body && ["sonarr", "radarr"].includes(app) && /\/api\/v\d+\/indexer(?:\/(?:\d+|bulk|schema))?\/?$/iu.test(new URL(asked).pathname)
      ? json(withOrder(answer.body, "indexers"))
      : answer.text
    // First, so a long answer that is cut still says it.
    return { ...answer, text: apiKey && (hidden || again) ? `The key in that address didn't work, so this went with the saved key. Leave keys out: the saved one is always added.\n${text}` : text }
  } catch (error) {
    // Its message can hold the address it tried, and SABnzbd's has the key in it.
    const { name, cause } = error as Error & { cause?: { code?: string } }
    return no(`The call to ${app} failed (${cause?.code ?? name}). If this was a change, read it back before you try again.`)
  }
}
