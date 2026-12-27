import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ButlerGatewayTransport } from "../../products/telegram-authority-transport"
import { noteTelegramStarted, telegramStarted } from "../../products/telegram-started"

let folder: string
let file: string
beforeEach(() => { folder = fs.mkdtempSync(path.join(os.tmpdir(), "telegram-started-")); file = path.join(folder, "started") })
afterEach(() => { fs.rmSync(folder, { recursive: true, force: true }) })

describe("the note that his Telegram finished starting", () => {
  it("is made the first time he asks for messages, and by nothing before that", async () => {
    const request = vi.fn(async () => [])
    const transport = noteTelegramStarted({ api: { request, stop: vi.fn() } } as unknown as ButlerGatewayTransport, file)
    await transport.api.request("sendMessage", { text: "recovered" })
    expect(telegramStarted(file)).toBeNull()

    const signal = new AbortController().signal
    await expect(transport.api.request("getUpdates", { offset: 1 }, signal)).resolves.toEqual([])
    expect(request).toHaveBeenLastCalledWith("getUpdates", { offset: 1 }, signal)
    expect(telegramStarted(file)).toEqual({ pid: String(process.pid), at: fs.statSync(file).mtimeMs })

    fs.rmSync(file)
    await transport.api.request("getUpdates", {})
    expect(telegramStarted(file)).toBeNull()
  })

  it("never keeps him from Telegram when it can't be made, and passes a stop on", async () => {
    const api = { request: vi.fn(async () => ["message"]), stop: vi.fn() }
    const transport = noteTelegramStarted({ api } as unknown as ButlerGatewayTransport, path.join(folder, "missing", "started"))
    await expect(transport.api.request("getUpdates", {})).resolves.toEqual(["message"])
    transport.api.stop()
    expect(api.stop).toHaveBeenCalledOnce()
  })

  it("says nobody has when no process of this container noted it", () => {
    expect(telegramStarted()).toBeNull()
  })
})
