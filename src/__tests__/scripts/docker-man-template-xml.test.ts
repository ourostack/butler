import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { pathToFileURL } from "node:url"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

type Folders = { folders: Array<{ source: string; target: string }>; refused: Array<{ source: string; target: string; field: string; why: string }> }

interface ParsedTemplate {
  root: { name: string; attributes: Record<string, string> }
  children: Array<{ name: string; attributes: Record<string, string>; form: "empty" | "text"; text: string }>
}

let parseDockerManTemplateXml: (input: unknown) => ParsedTemplate | null
let templateMediaFolders: (document: ParsedTemplate, onHost?: (source: string) => string) => Folders
let mediaFolderNotices: (xml: string, mounts: Array<{ Source: string; Destination: string }>, onHost?: (source: string) => string) => string[]

beforeAll(async () => {
  const loaded = await import(pathToFileURL(path.resolve(__dirname, "../../../deploy/unraid/docker-man-template-xml.cjs")).href) as {
    default: { parseDockerManTemplateXml: typeof parseDockerManTemplateXml; templateMediaFolders: typeof templateMediaFolders; mediaFolderNotices: typeof mediaFolderNotices }
  }
  ;({ parseDockerManTemplateXml, templateMediaFolders, mediaFolderNotices } = loaded.default)
})

describe("canonical DockerMan template parser", () => {
  const canonicalEmpty = "<?xml version=\"1.0\"?><Container version=\"2\"></Container>"

  it("returns exact direct-child structure without normalizing text", () => {
    expect(parseDockerManTemplateXml([
      "<?xml version=\"1.0\"?>",
      "<Container version=\"2\">",
      "  <Name> ouro-butler </Name>",
      "  <WebUI/>",
      "  <Config Target=\"/home/ouro\" Mode=\"rw\" Type=\"Path\">/mnt/user/appdata/ouro</Config>",
      "</Container>",
      "",
    ].join("\n"))).toEqual({
      root: { name: "Container", attributes: { version: "2" } },
      children: [
        { name: "Name", attributes: {}, form: "text", text: " ouro-butler " },
        { name: "WebUI", attributes: {}, form: "empty", text: "" },
        { name: "Config", attributes: { Target: "/home/ouro", Mode: "rw", Type: "Path" }, form: "text", text: "/mnt/user/appdata/ouro" },
      ],
    })
  })

  it("accepts canonical bytes and every allowed XML character range", () => {
    const text = `\t\n\r ${String.fromCodePoint(0x20, 0xD7FF, 0xE000, 0xFFFD, 0x10000, 0x10FFFF)}`

    expect(parseDockerManTemplateXml(Buffer.from(canonicalEmpty))).toEqual({ root: { name: "Container", attributes: { version: "2" } }, children: [] })
    expect(parseDockerManTemplateXml(`<?xml version="1.0"?><Container version="2"><Value>${text}</Value></Container>`)).not.toBeNull()
  })

  it("rejects unsupported inputs and malformed UTF-8 bytes", () => {
    expect(parseDockerManTemplateXml(null)).toBeNull()
    expect(parseDockerManTemplateXml(Uint8Array.of(0xFF))).toBeNull()
  })

  it("reads what Unraid writes for an ampersand, a quote or an accented letter", () => {
    const xml = "<?xml version=\"1.0\"?><Container version=\"2\"><Config Name=\"S&#xE9;ries &amp; &quot;films&quot;\" Description=\"é\">/mnt/user/Kids &amp; Family, &#xC0; voir &lt;4K&gt; &#39;&apos; &amp;amp;</Config></Container>"
    expect(parseDockerManTemplateXml(xml)!.children).toEqual([
      { name: "Config", attributes: { Name: "Séries & \"films\"", Description: "é" }, form: "text", text: "/mnt/user/Kids & Family, À voir <4K> '' &amp;" },
    ])
  })

  it.each([
    "<Container version=\"2\"></Container>",
    "\uFEFF<?xml version=\"1.0\"?><Container version=\"2\"></Container>",
    "<?xml version='1.0'?><Container version=\"2\"></Container>",
    "<?xml version=\"1.0\"?><Container></Container>",
    "<?xml version=\"1.0\"?><Container version=\"2\" extra=\"yes\"></Container>",
    "<?xml version=\"1.0\"?><Container  version=\"2\"></Container>",
    "<?xml version=\"1.0\"?><Container version=\"2\" ></Container>",
    "<?xml version=\"1.0\"?><Container version='2'></Container>",
    "<?xml version=\"1.0\"?><Container version=\"2\" version=\"2\"></Container>",
    "<?xml version=\"1.0\"?><Container version=\"2\"><Name attribute='value'>ouro-butler</Name></Container>",
    "<?xml version=\"1.0\"?><Container version=\"2\"><Name 1attribute=\"value\">ouro-butler</Name></Container>",
    "<?xml version=\"1.0\"?><Container version=\"2\"><Name attribute \"value\">ouro-butler</Name></Container>",
    "<?xml version=\"1.0\"?><Container version=\"2\"><Name attribute=\"value>ouro-butler</Name></Container>",
    "<?xml version=\"1.0\"?><Container version=\"2\"><Name attribute=\"&\">ouro-butler</Name></Container>",
    "<?xml version=\"1.0\"?><Container version=\"2\"><Name attribute=\"one\" attribute=\"two\">ouro-butler</Name></Container>",
    "<?xml version=\"1.0\"?><Container version=\"2\"><Name>ouro<Name>nested</Name>-butler</Name></Container>",
    "<?xml version=\"1.0\"?><Container version=\"2\"><!-- comment --></Container>",
    "<?xml version=\"1.0\"?><Container version=\"2\"><![CDATA[text]]></Container>",
    "<?xml version=\"1.0\"?><!DOCTYPE Container><Container version=\"2\"></Container>",
    "<?xml version=\"1.0\"?><Container version=\"2\"><?pi data?></Container>",
    ...["&", "&;", "& b", "&amp", "&nbsp;", "&#0;", "&#1;", "&#xD800;", "&#x110000;", "&#9999999;"].flatMap((text) => [
      `<?xml version="1.0"?><Container version="2"><Name>${text}</Name></Container>`,
      `<?xml version="1.0"?><Container version="2"><Name attribute="${text}">ouro-butler</Name></Container>`,
    ]),
    "<Container version=\"2\"></Container><?xml version=\"1.0\"?>",
    "<?xml bananas?><Container version=\"2\"></Container>",
    "<?XmL nope?><Container version=\"2\"></Container>",
    "<?xml version=\"1.0\"?><Container version=\"2\"><!-- \u0001 --></Container>",
    "<?xml version=\"1.0\"?><Container version=\"2\"><![CDATA[\u0001]]></Container>",
    "<?xml version=\"1.0\"?><Container version=\"2\"><?pi \u0001?></Container>",
    "<?xml version=\"1.0\"?><Container version=\"2\">text</Container>",
    "<?xml version=\"1.0\"?><Container version=\"2\"><Name>unterminated",
    "<?xml version=\"1.0\"?><Container version=\"2\"><Name>unterminated</Container>",
    "<?xml version=\"1.0\"?><Container version=\"2\"></Other>",
    "<?xml version=\"1.0\"?><Container version=\"2\"></Container><Other/>",
    "<?xml version=\"1.0\"?><Container version=\"2\"><Name>bad \u0000</Name></Container>",
    "<?xml version=\"1.0\"?><Container version=\"2\"><Name>bad \uD800</Name></Container>",
    "<?xml version=\"1.0\"?><Container version=\"2\"><Name>bad ]]></Name></Container>",
    "<?xml version=\"1.0\"?><Container version=\"2\"><Name />",
    "<?xml version=\"1.0\"?><Container version=\"2\">",
  ])("rejects input outside the canonical dialect: %s", (xml) => {
    expect(parseDockerManTemplateXml(xml)).toBeNull()
  })
})

describe("the TV and film folders the owner chose", () => {
  const field = (text: string, { target = "/media/tv", name = "TV folder (optional, read-only)", mode = "ro", type = "Path" } = {}) =>
    `<Config Name="${name}" Target="${target}" Mode="${mode}" Type="${type}">${text}</Config>`
  const films = field("/mnt/user/media/films", { target: "/media/films", name: "Film folder (optional, read-only)" })
  const template = (...fields: string[]) => `<?xml version="1.0"?>\n<Container version="2">\n${fields.join("\n")}\n</Container>\n`
  const chosen = (...fields: string[]) => templateMediaFolders(parseDockerManTemplateXml(template(...fields))!)
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "media-folders-")))
  const onHost = (source: string) => path.join(root, source)
  beforeAll(() => {
    for (const folder of ["Kids & Family, TV", "media/films", "appdata/radarr"]) fs.mkdirSync(onHost(`/mnt/user/${folder}`), { recursive: true })
    fs.symlinkSync(onHost("/mnt/user/appdata"), onHost("/mnt/user/media/link"))
    fs.writeFileSync(onHost("/mnt/user/media/file"), "")
    fs.symlinkSync("loop", onHost("/mnt/user/media/loop"))
  })
  afterAll(() => { fs.rmSync(root, { recursive: true, force: true }) })

  it("reads a name with an ampersand and a comma as the owner typed it", () => {
    expect(chosen(field("/mnt/user/Kids &amp; Family, TV/"), films)).toEqual({
      folders: [{ source: "/mnt/user/Kids & Family, TV", target: "/media/tv" }, { source: "/mnt/user/media/films", target: "/media/films" }], refused: [],
    })
  })

  it.each([
    ["set to writable", field("/mnt/user/tv", { mode: "rw" }), /set to Read Only/u],
    ["not a path", field("/mnt/user/tv", { type: "Variable" }), /type Path/u],
    ["with a colon", field("/mnt/user/Alien: Earth"), /colon/u],
    ["a whole pool", field("/mnt/user"), /a share, or a folder inside one/u],
    ["outside /mnt", field("/boot/config/tv"), /a share, or a folder inside one/u],
    ["climbing out", field("/mnt/user/media/../appdata"), /a share, or a folder inside one/u],
    ["among the apps' keys", field("/mnt/user/appdata/radarr"), /apps keep their keys/u],
    ["at an awkward container path", field("/mnt/user/tv", { target: "/media/My TV" }), /\/media\/My TV, has to be/u],
    ["at a path already taken", field("/mnt/user/other", { target: "/media/films" }), /already shares a folder at \/media\/films/u],
  ])("refuses a folder %s, says why, and keeps the other one", (_what, bad, why) => {
    const { folders, refused } = chosen(films, bad)
    expect(folders).toEqual([{ source: "/mnt/user/media/films", target: "/media/films" }])
    expect(refused).toEqual([expect.objectContaining({ field: "TV folder (optional, read-only)", why: expect.stringMatching(why) })])
  })

  it("tells the owner about each folder the Butler doesn't have, and nothing else", () => {
    const mount = (Destination: string, Source: string) => ({ Source, Destination })
    const hasFilms = mount("/media/films", "/mnt/user/media/films")
    const notices = (tv: string, mounts = [hasFilms]) => mediaFolderNotices(template(field(tv), films), mounts, onHost)
    expect(notices("/mnt/user/gone")).toEqual(["TV folder: /mnt/user/gone is not shared with the Butler: there is no such folder."])
    expect(notices("/mnt/user/media/link")).toEqual(["TV folder: /mnt/user/media/link is not shared with the Butler: it is a link, or inside one; choose the folder it leads to."])
    expect(notices("/mnt/user/media/file")).toEqual(["TV folder: /mnt/user/media/file is not shared with the Butler: it isn't a folder."])
    expect(notices("/mnt/user/media/loop")).toEqual([expect.stringMatching(/it can't be opened \(ELOOP\)/u)])
    expect(notices("")).toEqual([])
    expect(notices("/mnt/user/Kids &amp; Family, TV", [hasFilms, mount("/media/tv", "/mnt/user/Kids & Family, TV")])).toEqual([])
    expect(notices("/mnt/user/Kids &amp; Family, TV")).toEqual(["/mnt/user/Kids & Family, TV is not shared with the Butler at /media/tv, though nothing is wrong with the folder."])
    // Unraid's own Apply mounts what an update would refuse, so what counts is whether he has it.
    expect(notices("/mnt/user/appdata/radarr", [hasFilms, mount("/media/tv", "/mnt/user/appdata/radarr")])).toEqual([])
    // Two fields for one place in the container: only one folder can be there.
    expect(mediaFolderNotices(template(films, field("/mnt/user/more", { target: "/media/films" })), [hasFilms], onHost)).toEqual([expect.stringMatching(/\/mnt\/user\/more is not shared with the Butler: another field already shares/u)])
  })

  it("names the field by its path when it has no name", () => {
    expect(mediaFolderNotices(template("<Config Target=\"/media/tv\" Mode=\"ro\" Type=\"Path\">/mnt/user</Config>"), [], onHost)[0]).toMatch(/^\/media\/tv: \/mnt\/user is not shared/u)
  })

  it("says so when the settings can't be read, if he had chosen a folder", () => {
    const broken = (tv: string, mounts: Array<{ Source: string; Destination: string }> = []) => mediaFolderNotices(template("<!-- a note -->", field(tv)), mounts, onHost)
    expect(broken("/mnt/user/media/films")).toEqual([expect.stringContaining("can't be read")])
    expect(broken("")).toEqual([])
    expect(broken("/mnt/user/media/films", [{ Source: "/mnt/user/media/films", Destination: "/media/tv" }])).toEqual([])
  })
})
