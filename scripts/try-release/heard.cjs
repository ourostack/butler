// Opens what the pretend agent was sent, with the program his own image opens such messages with: runs in his container, gets the agent
// (agent.mjs) as JSON on stdin, and prints who signed each message and its words.
const { createRequire } = require("node:module"), fs = require("node:fs")
const ours = createRequire("/opt/ouro/node_modules/@ouro.bot/cli/package.json")
const { ready, didKeyIdentityFromEd25519, openSealedEnvelope } = ours("@ouro.bot/friends/a2a-client")
;(async () => {
  const { did, seed, sent } = JSON.parse(fs.readFileSync(0, "utf8")), sodium = await ready()
  const { publicKey, privateKey } = sodium.crypto_sign_seed_keypair(new Uint8Array(Buffer.from(seed, "base64url")))
  const { x25519Priv, x25519Pub } = didKeyIdentityFromEd25519({ sodium, ed25519Pub: publicKey, ed25519Priv: privateKey })
  const opened = sent.map((sealedEnvelope) => openSealedEnvelope({ sodium, sealedEnvelope, recipientDid: did, recipientIdentity: { x25519Priv, x25519Pub } }))
  console.log(JSON.stringify(opened.map((one) => (one.ok ? { from: one.signerDid, text: one.envelope.text ?? JSON.stringify(one.envelope) } : { error: one.error }))))
})().catch((error) => { console.error(error); process.exit(1) })
