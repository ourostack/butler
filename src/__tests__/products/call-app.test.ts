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
    let config: Record<string, Fields | Fields[]>, broken: "" | "refuses" | "forgets" | "unreadable", judgedBy: Fields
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
        rss: [{ name: "Feed", uri: ["https://feed.example/rss?t=5&apikey=hush"], cat: "tv", pp: "", script: "", priority: -100, filter0: ["a"], filter1: ["b"] }],
      }
      // As SABnzbd 5.2.0 does: it makes an entry for a name it doesn't know, and takes a missing quota for a changed one.
      judgedBy = {}
      const url = await listen((request, response) => {
        const { searchParams: query, pathname } = new URL(request.url, "http://sab")
        const send = (body: unknown) => { response.end(JSON.stringify(body)) }
        if (pathname !== "/api") return void response.writeHead(303, { Location: "/api" }).end()
        if (query.get("apikey") !== "hush") return void response.writeHead(403).end("API Key Incorrect")
        const mode = query.get("mode"), section = query.get("section")!, keyword = query.get("keyword")!
        if (mode === "get_config") return broken === "unreadable" ? response.end("busy") : send({ config })
        if (mode === "requeue") return send({ status: false, error: "not implemented" })
        if (mode === "queue" || mode === "addurl") return send({ queue: { slots: [] } })
        if (broken === "refuses") return send({ status: false, error: "not now" })
        const values = Object.fromEntries([...query].filter(([field]) => !["mode", "section", "keyword", "output", "apikey"].includes(field)).map(([field, value]) => [field, /^-?\d+$/u.test(value) ? Number(value) : value]))
        const kept = config[section]
        if (keyword === "cleanup_list") values.value = String(values.value).split(/, */u)
        if (!Array.isArray(kept)) { kept[keyword] = values.value; return send({ config: { [section]: { [keyword]: values.value } } }) }
        config[section] = kept.filter((entry) => entry.name !== keyword)
        if (mode === "del_config") return send({ status: true })
        if (values.filter_action === "delete") { const { filter1: _, ...left } = kept.find((entry) => entry.name === keyword)!; config[section].push(left); return send({ config: {} }) }
        // It gives a filter's fields to the feed as well.
        if (["add", "update"].includes(values.filter_action as string)) {
          const text = query.get("filter_text"), sent = (field: string) => query.get(field) ?? "None"
          const filter = text && { [`filter${query.get("index") ?? 0}`]: [sent("cat"), query.get("pp") ?? "", sent("script"), sent("filter_type"), text, sent("priority"), query.get("enabled") ?? "0"] }
          const shared = Object.fromEntries(["cat", "pp", "script", "priority"].filter((field) => field in values).map((field) => [field, values[field]]))
          config[section].push({ ...(kept.find((entry) => entry.name === keyword) ?? { name: keyword }), ...shared, ...filter })
          judgedBy = shared
          return send({ config: {} })
        }
        for (const list of ["sort_type", "sort_cats", "uri", "newzbin"]) if (list in values) values[list] = query.getAll(list)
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
      expect((await sab("mode=set_config&section=servers&keyword=spare%20news&keyword=connections&value=5")).answer).toMatchObject({ name: "spare.example", now: { connections: 5 } })
      expect((await sab("mode=set_config&section=servers&keyword=spare%20news&keyword=conections&value=5")).text).toContain("has no field conections")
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
        ["section=categories&keyword=TV&priority=100", "low (-1), normal (0)"],
        ["section=rss&keyword=Feed&priority=100", "low (-1), normal (0)"],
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
        ...["", "&index=", "&index=filter1", "&index=1.0", "&index=-1", "&index=3"].flatMap((index) => ["update", "delete"].map((action) => [`section=rss&keyword=Feed&filter_action=${action}${index}&priority=low&filter_text=c`, '"Feed" has filter0, filter1. A new one takes index=2'])),
        ["section=rss&keyword=Feed&filter_action=update&index=2&priority=low", "needs a filter_text"],
        ["section=rss&keyword=Feed&filter_action=delete&index=2&filter_text=c", "Say which filter"],
        ["section=rss&keyword=Feed&filter_action=add&index=1&filter_text=c", "A new one takes index=2"],
        ...["index=filter0&filter_text=c", "index=1&filter_text=c", "filter_text=c", "index=0"].map((sent) => [`section=rss&keyword=New&create=1&uri=https://a.example/r&filter_action=update&${sent}`, "A new feed has one filter"]),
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
      expect((await sab("mode=set_config&section=categories&keyword=TV&priority=1")).answer).toEqual({ name: "tv", before: { priority: "default, which comes to normal (0)" }, now: { priority: "high (1)" }, note: expect.stringContaining("high (1)") })
      expect((await sab("mode=set_config&section=categories&keyword=tv&dir=Shows")).answer).toEqual({ name: "tv", before: { dir: "" }, now: { dir: "Shows" } })
      expect((await sab("mode=set_config&section=rss&keyword=Feed&filter_action=delete&index=1")).answer).toEqual({ name: "Feed", before: { filter1: ["b"] }, now: { filter1: null }, note: "The feed's own priority is still default, as it was." })
      expect((await sab("mode=set_config&section=rss&keyword=Feed&filter_action=update&index=1&filter_text=c&cat=films&priority=")).answer).toEqual({ name: "Feed", before: { filter1: null }, now: { filter1: ["films", "", "", "A", "c", "default, which comes to normal (0) or high (1), depending on the download", "1"] }, note: "The feed's own priority is still default, as it was." })
      expect((config.rss as Fields[])[0]).toMatchObject({ cat: "tv", priority: -100 })
      expect((await sab("mode=set_config&section=misc&keyword=cleanup_list&value=nfo,%20sfv")).answer.note).toBeUndefined()
      expect((await sab("mode=set_config&section=rss&keyword=Feed&uri=https://a.example/r&uri=https://b.example/r")).answer.now).toEqual({ uri: ["https://a.example/r", "https://b.example/r"] })
      config.sorters = [{ name: "Films", sort_type: ["0"], sort_cats: ["tv"] }]
      expect((await sab("mode=set_config&section=sorters&keyword=Films&sort_type=0,1&sort_cats=tv&sort_cats=films")).answer).toEqual({ name: "Films", before: { sort_type: ["0"], sort_cats: ["tv"] }, now: { sort_type: ["0", "1"], sort_cats: ["tv", "films"] } })
      expect((await sab("mode=set_config&section=sorters&keyword=Films&keyword=sort_cats&value=films&value=tv")).answer.now).toEqual({ sort_cats: ["films", "tv"] })
      for (const sent of ["newzbin=TV > HD&newzbin=Anime*", "keyword=newzbin&value=TV > HD&value=Anime*"]) {
        ;(config.categories as Fields[]).find((entry) => entry.name === "tv")!.newzbin = []
        expect((await sab(`mode=set_config&section=categories&keyword=tv&${sent}`)).answer.now).toEqual({ newzbin: ["TV > HD", "Anime*"] })
      }
      config.rss = [{ name: "Bare", cat: "", pp: "", script: "", priority: -100 }]
      expect((await sab("mode=set_config&section=rss&keyword=Bare&filter_action=update&priority=low")).text).toContain('"Bare" has none')
      expect((await sab("mode=set_config&section=servers&keyword=news.example&priority=1")).answer).toEqual({ name: "news.example", before: { priority: null }, now: { priority: 1 } })
      expect((await sab("mode=set_config&section=misc&keyword=email_pwd&value=new")).answer).toEqual({ name: "email_pwd", before: { email_pwd: "[hidden]" }, now: { email_pwd: "[hidden]" } })
      expect((await sab("mode=set_config&section=misc&keyword=bandwidth_perc&value=50")).answer).toEqual({ name: "bandwidth_perc", before: { bandwidth_perc: 100 }, now: { bandwidth_perc: 50 } })
    })

    it("says what each priority means, and takes it back as it was read", async () => {
      const feeds = config.rss as Fields[]
      feeds[0].filter0 = ["", "", "", "A", "*", -100, "1"]
      feeds.push({ name: "Films", priority: -1, filter0: ["", "", "", "A", "*", "", "1"] })
      const read = async () => (JSON.parse((await callApp(file, "sabnzbd", "/api?mode=get_config&section=rss")).text.split("\nA priority")[0]) as Fields[])
      expect((await read()).map(({ name, priority, filter0 }) => [name, priority, (filter0 as unknown[])[5]])).toEqual([["Feed", "default, which comes to normal (0)", "default, which comes to normal (0)"], ["Films", "low (-1)", "default, which comes to low (-1)"]])
      for (const [sent, number, shown] of [["high (1)", 1, "high (1)"], ["Default, which comes to normal (0)", -100, "default, which comes to normal (0)"], ["Default (-100)", -100, "default, which comes to normal (0)"], ["low", -1, "low (-1)"], ["2", 2, "force (2)"]] as const) {
        const { answer } = await sab(`mode=set_config&section=categories&keyword=tv&priority=${encodeURIComponent(sent)}`)
        expect(answer.now).toEqual({ priority: shown })
        expect(answer.note).not.toContain("didn't take")
        expect((config.categories as Fields[]).find((entry) => entry.name === "tv")!.priority).toBe(number)
      }
      expect(await sab("mode=set_config&section=categories&keyword=tv&priority=low (1)")).toMatchObject({ ok: false, text: expect.stringContaining("low (-1)") })
      await sab("mode=set_config&section=rss&keyword=Films&filter_action=update&index=1&filter_text=c&priority=high (1)")
      expect(changes().at(-2)!.get("priority")).toBe("1")
      expect((config.rss as Fields[]).find((entry) => entry.name === "Films")!.priority).toBe(-1)
      for (const [question, field, number] of [
        ["mode=queue&name=priority&value=job&value2=low (-1)", "value2", "-1"],
        ["mode=queue&name=priority&value=job&value2=-1&value2=high (1)", "value2", "1"],
        ["mode=addurl&name=https://a.example/n&priority=0&priority=high", "priority", "1"],
        ["mode=queue&name=rename&value=job&value2=low", "value2", "low"],
      ]) {
        await sab(question)
        expect(new URL(seen.at(-1)!.url, "http://sab").searchParams.getAll(field).at(-1)).toBe(number)
      }
    })

    it("says what default comes to for the downloads", async () => {
      type Filter = unknown[]
      const on = (category: string, { priority = -100, type = "A", enabled = "1", text = "A Show" }: { priority?: number | string; type?: string; enabled?: string; text?: string } = {}): Filter => [category, "", "", type, text, priority, enabled]
      const comes = async (section: string) => JSON.parse((await callApp(file, "sabnzbd", `/api?mode=get_config&section=${section}`)).text.split("\nA priority")[0]) as Fields[]
      const feed = async (cat: string, priority: number, ...filters: Filter[]) => {
        config.rss = [{ name: "Feed", cat, pp: "", script: "", priority, ...Object.fromEntries(filters.map((filter, at) => [`filter${at}`, filter])) }]
        const [read] = await comes("rss")
        return [read.priority, ...filters.map((_, at) => (read[`filter${at}`] as Filter)[5])].map((text) => String(text).replace("default, which comes to ", "= ").replace(", depending on the download", " (depends)").replace(", because of its filters", " (filters)"))
      }
      config.categories = [{ name: "*", priority: 0 }, { name: "tv", priority: -100 }, { name: "films", priority: 1 }, { name: "slow", priority: -1 }]
      const any = "= normal (0) or high (1) or low (-1) (depends)"
      expect((await comes("categories")).map(({ priority }) => priority)).toEqual(["normal (0)", "default, which comes to normal (0)", "high (1)", "low (-1)"])
      for (const [read, expected] of [
        [await feed("films", -1, on("films")), ["low (-1)", "= low (-1)"]],
        [await feed("tv", -100), ["= normal (0)"]],
        [await feed("tv", -100, on("")), ["= normal (0)", "= normal (0)"]],
        [await feed("tv", -100, on("slow")), ["= low (-1) (filters)", "= low (-1)"]],
        [await feed("tv", -100, on("Slow", { type: "S" }), on("")), ["= low (-1) or normal (0) (depends) (filters)", "= low (-1)", "= normal (0)"]],
        [await feed("tv", -100, on(""), on("slow", { enabled: "0" }), on("slow", { type: "R" })), ["= normal (0)", "= normal (0)", "= low (-1)", "= low (-1)"]],
        [await feed("tv", -100, on("", { priority: 2 })), ["= force (2) (filters)", "force (2)"]],
        [await feed("films", -100, on("gone"), on("*"), on("Default")), [`${any} (filters)`, any, "= high (1)", "= high (1)"]],
        [await feed("films", -1, on("gone")), ["low (-1)", "= low (-1)"]],
        [await feed("Films", -100, on("")), [any, any]],
        [await feed("*", -100, on("Films")), ["= high (1) (filters)", "= high (1)"]],
        // SABnzbd stops at the first filter that fits, so nothing gets past one that accepts everything.
        [await feed("tv", -100, on("", { text: "*" }), on("slow")), ["= normal (0)", "= normal (0)", "= low (-1)"]],
        [await feed("tv", -100, on("", { text: "re:.*" }), on("", { priority: 2 })), ["= normal (0)", "= normal (0)", "force (2)"]],
        [await feed("tv", -100, on("slow"), on("", { text: "*" })), ["= low (-1) or normal (0) (depends) (filters)", "= low (-1)", "= normal (0)"]],
        [await feed("tv", -100, on("", { text: "*", enabled: "0" }), on("slow")), ["= low (-1) (filters)", "= normal (0)", "= low (-1)"]],
        // A number it has no word for reads as it is.
        [await feed("tv", 7, on("")), ["7", "= normal (0)"]],
        // It saves None for a filter that was sent without a priority.
        [await feed("slow", -100, on("", { priority: "None" }), on("", { priority: "None", type: "R" })), ["= low (-1)", "= low (-1)", "= low (-1)"]],
      ] as const) expect(read).toEqual(expected)

      for (const priority of ["None", "default, which comes to low (-1)"]) {
        expect((await sab(`mode=set_config&section=rss&keyword=Feed&filter_action=update&index=1&filter_text=A Show&filter_type=A&enabled=1&cat=&priority=${priority}`)).ok).toBe(true)
        expect(changes().at(-2)!.get("priority")).toBe("-100")
        expect((config.rss as Fields[])[0].priority).toBe(-100)
      }

      // A filter's priority changes alone: not its other fields, another filter or the feed.
      await feed("tv", -100, on("slow", { priority: 2 }), on("", { priority: "None" }))
      expect((await sab("mode=set_config&section=rss&keyword=Feed&filter_action=update&index=0&priority=default")).answer.note).toBe("The feed's own priority is still default, as it was.")
      expect((await sab("mode=set_config&section=rss&keyword=Feed&filter_action=update&index=1&filter_text=Other")).ok).toBe(true)
      expect((config.rss as Fields[])[0]).toEqual({ name: "Feed", cat: "tv", pp: "", script: "", priority: -100, filter0: ["slow", "", "", "A", "A Show", "-100", "1"], filter1: ["", "", "", "A", "Other", "-100", "1"] })

      // SABnzbd judges the matches it lists by what the feed had at that moment.
      expect(judgedBy).toEqual({ cat: "tv", pp: "", script: "", priority: -100 })
      await sab("mode=set_config&section=rss&keyword=Feed&filter_action=add&index=2&filter_text=Third")
      expect((config.rss as Fields[])[0]).toMatchObject({ filter1: ["", "", "", "A", "Other", "-100", "1"], filter2: ["", "", "", "A", "Third", "-100", "1"] })
      await sab("mode=set_config&section=rss&keyword=New&create=1&uri=https://a.example/r&filter_action=update&index=0&filter_text=A Show")
      expect((config.rss as Fields[])[1]).toMatchObject({ name: "New", filter0: ["", "", "", "A", "A Show", "-100", "1"] })

      await feed("tv", -100, on("slow"))
      expect((await sab("mode=set_config&section=rss&keyword=Feed&priority=0")).answer).toMatchObject({ before: { priority: "default, which comes to low (-1), because of its filters" }, now: { priority: "normal (0)" } })
      expect((await sab("mode=set_config&section=rss&keyword=Feed&priority=default, which comes to low (-1) or normal (0), depending on the download, because of its filters")).answer).toMatchObject({ now: { priority: "default, which comes to low (-1), because of its filters" } })

      config.categories = [{ name: "*", priority: -100 }, { name: "films", priority: 1 }]
      expect((await comes("categories")).map(({ priority }) => priority)).toEqual(["default", "high (1)"])
      expect(await feed("", -100, on(""))).toEqual(["= no priority at all or high (1) (depends)", "= no priority at all or high (1) (depends)"])
      expect(await feed("films", -100, on(""))).toEqual(["= high (1)", "= high (1)"])
      delete (config as Partial<typeof config>).categories
      expect(await feed("films", -100)).toEqual(["default"])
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
      const changed = ["section=servers&keyword=Spare%20News&enable=0", "section=rss&keyword=Feed&keyword=priority&value=low", "section=categories&keyword=new&priority=low&create=1", "section=rss&keyword=Feed&index=0&filter_text=Other", "section=rss&filter_action=update&index=0&priority=low", "keyword=Feed&priority=low", "section=misc&keyword=bandwidth_perc&value=50", "section=misc&keyword=proxy&value="]
      for (const change of changed) expect(await sab(`mode=get_config&${change}`)).toMatchObject({ ok: false, text: expect.stringMatching(/^Nothing was changed: .*mode=set_config/u) })
      expect(changes()).toEqual([])
      expect((await sab("mode=get_config&section=servers&keyword=Other")).text).toMatch(/^There is no "Other"/u)
      expect((await sab("mode=get_config&section=indexers")).answer).toEqual([])
      for (const section of ["categories", "rss"]) expect((await callApp(file, "sabnzbd", `/api?mode=get_config&section=${section}`)).text).toMatch(/"priority": "default, which comes to normal \(0\)"[^]*normal \(0\), high \(1\)/u)
      for (const all of ["", "&category="]) {
        const { answer } = await sab(`mode=get_config${all}`)
        expect(Object.entries(answer)[0]).toEqual(["note", expect.stringContaining("compare by what default comes to")])
        expect([answer.config.rss[0].priority, ...answer.config.categories.map((entry: Fields) => entry.priority)]).toEqual(["default, which comes to normal (0)", "normal (0)", "default, which comes to normal (0)"])
        expect(answer.config.servers[0].priority).toBeNull()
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
