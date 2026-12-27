import * as fs from "node:fs"
import { emitNervesEvent } from "@ouro.bot/cli/nerves/runtime"
import type { ButlerGatewayTransport } from "./telegram-authority-transport"

/** Shared memory starts empty with the container, so a note here is never one an earlier container's process left. */
const STARTED_FILE = "/dev/shm/butler-telegram-started"

/** Notes which process it is the first time his Telegram asks for messages, the last step of its start. The container's health check reads it. */
export function noteTelegramStarted(transport: ButlerGatewayTransport, file = STARTED_FILE): ButlerGatewayTransport {
  const { api } = transport
  let noted = false
  return {
    ...transport,
    api: {
      request: (method, body, signal) => {
        if (method === "getUpdates" && !noted) {
          noted = true
          fs.writeFileSync(file, String(process.pid), { mode: 0o600 })
          emitNervesEvent({ component: "senses", event: "senses.butler_telegram_started", message: "the Butler's Telegram finished starting", meta: { pid: process.pid } })
        }
        return api.request(method, body, signal)
      },
      stop: () => api.stop(),
    },
  }
}

/** The process that last noted it had started, or null when none has since the container did. */
export function telegramStartedPid(file = STARTED_FILE): string | null {
  try { return fs.readFileSync(file, "utf8") } catch { return null }
}
