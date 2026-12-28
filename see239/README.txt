A throwaway look at a released fix, for issue 239: #238 for #185 (media_search) and #188 (media_request_status, media_play_or_resolve). Not for merging. Every title is made up and only released images are used. Sonarr, Radarr and Jellyfin are real, on GitHub machines that are thrown away. Jellyseerr, Prowlarr, the indexer's contents and the title catalogues are stand-ins. No model takes part. Built on the setup for issue 217, whose cases all run again.

Listed before anything was run, and before reading the change:
- every spelling #217 found broken, and every one #238 names.
- last, final, new, next, finale, premiere, pilot: before, after and round the name, with a season, with 's, commas, capitals and slips; the bare words with no name.
- a year as 2025's, "version of", '25, with film, movie, show or series, with an episode; a wrong year; a year choosing between two titles of one name.
- a path whose file name has no title, an id tag in a folder, one special, Windows and home paths, a group in brackets in front or behind, a folder of random letters; bare "/", "~x" and ".mkv", which must not crash.
- titles that hold the dropped words, beside the shorter title: The Last Orchard and Orchard, The New Ferryman and Ferryman, Quill: The Final Episode and Quill, Film Barn and Barn, Season Finale, The 1999 Version, Latest Tram, [COIL].
- what nobody has, what only Jellyfin has, what is only asked for; an app away; a loose Jellyseerr; an id for one title beside another's name.
- tools that change things: what reaches the apps and the indexer is counted, with plain names as the control.
- everything that answered well before must answer the same.

Second run, for #248 (#246 for #236), alpha.155 and alpha.156, written before running:
a slip in the name of something only Jellyfin has: a letter missing, swapped, doubled or wrong; two slips; words joined; one word only;
with a year (right and wrong), an episode (there and not), a season, a file name, a path; accents and Cyrillic; short names; numbers and sequels;
near-identical names; a film and a show of one name; a request found by a single word; titles spelled right; titles nobody has;
every offered title picked and asked for again; Jellyfin, Jellyseerr and Sonarr away; the tools that change something.
