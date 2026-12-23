# Security

Please don't open a public issue for a security problem. [Report it privately](https://github.com/ourostack/butler/security/advisories/new) with the version, the steps, and what someone could do with it.

What he is trusted with, and what holds him to it:

Enforced from outside his container:

- **Your Telegram bot's token** is held by a root service. He reaches Telegram through it and never sees the token.
- **Commands on the server** run only through that service, after you approve the exact command in Telegram.
- **Other agents** may have him run commands only if you granted it. Those grants are in a root-owned folder he can read and can't change.
- **His container** runs as an ordinary user, without the Docker socket.

Resting on his own rules, in files he can write:

- **Restarting an app.** His Unraid key can update and restart containers. He asks first unless you've told him he may, and that permission is recorded in his own folder. If you want this enforced from outside, delete his `Butler RW` key: he keeps watching and can no longer restart anything.
- **Your media.** If you connect Sonarr or Radarr, he clears stuck downloads and asks for another copy, downloads films and episodes you monitor but don't have, and deletes a film or episode file that is plainly fake (far too short, or a film from before its digital release), all without asking you. The apps' API keys are in a file in his folder, outside his vault.
- **His vault.** Your model key and his Unraid keys are in his own vault, which runs on your server and answers only to it, unless you chose another with `--vault-server`. So that he can start without you, the vault's unlock phrase is kept in a file on your server that he and root can read, so a backup of his folder can open the vault.

To cut him off at once: revoke the bot's token with @BotFather, delete his two `Butler` API keys in Unraid, delete his Anthropic key, and give Sonarr and the other apps you connected new API keys. Then run the installer with `--uninstall`. Stopping his container alone isn't enough: his root service starts it again.
