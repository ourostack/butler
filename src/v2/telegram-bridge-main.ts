#!/usr/bin/env node
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { emitNervesEvent } from "@ouro.bot/cli/nerves/runtime"
import { openSanctuaryResidentAuthority } from "../senses/sanctuary-authority-resident"
import { createHostCommands } from "./host-command"
import { createUpdateFeed, startTelegramBridge } from "./telegram-bridge"

/**
 * Starts the bridge for the v2 engine's Telegram sense: pins and socket from the root service, files in
 * `~/.ouro-cli/v2`. The caller stops it with the returned `stop`.
 */
export async function runTelegramBridge(options: {
  home: string
  open: typeof openSanctuaryResidentAuthority
}): Promise<{ url: string; stop(): Promise<void> }> {
  const directory = path.join(options.home, ".ouro-cli", "v2")
  // The agent keeps no Telegram token; the pins are public and the signing is root's.
  const { credentials, authorityTransport: transport } = options.open({}, {}, { ownerMessageOutlivesSettlement: true })
  const hostCommands = createHostCommands({ port: transport.hostApproval!, filePath: path.join(directory, "host-commands.json") })
  const feed = createUpdateFeed({ transport, filePath: path.join(directory, "updates.json"), onHostTap: () => hostCommands.wake() })
  const bridge = await startTelegramBridge({ transport, hostCommands, feed, ownerChatId: credentials.authorizedChatId, directory })
  hostCommands.resume()
  return {
    url: bridge.url,
    stop: async () => {
      hostCommands.stop()
      await bridge.close()
      transport.api.stop!()
    },
  }
}

/* v8 ignore start -- the process entry; what it starts is tested through runTelegramBridge @preserve */
if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === __filename) {
  void runTelegramBridge({ home: os.homedir(), open: openSanctuaryResidentAuthority }).then(({ stop }) => {
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { void stop().then(() => process.exit(0)) })
  }).catch((error) => {
    emitNervesEvent({ level: "error", component: "senses", event: "senses.v2_bridge_failed", message: "Telegram bridge could not start", meta: { reason: error instanceof Error ? error.message : "unknown" } })
    process.stderr.write(`Telegram bridge could not start: ${error instanceof Error ? error.message : "unknown"}\n`)
    process.exitCode = 1
  })
}
/* v8 ignore stop */
