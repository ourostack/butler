import { spawn } from "node:child_process"

/** A program that was started. `ended` says how it ended, and `code` is null when it was killed or never started. */
export interface Running { ended: Promise<{ code: number | null; how: string }>; stop(signal: NodeJS.Signals): void }
export type Command = [file: string, ...args: string[]]
export interface Runner {
  run(command: Command): Running
  sleep(milliseconds: number): Promise<void>
  now(): number
  say(line: string): void
}

/** Runs a program with this one's output, so what it says is in the container's log. */
export function runCommand([file, ...args]: Command, env: NodeJS.ProcessEnv): Running {
  const child = spawn(file, args, { stdio: ["ignore", "inherit", "inherit"], env })
  return {
    ended: new Promise((resolve) => {
      child.once("error", (error) => resolve({ code: null, how: error.message }))
      child.once("exit", (code, signal) => resolve({ code, how: signal ?? `exit code ${code}` }))
    }),
    stop: (signal) => { child.kill(signal) },
  }
}

const FIRST_PAUSE_MS = 1_000
/** A minute: soon enough for a person waiting, and slow enough that one that can't start costs nothing. */
const LONGEST_PAUSE_MS = 60_000

/** Asks again every `everyMs` until there is an answer. One that fails has none yet. */
export async function until<T>(look: () => T | Promise<T>, runner: Pick<Runner, "sleep">, everyMs = 500): Promise<NonNullable<T>> {
  for (;;) {
    const found = await Promise.resolve().then(look).catch(() => undefined)
    if (found) return found
    await runner.sleep(everyMs)
  }
}

export interface Kept {
  /** Ends what runs now; it is started again. */
  restart(): void
  /** Ends it for good, and answers once it has. */
  stop(signal: NodeJS.Signals): Promise<void>
}

/**
 * Keeps a program running: v2 has nobody to do that on a Linux machine without systemd. One that ends is started again after a
 * pause that doubles up to a minute, and starts over once it has lasted that long. `command` answers when it may start, each
 * time anew, or null when he doesn't use it.
 */
export function keepRunning(name: string, command: () => Promise<Command | null>, runner: Runner): Kept {
  let running: Running | null = null
  let stopped = false
  const keep = async (): Promise<void> => {
    for (let pause = FIRST_PAUSE_MS; ; pause = Math.min(pause * 2, LONGEST_PAUSE_MS)) {
      let how: string
      let began = runner.now()
      try {
        const next = await command()
        if (!next || stopped) return
        began = runner.now()
        running = runner.run(next)
        how = (await running.ended).how
      } catch (error) { how = (error as Error).message }
      running = null
      if (stopped) return
      if (runner.now() - began >= LONGEST_PAUSE_MS) pause = FIRST_PAUSE_MS
      runner.say(`${name} ended (${how}). Starting it again in ${pause / 1_000} s`)
      await runner.sleep(pause)
    }
  }
  void keep()
  return {
    restart: () => { running?.stop("SIGTERM") },
    stop: async (signal) => {
      stopped = true
      const last = running
      last?.stop(signal)
      await last?.ended
    },
  }
}
