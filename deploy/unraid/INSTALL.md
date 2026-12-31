# Install Media Server Butler on Unraid

Butler is an agent that lives on your Unraid server and looks after it with you over Telegram. It answers questions about the array, disks and containers, tells you when something goes wrong, and can update containers when you ask. It is an **alpha**: expect rough edges, and keep your own backups.

## What you need

- Unraid **7.2 or newer**, with Docker enabled and a working internet connection.
- An **Anthropic API key** from [console.anthropic.com](https://console.anthropic.com/settings/keys), with credit on the account. The Butler uses Claude models.
- A **Telegram bot** for the Butler: message [@BotFather](https://t.me/BotFather), send `/newbot`, and keep the token it gives you.
- About 10 minutes at the Unraid web terminal.

## Install

Open the Unraid web terminal (the `>_` icon at the top right), then download the installer, read it if you like, and run it:

```bash
curl -fsSLo /tmp/ouro-butler-install.sh https://ouroboros.bot/butler/install.sh
less /tmp/ouro-butler-install.sh   # optional: read it first
bash /tmp/ouro-butler-install.sh
```

The installer asks for your name, the Butler's name, the Anthropic key and the bot token. Secrets are read with the terminal's echo off and never appear on a command line. It then:

1. pulls the Butler image `ghcr.io/ourostack/butler` and seeds the Butler's files in `/mnt/user/appdata/ouro-butler`;
2. starts the Butler's vault, a small [Vaultwarden](https://github.com/dani-garcia/vaultwarden) container called `ouro-butler-vault` that only this server can reach, and stores the Anthropic key in it. You don't sign up for anything or choose a password: its unlock phrase is generated and kept on your server;
3. creates two Unraid API keys for the Butler, `Butler RO …` (read-only) and `Butler RW …` (read-only plus Docker update), and stores them in the vault;
4. asks you to send your bot any message on Telegram, so it learns your Telegram id and answers only you;
5. installs the root authority, a small service that holds the Telegram token outside the Butler's container, and starts the Butler as the `ouro-butler` container.

When it prints `Butler … is running`, say hello to your bot on Telegram.

To install a specific release instead of the newest one, pass `--version 0.2.0-alpha.N`. To keep the Butler's secrets on a Vaultwarden server you already run, pass `--vault-server https://vault.example.com`. That server must allow new accounts while you install, and the installer then asks you for an email address and an unlock phrase for the Butler's account. Write the phrase down.

## Tell it about your home

The Butler reads two files you own and that updates never overwrite:

- `/mnt/user/appdata/ouro-butler/agent/sanctuary.ouro/house/house.json`: names (`ownerName`, `butlerName`, `householdName`), `publicEndpoints` it should check (each `{ "name", "url" }`), and `requiredContainers` it should treat as must-run.
- `/mnt/user/appdata/ouro-butler/agent/sanctuary.ouro/house/HOUSE.md`: anything else worth knowing, in plain words: who lives here, what each container is for, what matters most.

Edit them as root and keep the owner and mode (`chown 10001:10001`, `chmod 600`). The Butler picks up changes at its next conversation.

## Connect your media apps

If you run Sonarr, Radarr, Prowlarr, Jellyseerr, Jellyfin, SABnzbd, Deluge or Bookshelf (or Readarr, which it continues), the Butler can answer questions about them, handle requests and look after downloads. With Bookshelf and Prowlarr he can also download a book or audiobook he finds on your indexers. Every one is optional, and they can be on this server or another. Run the installer again with `--media`:

```bash
curl -fsSLo /tmp/ouro-butler-install.sh https://ouroboros.bot/butler/install.sh
bash /tmp/ouro-butler-install.sh --media
```

It asks for each app's address and API key (for Deluge, the password of its web page), and checks that the app answers before it saves anything. Find the key in the app under **Settings → General**, or for Jellyfin under **Dashboard → API Keys** and for SABnzbd under **Config → General**. Press Enter to leave an app as it is. Run it again whenever an address or a key changes.

Once Sonarr or Radarr is connected, he does three things there without asking you first:

- He clears stuck downloads and asks for another copy.
- Once a day he looks for films and episodes you monitor but don't have, and downloads them. To keep him from fetching a title, stop monitoring it in Sonarr or Radarr.
- He deletes a film or episode file that is plainly fake: a film that runs under 70% of its length, an episode under 30%, or a film downloaded before its digital release. To keep a title he'd judge that way, give it the tag `runtime-ok` in Sonarr or Radarr.

The keys are kept in `/mnt/user/appdata/ouro-butler/agent/sanctuary.ouro/mcp/media-credentials.json`, which only he and root can read; to disconnect an app, remove its entry there and restart the container.

## Let him look at your files

He can also read your TV and film files themselves, so he can tell you which audio tracks an episode has, or whether a file is really in 4K. This is off until you choose the folders:

1. In Unraid, open **Docker**, click **ouro-butler** and choose **Edit**.
2. Fill in **TV folder** and **Film folder**. Pick only the folders with your shows and films in them, not the whole media share. He can see everything inside.
3. Click **Apply**. He restarts, which takes a minute or two.

He can only read these folders, and updates keep your choice. To take a folder back, empty its field and click **Apply**. An update leaves out a folder it can't share, such as one that is gone or one inside `appdata`, where apps keep their keys. It ends by naming the folder and saying why.

## Let someone else talk to him

When someone new messages his bot, he tells them he has asked you, and doesn't read the message until you allow them. You get a card, "Unknown Telegram contact", with **Allow**, **Deny** and **Block**. The name on it is whatever they call themselves on Telegram, so check with the person first. Allow someone and they can ask him about the house, and look after films and shows with him: request them, choose releases, clear stuck downloads, and change what is monitored. Commands on the server stay yours.

## Back it up

Everything the Butler is and knows, his vault and its unlock phrase included, is in `/mnt/user/appdata/ouro-butler`. Include that folder in your appdata backup, and keep the backup as private as the server: whoever has it can open the vault. (If you installed him with `--vault-server`, his vault is on that server instead, and the folder still holds the phrase.)

## Updates

Download the installer again and run it with `--update`:

```bash
curl -fsSLo /tmp/ouro-butler-install.sh https://ouroboros.bot/butler/install.sh
bash /tmp/ouro-butler-install.sh --update
```

It moves the Butler to the newest [release](https://github.com/ourostack/butler/releases) and keeps his memory, vault and Telegram bot. If the new release doesn't start, it puts the old one back. Add `--version 0.2.0-alpha.N` to pick a release.

A Butler that was installed from `ghcr.io/ourostack/ouroboros-butler` moves here the same way. To go back to that image, choose 0.1.0-alpha.2679 or newer; earlier ones don't know this one. That uses the tool the update left on your server: `node /mnt/user/appdata/ouro-butler/installer/sanctuary-butler-upgrade.mjs`.

### Automatic updates

He can move to newer releases by himself. This is off until you switch it on:

```bash
curl -fsSLo /tmp/ouro-butler-install.sh https://ouroboros.bot/butler/install.sh
bash /tmp/ouro-butler-install.sh --auto-update on
```

`--auto-update off` switches it off again. If the installer says the release he runs can't update itself yet, run it with `--update` first.

- **When:** he looks every six hours. An update downloads up to a gigabyte and takes him away for a few minutes, so it waits while he is busy, and until nobody has written to him for ten minutes.
- **What:** the newest release that GitHub's machines have installed, updated to and talked to. Those machines aren't Unraid servers, and they use stand-ins for Telegram and the model, so a release can still go wrong on yours.
- **If it doesn't start:** the old release comes back, as with an update by hand. He doesn't try that one again, and goes on to the next.
- **What you hear:** nothing while it works. He tells you in his daily note when an update failed, and again if none has worked for three days though newer ones are out. If he isn't running after a failed update, Unraid shows a notification.

What it looked at and did, and when, is in `/mnt/user/appdata/ouro-butler/trust/sanctuary/auto-update.json`. He can read that file too, so you can ask him.

## Known limits of the alpha

- Unraid only, version 7.2 or newer. No docker compose or other hosts yet.
- Anthropic is the supported model provider.
- One owner per Butler: the Telegram account that messaged him during install.
- If the installer stops partway, fix the reported problem and run it again; it reuses the files and vault it already made. On a server that already has a Butler it changes nothing unless you pass `--update`, `--media` or `--uninstall`.
- If a first install failed and its undo did not finish, or running the installer again then says a Butler is already installed or a template transaction is pending, [remove him](#stopping-and-removing) and choose to keep his files, then fix the reported problem and install again. `--update` needs an installed Butler and cannot repair that state. If he had been working before you saw one of those messages, keep him and [ask for help](#help) first.
- The vault uses port 8743 on the server's own loopback address. If something else already uses that port, the installer stops and says so.

## Stopping and removing

Stopping the `ouro-butler` container on the Docker tab doesn't stop him for long: his root service starts it again within a few minutes. To stop him, remove him and keep his files; installing again later picks up where he left off.

To remove him, download the installer again and run it with `--uninstall`:

```bash
curl -fsSLo /tmp/ouro-butler-install.sh https://ouroboros.bot/butler/install.sh
bash /tmp/ouro-butler-install.sh --uninstall
```

It asks first, then removes the containers, the root service and its boot hook, the template and the Butler's Unraid API keys. If you had your own `/boot/config/stop` script when you installed him, it goes back where it was. It asks separately whether to delete `/mnt/user/appdata/ouro-butler`; keep it and a later install picks up where this one left off. It tells you if anything is left. The Telegram bot and the Anthropic key live with those services, so close them there.

To cut the Butler off at once without the installer, revoke its access at the source: delete the two `Butler RO …`/`Butler RW …` keys under **Settings → Management Access → API Keys**, revoke the bot token with @BotFather (`/revoke`), delete the Anthropic key in the Anthropic console, and give Sonarr and the other apps you connected new API keys.

## Help

Open an issue at [github.com/ourostack/butler](https://github.com/ourostack/butler/issues). Please include the installer's output (it never prints your secrets) and, for install failures, `/var/log/ouro-butler-install.log`.
