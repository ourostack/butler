import { createHash, randomUUID } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { writeJsonAtomicSync } from "@ouro.bot/cli/heart/atomic-file"
import { emitNervesEvent } from "@ouro.bot/cli/nerves/runtime"
import { canonicalAuthorityJson } from "../heart/daemon/sanctuary-authority-codec"
import { validateHostProposalRequest, type HostCommandV1, type HostProposalRequestV1 } from "../heart/daemon/sanctuary-host-authority"
import type { RootHostCorrelation, RootHostOwnerPort, RootHostRegistration, RootHostStatus } from "../products/root-host-approval-port"

/** What a caller asks for. `command` is one exact program, or shell lines as text. */
export interface HostCommandRequest {
  command: string | HostCommandV1
  /** Shown to the owner on the card, so they know why they are asked. With `verification` the card has no room for it. */
  reason?: string
  timeoutMs?: number
  /** A file whose digest says that the command did what it should. */
  verification?: { path: string; expectedStateDigest: string }
  /** The caller's own name for this one ask. The same key gets the same outcome, however often it is asked. */
  key?: string
}

export interface HostCommandAnswer {
  key: string
  decision: "approved" | "denied" | "expired" | "no_recent_owner_message" | "invalid" | "busy" | "unavailable"
  /** Null when nobody can say yet. */
  ran: boolean | null
  exitCode?: number | null
  signal?: string | null
  timedOut?: boolean
  stdout?: string
  stderr?: string
  /** The output was longer than what is shown here. */
  outputCut?: boolean
  verified?: boolean | null
  uncertain?: string
  /** All of it in plain words, with what to do next. */
  message: string
}

interface HostCommandRecord {
  /** What was asked under this key, so another command can't borrow its outcome. */
  requestDigest: string
  /** Exactly what root is asked. It is on disk before root hears it, so the same ask can be repeated after a lost answer. */
  proposal: HostProposalRequestV1
  askedAt: number
  registration?: RootHostRegistration
  answer?: HostCommandAnswer
}

// Root takes the owner's message for five minutes, so an ask it hasn't heard by then can't become a card any more.
const ASK_LASTS_MS = 300_000
// The root service's own limits: a yes can be used for two minutes, and a command may take up to 15.
const YES_LASTS_MS = 120_000
const DEFAULT_TIMEOUT_MS = 60_000
// Time for root to stop a command that ran out of time, clean up after it and sign the receipt.
const CLEAN_UP_MS = 60_000
// A tap wakes the wait at once. This is only for what comes without one: running out, a finished command, a restart of root.
const LOOK_AGAIN_MS = 2_000
// Root answers in turn, and the longest thing it can be busy with is a one minute upload. Longer than this and it hangs.
const ROOT_HANGS_MS = 120_000
// Long enough for anyone to ask again about a command, short enough that old output doesn't pile up on disk.
const KEEP_MS = 7 * 24 * 60 * 60 * 1_000

const digest = (value: unknown): string => createHash("sha256").update(canonicalAuthorityJson(value)).digest("hex")

/** Root's card takes printable ASCII only, so a typographic quote or an accent mustn't be what stops an ask. */
export function printableReason(reason: string): string {
  return reason.normalize("NFKD").replace(/[\u2018\u2019]/gu, "'").replace(/[\u201c\u201d]/gu, "\"").replace(/[\u2013\u2014]/gu, "-")
    .replace(/\p{M}/gu, "").replace(/\s+/gu, " ").replace(/[^\x20-\x7e]/gu, "?").trim()
}

const REQUEST_FIELDS = ["command", "reason", "timeoutMs", "verification", "key"]

function proposalFor(request: HostCommandRequest, targetHost: string, owner: HostProposalRequestV1["ownerObservation"]): HostProposalRequestV1 {
  const unknown = Object.keys(request).filter((field) => !REQUEST_FIELDS.includes(field))
  if (unknown.length > 0) throw new Error(`there is no field ${unknown.join(", ")}`)
  if (typeof request.command === "string" && !request.command.trim()) throw new Error("the command is empty")
  const reason = printableReason(request.reason ?? "")
  const proposal = {
    targetHost,
    targetResource: request.verification ? request.verification.path : reason ? `host (why: ${reason})`.slice(0, 256) : "host",
    command: typeof request.command === "string"
      ? { kind: "script", interpreter: "/bin/sh", arguments: [], script: `${request.command.replace(/[ \t]+$/gmu, "").trim()}\n` }
      : request.command,
    workingDirectoryProfile: "host.root.v1",
    environmentProfile: "host.clean.v1",
    timeoutMs: request.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    verification: request.verification ? { profile: "file.digest.v1", expectedStateDigest: request.verification.expectedStateDigest } : null,
    ownerObservation: owner,
  }
  validateHostProposalRequest(proposal, targetHost)
  return proposal
}

/** Names this ask in root's permit. Made only from what is on record, so a repeat after a restart is the same one. */
function correlationFor(key: string, registration: RootHostRegistration): RootHostCorrelation {
  const signed = registration.registration.payload
  return {
    registrationId: registration.registrationId,
    residentFriendId: "owner",
    relationshipProfileId: "sanctuary-owner",
    relationshipProfileVersion: 1,
    requestId: `telegram-update:${signed.ownerUpdateId}`,
    sessionKey: `telegram:${signed.ownerChatId}`,
    sessionEventId: `telegram-message:${signed.ownerMessageId}`,
    residentApprovalId: `v2-host-${digest(key)}`,
    stewardPolicy: null,
  }
}

function finished(key: string, status: RootHostStatus): HostCommandAnswer {
  const receipt = status.receipt!.payload as {
    state: string; exitCode: number | null; signal: string | null; timedOut: boolean; outputOverflow: boolean
    stdoutBytes: number; stderrBytes: number; stdoutExcerpt: string; stderrExcerpt: string; errorCategory: string | null
    verificationAfter: { matches: boolean | null } | null
  }
  const answer: HostCommandAnswer = {
    key, decision: "approved", ran: true,
    exitCode: receipt.exitCode, signal: receipt.signal, timedOut: receipt.timedOut,
    stdout: receipt.stdoutExcerpt, stderr: receipt.stderrExcerpt,
    outputCut: receipt.outputOverflow || receipt.stdoutBytes > Buffer.byteLength(receipt.stdoutExcerpt) || receipt.stderrBytes > Buffer.byteLength(receipt.stderrExcerpt),
    verified: receipt.verificationAfter?.matches ?? null,
    message: "",
  }
  if (receipt.errorCategory !== null) {
    answer.ran = null
    answer.uncertain = `Root's runner failed (${receipt.errorCategory}), so the command may have run only in part.`
    answer.message = `The owner said yes, but it isn't clear what ran. ${answer.uncertain} Check the server before you ask again.`
  } else if (receipt.timedOut) {
    answer.message = "The owner said yes and it ran, but it was stopped when its time was up, so it may be half done."
  } else if (receipt.state === "ambiguous") {
    answer.uncertain = "The file that should show it worked isn't in the state you expected."
    answer.message = `The owner said yes and it ran. ${answer.uncertain}`
  } else {
    answer.message = receipt.state === "verified" ? "The owner said yes and it ran without an error." : "The owner said yes and it ran, but it ended with an error."
  }
  return answer
}

export interface HostCommands {
  ask(request: unknown): Promise<HostCommandAnswer>
  /** A tap on a card was seen, so there may be a decision. */
  wake(): void
  /** Goes on with the asks a restart cut off, so a yes given meanwhile still counts. */
  resume(): void
  stop(): void
}

/**
 * Asks the owner, through the root service, for a yes to one command, and has it run. Root keeps every rule: the owner's
 * message has to be recent, the owner's tap on root's own card is the only yes, and one yes runs one command once. So asking
 * root again is always safe, and that is how this recovers from a lost answer or a restart.
 */
export function createHostCommands(options: {
  port: RootHostOwnerPort
  filePath: string
  now?: () => number
  lookAgainMs?: number
  rootHangsMs?: number
}): HostCommands {
  const { port } = options
  const now = options.now ?? Date.now
  const lookAgainMs = options.lookAgainMs ?? LOOK_AGAIN_MS
  const rootHangsMs = options.rootHangsMs ?? ROOT_HANGS_MS
  const answered = <T>(request: Promise<T>): Promise<T> => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("the root service hangs")), rootHangsMs)
    request.then(resolve, reject).finally(() => clearTimeout(timer))
  })
  const running = new Map<string, { requestDigest: string; answer: Promise<HostCommandAnswer> }>()
  let stopped = false
  let wake = (): void => undefined

  const load = (): Record<string, HostCommandRecord> => existsSync(options.filePath)
    ? JSON.parse(readFileSync(options.filePath, "utf8")) as Record<string, HostCommandRecord> : {}
  const save = (key: string, record: HostCommandRecord): void => {
    const kept = Object.entries(load()).filter(([, old]) => now() - old.askedAt < KEEP_MS)
    writeJsonAtomicSync(options.filePath, { ...Object.fromEntries(kept), [key]: record })
  }
  const forget = (key: string): void => {
    const { [key]: _gone, ...others } = load()
    writeJsonAtomicSync(options.filePath, others)
  }
  const pause = (): Promise<void> => new Promise((resolve) => {
    const timer = setTimeout(resolve, lookAgainMs)
    wake = () => { clearTimeout(timer); resolve() }
  })

  /** Follows one card to its end. Every step can be repeated, so whatever fails is simply tried again. */
  async function follow(key: string, record: HostCommandRecord): Promise<HostCommandAnswer> {
    let { registration } = record
    while (!registration) {
      try {
        if (!await answered(port.refresh())) throw new Error("the root service isn't healthy")
        const found = { ...record, registration: await answered(port.registerOnce(record.proposal, digest(key))) }
        // On disk first: a card that isn't on record is never followed, so "nothing ran" stays true after a restart.
        save(key, found)
        record = found
        registration = found.registration
      } catch (error) {
        const code = String((error as { code?: unknown }).code)
        if (code === "request_key_used") {
          forget(key)
          return { key, decision: "invalid", ran: null, uncertain: "This key was used for an earlier ask, and what came of that isn't on record here any more. It may have run.", message: "This key was used for an earlier ask, which may have run. Nothing was asked now. Check the server, and use a new key for a new ask." }
        }
        // An answer from root itself is final. Anything else may be a lost answer to a card that is up, so the same ask goes again.
        if (/^(?:request_failed|telegram_)/u.test(code)) {
          forget(key)
          return { key, decision: "unavailable", ran: false, message: "Root didn't put the question to the owner. Nothing ran. If a card shows up all the same, a yes on it does nothing. Ask again in five minutes, with a new key." }
        }
        if (stopped || now() >= record.askedAt + ASK_LASTS_MS) {
          return { key, decision: "unavailable", ran: false, message: "The root service didn't answer, so it isn't known if the owner has been asked. Nothing ran. Ask again with the same key: that goes on with the same card if there is one, and never puts up a second." }
        }
        await pause()
      }
    }
    const settle = (answer: HostCommandAnswer): HostCommandAnswer => {
      // The owner's answer counts even if it can't be kept. Asked again, root gives it again.
      try { save(key, { ...record, answer }) } catch (error) {
        emitNervesEvent({ level: "error", component: "senses", event: "senses.v2_host_command_not_kept", message: "a host command's outcome could not be written down", meta: { reason: (error as Error).message } })
      }
      return answer
    }
    const giveUpAt = Date.parse(registration.expiresAt) + YES_LASTS_MS + Number(registration.registration.payload.timeoutMs) + CLEAN_UP_MS
    let seen: RootHostStatus["state"] | undefined
    // At least one look, also when the same key is asked for long after.
    for (;;) {
      try {
        const status = await answered(port.status(registration))
        seen = status.state
        if (status.state === "denied") return settle({ key, decision: "denied", ran: false, message: "The owner said no. Nothing ran. Don't ask for it again unless they bring it up." })
        if (status.state === "expired") {
          return settle({ key, decision: "expired", ran: false, message: status.decision
            ? "The owner said yes, but the yes ran out before the command could start. Nothing ran. They have to ask again."
            : "The owner didn't answer within five minutes. Nothing ran. If they still want it, they have to say so again." })
        }
        if (status.state === "executed") return settle(finished(key, status))
        if (status.state === "permitted" && status.execution === "reconciliation_required") break
        if (status.state === "approved") {
          await answered(port.refresh())
          await answered(port.execute(correlationFor(key, registration)))
          continue
        }
      } catch (error) {
        emitNervesEvent({ level: "warn", component: "senses", event: "senses.v2_host_command_retry", message: "root host command step failed; asking root again", meta: { category: (error as Error).name } })
      }
      if (stopped || now() >= giveUpAt) break
      await pause()
    }
    if (seen === "committed") return { key, decision: "unavailable", ran: false, message: "The wait for the owner was cut off before they decided. Nothing ran. Ask again with the same key to go on waiting." }
    const uncertain = "Root can't say yet whether the command ran or finished."
    return { key, decision: seen === undefined ? "unavailable" : "approved", ran: null, uncertain, message: `${uncertain} Check the server before you do anything else. Ask again with the same key to see if root knows by then; that never runs it twice.` }
  }

  function start(key: string, requestDigest: string, work: () => Promise<HostCommandAnswer>): Promise<HostCommandAnswer> {
    const answer = work().finally(() => running.delete(key))
    running.set(key, { requestDigest, answer })
    return answer
  }

  return {
    async ask(value) {
      const request = (typeof value === "object" && value !== null ? value : {}) as HostCommandRequest
      const key = typeof request.key === "string" && request.key ? request.key : randomUUID()
      const invalid = (why: string): HostCommandAnswer => ({ key, decision: "invalid", ran: false, message: `${why} Nothing was asked and nothing ran.` })
      const { key: _key, ...asked } = request
      let requestDigest: string
      try {
        proposalFor(request, port.pins.expectedTargetHost, { digest: `sha256:${"0".repeat(64)}`, updateId: 0, userId: "1", chatId: "1", messageId: "1" })
        requestDigest = digest(asked)
      } catch (error) {
        return invalid(`The root service wouldn't take this command (${(error as Error).message}). It takes a program by its full path with its arguments, or up to 2,048 bytes of shell lines in plain ASCII without tabs, and 1,000 to 900,000 for timeoutMs.`)
      }
      const live = running.get(key)
      const record = live ? undefined : load()[key]
      if ((live ?? record) && (live ?? record)!.requestDigest !== requestDigest) return invalid("This key was already used for another command.")
      if (live) return live.answer
      if (record) return record.answer ?? start(key, requestDigest, () => follow(key, record))
      if (running.size > 0) return { key, decision: "busy", ran: false, message: "Another command is still waiting for the owner or running, and root takes one at a time. Nothing was asked. Ask again when that one is done." }
      return start(key, requestDigest, async () => {
        const unavailable = (why: string): HostCommandAnswer => ({ key, decision: "unavailable", ran: false, message: `${why} Nothing ran.` })
        if (!await answered(port.refresh()).catch(() => false)) return unavailable("The root service isn't answering, so the owner can't be asked.")
        const owner = port.ownerMessage()
        if (!owner) return { key, decision: "no_recent_owner_message", ran: false, message: "The owner hasn't written in the last five minutes, so root won't ask them. Nothing ran. Ask them to write to you again, with what you want to run, and call this again within five minutes of their message." }
        const opened = { requestDigest, askedAt: now(), proposal: proposalFor(request, port.pins.expectedTargetHost, {
          digest: owner.observationDigest, updateId: owner.updateId, userId: owner.userId, chatId: owner.chatId, messageId: owner.messageId!,
        }) }
        save(key, opened)
        return follow(key, opened)
      })
    },
    wake: () => wake(),
    resume() {
      for (const [key, record] of Object.entries(load())) {
        if (!record.answer) void start(key, record.requestDigest, () => follow(key, record))
      }
    },
    stop() {
      stopped = true
      wake()
    },
  }
}
