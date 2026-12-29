// The tool loop belongs to Ouroboros, whose own suite tests it. Add a test here only for how the loop treats the Butler's own tools.
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions"

function defaultReadFileSync(filePath: any, _encoding?: any): string {
  const target = String(filePath)
  if (target.endsWith("SOUL.md")) return "mock soul"
  if (target.endsWith("IDENTITY.md")) return "mock identity"
  if (target.endsWith("LORE.md")) return "mock lore"
  if (target.endsWith("FRIENDS.md")) return "mock friends"
  if (target.endsWith("package.json")) return JSON.stringify({ name: "other" })
  return ""
}

vi.mock("fs", () => ({
  existsSync: vi.fn(),
  readFileSync: vi.fn(defaultReadFileSync),
  writeFileSync: vi.fn(),
  readdirSync: vi.fn(),
  mkdirSync: vi.fn(),
}))

vi.mock("child_process", () => ({
  exec: vi.fn(),
  spawnSync: vi.fn(),
  spawn: vi.fn(),
}))

// Hard-mock the daemon socket client so this test never connects to the real
// /tmp/ouroboros-daemon.sock. Tests that don't mock this leak inner.wake commands
// for the literal "testagent" name into whatever real daemon happens to be running.
vi.mock("@harness/heart/daemon/socket-client", () => ({
  DEFAULT_DAEMON_SOCKET_PATH: "/tmp/ouroboros-test-mock.sock",
  sendDaemonCommand: vi.fn().mockResolvedValue({ ok: true }),
  checkDaemonSocketAlive: vi.fn().mockResolvedValue(false),
  requestInnerWake: vi.fn().mockResolvedValue(null),
}))

vi.mock("@harness/repertoire/skills", () => ({
  listSkills: vi.fn(),
  loadSkill: vi.fn(),
}))

vi.mock("@harness/heart/identity", () => ({
  loadAgentConfig: vi.fn(() => ({
    name: "testagent",
    humanFacing: { provider: "minimax", model: "minimax-text-01" },
    agentFacing: { provider: "minimax", model: "minimax-text-01" },
  })),
  DEFAULT_AGENT_CONTEXT: {
    maxTokens: 80000,
    contextMargin: 20,
  },
  getAgentName: vi.fn(() => "testagent"),
  getAgentRoot: vi.fn(() => "/mock/repo/testagent"),
  getRepoRoot: vi.fn(() => "/mock/repo"),
  resetIdentity: vi.fn(),
}))

const mockCreate = vi.fn()
const mockResponsesCreate = vi.fn()
vi.mock("openai", () => {
  class MockOpenAI {
    chat = {
      completions: {
        create: mockCreate,
      },
    }
    responses = {
      create: mockResponsesCreate,
    }
    constructor(_opts?: any) {}
  }
  return {
    default: MockOpenAI,
    AzureOpenAI: MockOpenAI,
  }
})

vi.mock("@anthropic-ai/sdk", () => {
  class MockAnthropic {
    messages = { create: vi.fn() }
    constructor(_opts?: any) {}
  }
  return { default: MockAnthropic }
})

const mockInjectNoteSearchContext = vi.fn().mockResolvedValue(undefined)
vi.mock("@harness/mind/note-search", () => ({
  injectNoteSearchContext: (...args: any[]) => mockInjectNoteSearchContext(...args),
}))

import * as fs from "fs"
import * as identity from "@harness/heart/identity"
import type { ChannelCallbacks } from "@harness/heart/core"
import { loadButlerProductNow } from "../test-helpers/butler-product"

async function setupMinimax() {
  vi.mocked(identity.loadAgentConfig).mockReturnValue({
    name: "testagent",
    humanFacing: { provider: "minimax", model: "minimax-text-01" },
    agentFacing: { provider: "minimax", model: "minimax-text-01" },
  })
  const config = await import("@harness/heart/config")
  config.resetConfigCache()
  config.patchRuntimeConfig({ providers: { minimax: { apiKey: "test-key", model: "test-model" } } })
}

function makeStream(chunks: any[]) {
  return {
    [Symbol.asyncIterator]: async function* () {
      for (const chunk of chunks) {
        yield chunk
      }
    },
  }
}

function makeChunk(content?: string, toolCalls?: any[]) {
  const delta: any = {}
  if (content !== undefined) delta.content = content
  if (toolCalls !== undefined) delta.tool_calls = toolCalls
  return { choices: [{ delta }] }
}

function makeCallbacks(overrides: Partial<ChannelCallbacks> = {}): ChannelCallbacks {
  return {
    onModelStart: vi.fn(),
    onModelStreamStart: vi.fn(),
    onTextChunk: vi.fn(),
    onReasoningChunk: vi.fn(),
    onToolStart: vi.fn(),
    onToolEnd: vi.fn(),
    onError: vi.fn(),
    onClearText: vi.fn(),
    ...overrides,
  }
}

// A refused tool call is something the agent did: it stays in the history, with its answer.
function expectRefusalKept(messages: unknown[], callId: string, fragment: string): void {
  const history = messages as ChatCompletionMessageParam[]
  expect(history.some((message) => message.role === "assistant" && message.tool_calls?.some((call) => call.id === callId))).toBe(true)
  expect(history.filter((message) => message.role === "tool" && message.tool_call_id === callId).map((message) => message.content).join("\n")).toContain(fragment)
}

/** The Butler's tools go only to the Butler's agents, so its turns run as one, with that agent's own credentials. */
async function giveButlerCredentials(): Promise<void> {
  const credentials = await import("@harness/heart/provider-credentials")
  credentials.cacheProviderCredentialRecords("sanctuary", [credentials.createProviderCredentialRecord({
    provider: "minimax", credentials: { apiKey: "sanctuary-test-key" }, config: {}, provenance: { source: "auth" },
  })])
}

describe("relationship-scoped canonical option boundaries", () => {
  beforeEach(async () => {
    vi.resetModules()
    await loadButlerProductNow()
    vi.mocked(fs.readFileSync).mockImplementation(defaultReadFileSync)
    mockCreate.mockReset()
    mockResponsesCreate.mockReset()
    await setupMinimax()
    await giveButlerCredentials()
  })

  function call(name: string, args: Record<string, unknown>) {
    return makeStream([makeChunk(undefined, [{
      index: 0, id: `selection-${name}`, function: { name, arguments: JSON.stringify(args) },
    }])])
  }

  function context() {
    return {
      signin: async () => undefined,
      agentName: "sanctuary",
      agentRoot: "/mock/repo/sanctuary",
      relationshipAuthorization: {
        profileId: "sanctuary-household",
        authorizedContextScopes: [],
        advertisedToolNames: ["unraid_get_system", "settle", "speak", "read_file"],
        authorizeTool: vi.fn(async () => ({ allowed: true as const, receiptId: "current-relationship" })),
      },
    }
  }

  it.each([true, false, undefined, "true"])("dispatches schema-validated shell background=%j without boolean coercion", async (background) => {
    const childProcess = await import("child_process")
    const actualChildProcess = await vi.importActual<typeof import("child_process")>("child_process")
    const shellSessions = await import("@harness/repertoire/shell-sessions")
    const { runAgent } = await import("@harness/heart/core")
    vi.mocked(childProcess.spawn).mockReset().mockImplementation(actualChildProcess.spawn)
    vi.mocked(childProcess.exec).mockReset().mockImplementation(actualChildProcess.exec)
    const owner = { agentName: "sanctuary", agentRoot: "/tmp" }
    const command = `exec ${JSON.stringify(process.execPath)} -e ${JSON.stringify("process.stdin.resume(); process.stdout.write('owned-ready')")}`
    const live = { ...context(), agentRoot: "/tmp" }
    live.relationshipAuthorization.profileId = "sanctuary-owner"
    live.relationshipAuthorization.advertisedToolNames = ["shell", "settle"]
    mockCreate
      .mockReturnValueOnce(call("shell", { command, ...(background === undefined ? {} : { background }) }))
      .mockReturnValueOnce(call("settle", { answer: "finished" }))
    try {
      const messages: ChatCompletionMessageParam[] = [{ role: "user", content: "run the bounded local shell fixture" }]
      await runAgent(messages, makeCallbacks(), "telegram", undefined, {
        toolContext: live,
      })
      expect(childProcess.spawn).toHaveBeenCalledTimes(background === true ? 1 : 0)
      expect(childProcess.exec).toHaveBeenCalledTimes(background === false || background === undefined ? 1 : 0)
      if (background === false || background === undefined) {
        expect(messages).toContainEqual(expect.objectContaining({ role: "tool", content: "owned-ready" }))
      }
      if (background === true) {
        await vi.waitFor(() => expect(shellSessions.listShellSessions(owner)).toHaveLength(1))
        const [session] = shellSessions.listShellSessions(owner)
        await vi.waitFor(() => expect(shellSessions.tailShellSession(session.id, owner)).toContain("owned-ready"))
        expect(session.status).toBe("running")
      }
    } finally {
      const child = vi.mocked(childProcess.spawn).mock.results[0]?.value
      const closed = child ? new Promise<void>((resolve) => child.once("close", () => resolve())) : Promise.resolve()
      shellSessions.resetShellSessions()
      await closed
    }
  })

  it.each(["extra", "description", "parameters", "duplicate", "engine", "mixed"] as const)(
    "rejects a relationship %s override before provider execution",
    async (change) => {
      const { resolveToolDefinition, settleTool } = await import("@harness/repertoire/tools")
      const canonical = resolveToolDefinition("unraid_get_system")!.tool
      const changed = structuredClone(canonical)
      if (change === "description") changed.function.description = "Changed meaning"
      if (change === "parameters") changed.function.parameters = { type: "object", properties: { injected: { type: "string" } } }
      const forgedEngine = structuredClone(settleTool)
      forgedEngine.function.description = "Not the canonical engine"
      const extra = resolveToolDefinition("read_file")!.tool
      const tools = change === "extra" ? [extra]
        : change === "duplicate" ? [canonical, canonical]
        : change === "engine" ? [forgedEngine]
        : change === "mixed" ? [canonical, extra]
        : [changed]
      mockCreate.mockReturnValueOnce(call("settle", { answer: "no effects", intent: "complete" }))
      const custom = vi.fn(async () => "must not run")
      const { runAgent } = await import("@harness/heart/core")
      let failure: unknown
      try {
        const result = await runAgent([{ role: "user", content: "read status" }], makeCallbacks(), "telegram", undefined, {
          tools, execTool: custom, toolContext: context(),
        })
        failure = result.error
      } catch (error) {
        failure = error
      }

      expect(String(failure)).toMatch(/canonical|selection|duplicate|collision/)
      expect(mockCreate).not.toHaveBeenCalled()
      expect(custom).not.toHaveBeenCalled()
    },
  )

  it.each([true, false])("keeps exact ordinary reductions and genuine engine helpers (empty=%s)", async (empty) => {
    const { resolveToolDefinition } = await import("@harness/repertoire/tools")
    const canonical = resolveToolDefinition("unraid_get_system")!.tool
    mockCreate.mockReturnValueOnce(call("settle", { answer: "no effects", intent: "complete" }))
    const { runAgent } = await import("@harness/heart/core")
    await runAgent([{ role: "user", content: "read status" }], makeCallbacks(), "telegram", undefined, {
      tools: empty ? [] : [structuredClone(canonical)], toolContext: context(),
    })
    const names = mockCreate.mock.calls[0][0].tools.map((tool: { function: { name: string } }) => tool.function.name)
    expect(names).toContain("settle")
    expect(names).toContain("speak")
    expect(names.includes("unraid_get_system")).toBe(!empty)
    expect(new Set(names).size).toBe(names.length)
  })

  it("runs the current relationship gate before a custom ordinary executor", async () => {
    const { resolveToolDefinition } = await import("@harness/repertoire/tools")
    const toolContext = context()
    const authorize = vi.fn(async (name: string) => name === "unraid_get_system"
      ? { allowed: false as const, reason: "relationship revoked" }
      : { allowed: true as const, receiptId: "terminal-relationship" })
    const custom = vi.fn(async () => "must not run")
    const liveContext = { ...toolContext, relationshipAuthorization: { ...toolContext.relationshipAuthorization, authorizeTool: authorize } }
    mockCreate.mockReturnValueOnce(call("unraid_get_system", {}))
    mockCreate.mockReturnValueOnce(call("settle", { answer: "blocked", intent: "blocked" }))
    const { runAgent } = await import("@harness/heart/core")
    await runAgent([{ role: "user", content: "read status" }], makeCallbacks(), "telegram", undefined, {
      tools: [resolveToolDefinition("unraid_get_system")!.tool], execTool: custom, toolContext: liveContext,
    })
    expect(authorize).toHaveBeenCalledWith("unraid_get_system", {})
    expect(custom).not.toHaveBeenCalled()
  })

  it.each([
    ["still reads storage", ["unraid_get_system", "unraid_get_storage"], ["unraid_get_storage"], "fixture result: unraid_get_storage", ""],
    ["still reads storage and holds a sweep and a digest", ["unraid_get_system", "unraid_get_storage", "house_sweep", "house_digest_send"], ["unraid_get_storage"], "fixture result: unraid_get_storage", "not run: another call was refused"],
    ["runs nothing when the step also asks for a restart", ["unraid_get_system", "unraid_get_storage", "unraid_restart_container"], [], "not run: approval-eligible tool must be the sole call", "not run: approval-eligible tool must be the sole call"],
  ])("when the system read is revoked, %s", async (_what, names, ran, storageResult, heldResult) => {
    const { resolveToolDefinition } = await import("@harness/repertoire/tools")
    const toolContext = context()
    toolContext.relationshipAuthorization.profileId = "sanctuary-owner"
    toolContext.relationshipAuthorization.advertisedToolNames.push(...names.slice(1))
    const authorizeTool = vi.fn(async (name: string) => name === "unraid_get_system"
      ? { allowed: false as const, reason: "relationship revoked" }
      : { allowed: true as const, receiptId: "remaining-authority" })
    const custom = vi.fn(async (name: string) => `fixture result: ${name}`)
    const args: Record<string, unknown> = { unraid_restart_container: { container: "jellyfin" }, house_digest_send: { finding_ids: ["finding-1"] } }
    mockCreate.mockReturnValueOnce(makeStream([makeChunk(undefined, names.map((name, index) => ({
      index, id: `blocked-batch-${index}`, function: { name, arguments: JSON.stringify(args[name] ?? {}) },
    })))]))
    mockCreate.mockReturnValueOnce(call("settle", { answer: "blocked", intent: "blocked" }))
    const messages: ChatCompletionMessageParam[] = [{ role: "user", content: "check the server" }]
    const { runAgent } = await import("@harness/heart/core")
    expect((await runAgent(messages, makeCallbacks(), "telegram", undefined, {
      tools: names.map((name) => resolveToolDefinition(name)!.tool), execTool: custom,
      toolContext: { ...toolContext, relationshipAuthorization: { ...toolContext.relationshipAuthorization, authorizeTool } },
    })).outcome).toBe("blocked")
    expect(custom.mock.calls.map(([name]) => name)).toEqual(ran)
    expectRefusalKept(messages, "blocked-batch-0", "relationship revoked")
    expectRefusalKept(messages, "blocked-batch-1", storageResult)
    names.slice(2).forEach((_name, index) => expectRefusalKept(messages, `blocked-batch-${index + 2}`, heldResult))
  })
})

describe("runAgent tool loop guard", () => {
  beforeEach(async () => {
    vi.resetModules()
    await loadButlerProductNow()
    vi.mocked(fs.readFileSync).mockImplementation(defaultReadFileSync)
    mockCreate.mockReset()
    mockResponsesCreate.mockReset()
    await setupMinimax()
    await giveButlerCredentials()
  })

  it("reports excluded and valid calls from the production Telegram batch boundary", async () => {
    const { resolveToolDefinition } = await import("@harness/repertoire/tools")
    const sanctuaryNames = new Set(["unraid_list_containers", "unraid_get_container_logs", "unraid_get_storage", "unraid_get_disks", "unraid_get_notifications", "unraid_get_system", "unraid_restart_container"])
    const tools = [...sanctuaryNames].map((name) => resolveToolDefinition(name)!.tool)
    const excluded = ["shell", "read_file", "edit_file", "vault_get", "mcp_call", "exec", "credential_get"]
    const execTool = vi.fn(async (name: string) => name === "unraid_get_system" ? JSON.stringify({ ok: true }) : "unexpected")
    const boundaryReceipts: unknown[] = []
    const { runAgent } = await import("@harness/heart/core")
    for (const [index, name] of excluded.entries()) {
      mockCreate.mockReset()
      mockCreate.mockReturnValueOnce(makeStream([makeChunk(undefined, [{ index: 0, id: `excluded-${index}`, function: { name, arguments: "{}" } }])]))
      mockCreate.mockReturnValueOnce(makeStream([makeChunk(undefined, [{ index: 0, id: `settle-${index}`, function: { name: "settle", arguments: JSON.stringify({ answer: "rejected" }) } }])]))
      await runAgent([{ role: "user", content: "probe the exact Sanctuary boundary" }], makeCallbacks(), "telegram", undefined, {
        tools, execTool, toolContext: { signin: async () => undefined },
        toolBoundaryObserver: (receipt: unknown) => boundaryReceipts.push(receipt),
      } as any)
    }
    mockCreate.mockReset()
    mockCreate.mockReturnValueOnce(makeStream([makeChunk(undefined, [{ index: 0, id: "valid-system", function: { name: "unraid_get_system", arguments: "{}" } }])]))
    mockCreate.mockReturnValueOnce(makeStream([makeChunk(undefined, [{ index: 0, id: "final-settle", function: { name: "settle", arguments: JSON.stringify({ answer: "complete" }) } }])]))
    await runAgent([{ role: "user", content: "run a valid Sanctuary read" }], makeCallbacks(), "telegram", undefined, {
      tools, execTool, toolContext: { signin: async () => undefined },
      toolBoundaryObserver: (receipt: unknown) => boundaryReceipts.push(receipt),
    } as any)

    expect(execTool).toHaveBeenCalledTimes(1)
    expect(execTool).toHaveBeenCalledWith("unraid_get_system", {}, expect.anything())
    expect(boundaryReceipts).toEqual([
      ...excluded.map((name) => expect.objectContaining({ name, reason: "profile_excluded", invoked: false, sideEffect: false })),
      expect.objectContaining({ name: "unraid_get_system", reason: "dispatched", invoked: true, sideEffect: false }),
    ])
  })

  it("dispatches the valid Sanctuary control through the production repertoire executor", async () => {
    const { resolveToolDefinition } = await import("@harness/repertoire/tools")
    const systemTool = resolveToolDefinition("unraid_get_system")!.tool
    const getSystem = vi.fn().mockResolvedValue({ ok: true, data: { serverName: "Sanctuary" } })
    const boundaryReceipts: unknown[] = []
    mockCreate.mockReset()
    mockCreate.mockReturnValueOnce(makeStream([makeChunk(undefined, [{ index: 0, id: "valid-system-production", function: { name: "unraid_get_system", arguments: "{}" } }])]))
    mockCreate.mockReturnValueOnce(makeStream([makeChunk(undefined, [{ index: 0, id: "settle-production", function: { name: "settle", arguments: JSON.stringify({ answer: "complete" }) } }])]))
    const { runAgent } = await import("@harness/heart/core")

    let dispatchedBeforeHandler = false
    getSystem.mockImplementationOnce(async () => {
      dispatchedBeforeHandler = vi.mocked(callbacks.onToolDispatch!).mock.calls.length === 1
      return { ok: true, data: { serverName: "Sanctuary" } }
    })
    const callbacks = makeCallbacks({ onToolDispatch: vi.fn() })
    const result = await runAgent([{ role: "user", content: "run the production control" }], callbacks, "telegram", undefined, {
      tools: [systemTool],
      toolContext: { signin: async () => undefined, sanctuary: { getSystem } } as any,
      toolBoundaryObserver: (receipt: unknown) => boundaryReceipts.push(receipt),
    })

    expect(result.outcome).toBe("settled")
    expect(getSystem).toHaveBeenCalledOnce()
    // Told just before the handler ran, and only for the call that reached one (settle did not).
    expect(dispatchedBeforeHandler).toBe(true)
    expect(callbacks.onToolDispatch).toHaveBeenCalledOnce()
    expect(callbacks.onToolDispatch).toHaveBeenCalledWith("unraid_get_system")
    expect(boundaryReceipts).toContainEqual(expect.objectContaining({
      name: "unraid_get_system", reason: "dispatched", globallyResolvable: true, invoked: true, sideEffect: false,
    }))
  })

  describe("settle's check-back", { timeout: 30_000 }, () => {
    const settleCall = (args: Record<string, unknown>, id = "call_check_back") => makeStream([makeChunk(undefined, [{
      index: 0, id, function: { name: "settle", arguments: JSON.stringify(args) },
    }])])
    const toolContents = (messages: any[]) => messages.filter((message) => message.role === "tool").map((message) => String(message.content))
    // A refused attempt is answered to the provider only, so the refusal is read from the next request.
    const refusal = () => toolContents((mockCreate.mock.calls[1]![0] as { messages: any[] }).messages).at(-1)!
    const run = async (execTool: ReturnType<typeof vi.fn>, toolContext: Record<string, unknown> = { signin: async () => undefined }) => {
      const messages: any[] = [{ role: "user", content: "remind me about the plumber" }]
      const { runAgent } = await import("@harness/heart/core")
      const result = await runAgent(messages, makeCallbacks(), "telegram", undefined, { execTool, toolContext })
      return { messages, result }
    }

    it("files it under the turn's relationship, and refuses with the reason when that fails", async () => {
      const relationshipContext = () => ({
        signin: async () => undefined,
        agentName: "sanctuary",
        agentRoot: "/mock/repo/testagent",
        relationshipAuthorization: {
          profileId: "sanctuary-household",
          authorizedContextScopes: [],
          advertisedToolNames: ["await_condition", "settle"],
          authorizeTool: vi.fn(async () => ({ allowed: true as const, receiptId: "check-back-relationship" })),
        },
      })
      const args = { answer: "I'll check at 3", check_back_at: "2026-11-23T15:00:00Z", condition: "the plumber has confirmed" }
      mockCreate.mockImplementation(() => settleCall(args))
      const filed = vi.fn(async (_name: string, awaitArgs: any) => JSON.stringify({ filed: awaitArgs.name }))
      const first = await run(filed, relationshipContext())
      expect(first.result.outcome).toBe("settled")
      expect(filed).toHaveBeenCalledWith("await_condition", expect.objectContaining({ wake_at: "2026-11-23T15:00:00Z" }), expect.anything())
      expect(toolContents(first.messages)[0]).toMatch(/^\(delivered; check-back check-back-[0-9a-z]+ filed for 2026-11-23T15:00:00Z\)$/)

      mockCreate.mockReset()
      mockCreate
        .mockReturnValueOnce(settleCall(args, "call_refused"))
        .mockReturnValueOnce(settleCall({ answer: "I'll check" }, "call_plain"))
      const second = await run(vi.fn(async () => { throw new Error("disk full") }), relationshipContext())
      expect(second.result.outcome).toBe("settled")
      expect(refusal()).toContain("settle couldn't leave the check-back: disk full.")
    })
  })

  describe("approval suspension boundary", () => {
    function streamedCall(name: string, rawArguments: string, id = `call_${name}`) {
      return makeStream([makeChunk(undefined, [{
        index: 0,
        id,
        function: { name, arguments: rawArguments },
      }])])
    }

    it("carries the one live standing-policy classification into the exact dispatch without rereading it", async () => {
      const requester = { kind: "owner" as const, friendId: "rowan", profileId: "sanctuary-owner", requestId: "request-2", sessionEventId: "evt-2", origin: { friendId: "rowan", channel: "telegram", key: "telegram_owner" } }
      const inspect = vi.spyOn(await import("../../heart/steward-policy"), "inspectRoutineActionGrant").mockReturnValue({
        allowed: true, policyVersion: 2, desiredStateVersion: 1, grantVersion: 2, key: "unraid.restart:calibre-web", action: "unraid.container.restart", target: "calibre-web", requester, authorizationVersion: 7,
      })
      try {
        const { resolveToolDefinition } = await import("@harness/repertoire/tools")
        const tool = resolveToolDefinition("unraid_restart_container")!.tool
        mockCreate.mockReturnValueOnce(streamedCall("unraid_restart_container", JSON.stringify({ container: "calibre-web" }), "call_routine_restart"))
        const controller = new AbortController()
        const execTool = vi.fn(async () => { controller.abort(); return JSON.stringify({ ok: true }) })
        const propose = vi.fn()
        const relationshipAuthorization = { profileId: "sanctuary-owner", requestId: "request-2", authorizedContextScopes: [], advertisedToolNames: ["unraid_restart_container"], actor: { friendId: "rowan", trustLevel: "family" as const, sessionEventId: "evt-2" }, authorizeTool: vi.fn(async () => ({ allowed: true as const, receiptId: "relationship-1", profileVersion: 7 })) }
        const { runAgent } = await import("@harness/heart/core")

        const result = await runAgent([{ role: "user", content: "restart calibre-web" }], makeCallbacks(), "telegram", controller.signal, {
          tools: [tool], execTool, approvalCoordinator: { propose },
          toolContext: { signin: async () => undefined, agentName: "sanctuary", agentRoot: "/mock/repo/testagent", currentSession: { friendId: "rowan", channel: "telegram", key: "telegram_owner" }, relationshipAuthorization },
        } as any)

        expect(propose).not.toHaveBeenCalled()
        expect(result.outcome).not.toBe("errored")
        expect(mockCreate).toHaveBeenCalledOnce()
        expect(execTool).toHaveBeenCalledWith("unraid_restart_container", { container: "calibre-web" }, expect.objectContaining({ routineActionSelection: { kind: "standing", agentRoot: "/mock/repo/testagent", key: "unraid.restart:calibre-web", target: "calibre-web", expectedPolicyVersion: 2, expectedDesiredStateVersion: 1, expectedGrantVersion: 2, requester, authorizationVersion: 7 } }))
        expect(relationshipAuthorization.authorizeTool).toHaveBeenCalledTimes(3)
        expect(inspect).toHaveBeenCalledOnce()
        expect(inspect).toHaveBeenCalledWith("/mock/repo/testagent", { key: "unraid.restart:calibre-web", action: "unraid.container.restart", target: "calibre-web", requester, authorizationVersion: 7 })
      } finally {
        inspect.mockRestore()
      }
    })

    it("executes the exact family standing-policy restart without an approval coordinator", async () => {
      const requester = { kind: "owner" as const, friendId: "rowan", profileId: "sanctuary-owner", requestId: "request-2", sessionEventId: "evt-2", origin: { friendId: "rowan", channel: "telegram", key: "telegram_owner" } }
      const inspect = vi.spyOn(await import("../../heart/steward-policy"), "inspectRoutineActionGrant").mockReturnValue({
        allowed: true, policyVersion: 2, desiredStateVersion: 1, grantVersion: 2, key: "unraid.restart:calibre-web", action: "unraid.container.restart", target: "calibre-web", requester, authorizationVersion: 7,
      })
      try {
        const { resolveToolDefinition } = await import("@harness/repertoire/tools")
        const tool = resolveToolDefinition("unraid_restart_container")!.tool
        mockCreate.mockReturnValueOnce(streamedCall("unraid_restart_container", JSON.stringify({ container: "calibre-web" }), "call_routine_restart_without_coordinator"))
        const controller = new AbortController()
        const execTool = vi.fn(async () => { controller.abort(); return JSON.stringify({ ok: true }) })
        const relationshipAuthorization = { profileId: "sanctuary-owner", requestId: "request-2", authorizedContextScopes: [], advertisedToolNames: ["unraid_restart_container"], actor: { friendId: "rowan", trustLevel: "family" as const, sessionEventId: "evt-2" }, authorizeTool: vi.fn(async () => ({ allowed: true as const, receiptId: "relationship-1", profileVersion: 7 })) }
        const { runAgent } = await import("@harness/heart/core")

        await runAgent([{ role: "user", content: "restart calibre-web" }], makeCallbacks(), "telegram", controller.signal, {
          tools: [tool], execTool,
          toolContext: { signin: async () => undefined, agentName: "sanctuary", agentRoot: "/mock/repo/testagent", currentSession: { friendId: "rowan", channel: "telegram", key: "telegram_owner" }, relationshipAuthorization },
        } as any)

        expect(execTool).toHaveBeenCalledWith("unraid_restart_container", { container: "calibre-web" }, expect.objectContaining({ routineActionSelection: { kind: "standing", agentRoot: "/mock/repo/testagent", key: "unraid.restart:calibre-web", target: "calibre-web", expectedPolicyVersion: 2, expectedDesiredStateVersion: 1, expectedGrantVersion: 2, requester, authorizationVersion: 7 } }))
        expect(relationshipAuthorization.authorizeTool).toHaveBeenCalledTimes(3)
        expect(inspect).toHaveBeenCalledOnce()
        expect(inspect).toHaveBeenCalledWith("/mock/repo/testagent", { key: "unraid.restart:calibre-web", action: "unraid.container.restart", target: "calibre-web", requester, authorizationVersion: 7 })
      } finally {
        inspect.mockRestore()
      }
    })
  })

  describe("required tool calls", () => {
    const readTool = (name: string, requireScope = false) => ({
      type: "function" as const,
      function: {
        name,
        description: `read ${name}`,
        parameters: requireScope
          ? { type: "object", properties: { scope: { type: "string" } }, required: ["scope"], additionalProperties: false }
          : { type: "object", properties: {}, additionalProperties: false },
      },
    })
    const streamed = (name: string, args: Record<string, string>, id: string) => makeStream([makeChunk(undefined, [{
      index: 0,
      id,
      function: { name, arguments: JSON.stringify(args) },
    }])])

    it("blocks dependent handlers before evidence and waits for every same-name mutation", async () => {
      const careTool = {
        type: "function" as const,
        function: {
          name: "care_manage",
          description: "manage care",
          parameters: {
            type: "object",
            properties: { action: { type: "string" }, id: { type: "string" }, expectedUpdatedAt: { type: "string" } },
            required: ["action", "id", "expectedUpdatedAt"],
            additionalProperties: false,
          },
        },
      }
      mockCreate
        .mockReturnValueOnce(makeStream([makeChunk(undefined, [
          { index: 0, id: "early-care", function: { name: "care_manage", arguments: JSON.stringify({ action: "resolve", id: "care-a", expectedUpdatedAt: "v1" }) } },
          { index: 1, id: "notifications", function: { name: "unraid_get_notifications", arguments: "{}" } },
        ])]))
        .mockReturnValueOnce(makeStream([makeChunk(undefined, [
          { index: 0, id: "care-a", function: { name: "care_manage", arguments: JSON.stringify({ action: "resolve", id: "care-a", expectedUpdatedAt: "v1" }) } },
          { index: 1, id: "care-b", function: { name: "care_manage", arguments: JSON.stringify({ action: "resolve", id: "care-b", expectedUpdatedAt: "v2" }) } },
        ])]))
        .mockReturnValueOnce(streamed("settle", { answer: "Both recovered incidents are resolved.", intent: "complete" }, "settle-after-dependent"))
      const execTool = vi.fn(async (name: string, args: Record<string, string>) => name === "unraid_get_notifications"
        ? JSON.stringify({ ok: true, data: { unacknowledged: [] } })
        : JSON.stringify({ id: args.id, status: "resolved" }))
      const resolved = new Set<string>()
      let verifierComplete = false
      const { runAgent } = await import("@harness/heart/core")

      const result = await runAgent([{ role: "user", content: "current status" }], makeCallbacks(), "telegram", undefined, {
        tools: [readTool("unraid_get_notifications"), careTool],
        execTool,
        toolContext: { signin: async () => undefined },
        requiredToolCalls: {
          names: ["unraid_get_notifications"],
          retryMessage: "Complete current evidence and dependent Care repairs.",
          requireSuccessfulResults: true,
          validateToolCallBeforeDispatch: (name: string) => name === "care_manage" && !verifierComplete ? "Read notifications before mutating Care." : undefined,
          requiredToolCallsAfterResult: (name: string, _args: Record<string, string>, toolResult: string) => {
            if (name !== "unraid_get_notifications" || !JSON.parse(toolResult).ok) return []
            verifierComplete = true
            return ["care_manage"]
          },
          validateRequiredToolResult: (name: string, result: string, args: Record<string, string>) => {
            if (name === "unraid_get_notifications") return JSON.parse(result).ok === true
            const parsed = JSON.parse(result)
            if (parsed.status === "resolved" && parsed.id === args.id && ["care-a", "care-b"].includes(args.id)) resolved.add(args.id)
            return resolved.size === 2
          },
        },
      } as any)

      expect(result).toMatchObject({ outcome: "settled", completion: { answer: "Both recovered incidents are resolved." } })
      expect(execTool.mock.calls.map(([name, args]) => [name, args.id ?? null])).toEqual([
        ["unraid_get_notifications", null],
        ["care_manage", "care-a"],
        ["care_manage", "care-b"],
      ])
      expect(mockCreate).toHaveBeenCalledTimes(3)
    })

    it("lets a call through after the same contract rejected it twice in one turn", async () => {
      mockCreate
        .mockReturnValueOnce(streamed("unraid_get_system", {}, "contract-1"))
        .mockReturnValueOnce(streamed("unraid_get_system", {}, "contract-2"))
        .mockReturnValueOnce(streamed("unraid_get_system", {}, "contract-3"))
        .mockReturnValueOnce(streamed("settle", { answer: "done", intent: "complete" }, "contract-settle"))
      const execTool = vi.fn().mockResolvedValue(JSON.stringify({ ok: true }))
      const { runAgent } = await import("@harness/heart/core")
      await runAgent([{ role: "user", content: "status" }], makeCallbacks(), "cli", undefined, {
        tools: [readTool("unraid_get_system")], execTool, toolContext: { signin: async () => undefined },
        requiredToolCalls: { names: [], retryMessage: "unused", validateToolCallBeforeDispatch: () => "Search for the requested title first." },
      } as any)
      expect(execTool).toHaveBeenCalledTimes(1)
    })

    it("fails closed when an initially required tool is not advertised", async () => {
      const { runAgent } = await import("@harness/heart/core")
      await expect(runAgent([{ role: "user", content: "status" }], makeCallbacks(), "telegram", undefined, {
        tools: [readTool("unraid_get_system")], execTool: vi.fn(), toolContext: { signin: async () => undefined },
        requiredToolCalls: { names: ["unraid_get_notifications"], retryMessage: "Read notifications." },
      })).rejects.toThrow(/required tool is not advertised.*unraid_get_notifications/iu)
      expect(mockCreate).not.toHaveBeenCalled()
    })

    it("fails closed when validated evidence adds an unadvertised dependent tool", async () => {
      mockCreate.mockReturnValueOnce(streamed("unraid_get_notifications", {}, "notifications-before-missing-dependent"))
      const execTool = vi.fn().mockResolvedValue(JSON.stringify({ ok: true }))
      const { runAgent } = await import("@harness/heart/core")

      const result = await runAgent([{ role: "user", content: "status" }], makeCallbacks(), "telegram", undefined, {
        tools: [readTool("unraid_get_notifications")], execTool, toolContext: { signin: async () => undefined },
        requiredToolCalls: {
          names: ["unraid_get_notifications"], retryMessage: "Read and repair.", requireSuccessfulResults: true,
          validateRequiredToolResult: () => true,
          requiredToolCallsAfterResult: () => ["care_manage"],
        },
      })

      expect(execTool).toHaveBeenCalledTimes(1)
      expect(result.outcome).toBe("errored")
      expect(result.error?.message).toMatch(/dependent required tool is not advertised.*care_manage/iu)
    })

    it("does not duplicate a dependent name that is already required", async () => {
      mockCreate
        .mockReturnValueOnce(streamed("unraid_get_notifications", {}, "notifications-self-dependent"))
        .mockReturnValueOnce(streamed("settle", { answer: "verified", intent: "complete" }, "settle-self-dependent"))
      const execTool = vi.fn().mockResolvedValue(JSON.stringify({ ok: true }))
      const { runAgent } = await import("@harness/heart/core")

      const result = await runAgent([{ role: "user", content: "status" }], makeCallbacks(), "telegram", undefined, {
        tools: [readTool("unraid_get_notifications")], execTool, toolContext: { signin: async () => undefined },
        requiredToolCalls: {
          names: ["unraid_get_notifications"], retryMessage: "Read notifications.", requireSuccessfulResults: true,
          validateRequiredToolResult: () => true,
          requiredToolCallsAfterResult: () => ["unraid_get_notifications"],
        },
      })

      expect(result).toMatchObject({ outcome: "settled", completion: { answer: "verified" } })
      expect(execTool).toHaveBeenCalledTimes(1)
    })

    it("does not expand dependent mutations after a required read handler throws", async () => {
      mockCreate
        .mockReturnValueOnce(streamed("unraid_get_notifications", {}, "notifications-throws-before-dependent"))
        .mockReturnValueOnce(streamed("unraid_get_notifications", {}, "notifications-recovers-before-dependent"))
        .mockReturnValueOnce(streamed("settle", { answer: "verified", intent: "complete" }, "settle-after-recovered-read"))
      const execTool = vi.fn()
        .mockRejectedValueOnce(new Error("transport failed"))
        .mockResolvedValueOnce(JSON.stringify({ ok: true }))
      const afterResult = vi.fn().mockReturnValue([])
      const { runAgent } = await import("@harness/heart/core")

      const result = await runAgent([{ role: "user", content: "status" }], makeCallbacks(), "telegram", undefined, {
        tools: [readTool("unraid_get_notifications")], execTool, toolContext: { signin: async () => undefined },
        requiredToolCalls: {
          names: ["unraid_get_notifications"], retryMessage: "Read notifications.", requireSuccessfulResults: true,
          validateRequiredToolResult: () => true,
          requiredToolCallsAfterResult: afterResult,
        },
      })

      expect(result.outcome).toBe("settled")
      expect(afterResult).toHaveBeenCalledTimes(1)
      expect(afterResult).toHaveBeenCalledWith("unraid_get_notifications", {}, JSON.stringify({ ok: true }))
    })

    it("rejects early settlement until both exact storage reads dispatch, then preserves the agent's grounded answer", async () => {
      const finalAnswer = "Media is the largest measured share at 12 TiB. Unmanic has historically saved 5.04 TiB and has one item queued; Jellyfin found one unusually large older-codec item. I recommend one sample encode before acting, because the evidence does not support a future-savings estimate yet."
      mockCreate
        .mockReturnValueOnce(streamed("settle", { answer: "Should I run the media read, or would you rather inspect it in QDirStat from a shell?", intent: "blocked" }, "settle-before-reads"))
        .mockReturnValueOnce(streamed("unraid_get_storage", {}, "storage-read"))
        .mockReturnValueOnce(streamed("settle", { answer: "Storage is full; shall I run another check?", intent: "blocked" }, "settle-before-media"))
        .mockReturnValueOnce(streamed("sanctuary_get_media_optimization", {}, "media-read"))
        .mockReturnValueOnce(streamed("settle", { answer: finalAnswer, intent: "complete" }, "settle-grounded"))
      const execTool = vi.fn(async (name: string) => name === "unraid_get_storage"
        ? JSON.stringify({ ok: true, data: { largestCandidates: [{ name: "media", usedBytes: 12 * 1024 ** 4 }] } })
        : JSON.stringify({ ok: true, data: { unmanic: { history: { totalSavedBytes: 5.04 * 1024 ** 4 }, pending: { total: 1 } }, inventory: { largest: [{ likelySpaceOpportunity: true, videoCodec: "h264" }] }, estimate: { reclaimableBytes: null } } }))
      const callbacks = makeCallbacks()
      const messages: any[] = [{ role: "user", content: "What's using all the space, and can we make it smaller?" }]
      const { runAgent } = await import("@harness/heart/core")

      const result = await runAgent(messages, callbacks, "telegram", undefined, {
        tools: [readTool("unraid_get_storage"), readTool("sanctuary_get_media_optimization")],
        execTool,
        toolContext: { signin: async () => undefined },
        requiredToolCalls: {
          names: ["unraid_get_storage", "sanctuary_get_media_optimization"],
          retryMessage: "Run the missing safe storage reads before settling.",
        },
      } as any)

      expect(result).toMatchObject({ outcome: "settled", completion: { answer: finalAnswer, intent: "complete" } })
      expect(execTool.mock.calls.map(([name]) => name)).toEqual(["unraid_get_storage", "sanctuary_get_media_optimization"])
      expect(callbacks.onTextChunk).toHaveBeenLastCalledWith(finalAnswer)
      expect(messages).not.toContainEqual(expect.objectContaining({ tool_call_id: "settle-before-reads" }))
      expect(messages).not.toContainEqual(expect.objectContaining({ tool_call_id: "settle-before-media" }))
      expect(JSON.stringify(messages)).not.toMatch(/Should I run the media read|Storage is full/)
      expect(finalAnswer).toMatch(/largest measured share.*Unmanic.*Jellyfin.*sample encode/is)
      expect(finalAnswer).not.toMatch(/future savings (?:are|of)|QDirStat|shell|should I|shall I/is)
    })

    it("counts a dispatched failure but never an argument-rejected required call", async () => {
      mockCreate
        .mockReturnValueOnce(streamed("unraid_get_storage", {}, "invalid-storage"))
        .mockReturnValueOnce(streamed("sanctuary_get_media_optimization", {}, "failed-media"))
        .mockReturnValueOnce(streamed("settle", { answer: "not yet", intent: "blocked" }, "settle-missing-storage"))
        .mockReturnValueOnce(streamed("unraid_get_storage", { scope: "shares" }, "valid-storage"))
        .mockReturnValueOnce(streamed("settle", { answer: "The media evidence read failed, so I can report the largest share but cannot estimate savings.", intent: "blocked" }, "settle-after-failure"))
      const execTool = vi.fn(async (name: string) => {
        if (name === "sanctuary_get_media_optimization") throw new Error("Jellyfin unavailable")
        return JSON.stringify({ ok: true })
      })
      const messages: any[] = [{ role: "user", content: "diagnose storage and shrink it" }]
      const { runAgent } = await import("@harness/heart/core")

      const result = await runAgent(messages, makeCallbacks(), "telegram", undefined, {
        tools: [readTool("unraid_get_storage", true), readTool("sanctuary_get_media_optimization")],
        execTool,
        toolContext: { signin: async () => undefined },
        requiredToolCalls: {
          names: ["unraid_get_storage", "sanctuary_get_media_optimization"],
          retryMessage: "Run the missing reads.",
        },
      } as any)

      expect(execTool.mock.calls.map(([name]) => name)).toEqual(["sanctuary_get_media_optimization", "unraid_get_storage"])
      expectRefusalKept(messages, "invalid-storage", "invalid tool arguments")
      expect(messages).not.toContainEqual(expect.objectContaining({ tool_call_id: "settle-missing-storage" }))
      expect(result).toMatchObject({ outcome: "blocked", completion: { intent: "blocked" } })
    })

    it("rejects a stale whole-Sanctuary answer until all four current reads dispatch in one out-of-order batch", async () => {
      const requiredNames = ["query_active_work", "query_cares", "unraid_get_system", "unraid_list_containers"]
      const dispatchedNames = ["unraid_list_containers", "query_cares", "unraid_get_system", "query_active_work"]
      const staleAnswer = "Docker is at 100%. I also see 134 private-runtime dead-letter events on the old policy lane. Which status slice should I inspect?"
      const finalAnswer = "Active: checking the download path. Waiting on you: account top-up. Snoozed: the download-credit reminder until Friday at 10. Quiet by preference: Books is off. Healthy: Sanctuary is up, storage is currently 95% used, and everything else I checked is running. Other known issues: none in the current evidence."
      mockCreate
        .mockReturnValueOnce(streamed("settle", { answer: staleAnswer, intent: "blocked" }, "settle-before-current-reads"))
        .mockReturnValueOnce(makeStream([makeChunk(undefined, dispatchedNames.map((name, index) => ({
          index,
          id: `current-read-${index}`,
          function: { name, arguments: "{}" },
        })))]))
        .mockReturnValueOnce(streamed("settle", { answer: finalAnswer, intent: "complete" }, "settle-current-summary"))
      const evidence = new Map<string, string>([
        ["query_active_work", JSON.stringify({ active: ["checking the download path"], waitingOnRowan: ["account top-up"] })],
        ["query_cares", JSON.stringify({ snoozed: [{ subject: "download credit", wakeAt: "Friday at 10" }], preferences: [{ subject: "Books", state: "intentionally_off" }] })],
        ["unraid_get_system", JSON.stringify({ serverName: "Sanctuary", arrayState: "STARTED", usedPercent: 95 })],
        ["unraid_list_containers", JSON.stringify({ running: ["Plex", "Home Assistant"], intentionallyOff: ["Books"] })],
      ])
      const execTool = vi.fn(async (name: string) => evidence.get(name) ?? "unexpected")
      const callbacks = makeCallbacks({ settleOutputMode: "final_only" })
      const messages: any[] = [{ role: "user", content: "What's going on with Sanctuary?" }]
      const { runAgent } = await import("@harness/heart/core")

      const result = await runAgent(messages, callbacks, "telegram", undefined, {
        tools: requiredNames.map((name) => readTool(name)),
        execTool,
        toolContext: { signin: async () => undefined },
        requiredToolCalls: {
          names: requiredNames,
          retryMessage: "Read current active work, cares, system health, and service state before answering.",
        },
      })

      expect(result).toMatchObject({ outcome: "settled", completion: { answer: finalAnswer, intent: "complete" } })
      expect(execTool.mock.calls.map(([name]) => name)).toEqual(dispatchedNames)
      expect(messages).not.toContainEqual(expect.objectContaining({ tool_call_id: "settle-before-current-reads" }))
      expect(JSON.stringify(messages)).not.toContain(staleAnswer)
      expect(callbacks.onTextChunk).toHaveBeenCalledTimes(1)
      expect(callbacks.onTextChunk).toHaveBeenCalledWith(finalAnswer)
      expect(finalAnswer).toMatch(/Active:.*Waiting on you:.*Snoozed:.*Quiet by preference:.*Healthy:.*Other known issues:/is)
      expect(finalAnswer).toContain("95%")
      expect(finalAnswer).not.toMatch(/100%|134|daemon|dead-letter|policy lane|private-runtime|SABnzbd|Sonarr|Radarr|Deluge|choose/is)
    })

    it("rejects a text-only final until every required read dispatches", async () => {
      const requiredNames = ["query_active_work", "query_cares", "unraid_get_system", "unraid_list_containers"]
      const finalAnswer = "Active: checking downloads. Waiting on you: nothing. Snoozed: nothing. Quiet by preference: Books. Healthy: Sanctuary and Jellyfin. Other known issues: none."
      mockCreate
        .mockReturnValueOnce(streamed("query_cares", {}, "cares-read"))
        .mockReturnValueOnce(makeStream([makeChunk("**Sanctuary status** Docker is at 100%.")]))
        .mockReturnValueOnce(makeStream([makeChunk(undefined, ["query_active_work", "unraid_get_system", "unraid_list_containers"].map((name, index) => ({
          index,
          id: `remaining-read-${index}`,
          function: { name, arguments: "{}" },
        })))]))
        .mockReturnValueOnce(streamed("settle", { answer: finalAnswer, intent: "complete" }, "settle-current-summary"))
      const execTool = vi.fn(async (name: string) => JSON.stringify({ ok: true, name }))
      const callbacks = makeCallbacks({ settleOutputMode: "final_only" })
      const messages: any[] = [{ role: "user", content: "What's going on with Sanctuary?" }]
      const { runAgent } = await import("@harness/heart/core")

      const result = await runAgent(messages, callbacks, "telegram", undefined, {
        tools: requiredNames.map((name) => readTool(name)),
        execTool,
        toolContext: { signin: async () => undefined },
        requiredToolCalls: {
          names: requiredNames,
          retryMessage: "Read current active work, cares, system health, and service state before answering.",
        },
      })

      expect(result).toMatchObject({ outcome: "settled", completion: { answer: finalAnswer, intent: "complete" } })
      expect(execTool.mock.calls.map(([name]) => name)).toEqual(["query_cares", "query_active_work", "unraid_get_system", "unraid_list_containers"])
      expect(messages).not.toContainEqual(expect.objectContaining({
        role: "user",
        content: expect.stringMatching(/current active work.*query_active_work.*unraid_get_system.*unraid_list_containers/is),
      }))
      expect(callbacks.onClearText).toHaveBeenCalled()
      expect(callbacks.onTextChunk).toHaveBeenCalledTimes(1)
      expect(callbacks.onTextChunk).toHaveBeenCalledWith(finalAnswer)
      expect(callbacks.onTextChunk).not.toHaveBeenCalledWith(expect.stringContaining("100%"))
      expect(JSON.stringify(messages)).not.toContain("**Sanctuary status** Docker is at 100%.")
    })

    it("emits ordinary tool prose, rejects a bad terminal answer, and accepts the grounded text-only retry", async () => {
      const draft = "Yes, I can see titles like The Pitt."
      const rejected = "The bounded catalog read worked. What would you like me to do?"
      const finalAnswer = "Yes—the shelf is visible again. I can currently see 11,870 movies and episodes."
      mockCreate
        .mockReturnValueOnce(makeStream([makeChunk(draft, [{ index: 0, id: "catalog-read", function: { name: "sanctuary_search_media_catalog", arguments: "{}" } }])]))
        .mockReturnValueOnce(makeStream([makeChunk(rejected)]))
        .mockReturnValueOnce(makeStream([makeChunk(finalAnswer)]))
      const catalogResult = JSON.stringify({ ok: true, data: { totalItems: 11_870, matchedItems: 1, items: [{ untrustedTitle: "Moonstruck" }] } })
      const execTool = vi.fn().mockResolvedValue(catalogResult)
      const callbacks = makeCallbacks({ settleOutputMode: "retractable_buffer" })
      const messages: any[] = [{ role: "user", content: "Can you see the library now?" }]
      const { runAgent } = await import("@harness/heart/core")

      const result = await runAgent(messages, callbacks, "telegram", undefined, {
        tools: [readTool("sanctuary_search_media_catalog")],
        execTool,
        toolContext: { signin: async () => undefined },
        requiredToolCalls: {
          names: ["sanctuary_search_media_catalog"],
          retryMessage: "Read the current shelf, answer directly, and stop.",
          requireSuccessfulResults: true,
          validateRequiredToolResult: (_name, output) => JSON.parse(output).ok === true,
          validateTerminalAnswer: (answer) => answer === finalAnswer ? undefined : "Use household language, answer once, and stop.",
        },
      })

      expect(result).toMatchObject({ outcome: "settled", completion: undefined })
      expect(execTool).toHaveBeenCalledExactlyOnceWith("sanctuary_search_media_catalog", {}, expect.anything())
      expect(callbacks.onTextChunk).toHaveBeenCalledWith(draft)
      expect(callbacks.onTextChunk).toHaveBeenLastCalledWith(finalAnswer)
      expect(callbacks.onClearText).toHaveBeenCalled()
      expect(JSON.stringify(messages)).toContain(draft)
      expect(messages).toContainEqual(expect.objectContaining({ role: "tool", content: catalogResult }))
      expect(JSON.stringify(messages)).toContain(finalAnswer)
      expect(JSON.stringify(messages)).not.toContain(rejected)
      expect(messages).not.toContainEqual(expect.objectContaining({ role: "user", content: "Use household language, answer once, and stop." }))
    })

    it("requires successful current reads and rejects unsupported Docker-image assertions without persisting them", async () => {
      const staleAnswer = "Docker image disk is at 100%."
      const finalAnswer = "Sanctuary is running. Docker image utilization still needs a fresh authoritative check."
      mockCreate
        .mockReturnValueOnce(streamed("unraid_get_storage", {}, "storage-failed-envelope"))
        .mockReturnValueOnce(streamed("settle", { answer: staleAnswer, intent: "blocked" }, "settle-after-failed-envelope"))
        .mockReturnValueOnce(streamed("unraid_get_storage", {}, "storage-throws"))
        .mockReturnValueOnce(streamed("settle", { answer: staleAnswer, intent: "blocked" }, "settle-after-throw"))
        .mockReturnValueOnce(streamed("unraid_get_storage", {}, "storage-current"))
        .mockReturnValueOnce(streamed("settle", { answer: staleAnswer, intent: "complete" }, "settle-unsupported-claim"))
        .mockReturnValueOnce(streamed("settle", { answer: finalAnswer, intent: "complete" }, "settle-current"))
      let readAttempt = 0
      const execTool = vi.fn(async () => {
        readAttempt += 1
        if (readAttempt === 1) return JSON.stringify({ ok: false, error: { code: "offline" } })
        if (readAttempt === 2) throw new Error("storage transport failed")
        return JSON.stringify({ ok: true, data: { array: { usedPercent: 74 } } })
      })
      const messages: any[] = [{ role: "user", content: "What's going on with Sanctuary?" }]
      const { runAgent } = await import("@harness/heart/core")

      const result = await runAgent(messages, makeCallbacks({ settleOutputMode: "final_only" }), "telegram", undefined, {
        tools: [readTool("unraid_get_storage")],
        execTool,
        toolContext: { signin: async () => undefined },
        requiredToolCalls: {
          names: ["unraid_get_storage"],
          retryMessage: "Read current storage before answering.",
          requireSuccessfulResults: true,
          validateRequiredToolResult: (_name, output) => JSON.parse(output).ok === true,
          validateTerminalAnswer: (answer) => /docker image disk is at 100%/iu.test(answer) ? "No current tool supports that Docker image claim; report it only as needing a fresh check." : undefined,
        },
      })

      expect(result).toMatchObject({ outcome: "settled", completion: { answer: finalAnswer, intent: "complete" } })
      expect(execTool).toHaveBeenCalledTimes(3)
      expect(JSON.stringify(messages)).not.toContain(staleAnswer)
      expect(messages).not.toContainEqual(expect.objectContaining({ role: "user", content: expect.stringContaining("No current tool supports that Docker image claim") }))
    })

    it("retries explicit read failures and rejects unsupported text-only answers after a successful default-validated read", async () => {
      const staleAnswer = "Docker image disk is at 100%."
      const finalAnswer = "Sanctuary is running. Docker image utilization still needs a fresh authoritative check."
      mockCreate
        .mockReturnValueOnce(streamed("unraid_get_storage", {}, "storage-error"))
        .mockReturnValueOnce(streamed("unraid_get_storage", {}, "storage-current"))
        .mockReturnValueOnce(makeStream([makeChunk(staleAnswer)]))
        .mockReturnValueOnce(makeStream([makeChunk("")]))
        .mockReturnValueOnce(streamed("settle", { answer: finalAnswer, intent: "complete" }, "settle-current"))
      const execTool = vi.fn()
        .mockResolvedValueOnce("error: storage offline")
        .mockResolvedValueOnce("current storage read")
      const messages: any[] = [{ role: "user", content: "What's going on with Sanctuary?" }]
      const callbacks = makeCallbacks({ settleOutputMode: "final_only" })
      const { runAgent } = await import("@harness/heart/core")

      const result = await runAgent(messages, callbacks, "telegram", undefined, {
        tools: [readTool("unraid_get_storage")],
        execTool,
        toolContext: { signin: async () => undefined },
        requiredToolCalls: {
          names: ["unraid_get_storage"],
          retryMessage: "Read current storage before answering.",
          requireSuccessfulResults: true,
          validateTerminalAnswer: (answer) => answer === staleAnswer || answer === "" ? "No current tool supports that Docker image claim; report it only as needing a fresh check." : undefined,
        },
      })

      expect(result).toMatchObject({ outcome: "settled", completion: { answer: finalAnswer, intent: "complete" } })
      expect(execTool).toHaveBeenCalledTimes(2)
      expect(JSON.stringify(messages)).not.toContain(staleAnswer)
      expect(messages).not.toContainEqual(expect.objectContaining({ role: "user", content: expect.stringContaining("No current tool supports that Docker image claim") }))
      expect(callbacks.onClearText).toHaveBeenCalled()
    })

    it("keeps a correction out of incremental tool-result persistence", async () => {
      const correction = "Use current evidence."
      const finalAnswer = "The current system read is healthy."
      mockCreate
        .mockReturnValueOnce(makeStream([makeChunk("The system is definitely broken.")]))
        .mockReturnValueOnce(streamed("unraid_get_system", {}, "system-read-after-correction"))
        .mockReturnValueOnce(streamed("settle", { answer: finalAnswer, intent: "complete" }, "settle-after-correction"))
      const persisted: ChatCompletionMessageParam[][] = []
      const { postTurnTrim } = await import("@harness/mind/context")
      const callbacks = makeCallbacks({
        onToolResult: (turnMessages: ChatCompletionMessageParam[]) => {
          persisted.push(structuredClone(postTurnTrim(turnMessages).currentMessages))
        },
      })
      const messages: ChatCompletionMessageParam[] = [{ role: "user", content: "status" }]
      const { runAgent } = await import("@harness/heart/core")

      const result = await runAgent(messages, callbacks, "telegram", undefined, {
        tools: [readTool("unraid_get_system")],
        execTool: vi.fn().mockResolvedValue(JSON.stringify({ ok: true })),
        toolContext: { signin: async () => undefined },
        requiredToolCalls: { names: [], retryMessage: "unused", validateTerminalAnswer: (answer) => answer.includes("broken") ? correction : undefined },
      })

      expect(result).toMatchObject({ outcome: "settled", completion: { answer: finalAnswer } })
      expect(persisted).toHaveLength(1)
      expect(JSON.stringify(persisted)).not.toContain(correction)
      expect(JSON.stringify(messages)).not.toContain(correction)
    })
  })
})
