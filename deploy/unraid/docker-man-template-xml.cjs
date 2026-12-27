"use strict"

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
    const value = xml.slice(index + 1, end)
    if (!/^[\x20-\x7E]*$/u.test(value) || value.includes("<") || value.includes("&")) return null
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

// Canonical DockerMan dialect: exact declaration and Container root, flat leaf children, double-quoted ASCII attributes, and literal text without entities or auxiliary XML constructs.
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
    const text = xml.slice(index, end)
    if (text.includes("&") || text.includes("]]>")) return null
    children.push({ name: child.name, attributes: child.attributes, form: child.form, text })
    index = end + close.length
  }
  return null
}

const MEDIA_TARGET = /^\/media\/[a-z0-9][a-z0-9-]{0,31}$/u
// Shares that hold keys, or the server's own workings. The Butler's shell can read whatever is mounted.
const NEVER_MEDIA = new Set(["appdata", "domains", "system"])

/** Whether a bind is a media folder the owner may share with the Butler: a share, or a folder in one, at /media/<name>. */
function isMediaFolder(source, target) {
  if (!MEDIA_TARGET.test(target) || !/^\/mnt\/[^:,]+$/u.test(source)) return false
  const parts = source.split("/").slice(1)
  return parts.length >= 3 && parts.every((part) => part !== "" && part !== "." && part !== "..") && !parts.some((part) => NEVER_MEDIA.has(part.toLowerCase()))
}

/**
 * The media folders the owner chose in the template: read-only Path Configs at /media/<name>. One left empty is not chosen.
 * `refused` holds the targets that may not be mounted: writable, twice the same, or not a media folder.
 */
function templateMediaFolders(document) {
  const configs = document.children.filter((child) => child.name === "Config" && child.attributes.Target?.startsWith("/media/") && child.text.trim() !== "")
  const folders = []
  const refused = []
  for (const { attributes, text } of configs) {
    // Unraid's folder picker ends a folder with a slash.
    const folder = { source: text.trim().replace(/\/+$/u, ""), target: attributes.Target }
    if (attributes.Type === "Path" && attributes.Mode === "ro" && isMediaFolder(folder.source, folder.target) && !folders.some((other) => other.target === folder.target)) folders.push(folder)
    else refused.push(folder.target)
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

module.exports = { decodeUtf8, isMediaConfig, isMediaFolder, parseDockerManTemplateXml, templateMediaFolders }
