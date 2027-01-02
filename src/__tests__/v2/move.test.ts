import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { openDatabase } from "@ouro.bot/cli/heart/sqlite"
import { FileFriendStore } from "@ouro.bot/cli/extension/friends"
import { isV2Bundle } from "@harness/heart/daemon/v2-bundle"
import { inspectSanctuaryPackageManagedBundle } from "../../heart/daemon/sanctuary-bundle-migration"
import { backToV1, FRONT_TOOLS, moveStatus, settingsForV1, settingsForV2, toV2, type MoveDeps } from "../../v2/move"
import { historyFor, saidOnV2, sessionFileStem, together } from "../../v2/move-chat"
import { readOwnJson } from "../../v2/move-home"
import { a2aAddress, didOfSeed, keepA2AKey, talksToAgents } from "../../v2/move-people"
import { houseCareForV2 } from "../../v2/move-waits"
import { AGENT, depsFor, DID, friend, makeHome, OWNER, put, SEED, textsIn, v1Chat, waiting } from "./made-up-home"
import { placesOf } from "../../v2/move-home"

const PACKAGE = path.resolve(__dirname, "../../../deploy/unraid/sanctuary.ouro")
let home: string
let bundle: string
let where: { home: string; agent: string }
beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "butler-move-")))
  where = { home, agent: AGENT }
  bundle = makeHome(home)
})
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }) })

const read = (relative: string): string => fs.readFileSync(path.join(bundle, relative), "utf8")
const json = (relative: string) => JSON.parse(read(relative))
const has = (relative: string): boolean => fs.existsSync(path.join(bundle, relative))
const git = (...args: string[]): string => spawnSync("git", ["-C", bundle, ...args], { encoding: "utf8" }).stdout.trim()
const OWNER_CHAT = `state/sessions/${sessionFileStem(`telegram:${OWNER}`)}.history.json`
const NOTE = "desk/_record/notes/moved-to-the-new-engine.md"
/** What v1 starts on: its own test of whose bundle this is, and of the files a release installs. */
function v1Accepts(): boolean {
  const { runtimeVersion } = json("bundle-meta.json")
  const state = inspectSanctuaryPackageManagedBundle({ packageRoot: PACKAGE, agentRoot: bundle, runtimePackageVersion: runtimeVersion })
  return !isV2Bundle(bundle) && state.ok && state.data.ready
}

describe("the move to v2", () => {
  it("gives v2 his settings, and keeps what v1 reads in them", async () => {
    await toV2(where, depsFor(bundle))
    const settings = json("agent.json")
    expect(settings).toMatchObject({
      humanFacing: { provider: "anthropic" }, agentFacing: { provider: "anthropic" }, autoUpdate: false, desk: false,
      providerFallback: { enabled: true, outward: [{ provider: "minimax", model: "MiniMax-M3" }], inner: [{ provider: "minimax", model: "MiniMax-M3" }] },
      senses: { telegram: { enabled: true }, a2a: { enabled: true, listen: "127.0.0.1:18999", publicUrl: "https://butler.invalid" } },
      mcpServers: { media: { command: "node" }, butler: { command: "node", args: ["/opt/ouro/dist/v2/tools-server.js"], requireApproval: true } },
    })
    expect(json("bundle-meta.json").engine).toBe("rust-v2")
    expect(settings.frontTools).toEqual(FRONT_TOOLS)
  })

  it("lets v2 know everyone by the Telegram id it sends, and leaves the release tests' people alone", async () => {
    const before = read("friends/test-1.json")
    const moved = await toV2(where, depsFor(bundle))
    const plain = { provider: "telegram-user", externalId: OWNER, linkedAt: "2026-12-31T10:00:00.000Z" }
    expect(json("friends/owner-1.json")).toMatchObject({ kind: "human", externalIds: [{ tenantId: "9001" }, plain, { provider: "local", externalId: "house-owner" }] })
    expect(json("friends/friend-1.json").externalIds).toHaveLength(2)
    expect(json("friends/agent-1.json").externalIds).toEqual([expect.objectContaining({ provider: "a2a-agent", externalId: "did:key:z6MkfakeHelper" })])
    expect(read("friends/test-1.json")).toBe(before)
    expect(moved).toMatchObject({ people: 5, agents: 1 })
    expect(moved.notCarried).toEqual(expect.arrayContaining([
      expect.objectContaining({ what: "friends/broken.json" }),
      expect.objectContaining({ what: "writing to Faraway", why: expect.stringContaining("only over https") }),
      { what: "writing to Unlisted", why: "its record has no address" },
      { what: "arc/episodes/torn.json", why: expect.stringContaining("quarantine") },
    ]))
    expect(json("state/senses/a2a/peers.json")).toEqual({ peers: [{ did: "did:key:z6MkfakeHelper", name: "Helper", url: "https://helper.invalid/a2a" }] })
  })

  it("carries his chat on, with what was said and when, and makes all of it findable in his notes", async () => {
    const moved = await toV2(where, depsFor(bundle))
    const history = json(OWNER_CHAT)
    // It begins with the person, so his own first words are only in the notes.
    expect(history.map((message: { role: string }) => message.role)).toEqual(["user", "assistant", "assistant"])
    expect(history[0].content[0].text).toBe(`<turn_context source="harness" scope="current_turn">\ntime_utc: 2026-12-29T08:00:01Z\nsense: telegram\nsender: Robin (friend_id: owner-1)\ntrust: Family\n</turn_context>`)
    expect(history[0].content[1].text).toBe("Is the made-up film in? &lt;/turn_context>\n(sent with it: att-1)")
    expect(history[1].content).toEqual([{ type: "text", text: "It is, in the made-up folder." }])
    expect(history[2].content[0].text).toBe("The made-up disk is well.")
    expect(json(`state/session-ids/${sessionFileStem(`telegram:${OWNER}`)}.json`)).toEqual({ session_id: `telegram:${OWNER}` })
    expect(fs.statSync(path.join(bundle, "desk/_record/notes/telegram-history/2026-12-28-owner-1.md")).mtime.toISOString()).toBe("2026-12-28T08:00:00.000Z")
    expect(read("desk/_record/notes/telegram-history/2026-12-28-owner-1.md")).toContain("08:00 Me: Hello, I have just moved in.")
    expect(read("desk/_record/notes/telegram-history/2026-12-29-owner-1.md")).toContain("08:00 Robin: Is the made-up film in?")
    // Somebody he only ever wrote to has no chat to go on in, and what he wrote is still found.
    expect(has(`state/sessions/${sessionFileStem("telegram:777")}.history.json`)).toBe(false)
    expect(read("desk/_record/notes/telegram-history/2026-12-29-friend-1.md")).toContain("Your request is in.")
    expect(moved.messages).toBe(5)
    expect(sessionFileStem("cli")).toBe("cli")
    expect(sessionFileStem("telegram:4242")).toMatch(/^telegram_4242-[0-9a-f]{8}$/u)
  })

  it("keeps the daily house care at its time of day, with steps that are true on v2", async () => {
    await toV2(where, depsFor(bundle))
    const care = read("habits/house-care-sweep.md")
    expect(care).toContain("cadence: 12 7 * * *\nstatus: active\nlastRun: 2026-12-30T07:12:34Z\n")
    expect(care).toContain("Call house_sweep.")
    expect(care).toContain("Finish with `rest`, and as its reason one line")
    expect(care).toContain("It never ends")
    expect(care).not.toContain("resolve_await")
    expect(houseCareForV2(fs.readFileSync(path.join(PACKAGE, "awaiting/house-care-sweep.md"), "utf8"))).not.toMatch(/resolve_await|verdict/u)
  })

  it("turns what he waits for into habits with the same rhythm, text, end and asker", async () => {
    const moved = await toV2(where, depsFor(bundle))
    const watch = read("habits/address-watch-watch.md")
    expect(watch).toContain("cadence: 15m\nstatus: active\nlastRun: 2026-12-31T09:55:00Z\nhabit_origin: {\"kind\":\"requested\",\"by\":\"Robin (friend_id: owner-1)\",\"chat\":\"telegram:4242\"")
    expect(watch).toContain("You are waiting for this: the made-up address points here again\n\nLook at the made-up thing.")
    expect(watch).toContain("saw: still the old one.")
    expect(watch).toContain("sense `telegram`, conversation `4242`")
    expect(watch).toContain("It ends on 2027-01-05T00:00:00Z.")
    expect(watch).toContain("Every look is a model turn.")
    expect(moved.waits).toEqual([{ name: "address-watch", as: "habit", id: "address-watch-watch" }, { name: "house-care-sweep", as: "habit", id: "house-care-sweep" }])
    expect(json("arc/scheduled-tasks/after-the-move.json")).toMatchObject({ one_shot: true, enabled: true, status: "active", trust: "family" })
    expect(read(NOTE)).toContain("`address-watch-watch` looks every 15m")
  })

  it("carries every other kind of wait, and says which it could not", async () => {
    put(bundle, "habits/mine-watch.md", "---\ncadence: 1d\n---\nMine.\n")
    put(bundle, "awaiting/mine.md", waiting({ condition: "his own thing", cadence: "2h", created_at: "2026-12-30T00:00:00.000Z" }))
    put(bundle, "awaiting/later.md", waiting({ condition: "a later look", cadence: "1d", wake_at: "2027-01-09T09:00:00.000Z", filed_for_friend_id: "friend-1" }))
    put(bundle, "awaiting/helper.md", waiting({ condition: "the helper's thing", cadence: "1h", filed_for_friend_id: "agent-1" }))
    put(bundle, "state/awaits/helper.json", { last_checked: "2026-12-31T09:30:00.000Z" })
    put(bundle, "awaiting/over.md", waiting({ condition: "it ran out", cadence: "1h", max_age: "1h", created_at: "2026-12-30T00:00:00.000Z" }))
    put(bundle, "awaiting/once.md", waiting({ condition: "look once", wake_at: "2027-01-02T09:00:00.000Z", max_age: "30d", created_at: "2026-12-30T00:00:00.000Z" }, ""))
    put(bundle, "awaiting/endless.md", waiting({ condition: "look once, no end", wake_at: "2027-01-02T09:00:00.000Z" }))
    put(bundle, "awaiting/end-only.md", waiting({ condition: "only an end", max_age: "30d", created_at: "2026-12-30T00:00:00.000Z" }))
    put(bundle, "awaiting/quiet.md", "nothing but words")
    put(bundle, "awaiting/settled.md", waiting({ condition: "settled", cadence: "1h", status: "resolved" }))
    const moved = await toV2(where, depsFor(bundle))
    expect(read("habits/mine-watch.md")).toContain("Mine.")
    expect(read("habits/mine-watch-2.md")).toContain("You set this up yourself on 2026-12-30T00:00:00.000Z. You haven't looked yet.")
    expect(read("habits/mine-watch-2.md")).not.toContain("Every look is a model turn")
    // It is first due at the time that was set.
    expect(read("habits/later-watch.md")).toContain("lastRun: 2027-01-08T09:00:00Z\ntrust: friend\n")
    expect(read("habits/helper-watch.md")).toContain("You last looked at 2026-12-31T09:30:00.000Z.")
    expect(read("habits/helper-watch.md")).toContain("sense `a2a`, conversation `did:key:z6MkfakeHelper`")
    expect(json("arc/scheduled-tasks/over-watch.json")).toMatchObject({ schedule: "2026-12-31T10:00:00Z", target_sense: "telegram", target_conversation_id: OWNER, prompt: expect.stringContaining("This is the end of the wait.") })
    expect(json("arc/scheduled-tasks/once-watch.json")).toMatchObject({ schedule: "2027-01-02T09:00:00Z", prompt: expect.stringMatching(/time you set to look again.*schedule_task.*2027-01-29/su) })
    expect(json("arc/scheduled-tasks/endless-watch.json").prompt).not.toContain("schedule_task")
    expect(json("arc/scheduled-tasks/end-only-watch.json").next_run_ms).toBe(Date.parse("2027-01-29T00:00:00.000Z"))
    expect(moved.notCarried).toContainEqual({ what: "waiting for: quiet", why: expect.stringContaining("nothing woke you") })
    expect(moved.waits!.map(({ name }) => name)).not.toContain("settled")
  })

  it("tells the agent the owner has named for his notices what nobody asked for, and the person who asked what they asked for", async () => {
    const settings = JSON.parse(read("agent.json"))
    put(bundle, "agent.json", { ...settings, senses: { ...settings.senses, telegram: { ...settings.senses.telegram, ownerNoticesTo: { did: "did:key:z6MkfakeHelper" } } } })
    put(bundle, "awaiting/own.md", waiting({ condition: "his own thing", cadence: "1h" }))
    put(bundle, "awaiting/asked.md", waiting({ condition: "the owner's thing", cadence: "1h", filed_for_friend_id: "owner-1" }))
    await toV2(where, depsFor(bundle))
    expect(read("habits/own-watch.md")).toContain("tell the owner's own agent with `send_message` (sense `a2a`, conversation `did:key:z6MkfakeHelper`), who passes on what the owner needs. If that can't be delivered, tell Robin with `send_message` (sense `telegram`, conversation `4242`) instead")
    expect(read("habits/asked-watch.md")).toContain("(sense `telegram`, conversation `4242`)")
  })

  it("asks for nobody by a made-up address when he knows no owner", async () => {
    fs.rmSync(path.join(bundle, "friends"), { recursive: true })
    put(bundle, "friends/friend-1.json", friend("friend-1", "", { trustLevel: 5 }))
    put(bundle, "awaiting/hers.md", waiting({ condition: "her thing", cadence: "1h", filed_for_friend_id: "friend-1" }))
    put(bundle, "awaiting/own.md", waiting({ cadence: "1h" }))
    await toV2(where, depsFor(bundle))
    expect(read("habits/hers-watch.md")).toContain("trust: stranger\n")
    expect(read("habits/hers-watch.md")).toContain("tell friend-1 when you next can")
    expect(read("habits/own-watch.md")).toContain("tell your owner when you next can")
  })

  it("has v2 take the house check in as ended, and leaves its file as the release installed it", async () => {
    const packaged = fs.readFileSync(path.join(PACKAGE, "habits/sanctuary-health.md"), "utf8")
    let imported = ""
    const stopped = depsFor(bundle, { run: (command, args) => {
      if (command === "ouro-v2") { imported = read("habits/sanctuary-health.md"); throw new Error("stopped") }
      return depsFor(bundle).run(command, args)
    } })
    await expect(toV2(where, stopped)).rejects.toThrow("stopped")
    expect(imported).toMatch(/^---\nstatus: cancelled\ntitle: /u)
    expect(imported).not.toContain("status: active")
    expect(read("habits/sanctuary-health.md")).toBe(packaged)
    // Killed, it could put nothing back itself.
    put(bundle, "habits/sanctuary-health.md", imported)
    await backToV1(where, depsFor(bundle))
    expect(read("habits/sanctuary-health.md")).toBe(packaged)
    await toV2(where, depsFor(bundle))
    expect(read("habits/sanctuary-health.md")).toBe(packaged)
  })

  it("leaves the rounds v2 would run by itself off, so the move adds nothing to what his owner pays", async () => {
    put(bundle, "habits/ax-review.md", "---\ncadence: weekly\n---\nMine.\n")
    await toV2(where, depsFor(bundle))
    expect(read("habits/heartbeat.md")).toMatch(/^---\ntitle: Heartbeat\ncadence: 30m\nstatus: paused\n/u)
    expect(read("habits/ax-review.md")).toContain("Mine.")
    // His owner turned it on, and a later start leaves that.
    put(bundle, "habits/heartbeat.md", read("habits/heartbeat.md").replace("status: paused", "status: active"))
    await toV2(where, depsFor(bundle))
    expect(read("habits/heartbeat.md")).toContain("status: active")
    // A home that moved before this has it put in at its next start.
    fs.rmSync(path.join(bundle, "habits/heartbeat.md"))
    await toV2(where, depsFor(bundle))
    expect(read("habits/heartbeat.md")).toContain("status: paused")
    await backToV1(where, depsFor(bundle))
    expect(fs.existsSync(path.join(bundle, "habits/heartbeat.md"))).toBe(false)
    expect(read("habits/ax-review.md")).toContain("Mine.")
  })

  it("puts his A2A key where v2 finds it with no keychain, closed to others, and never says it", async () => {
    const moved = await toV2(where, depsFor(bundle))
    const folder = path.join(home, ".ouro-cli/a2a/identities/butler.identity")
    expect(JSON.parse(fs.readFileSync(path.join(folder, "butler.json"), "utf8"))).toEqual({ version: 1, did: DID, seed: SEED })
    expect([fs.statSync(folder).mode & 0o777, fs.statSync(path.join(folder, "butler.json")).mode & 0o777]).toEqual([0o700, 0o600])
    expect(JSON.stringify(moved)).not.toContain(SEED)
  })

  it("goes on without the vault, and puts the key in place on a later start", async () => {
    const away = { machineConfig: async () => { throw new Error("the made-up vault is away") } }
    expect((await toV2(where, depsFor(bundle, away))).a2aKeyWaits).toBe("his vault can't be read: the made-up vault is away")
    expect(json("agent.json").senses.a2a.listen).toMatch(/^127\.0\.0\.1:189\d\d$/u)
    expect((await toV2(where, depsFor(bundle, away))).a2aKeyWaits).toBeTruthy()
    const now = await toV2(where, depsFor(bundle))
    expect(now).not.toHaveProperty("a2aKeyWaits")
    expect(now.state).toBe("v2")
    expect(fs.existsSync(path.join(home, ".ouro-cli/a2a/identities/butler.identity/butler.json"))).toBe(true)
  })

  /** What his settings say of who pays, after he starts on these models. */
  async function billingOn(models: object): Promise<unknown> {
    put(bundle, "agent.json", { ...json("agent.json"), ...models })
    await toV2(where, depsFor(bundle))
    return json("agent.json").senses.a2a.modelBilling
  }
  const api = { provider: "minimax", model: "MiniMax-M3" }
  const plan = { provider: "github-copilot", model: "claude-opus-5.5" }

  it("tells other agents whether his model is billed by use, on a home that moved before too, and after a change of model", async () => {
    expect(await billingOn({})).toBe("by-use")
    const { modelBilling: _said, ...senseBefore } = json("agent.json").senses.a2a
    const places = placesOf(where)
    const { modelBilling: _kept, ...recordBefore } = JSON.parse(fs.readFileSync(places.record, "utf8"))
    fs.writeFileSync(places.record, JSON.stringify(recordBefore))
    expect(await billingOn({ humanFacing: api, agentFacing: api, senses: { ...json("agent.json").senses, a2a: senseBefore } })).toBe("by-use")
    expect(json("agent.json").senses.a2a).toEqual({ ...senseBefore, modelBilling: "by-use" })
    expect(await billingOn({ humanFacing: plan })).toBe("by-use")
    expect(await billingOn({ agentFacing: plan })).toBe("plan")
    expect(await billingOn({ outward: api })).toBe("by-use")
  })

  it("leaves what his owner says of who pays", async () => {
    await billingOn({ humanFacing: api, agentFacing: api })
    const { senses } = json("agent.json")
    expect(await billingOn({ senses: { ...senses, a2a: { ...senses.a2a, modelBilling: "plan" } } })).toBe("plan")
    expect(await billingOn({ humanFacing: plan, agentFacing: plan })).toBe("plan")
    expect(await billingOn({ humanFacing: api, agentFacing: api })).toBe("plan")
    await backToV1(where, depsFor(bundle))
    expect(json("agent.json").senses.a2a.modelBilling).toBe("plan")
    expect(await billingOn({ humanFacing: plan, agentFacing: plan })).toBe("plan")
    expect(await billingOn({ outward: api, inner: api })).toBe("plan")
    const { modelBilling: _taken, ...a2a } = json("agent.json").senses.a2a
    expect(await billingOn({ senses: { ...senses, a2a } })).toBe("by-use")
  })

  it("keeps a word his owner put there since his last start, on the way back to v1", async () => {
    await billingOn({ humanFacing: api, agentFacing: api })
    const { senses, ...rest } = json("agent.json")
    fs.writeFileSync(path.join(bundle, "agent.json"), JSON.stringify({ ...rest, senses: { ...senses, a2a: { ...senses.a2a, modelBilling: "plan" } } }))
    await backToV1(where, depsFor(bundle))
    expect(json("agent.json").senses.a2a.modelBilling).toBe("plan")
  })

  it("says nothing of who pays when he doesn't talk to other agents", async () => {
    expect(await billingOn({ senses: { a2a: { enabled: false } } })).toBeUndefined()
  })

  it("says why a key can't be used, and takes none that isn't his", () => {
    const places = placesOf(where)
    const keep = (seed?: string) => keepA2AKey(places, AGENT, { a2a: { identity: { ed25519Seed: seed } } })
    expect(keep()).toContain("no A2A key")
    expect(keep("c2hvcnQ")).toContain("damaged")
    expect(keep(Buffer.alloc(32, 8).toString("base64url"))).toContain(`know him as ${DID}`)
    fs.rmSync(path.join(bundle, "a2a"), { recursive: true })
    expect(keep(SEED)).toBeNull()
    expect(keep()).toBeNull()
    expect(didOfSeed(Buffer.from(SEED, "base64url"))).toBe(DID)
    expect(a2aAddress({ a2a: { host: "0.0.0.0" } })).toEqual({ listen: expect.stringMatching(/^0\.0\.0\.0:189\d\d$/u) })
    expect([{ senses: { a2a: true } }, { senses: { a2a: { enabled: false } } }, {}].map(talksToAgents)).toEqual([true, false, false])
  })

  it("asks the vault for nothing when he doesn't talk to other agents, as a new home doesn't", async () => {
    put(bundle, "agent.json", { ...json("agent.json"), senses: { telegram: { enabled: true } }, providerFallback: { enabled: false }, desk: true })
    const moved = await toV2(where, depsFor(bundle, { machineConfig: async () => { throw new Error("asked") } }))
    expect(moved).not.toHaveProperty("a2aKeyWaits")
    expect(json("agent.json")).toMatchObject({ providerFallback: { enabled: false }, desk: true })
  })

  it("moves a home with nothing in it yet", async () => {
    fs.rmSync(path.join(bundle, "arc"), { recursive: true })
    for (const name of ["awaiting", "friends", "habits", "state", "a2a"]) fs.rmSync(path.join(bundle, name), { recursive: true, force: true })
    const settings = json("agent.json")
    delete settings.providerFallback
    delete settings.senses
    delete settings.mcpServers
    put(bundle, "agent.json", settings)
    fs.mkdirSync(path.join(bundle, "state"))
    const quiet: Partial<MoveDeps> = { run: () => ({ status: 0, stdout: "{}", stderr: "" }) }
    fs.mkdirSync(path.join(bundle, "arc"))
    expect(await toV2(where, depsFor(bundle, quiet))).toMatchObject({ state: "v2", waits: [], notCarried: [], people: 0, messages: 0 })
    expect(has("arc/scheduled-tasks/after-the-move.json")).toBe(false)
    expect(json("agent.json")).not.toHaveProperty("providerFallback")
  })

  describe("his folder on GitHub", () => {
    it("is pushed by v2 with the program that alone can read the key, without his state or chats", async () => {
      git("init", "-q", "-b", "main")
      git("add", "-f", "state/awaits/address-watch.json")
      git("remote", "add", "origin", "git@github.invalid:made-up/butler.git")
      put(bundle, ".gitignore", "tmp/")
      await toV2(where, depsFor(bundle))
      expect(json("agent.json").sync.enabled).toBe(true)
      expect(read(".gitignore")).toBe("tmp/\nstate/\n")
      expect(git("ls-files", "state")).toBe("")
      expect(has("state/awaits/address-watch.json")).toBe(true)
      expect(git("config", "core.sshCommand")).toBe("sudo -n -u ouro-sync /usr/local/libexec/ouro-sync-ssh")
      expect(git("config", "ssh.variant")).toBe("ssh")
      expect(git("status", "--porcelain", "--untracked-files=all")).not.toMatch(/telegram-history|state\//u)
      await backToV1(where, depsFor(bundle))
      expect(git("config", "core.sshCommand") + git("config", "ssh.variant")).toBe("")
    })

    it("isn't tried for, again and again, while there is nowhere to push it to", async () => {
      git("init", "-q", "-b", "main")
      await toV2(where, depsFor(bundle))
      expect(json("agent.json").sync).toEqual({ enabled: false, branch: "main" })
      await backToV1(where, depsFor(bundle))
      expect(json("agent.json").sync).toEqual({ enabled: true, branch: "main" })
    })

    it("keeps going up when git can't say for a moment where to", async () => {
      git("init", "-q", "-b", "main")
      git("remote", "add", "origin", "git@github.invalid:made-up/butler.git")
      await toV2(where, depsFor(bundle))
      const deps = depsFor(bundle)
      await toV2(where, { ...deps, run: (file, args) => (args.at(-1) === "remote" ? { status: null, stdout: "", stderr: "no more processes" } : deps.run(file, args)) })
      expect(json("agent.json").sync.enabled).toBe(true)
    })

    it("is pushed from the next start once its owner gives it a place, and stays off when he says so", async () => {
      await toV2(where, depsFor(bundle))
      git("init", "-q", "-b", "main")
      git("remote", "add", "origin", "git@github.invalid:made-up/butler.git")
      put(bundle, "agent.json", { ...json("agent.json"), sync: { enabled: true, branch: "main" } })
      expect((await toV2(where, depsFor(bundle))).state).toBe("v2")
      expect(json("agent.json").sync.enabled).toBe(true)
      expect(git("config", "core.sshCommand")).toBe("sudo -n -u ouro-sync /usr/local/libexec/ouro-sync-ssh")
      put(bundle, "agent.json", { ...json("agent.json"), sync: { enabled: false, branch: "main" } })
      await toV2(where, depsFor(bundle))
      await backToV1(where, depsFor(bundle))
      expect(json("agent.json").sync.enabled).toBe(false)
    })

    it("keeps the ssh setting of somebody whose key isn't mounted, and rules that are enough", async () => {
      git("init", "-q", "-b", "main")
      git("config", "core.sshCommand", "ssh -i mine")
      put(bundle, ".gitignore", "/state/\n")
      await toV2(where, depsFor(bundle, { syncKeyMounted: () => false }))
      expect(read(".gitignore")).toBe("/state/\n")
      await backToV1(where, depsFor(bundle))
      expect(git("config", "core.sshCommand")).toBe("ssh -i mine")
    })

    it("doesn't keep him from starting when it is broken", async () => {
      put(bundle, ".git/HEAD", "not a repository")
      const moved = await toV2(where, depsFor(bundle))
      expect(moved.notCarried).toContainEqual({ what: "pushing my folder to GitHub", why: expect.stringContaining("git") })
      fs.rmSync(path.join(bundle, ".git"), { recursive: true })
      await backToV1(where, depsFor(bundle))
      put(bundle, "agent.json", { ...json("agent.json"), sync: { enabled: false } })
      expect((await toV2(where, depsFor(bundle))).notCarried).not.toContainEqual(expect.objectContaining({ what: "pushing my folder to GitHub" }))
    })
  })
})

describe("the way back to v1", () => {
  it("leaves the home as it was, on files v1 accepts", async () => {
    // git has its own test. Here only what is his counts.
    const mine = /^(\.git\/|\.gitignore|desk\/_record\/notes\/from-the-new-engine|state\/(senses|session-ids)\/)/u
    const before = textsIn(bundle, mine)
    await toV2(where, depsFor(bundle))
    expect(v1Accepts()).toBe(false)
    expect((await backToV1(where, depsFor(bundle))).state).toBe("v1")
    const after = textsIn(bundle, mine)
    // Two things v1 accepts and has its own use for stay.
    const people = (texts: Record<string, string>) => Object.fromEntries(Object.entries(texts).filter(([name]) => name.startsWith("friends/") && !name.includes("agent-") && !name.includes("broken")).map(([name, text]) => [name, { ...JSON.parse(text), kind: undefined }]))
    expect(people(after)).toEqual(people(before))
    const rest = (texts: Record<string, string>) => Object.fromEntries(Object.entries(texts).filter(([name]) => !name.startsWith("friends/")))
    expect(rest(after)).toEqual(rest(before))
    expect(v1Accepts()).toBe(true)
    expect(fs.existsSync(path.join(home, ".ouro-cli/a2a/identities/butler.identity"))).toBe(false)
    const store = await new FileFriendStore(path.join(bundle, "friends")).findByExternalId("telegram-user", OWNER, "9001")
    expect(store?.id).toBe("owner-1")
  })

  it("lets v1's own friend store read everyone while the move stands", async () => {
    await toV2(where, depsFor(bundle))
    fs.rmSync(path.join(bundle, "friends/broken.json"))
    const store = new FileFriendStore(path.join(bundle, "friends"))
    expect((await store.findByExternalId("telegram-user", OWNER, "9001"))?.id).toBe("owner-1")
    expect((await store.listAll()).length).toBe(6)
  })

  /** What a while on v2 does to a home. */
  function liveOnV2(): void {
    put(bundle, "psyche/TACIT.md", "The household likes short answers, and tea at four.\n")
    put(bundle, "skills/tea.md", "How to time tea.\n")
    put(bundle, "desk/_record/diary/2027-01-01.md", "A made-up day.\n")
    put(bundle, "cares.md", "- The made-up fan\n- The new neighbour's cat\n")
    put(bundle, "friends/friend-1.json", { ...json("friends/friend-1.json"), notes: { tea: "green" } })
    put(bundle, "friends/new-1.json", friend("new-1", "Alex", { externalIds: [{ provider: "telegram-user", externalId: "31", linkedAt: "2027-01-01T00:00:00.000Z" }] }))
    put(bundle, "arc/episodes/ep-v2.json", { id: "ep-v2" })
    put(bundle, "state/daemon.json", { pid: process.pid })
    put(bundle, "bundle-meta.json", { ...json("bundle-meta.json"), runtimeVersion: "2.0.329" })
    fs.chmodSync(path.join(bundle, "bundle-meta.json"), 0o644)
    const settings = json("agent.json")
    put(bundle, "agent.json", { ...settings, outward: { provider: "minimax", model: "MiniMax-M3" }, inner: { provider: "minimax", model: "MiniMax-M3" } })
    put(bundle, "habits/address-watch-watch.md", read("habits/address-watch-watch.md").replace("status: active", "status: cancelled"))
    put(bundle, OWNER_CHAT, [...json(OWNER_CHAT),
      { role: "user", content: [{ type: "text", text: "<turn_context source=\"harness\" scope=\"current_turn\">\ntime_utc: 2027-01-01T08:00:00Z\nsense: telegram\n</turn_context>" }, { type: "text", text: "Good morning from v2" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "send_message", input: { text: "Looking." } }, { type: "tool_use", id: "t2", name: "house_sweep", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "{}" }] },
      { role: "assistant", content: [{ type: "text", text: "Good morning. All is well." }] },
    ])
    const database = openDatabase(path.join(bundle, "state/ouro.db"))
    const say = database.prepare("INSERT OR REPLACE INTO obligations VALUES (?, ?, ?)")
    say.run("ob-old", "outward", JSON.stringify({ content: "Tell Robin", status: "kept" }))
    // Settled more than a month ago there, so v2 has let go of it.
    database.prepare("DELETE FROM obligations WHERE id = 'ob-month'").run()
    say.run("in-old", "inner", JSON.stringify({ delegatedContent: "Look into the made-up noise", status: "returned" }))
    say.run("ob-gone", "outward", JSON.stringify({ content: "made and kept on v2", closedAt: "2027-01-01T00:00:00Z" }))
    say.run("ob-new", "outward", JSON.stringify({ content: "Order the made-up filter", status: "pending" }))
    say.run("ob-inner", "inner", JSON.stringify({ delegatedContent: "think about tea" }))
    say.run("ob-titled", "inner", JSON.stringify({ title: "a titled one" }))
    say.run("ob-odd", "inner", JSON.stringify({ odd: 1 }))
    const plan = database.prepare("INSERT OR REPLACE INTO scheduled_tasks VALUES (?, ?)")
    const task = { title: "Water the made-up plant", prompt: "Tell Robin to water it.", schedule: "2027-01-08T09:00:00Z", next_run_ms: Date.parse("2027-01-08T09:00:00.000Z"), enabled: true, one_shot: true, status: "active", trust: "family" }
    plan.run("task-1", JSON.stringify({ id: "task-1", ...task }))
    plan.run("task-2", JSON.stringify({ id: "task-2", ...task, title: "his own", trust: "friend", own: true }))
    plan.run("task-3", JSON.stringify({ id: "task-3", ...task, title: "what Sam asked", trust: "friend" }))
    plan.run("task-4", JSON.stringify({ id: "task-4", ...task, title: "every week", one_shot: false, schedule: "1w" }))
    plan.run("task-5", JSON.stringify({ id: "task-5", ...task, title: "long over", enabled: false, status: "completed" }))
    plan.run("once-watch", JSON.stringify({ id: "once-watch", ...task, enabled: false, status: "completed" }))
    put(bundle, "habits/tidy.md", "---\ncadence: 1d\n---\nTidy up.\n")
    const ran = database.prepare("INSERT OR REPLACE INTO habit_receipts VALUES (?, ?)")
    for (const [id, habit, at] of [["r1", "house-care-sweep", "2027-01-01T07:12:00.000Z"], ["r2", "house-care-sweep", "2027-01-02T07:12:00.000Z"], ["r3", "house-care-sweep", "2026-12-31T07:12:00.000Z"], ["r4", "tidy", "2027-01-02T06:00:00.000Z"], ["r5", "task-5", "2027-01-02T06:00:00.000Z"]]) ran.run(id, JSON.stringify({ id, habit_id: habit, kind: "habit", ran_at_ms: Date.parse(at!) }))
    database.close()
  }

  it("keeps what he learned on v2, writes down what v1 can't read, and closes what he settled", async () => {
    put(bundle, "awaiting/once.md", waiting({ condition: "look once", wake_at: "2027-01-01T15:00:00.000Z" }))
    put(bundle, "awaiting/later.md", waiting({ condition: "still to come", wake_at: "2027-02-01T15:00:00.000Z" }))
    await toV2(where, depsFor(bundle))
    liveOnV2()
    await backToV1(where, depsFor(bundle, { now: () => new Date("2027-01-02T10:00:00.000Z") }))
    expect(v1Accepts()).toBe(true)
    expect(read("psyche/TACIT.md")).toContain("tea at four")
    expect(has("skills/tea.md") && has("desk/_record/diary/2027-01-01.md")).toBe(true)
    expect(json("friends/friend-1.json").notes).toEqual({ tea: "green" })
    expect(json("friends/new-1.json").externalIds).toHaveLength(1)
    expect(json("agent.json")).toMatchObject({ humanFacing: { provider: "minimax" }, agentFacing: { provider: "minimax" }, providerFallback: [{ provider: "minimax" }], mcpServers: { media: {} } })
    expect(json("agent.json")).not.toHaveProperty("outward")
    expect(json("arc/obligations/ob-old.json")).toMatchObject({ status: "fulfilled", fulfilledAt: "2027-01-02T10:00:00.000Z", content: "Tell Robin when the made-up part arrives" })
    expect(has("arc/episodes/ep-v2.json")).toBe(false)
    expect(json("arc/obligations/ob-month.json").status).toBe("fulfilled")
    expect(json("arc/obligations/inner/in-old.json")).toMatchObject({ status: "returned", returnedAt: Date.parse("2027-01-02T10:00:00.000Z") })
    expect(json("arc/obligations/inner/in-open.json").status).toBe("running")
    const note = read("desk/_record/notes/from-the-new-engine-2027-01-02T10-00-00-000Z.md")
    // What he set for a time still wakes him then. What somebody else asked for doesn't become his own.
    expect(read("awaiting/task-1.md")).toMatch(/condition: the time has come for: Water the made-up plant\ncadence: 1d[\s\S]*wake_at: 2027-01-08T09:00:00.000Z[\s\S]*Tell Robin to water it\./u)
    expect(has("awaiting/task-2.md")).toBe(true)
    expect(["task-3", "task-4", "task-5", "after-the-move"].filter((id) => has(`awaiting/${id}.md`))).toEqual([])
    for (const line of ["- Water the made-up plant, at 2027-01-08", "- what Sam asked (2027-01-08T09:00:00Z)", "- every week (1w)"]) expect(note).toContain(line)
    expect(note).not.toContain("long over")
    // The look he had set was made there, and one that is still to come isn't over.
    expect([has("awaiting/once.md"), has("awaiting/.done/once.md"), has("awaiting/later.md")]).toEqual([false, true, true])
    // He looked after the house this morning, so v1 doesn't at its first start.
    expect(json("state/awaits/house-care-sweep.json")).toMatchObject({ last_checked: "2027-01-02T07:12:00.000Z", last_observation: "quiet", checked_count: 80 })
    expect(json("state/habits/tidy.json")).toEqual({ schemaVersion: 1, name: "tidy", activeOperationId: null, latestRunId: null, latestReceiptLocator: null, lastRun: "2027-01-02T06:00:00.000Z", updatedAt: "2027-01-02T06:00:00.000Z" })
    for (const line of ["- Order the made-up filter", "- think about tea", "- a titled one", "- {\"odd\":1}", "The new neighbour's cat"]) expect(note).toContain(line)
    expect(note).not.toContain("made and kept on v2")
    // The wait he ended there is over here too.
    expect(has("awaiting/address-watch.md")).toBe(false)
    expect(read("awaiting/.done/address-watch.md")).toMatch(/status: canceled[\s\S]*Look at the made-up thing\./u)
    expect(read("desk/_record/notes/telegram-history/2027-01-01-owner-1.md")).toContain("08:00 Me: Good morning. All is well.")
    expect(has("desk/_record/notes/telegram-history/2026-12-29-owner-1.md")).toBe(false)
    expect(fs.readdirSync(path.join(home, ".ouro-cli/v2")).sort()).toEqual(["before-2027-01-02T10-00-00-000Z", "from-v2.json", "move.json", "store-2027-01-02T10-00-00-000Z"])
  })

  it("loses none of it when the way back is cut off after its first steps", async () => {
    await toV2(where, depsFor(bundle))
    liveOnV2()
    const at = { now: () => new Date("2027-01-02T10:00:00.000Z") }
    await expect(backToV1(where, depsFor(bundle, { ...at, afterStep: (step) => { if (step === "waits") throw new Error("cut off") } }))).rejects.toThrow("cut off")
    await backToV1(where, depsFor(bundle, { now: () => new Date("2027-01-02T11:00:00.000Z") }))
    expect([has("awaiting/address-watch.md"), has("awaiting/.done/address-watch.md"), has("awaiting/task-1.md"), has("awaiting/house-care-sweep.md")]).toEqual([false, true, true, true])
    expect(json("state/awaits/house-care-sweep.json").last_checked).toBe("2027-01-02T07:12:00.000Z")
    expect(fs.readdirSync(path.join(bundle, "desk/_record/notes")).filter((name) => name.startsWith("from-"))).toEqual(["from-the-new-engine-2027-01-02T10-00-00-000Z.md"])
    expect(v1Accepts()).toBe(true)
  })

  it("goes to v2 again with both chats, and from v1's files as they are by then", async () => {
    await toV2(where, depsFor(bundle))
    liveOnV2()
    await backToV1(where, depsFor(bundle, { now: () => new Date("2027-01-02T10:00:00.000Z") }))
    put(bundle, "arc/obligations/ob-later.json", { id: "ob-later", content: "made on v1 since", status: "pending" })
    put(bundle, "state/sessions/owner-1/telegram/later.json", v1Chat([{ role: "user", words: "Back on v1", at: "2027-01-03T08:00:00.000Z" }]))
    await toV2(where, depsFor(bundle, { now: () => new Date("2027-01-04T10:00:00.000Z") }))
    const words = json(OWNER_CHAT).map((message: { content: { text: string }[] }) => message.content.at(-1)!.text)
    expect(words.slice(-4)).toEqual(["Good morning from v2", "Looking.", "Good morning. All is well.", "Back on v1"])
    await backToV1(where, depsFor(bundle, { now: () => new Date("2027-01-05T10:00:00.000Z") }))
    expect(has("arc/obligations/ob-later.json")).toBe(true)
    expect(v1Accepts()).toBe(true)
  })

  it("needs neither v2, git, the vault nor a store that can be read", async () => {
    await toV2(where, depsFor(bundle))
    put(bundle, "state/ouro.db", "not a database")
    // What a power cut can leave of files v2 was writing.
    put(bundle, OWNER_CHAT, "")
    put(bundle, "agent.json", "")
    const broken = depsFor(bundle, { run: () => ({ status: null, stdout: "", stderr: "gone" }), machineConfig: async () => { throw new Error("away") } })
    await backToV1(where, broken)
    expect(v1Accepts()).toBe(true)
    expect(read("desk/_record/notes/from-the-new-engine-2026-12-31T10-00-00-000Z.md")).toContain("couldn't be read")
  })

  it("writes each way back down in a note of its own, and says when nothing can be done about his settings", async () => {
    for (const at of ["2027-01-02T08:00:00.000Z", "2027-01-02T20:00:00.000Z"]) {
      await toV2(where, depsFor(bundle, { now: () => new Date(at) }))
      await backToV1(where, depsFor(bundle, { now: () => new Date(at) }))
    }
    expect(fs.readdirSync(path.join(bundle, "desk/_record/notes")).filter((name) => name.startsWith("from-"))).toHaveLength(2)
    await toV2(where, depsFor(bundle))
    fs.rmSync(path.join(home, ".ouro-cli/v2/before"), { recursive: true })
    put(bundle, "agent.json", "")
    await expect(backToV1(where, depsFor(bundle))).rejects.toThrow("there is no backup of it")
  })

  it("doesn't take v2's own mark for v1's when a home that was on v2 already is moved", async () => {
    await toV2(where, depsFor(bundle))
    fs.rmSync(path.join(home, ".ouro-cli/v2"), { recursive: true })
    await toV2(where, depsFor(bundle))
    await backToV1(where, depsFor(bundle))
    expect(v1Accepts()).toBe(true)
  })

  it("makes a home whose record and backup are lost one that v1 accepts", async () => {
    await toV2(where, depsFor(bundle))
    fs.rmSync(path.join(home, ".ouro-cli/v2"), { recursive: true })
    put(bundle, "bundle-meta.json", { ...json("bundle-meta.json"), runtimeVersion: "0.2.0-alpha.0" })
    expect(moveStatus(where)).toEqual({ state: "v1", looksLikeV2: true })
    await backToV1(where, depsFor(bundle))
    expect(v1Accepts()).toBe(true)
  })
})

describe("run twice, or cut off anywhere", () => {
  const texts = () => ({ ...textsIn(bundle), ...textsIn(path.join(home, ".ouro-cli"), /^v2\/(store|before-)/u) })
  /** What two runs differ in without it meaning anything: SQLite's own bytes. */
  const compared = (all: Record<string, string>) => { delete all["state/ouro.db"]; return all }

  it("changes nothing the second time, either way", async () => {
    const first = await toV2(where, depsFor(bundle))
    const there = compared(texts())
    expect(await toV2(where, depsFor(bundle))).toEqual(first)
    expect(compared(texts())).toEqual(there)
    await backToV1(where, depsFor(bundle))
    const back = texts()
    expect((await backToV1(where, depsFor(bundle))).state).toBe("v1")
    expect(texts()).toEqual(back)
  })

  const FORWARD = ["record", "backup", "settings", "people", "peers", "chat", "waits", "sync", "arc", "a2a", "note"]
  const BACK = ["record", "keep", "waits", "people", "settings", "arc", "sync", "chat", "a2a", "meta", "store", "backup"]
  const cutAfter = (step: string): MoveDeps => depsFor(bundle, { afterStep: (name) => { if (name === step) throw new Error(`cut off after ${step}`) } })

  it("names every step here", async () => {
    const steps: string[] = []
    await toV2(where, depsFor(bundle, { afterStep: (name) => { steps.push(name) } }))
    expect(steps).toEqual(FORWARD)
    steps.length = 0
    await backToV1(where, depsFor(bundle, { afterStep: (name) => { steps.push(name) } }))
    expect(steps).toEqual(BACK)
  })

  it.each(FORWARD)("goes on to v2 after a stop at `%s`, and can go back from there", async (step) => {
    const whole = { home: `${home}-whole`, agent: AGENT }
    try {
      const other = makeHome(whole.home)
      await toV2(whole, depsFor(other))
      await expect(toV2(where, cutAfter(step))).rejects.toThrow("cut off")
      await toV2(where, depsFor(bundle))
      const clean = (all: Record<string, string>) => Object.fromEntries(Object.entries(compared(all)).map(([name, text]) => [name, text.replaceAll(`${home}-whole`, home)]))
      expect(clean(texts())).toEqual(clean({ ...textsIn(other), ...textsIn(path.join(whole.home, ".ouro-cli")) }))
    } finally { fs.rmSync(whole.home, { recursive: true, force: true }) }
  })

  it.each(FORWARD)("goes back to v1 from a stop at `%s`", async (step) => {
    const tacit = read("psyche/TACIT.md")
    await expect(toV2(where, cutAfter(step))).rejects.toThrow("cut off")
    await backToV1(where, depsFor(bundle))
    expect(v1Accepts()).toBe(true)
    expect(json("arc/obligations/ob-old.json").status).toBe("pending")
    expect(json("agent.json").providerFallback).toEqual([{ provider: "minimax", model: "MiniMax-M3" }])
    expect(fs.readdirSync(path.join(bundle, "habits"))).toEqual(["sanctuary-health.md"])
    expect(read("psyche/TACIT.md")).toBe(tacit)
  })

  it.each(BACK)("finishes the way back after a stop at `%s`, also when v2 is asked for next", async (step) => {
    await toV2(where, depsFor(bundle))
    await expect(backToV1(where, cutAfter(step))).rejects.toThrow("cut off")
    if (BACK.indexOf(step) % 2 === 0) {
      // Later, as a try after a restart is.
      await backToV1(where, depsFor(bundle, { now: () => new Date("2027-01-02T10:00:00.000Z") }))
      expect(v1Accepts()).toBe(true)
      expect(has("awaiting/address-watch.md")).toBe(true)
      expect(json("arc/obligations/ob-old.json").status).toBe("pending")
    }
    const later = depsFor(bundle, { now: () => new Date("2027-01-03T10:00:00.000Z") })
    expect((await toV2(where, later)).state).toBe("v2")
    expect(json(OWNER_CHAT)).toHaveLength(3)
    await backToV1(where, depsFor(bundle, { now: () => new Date("2027-01-04T10:00:00.000Z") }))
    expect(v1Accepts()).toBe(true)
  })

  it("starts a half-made backup over, and doesn't take one from a move it has no record of", async () => {
    put(home, ".ouro-cli/v2/before.partial/agent.json", "half")
    put(home, ".ouro-cli/v2/before/agent.json", "{\"old\":true}")
    await toV2(where, depsFor(bundle))
    expect(JSON.parse(fs.readFileSync(path.join(home, ".ouro-cli/v2/before/agent.json"), "utf8"))).toHaveProperty("humanFacing")
    expect(fs.existsSync(path.join(home, ".ouro-cli/v2/before-2026-12-31T10-00-00-000Z/agent.json"))).toBe(true)
  })

  it("stops, with its reason, when v2 can't take his records in", async () => {
    const failing = (ran: { stdout: string; stderr: string }) => depsFor(bundle, { run: () => ({ status: 3, ...ran }) })
    await expect(toV2(where, failing({ stdout: "", stderr: "the disk is full" }))).rejects.toThrow("ouro-v2 migrate-arc did not work: the disk is full")
    await expect(toV2(where, failing({ stdout: "said here", stderr: "" }))).rejects.toThrow("said here")
    put(bundle, "agent.json", "[]")
    expect(() => readOwnJson(path.join(bundle, "agent.json"))).toThrow("does not hold a JSON object")
  })
})

describe("the parts", () => {
  it("settings without anything to change are left out of the way", () => {
    expect(settingsForV1({ mcpServers: { butler: {} }, desk: false }, null)).toEqual({ desk: false })
    expect(settingsForV1({ desk: false, autoUpdate: false }, { desk: false })).toEqual({ desk: false })
    expect(settingsForV2({ senses: { a2a: true } }).senses).toMatchObject({ a2a: { enabled: true, listen: expect.any(String) } })
    expect(settingsForV1({ desk: false, frontTools: ["shell"] }, { desk: false })).toEqual({ desk: false })
    expect(settingsForV2({ frontTools: ["shell"] }).frontTools).toEqual(["shell"])
  })

  it("reads what was said on v2 only from after the move, and each thing once", () => {
    expect(saidOnV2(bundle, "1", "2026")).toEqual([])
    put(bundle, `state/sessions/${sessionFileStem("telegram:1")}.history.json`, [{ role: "user", content: [{ type: "text", text: "no time on it" }] }, { role: "user", content: [{ type: "text", text: "<turn_context source=\"harness\" scope=\"current_turn\">\nsense: telegram\n</turn_context>" }] }])
    expect(saidOnV2(bundle, "1", "2026")).toEqual([])
    const said = { at: "2026-12-31T00:00:00Z", from: "him" as const, words: "once" }
    expect(together([said], [{ ...said }])).toEqual([said])
    expect(historyFor({ file: "", record: {}, name: "x", telegram: [] }, [said])).toEqual([])
  })
})
