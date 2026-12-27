// Runs inside the published image, on a made-up home. The owner's notice goes to a list here; nothing is connected to Telegram.
const fs = require("node:fs"), os = require("node:os"), path = require("node:path")
const care = require("/opt/ouro/dist/repertoire/tools-house-care.js")
const pose = require("/opt/ouro/package.json").version, expect = process.argv[2]
const root = fs.mkdtempSync(path.join(os.tmpdir(), "home-")), sent = []
let at = Date.now()
care.setHouseCareToolDeps({ now: () => at, notifyOwner: () => async (notice) => { sent.push(notice.text) } })
const ctx = { agentRoot: root, agentName: "butler", autonomousTurnKind: "await", autonomousAwaitName: "house-care-sweep" }
const [sweep, digest] = ["house_sweep", "house_digest_send"].map((name) => (args) => care.houseCareToolDefinitions.find((d) => d.tool.function.name === name).handler(args, ctx).then(JSON.parse))
let bad = 0
const check = (what, ok, seen) => { console.log(ok ? "ok  " : "FAIL", what, seen === undefined ? "" : JSON.stringify(seen)); if (!ok) bad++ }
const day = async () => {
  const report = await sweep({}), before = sent.length
  if (report.digest_due) await digest({ finding_ids: report.fresh })
  return { report, texts: sent.slice(before) }
}
const says = ({ texts }) => texts.some((text) => text.includes("newer version of me"))
;(async () => {
  console.log(`posing as ${pose}, expecting: ${expect}`)
  const first = await day()
  console.log(JSON.stringify(first.report.butler, null, 1)); console.log(first.texts.join("\n---\n"))
  if (expect === "told") {
    check("he tells the owner", says(first))
    check("with the way to update", first.texts.join().includes("github.com/ourostack/butler#updates"))
    at += 86400000; check("not again the next day", !says(await day()))
    at += 9 * 86400000; check("nor ten days later, with nothing newer", !says(await day()))
  } else if (expect === "quiet") {
    check("he can answer when asked", Boolean(first.report.butler), first.report.butler && first.report.butler.newest)
    check("but doesn't bring it up", !says(first))
  } else {
    check("without a network he says nothing about it", !says(first) && !first.report.butler)
  }
  process.exit(bad ? 1 : 0)
})()
