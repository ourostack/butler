#!/usr/bin/env node
// Prints what each release changes for the owner, newest first, as JSON. The release workflow attaches it to every release
// as releases.json, and a Butler reads the newest one to see what he is missing (house-sweep.ts, newerReleases). GitHub's
// API could tell him too, but without a sign-in it answers one home 60 times an hour, whoever asks.
//   node scripts/release-list.mjs <the version being released>
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { realpathSync } from "node:fs"
import { ships } from "./next-version.mjs"

const LISTED = 500

/** `commits`: main's, newest first; the newest belong to `version`, which has no tag yet. */
export function releaseList(version, commits) {
  const releases = [{ version, at: commits[0].at, changes: [] }]
  for (const { at, refs, title, files } of commits) {
    const tag = /(?:^|, )tag: v([^,]+)/u.exec(refs)?.[1]
    if (tag && tag !== version) releases.push({ version: tag, at, changes: [] })
    // What doesn't ship, and a move to a newer harness, say nothing to an owner.
    if (files.some(ships) && !title.startsWith("Run on Ouroboros ")) releases.at(-1).changes.push(title.replace(/ \(#\d+\)$/u, ""))
  }
  return releases.slice(0, LISTED)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  const log = execFileSync("git", ["log", "--first-parent", "--name-only", "--decorate-refs=refs/tags/v*", "--format=%x00%cI%x09%D%x09%s"], { encoding: "utf8", maxBuffer: 1 << 28 })
  console.log(JSON.stringify(releaseList(process.argv[2], log.split("\0").slice(1).map((entry) => {
    const [head, ...files] = entry.split("\n").filter(Boolean)
    const [at, refs, ...title] = head.split("\t")
    return { at, refs, title: title.join(" "), files }
  }))))
}
