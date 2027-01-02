# AGENTS.md

- **What he is:** the [README](README.md). He is a product on the [Ouroboros](https://github.com/ourostack/ouroboros) harness; general agent behaviour belongs there, and what only a home server's butler needs belongs here.
- **Pull requests:** follow ourostack's [every PR merges fast](https://github.com/ourostack/.github/blob/main/agents/prs-merge-within-30-minutes.md) and publish with `gh ouro-pr`. Never bump the version: a merge that changes what ships becomes the next release (`.github/workflows/release.yml`). The title becomes the release note, and the [Releases page](https://github.com/ourostack/butler/releases) is the only changelog, so say in it what changes for the owner.
- **[Interfaces follow Ouro UI](https://github.com/ourostack/.github/blob/main/agents/interfaces-follow-ouro-ui.md)** and **[images must load on the recipient's phone](https://github.com/ourostack/.github/blob/main/agents/images-load-on-mobile.md).**
- **Asked to create a new app, site or service, separate from this repository's own?** Open [what a new app starts with](https://github.com/ourostack/.github/blob/main/agents/new-app-stack.md) before you answer. In your first reply, name the choices it lists and say which of them, if any, it marks as still open, even if you also have to ask what the app does or where it goes; leave out only the parts you know it won't have. A new app doesn't take this repository's stack by default. Running, changing or splitting up what is already here isn't a new app.
- **This repository is public.** No household's names, addresses, library, phone numbers or places, in code, tests, commits or pull requests. The guards in `.github/workflows/guards.yml` check what they can.
- **The harness is pinned exactly** in `package.json`. An hourly job opens the pull request that moves it, and his tests decide. So does a try on the image built from it (the job `try` in `tests.yml`), and one issue says so when a move stays stuck for over two hours. That needs three repository settings: the check `tests` required on main, auto-merge, and "Allow GitHub Actions to create and approve pull requests". Core modules he uses are opened by name in the harness's `exports`; to use another, open it there first. `ouroEngine` beside it pins the v2 engine he runs on the same way, in a pull request of its own. The harness is still there as a library: his root service, his installer and his tools use it.
- **His tests run on the harness's source,** because they replace parts of it. The first step puts it in `.harness` at the pinned version and installs what's missing, or says what is in the way. When everything is in place already, as it is for a Copilot cloud agent (`.github/workflows/copilot-setup-steps.yml`), it fetches nothing, so run the whole line every time:

  ```bash
  node scripts/ready-for-tests.mjs && npm run build && npm test
  ```

- **On a machine that can't reach public npm, such as a Dev Box,** `npm ci` stops with a 404: mirrors get new versions days late, and the pinned harness is usually hours old. Don't edit the lock file. Type check and build against the harness's source instead:

  ```powershell
  $v = (Get-Content package.json -Raw | ConvertFrom-Json).dependencies.'@ouro.bot/cli'
  git clone --depth 1 --branch "v$v" https://github.com/ourostack/ouroboros .harness
  cd .harness; npm ci --ignore-scripts --no-audit --no-fund; cd ..
  New-Item -ItemType Junction node_modules -Target "$PWD\.harness\node_modules"
  New-Item -ItemType Junction .harness\node_modules\@ouro.bot\cli -Target "$PWD\.harness"
  cd .harness; npm run build; cd ..
  npm run typecheck; npm run build
  ```

  His tests need Linux or a Mac, so write them here and read the result on your pull request. A run takes about six minutes and uses no Mac.
- **He runs on the v2 engine.** `src/v2/start.ts` is his container's first program: it moves the files of a home from before (`move.ts`, both ways), then keeps the engine, his Telegram, his house checks and his line to other agents running. His own tools are the MCP server `tools-server.ts`. In a chat the engine offers only what reads or records (`readOnlyHint`, or `destructiveHint` and `openWorldHint` both false); what acts, and what asks for a yes, is in the job he hands off from there. A tool without a mark is only in a job.
- **The image** is `deploy/unraid/Dockerfile`. `scripts/smoke-image.sh <image>` checks a built one; it needs Linux and refuses a machine that has a Butler. After each release, `.github/workflows/try-release.yml` installs it and updates older homes to it with the public commands, then checks what his owner does with him, and going back to the older release; it opens an issue when that fails, and marks the release with `tried.json` when it passes. A Butler who updates himself (`deploy/unraid/auto-update.mjs`) installs only marked releases, and keeps what he looked at and did in `/mnt/user/appdata/ouro-butler/trust/sanctuary/auto-update.json`. A change to how he runs, installs or updates is tried the same way on its pull request (`try-build.yml`), with a model, Telegram, Unraid and Sonarr that are all made up (`scripts/try-release/stand-ins.mjs`).
- **Old paths still work.** Hosts and earlier releases run programs at `/opt/ouro/dist/…`; `scripts/forward-harness-paths.mjs` keeps those paths pointing at the harness.
- **Ship to a server** with `npm run butler:ship -- <version>`. It takes his picture before and after, and he goes back by himself when the release doesn't get healthy. His live checks (the replay gate) read what the v1 engine left behind, so a release on v2 is shipped with `--no-gate`, once it is marked with `tried.json`; a server that updates itself needs neither. Model evals never run on a live Butler's host.
