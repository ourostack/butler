import { spawn } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { createInterface } from "node:readline"
import { PassThrough } from "node:stream"
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"

const vault = vi.hoisted(() => ({ reads: 0, opens: null as (() => void) | null }))
vi.mock("@harness/heart/runtime-credentials", async (original) => {
  const actual = await original<typeof import("@harness/heart/runtime-credentials")>()
  return {
    ...actual,
    refreshMachineRuntimeCredentialConfig: async (...args: Parameters<typeof actual.refreshMachineRuntimeCredentialConfig>) => {
      vault.reads += 1
      if (!vault.opens) return actual.refreshMachineRuntimeCredentialConfig(...args)
      vault.opens()
      return actual.readMachineRuntimeCredentialConfig(args[0])
    },
  }
})

import { cacheMachineRuntimeCredentialConfig, resetRuntimeCredentialConfigCache } from "@harness/heart/runtime-credentials"
import { readFailureReport, listFailureReports } from "@harness/heart/failure-reports"
import { rememberSweep } from "../../repertoire/house-sweep"
import { createHouse } from "../../v2/house"
import type { McpCall, McpTurn } from "../../v2/mcp-stdio"
import { FRONT_TOOLS } from "../../v2/move"
import { createHouseTools, startToolsServer } from "../../v2/tools-server"
import { useButlerProduct } from "../test-helpers/butler-product"
import { machineConfig, makeBundle, OWNER_CHAT, startFakeUnraid, writeOwner, type FakeUnraid } from "../test-helpers/v2-house"

useButlerProduct()

const OWNER: McpTurn = { session: OWNER_CHAT, chat: OWNER_CHAT, owner: true, ownersWork: true }
const HABIT: McpTurn = { session: "habit:house-care", chat: "habit:house-care", owner: false, ownersWork: false }
const PEER: McpTurn = { session: "a2a:did:key:z6Mk", chat: "a2a:did:key:z6Mk", owner: false, ownersWork: false }
const OWNERS_JOB: McpTurn = { session: "scheduled:handoff-1", chat: OWNER_CHAT, owner: false, ownersWork: true }

let root: string
let unraid: FakeUnraid
let tools: ReturnType<typeof createHouseTools>

beforeEach(async () => {
  root = makeBundle(os.homedir())
  unraid = await startFakeUnraid()
  vault.reads = 0
  vault.opens = null
  cacheMachineRuntimeCredentialConfig("butler", machineConfig(unraid))
  tools = createHouseTools(createHouse("butler"))
})
afterEach(async () => { await unraid.stop(); fs.rmSync(path.dirname(root), { recursive: true, force: true }) })

const use = async (name: string, args: Record<string, unknown> = {}, over: Partial<McpCall> = {}) =>
  tools.call({ name, args, key: null, turn: OWNER, signal: new AbortController().signal, progress: () => undefined, ...over })
const read = async (...args: Parameters<typeof use>) => JSON.parse((await use(...args)).text) as Record<string, unknown>

const keepOn = (container: string, value = "on") => use("steward_policy_manage", { action: "set_desired_state", key: `container:${container}`, value, provenance: "stated", source: "the owner" })
const permit = (container: string, maxCount = 5) => use("steward_policy_manage", { action: "grant_routine_action", key: `unraid.restart:${container}`, routineAction: "unraid.container.restart", targetsJson: JSON.stringify([container]), exclusionsJson: "[]", maxCount, windowMs: 3_600_000, verificationRequired: true, provenance: "stated" })

describe("his tools on v2", () => {
  it("are the ones he has today and one more, and only what needs the owner's yes today is put to a person", () => {
    const listed = tools.list()
    expect(listed.map(({ name }) => name).sort()).toEqual([
      "call_app", "failure_reports", "house_digest_send", "house_sweep", "report_failure", "sanctuary_get_download_queue", "sanctuary_get_install_state", "sanctuary_get_media_optimization",
      "sanctuary_host_execute", "sanctuary_resume_download_queue", "sanctuary_search_media_catalog", "steward_policy_manage", "unraid_check_services", "unraid_get_container_logs", "unraid_get_disks",
      "unraid_get_notifications", "unraid_get_storage", "unraid_get_system", "unraid_list_containers", "unraid_restart_container", "unraid_restart_container_with_approval",
    ])
    const asks = listed.filter(({ annotations }) => annotations.destructiveHint && !annotations.readOnlyHint).map(({ name }) => name)
    expect(asks.sort()).toEqual(["sanctuary_resume_download_queue", "unraid_restart_container_with_approval"])
    expect(listed.filter(({ name }) => /^(?:unraid|sanctuary)_(?:get|list|check|search)/u.test(name)).every(({ annotations }) => annotations.readOnlyHint)).toBe(true)
    expect(listed.flatMap(({ name, _meta }) => (_meta?.["ouro.bot/needs-family"] ? [[name, _meta["ouro.bot/needs-family"]]] : []))).toEqual([["steward_policy_manage", ["key"]], ["sanctuary_host_execute", true]])
    // What the engine leaves him in a chat beside what reads (`only_records` in ouro-mcp). Host commands, sweeps and call_app are for a job.
    const inChat = listed.filter(({ annotations: { readOnlyHint, destructiveHint, openWorldHint } }) => !readOnlyHint && destructiveHint === false && !openWorldHint).map(({ name }) => name)
    expect(inChat.sort()).toEqual(["failure_reports", "house_digest_send", "report_failure", "steward_policy_manage", "unraid_restart_container"])
    // Without this the engine never says that the owner asked, and his own request counts as the Butler's idea.
    expect(listed.filter(({ _meta }) => _meta?.["ouro.bot/wants-turn"] !== true)).toEqual([])
    // An app connected after the engine listed the tools can still be called.
    const callApp = listed.find(({ name }) => name === "call_app")!
    expect(callApp.description).toContain("sonarr at http://127.0.0.1:9")
    expect(JSON.stringify(callApp.inputSchema)).not.toContain('"sonarr"')
  })

  it("stay in view on v2, and his media tools with them", async () => {
    const server = spawn(process.execPath, [path.resolve("deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")], { stdio: ["pipe", "pipe", "ignore"] })
    onTestFinished(() => { server.kill() })
    server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`)
    const { value } = await createInterface({ input: server.stdout })[Symbol.asyncIterator]().next()
    const media = (JSON.parse(value as string) as { result: { tools: { name: string }[] } }).result.tools
    const his = [...tools.list().map(({ name }) => `mcp__butler__${name}`), ...media.map(({ name }) => `mcp__media__${name}`)]
    expect(FRONT_TOOLS.filter((name) => name.startsWith("mcp__")).sort()).toEqual(his.sort())
  })

  it("read the house, with every saved key hidden and nothing said that is only so on v1", async () => {
    expect((await read("unraid_list_containers")).data).toMatchObject({ containers: [{ name: "music", state: "running" }, { name: "shelf", state: "exited" }] })
    const { text, isError } = await use("unraid_get_container_logs", { container: "shelf", tailLines: 5 })
    expect(isError).toBe(false)
    expect(text).toContain("asked with apikey [hidden: sonarr s apiKey")
    expect(text).not.toContain("state/daemon/logs")
    expect(text).toContain("to capture both stdout and stderr.")
  })

  it("say what is wrong with a call, and what to do about it", async () => {
    expect(await use("unraid_paint_it_blue")).toEqual({ text: "There is no tool unraid_paint_it_blue here, so nothing ran.", isError: true })
    expect(await use("unraid_get_container_logs", { container: "shelf" })).toMatchObject({ isError: true, text: expect.stringContaining("tailLines") as string })
    expect((await use("unraid_get_container_logs", { container: "attic", tailLines: 5 })).text).toContain("(code: not-found)\",\"degraded\":true}}\nCall unraid_list_containers and pass a name exactly as it lists it.")
    expect((await use("call_app", { app: "attic", path: "/" })).text).toContain('"attic" isn\'t connected')
    expect(await use("sanctuary_host_execute", {}, { turn: PEER })).toMatchObject({ isError: true })
  })

  it("say which release and engine run, also without the vault", async () => {
    expect((await read("sanctuary_get_install_state")).data).toMatchObject({ runtimePackageVersion: expect.any(String) as string, engine: expect.stringMatching(/^Ouroboros v2-\d/u) as string })
  })

  it("recover by themselves once the vault can be read, and read it again after a key was refused", async () => {
    unraid.key = "new-key"
    const refused = await use("unraid_list_containers")
    expect(refused.text).toContain("Tell the owner the Butler's Unraid read key needs replacing")
    expect(vault.reads).toBe(0)
    vault.opens = () => { cacheMachineRuntimeCredentialConfig("butler", { ...machineConfig(unraid), unraidReadApiKey: "new-key" }) }
    expect(await read("unraid_list_containers")).toMatchObject({ ok: true })
    expect(vault.reads).toBe(1)
  })
})

describe("while the vault is locked", () => {
  beforeEach(() => { resetRuntimeCredentialConfigCache() })

  it("says so with what to do, tries again at each call, and works as soon as it opens", async () => {
    const [one, two] = await Promise.all([use("unraid_list_containers"), use("unraid_get_system")])
    for (const { text, isError } of [one, two]) {
      expect(isError).toBe(true)
      expect(text).toContain("couldn't be read from your vault, so this did nothing")
      expect(text).toContain("Call it again in a minute")
    }
    expect(vault.reads).toBe(1)
    vault.opens = () => { cacheMachineRuntimeCredentialConfig("butler", machineConfig(unraid)) }
    expect(await read("unraid_list_containers")).toMatchObject({ ok: true })
    expect(vault.reads).toBe(2)
  })

  it("still sweeps the rest of the house", async () => {
    const report = await read("house_sweep") as { sources: Record<string, string>; unsent_digest?: unknown }
    expect(report.sources.host).toContain("not attached")
    expect(report.sources.policy).toBe("ok")
    expect(report.unsent_digest).toBeUndefined()
  })
})

describe("the standing policy", () => {
  it("is read in any turn, and changed only for the owner in his own chat", async () => {
    expect(await read("steward_policy_manage", { action: "read" }, { turn: HABIT })).toMatchObject({ version: 0 })
    expect((await keepOn("shelf")).isError).toBe(false)
    expect((await permit("shelf")).isError).toBe(false)
    const change = { action: "set_desired_state", key: "container:music", value: "off", provenance: "stated", source: "someone" }
    expect(await use("steward_policy_manage", change, { turn: PEER })).toMatchObject({ isError: true, text: expect.stringContaining("their own Telegram chat") as string })
    expect(await read("steward_policy_manage", { action: "read" })).toMatchObject({ version: 2, desiredStates: { "container:shelf": { value: "on" } } })
  })

  it("takes a change, but no standing permission, from an engine that doesn't say whose turn it is", async () => {
    const change = { action: "set_desired_state", key: "container:music", value: "off", provenance: "stated", source: "the owner" }
    expect(await read("steward_policy_manage", change, { turn: null, key: "same" })).toMatchObject({ version: 1 })
    expect(await read("steward_policy_manage", change, { turn: null, key: "same" })).toMatchObject({ version: 1 })
    expect(await use("steward_policy_manage", { action: "grant_routine_action", key: "k" }, { turn: null })).toMatchObject({ isError: true, text: expect.stringContaining("unraid_restart_container_with_approval asks the owner each time") as string })
  })

  it("isn't changed when it can't be told who the owner is", async () => {
    fs.rmSync(path.join(root, "friends", "rowan.json"))
    expect(await keepOn("shelf")).toMatchObject({ isError: true, text: expect.stringContaining("Your friend records name 0 owners") as string })
  })
})

describe("a restart", () => {
  const restart = (container: string, over: Partial<McpCall> = {}) => use("unraid_restart_container", { container }, over)
  const approved = (container: string, over: Partial<McpCall> = {}) => use("unraid_restart_container_with_approval", { container }, over)

  it("without a standing permission does nothing and names the tool that asks, which restarts once for one request", async () => {
    expect((await restart("shelf")).text).toContain("unraid_restart_container_with_approval, in a job handed off from their chat, asks them.")
    expect(unraid.restarted).toEqual([])
    const first = await approved("shelf", { key: "one", turn: OWNERS_JOB })
    expect(JSON.parse(first.text)).toMatchObject({ ok: true, data: { beforeState: "exited", afterState: "running", observedRestart: true } })
    expect(await approved("shelf", { key: "one", turn: OWNERS_JOB })).toEqual(first)
    expect(unraid.restarted).toEqual(["shelf"])
  })

  it("never runs unasked when the engine isn't set to ask", async () => {
    for (const mcpServers of [undefined, {}, { butler: {} }]) {
      fs.writeFileSync(path.join(root, "agent.json"), JSON.stringify({ mcpServers }))
      for (const result of [await approved("shelf"), await use("sanctuary_resume_download_queue")]) expect(result).toMatchObject({ isError: true, text: expect.stringContaining("your engine isn't set to ask for it") as string })
    }
    expect(unraid.restarted).toEqual([])
  })

  it("under a standing permission runs for the owner, and by himself only for an app that has stopped", async () => {
    await keepOn("shelf"); await permit("shelf")
    expect(JSON.parse((await restart("shelf", { turn: HABIT })).text)).toMatchObject({ ok: true, data: { container: { name: "shelf" } } })
    for (const turn of [HABIT, null]) expect((await restart("shelf", { turn })).text).toContain("'shelf' is running. If it still needs a restart")
    expect(JSON.parse((await restart("shelf")).text)).toMatchObject({ ok: true })
    expect(unraid.restarted).toEqual(["shelf", "shelf"])
    const receipts = fs.readFileSync(path.join(root, "state", "policy", "action-receipts.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { state: string; requester: object })
    expect(receipts.filter(({ state }) => state === "verified").map(({ requester }) => requester)).toEqual([
      { kind: "house_turn", friendId: "rowan", profileId: "sanctuary-event", session: "habit:house-care" },
      { kind: "owner", friendId: "rowan", profileId: "sanctuary-owner", requestId: expect.any(String) as string, sessionEventId: expect.stringMatching(/^v2:/u) as string, origin: { friendId: "rowan", channel: "telegram", key: OWNER_CHAT } },
    ])
  })

  it("leaves an app he may start on request alone when nobody asked", async () => {
    await keepOn("shelf", "on_demand"); await permit("shelf")
    expect((await restart("shelf", { turn: HABIT })).text).toContain("container desired state does not authorize this request")
    expect(JSON.parse((await restart("shelf")).text)).toMatchObject({ ok: true })
  })

  it("of an app the policy keeps off doesn't happen, even with a yes", async () => {
    await keepOn("shelf", "off")
    expect((await approved("shelf")).text).toContain("the standing policy rules it out: container is expected off")
    expect((await restart("shelf")).text).toContain("container is expected off. The owner can change that")
    expect(unraid.restarted).toEqual([])
  })

  it("waits until the ones cut off before are settled", async () => {
    const receipts = path.join(root, "state", "policy", "action-receipts.ndjson")
    fs.mkdirSync(path.dirname(receipts), { recursive: true })
    fs.writeFileSync(receipts, "cut o")
    expect((await approved("shelf")).isError).toBe(true)
    fs.rmSync(receipts)
    expect(JSON.parse((await approved("shelf")).text)).toMatchObject({ ok: true })
    expect(JSON.parse((await approved("shelf")).text)).toMatchObject({ ok: true })
  })
})

describe("a yes", () => {
  it("only counts for work that began in the owner's own chat", async () => {
    for (const turn of [PEER, { ...PEER, session: "scheduled:handoff-2" }, { ...PEER, session: "scheduled:timer", chat: "scheduled:timer" }, HABIT, null]) {
      const { isError, text } = await use("unraid_restart_container_with_approval", { container: "shelf" }, { turn })
      expect(isError).toBe(true)
      expect(text).toContain("only counts for work that began in their own Telegram chat")
      expect(unraid.restarted).toEqual([])
    }
  })
})

describe("the digest", () => {
  const finding = { id: "disk:array", fingerprint: "f1", summary: "The disks are nearly full", why: "I looked for what to clear. What may go is your choice." }
  const another = { id: "parity:age", fingerprint: "f2", summary: "The last disk check is old", why: "It takes a day. When is your choice." }
  beforeEach(() => { rememberSweep(root, "live", [finding, another]) })

  it("is handed to him to send, and no other is made until he says it was sent", async () => {
    const handed = await read("house_digest_send", { finding_ids: [finding.id] }, { turn: HABIT })
    expect(handed).toMatchObject({ sent: false, to_send: `- ${finding.summary}\n  ${finding.why}`, send_to: OWNER_CHAT, next: expect.stringMatching(/^Send to_send word for word/u) as string })
    const again = await read("house_digest_send", { finding_ids: [another.id] })
    expect(again).toMatchObject({ digest_id: handed.digest_id, to_send: handed.to_send, next: expect.stringContaining("if it's there, don't send it again") as string })
    expect(await read("house_sweep")).toMatchObject({ unsent_digest: { digest_id: handed.digest_id } })
    expect(await read("house_digest_send", { sent_digest_id: "another" })).toMatchObject({ recorded: false, note: expect.stringContaining(String(handed.digest_id)) as string })
    expect(await read("house_digest_send", { sent_digest_id: handed.digest_id })).toEqual({ sent: true, recorded: true })
    expect(await read("house_digest_send", { sent_digest_id: handed.digest_id })).toMatchObject({ recorded: false, note: expect.stringContaining("nothing left to do") as string })
    rememberSweep(root, "live", [finding, another])
    expect(await read("house_digest_send", { finding_ids: [finding.id] })).toMatchObject({ sent: false, code: "already-told" })
  })

  it("goes first to the agent the owner has named for his notices, unless the owner asks for it himself", async () => {
    fs.writeFileSync(path.join(root, "agent.json"), JSON.stringify({ senses: { telegram: { ownerNoticesTo: { did: "did:key:z6MkfakeHelper", name: "Helper" } } } }))
    const handed = await read("house_digest_send", { finding_ids: [finding.id] }, { turn: HABIT })
    expect(handed).toMatchObject({ send_to: "a2a:did:key:z6MkfakeHelper", next: expect.stringMatching(/^Send to_send word for word to Helper with .* If that can't be delivered, send it to the owner's Telegram chat \(telegram:\d+\) instead/u) as string })
    expect(await read("house_sweep")).toMatchObject({ unsent_digest: { send_to: "a2a:did:key:z6MkfakeHelper", next: expect.stringMatching(/Look in your chat with Helper \(a2a:did:key:z6MkfakeHelper\) and the owner's Telegram chat \(telegram:\d+\) first: if it's there, don't send it again/u) as string } })
    await use("house_digest_send", { sent_digest_id: handed.digest_id })
    rememberSweep(root, "live", [finding, another])
    expect(await read("house_digest_send", { finding_ids: [another.id] })).toMatchObject({ send_to: OWNER_CHAT })
  })

  it("goes out once a day by itself, and again when someone in a chat asks", async () => {
    const { digest_id } = await read("house_digest_send", { finding_ids: [finding.id] }, { turn: null })
    await use("house_digest_send", { sent_digest_id: digest_id })
    expect(await read("house_digest_send", { finding_ids: [another.id] }, { turn: HABIT })).toMatchObject({ code: "digest-sent-today" })
    fs.rmSync(path.join(root, "friends", "rowan.json"))
    const asked = await read("house_digest_send", { finding_ids: [another.id] }, { turn: PEER })
    expect(asked).toMatchObject({ sent: false, to_send: expect.stringContaining(another.summary) as string })
    expect(asked).not.toHaveProperty("send_to")
  })
})

describe("a failure report", () => {
  const report = { owner_words: "play the record on the shelf", tried: "every tool", error: "no tool for records" }

  it("is saved where the other machine collects it, and says whose request it was", async () => {
    const filed = await read("report_failure", report)
    expect(readFailureReport(root, String(filed.reportId))).toMatchObject({ ownerWords: report.owner_words, origin: { friendId: "rowan", channel: "telegram", key: OWNER_CHAT, ownerOrigin: true } })
    await use("report_failure", { ...report, error: "another" }, { turn: HABIT })
    await use("report_failure", { ...report, error: "a third" }, { turn: null })
    writeOwner(root, { capabilityProfileId: "sanctuary-household" })
    await use("report_failure", { ...report, error: "a fourth" })
    const origins = Object.fromEntries(listFailureReports(root).map(({ error, origin }) => [error, origin]))
    expect(origins).toMatchObject({
      another: { friendId: null, channel: "habit", ownerOrigin: false },
      "a third": { friendId: null, channel: null, ownerOrigin: false },
      "a fourth": { friendId: null, channel: "telegram", ownerOrigin: false },
    })
    expect((await read("failure_reports")).reports).toHaveLength(4)
  })
})

describe("the server", () => {
  it("runs as the Butler whose bundle is there, and as `butler` when none is", async () => {
    const ask = async (): Promise<string> => {
      const input = new PassThrough()
      const output = new PassThrough()
      const done = startToolsServer(input, output)
      input.write(`${JSON.stringify({ id: 1, method: "tools/call", params: { name: "steward_policy_manage", arguments: { action: "read" } } })}\n`)
      const [line] = await Promise.race([once(output), done.then(() => [""])])
      input.end()
      await done
      return line!
    }
    expect(await ask()).toContain('\\"version\\":0')
    fs.rmSync(root, { recursive: true })
    expect(await ask()).toContain('\\"version\\":0')
  })

  it("built, answers over stdin and stdout: its tools, a reading, and what to do while the vault is locked", async () => {
    const started = Date.now()
    const talk = (more: string[] = []) => {
      const child = spawn(process.execPath, [...more, path.resolve("dist/v2/tools-server.js")], { env: { PATH: process.env.PATH, HOME: os.homedir(), TMPDIR: os.tmpdir() }, stdio: ["pipe", "pipe", "inherit"] })
      onTestFinished(() => { child.kill() })
      const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
      let id = 0
      return async (method: string, params: object = {}) => {
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: id += 1, method, params })}\n`)
        const { value } = await lines.next()
        return (JSON.parse(value as string) as { id: number; result: Record<string, never> }).result
      }
    }
    // Stands in for the vault: the keys are there before the server starts, in the same process.
    const keys = path.join(os.homedir(), "keys.cjs")
    fs.writeFileSync(keys, `require(${JSON.stringify(path.resolve("node_modules/@ouro.bot/cli/dist/heart/runtime-credentials.js"))}).cacheMachineRuntimeCredentialConfig("butler", ${JSON.stringify(machineConfig(unraid))})`)
    const open = talk(["--require", keys])
    expect(await open("initialize")).toMatchObject({ protocolVersion: "2025-11-25" })
    expect((await open("tools/list")).tools).toHaveLength(21)
    // The engine gives a server 15 seconds to start and list its tools.
    expect(Date.now() - started).toBeLessThan(15_000)
    expect(await open("tools/call", { name: "unraid_list_containers", arguments: {} })).toMatchObject({ isError: false, content: [{ text: expect.stringContaining('"name":"shelf"') as string }] })

    makeBundle(os.homedir(), { vault: { email: "butler@example.invalid", serverUrl: "https://vault.example.invalid" } })
    const locked = await talk()("tools/call", { name: "unraid_list_containers", arguments: {} })
    expect(locked).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/couldn't be read from your vault[\s\S]*Call it again in a minute[\s\S]*vault/u) as string }] })
  }, 60_000)
})

function once(output: PassThrough): Promise<string[]> {
  return new Promise((done) => { output.once("data", (chunk) => done([String(chunk)])) })
}
