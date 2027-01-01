# Backing up and editing your Butler with GitHub

Your Butler keeps everything it is in its bundle: its psyche (who it is and what it has learned), its friends, its habits and its notes. Bundle sync keeps that bundle in a private GitHub repository. After you turn it on:

- every quarter of an hour, what the Butler changed is committed and pushed to GitHub, so GitHub always holds a backup;
- you can edit the psyche from any computer, push, and the Butler has your edit within a quarter of an hour.

Without a repository on GitHub there is nowhere to push to, so sync stays off until you set one up.

You can also ask your Butler to edit its psyche in your own private chat when your relationship has family trust. On Teams, the conversation must be explicitly identified as personal; group chats, channels and conversations of unknown type cannot authorize an identity edit.

## What goes to GitHub

Sync commits the bundle except for what its exclude list leaves out. The Butler writes that list to the bundle's `.git/info/exclude` on every start, so you can read it there. It leaves out:

- credentials and keys (`**/credentials.json`, `*.key`, `*.pem`, `.env`, ssh keys);
- runtime state (`state/`, `inbox/`) and caches;
- the files each release installs, which the release replaces anyway.

You review that list yourself before sync is turned on (step 5 below), and sync makes no first push to an empty repository: that one is yours to start. The repository should be private.

## Set it up

You need a GitHub account, and shell access to the server that runs the Butler.

1. **Create an empty private repository** on GitHub, for example `<you>/butler.ouro`. Do not add a README; the Butler's history goes in first.
2. **Make a deploy key** for that repository, on the server:

   ```sh
   mkdir -p /mnt/user/appdata/ouro-butler/sync
   ssh-keygen -t ed25519 -N '' -C butler-sync -f /mnt/user/appdata/ouro-butler/sync/deploy_key
   ```

   In the repository's **Settings > Deploy keys**, add the contents of `deploy_key.pub` and tick **Allow write access**. A deploy key opens this one repository and nothing else in your account.
3. **Lock the key down** so only the sync helper can read it. The Butler itself runs as uid 10001 and must not be able to read the key; the container's `ouro-sync` user (uid 10002) pushes for it:

   ```sh
   chown 10002:10002 /mnt/user/appdata/ouro-butler/sync/deploy_key
   chmod 0400 /mnt/user/appdata/ouro-butler/sync/deploy_key
   rm /mnt/user/appdata/ouro-butler/sync/deploy_key.pub
   ```

   The template mounts this folder read-only at `/run/ouro-sync` ("Bundle sync key"). Leave that mapping as it is.
4. **Point the bundle at the repository.** Run git inside the container as the Butler, so the files keep the Butler as owner. On a fresh install the bundle has no repository yet, so make one first (skip the `init` line if `.git` already exists):

   ```sh
   docker exec -u 10001 ouro-butler git -C /home/ouro/AgentBundles/butler.ouro init -q -b main
   docker exec -u 10001 ouro-butler git -C /home/ouro/AgentBundles/butler.ouro remote add origin git@github.com:<you>/butler.ouro.git
   ```

   Sync talks only to `git@github.com`, and only to the one repository the remote names.

   These commands use the Butler's name, `butler`, which every release from the rename on runs as. If the container runs an older release (its `docker inspect ouro-butler --format '{{json .Config.Entrypoint}}'` ends in `"sanctuary"`), use `sanctuary` instead, here and below. The folder on the host keeps its name, `agent/sanctuary.ouro`, either way.
5. **Look at what would go up**, before sync is on. This lists every file sync would commit: what is tracked now and what is new, less the exclude list:

   ```sh
   docker exec -u 10001 ouro-butler git -C /home/ouro/AgentBundles/butler.ouro ls-files --cached --others --exclude-standard
   ```

   Make sure nothing private is in it. If something is, stop here: add it to the bundle's `.gitignore`, or move it out of the bundle, and list again.
6. **Turn sync on** in the bundle's `agent.json`:

   ```json
   "sync": { "enabled": true, "branch": "main" }
   ```

7. **Restart the container.** Within a minute or two sync commits what you looked at in step 5, and holds the first push to the empty repository.
8. **Make the first push** once you are happy with what goes up:

   ```sh
   docker exec -u 10001 ouro-butler git -C /home/ouro/AgentBundles/butler.ouro push origin main
   ```

   The repository on GitHub now has the bundle. From now on, changes follow on their own.

## Edit the Butler from your computer

```sh
git clone git@github.com:<you>/butler.ouro.git
cd butler.ouro
# edit psyche/SOUL.md, psyche/TACIT.md and the rest
git commit -am "teach it something"
git push
```

Every quarter of an hour the Butler pulls from GitHub, so your edit is live soon after. Use your own account's ssh key for this clone, not the deploy key.

When you and the Butler change the same lines, no file changes and nothing is lost: both versions stay in their own commits, and the Butler hears which files clash and settles it.

## Turning it off

Set `"enabled": false` in `agent.json` and restart the container. The bundle keeps its `.git` and its history; nothing more is pushed. You can then remove the deploy key from GitHub and delete `/mnt/user/appdata/ouro-butler/sync/deploy_key`.
