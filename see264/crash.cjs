// Put at the top of a copy of a released Butler's own start-up program, so that he fails to start in one chosen way.
const fs = require("fs"), way = fs.readFileSync("/opt/ouro/way", "utf8").trim()
const bot = ["7100000001", "AAF" + "madeUpNotARealToken" + "0123456789xyz"].join(":"), key = ["sk", "ant", "api03", "madeUpNotReal0123456789abcdefghij"].join("-"), gh = "gh" + "p_" + "madeUpNotReal0123456789abcdefghijklm"
const die = (e) => { console.error(e); process.exit(1) }
if (way === "module") require("/opt/ouro/dist/heart/daemon/a-part-that-was-left-out.js")
const secrets = `the settings file could not be read\nsecond line: https://api.telegram.org/bot${bot}/getMe said no\nthird line: key ${key} and token ${gh}\nAuthorization: Bearer ${gh}`
if (way === "secret") throw new Error(secrets)
if (way === "thrown") setTimeout(() => { throw new Error("the house notes could not be opened") }, 4000) // his own logger is running by now
if (way === "thrownsecret") setTimeout(() => { throw new Error(secrets) }, 4000)
if (way === "silent") process.exit(1)
if (way === "zero") process.exit(0)
if (way === "late") setTimeout(() => die(new Error("twelve seconds in, the house notes could not be opened")), 12000)
if (way === "hang") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
if (way === "once") { const f = `/home/ouro/AgentBundles/${process.argv.at(-1)}.ouro/state/see-once`; if (!fs.existsSync(f)) { fs.mkdirSync(require("path").dirname(f), { recursive: true }); fs.writeFileSync(f, "x"); die(new Error("only the first start fails")) } }
// "logged": he writes an error the way his log does, then exits. "once": see above.
if (way === "logged") setTimeout(() => { process.stderr.write(`05:54:36 ERROR [daemon] the house notes could not be opened with ${bot} {}\n`); process.exit(1) }, 4000)
