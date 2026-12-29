import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest"
import type { ProductRelationshipRole, ProductToolSelectionInput } from "@harness/heart/product/types"
import { product, selectButlerTools } from "../../products/butler"
import { withApps } from "../../products/butler-apps"
import { withSharedFolders } from "../../products/butler-shared-folders"
import { houseCareToolDefinitions } from "../../repertoire/tools-house-care"
import { stewardPolicyToolDefinition } from "../../repertoire/tools-steward-policy"
import { unraidToolDefinitions } from "../../repertoire/tools-unraid"
import type { ToolDefinition } from "@harness/repertoire/tools"
import { rootHostToolDefinition } from "../../repertoire/tools-sanctuary-host"
import * as identity from "@harness/heart/identity"

/** The Butler's tools (J3) and status (J7), as its product registers them. */
function input(overrides: Partial<ProductToolSelectionInput>): ProductToolSelectionInput {
  return {
    channel: "inner", relationshipScoped: false, providerCapabilities: new Set(["approval-continuation"]),
    context: { agentName: "butler" },
    core: [], mcp: [],
    ...overrides,
  }
}

afterEach(() => { vi.restoreAllMocks() })

describe("the Butler's tools", () => {
  it("are the house's own, and scope remote and relationship turns", () => {
    expect(product.tools!.definitions).toEqual([rootHostToolDefinition, ...unraidToolDefinitions, stewardPolicyToolDefinition, ...houseCareToolDefinitions])
    expect(rootHostToolDefinition.authorize).toEqual(expect.any(Function))
    expect(product.tools!.relationshipScoped).toBe(true)
    expect(product.tools!.select).toBe(selectButlerTools)
  })

  it("load without core's tool registry, as every process on the image loads the product", async () => {
    vi.resetModules()
    vi.doMock("@harness/repertoire/tools-base", () => { throw new Error("the product loaded core's whole tool registry") })
    onTestFinished(() => { vi.doUnmock("@harness/repertoire/tools-base"); vi.resetModules() })
    expect((await import("../../products/butler")).product.id).toBe("butler")
  })

  it("give the Butler's own unscoped private turns house care, and no other unscoped turn", () => {
    expect(selectButlerTools(input({}))).toEqual(houseCareToolDefinitions)
    expect(selectButlerTools(input({ channel: "cli" }))).toEqual([])
    expect(selectButlerTools(input({ channel: undefined }))).toEqual([])
  })

  it("give each relationship the house's tools and the core and MCP tools its role may use", () => {
    const named = (name: string, mcpBinding?: unknown) => ({ tool: { function: { name } }, mcpBinding }) as unknown as ToolDefinition
    const core = [named("query_active_work"), named("shell"), named("bundle_push"), named("stripe_create_card")]
    const mcp = [named("media_queue", { server: "media", source: "builtin" }), named("media_fake", { server: "media", source: "agent" }), named("notes_read", { server: "notes", source: "builtin" })]
    const menu = (role: ProductRelationshipRole) => selectButlerTools(input({
      channel: "a2a", relationshipScoped: true, core, mcp, context: { agentName: "butler", relationshipAuthorization: { profileId: product.relationships![role], advertisedToolNames: [] } },
    })).map((definition) => definition.tool.function.name)
    const house = [...unraidToolDefinitions, stewardPolicyToolDefinition].map((definition) => definition.tool.function.name)
    const care = ["house_sweep", "house_digest_send"]
    expect(menu("owner")).toEqual(["query_active_work", "shell", ...house, ...care, "bundle_push", "media_queue", "media_fake", "notes_read"])
    expect(menu("agentPeer")).toEqual(["query_active_work", "shell", ...house, ...care, "media_queue", "media_fake", "notes_read"])
    expect(menu("household")).toEqual(["query_active_work", ...house, "media_queue"])
    expect(menu("event")).toEqual(["query_active_work", ...house])
  })

  it("say in his shell's description which of the owner's folders it reads, on every turn that has a shell", () => {
    const shell = { tool: { type: "function", function: { name: "shell", description: "Run a command." } }, handler: vi.fn() } as unknown as ToolDefinition
    const words = (definitions: readonly ToolDefinition[]) => definitions.filter((definition) => definition.tool.function.name === "shell").map((definition) => definition.tool.function.description)
    const relationship = (role: ProductRelationshipRole) => input({ channel: "telegram", relationshipScoped: true, core: [shell], context: { agentName: "butler", relationshipAuthorization: { profileId: product.relationships![role], advertisedToolNames: [] } } })
    for (const turn of [input({ core: [shell] }), input({ channel: "cli", core: [shell] }), relationship("owner"), relationship("agentPeer")]) {
      expect(words(selectButlerTools(turn))).toEqual([expect.stringMatching(/^Run a command\. .*share[sd] .*with you/u)])
    }
    expect(words(selectButlerTools(relationship("household")))).toEqual([])
    const media = fs.mkdtempSync(path.join(os.tmpdir(), "butler-media-"))
    onTestFinished(() => { fs.rmSync(media, { recursive: true, force: true }) })
    const none = "Run a command. None of the server's film or TV folders is shared with you. The owner can choose them in Unraid: Docker, ouro-butler, Edit."
    expect(words([withSharedFolders(shell, media)])).toEqual([none])
    expect(words([withSharedFolders(shell, path.join(media, "missing"))])).toEqual([none])
    fs.mkdirSync(path.join(media, "tv")); fs.mkdirSync(path.join(media, "films")); fs.writeFileSync(path.join(media, "note"), "")
    expect(words([withSharedFolders(shell, media)])).toEqual(["Run a command. The owner shares these folders with you, to read: /media/films, /media/tv. ffprobe shows a video's audio and subtitle tracks."])
    fs.chmodSync(path.join(media, "tv"), 0)
    expect(words([withSharedFolders(shell, media)])).toEqual(["Run a command. The owner shares these folders with you, to read: /media/films. ffprobe shows a video's audio and subtitle tracks. The owner shares these, but their permissions on the server don't let you open them: /media/tv."])
    expect(withSharedFolders(shell, media).handler).toBe(shell.handler)
  })

  it("say in his shell's description that it reaches the server's apps and which are connected, and never a key", () => {
    const shell = { tool: { type: "function", function: { name: "shell", description: "Run a command." } }, handler: vi.fn() } as unknown as ToolDefinition
    const agentRoot = fs.mkdtempSync(path.join(os.tmpdir(), "butler-apps-"))
    onTestFinished(() => { fs.rmSync(agentRoot, { recursive: true, force: true }) })
    const file = path.join(agentRoot, "mcp/media-credentials.json")
    const words = () => withApps(shell, file).tool.function.description
    const none = "Run a command. The server's apps answer this shell. Before you say you can't see or change something in an app, or that a tool for it is missing, ask that app's own web API with curl. Find its paths in its own API docs or web page instead of guessing. A blank or refused reply is a failed call, never an answer. Unmanic needs no key. Its API is http://127.0.0.1:8888/unmanic/api/v2: GET /settings/libraries lists its libraries, and POST /settings/library/read with {\"id\":<library id>} gives the plugins each one runs, which are what it does to those files. http://127.0.0.1:8888/unmanic/swagger/swagger.json describes the rest; it's long, so list its paths first. Another app on this server is usually at http://127.0.0.1 and its port. Where a tool of yours does the job, use that tool."
    expect(words()).toBe(none)
    fs.mkdirSync(path.dirname(file))
    for (const broken of ["{", "null", '{"sonarr":null,"radarr":{"apiKey":"hush"},"deluge":{"url":""}}']) {
      fs.writeFileSync(file, broken)
      expect(words()).toBe(none)
    }
    fs.writeFileSync(file, JSON.stringify({ unmanic: { url: "http://media.lan:8888/" }, sonarr: { url: "http://owner:hush@127.0.0.1:8989/tv?apikey=hush", apiKey: "hush" }, deluge: { url: "http://127.0.0.1:8112", password: "hush" }, sabnzbd: { url: "http://media.lan:8090/", apiKey: "hush" } }))
    expect(words()).toContain(` The owner connected deluge at http://127.0.0.1:8112, sabnzbd at http://media.lan:8090/, sonarr at http://127.0.0.1:8989/tv. ${file} has the apiKey (or password) of each. Never print`)
    expect(words()).toContain(" SABnzbd's API is http://media.lan:8090/api: mode=get_config&section=misc&keyword=<name>&output=json reads a setting, and mode=set_config with &value=<new> added changes it. Without a keyword it answers with that whole section, and without a section with all of them. ")
    expect(words()).toContain("mode=get_config&section=servers&keyword=<server name>&output=json")
    expect(words()).toContain("mode=set_config&section=servers&keyword=<server name>&connections=4&quota=<its quota now>")
    expect(words()).toContain("Send &quota= with every change to a server, exactly as you read it and empty if it has none, or SABnzbd restarts that server's quota count. Only when they ask for a new quota, send that one instead")
    expect(words()).toContain("Other named sections such as categories use the same pattern, without the quota: &<field>=<new>.")
    expect(words()).toContain("confirm the exact existing name (its name field, not displayname)")
    expect(words()).toContain("URL-encode names and values.")
    expect(words()).toContain("Before any change, read the value and tell them what it was, so it can be put back exactly. Never do that with a key or password: say you can't show it or put it back. After any change, read the setting back")
    expect(words()).toContain("Responses can contain keys or passwords: print only names or the requested non-secret field.")
    expect(words()).toContain("Its API is http://media.lan:8888/unmanic/api/v2: ")
    const example = words().slice(words().indexOf("KEY="), words().indexOf(" SABnzbd's API"))
    expect(spawnSync("bash", ["-c", `${example}; printf %s "$KEY"`], { encoding: "utf8" }).stdout).toBe("hush")
    expect(words()).not.toContain("hush")
    expect(withApps(shell, file).handler).toBe(shell.handler)
    vi.spyOn(identity, "getAgentRoot").mockReturnValue(agentRoot)
    const relationship = input({ channel: "telegram", relationshipScoped: true, core: [shell], context: { agentName: "butler", relationshipAuthorization: { profileId: product.relationships!.owner, advertisedToolNames: [] } } })
    for (const turn of [input({ core: [shell] }), relationship]) {
      expect(selectButlerTools(turn).find((definition) => definition.tool.function.name === "shell")?.tool.function.description).toContain("The owner connected deluge at ")
    }
  })

  it("name every saved key and password for the harness to hide, and hold output back when the file can't be read", () => {
    const agentRoot = fs.mkdtempSync(path.join(os.tmpdir(), "butler-keys-"))
    onTestFinished(() => { fs.rmSync(agentRoot, { recursive: true, force: true }) })
    const file = path.join(agentRoot, "mcp/media-credentials.json")
    const named = () => product.tools!.hiddenValues!({ agentName: "butler", agentRoot })
    expect(named()).toEqual([])
    fs.mkdirSync(path.dirname(file))
    fs.writeFileSync(file, "null")
    expect(named()).toEqual([])
    fs.writeFileSync(file, JSON.stringify({
      unmanic: { url: "http://media.lan:8888/" }, radarr: null, lidarr: { url: "not an address", apiKey: "" },
      sonarr: { url: "http://owner:h%40sh&+%@127.0.0.1:8989/tv?apikey=quiet&page=2", apiKey: "3f9a0c77" }, deluge: { url: "http://127.0.0.1:8112", password: "hush" },
    }))
    expect(named()).toEqual([
      { name: "sonarr's apiKey", value: "3f9a0c77" }, { name: "the password in sonarr's url", value: "h@sh&+%" }, { name: "the apikey in sonarr's url", value: "quiet" },
      { name: "deluge's password", value: "hush" },
    ])
    fs.writeFileSync(file, "{")
    expect(named).toThrow()
  })

  it("offer the root-host tool in Telegram only to a turn bound to the owner's verified request", () => {
    // By name: the selector offers a frozen copy of the definition, never the definition itself.
    expect(selectButlerTools(input({ channel: "telegram", relationshipScoped: true })).map((definition) => definition.tool.function.name)).not.toContain(rootHostToolDefinition.tool.function.name)
  })

  it("add the Butler's operational status to query_active_work", async () => {
    const agentRoot = fs.mkdtempSync(path.join(os.tmpdir(), "butler-status-"))
    try {
      vi.spyOn(identity, "getAgentRoot").mockReturnValue(agentRoot)
      const text = await product.status!.activeWorkSections({ agentName: "butler", section: "awaits", offset: 0, limit: 10 })
      expect(text).toBe("## butler operational visibility\n- pending awaits: 0")
    } finally {
      fs.rmSync(agentRoot, { recursive: true, force: true })
    }
  })
})
