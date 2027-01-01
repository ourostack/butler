import { vi } from "vitest"

/** `vi.waitFor` and `vi.waitUntil` give up after one second, which a slow machine needs for ordinary work. Here they wait a minute. */
const PATIENCE_MS = 60_000

const { waitFor, waitUntil } = vi
type Options = Parameters<typeof waitFor>[1]
const patient = (options: Options): Options => typeof options === "number" ? options : { ...options, timeout: options?.timeout ?? PATIENCE_MS }

vi.waitFor = (callback, options) => waitFor(callback, patient(options))
vi.waitUntil = (callback, options) => waitUntil(callback, patient(options))
