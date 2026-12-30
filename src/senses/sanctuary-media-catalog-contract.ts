import { emitNervesEvent } from "@ouro.bot/cli/nerves/runtime"
import { normalizeSanctuaryMediaText } from "./sanctuary-media-optimization"

const LEGACY_CATALOG_TOOL = "sanctuary_search_media_catalog"
const MEDIA_SEARCH_TOOL = "media_search"
// These checks catch an answer that contradicts what the read returned: a count, or on the shelf or not. Anything unclear
// passes: how he says it is his, and a wrong rejection costs the person a whole round.
// Chosen by the Butler's maintainer, 2026-12-23, as a judgement: each rejection already states what the read found, so a
// third in a row is likelier this check misreading him than him insisting, and without a stop the turn ends with no answer.
const MAX_REJECTIONS = 2
const LATER = /\b(?:when(?:ever)?|once|until|till|as\s+soon\s+as|if|after|before)\b[^.!?;]*/giu
const PLEASANTRY = /\b(?:no\s+(?:problems?|worries|trouble|complaints?|issues?)|not\s+a\s+problem|not\s+only)\b/giu
const SOON = "(?:(?:all|both|already|now|right|currently|yet|actually)\\s+)*"
const SHELF = "(?:on\\s+(?:the|our)\\s+shelf|on\\s+jellyfin|in\\s+(?:the|our)\\s+(?:library|collection)|available|there|here|ready(?:\\s+to\\s+watch)?)"
const IT = "(?:it|that|both|them|all\\s+(?:of\\s+them|three))"
const ABSENT = new RegExp(`\\b(?:not|isn[’']t|aren[’']t|never)\\s+${SOON}${SHELF}\\b|\\b(?:we|you|i)\\s+(?:don[’']t|do\\s+not|haven[’']t)\\b(?=\\s*(?:[.,;!?—-]|$)|\\s+${SOON}(?:have|got)\\b)|\\b(?:couldn[’']t|can[’']t|didn[’']t|did\\s+not)\\s+find\\s+${IT}\\b|\\bmissing\\b|(?:\\bis|[’']s)\\s+gone\\b|\\bnot\\s+yet\\b(?!\\s+in\\b)`, "iu")
const PRESENT = new RegExp(`(?:\\bis|\\bare|[’']s|[’']re|\\bgot\\s+${IT})\\s+${SOON}${SHELF}\\b|\\b(?:we|you)\\s+do\\b(?!\\s+not)|\\b(?:we|you)(?:\\s+(?:already\\s+)?have|[’']ve(?:\\s+already)?\\s+got)\\s+${IT}\\b|\\bcan\\s+watch\\s+${IT}\\s+(?:now|right|tonight)\\b`, "iu")
const ON_ITS_WAY = /\b(?:grabbing|getting|fetching|downloading|requested|requesting|searching|looking\s+for|on\s+(?:its|the)\s+way|coming)\b/iu
const DENIES_ACCESS = /\b(?:can(?:not|[’']t)|couldn[’']t|unable\s+to|don[’']t\s+have|have\s+no|lost)\s+(?:(?:currently|actually|even|to|any)\s+)*(?:see|browse|access|view|reach)(?:\s+to)?\s*(?:(?:it|them|anything|everything|(?:any\s+of\s+)?(?:the|our)\s+(?:\w+\s+)?(?:library|shelf|titles?|films?|movies?|shows?|jellyfin)|jellyfin)\b|[.,;!]|$)|\b(?:library|shelf|jellyfin)\s+is\s+(?:currently\s+)?(?:down|invisible|unavailable|inaccessible|not\s+(?:visible|accessible|available))\b/iu
const MEDIA_COUNT = /(?<![\d,.])(\d[\d,]*)\s+(?:titles?|movies?|films?|shows?|episodes?|items?)\b/giu
// A count of part of the shelf ("episodes of The Kite Show") is not the shelf's size, so only these words may surround the question.
const WHOLE_SHELF_COUNT = /^(?:(?:hey|so|ok|and|how|many|count|the|of|all|our|my|movies|films|film|movie|shows|show|tv|episodes|titles|items|or|do|does|have|has|got|we|you|i|can|see|are|is|there|in|on|shelf|library|lib|jellyfin|now|right|currently|total|altogether)(?:\s+|$))+$/u

/** Whether the answer says it is on the shelf (true), says it isn't (false), or leaves it open. What will be true later is not a claim about now. */
function saysOnShelf(answer: string): boolean | undefined {
  const now = answer.replace(PLEASANTRY, " ").replace(LATER, " ").trim()
  const absent = ABSENT.test(now)
  const present = PRESENT.test(now)
  const opens = /^(?:yes|yep|yeah)\b/iu.test(now) ? true : /^(?:no|nope)\b/iu.test(now) ? false : undefined
  // A "yes" or "no" that the rest pulls against is his to have meant.
  if (absent !== present) return opens === undefined || opens === present ? present : undefined
  return absent || ON_ITS_WAY.test(now) ? undefined : opens
}

const TITLE_LIST_GLUE = new Set(["and", "are", "catalog", "film", "films", "from", "have", "here", "in", "is", "library", "movie", "movies", "on", "shelf", "show", "shows", "the", "these", "titles", "we"])

type MediaRequestKind = "visibility" | "title_lookup" | "taste_recommendation" | "other"

interface CatalogEvidence {
  query: string
  /** The whole shelf's size; media_search reports only how many titles one search matched, so it has none. */
  totalItems: number | null
  titles: string[]
  /** What the read says about each title: on the shelf, not on it, or unknown. */
  shelf: { title: string; onShelf: boolean | undefined }[]
}

function requestKind(request: string, titleQuery: string): MediaRequestKind {
  if (/\b(?:favorite|favourite|recommend|suggest|pick|what (?:movie|film|show) should|should (?:we|i) (?:watch|add)|what to watch|missing from|must (?:watch|add|get))\b/u.test(request)) return "taste_recommendation"
  if (/\b(?:see|visible|visibility|access|accessible|browse|browseable|browsable)\b.*\b(?:jellyfin|library|lib|catalog|shelf)\b|\b(?:jellyfin|library|lib|catalog|shelf)\b.*\b(?:see|visible|visibility|access|accessible|browse|browseable|browsable)\b/u.test(request)) return "visibility"
  if (titleQuery) return "title_lookup"
  return "other"
}

function requestedListCount(request: string): number | null {
  const match = request.match(/\b(?:show|list)\s+(?:me\s+)?(one|two|three|four|five|six|seven|eight|nine|ten|[1-9]|1[0-9]|20)\b/u)
  if (!match) return null
  const words: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 }
  return words[match[1]!] ?? Number(match[1])
}

// "do you have any idea when…" asks about something, it does not name a title (2026-10-24 Telegram step-limit loop).
const NOT_A_TITLE = /^(?:any|an|a|no|some)\s+(?:idea|clue|eta|update|updates|news|word|sense|guess|info|information|time|way|chance)\b/u

// "can we have SABnzbd ignore sample files?" asks for something to be done in an app.
const NAMES_AN_APP = /^(?:sabnzbd|sab|deluge|unmanic|sonarr|radarr|lidarr|bookshelf|prowlarr|bazarr|jellyseerr|jellyfin)\b/u

function requestedTitle(request: string): string {
  if (/\bhow many\b/u.test(request)) return ""
  const conversationalSuffixRemoved = request.replace(/\s+(?:please|(?:right\s+)?now|currently)$/u, "")
  // "can you have …" asks for something to be done, not what is on the shelf.
  const haveMatch = conversationalSuffixRemoved.match(/\b(?:(?:do|did)\s+(?:we|you)|(?:can|could)\s+we)\s+(?:have|got|stock)\s+(.+)$/u)
  if (haveMatch) return NOT_A_TITLE.test(haveMatch[1]!) || NAMES_AN_APP.test(haveMatch[1]!) ? "" : haveMatch[1]!.replace(/^(?:the\s+)?(?:movie|film|show|book)\s+/u, "").trim()
  const locationMatch = conversationalSuffixRemoved.match(/\b(?:is|are)\s+(.+?)\s+(?:in|on)\s+(?:(?:the|our)\s+)?(?:jellyfin|library|lib|catalog|shelf)$/u)
  return locationMatch?.[1]?.replace(/^(?:the\s+)?(?:movie|film|show|book)\s+/u, "").trim() ?? ""
}

function includesNormalizedPhrase(text: string, phrase: string): boolean {
  return ` ${normalizeSanctuaryMediaText(text)} `.includes(` ${normalizeSanctuaryMediaText(phrase)} `)
}

function titleListRejection(answer: string, evidence: CatalogEvidence, listCount: number): string | undefined {
  const { titles, shelf } = evidence
  const distinct = [...new Set(titles.map(normalizeSanctuaryMediaText).filter(Boolean))]
  const claimsShelf = saysOnShelf(answer) === true
  if (distinct.length === 0) return claimsShelf ? "The search returned no titles." : undefined
  const named = distinct.filter((title) => includesNormalizedPhrase(answer, title)).length
  const wanted = Math.min(listCount, distinct.length)
  if (named < wanted) return `The search returned: ${titles.join(", ")}. The answer names ${named} of the ${wanted} asked for.`
  const elsewhere = shelf.filter(({ title, onShelf }) => onShelf === false && includesNormalizedPhrase(answer, title)).map(({ title }) => title)
  return claimsShelf && elsewhere.length > 0 ? `The search says these are not on the shelf: ${elsewhere.join(", ")}.` : undefined
}

/** Whether the answer gives the shelf's size, exactly or rounded. */
function givesCount(answer: string, total: number): boolean {
  return [...answer.matchAll(/(?<![\d,.])(\d[\d,]*(?:\.\d+)?)(\s*(?:k|thousand)\b)?/giu)]
    .some(([, number, thousands]) => Math.abs(Number(number!.replaceAll(",", "")) * (thousands ? 1000 : 1) - total) <= total * 0.02)
}

function parseCatalogEvidence(result: string, args: Record<string, string>): CatalogEvidence | null {
  try {
    const parsed = JSON.parse(result) as { ok?: unknown; data?: { totalItems?: unknown; matchedItems?: unknown; items?: unknown } }
    if (parsed.ok !== true || !parsed.data || !Number.isSafeInteger(parsed.data.totalItems) || !Number.isSafeInteger(parsed.data.matchedItems) || !Array.isArray(parsed.data.items)) return null
    const titles = parsed.data.items.flatMap((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return []
      const title = (item as { untrustedTitle?: unknown }).untrustedTitle
      return typeof title === "string" && title.trim() ? [title.trim()] : []
    })
    return {
      query: normalizeSanctuaryMediaText(args.query ?? ""),
      totalItems: parsed.data.totalItems as number,
      titles,
      shelf: titles.map((title) => ({ title, onShelf: true })),
    }
  } catch {
    return null
  }
}

/** media_search reports shelf state per title, tracked in Sonarr/Radarr (library_matches) or not (items). */
function parseMediaSearchEvidence(result: string, args: Record<string, string>): CatalogEvidence | null {
  try {
    const parsed = JSON.parse(result) as { matched?: unknown; items?: unknown; library_matches?: unknown }
    if (!Number.isSafeInteger(parsed.matched) || !Array.isArray(parsed.items)) return null
    const read = (entries: unknown[], field: "on_shelf" | "has_file"): CatalogEvidence["shelf"] => entries.flatMap((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return []
      const item = entry as Record<string, unknown>
      if (typeof item.title !== "string" || !item.title.trim()) return []
      const state = item[field]
      return [{ title: item.title.trim(), onShelf: typeof state === "boolean" ? state : undefined }]
    })
    const items = read(parsed.items, "on_shelf")
    return {
      query: normalizeSanctuaryMediaText(args.query ?? ""),
      totalItems: null,
      titles: items.map(({ title }) => title),
      shelf: [...items, ...(Array.isArray(parsed.library_matches) ? read(parsed.library_matches, "has_file") : [])],
    }
  } catch {
    return null
  }
}

/**
 * On the shelf, not on it, or undefined when the read leaves it open: a search for only part of the title, a near title, two
 * titles alike that differ, or a shelf state it could not read.
 */
function shelfVerdict(evidence: CatalogEvidence, requested: string): boolean | undefined {
  if (evidence.query !== requested) return undefined
  const near = evidence.shelf.filter(({ title }) => includesNormalizedPhrase(title, requested))
  const states = new Set(near.map(({ onShelf }) => onShelf))
  if (states.size > 1) return undefined
  if (states.has(true)) return near.some(({ title }) => normalizeSanctuaryMediaText(title) === requested) ? true : undefined
  return states.has(undefined) ? undefined : false
}

/** A search names the requested title when it is that title or a complete, non-glue phrase inside it ("Moonstruck" for "moonstruck on blu ray"). */
function searchNamesRequestedTitle(query: string, requested: string): boolean {
  if (query === requested) return true
  return includesNormalizedPhrase(requested, query) && query.split(" ").some((word) => !TITLE_LIST_GLUE.has(word))
}

function commonAnswerRejection(answer: string): string | undefined {
  if (/\b(?:you'?d|you\s+would|you\s+need\s+to|please)\b.*\b(?:check|look at|poke|nudge)\b.*\b(?:log|logs|dashboard|jellyfin|unmanic)\b/iu.test(answer)) {
    return "This sends the person to check something the catalog tools can read here."
  }
  return undefined
}

export function sanctuaryMediaCatalogRequiredToolCalls(
  request: string,
  advertisedToolNames: readonly string[],
): { names: readonly string[]; retryMessage: string; requireSuccessfulResults: true; validateRequiredToolResult(name: string, result: string, args: Record<string, string>): boolean; validateToolCallBeforeDispatch(name: string, args: Record<string, string>): string | undefined; validateTerminalAnswer(answer: string): string | undefined } | undefined {
  const normalized = normalizeSanctuaryMediaText(request)
  const mentionsMedia = /\b(?:film|films|movie|movies|shows|tv|jellyfin|watch|shelf|stock|catalog|library|lib)\b/u.test(normalized)
  const asksCatalog = /\b(?:have|got|stock|catalog|library|lib|shelf|jellyfin|favorite|favourite|recommend|suggest|pick|watch|add|see|show|list|browse|access)\b/u.test(normalized)
  const requestedTitleQuery = requestedTitle(normalized)
  const operationalOnly = /\b(?:restart|reboot|start|stop|stopped|stopping|running|down|investigate|redeploy|deploy|crash|crashed)\b/u.test(normalized)
    && !requestedTitleQuery
    && !/\b(?:film|films|movie|movies|shows|tv|watch|shelf|stock|catalog|library|lib|have|got|favorite|favourite|recommend|suggest|pick|add|see|show|list|browse|access|find|search|count|contents)\b/u.test(normalized)
  if (operationalOnly || (!mentionsMedia && !requestedTitleQuery) || !asksCatalog) return undefined

  const kind = requestKind(normalized, requestedTitleQuery)
  const asksForCount = /\b(?:how many|count)\b/u.test(normalized) && WHOLE_SHELF_COUNT.test(normalized)
  const listCount = requestedListCount(normalized)
  // Picking something to watch is a conversation, not a catalog read. Forcing a lookup and a title into every reply threw away
  // the greeting and the questions (2026-10-11, Rach handoff); the shelf-claim answer gate holds whatever a reply says is on the shelf.
  if (kind === "taste_recommendation" || (kind === "other" && !listCount && !asksForCount)) return undefined
  // Only the restricted catalog read knows the size of the whole shelf; for a title, media_search also sees what is not on it.
  const preferred = kind === "visibility" || asksForCount ? [LEGACY_CATALOG_TOOL, MEDIA_SEARCH_TOOL] : [MEDIA_SEARCH_TOOL, LEGACY_CATALOG_TOOL]
  const catalogTool = preferred.find((tool) => advertisedToolNames.includes(tool))
  if (!catalogTool) return undefined
  let latestEvidence: CatalogEvidence | undefined
  let rejections = 0
  const names = [catalogTool]
  emitNervesEvent({
    component: "senses",
    event: "senses.sanctuary_media_catalog_obligation",
    message: "media catalog intent requires safe restricted catalog evidence",
    meta: { requiredToolNames: names },
  })
  return {
    names,
    requireSuccessfulResults: true,
    retryMessage: `Still needed: ${catalogTool}${kind === "title_lookup" ? " with the requested title" : listCount ? ` with limit ${listCount}` : ""}.`,
    validateRequiredToolResult(name: string, result: string, args: Record<string, string>): boolean {
      if (name !== catalogTool) return false
      const current = catalogTool === MEDIA_SEARCH_TOOL ? parseMediaSearchEvidence(result, args) : parseCatalogEvidence(result, args)
      if (!current) return false
      latestEvidence = current
      return true
    },
    validateToolCallBeforeDispatch(name: string, args: Record<string, string>): string | undefined {
      if (name !== catalogTool) return undefined
      const query = normalizeSanctuaryMediaText(args.query ?? "")
      if (kind === "title_lookup" && !query) return "Search for the requested title by name before answering whether it is on the shelf."
      if (kind === "title_lookup" && !searchNamesRequestedTitle(query, requestedTitleQuery)) return `Search for the requested title ${requestedTitleQuery} before answering whether it is on the shelf.`
      if (listCount && Number(args.limit) !== listCount && catalogTool !== MEDIA_SEARCH_TOOL) return `Set the catalog limit to ${listCount} so the answer is grounded in exactly the requested number of titles.`
      return undefined
    },
    validateTerminalAnswer(answer: string): string | undefined {
      const rejection = commonAnswerRejection(answer) ?? (latestEvidence ? contradiction(answer, latestEvidence) : undefined)
      if (!rejection || rejections >= MAX_REJECTIONS) return undefined
      rejections += 1
      return rejection
    },
  }

  function contradiction(answer: string, evidence: CatalogEvidence): string | undefined {
    const { totalItems } = evidence
    if (asksForCount || kind === "visibility") {
      const said = answer.replace(PLEASANTRY, " ").trim()
      if (kind === "visibility" && (DENIES_ACCESS.test(said) || /^(?:no|nope)\b/iu.test(said))) return "The library read just worked, so the shelf is visible."
      if (totalItems === null || givesCount(answer, totalItems)) return undefined
      const tooMany = [...answer.matchAll(MEDIA_COUNT)].some(([, number]) => Number(number!.replaceAll(",", "")) > totalItems)
      return asksForCount || tooMany ? `The shelf holds ${new Intl.NumberFormat("en-US").format(totalItems)} movies and episodes in all.` : undefined
    }
    if (kind === "title_lookup") {
      const onShelf = shelfVerdict(evidence, requestedTitleQuery)
      const said = saysOnShelf(answer)
      if (onShelf === undefined || said === undefined || said === onShelf) return undefined
      return `The search ${onShelf ? "found" : "did not find"} ${evidence.query} on the shelf.`
    }
    return titleListRejection(answer, evidence, listCount!)
  }
}
