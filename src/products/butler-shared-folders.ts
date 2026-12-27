import * as fs from "node:fs"
import * as path from "node:path"
import type { ToolDefinition } from "@ouro.bot/cli/repertoire/tools-base"

/** Where the TV and film folders the owner shares are mounted in the Butler's container, each at /media/<name>. */
const MEDIA_ROOT = "/media"

/** The folders the owner shares with him now, and whether he can open each. The image's own /media is empty, so each folder in it is one of them. */
function sharedFolders(root: string): { place: string; opens: boolean }[] {
  try {
    return fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()
      .map((name) => ({ place: `${MEDIA_ROOT}/${name}`, opens: canOpen(path.join(root, name)) }))
  } catch { return [] }
}

function canOpen(folder: string): boolean {
  try { fs.accessSync(folder, fs.constants.R_OK | fs.constants.X_OK); return true } catch { return false }
}

/**
 * The shell tool, saying which of the owner's media folders it can read. It is read from what is mounted, so every home's Butler
 * knows it, whatever release he was installed from, and it is never out of date.
 */
export function withSharedFolders(shell: ToolDefinition, root = MEDIA_ROOT): ToolDefinition {
  const folders = sharedFolders(root)
  const places = (opens: boolean) => folders.filter((folder) => folder.opens === opens).map((folder) => folder.place).join(", ")
  const words = folders.length === 0
    ? "None of the server's film or TV folders is shared with you. The owner can choose them in Unraid: Docker, ouro-butler, Edit."
    : [
        places(true) && `The owner shares these folders with you, to read: ${places(true)}. ffprobe shows a video's audio and subtitle tracks.`,
        places(false) && `The owner shares these, but their permissions on the server don't let you open them: ${places(false)}.`,
      ].filter(Boolean).join(" ")
  return { ...shell, tool: { ...shell.tool, function: { ...shell.tool.function, description: `${shell.tool.function.description} ${words}` } } }
}
