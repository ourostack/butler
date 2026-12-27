import fs from "node:fs"
for (const l of fs.readFileSync("/srv/brain/log.ndjson", "utf8").trim().split("\n")) {
  const o = JSON.parse(l); if (!o.got) continue
  for (const g of o.got) { if (/digest_due/.test(g)) console.log(o.at, "SWEEP", (/\\*"(?:butler|butler_version|version)\\*":\s*\{.{0,900}/.exec(g) ?? ["no version in it"])[0], "|", (/.{0,300}butler:release.{0,700}/.exec(g) ?? ["no release finding"])[0], "|", (/digest_due.{0,900}/.exec(g) ?? [""])[0]); else if (/"sent|sent\\/.test(g)) console.log(o.at, "DIGEST", g.slice(0, 600)) }
  if (["house_sweep", "house_digest_send"].includes(o.does)) console.log(o.at, "CALL", o.does, JSON.stringify(o.args).slice(0, 300))
}
