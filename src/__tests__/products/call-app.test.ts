import * as fs from "node:fs"
import * as http from "node:http"
import type { AddressInfo } from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import * as identity from "@harness/heart/identity"
import { callAppToolDefinition } from "../../products/butler-apps"
import { callApp } from "../../products/call-app"

type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }

/** What his call_app tool does (#85), against stand-ins that answer as the apps do. */
describe("calling a connected app", () => {
  let seen: Seen[], file: string

  async function listen(answer: (request: Seen, response: http.ServerResponse) => void): Promise<string> {
    const server = http.createServer((request, response) => {
      let body = ""
      request.on("data", (part) => { body += part }).on("end", () => {
        const got = { method: request.method!, url: request.url!, headers: request.headers, body }
        seen.push(got)
        answer(got, response)
      })
    })
    await new Promise<void>((done) => { server.listen(0, "127.0.0.1", done) })
    onTestFinished(() => { server.closeAllConnections(); server.close() })
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }
  const save = (apps: object) => { fs.writeFileSync(file, JSON.stringify(apps)) }

  beforeEach(() => {
    seen = []
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "butler-call-"))
    file = path.join(folder, "media-credentials.json")
    return () => { fs.rmSync(folder, { recursive: true, force: true }) }
  })

  it("adds each app's key, and sends the method and JSON given", async () => {
    const url = await listen((_, response) => { response.end('{"version":"4"}') })
    save({ sonarr: { url: `${url}/tv/`, apiKey: "hush" }, jellyfin: { url, apiKey: "quiet" } })
    expect(await callApp(file, "sonarr", "/api/v3/system/status")).toMatchObject({ ok: true, text: '{"version":"4"}' })
    await callApp(file, "jellyfin", `${url}/Items/1`, "", '{"a":1}')
    await callApp(file, "sonarr", "'<api/v3/queue>'", "DELETE")
    expect(seen).toMatchObject([
      { method: "GET", url: "/tv/api/v3/system/status", headers: { "x-api-key": "hush" } },
      { method: "POST", url: "/Items/1", headers: { "x-emby-token": "quiet", "content-type": "application/json" }, body: '{"a":1}' },
      { method: "DELETE", url: "/tv/api/v3/queue" },
    ])
  })

  it.each(["sonarr", "radarr"])("explains %s indexer priorities without changing what is sent", async (app) => {
    const entries = [{ id: 1, name: "Primary", priority: 1 }, { id: 2, name: "Spare", priority: 40 }]
    const url = await listen((request, response) => {
      if (request.url === "/api/v3/indexer/schema") response.end(JSON.stringify(entries))
      else if (request.method === "PUT") response.end(request.body)
      else if (request.method === "DELETE") response.end('"removed"')
      else response.end(JSON.stringify(request.url === "/api/v3/indexer/2" ? entries[1] : entries))
    })
    save({ [app]: { url, apiKey: "hush" } })
    const read = async (where: string) => JSON.parse((await callApp(file, app, where)).text)
    const note = expect.stringMatching(/^1 is the highest and 50 the lowest.*every enabled indexer is searched/u)
    expect(await read("/api/v3/indexer?include=all")).toEqual(entries.map((entry) => ({ ...entry, priority_meaning: note })))
    expect(await read("/api/v3/indexer/2")).toEqual({ ...entries[1], priority_meaning: note })
    for (const path of ["/api/v3/indexer/", "/api/v3/indexer/schema", "/media/api/v3/indexer", "/api/v5/indexer"]) expect(await read(path)).toEqual(entries.map((entry) => ({ ...entry, priority_meaning: note })))
    expect(JSON.parse((await callApp(file, app, "/api/v3/indexer/bulk", "PUT", JSON.stringify(entries))).text)).toEqual(entries.map((entry) => ({ ...entry, priority_meaning: note })))
    expect(await read("/api/v3/indexer#top")).toEqual(entries.map((entry) => ({ ...entry, priority_meaning: note })))
    for (const path of ["/api/v3/queue", "/api/v3/queue#/api/v3/indexer"]) expect(await read(path)).toEqual(entries)
    const body = JSON.stringify({ ...entries[1], priority: 1 })
    expect(JSON.parse((await callApp(file, app, "/api/v3/indexer/2", "PUT", body)).text)).toEqual({ ...entries[1], priority: 1, priority_meaning: note })
    expect(seen.at(-1)?.body).toBe(body)
    expect(JSON.parse((await callApp(file, app, "/api/v3/indexer/2", "DELETE")).text)).toBe("removed")
  })

  it.each(["sonarr", "radarr", "prowlarr"])("reaches %s with the saved key when he puts another in the address", async (app) => {
    // As in the apps' own ApiKeyAuthenticationHandler: a key in the address comes first, even an empty one.
    const url = await listen((request, response) => {
      const given = [...new URL(request.url, "http://app").searchParams].find(([name]) => name.toLowerCase() === "apikey")?.[1] ?? request.headers["x-api-key"]
      response.writeHead(given === "hush" ? 200 : 401).end("[]")
    })
    save({ [app]: { url, apiKey: "hush" } })
    for (const [asked, sent] of [
      ["/api/v3/indexer?apikey=", "/api/v3/indexer"],
      ["/api/v3/indexer?ApiKey=made-up", "/api/v3/indexer"],
      ["/api/v3/indexer?apikey=[hidden]", "/api/v3/indexer"],
      ["/api/v3/history?page=2&apikey&sortKey=date", "/api/v3/history?page=2&sortKey=date"],
      ["/api/v3/parse?title=What?&myapikey=x", "/api/v3/parse?title=What?&myapikey=x"],
    ]) {
      expect(await callApp(file, app, asked)).toMatchObject({ ok: true })
      expect(seen.at(-1)?.url).toBe(sent)
    }
  })

  describe.each(["sonarr", "radarr", "bookshelf"])("with a key in the address of a call to %s", (app) => {
    let changes: string[]
    const start = async (saved: string) => {
      changes = []
      // As in the apps' own ApiKeyAuthenticationHandler: a key in the address comes first, even an empty one.
      const url = await listen((request, response) => {
        const given = [...new URL(request.url, "http://app").searchParams].find(([name]) => name.toLowerCase() === "apikey")?.[1] ?? request.headers["x-api-key"]
        if (given !== "n3wkey") return void response.writeHead(401).end()
        if (request.method !== "GET") changes.push(request.method)
        response.end('{"version":"4"}')
      })
      save({ [app]: { url, apiKey: saved } })
    }
    const noted = /^The key in that address didn't work, so this went with the saved key\..*\n\{"version":"4"\}$/u

    it.each(["apikey=", "apikey", "ApiKey=made-up", "api%6Bey=made-up", "\napikey=", "apikey#top", "apikey=[hidden]", "apikey=%5Bhidden%5D"])("answers with the saved key instead of %j, and says so", async (key) => {
      await start("n3wkey")
      expect(await callApp(file, app, `/api/v1/history?page=2&${key}`)).toMatchObject({ ok: true, text: expect.stringMatching(noted) })
      expect(seen.at(-1)?.url).toBe("/api/v1/history?page=2")
    })

    it.each(["POST", "PUT", "DELETE"])("makes a change once with %s when either key is right, and never when neither is", async (method) => {
      await start("n3wkey")
      const body = method === "DELETE" ? "" : '{"a":1}'
      expect(await callApp(file, app, "/api/v1/tag/1?apikey=wrong", method, body)).toMatchObject({ ok: true, text: expect.stringMatching(noted) })
      expect(changes).toEqual([method])
      expect(seen.at(-1)?.body).toBe(body)
      for (const saved of ["old", ""]) {
        await start(saved)
        expect(await callApp(file, app, "/api/v1/tag/1?apikey=n3wkey", method, body)).toMatchObject({ ok: true, text: '{"version":"4"}' })
        expect(changes).toEqual([method])
      }
      await start("old")
      expect(await callApp(file, app, "/api/v1/tag/1?apikey=wrong", method, body)).toMatchObject({ ok: false, text: expect.stringContaining("HTTP 401") })
      expect(changes).toEqual([])
    })

    it("never says a saved key was used when there is none", async () => {
      await start("")
      for (const key of ["apikey=wrong", "apikey=", "apikey=[hidden]"]) expect(await callApp(file, app, `/api/v1/history?${key}`)).toMatchObject({ ok: false, text: "It refused this (HTTP 401). " })
    })

    it("sends what isn't its key as it was asked, once", async () => {
      await start("n3wkey")
      for (const asked of ["/api/v1/parse?title=apikey%3Dx&myapikey=y", "/api/v1/history?page=2&sortKey=date"]) expect(await callApp(file, app, asked)).toMatchObject({ ok: true, text: '{"version":"4"}' })
      expect(seen.map((request) => request.url)).toEqual(["/api/v1/parse?title=apikey%3Dx&myapikey=y", "/api/v1/history?page=2&sortKey=date"])
      await start("old")
      const before = seen.length
      expect(await callApp(file, app, "/api/v1/history")).toEqual({ ok: false, text: "It refused this (HTTP 401). " })
      expect(seen.length).toBe(before + 1)
    })
  })

  it("answers as the call_app tool, for the agent whose turn it is", async () => {
    const url = await listen((request, response) => { response.end(request.url === "/long" ? `/data/deluge/tv k3y/0f"s0narr k3y%2F0f%22s0narr k3y/0f\\"s0narr ${"x".repeat(40_000)}` : '{"version":"4"}') })
    const agentRoot = path.dirname(file)
    fs.mkdirSync(path.join(agentRoot, "mcp"))
    fs.writeFileSync(path.join(agentRoot, "mcp/media-credentials.json"), JSON.stringify({ sonarr: { url, apiKey: 'k3y/0f"s0narr' }, deluge: { url, password: "deluge" }, radarr: { url, apiKey: "Ab1" } }))
    const call = (args: Record<string, string>, ctx?: object) => callAppToolDefinition.handler({ app: "sonarr", ...args }, ctx as never) as Promise<string>
    vi.spyOn(identity, "getAgentRoot").mockReturnValue(agentRoot)
    onTestFinished(() => { vi.restoreAllMocks() })
    expect(await call({ path: "/api" })).toBe('{"version":"4"}')
    expect(await call({ path: "/api", app: "lidarr" }, { agentRoot })).toBe('"lidarr" isn\'t connected. These are: deluge, radarr, sonarr, unmanic. (code: app-call-failed)')
    expect(await call({ path: "/api" }, { agentRoot, signal: AbortSignal.abort() })).toMatch(/^The call to sonarr failed \(AbortError\)/u)
    await expect(call({ path: "/api" }, { agentRoot, relationshipAuthorization: {} })).rejects.toThrow()

    const long = await call({ path: "/long" }, { agentRoot })
    const saved = /All of it is in (\S+), to search/u.exec(long)![1]
    expect(path.dirname(saved)).toBe(path.join(agentRoot, "state/tool-output"))
    expect(long.length).toBeLessThan(32_000)
    expect(fs.readFileSync(saved, "utf8")).toBe(`/data/deluge/tv [hidden] [hidden] [hidden] ${"x".repeat(40_000)}`)
    expect(long).not.toContain("s0narr")
  })

  it("says what went wrong instead of passing off a failure as an answer", async () => {
    const elsewhere = await listen((_, response) => { response.end("{}") })
    const url = await listen((request, response) => {
      if (request.url === "/moved") response.writeHead(302, { Location: `${elsewhere}/?apikey=hush` }).end()
      else if (request.url === "/refused") response.writeHead(400).end("no such field")
      else if (request.url === "/broken") response.writeHead(500).end("<!DOCTYPE html><html></html>")
      else if (request.url === "/page") response.end("<!DOCTYPE html><html></html>")
      else if (request.url === "/dropped") response.destroy()
      else response.end()
    })
    save({ sonarr: { url, apiKey: "hush" }, radarr: null })
    const says = async (app: string, where: string) => { const { ok, text } = await callApp(file, app, where); return [ok, text] }
    expect(await says("sonarr", "/moved")).toEqual([false, expect.stringMatching(/apikey=\[hidden\] .*isn't in its API/u)])
    expect(await says("sonarr", "/refused")).toEqual([false, "It refused this (HTTP 400). no such field"])
    expect(await says("sonarr", "/broken")).toEqual([false, "It refused this (HTTP 500). It gave no reason, only a web page."])
    expect(await says("sonarr", "/page")).toEqual([false, expect.stringContaining("its web page")])
    expect(await says("sonarr", "/dropped")).toEqual([false, expect.stringContaining("The call to sonarr failed")])
    expect(await says("sonarr", "/empty")).toEqual([true, expect.stringContaining("sent nothing back")])
    expect(await says("sonarr", `${elsewhere}/api`)).toEqual([false, expect.stringContaining("Give only the path")])
    expect(await says("radarr", "/")).toEqual([false, `"radarr" isn't connected. These are: radarr, sonarr, unmanic.`])
    fs.rmSync(file)
    expect(await says("sonarr", "/")).toEqual([false, `"sonarr" isn't connected. These are: unmanic.`])
    fs.writeFileSync(file, "{")
    expect(await says("sonarr", "/")).toEqual([false, expect.stringContaining("SyntaxError")])
    expect(seen.filter((request) => request.headers.host === new URL(elsewhere).host)).toEqual([])
  })

  it("never sends an app what stands for a saved key, which it would save over the real one", async () => {
    const url = await listen((_, response) => { response.end("{}") })
    save({ jellyseerr: { url, apiKey: "hush" } })
    for (const [where, body] of [
      ["/api/v1/settings/radarr/0", '{"name":"Films","apiKey":"[hidden: radarr\'s apiKey; read it into a variable]"}'],
      ["/api/v1/settings/main", '{"apiKey":"[hidden]"}'],
      ["/api/v1/settings?key=%5Bhidden%5D", ""],
    ]) expect(await callApp(file, "jellyseerr", where, "PUT", body)).toEqual({ ok: false, text: expect.stringMatching(/^Nothing was sent\. \[hidden\] stands for a saved key/u) })
    expect(await callApp(file, "jellyseerr", "/api/v1/user", "GET", "{}")).toEqual({ ok: false, text: expect.stringMatching(/GET takes no body\..*again with method POST/u) })
    expect(seen).toEqual([])
  })

  it("opens Deluge's session with its password first", async () => {
    const url = await listen((request, response) => {
      const { method, params } = JSON.parse(request.body)
      if (method === "auth.login") response.setHeader("Set-Cookie", "_session_id=abc; Path=/json").end(JSON.stringify({ result: params[0] === "hush" }))
      else if (method === "core.lost") response.end(JSON.stringify({ result: null, error: { message: "Unknown method", code: 2 } }))
      else response.end(JSON.stringify({ result: request.headers.cookie, error: null }))
    })
    save({ deluge: { url, password: "hush" } })
    expect((await callApp(file, "deluge", "/json", "POST", '{"method":"core.get_config"}')).text).toBe('{"result":"_session_id=abc","error":null}')
    expect(await callApp(file, "deluge", "/json", "POST", '{"method":"core.lost"}')).toEqual({ ok: false, text: expect.stringMatching(/Unknown method.*web\.connect /u) })
    expect((await callApp(file, "deluge", "/json")).text).toContain("takes only POST /json")
    save({ deluge: { url, password: "wrong" } })
    expect((await callApp(file, "deluge", "/json", "POST", '{"method":"core.get_config"}')).text).toContain("refused the saved password")
  })

  describe("in SABnzbd", () => {
    type Fields = Record<string, unknown>
    let config: Record<string, Fields | Fields[]>, broken: "" | "refuses" | "forgets" | "unreadable"
    /** What becomes of each change to a feed in turn: refused before or after SABnzbd changed the feed, or taken. */
    let turns: ("refused" | "half" | "taken" | "unreadable")[]
    /** Which reading of the settings from now on fails, once. */
    let unread: number
    const changes = () => seen.map((request) => new URL(request.url, "http://sab").searchParams).filter((query) => /^(?:set|del)_/u.test(query.get("mode")!))
    const sab = async (question: string) => {
      const { ok, text } = await callApp(file, "sabnzbd", `/api/?${question}`)
      expect(text).not.toContain("hush")
      return { ok, text, answer: ok ? JSON.parse(text) : undefined }
    }
    const server = (name: string) => (config.servers as Fields[]).find((entry) => entry.name === name)!

    beforeEach(async () => {
      broken = ""
      turns = []
      unread = 0
      config = {
        misc: { bandwidth_perc: 100, api_key: "hush", email_pwd: "****", cleanup_list: ["nfo"], proxy: "socks5://robin:hush@proxy.example:1080" },
        servers: [
          { name: "news.example", displayname: "Main News", connections: 8, priority: null, enable: 1, quota: "500G", password: "****" },
          { name: "spare.example", displayname: "Spare News", connections: 2, enable: 1, quota: "", password: "" },
        ],
        categories: [{ name: "*", priority: 0 }, { name: "tv", priority: -100, dir: "" }],
        rss: [{ name: "Feed", uri: ["https://feed.example/rss?t=5&apikey=hush"], cat: "tv", pp: "", script: "", priority: -100, enable: 1, filter0: ["", "", "", "A", "a", "-100", "1"], filter1: ["films", "", "", "R", "b", "1", "1"] }],
      }
      // As SABnzbd 5.2.0 does: it makes an entry for a name it doesn't know, and takes a missing quota for a changed one.
      const url = await listen((request, response) => {
        const { searchParams: query, pathname } = new URL(request.url, "http://sab")
        const send = (body: unknown) => { response.end(JSON.stringify(body)) }
        if (pathname !== "/api") return void response.writeHead(303, { Location: "/api" }).end()
        if (query.get("apikey") !== "hush") return void response.writeHead(403).end("API Key Incorrect")
        const mode = query.get("mode"), section = query.get("section")!, keyword = section === "rss" ? query.get("keyword")!.replace(/^[[\]]+|[[\]]+$/gu, "") : query.get("keyword")!
        if (mode === "get_config" && unread) { unread -= 1; if (!unread) return void response.end("busy") }
        if (mode === "get_config") return broken === "unreadable" ? response.end("busy") : send({ config })
        if (mode === "requeue") return send({ status: false, error: "not implemented" })
        if (mode === "queue") return send({ queue: { slots: [] } })
        if (mode === "fullstatus") return send({ status: { version: "5.2.0", servers: [{ servername: "Main News", serverpriority: 0 }, { servername: "Spare News", serverpriority: 5 }] } })
        if (broken === "refuses") return send({ status: false, error: "not now" })
        const values = Object.fromEntries([...query].filter(([field]) => !["mode", "section", "keyword", "output", "apikey"].includes(field)).map(([field, value]) => [field, /^-?\d+$/u.test(value) ? Number(value) : value]))
        const kept = config[section]
        if (keyword === "cleanup_list") values.value = String(values.value).split(/, */u)
        if (!Array.isArray(kept)) { kept[keyword] = values.value; return send({ config: { [section]: { [keyword]: values.value } } }) }
        config[section] = kept.filter((entry) => entry.name !== keyword)
        if (mode === "del_config") return send({ status: true })
        if (section === "rss") {
          const turn = turns.shift() ?? "taken", was = kept.find((entry) => entry.name === keyword)
          if (turn === "refused") { if (was) config[section].push(was); return void response.writeHead(500).end("busy") }
          if (turn === "unreadable") broken = "unreadable"
          // It gives a filter's fields to the feed as well, and only then looks at the filter.
          const start = Object.entries(was ?? { name: keyword, uri: "", cat: "", pp: "", script: "", priority: -100, enable: 0, fetch_duplicates: 0, filter0: ["", "", "", "A", "*", -100, "1"] })
          const feed: Fields = Object.fromEntries(start.filter(([field]) => !/^filter\d/u.test(field)))
          const filters = start.filter(([field]) => /^filter\d/u.test(field)).map(([, filter]) => filter)
          for (const field of ["uri", "cat", "pp", "script", "priority", "enable", "fetch_duplicates"]) if (query.has(field)) feed[field] = field === "uri" ? query.getAll(field) : ["enable", "fetch_duplicates"].includes(field) ? Number(Number(query.get(field)) > 0) : values[field]
          const save = () => { (config[section] as Fields[]).push({ ...feed, ...Object.fromEntries(filters.map((filter, i) => [`filter${i}`, filter])) }) }
          const index = Number(query.get("index") ?? 0), own = (field: string) => query.get(field) ?? "None"
          if (turn === "half" || !Number.isInteger(index)) { save(); return void response.writeHead(500).end("invalid literal for int()") }
          if (values.filter_action === "delete") filters.splice(index, 1)
          // Of a filter it keeps nothing that isn't sent, and without its text it leaves it alone.
          else if (values.filter_action && query.get("filter_text")) {
            filters.splice(index, 1, [own("cat"), query.get("pp") ?? "", own("script"), query.get("filter_type"), own("filter_text"), own("priority"), query.get("enabled") ?? "0"])
            if (query.has("new_index")) filters.splice(Number(query.get("new_index")), 0, ...filters.splice(index, 1))
          }
          save()
          return send({ config: {} })
        }
        for (const list of ["sort_type", "sort_cats", "uri"]) if (list in values) values[list] = query.getAll(list)
        if (typeof values.connections === "string") values.connections = 1
        const was = kept.find((entry) => entry.name === keyword) ?? { name: keyword }
        if (broken !== "forgets") config[section].push({ ...was, ...(section === "servers" && { quota: "" }), ...values, ...("password" in values && { password: "****" }) })
        send({ config: {} })
      })
      save({ sabnzbd: { url, apiKey: "hush" } })
    })

    it("keeps a server's quota through any other change, and says what the change replaced", async () => {
      expect((await sab("mode=set_config&section=servers&keyword=news.example&enable=0")).answer).toEqual({ name: "news.example", before: { enable: 1 }, now: { enable: 0 } })
      expect(changes()[0].get("quota")).toBe("500G")
      expect((await sab("mode=set_config&section=servers&name=news.example&quota=300G")).answer).toEqual({ name: "news.example", before: { quota: "500G" }, now: { quota: "300G" }, note: expect.stringContaining("counts its use from now on") })
      expect((await sab("mode=set_config&section=servers&keyword=news.example&enable=0")).answer.note).toBe("Nothing is different from before.")
      expect((await sab("mode=set_config&section=servers&keyword=news.example&password=new")).answer).toEqual({ name: "news.example", before: { password: "[hidden]" }, now: { password: "[hidden]" } })
      expect((await sab("mode=set_config&section=servers&keyword=news.example&connections=four")).answer).toEqual({ name: "news.example", before: { connections: 8 }, now: { connections: 1 }, note: expect.stringContaining("didn't take what was sent for connections") })
    })

    it("finds a server by the name its pages show, and makes a new one only when told to", async () => {
      expect((await sab("mode=set_config&section=servers&keyword=spare%20news&connections=4")).answer).toMatchObject({ name: "spare.example", now: { connections: 4 } })
      const unknown = await sab("mode=set_config&section=servers&keyword=Other&connections=4")
      expect((await sab("mode=set_config&section=servers&keyword=spare.example&name=Spare%20News&connections=2")).answer).toMatchObject({ name: "spare.example", now: { connections: 2 } })
      expect(unknown).toMatchObject({ ok: false, text: expect.stringMatching(/^Nothing was changed\. There is no "Other" in servers\. It has: .*spare\.example \(shown as "Spare News"\)\. .*&create=1/u) })
      expect(config.servers).toHaveLength(2)
      expect((await sab("mode=set_config&section=servers&keyword=Other&connections=4&create=1")).answer).toEqual({ added: { name: "Other", connections: 4, quota: "" } })
      expect(changes().at(-1)!.has("create")).toBe(false)
      expect((await sab("mode=del_config&section=servers&keyword=Other")).answer).toEqual({ removed: { name: "Other", connections: 4, quota: "" } })
      expect(server("Other")).toBeUndefined()
    })

    it("takes a feed's address for a feed's, also when there is no news server yet", async () => {
      config.servers = []
      expect(await sab("mode=set_config&section=servers&keyword=Docs&create=1&uri=https://a.example/r")).toMatchObject({ ok: false, text: expect.stringContaining("is in section=rss") })
      expect(await sab("mode=set_config&section=servers&keyword=New&create=1")).toMatchObject({ ok: false, text: expect.stringMatching(/No field was given\. Change one with &<field>=<new>\.$/u) })
      expect(changes()).toEqual([])
      expect((await sab("mode=set_config&section=servers&keyword=New&create=1&host=news.new.example&port=563&ssl=1")).answer).toMatchObject({ added: { name: "New", host: "news.new.example" } })
    })

    it("refuses a change SABnzbd would take but that does something else, and changes nothing", async () => {
      for (const [question, why] of [
        ["section=servers&keyword=news.example&value=4", '"news.example" has no field value'],
        ["section=servers&keyword=news.example", "No field was given"],
        ["section=servers&keyword=New&create=1", "No field was given"],
        ["section=servers&keyword=New&create=1&colour=red", '"New" has no field colour'],
        ["section=servers&keyword=New&create=1&url=https://a.example/r", "is in section=rss"],
        ["section=servers&keyword=New&create=1&host=https://a.example/r&enable=1", "is in section=rss"],
        ["section=servers&keyword=https://a.example/r&create=1&enable=1", "is in section=rss"],
        ["section=servers&keyword=Docs&FIELD=url&value=https://a.example/r", "is in section=rss. To make a feed with its filter, send keyword=<name>&create=1&uri=<address>&filter_action=add"],
        ["section=rss&keyword=Docs&keyword=uri&value=https://a.example/r&keyword=enable&value=1&create=1", "sent once, and each field goes as &<field>=<new>. To make a feed with its filter"],
        ["section=rss&keyword=NAME%3DDocs&uri=https://a.example/r&create=1", "keyword is only the entry's name"],
        ["section=categories&keyword=name%3Dtv&priority=1&create=1", "keyword is only the entry's name"],
        ["section=servers&keyword=Docs&host=feeds.example.invalid", "add &create=1. These are news servers; an RSS feed is in section=rss."],
        ["section=rss&keyword=Docs&uri=https://a.example/r", "a new one, add &create=1. To make a feed with its filter"],
        ["section=servers&keyword=news.example&name=Backup%20News", "displayname is the name it is shown by"],
        ["section=rss&keyword=Feed&filter_action=delete&index=1&enabled=0", "would remove the filter"],
        ["mode=del_config&section=rss&keyword=Feed&filter_action=delete&index=1", 'removes all of "Feed"'],
        ["mode=del_config&section=servers&keyword=news.example&enable=0", 'removes all of "news.example"'],
        ["section=rss&keyword=add&create=1&name=Docs&uri=https://a.example/r", 'send keyword=Docs for "Docs"'],
        ["section=rss&keyword=Feed&name=Docs&enable=1", "can't be changed"],
        ["section=rss&keyword=Feed&filter1=", "&enabled=0 or 1"],
        ["section=rss&keyword=Feed&filter1=", "Only if they asked to remove it"],
        ["section=servers&enable=0", "name of the entry"],
        ["section=categories&keyword=TV&priority=100", "-100 for default, "],
        ["section=rss&keyword=Feed&priority=100", "-100 for default, "],
        ["section=misc&section=servers&keyword=bandwidth_perc&value=4", 'There is no "bandwidth_perc" in servers'],
        ["section=servers&keyword=news.example&password=[hidden: news password; read it into a variable]", "Leave that field out"],
        ["section=categories&keyword=films&priority=1", "It has: *, tv."],
        ["section=sorters&keyword=Films&is_active=1", "It has: nothing"],
        ["section=server&keyword=news.example&enable=0", 'no section "server". It has servers'],
        ["section=misc&keyword=bandwidth&value=4", "It has bandwidth_perc, api_key, email_pwd"],
        ["section=servers&keyword=news.example&enable=0&password=[hidden]", "Leave that field out"],
        ["section=servers&keyword=news.example&password=****", "Leave that field out"],
        ["section=misc&value=4", "name of the setting"],
        ["section=misc&keyword=api_key&value=new", "lock you out"],
        ["mode=config&name=set_apikey", "lock you out"],
        ["section=rss&keyword=Feed&filter1=c", "replaces all the feed's others"],
        ["section=rss&keyword=Feed&enable=0&index=1", "index can only be sent for a filter"],
        ["section=rss&keyword=Feed&enabled=0", "enable is the whole feed's switch"],
        ["section=rss&keyword=Feed&filter_action=update&index=1&enabled=0&enable=0", "switch the whole feed too"],
        ["section=sorters&keyword=New&create=1&sort_type=films", "only numbers"],
        ["section=misc&keyword=bandwidth_perc", "&value=<new>"],
      ]) {
        const { ok, text } = await sab(question.startsWith("mode=") ? question : `mode=set_config&${question}`)
        expect([ok, text]).toEqual([false, expect.stringContaining(why)])
        expect(text).toMatch(/^Nothing was changed\. /u)
      }
      expect(changes()).toEqual([])
    })

    it("changes categories, feeds and plain settings", async () => {
      expect((await sab("mode=set_config&section=categories&keyword=TV&priority=1")).answer).toEqual({ name: "tv", before: { priority: -100 }, now: { priority: 1 }, note: expect.stringContaining("1 high") })
      expect((await sab("mode=set_config&section=categories&keyword=tv&dir=Shows")).answer).toEqual({ name: "tv", before: { dir: "" }, now: { dir: "Shows" } })
      expect((await sab("mode=set_config&section=rss&keyword=Feed&filter_action=delete&index=1")).answer).toEqual({ name: "Feed", before: { filter1: ["films", "", "", "R", "b", "1", "1"] }, now: { filter1: null } })
      expect((await sab("mode=set_config&section=rss&keyword=Feed&filter_action=update&index=1&filter_text=c&filter_type=A&cat=films&script=&priority=&enabled=1")).answer).toEqual({ name: "Feed", before: { filter1: null }, now: { filter1: ["films", "", "", "A", "c", "", "1"] } })
      expect((config.rss as Fields[])[0]).toMatchObject({ cat: "tv", priority: -100 })
      expect((await sab("mode=set_config&section=misc&keyword=cleanup_list&value=nfo,%20sfv")).answer.note).toBeUndefined()
      expect((await sab("mode=set_config&section=rss&keyword=Feed&uri=https://a.example/r&uri=https://b.example/r")).answer.now).toEqual({ uri: ["https://a.example/r", "https://b.example/r"] })
      config.sorters = [{ name: "Films", sort_type: ["0"], sort_cats: ["tv"] }]
      expect((await sab("mode=set_config&section=sorters&keyword=Films&sort_type=0,1&sort_cats=tv&sort_cats=films")).answer).toEqual({ name: "Films", before: { sort_type: ["0"], sort_cats: ["tv"] }, now: { sort_type: ["0", "1"], sort_cats: ["tv", "films"] } })
      expect((await sab("mode=set_config&section=servers&keyword=news.example&priority=1")).answer).toEqual({ name: "news.example", before: { priority: null }, now: { priority: 1, priority_meaning: expect.stringMatching(/^0 is the highest and 99 the lowest.*lowest number is used first/u) } })
      expect((await sab("mode=set_config&section=misc&keyword=email_pwd&value=new")).answer).toEqual({ name: "email_pwd", before: { email_pwd: "[hidden]" }, now: { email_pwd: "[hidden]" } })
      expect((await sab("mode=set_config&section=misc&keyword=bandwidth_perc&value=50")).answer).toEqual({ name: "bandwidth_perc", before: { bandwidth_perc: 100 }, now: { bandwidth_perc: 50 } })
    })

    // ourostack/butler#434: a feed's switch is `enable` and a filter's is `enabled`, and SABnzbd took the wrong one for the whole feed.
    it("switches one filter of a feed, whichever of the two switches is sent, and leaves the feed and its other filters as they were", async () => {
      const feed = () => (config.rss as Fields[])[0]
      const before = structuredClone(feed())
      for (const [off, on] of [["enable=0", "enable=1"], ["enabled=0", "enabled=1"], ["enabled=false", "enabled=true"], ["enabled=0&enable=1", "enabled=1&enable=1"], ["enable=0&filter_text=b&filter_type=R", "enable=1&filter_text=b"]]) {
        const { answer } = await sab(`mode=set_config&section=rss&keyword=Feed&filter_action=update&index=1&${off}`)
        expect(answer).toEqual({ name: "Feed", before: { filter1: before.filter1 }, now: { filter1: ["films", "", "", "R", "b", "1", "0"] } })
        expect(feed()).toEqual({ ...before, filter1: ["films", "", "", "R", "b", "1", "0"] })
        await sab(`mode=set_config&section=rss&keyword=Feed&filter_action=update&index=1&${on}`)
        expect(feed()).toEqual(before)
      }
    })

    it("keeps a filter that is off that way when something else of it changes", async () => {
      await sab("mode=set_config&section=rss&keyword=Feed&filter_action=update&index=1&enabled=0")
      expect((await sab("mode=set_config&section=rss&keyword=Feed&filter_action=update&index=1&filter_text=c")).answer.now).toEqual({ filter1: ["films", "", "", "R", "c", "1", "0"] })
    })

    it("leaves on a filter that has no switch saved yet, new or from an older SABnzbd", async () => {
      const feed = (config.rss as Fields[])[0]
      feed.filter0 = ["", "", "", "A", "a"]
      expect((await sab("mode=set_config&section=rss&keyword=Feed&filter_action=update&index=0&filter_text=d&priority=0")).answer.now).toEqual({ filter0: ["", "", "", "A", "d", "0", "1"] })
      expect((await sab("mode=set_config&section=rss&keyword=Feed&filter_action=update&index=2&filter_type=A&filter_text=e&cat=tv&script=&priority=0")).answer.now).toEqual({ filter2: ["tv", "", "", "A", "e", "0", "1"] })
    })

    const rss = (question: string) => sab(`mode=set_config&section=rss&keyword=Feed&${question}`)
    const theFeed = () => (config.rss as Fields[]).find((entry) => entry.name === "Feed")!

    it("refuses a call for a filter or its feed that doesn't say plainly what is meant, and changes nothing", async () => {
      for (const [question, why] of [
        ["filter=1&enable=0", "no field filter."],
        ["filter_index=1&enable=0", "no field filter_index."],
        ["filter_id=1&enable=0", "no field filter_id."],
        ["filter_enabled=0", "no field filter_enabled."],
        ["filter1_enabled=0&enable=0", "no field filter1_enabled."],
        ["filter_action=update&filter_id=1&enabled=0", "no field filter_id."],
        ["filter_action=switch&index=1&enabled=0", "filter_action is update, add or delete"],
        ["filter_action=update&enabled=0", '0 (A "a"), 1 (R "b")'],
        ["filter_action=delete", '0 (A "a"), 1 (R "b")'],
        ["filter_action=update&index=&enabled=0", "There is no filter ."],
        ["filter_action=update&index=1.0&enabled=0", "There is no filter 1.0."],
        ["filter_action=update&index=-1&enabled=0", "There is no filter -1."],
        ["filter_action=update&index=7&enabled=0", "There is no filter 7."],
        ["filter_action=add&index=7&filter_text=c", "There is no filter 7."],
        ["filter_action=delete&index=2", "There is no filter 2."],
        ["filter_action=add&index=1&filter_text=c", "adding doesn't replace one. Leave index out to add it as 2"],
        ["filter_action=add&cat=films", "needs its filter_text"],
        ["filter_action=update&index=2&enabled=0", "needs its filter_text"],
        ["filter_action=update&index=1&enabled=0&filter_text=", "needs its filter_text"],
        ["filter_action=update&index=1&filter_type=accept", "A to accept"],
        ["filter_action=update&index=1&new_index=2", "new_index is the number"],
        ["filter_action=update&index=1&new_index=first", "new_index is the number"],
        ["filter_action=update&index=1&enabled=disabled", "enabled is 1, true, yes or on"],
        ["filter_action=update&index=1&enabled=None", "enabled is 1, true, yes or on"],
        ["filter_action=update&index=1&enabled=%200", "enabled is 1, true, yes or on"],
        ["filter_action=update&index=1&enabled=", "enabled is 1, true, yes or on"],
        ["enable=disabled", "enable is 1, true, yes or on"],
        ["filter_action=update&index=1&priority=100", "-100 for default"],
      ]) {
        const { ok, text } = await rss(question)
        expect([question, ok, text]).toEqual([question, false, expect.stringContaining(why)])
        expect(text).toMatch(/^Nothing was changed\. /u)
      }
      expect(changes()).toEqual([])
    })

    it("switches a feed or a server on for any word that means on", async () => {
      for (const [off, on] of [["false", "true"], ["off", "on"], ["no", "yes"], ["0", "1"]]) {
        await rss(`enable=${off}`)
        expect(theFeed().enable).toBe(0)
        await rss(`enable=${on}`)
        expect(theFeed().enable).toBe(1)
        await sab(`mode=set_config&section=servers&keyword=news.example&enable=${off}`)
        expect(server("news.example").enable).toBe(0)
        await sab(`mode=set_config&section=servers&keyword=news.example&enable=${on}`)
        expect(server("news.example").enable).toBe(1)
      }
    })

    it("adds a filter after the others, on and with the default of each field that isn't sent", async () => {
      const before = structuredClone(theFeed())
      expect((await rss("filter_action=add&filter_text=c")).answer).toEqual({ name: "Feed", before: { filter2: null }, now: { filter2: ["", "", "", "A", "c", "-100", "1"] } })
      await rss("filter_action=add&index=3&filter_text=d&filter_type=r&cat=films&priority=2&enabled=0")
      await rss("filter_action=update&index=4&filter_text=e")
      expect(theFeed()).toEqual({ ...before, filter2: ["", "", "", "A", "c", "-100", "1"], filter3: ["films", "", "", "R", "d", "2", "0"], filter4: ["", "", "", "A", "e", "-100", "1"] })
    })

    it("moves a filter, and removes only the one named", async () => {
      const { filter0, filter1 } = structuredClone(theFeed())
      await rss("filter_action=update&index=1&new_index=0")
      expect(theFeed()).toMatchObject({ filter0: filter1, filter1: filter0 })
      await rss("filter_action=delete&index=0&cat=films")
      expect(theFeed()).toMatchObject({ cat: "tv", enable: 1, filter0 })
      expect(theFeed()).not.toHaveProperty("filter1")
      await rss("filter_action=delete&index=0")
      expect((await rss("filter_action=delete&index=0")).text).toContain("It has no filters.")
    })

    it("keeps what a filter was given when it is switched, the script None too", async () => {
      theFeed().filter1 = ["films", "2", "None", "R", "b", "None", "1"]
      await rss("filter_action=update&index=1&enabled=0")
      expect(theFeed().filter1).toEqual(["films", "2", "None", "R", "b", "None", "0"])
      theFeed().filter1 = ["films", "", "", null, "b", "1", "1"]
      await rss("filter_action=update&index=1&enabled=0")
      expect(theFeed().filter1).toEqual(["films", "", "", null, "b", "1", "0"])
      theFeed().filter1 = [null, null, null, "R", "b", null, "1"]
      await rss("filter_action=update&index=1&enabled=0")
      expect(theFeed().filter1).toEqual(["", "", "", "R", "b", "", "0"])
    })

    it("keeps the feed's own settings however a filter's change ends, or says what is wrong now", async () => {
      const before = structuredClone(theFeed())
      const change = "filter_action=update&index=1&cat=films&priority=2"
      turns = ["half"]
      expect(await rss(change)).toMatchObject({ ok: false, text: expect.stringMatching(/invalid literal.*The feed's own settings are as they were/su) })
      expect(theFeed()).toEqual(before)
      turns = ["taken", "refused"]
      expect((await rss(change)).answer.now).toEqual({ filter1: ["films", "", "", "R", "b", "2", "1"] })
      expect(theFeed()).toEqual({ ...before, filter1: ["films", "", "", "R", "b", "2", "1"] })
      for (const first of ["taken", "half"] as const) {
        turns = [first, "refused", "refused"]
        expect(await rss(change)).toMatchObject({ ok: false, text: expect.stringMatching(/couldn't be put back\. The feed's own should be cat=tv&priority=-100, and now it has cat=films&priority=2\./u) })
        await rss("cat=tv&priority=-100")
      }
      turns = ["unreadable"]
      expect(await rss(change)).toMatchObject({ ok: false, text: expect.stringMatching(/The feed's own should be cat=tv&pp=&script=&priority=-100\. Read the feed/u) })
    })

    // ourostack/butler#435: a category meant for the filter of a new feed was saved on the feed.
    it("gives a new feed's filter what is sent with it, and the feed what is sent without one", async () => {
      const create = (question: string) => sab(`mode=set_config&section=rss&keyword=New&create=1&uri=https://a.example/r&${question}`)
      const made = () => (config.rss as Fields[]).find((entry) => entry.name === "New")
      const remove = () => { config.rss = (config.rss as Fields[]).filter((entry) => entry.name !== "New") }
      for (const how of ["filter_action=add", "filter_action=update&index=0"]) {
        const { answer } = await create(`enable=1&${how}&filter_text=c&cat=films&priority=1`)
        expect(made()).toEqual({ name: "New", uri: ["https://a.example/r"], cat: "", pp: "", script: "", priority: -100, enable: 1, fetch_duplicates: 0, filter0: ["films", "", "", "A", "c", "1", "1"] })
        expect(answer).toEqual({ added: made(), note: expect.stringMatching(/on the filter only.*are the default ones\.$/u) })
        remove()
      }
      expect((await create("cat=films&priority=1")).answer).toEqual({ added: made(), note: expect.stringMatching(/the feed's own\. If they said any of it only of a filter, take just that off the feed again, without filter_action: cat= or priority=-100\. .*Its one filter, 0, accepts everything\. .*index=0&filter_text=.* The feed is off/u) })
      expect(made()).toMatchObject({ cat: "films", priority: 1, enable: 0, filter0: ["", "", "", "A", "*", -100, "1"] })
      remove()
      expect((await create("filter_action=add&filter_text=c")).answer.note).toContain("The feed is off")
      remove()
      expect((await create("enable=1")).answer.note).not.toContain("only of a filter")
      remove()
      await create("cat=films&priority=1")
      await sab("mode=set_config&section=rss&keyword=New&cat=")
      expect(made()).toMatchObject({ cat: "", priority: 1 })
      remove()
      for (const wrong of ["filter_action=add&index=1&filter_text=c", "filter_action=delete&index=0"]) expect((await create(wrong)).text).toContain("A new feed's first filter is number 0")
      turns = ["refused"]
      expect((await create("filter_action=add&filter_text=c")).text).toMatch(/busy "New" can't be read back/u)
      expect(made()).toBeUndefined()
      turns = ["unreadable"]
      expect((await create("filter_action=add&filter_text=c")).text).toMatch(/^SABnzbd took this\. "New" can't be read back.*The feed's own should be cat=&pp=&script=&priority=-100\./u)
    })

    it("leaves a new feed with its own defaults whatever SABnzbd makes of its name, or when it can't be read at first", async () => {
      const own = { cat: "", pp: "", script: "", priority: -100, filter0: ["films", "", "", "A", "c", "1", "1"] }
      const create = (name: string) => sab(`mode=set_config&section=rss&keyword=${encodeURIComponent(name)}&create=1&uri=https://a.example/r&filter_action=add&filter_text=c&cat=films&priority=1`)
      for (const [name, saved] of [["[Anime]", "Anime"], ["[TV] Shows", "TV] Shows"]]) {
        expect((await create(name)).answer.added).toMatchObject({ name: saved, ...own })
        expect((config.rss as Fields[]).at(-1)).toMatchObject({ name: saved, ...own })
      }
      unread = 2
      expect((await create("New")).answer.added).toMatchObject({ name: "New", ...own })
    })

    it("never changes a feed that exists when a new one is asked for", async () => {
      const before = structuredClone(config.rss)
      for (const name of ["Feed", "[Feed]"]) for (const more of ["cat=films", "filter_action=add&filter_text=c&cat=films"]) {
        expect((await sab(`mode=set_config&section=rss&keyword=${name}&create=1&uri=https://a.example/r&${more}`)).text).toMatch(/^Nothing was changed\. There is a feed "Feed" already/u)
      }
      for (const none of ["cat=films", "uri=&cat=films", "url=https://a.example/r&cat=films"]) expect((await sab(`mode=set_config&section=rss&keyword=New&create=1&${none}`)).text).toMatch(/^Nothing was changed\. A new feed needs its address: &uri=<address>\.$/u)
      expect((await sab("mode=set_config&section=rss&keyword=New&create=1&filter_action=add&filter_text=https://a.example/r&cat=films")).text).toContain("filter_text is only the words a title must have")
      expect((await sab("mode=set_config&section=rss&keyword=[]&create=1&enable=1")).text).toContain("only brackets")
      expect((await sab("mode=set_config&section=rss&keyword=Nope&enable=1")).text).toContain("keyword=<name>&cat=<category>. Each filter is")
      expect(config.rss).toEqual(before)
    })

    it("tells where the whole feed's category goes whenever it tells how to make a feed with its filter", async () => {
      for (const wrong of ["section=servers&keyword=Docs&url=https://a.example/r", "section=rss&keyword=NAME%3DDocs&create=1", "section=rss&keyword=Docs&enable=1"]) {
        expect((await sab(`mode=set_config&${wrong}`)).text).toMatch(/&filter_action=add&filter_text=<words>.*for the whole feed goes in a call without filter_action: keyword=<name>&cat=<category>/u)
      }
      await sab("mode=set_config&section=rss&keyword=Docs&create=1&uri=https://a.example/r&filter_action=add&filter_text=A Show")
      await sab("mode=set_config&section=rss&keyword=Docs&cat=films")
      expect((config.rss as Record<string, unknown>[]).find((feed) => feed.name === "Docs")).toMatchObject({ cat: "films", filter0: ["", "", "", "A", "A Show", "-100", "1"] })
    })

    it("says when a feed that was just made has what was then given to its filter", async () => {
      const made = async (question: string) => (await sab(`mode=set_config&section=rss&keyword=New&${question}`)).answer.note
      await made("create=1&uri=https://a.example/r&enable=1&cat=films&priority=1")
      expect(await made("filter_action=update&index=0&filter_text=c&cat=films&priority=1")).toMatch(/^The whole feed has cat=films&priority=1 too\. .*take just that off the feed again, without filter_action: cat= or priority=-100\. Leave what the feed had before/u)
      // By now the feed can have had it for years.
      expect(await made("filter_action=add&filter_text=d&cat=films")).toBeUndefined()
    })

    it("doesn't say so of what the filter wasn't given", async () => {
      const made = async (question: string) => (await sab(`mode=set_config&section=rss&keyword=New&${question}`)).answer.note
      await made("create=1&uri=https://a.example/r&enable=1&cat=films")
      expect(await made("filter_action=update&index=0&filter_text=c&cat=tv&priority=-100")).toBeUndefined()
    })

    it("says when a filter that keeps things out comes after all that accept", async () => {
      const made = async (question: string) => (await sab(`mode=set_config&section=rss&keyword=New&${question}`)).answer.note
      await made("create=1&uri=https://a.example/r&enable=1&filter_action=add&filter_text=c")
      expect(await made("filter_action=add&filter_type=R&filter_text=cam")).toMatch(/^Filter 1 has no effect: .*index=1&new_index=0/u)
      expect(await made("filter_action=update&index=1&new_index=0")).toBeUndefined()
      expect(await made("filter_action=add&new_index=0&filter_type=<&filter_text=5G")).toBeUndefined()
      expect(await made("filter_action=add&filter_text=d")).toBeUndefined()
    })

    it("says when a filter has no effect because one before it accepts everything", async () => {
      await sab("mode=set_config&section=rss&keyword=New&create=1&uri=https://a.example/r&cat=films&enable=1")
      const made = (question: string) => sab(`mode=set_config&section=rss&keyword=New&${question}`)
      const added = await made("filter_action=add&filter_text=c")
      expect(added.answer.note).toMatch(/^Filter 1 has no effect: filter 0 comes before it/u)
      expect((config.rss as Fields[]).at(-1)).toMatchObject({ filter0: ["", "", "", "A", "*", -100, "1"], filter1: ["", "", "", "A", "c", "-100", "1"] })
      expect((await made("filter_action=update&index=1&enabled=0")).answer.note).toBeUndefined()
      expect((await made("filter_action=update&index=1&enabled=1&new_index=0")).answer.note).toBeUndefined()
      expect((await made("filter_action=update&index=1&enabled=0")).answer.note).toBeUndefined()
      expect((await made("filter_action=add&filter_text=d")).answer.note).toBeUndefined()
    })

    it.each([..."ASMC<>FGR"])("gives advice that makes the feed download just what was asked for, for a filter of type %s", async (type) => {
      const latest = () => (config.rss as Fields[]).at(-1)!
      /** What the first filter that decides says, where a filter's text names only what is wanted, or for R what isn't. */
      const downloads = (wanted: boolean) => {
        for (const [, , , type, text, , enabled] of Object.entries(latest()).filter(([field]) => /^filter\d/u.test(field)).map(([, filter]) => filter as string[])) {
          const fits = text === "*" || wanted !== (type === "R")
          if (enabled !== "0" && "AS".includes(type) && fits) return true
          if (enabled !== "0" && !"AS".includes(type) && fits === (type === "R")) return false
        }
        return false
      }
      const both = () => [downloads(true), downloads(false)]
      const texts = () => Object.entries(latest()).filter(([field]) => /^filter\d/u.test(field)).map(([, filter]) => (filter as string[])[4])
      const change = async (question: string) => String((await sab(`mode=set_config&section=rss&keyword=${latest().name}&${question}`)).answer.note)
      const create = async (name: string, more: string) => String((await sab(`mode=set_config&section=rss&keyword=${name}&create=1&uri=https://a.example/r&enable=1&${more}`)).answer.note)
      const calls = (note: string) => note.match(/filter_action=[^\s,]*[^\s,.]/gu)!
      const filter = `filter_type=${encodeURIComponent(type)}&filter_text=x`, accepts = "AS".includes(type)
      const first = calls(await create(`N${type.codePointAt(0)}`, "cat=films"))
      const note = await change(`filter_action=add&${filter}`)
      expect(both()).toEqual([true, true])
      expect(note).toMatch(/^Filter 1 has no effect/u)
      await change(calls(note)[0])
      expect(both()).toEqual([true, false])
      if (accepts) {
        await change("filter_action=update&index=0&enabled=1")
        await change(calls(note)[1])
        expect(both()).toEqual([true, true])
        expect(latest().filter0).toEqual(["", "", "", type, "x", "-100", "1"])
      }
      // Beside a filter of their own that already accepts some of it.
      await create(`B${type.codePointAt(0)}`, "filter_action=add&filter_text=own&cat=tv")
      await change("filter_action=add&filter_text=*")
      await change(calls(await change(`filter_action=add&${filter}`)).at(-1)!)
      expect(texts()).toEqual(accepts ? ["own", "x", "*"] : ["x", "own", "*"])
      await create(`F${type.codePointAt(0)}`, "cat=films")
      await change(first[accepts ? 0 : 1].replace("<them>", "x").replace("<type>", encodeURIComponent(type)).replace("<what>", "x"))
      expect(both()).toEqual([true, false])
      if (accepts) return
      const alone = await create(`L${type.codePointAt(0)}`, `filter_action=add&${filter}`)
      expect(alone).toContain("the feed downloads nothing")
      await change(calls(alone)[0])
      expect(both()).toEqual([true, false])
    })

    it("takes a filter by age, and a field only a newer SABnzbd has", async () => {
      expect((await rss(`filter_action=add&filter_type=g&filter_text=${encodeURIComponent("<3d")}`)).answer.now).toEqual({ filter2: ["", "", "", "G", "<3d", "-100", "1"] })
      expect((await rss("filter_action=add&filter_type=accept&filter_text=c")).text).toContain("G for an age")
      theFeed().later = 0
      expect((await rss("later=1")).text).not.toContain("has no field")
      delete theFeed().script
      turns = ["refused", "refused", "refused"]
      expect((await rss("filter_action=update&index=1&cat=films")).text).toContain("The feed's own settings are as they were")
    })

    it("survives losing SABnzbd between a filter's change and the feed's own", async () => {
      const real = globalThis.fetch
      let changed = false
      vi.stubGlobal("fetch", async (...[url, init]: Parameters<typeof fetch>) => {
        if (changed) throw new TypeError("fetch failed")
        changed = String(url).includes("mode=set_config")
        return real(url, init)
      })
      try { expect(await rss("filter_action=update&index=1&cat=films")).toMatchObject({ ok: false, text: expect.stringContaining("The feed's own should be cat=tv") }) } finally { vi.unstubAllGlobals() }
    })

    it("switches a whole feed off and on, and its filters stay as they were", async () => {
      const feed = () => (config.rss as Fields[])[0]
      const before = structuredClone(feed())
      expect((await sab("mode=set_config&section=rss&keyword=Feed&enable=0")).answer).toEqual({ name: "Feed", before: { enable: 1 }, now: { enable: 0 } })
      expect(feed()).toEqual({ ...before, enable: 0 })
      await sab("mode=set_config&section=rss&keyword=Feed&filter_action=update&index=0&enable=1")
      expect(feed().enable).toBe(0)
      await sab("mode=set_config&section=rss&keyword=Feed&enable=1")
      expect(feed()).toEqual(before)
    })

    it("takes a question however it's written", async () => {
      const servers = (path: string, body?: string) => callApp(file, "sabnzbd", path, undefined, body).then(({ text }) => JSON.parse(text).length)
      for (const path of ["mode=get_config&section=servers", "api?mode=get_config&section=servers", "/api/mode=get_config&section=servers", "<api?mode=get_config&section=servers>"]) expect(await servers(path)).toBe(2)
      expect(await servers("/api", '{"mode":"get_config","section":"servers"}')).toBe(2)
    })

    it("reads without showing a key, and passes on every other question", async () => {
      expect((await sab("mode=get_config&section=misc")).answer).toEqual({ bandwidth_perc: 100, api_key: "[hidden]", email_pwd: "[hidden]", cleanup_list: ["nfo"], proxy: "socks5://[hidden]@proxy.example:1080" })
      expect((await sab("mode=get_config&section=misc&keyword=bandwidth_perc")).answer).toEqual({ bandwidth_perc: 100 })
      expect((await sab("mode=get_config&section=servers&keyword=Spare%20News")).answer).toMatchObject({ name: "spare.example" })
      expect((await sab("mode=get_config&section=servers&keyword=Other")).text).toMatch(/^There is no "Other"/u)
      expect((await sab("mode=get_config&section=indexers")).answer).toEqual([])
      for (const section of ["categories", "rss"]) expect((await callApp(file, "sabnzbd", `/api?mode=get_config&section=${section}`)).text).toMatch(/"priority": -100,[^]*0 normal, 1 high/u)
      for (const all of ["", "&category="]) {
        const { answer } = await sab(`mode=get_config${all}`)
        expect(Object.entries(answer)[0]).toEqual(["note", expect.stringContaining("priority is -100 for default")])
        expect(answer.config.rss[0].uri).toEqual(["https://feed.example/rss?t=5&apikey=[hidden]"])
      }
      expect((await sab("mode=requeue&priority=1")).text).toContain("doesn't know that mode, or the name sent with it. mode=get_config reads")
      expect((await sab("mode=queue&apikey=wrong")).answer).toEqual({ queue: { slots: [] } })
    })

    it("explains server priority wherever it is read or changed", async () => {
      server("news.example").priority = 0
      server("spare.example").priority = 5
      const note = expect.stringMatching(/^0 is the highest and 99 the lowest.*lowest number is used first/u)
      const list = (await sab("mode=get_config&section=servers")).answer
      expect(list).toMatchObject([{ priority: 0, priority_meaning: note }, { priority: 5, priority_meaning: note }])
      expect((await sab("mode=get_config&section=servers&keyword=spare.example")).answer).toMatchObject({ priority: 5, priority_meaning: note })
      const all = (await sab("mode=get_config")).answer
      expect(all.config.servers).toMatchObject([{ priority: 0, priority_meaning: note }, { priority: 5, priority_meaning: note }])
      expect(all.config.categories[0]).not.toHaveProperty("priority_meaning")
      const changed = (await sab("mode=set_config&section=servers&keyword=spare.example&priority=0")).answer
      expect(changed).toMatchObject({ before: { priority: 5, priority_meaning: note }, now: { priority: 0, priority_meaning: note } })
      expect(changes().at(-1)?.get("priority")).toBe("0")
      expect(server("spare.example").priority).toBe(0)
      expect(all.note).toMatch(/category or a feed.*0 normal.*news server, priority 0 is the highest/u)
      const shown = (await sab("mode=get_config&section=servers&keyword=spare.example")).answer
      delete shown.password
      const back = await callApp(file, "sabnzbd", "/api", "POST", JSON.stringify({ mode: "set_config", section: "servers", keyword: "spare.example", ...shown, priority: 7 }))
      expect(back.ok).toBe(true)
      expect(server("spare.example")).toMatchObject({ priority: 7 })
      expect(server("spare.example")).not.toHaveProperty("priority_meaning")
      expect((await sab("mode=fullstatus&skip_dashboard=1")).answer).toEqual({ status: { version: "5.2.0", servers: [{ servername: "Main News", serverpriority: 0, priority_meaning: note }, { servername: "Spare News", serverpriority: 5, priority_meaning: note }] } })
    })

    it("never says a change worked when it didn't", async () => {
      const every = ["mode=set_config&section=misc&keyword=bandwidth_perc&value=50", "mode=set_config&section=servers&keyword=news.example&enable=0", "mode=del_config&section=servers&keyword=news.example"]
      broken = "refuses"
      for (const question of every) expect(await sab(question)).toMatchObject({ ok: false, text: expect.stringContaining("not now") })
      broken = "unreadable"
      expect(await sab(every[0])).toMatchObject({ ok: false, text: expect.stringContaining("nothing was changed. busy") })
      broken = "forgets"
      expect(await sab(every[1])).toMatchObject({ ok: false, text: expect.stringContaining("can't be read back") })
    })
  })
})
