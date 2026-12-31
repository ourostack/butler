<!-- ourostack:brand:start -->
<p align="center">
  <a href="https://github.com/ourostack"><img src="https://raw.githubusercontent.com/ourostack/.github/main/brand/headers/butler.webp" alt="A small robot butler in a grey waistcoat and bow tie dusts a home server on an oak sideboard, while Ouro, a green snake curled into an O, looks on" width="100%"></a>
</p>
<!-- ourostack:brand:end -->

# Media Server Butler

**An agent that looks after your Unraid server, and talks to you about it on Telegram.**

He notices when something your household counts on stops working, fixes what you've allowed him to, and tells you the rest. Ask him what's wrong and he looks before he answers.

**Status:** alpha. He runs our own server every day; the installer is new. Expect rough edges, and keep your own backups.

[Install](https://github.com/ourostack/butler#install) · [What he does](https://github.com/ourostack/butler#what-he-does) · [What he can't do without you](https://github.com/ourostack/butler#what-he-cant-do-without-you) · [Updates](https://github.com/ourostack/butler#updates) · [Build him](https://github.com/ourostack/butler#build-him) · [More from Ouro](https://github.com/ourostack)

## Install

You need Unraid 7.2 or newer with Docker on, an [Anthropic API key](https://console.anthropic.com/settings/keys), a Telegram bot from [@BotFather](https://t.me/BotFather), and about ten minutes. In the Unraid web terminal:

```bash
curl -fsSLo /tmp/ouro-butler-install.sh https://ouroboros.bot/butler/install.sh
less /tmp/ouro-butler-install.sh   # optional: read it first
bash /tmp/ouro-butler-install.sh
```

It asks a few questions, reads secrets with the terminal's echo off, and says what it's doing. When it finishes, say hello to your bot. The [install guide](https://github.com/ourostack/butler/blob/main/deploy/unraid/INSTALL.md) covers each step, telling him about your home, and removing him.

## What he does

- **Watches what matters.** The array, disks, containers and web addresses you name. He tells a service you stopped from one that broke.
- **Looks first.** He reads live state and logs before he answers, so a reply says what is actually wrong.
- **Fixes what you've allowed.** A repair is checked afterwards, and he never repeats one whose effect he isn't sure of.
- **Stays quiet otherwise.** You hear from him when there's something to decide or something done.
- **Learns your house.** What he learns is kept in plain files on your server, and you can edit every one.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/chat-dark.png">
  <img src="docs/chat-light.png" alt="A made-up chat. You: What's up? Butler: Two things need a look: the library service is down, and storage is at 76%. I would start with the library. You: Is the TV working? Butler: Playback is up. New downloads are stuck because the provider's sign-in failed. I haven't changed anything. Want me to keep watching it?" width="640">
</picture>

## What he can't do without you

- **Commands on the server itself** wait for your yes in Telegram. A small root service outside his container asks, checks the answer and runs them; he can't.
- **Restarting an app** waits for your yes too, unless you've told him he may restart that one.
- **Your Telegram bot's token** stays with the root service, and he talks through it.

He does look after downloads by himself: if you [connect Sonarr or Radarr](https://github.com/ourostack/butler/blob/main/deploy/unraid/INSTALL.md#connect-your-media-apps), he clears stuck ones, asks for another copy, fetches what you monitor but don't have, and deletes a file that is plainly fake. Ask him for a book too: with Bookshelf and Prowlarr connected, he can download one he finds on your indexers. [Security](https://github.com/ourostack/butler/blob/main/SECURITY.md) says what is enforced from outside and what rests on his own rules.

## Updates

Unless he updates himself, he says so in his daily note when newer versions have been out for a few days, at most once a week. Ask him what they change. To update him, open the Unraid terminal, download the installer again and run it with `--update`:

```bash
curl -fsSLo /tmp/ouro-butler-install.sh https://ouroboros.bot/butler/install.sh
bash /tmp/ouro-butler-install.sh --update
```

It moves him to the newest [release](https://github.com/ourostack/butler/releases), and puts the old one back if the new one doesn't start.

He can also do this himself. It's off until you switch it on, and `off` stops it again:

```bash
bash /tmp/ouro-butler-install.sh --auto-update on
```

Then he looks every six hours, installs only releases that have passed an install and an update on GitHub's machines, and waits until nobody is talking to him. If one doesn't start, he goes back, skips it and tells you in his daily note. [How it works](https://github.com/ourostack/butler/blob/main/deploy/unraid/INSTALL.md#automatic-updates).

`--uninstall` removes him, and asks before it deletes what he has learned.

## Build him

He is a product built on [Ouroboros](https://github.com/ourostack/ouroboros), the agent harness, which he pins to an exact version. His own code is in `src/`, his character in `assets/`, and everything that runs on the server in `deploy/unraid/`.

```bash
git clone https://github.com/ourostack/butler && cd butler
npm ci && npm run build
```

[AGENTS.md](https://github.com/ourostack/butler/blob/main/AGENTS.md) says how the tests run and how a change ships. Found something wrong? [Open an issue](https://github.com/ourostack/butler/issues); for a security problem, [report it privately](https://github.com/ourostack/butler/blob/main/SECURITY.md).

[MIT](https://github.com/ourostack/butler/blob/main/LICENSE)
