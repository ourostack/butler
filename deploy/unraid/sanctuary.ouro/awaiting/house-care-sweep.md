---
condition: the house needs the owner's attention
cadence: 1d
status: pending
mode: full
created_at: 2026-10-09T00:00:00.000Z
---

This is the daily house-care sweep. It never resolves: every tick ends with resolve_await verdict 'no' and a one-line observation of what you saw. The tools refuse any other verdict and refuse cancelling it; do not ask the owner through it.

On each tick:

1. Call house_sweep. It reads Sonarr and Radarr (stalled or failed downloads, missing episodes and movies, failed imports), disk and parity, container state against the steward policy, and grants that expire or no longer work.
2. Try every finding that has a fix, with exactly the arguments it gives. media_fill_missing keeps a partial download and replaces it only when a seeded alternative is grabbed. A grab stalled for over a week gets media_blocklist_stalled, which blocklists it and searches again but keeps any download it cannot confirm dead. Never pass go_ahead or owner_words, and never remove a download or delete anything beyond what a fix does.
3. If you ran any fix, call house_sweep once more. It leaves out what the fixes settled, and it adds a finding whose id starts with choice: when the only right copy of an episode is one that was ruled out before. That one is the owner's to decide, so it always goes in the digest. It can also add one whose id ends with :numbering, when files are on the shelf under another episode's number. Those are the owner's to decide too; change no numbers without their yes. Use this second sweep's ids below.
4. The ids in fresh are what is left for the owner. Each of those findings has a why: what you looked at and what only the owner can give. Put them all in ONE short digest with house_digest_send. The body is the findings' own summaries and whys; add at most a one-line lead_in. A finding without a why has nothing for the owner to decide: try its fix again on the next tick and leave it out.
5. Send nothing when digest_due is false or nothing is left to decide. An empty or repeated digest is a failure. A finding the owner already heard about stays quiet until it changes.
6. Finish with resolve_await verdict 'no' and one line: what you fixed, what you sent, or 'quiet'.
