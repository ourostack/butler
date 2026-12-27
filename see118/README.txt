A throwaway outside look at released fixes, for issue 118. Not for merging. Every title here is made up.
The apps are set up with scripts from drift-remote-drain/see-87 and try-121. The cases and what is recorded are this session's. Only released images are used.

Ways to hit each fault, listed before anything was run:

115 (the sweep calls a finished download stuck at 100%, offers to replace it, no reason)
  as reported: importPending with a warning: not an upgrade, a better copy on the shelf; only a text file inside
  the same two in Radarr
  importBlocked (matched by ID), with and without a copy on the shelf, episode and film
  a season pack where one episode is on the shelf; the pack's rows each say their own
  finished and only waiting its turn, no warning
  a really stuck one, a paused one, a moving one: still called what they are
  several finished ones together; the same report asked for twice
  whatever fix the report offers for a finished one: run it as a dry run

116 and 80 (the rule throws a re-encode away; the encoder switches on a foreign subtitle)
  as reported: a large film with a dub first; a large English film with an Italian subtitle first
  a small film; a film whose re-encode comes out bigger
  two dubs; English already first and the dub second; a dub with English commentary as well
  an mp4; an episode whose re-encode comes out smaller
  library scans on and off; the encoder as Unmanic's last step
  a household that already had the rule on the older release, upgrades, and doesn't set it again; then does

121 (a foreign film that is re-encoded opens in its dub): is it still there?

Added for issue 129, listed before anything was run:

124 (a refused season pack is described by its first episode, and a missing one goes unmentioned)
  as reported: a pack of two, the first on the shelf and the second not
  the other way round; four episodes with one on the shelf in the middle
  both on the shelf: a true spare copy, which he may still call one
  neither on the shelf
  a pack whose name Sonarr understands, so it takes what it needs and refuses the rest
  one file that holds two episodes, with one of them on the shelf
  a season of 110 episodes with only the last one missing, and the downloads after it in the queue
  asked through each tool: status, diagnose, the queue for the show and the whole queue; by title and by TMDB id
  the house sweep's own lines for the same packs

123 (a slow Jellyfin leaves him with no answer about a title)
  as reported: 60 seconds, status by title; the same by TMDB id
  Jellyfin well; slow but alive (3 s); just over his limit (8 s); refusing connections; answering with an error
  a reply that starts and never ends
  the other tools that take a title: search, play, diagnose, the queue, search again, fill missing, watch history
  a title that isn't in the library, and one that only Jellyfin has: he mustn't say it's missing when he couldn't look
