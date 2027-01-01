#!/usr/bin/env node
import { randomUUID } from "node:crypto"
import * as fs from "node:fs"
import * as path from "node:path"
import type { Readable, Writable } from "node:stream"
import { getAgentBundlesRoot } from "@ouro.bot/cli/heart/identity"
import { loadProduct } from "@ouro.bot/cli/heart/product/active"
import { withCode } from "@ouro.bot/cli/repertoire/tool-error-code"
import { executeTool, resolveToolDefinition } from "@ouro.bot/cli/repertoire/tools"
import type { ToolContext, ToolDefinition } from "@ouro.bot/cli/repertoire/tools-base"
import { butlerOnDisk } from "../heart/butler-agent"
import { readStewardPolicy } from "../heart/steward-policy"
import { product } from "../products/butler"
import { appsFile, callAppToolDefinition, withApps } from "../products/butler-apps"
import { butlerPackageRoot, butlerPackageVersion } from "../products/butler-package"
import { houseSweepToolDefinition } from "../repertoire/tools-house-care"
import { rootHostToolDefinition } from "../repertoire/tools-sanctuary-host"
import { stewardPolicyToolDefinition } from "../repertoire/tools-steward-policy"
import { unraidToolDefinitions } from "../repertoire/tools-unraid"
import { digestTool, sendDigest, sweepHouse } from "./digest"
import { runHostCommand } from "./ask-root"
import { createHouse, type House } from "./house"
import { serveMcp, type McpCall, type McpHandlers, type McpTool } from "./mcp-stdio"
import { RESTART, RESTART_WITH_APPROVAL, restartContainer } from "./restarts"

/**
 * The Butler's own tools for the v2 engine, as the MCP server `butler` in his agent.json: every tool he has on v1 beyond
 * the media ones, under the same names, run by the same code. The engine asks the owner before a call to a tool marked
 * destructive, so exactly the ones that need his yes on v1 are.
 */
interface HouseTool {
  definition: ToolDefinition
  annotations: McpTool["annotations"]
  /** Only a turn with family trust may call it: at all, or with one of these arguments. The engine checks. */
  family?: true | string[]
  run(call: McpCall): string | Promise<string>
}

const READS = { readOnlyHint: true }
/** The engine keeps these in a chat beside what reads (`only_records` in ouro-mcp). Everything that acts or asks is in the job he hands off from there. */
const RECORDS = { destructiveHint: false, openWorldHint: false }
const ACTS = { destructiveHint: false, openWorldHint: true }
const ASKS = { destructiveHint: true, openWorldHint: true }

const named = (name: string): ToolDefinition => resolveToolDefinition(name)!
const described = (definition: ToolDefinition, more: object): ToolDefinition => ({ ...definition, tool: { ...definition.tool, function: { ...definition.tool.function, ...more } } })

/** What v1's words say that isn't so on v2. */
const V1_WORDS: [string, string][] = [
  [" For the Butler's own container, his daemon log files are also under state/daemon/logs in his agent bundle.", ""],
  ["(await_condition)", "(schedule_task)"],
]

/** What runs. v1's answer compares his bundle with the release, and on v2 the move has changed it on purpose. */
function installState(): string {
  const { ouroEngine } = JSON.parse(fs.readFileSync(path.join(butlerPackageRoot(), "package.json"), "utf8")) as { ouroEngine: string }
  return JSON.stringify({
    ok: true,
    data: {
      runtimePackageVersion: butlerPackageVersion(),
      engine: `Ouroboros ${ouroEngine}`,
      note: "The release brings the engine and these tools together. On this engine your bundle's files are your own, so there is no copy in the release to compare them with. house_sweep says under `butler` whether a newer release is out.",
    },
  })
}

async function managePolicy(house: House, { args, key, turn }: McpCall): Promise<string> {
  const { agentRoot, agentName } = house
  if (args.action === "read") return JSON.stringify(readStewardPolicy(agentRoot))
  if (turn && !turn.owner) throw new Error(withCode("Nothing changed: the owner has to ask for a change to the policy in their own Telegram chat, and this turn isn't that.", "owner-request-required"))
  // On v1 a relayed request can't give a standing permission either, and here nothing says this one isn't relayed.
  if (!turn && args.action === "grant_routine_action") throw new Error(withCode(`Nothing changed: this version of the engine doesn't say which chat a call comes from, and only the owner's own may give a standing permission. Until it does, ${RESTART_WITH_APPROVAL} asks the owner each time.`, "owner-request-required"))
  const requestId = key ?? randomUUID()
  const { friendId, relationship } = await house.authority(requestId, "by the owner")
  return stewardPolicyToolDefinition.handler(args as Record<string, string>, {
    agentRoot, agentName,
    relationshipAuthorization: { ...relationship, requestId },
    currentSession: { friendId, channel: "telegram", key: turn?.session ?? "not said by the engine", sessionPath: "" },
  } as unknown as ToolContext)
}

/** The report says it came from the owner only when it did; the engineers treat any other as a lead to check. */
async function reportFailure(house: House, { args, turn }: McpCall): Promise<string> {
  const currentSession = turn ? { friendId: turn.owner ? (await house.owner().catch(() => null))?.id ?? null : null, channel: turn.session.split(":")[0], key: turn.session } : undefined
  return named("report_failure").handler(args as Record<string, string>, { agentRoot: house.agentRoot, currentSession } as unknown as ToolContext)
}

function toolsOf(house: House): HouseTool[] {
  const { agentRoot, agentName } = house
  const restart = named(RESTART)
  const direct = async (definition: ToolDefinition, { args, signal }: McpCall, more: object = {}): Promise<string> =>
    definition.handler(args as Record<string, string>, { agentRoot, agentName, signal, ...more } as unknown as ToolContext)

  return [
    ...unraidToolDefinitions.filter((definition) => definition.tool.function.name !== RESTART).map((definition): HouseTool => ({
      definition,
      annotations: definition.approvalPolicy ? { ...ASKS, idempotentHint: true } : READS,
      run: async (call) => {
        if (definition.tool.function.name === "sanctuary_get_install_state") return installState()
        const result = await direct(definition, call, { sanctuary: await house.sanctuary() })
        if (result.includes('"code":"unauthorized"')) house.keyRefused()
        return result
      },
    })),
    {
      definition: described({ ...restart, ax: { ...restart.ax, when: "Pick this when one named app is stuck or down and its logs show nothing a restart won't cure." } }, {
        description: `Restart one exact existing Sanctuary container under the owner's standing permission for it, without asking. Where there is none it restarts nothing and says so; ${RESTART_WITH_APPROVAL}, in a job, then asks the owner.`,
      }),
      // It acts, but only where the owner allowed it before, and it never asks. In a job it couldn't tell that the owner asked, so it stays in the chat.
      annotations: RECORDS, run: (call) => restartContainer(house, call, false),
    },
    {
      definition: described({ ...restart, ax: { ...restart.ax, when: `Pick this only after ${RESTART} said that no standing permission covers the app.` } }, {
        name: RESTART_WITH_APPROVAL, description: "Restart one exact existing Sanctuary container after the owner says yes. Your engine asks them, and nothing restarts before they answer.",
      }),
      annotations: ASKS, run: (call) => restartContainer(house, call, true),
    },
    { definition: stewardPolicyToolDefinition, annotations: RECORDS, family: ["key"], run: (call) => managePolicy(house, call) },
    { definition: houseSweepToolDefinition, annotations: { ...ACTS, idempotentHint: true }, run: () => sweepHouse(house) },
    { definition: digestTool, annotations: RECORDS, run: (call) => sendDigest(house, call) },
    // The engine lists tools once, so an app connected later must not be missing from a list of the allowed ones.
    { definition: described(withApps(callAppToolDefinition, appsFile(agentRoot))[0]!, { parameters: callAppToolDefinition.tool.function.parameters }), annotations: ACTS, run: (call) => direct(callAppToolDefinition, call) },
    // Its own check of the turn is v1's; here the root service and runHostCommand do that.
    { definition: { ...rootHostToolDefinition, authorize: undefined }, annotations: ACTS, family: true, run: runHostCommand },
    { definition: named("report_failure"), annotations: RECORDS, run: (call) => reportFailure(house, call) },
    { definition: named("failure_reports"), annotations: RECORDS, run: (call) => direct(named("failure_reports"), call) },
  ]
}

/** Whether the engine is set to ask a person before a call to a tool marked destructive (`requireApproval`). */
function engineAsks(agentRoot: string): boolean {
  const { mcpServers } = JSON.parse(fs.readFileSync(path.join(agentRoot, "agent.json"), "utf8")) as { mcpServers?: { butler?: { requireApproval?: unknown } } }
  return mcpServers?.butler?.requireApproval === true
}

export function createHouseTools(house: House): Pick<McpHandlers, "list" | "call"> {
  const { agentRoot, agentName } = house
  return {
    list: () => toolsOf(house).map(({ definition: { tool, ax }, annotations, family }): McpTool => ({
      name: tool.function.name, description: `${tool.function.description} ${ax.when}`, inputSchema: tool.function.parameters!, annotations,
      // The engine says whose turn a call comes from only to a tool that asks. This program passes it on to nobody.
      _meta: { "ouro.bot/wants-turn": true, ...(family ? { "ouro.bot/needs-family": family } : {}) },
    })),
    call: async (call) => {
      const tool = toolsOf(house).find(({ definition }) => definition.tool.function.name === call.name)
      if (!tool) return { text: `There is no tool ${call.name} here, so nothing ran.`, isError: true }
      const { definition, annotations } = tool
      const selection = { ordinary: [definition], engine: [] }
      // v1's own dispatcher checks the arguments, and hides every key saved for his apps in what comes back.
      const outcome = await executeTool(call.name, call.args as Record<string, string>, { agentName, agentRoot, toolSelection: selection, selectCurrentTools: () => selection } as unknown as ToolContext, async () => {
        if (annotations.destructiveHint && !engineAsks(agentRoot)) throw new Error(withCode("Nothing ran: this needs the owner's yes, and your engine isn't set to ask for it (mcpServers.butler in your agent.json has no requireApproval). Tell the owner.", "approval-not-set-up"))
        // In a chat with another agent, or a job handed off there, the engine's question goes to that agent, and its yes isn't the owner's.
        if (annotations.destructiveHint && (!call.turn || call.turn.chat.startsWith("a2a:"))) throw new Error(withCode("Nothing ran: this needs the owner's yes, which can't come from another agent's chat or a job handed off there. Tell the owner in their own chat with you what is wanted and why, and do it from there once they agree.", "owner-request-required"))
        return tool.run(call)
      })
      const text = V1_WORDS.reduce((words, [then, now]) => words.replaceAll(then, now), outcome.text)
      const code = text.startsWith('{"ok":true') ? undefined : /\(code: ([a-z0-9-]+)\)/u.exec(text)?.[1]
      const fix = definition.ax.errors.find((error) => error.code === code)?.fix
      return { text: fix ? `${text}\n${fix}` : text, isError: outcome.kind !== "handler_succeeded" }
    },
  }
}

export async function startToolsServer(input: Readable, output: Writable): Promise<void> {
  // His people's roles and the keys to hide come from his product, which v1's daemon loads on the image.
  loadProduct("butler", () => ({ product }))
  const house = createHouse(butlerOnDisk(getAgentBundlesRoot(), fs.existsSync) ?? "butler")
  await serveMcp({ version: butlerPackageVersion(), ...createHouseTools(house) }, input, output)
}

/* v8 ignore start -- the entry point; tools-server.test.ts starts the built file @preserve */
if (require.main === module) {
  // Only protocol messages may go to stdout.
  console.log = console.error
  void startToolsServer(process.stdin, process.stdout)
}
/* v8 ignore stop */
