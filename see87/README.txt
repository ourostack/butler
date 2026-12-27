A throwaway outside look at three released fixes, for issue 87. Not for merging. Every title here is made up.

Ways to hit each fault, listed before anything was run:

71 (a leftover download whose episode is already on the shelf)
  as reported: finished, not importable (matched by ID because the release has a longer show name), a copy on the shelf
  the same, with no copy on the shelf (it must not say there is one)
  a season pack where one episode is on the shelf and one isn't
  a film in Radarr, with and without a copy on the shelf
  a finished download with a normal name that isn't importable for another reason
  an unfinished download of an episode that is on the shelf (it must not be called finished)
  asked for as the whole list, by title, by id, as family and as a friend

70 (the release check calls a finished, unimported download stalled)
  as reported: that finished download is the only row
  the same row in Radarr only (the sweep checks read both queues)
  finished and waiting for another reason than "matched by ID"
  finished row and a really stalled one together, finished one first
  a really stalled one alone (it must still be picked)
  a stalled download only minutes old, a slow one that is moving, a paused one, an empty queue

80 (the audio rule: English first, and Unmanic undoing it)
  as reported: a new large file, Italian then English, forced Italian subtitle
  a small file under the size limit
  a file whose video would be re-encoded bigger
  English commentary beside the main English track; an untagged track
  a title made in another language with an English dub; one with only its own language
  an English title with no English track; a title where TMDB disagrees with Radarr
  a film as well as an episode; a file already on the shelf; the rule turned off again
  asked by the Butler's own harness, not only straight to the tool; asked by a friend
