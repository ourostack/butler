import * as fs from "node:fs"
import * as http from "node:http"
import type { AddressInfo } from "node:net"
import * as path from "node:path"

/** A made-up house: a bundle under `home`, and an Unraid server that answers the few questions the tools ask. */
const SAVED_KEY = "made-up-sonarr-key-0123456789"
export const OWNER_CHAT = "telegram:42"

export function makeBundle(home: string, agent: Record<string, unknown> = {}): string {
  const root = path.join(home, "AgentBundles", "butler.ouro")
  fs.rmSync(root, { recursive: true, force: true })
  fs.mkdirSync(path.join(root, "friends"), { recursive: true })
  fs.mkdirSync(path.join(root, "mcp"))
  fs.writeFileSync(path.join(root, "agent.json"), JSON.stringify({ version: 2, mcpServers: { butler: { requireApproval: true } }, ...agent }))
  fs.writeFileSync(path.join(root, "mcp", "media-credentials.json"), JSON.stringify({ sonarr: { url: "http://127.0.0.1:9", apiKey: SAVED_KEY } }))
  writeOwner(root)
  return root
}

export function writeOwner(root: string, over: Record<string, unknown> = {}): void {
  const now = "2026-12-01T12:00:00.000Z"
  fs.writeFileSync(path.join(root, "friends", "rowan.json"), JSON.stringify({
    id: "rowan", name: "Rowan", trustLevel: "family", admissionState: "active", initiativePolicy: "proactive", capabilityProfileId: "sanctuary-owner",
    externalIds: [{ provider: "telegram-user", externalId: "42", tenantId: "777", linkedAt: now }],
    tenantMemberships: [], toolPreferences: {}, notes: {}, totalTokens: 0, createdAt: now, updatedAt: now, schemaVersion: 1, ...over,
  }))
}

export interface FakeUnraid {
  url: string
  key: string
  /** Name to state, as Docker says it. */
  containers: Record<string, "RUNNING" | "EXITED">
  restarted: string[]
  stop(): Promise<void>
}

export async function startFakeUnraid(): Promise<FakeUnraid> {
  const fake = { key: "read-key", containers: { shelf: "EXITED", music: "RUNNING" } as FakeUnraid["containers"], restarted: [] as string[] }
  const shown = (name: string) => ({ id: `server:${name}`, names: [`/${name}`], state: fake.containers[name], status: fake.containers[name] === "RUNNING" ? "Up 2 hours" : "Exited (1) 2 hours ago", autoStart: true })
  const server = http.createServer((request, response) => {
    let body = ""
    request.on("data", (part) => { body += String(part) }).on("end", () => {
      if (request.headers["x-api-key"] !== fake.key) { response.writeHead(401).end(); return }
      const { query, variables } = JSON.parse(body) as { query: string; variables: { id: string } }
      const name = String(variables.id).split(":")[1]!
      let docker: object = { containers: Object.keys(fake.containers).map(shown) }
      if (query.startsWith("mutation")) {
        fake.restarted.push(name)
        fake.containers[name] = "RUNNING"
        docker = { restart: shown(name) }
      } else if (query.includes("logs(")) docker = { logs: { containerId: variables.id, cursor: null, lines: [{ timestamp: "", message: `asked with apikey ${SAVED_KEY}` }] } }
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data: { docker } }))
    })
  })
  await new Promise<void>((done) => { server.listen(0, "127.0.0.1", done) })
  return Object.assign(fake, {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/graphql`,
    stop: () => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()) }),
  })
}

export const machineConfig = ({ url }: Pick<FakeUnraid, "url">) => ({ unraidGraphqlUrl: url, unraidReadApiKey: "read-key", unraidWriteApiKey: "read-key" })
