#!/usr/bin/env node
// Writes a release's version where the image carries it: package.json, its lockfile, the bundle it seeds and the
// Unraid template.
//   node scripts/stamp-version.mjs <version>
// main keeps 0.2.0-alpha.0, and its template keeps the image tag `latest`, because Unraid's app store reads the template
// from main. The release workflow stamps its own checkout and commits nothing.
import { readFileSync, writeFileSync } from "node:fs"

const version = process.argv[2]
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(version ?? "")) throw new Error("give the version to stamp, such as 0.2.0-alpha.3")
for (const file of ["package.json", "package-lock.json"]) {
  const json = JSON.parse(readFileSync(file, "utf8"))
  json.version = version
  if (json.packages) json.packages[""].version = version
  writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`)
}
const bundle = "deploy/unraid/sanctuary.ouro/bundle-meta.json"
writeFileSync(bundle, `${JSON.stringify({ ...JSON.parse(readFileSync(bundle, "utf8")), runtimeVersion: version }, null, 2)}\n`)
const template = "deploy/unraid/sanctuary.xml"
const text = readFileSync(template, "utf8")
const stamped = text.replace(/<Repository>[^<]*<\/Repository>/u, `<Repository>ghcr.io/ourostack/butler:${version}</Repository>`)
if (!stamped.includes(`ghcr.io/ourostack/butler:${version}<`)) throw new Error(`${template} has no <Repository> to stamp`)
writeFileSync(template, stamped)
