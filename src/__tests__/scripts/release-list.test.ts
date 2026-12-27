import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import { describe, expect, it } from "vitest"
// @ts-expect-error -- a plain script without types
import { releaseList } from "../../../scripts/release-list.mjs"

const commit = (title: string, refs = "", file = "src/a.ts") => ({ at: `2026-12-27T00:00:00Z ${title}`, refs, title, files: [file] })

describe("release-list", () => {
  it("gives each release what it changes for the owner, newest first", () => {
    expect(releaseList("0.2.0-alpha.4", [
      commit("He reads subtitles (#9)"),
      commit("Say what the README means (#8)", "", "README.md"),
      commit("Run on Ouroboros 0.1.0-alpha.3136 (#7)", "tag: v0.2.0-alpha.3", "package.json"),
      commit("He says (a) and (b) (#6)", "tag: v0.2.0-alpha.2"),
      commit("Before that (#5)"),
    ])).toEqual([
      { version: "0.2.0-alpha.4", at: expect.stringContaining("subtitles"), changes: ["He reads subtitles"] },
      { version: "0.2.0-alpha.3", at: expect.stringContaining("Ouroboros"), changes: [] },
      { version: "0.2.0-alpha.2", at: expect.stringContaining("(a)"), changes: ["He says (a) and (b)", "Before that"] },
    ])
  })
  it("reads this repository's own history", () => {
    const releases = JSON.parse(execFileSync("node", ["scripts/release-list.mjs", "9.9.9"], { encoding: "utf8" })) as { version: string; at: string }[]
    expect(releases[0]!.version).toBe("9.9.9")
    expect(Number.isNaN(Date.parse(releases[0]!.at))).toBe(false)
  })
  it("goes out with every release", () => {
    expect(fs.readFileSync(".github/workflows/release.yml", "utf8")).toMatch(/release-list\.mjs "\$VERSION" > releases\.json\n\s+gh release create "v\$VERSION" .* releases\.json /u)
  })
})
