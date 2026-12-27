"use strict"

const fs = require("node:fs")
const path = require("node:path")
const { TextDecoder } = require("node:util")

const DECLARATION = "<?xml version=\"1.0\"?>"
const ROOT_OPEN = "<Container version=\"2\">"
const ROOT_CLOSE = "</Container>"
const NAME_START = /^[A-Za-z_]$/u
const NAME_CHARACTER = /^[A-Za-z0-9_.:-]$/u
const XML_WHITESPACE = /^[\t\n\r ]$/u
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true })

function decodeUtf8(value) {
  if (typeof value === "string") return value
  if (!(value instanceof Uint8Array)) throw new TypeError("DockerMan template bytes are invalid")
  return UTF8_DECODER.decode(value)
}

function skipWhitespace(value, start) {
  let index = start
  while (XML_WHITESPACE.test(value[index] ?? "")) index += 1
  return index
}

function readName(value, start) {
  if (!NAME_START.test(value[start] ?? "")) return null
  let index = start + 1
  while (NAME_CHARACTER.test(value[index] ?? "")) index += 1
  return { name: value.slice(start, index), index }
}

function readOpenTag(xml, start) {
  if (xml[start] !== "<") return null
  const parsedName = readName(xml, start + 1)
  if (!parsedName) return null
  const attributes = new Map()
  let index = parsedName.index
  while (index < xml.length) {
    if (xml[index] === ">") return { name: parsedName.name, attributes: Object.fromEntries(attributes), form: "text", index: index + 1 }
    if (xml.startsWith("/>", index)) return { name: parsedName.name, attributes: Object.fromEntries(attributes), form: "empty", index: index + 2 }
    const whitespaceEnd = skipWhitespace(xml, index)
    if (whitespaceEnd === index) return null
    index = whitespaceEnd
    if (xml[index] === ">" || xml.startsWith("/>", index)) continue
    const attribute = readName(xml, index)
    if (!attribute || attributes.has(attribute.name)) return null
    index = skipWhitespace(xml, attribute.index)
    if (xml[index] !== "=") return null
    index = skipWhitespace(xml, index + 1)
    if (xml[index] !== "\"") return null
    const end = xml.indexOf("\"", index + 1)
    if (end === -1) return null
    const raw = xml.slice(index + 1, end)
    const value = /[<\t\n\r]/u.test(raw) ? null : decodeEntities(raw)
    if (value === null) return null
    attributes.set(attribute.name, value)
    index = end + 1
  }
  return null
}

function hasValidXmlCharacters(value) {
  for (const character of value) {
    const codePoint = character.codePointAt(0)
    if (!(codePoint === 0x9 || codePoint === 0xA || codePoint === 0xD
      || (codePoint >= 0x20 && codePoint <= 0xD7FF)
      || (codePoint >= 0xE000 && codePoint <= 0xFFFD)
      || (codePoint >= 0x10000 && codePoint <= 0x10FFFF))) return false
  }
  return true
}

const NAMED_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" }

/** The text with XML's own entities read, or null when an `&` starts anything else. */
function decodeEntities(value) {
  let valid = true
  const decoded = value.replace(/&(?:(amp|lt|gt|quot|apos);|#(\d{1,7});|#x([0-9A-Fa-f]{1,6});)?/gu, (_match, name, decimal, hex) => {
    if (name) return NAMED_ENTITIES[name]
    const codePoint = decimal ? parseInt(decimal, 10) : parseInt(hex, 16)
    if (codePoint <= 0x10FFFF && hasValidXmlCharacters(String.fromCodePoint(codePoint))) return String.fromCodePoint(codePoint)
    valid = false
    return ""
  })
  return valid ? decoded : null
}

// Canonical DockerMan dialect: exact declaration and Container root, flat leaf children, double-quoted attributes, and no auxiliary XML
// constructs. Unraid saves `&` as `&amp;` and an accented letter as a number, so text and attributes come back as the owner typed them.
function parseDockerManTemplateXml(input) {
  let xml
  try { xml = decodeUtf8(input) } catch { return null }
  if (!hasValidXmlCharacters(xml) || !xml.startsWith(DECLARATION)) return null
  let index = skipWhitespace(xml, DECLARATION.length)
  if (!xml.startsWith(ROOT_OPEN, index)) return null
  index += ROOT_OPEN.length
  const children = []
  while (index < xml.length) {
    index = skipWhitespace(xml, index)
    if (xml.startsWith(ROOT_CLOSE, index)) {
      index = skipWhitespace(xml, index + ROOT_CLOSE.length)
      return index === xml.length ? { root: { name: "Container", attributes: { version: "2" } }, children } : null
    }
    const child = readOpenTag(xml, index)
    if (!child) return null
    index = child.index
    if (child.form === "empty") {
      children.push({ name: child.name, attributes: child.attributes, form: child.form, text: "" })
      continue
    }
    const close = `</${child.name}>`
    const end = xml.indexOf("<", index)
    if (end === -1 || !xml.startsWith(close, end)) return null
    const raw = xml.slice(index, end)
    const text = raw.includes("]]>") ? null : decodeEntities(raw)
    if (text === null) return null
    children.push({ name: child.name, attributes: child.attributes, form: child.form, text })
    index = end + close.length
  }
  return null
}

const MEDIA_TARGET = /^\/media\/[a-z0-9][a-z0-9-]{0,31}$/u
// Shares that hold keys, or the server's own workings. The Butler's shell can read whatever is mounted.
const NEVER_MEDIA = new Set(["appdata", "domains", "system"])

/** Why a folder may not be mounted for the Butler at /media/<name>, in words for the owner, or null when it may. */
function mediaFolderProblem(source, target) {
  if (!MEDIA_TARGET.test(target)) return `its container path, ${target}, has to be /media/ and one name in small letters, such as /media/tv`
  if (/[\p{Cc}:]/u.test(source)) return "a folder with a colon, a tab or a line break in its name can't be shared"
  const parts = source.split("/").slice(1)
  if (!source.startsWith("/mnt/") || parts.length < 3 || parts.some((part) => part === "" || part === "." || part === "..")) return "it isn't a share, or a folder inside one, such as /mnt/user/media/tv"
  if (parts.some((part) => NEVER_MEDIA.has(part.toLowerCase()))) return "nothing in appdata, domains or system is shared, because apps keep their keys there"
  return null
}

/** Whether a bind is a media folder the owner may share with the Butler: a share, or a folder in one, at /media/<name>. */
function isMediaFolder(source, target) { return mediaFolderProblem(source, target) === null }

/** Why a folder that may be mounted can't be, as it is on disk, or null. A link could lead out of the share to a folder that holds keys, so the folder must be where the template says it is. */
function folderOnDiskProblem(source, onHost) {
  try {
    if (!fs.statSync(onHost(source)).isDirectory()) return "it isn't a folder"
    return fs.realpathSync(onHost(source)) === path.join(fs.realpathSync(onHost("/mnt")), source.slice("/mnt".length)) ? null
      : "it is a link, or inside one; choose the folder it leads to"
  } catch (error) { return error.code === "ENOENT" ? "there is no such folder" : `it can't be opened (${error.code})` }
}

/**
 * The media folders the owner chose in the template: read-only Path Configs at /media/<name>. One left empty is not chosen.
 * `refused` holds the ones that may not be mounted, each with why. One refused folder never takes another with it.
 * `onHost` says where a host path is, and with it the folders are looked up on disk too.
 */
function templateMediaFolders(document, onHost) {
  const configs = document.children.filter((child) => child.name === "Config" && child.attributes.Target?.startsWith("/media/") && child.text.trim() !== "")
  const folders = []
  const refused = []
  for (const { attributes, text } of configs) {
    // Unraid's folder picker ends a folder with a slash.
    const folder = { source: text.trim().replace(/\/+$/u, ""), target: attributes.Target }
    const why = attributes.Type !== "Path" ? "its field has to be of the type Path"
      : mediaFolderProblem(folder.source, folder.target)
        ?? (attributes.Mode !== "ro" ? "its field has to be set to Read Only"
          : folders.some((other) => other.target === folder.target) ? `another field already shares a folder at ${folder.target}`
            : onHost ? folderOnDiskProblem(folder.source, onHost) : null)
    if (why === null) folders.push(folder)
    else refused.push({ ...folder, field: attributes.Name || folder.target, why })
  }
  return { folders, refused }
}

/** Whether a template Config is a media folder field: one the owner left empty, or one that may be mounted. */
function isMediaConfig(config) {
  if (!config.attributes.Target?.startsWith("/media/")) return false
  return config.text.trim() === ""
    ? config.attributes.Type === "Path" && config.attributes.Mode === "ro" && MEDIA_TARGET.test(config.attributes.Target)
    : templateMediaFolders({ children: [config] }).folders.length === 1
}

/**
 * What to tell the owner after an update: one line for each folder he chose that the running Butler doesn't have, with why.
 * `mounts` is the container's own list. No lines when every chosen folder is there.
 */
function mediaFolderNotices(xml, mounts, onHost) {
  const document = parseDockerManTemplateXml(xml)
  if (!document) {
    return !mounts.some((mount) => mount.Destination.startsWith("/media/")) && /Target="\/media\/[^"]*"[^>]*>\s*[^<\s]/u.test(xml) ? ["No TV or film folder is shared with the Butler: his settings on Unraid's Docker page can't be read."] : []
  }
  const { folders, refused } = templateMediaFolders(document, onHost)
  const absent = ({ source, target }) => !mounts.some((mount) => mount.Source === source && mount.Destination === target)
  const label = (field) => field.replace(/\s*\(optional, read-only\)$/u, "")
  return [
    ...refused.filter(absent).map(({ field, source, why }) => `${label(field)}: ${source} is not shared with the Butler: ${why}.`),
    ...folders.filter(absent).map(({ source, target }) => `${source} is not shared with the Butler at ${target}, though nothing is wrong with the folder.`),
  ]
}

module.exports = { decodeUtf8, isMediaConfig, isMediaFolder, mediaFolderNotices, parseDockerManTemplateXml, templateMediaFolders }
