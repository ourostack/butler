import type { Command, Runner, Running } from "../../v2/keep-running"

/** Programs that end when the test says so, and a clock that jumps ahead by each pause. */
export function fakeRunner() {
  const started: { command: Command; end(how: string, code?: number | null): void; signals: string[] }[] = []
  const said: string[] = []
  const pauses: number[] = []
  let time = 0
  const runner: Runner = {
    run: (command): Running => {
      let end!: (value: { code: number | null; how: string }) => void
      const ended = new Promise<{ code: number | null; how: string }>((resolve) => { end = resolve })
      const signals: string[] = []
      started.push({ command, end: (how, code = null) => end({ code, how }), signals })
      return { ended, stop: (signal) => { signals.push(signal); end({ code: null, how: signal }) } }
    },
    sleep: async (milliseconds) => { pauses.push(milliseconds); time += milliseconds },
    now: () => time,
    say: (line) => { said.push(line) },
  }
  return { runner, started, said, pauses, pass: (milliseconds: number) => { time += milliseconds } }
}

/** Lets everything that can go on do so. */
export const settled = () => new Promise((resolve) => setTimeout(resolve, 5))
