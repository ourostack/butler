import * as fs from "node:fs"
import type { ToolDefinition } from "@ouro.bot/cli/repertoire/tools-base"

/** Where the TV and film folders the owner shares are mounted in the Butler's container, each at /media/<name>. */
const MEDIA_ROOT = "/media"

/** The folders the owner shares with him now. The image's own /media is empty, so each folder in it is one of them. */
function sharedFolders(root: string): string[] {
  try {
    return fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => `${MEDIA_ROOT}/${entry.name}`).sort()
  } catch { return [] }
}

/**
 * The shell tool, saying which of the owner's media folders it can read. It is read from what is mounted, so every home's Butler
 * knows it, whatever release he was installed from, and it is never out of date.
 */
export function withSharedFolders(shell: ToolDefinition, root = MEDIA_ROOT): ToolDefinition {
  const folders = sharedFolders(root)
  const words = folders.length > 0
    ? `The owner shares these folders of his films and shows with you, to read: ${folders.join(", ")}. ffprobe shows a file's audio and subtitle tracks.`
    : "None of the server's film or TV folders is shared with you. The owner can choose them in Unraid: Docker, ouro-butler, Edit."
  return { ...shell, tool: { ...shell.tool, function: { ...shell.tool.function, description: `${shell.tool.function.description} ${words}` } } }
}
