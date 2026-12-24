# Let the Butler read your Jellyfin library

When you ask about storage, the Butler can compare what Jellyfin holds with what Unmanic has converted. He needs a Jellyfin user of his own for that. This is optional: without it he still starts, and answers from Unmanic alone.

## Create his user

In Jellyfin's **Users** dashboard, add a user for him, then:

- Leave administrator access off.
- Turn off access to all libraries, then allow exactly your Movies and TV libraries.
- Turn off access for all devices, then allow only his device. Its id is his name as a lowercase slug, followed by `-sanctuary`: `the-butler-sanctuary` for "the Butler".
- Leave playback, transcoding, remuxing, conversion, remote access and control, live TV, SyncPlay, sharing, deletion and downloads off.

He checks all of this before each read, and refuses to read if the user can do more.

## Give him the details

Run these on your server. The last one asks for the access token without showing it, so it stays out of your command history.

```sh
docker exec -it ouro-butler node /opt/ouro/dist/heart/daemon/ouro-entry.js vault config set --agent butler --scope machine --key jellyfin.userId --value '<user-id>'
docker exec -it ouro-butler node /opt/ouro/dist/heart/daemon/ouro-entry.js vault config set --agent butler --scope machine --key jellyfin.folderIds --value '<movies-folder-id>,<tv-folder-id>'
docker exec -it ouro-butler node /opt/ouro/dist/heart/daemon/ouro-entry.js vault config set --agent butler --scope machine --key jellyfin.accessToken
```

Restart his container, then ask him about media storage. Never put the token in a file, a command, a log or a chat.

## Change or remove it

To change the token, make a new one for the same user, set `jellyfin.accessToken` again, restart him, check that he can read, then revoke the old one. To stop his access, disable the Jellyfin user.
