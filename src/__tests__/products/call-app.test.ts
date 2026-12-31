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
    const changes = () => seen.map((request) => new URL(request.url, "http://sab").searchParams).filter((query) => /^(?:set|del)_/u.test(query.get("mode")!))
    const sab = async (question: string) => {
      const { ok, text } = await callApp(file, "sabnzbd", `/api/?${question}`)
      expect(text).not.toContain("hush")
      return { ok, text, answer: ok ? JSON.parse(text) : undefined }
    }
    const server = (name: string) => (config.servers as Fields[]).find((entry) => entry.name === name)!

    beforeEach(async () => {
      broken = ""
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
        const mode = query.get("mode"), section = query.get("section")!, keyword = query.get("keyword")!
        if (mode === "get_config") return broken === "unreadable" ? response.end("busy") : send({ config })
        if (mode === "requeue") return send({ status: false, error: "not implemented" })
        if (mode === "queue") return send({ queue: { slots: [] } })
        if (broken === "refuses") return send({ status: false, error: "not now" })
        const values = Object.fromEntries([...query].filter(([field]) => !["mode", "section", "keyword", "output", "apikey"].includes(field)).map(([field, value]) => [field, /^-?\d+$/u.test(value) ? Number(value) : value]))
        const kept = config[section]
        if (keyword === "cleanup_list") values.value = String(values.value).split(/, */u)
        if (!Array.isArray(kept)) { kept[keyword] = values.value; return send({ config: { [section]: { [keyword]: values.value } } }) }
        config[section] = kept.filter((entry) => entry.name !== keyword)
        if (mode === "del_config") return send({ status: true })
        if (values.filter_action === "delete") { const { filter1: _, ...left } = kept.find((entry) => entry.name === keyword)!; config[section].push(left); return send({ config: {} }) }
        // It gives a filter's fields to the feed as well, and the feed's switch is one of them. Of the filter it keeps nothing that isn't sent, and without its text it leaves it alone.
        if (values.filter_action === "update") {
          const shared = Object.fromEntries(["cat", "pp", "script", "priority", "enable"].filter((field) => field in values).map((field) => [field, values[field]]))
          const own = (field: string) => query.get(field) ?? "None"
          config[section].push({ ...kept.find((entry) => entry.name === keyword)!, ...shared, ...(query.get("filter_text") && { [`filter${query.get("index") ?? 0}`]: [own("cat"), query.get("pp") ?? "", own("script"), own("filter_type"), own("filter_text"), own("priority"), query.get("enabled") ?? "0"] }) })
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
      expect(unknown).toMatchObject({ ok: false, text: expect.stringMatching(/^Nothing was changed\. There is no "Other" in servers\. It has: .*spare\.example \(shown as "Spare News"\)\. .*&create=1/u) })
      expect(config.servers).toHaveLength(2)
      expect((await sab("mode=set_config&section=servers&keyword=Other&connections=4&create=1")).answer).toEqual({ added: { name: "Other", connections: 4, quota: "" } })
      expect(changes().at(-1)!.has("create")).toBe(false)
      expect((await sab("mode=del_config&section=servers&keyword=Other")).answer).toEqual({ removed: { name: "Other", connections: 4, quota: "" } })
      expect(server("Other")).toBeUndefined()
    })

    it("refuses a change SABnzbd would take but that does something else, and changes nothing", async () => {
      for (const [question, why] of [
        ["section=servers&keyword=news.example&value=4", '"news.example" has no field value'],
        ["section=servers&keyword=news.example", "No field was given"],
        ["section=servers&keyword=New&create=1", "No field was given"],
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
        ["section=rss&keyword=Feed&enabled=0", "The whole feed's own switch is enable"],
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
      expect((await sab("mode=set_config&section=servers&keyword=news.example&priority=1")).answer).toEqual({ name: "news.example", before: { priority: null }, now: { priority: 1 } })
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
      expect((await sab("mode=set_config&section=rss&keyword=Feed&filter_action=update&filter_text=d&priority=0")).answer.now).toEqual({ filter0: ["", "", "", "A", "d", "0", "1"] })
      expect((await sab("mode=set_config&section=rss&keyword=Feed&filter_action=update&index=2&filter_type=A&filter_text=e&cat=tv&script=&priority=0")).answer.now).toEqual({ filter2: ["tv", "", "", "A", "e", "0", "1"] })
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
