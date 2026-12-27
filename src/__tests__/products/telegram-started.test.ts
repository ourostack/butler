import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ButlerGatewayTransport } from "../../products/telegram-authority-transport"
import { noteTelegramStarted, telegramStartedPid } from "../../products/telegram-started"

let folder: string
let file: string
beforeEach(() => { folder = fs.mkdtempSync(path.join(os.tmpdir(), "telegram-started-")); file = path.join(folder, "started") })
afterEach(() => { fs.rmSync(folder, { recursive: true, force: true }) })

describe("the note that his Telegram finished starting", () => {
  it("is made the first time he asks for messages, and by nothing before that", async () => {
    const request = vi.fn(async () => [])
    const transport = noteTelegramStarted({ api: { request, stop: vi.fn() } } as unknown as ButlerGatewayTransport, file)
    await transport.api.request("sendMessage", { text: "recovered" })
    expect(telegramStartedPid(file)).toBeNull()

    const signal = new AbortController().signal
    await expect(transport.api.request("getUpdates", { offset: 1 }, signal)).resolves.toEqual([])
    expect(request).toHaveBeenLastCalledWith("getUpdates", { offset: 1 }, signal)
    expect(telegramStartedPid(file)).toBe(String(process.pid))

    fs.rmSync(file)
    await transport.api.request("getUpdates", {})
    expect(telegramStartedPid(file)).toBeNull()
  })

  it("says nobody has when no process of this container noted it", () => {
    expect(telegramStartedPid()).toBeNull()
  })
})
