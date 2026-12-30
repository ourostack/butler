import { describe, expect, it, vi } from "vitest"

import { emitNervesEvent } from "@harness/nerves/runtime"
import { sanctuaryMediaCatalogRequiredToolCalls } from "../../senses/sanctuary-media-catalog-contract"

vi.mock("@harness/nerves/runtime", () => ({ emitNervesEvent: vi.fn() }))

const requiredTools = ["sanctuary_search_media_catalog"]

function catalogResult(totalItems = 11_870, titles: string[] = ["Moonstruck", "The Princess Bride"]): string {
  return JSON.stringify({ ok: true, data: { totalItems, matchedItems: titles.length, items: titles.map((untrustedTitle) => ({ untrustedTitle, type: "Movie" })) } })
}

describe("Sanctuary media catalog contract", () => {
  it.each([
    "Do we have the movie Moonstruck?",
    "First we gotta get you able to see the lib or this is moot.",
    "Is Running in Jellyfin?",
    "How many films do we have?",
    "Show me three films from the shelf.",
  ])("requires the restricted catalog read for household media shelf questions (%s)", (request) => {
    const contract = sanctuaryMediaCatalogRequiredToolCalls(request, ["unraid_get_system", ...requiredTools, "settle"])
    expect(contract).toMatchObject({
      names: requiredTools,
      retryMessage: expect.stringMatching(/sanctuary_search_media_catalog/),
      validateRequiredToolResult: expect.any(Function),
    })
    expect(emitNervesEvent).toHaveBeenLastCalledWith(expect.objectContaining({
      component: "senses",
      event: "senses.sanctuary_media_catalog_obligation",
      meta: { requiredToolNames: requiredTools },
    }))
  })

  it.each([
    "Please restart Jellyfin.",
    "Restart the Jellyfin container.",
    "Is Jellyfin running?",
    "Jellyfin is down; please investigate.",
    "Jellyfin should stay stopped.",
    "Please reboot Jellyfin.",
    "Start Jellyfin.",
    "Stop Jellyfin.",
    "Jellyfin is stopping.",
    "Investigate Jellyfin.",
    "Redeploy Jellyfin.",
    "Deploy Jellyfin.",
    "Did Jellyfin crash?",
    "Jellyfin crashed.",
    "can you have SABnzbd ignore sample files?",
    "Can we have SABnzbd ignore sample files?",
    "Do you have SABnzbd ignoring sample files?",
    "Could you have Unmanic skip small files?",
  ])("does not turn a service request into a catalog obligation (%s)", (request) => {
    expect(sanctuaryMediaCatalogRequiredToolCalls(request, requiredTools)).toBeUndefined()
  })

  // 2026-10-11, Rach handoff: forcing a lookup and a returned title into every reply threw away the greeting and the questions.
  // Picking and browsing are conversation; the shelf-claim answer gate holds what a reply says is on the shelf.
  it.each([
    "hello pal! I’m going to hand you to my wife, Sam. I’d love for you to help her pick a movie from our Jellyfin library.",
    "i want something silly and feel good. my originally idea was bay watch",
    "Of the films you have in stock, do you have a favorite?",
    "What movie should I watch?",
    "What fall films should we add that we're missing?",
    "Restart Jellyfin and recommend a movie.",
    "What is in Jellyfin?",
    "Find Moonstruck in Jellyfin",
    "What films do we have?",
  ])("leaves picking and browsing to the conversation (%s)", (request) => {
    expect(sanctuaryMediaCatalogRequiredToolCalls(request, ["settle", ...requiredTools, "media_search"])).toBeUndefined()
  })

  it.each([
    "Yes—I can see the library now.",
    "Yes. Jellyfin has roughly 11,870 items on the shelf right now.",
    "The catalog endpoint answered: 11870 titles.",
    "I can, all of it! 11,870 films and shows, Moonstruck and The Princess Bride among them. Nothing is broken. Want me to pick one?",
    "Status: visible\nThe whole shelf is there.",
  ])("lets him say the library is visible his own way (%s)", (answer) => {
    const contract = sanctuaryMediaCatalogRequiredToolCalls("Can you see the library now?", requiredTools)!
    expect(contract.validateTerminalAnswer("I can't see the library.")).toBeUndefined()
    expect(contract.validateRequiredToolResult("sanctuary_search_media_catalog", catalogResult(), {})).toBe(true)
    expect(contract.validateTerminalAnswer(answer)).toBeUndefined()
  })

  // A fresh contract each time: it stops rejecting after two.
  const ask = (request: string, result = catalogResult(), args: Record<string, unknown> = {}) => (answer: string) => {
    const contract = sanctuaryMediaCatalogRequiredToolCalls(request, requiredTools)!
    contract.validateRequiredToolResult("sanctuary_search_media_catalog", result, args)
    return contract.validateTerminalAnswer(answer)
  }

  it("holds a visibility answer to what the read showed", () => {
    const see = ask("Can you see the library now?")
    for (const answer of ["I can't see the library.", "Yes, but I have no access to it.", "I'm unable to actually browse the shelf.", "No.", "The library is down.", "The shelf is invisible to me.", "I can't access Jellyfin."]) expect(see(answer), answer).toContain("the shelf is visible")
    for (const answer of ["Yes, all 12,900 titles.", "Yes, 118,700 items."]) expect(see(answer), answer).toContain("11,870")
    for (const answer of ["I see it all, and I can't see any problems.", "Yes, nearly 12,000 titles.", "Yes, all of it. I added 2 movies last night.", "No problem, I can see it.", "No complaints, it's all there.", "Yes, about 12 thousand titles."]) expect(see(answer), answer).toBeUndefined()
  })

  it("catches a shelf claim the read contradicts, however it is put", () => {
    const absent = ask("Do we have Moonstruck?", catalogResult(11_870, []), { query: "Moonstruck" })
    for (const answer of ["We do!", "We have it.", "It's ready to watch.", "Yes.", "We've got it.", "You can watch it now.", "It's on Jellyfin.", "Got it on the shelf already."]) expect(absent(answer), answer).toContain("did not find")
    for (const answer of ["Not yet. I'll tell you when it's on the shelf.", "Yes, I'm grabbing it now.", "We don't, but I can get it.", "Hm, let me think.", "No. The 1987 poster is there but no file."]) expect(absent(answer), answer).toBeUndefined()
    const present = ask("Do we have Moonstruck?", catalogResult(11_870, ["Moonstruck"]), { query: "Moonstruck" })
    for (const answer of ["We don't.", "Sadly it's missing.", "Moonstruck is not available.", "No.", "I couldn't find it.", "It's gone.", "It isn't in our collection."]) expect(present(answer), answer).toContain("found moonstruck")
    for (const answer of ["No problem, we have it.", "Yes!", "It's ready to watch.", "Yes, though not yet in 4K.", "Yes! I haven't watched it myself."]) expect(present(answer), answer).toBeUndefined()
  })

  it("draws no verdict from a search for part of the title or from two alike that differ", () => {
    const partOfTitle = ask("Do we have Alien Romulus?", catalogResult(11_870, ["Alien"]), { query: "Alien" })
    expect(partOfTitle("No, Romulus isn't here.")).toBeUndefined()
    const contract = sanctuaryMediaCatalogRequiredToolCalls("Do we have Dune?", ["settle", "media_search"])!
    contract.validateRequiredToolResult("media_search", JSON.stringify({ matched: 2, items: [{ title: "Dune", on_shelf: true }, { title: "Dune", on_shelf: false }] }), { query: "Dune" })
    expect(contract.validateTerminalAnswer("The 1984 one isn't here.")).toBeUndefined()
  })

  it("leaves a count of part of the shelf to him", () => {
    for (const request of ["How many episodes of The Kite Show do we have on the shelf?", "How many Miyazaki films do we have?"]) {
      expect(sanctuaryMediaCatalogRequiredToolCalls(request, requiredTools)?.validateToolCallBeforeDispatch("sanctuary_search_media_catalog", { query: "The Kite Show" }), request).toBeUndefined()
      const contract = sanctuaryMediaCatalogRequiredToolCalls(request, requiredTools)
      contract?.validateRequiredToolResult("sanctuary_search_media_catalog", catalogResult(), {})
      expect(contract?.validateTerminalAnswer("We have 12 of them."), request).toBeUndefined()
    }
  })

  it("stops after two rejections, so a check can't loop", () => {
    const contract = sanctuaryMediaCatalogRequiredToolCalls("Can you see the library now?", requiredTools)!
    contract.validateRequiredToolResult("sanctuary_search_media_catalog", catalogResult(), {})
    expect([1, 2, 3].map(() => contract.validateTerminalAnswer("No.") === undefined)).toEqual([false, false, true])
  })

  it("allows concise grounded title lookup answers without applying visibility-only rules", () => {
    const contract = sanctuaryMediaCatalogRequiredToolCalls("Do we have the movie Moonstruck?", requiredTools)!
    expect(contract.validateToolCallBeforeDispatch?.("sanctuary_search_media_catalog", {})).toContain("requested title")
    expect(contract.validateToolCallBeforeDispatch?.("sanctuary_search_media_catalog", { query: "Alien" })).toMatch(/moonstruck/iu)
    expect(contract.validateToolCallBeforeDispatch?.("sanctuary_search_media_catalog", { query: "Moonstruck" })).toBeUndefined()
    expect(contract.validateRequiredToolResult?.("sanctuary_search_media_catalog", catalogResult(11_870, ["Moonstruck"]), { query: "Moonstruck" })).toBe(true)
    expect(contract.validateTerminalAnswer("Yes—Moonstruck is on the shelf.")).toBeUndefined()
    expect(contract.validateTerminalAnswer("No—Moonstruck is not on the shelf.")).toContain("found moonstruck on the shelf")
    expect(contract.validateTerminalAnswer("It is on the shelf, though the sequel is not on the shelf.")).toBeUndefined()
    expect(contract.validateTerminalAnswer("You need to check Jellyfin logs to be sure.")).toContain("catalog tools can read here")
  })

  it("a book looked up in the book library answers whether we have it", () => {
    const contract = sanctuaryMediaCatalogRequiredToolCalls("Is the book Paper Lantern in the library?", ["media_search"])!
    const looked = (there: boolean) => JSON.stringify({ source: "books", in_library: there, matched: there ? 1 : 0, items: there ? [{ title: "Paper Lantern", on_shelf: true }] : [], library_matches: there ? [{ kind: "book", title: "Paper Lantern", has_file: true }] : [] })
    expect(contract.validateRequiredToolResult("media_search", looked(true), { kind: "book", query: "Paper Lantern" })).toBe(true)
    expect(contract.validateTerminalAnswer("Yes, Paper Lantern is in the library.")).toBeUndefined()
    expect(contract.validateRequiredToolResult("media_search", looked(false), { kind: "book", query: "Paper Lantern" })).toBe(true)
    expect(contract.validateTerminalAnswer("Yes, Paper Lantern is in the library.")).toBeDefined()
  })

  it("grounds a natural-language absent-title answer in an exact search", () => {
    const contract = sanctuaryMediaCatalogRequiredToolCalls("Is Moonstruck in the library?", requiredTools)!
    expect(contract.validateToolCallBeforeDispatch?.("sanctuary_search_media_catalog", { query: "Moonstruck" })).toBeUndefined()
    expect(contract.validateRequiredToolResult?.("sanctuary_search_media_catalog", catalogResult(11_870, []), { query: "Moonstruck" })).toBe(true)
    expect(contract.validateTerminalAnswer("No—Moonstruck isn’t on the shelf right now.")).toBeUndefined()
    expect(contract.validateTerminalAnswer("Yes—Moonstruck is on the shelf.")).toBeDefined()
  })

  it.each([
    "Is Moonstruck on the shelf?",
    "Is Moonstruck in Jellyfin?",
    "Hey, do we have Moonstruck?",
    "Is Moonstruck on the shelf now?",
  ])("recognizes natural title-location questions (%s)", (request) => {
    const contract = sanctuaryMediaCatalogRequiredToolCalls(request, requiredTools)!
    expect(contract.validateToolCallBeforeDispatch?.("sanctuary_search_media_catalog", {})).toContain("requested title")
    expect(contract.validateToolCallBeforeDispatch?.("sanctuary_search_media_catalog", { query: "Moonstruck" })).toBeUndefined()
    expect(contract.validateRequiredToolResult?.("sanctuary_search_media_catalog", catalogResult(11_870, ["Moonstruck"]), { query: "Moonstruck" })).toBe(true)
    expect(contract.validateTerminalAnswer("Yes—Moonstruck is on the shelf.")).toBeUndefined()
  })

  // 2026-10-24, Telegram: "do you have any idea when…" was read as a title lookup for the whole sentence, so every
  // media_search was rejected before dispatch and the turn ran out of steps without answering.
  it.each([
    "do you have any idea when that Elizabeth Holmes documentary that we have requested will be available? question",
    "Do you have an idea when Hope will be ready?",
    "do you have any update on the Kite Show episodes?",
    "Do you have a clue when the new Dune movie lands?",
  ])("does not read a question about a request as a title lookup (%s)", (request) => {
    const contract = sanctuaryMediaCatalogRequiredToolCalls(request, ["settle", ...requiredTools, "media_search"])
    expect(contract?.validateToolCallBeforeDispatch("media_search", { query: "Elizabeth Holmes" })).toBeUndefined()
  })

  it("accepts a search for the title named inside a longer captured phrase", () => {
    const contract = sanctuaryMediaCatalogRequiredToolCalls("Do we have Moonstruck on blu-ray?", requiredTools)!
    expect(contract.validateToolCallBeforeDispatch?.("sanctuary_search_media_catalog", { query: "Moonstruck" })).toBeUndefined()
    expect(contract.validateToolCallBeforeDispatch?.("sanctuary_search_media_catalog", { query: "Alien" })).toMatch(/moonstruck/iu)
    expect(contract.validateToolCallBeforeDispatch?.("sanctuary_search_media_catalog", { query: "on" })).toMatch(/moonstruck/iu)
    expect(contract.validateRequiredToolResult?.("sanctuary_search_media_catalog", catalogResult(11_870, ["Moonstruck"]), { query: "Moonstruck" })).toBe(true)
    expect(contract.validateTerminalAnswer("Yes—Moonstruck is on the shelf.")).toBeUndefined()
    // The film is there; whether it's the blu-ray is his to say.
    expect(contract.validateTerminalAnswer("No, not on blu-ray.")).toBeUndefined()
  })

  it("matches short titles only as complete normalized phrases", () => {
    const lookup = sanctuaryMediaCatalogRequiredToolCalls("Do we have Up?", requiredTools)!
    expect(lookup.validateRequiredToolResult?.("sanctuary_search_media_catalog", catalogResult(11_870, ["Up"]), { query: "Up" })).toBe(true)
    expect(lookup.validateTerminalAnswer("Yes—Up is on the shelf.")).toBeUndefined()
    expect(lookup.validateTerminalAnswer("Yes—Up is on the shelf. Want me to put it on?")).toBeUndefined()
  })

  it("keeps other catalog requests useful held only to the facts", () => {
    const contract = sanctuaryMediaCatalogRequiredToolCalls("Show me three films from the shelf.", requiredTools)!
    expect(contract.validateToolCallBeforeDispatch?.("sanctuary_search_media_catalog", { limit: "12" })).toContain("3")
    expect(contract.validateToolCallBeforeDispatch?.("sanctuary_search_media_catalog", { limit: "3" })).toBeUndefined()
    expect(contract.validateRequiredToolResult?.("sanctuary_search_media_catalog", catalogResult(11_870, ["Moonstruck", "Arrival", "Alien"]), { limit: "3" })).toBe(true)
    expect(contract.validateTerminalAnswer("Moonstruck, Arrival, and Alien are on the shelf.")).toBeUndefined()
    expect(contract.validateTerminalAnswer("Heat, Jaws, and Solaris are on the shelf.")).toContain("names 0 of the 3 asked for")
    expect(contract.validateTerminalAnswer("Try these tonight: Moonstruck, Arrival or Alien!")).toBeUndefined()
    const numeric = sanctuaryMediaCatalogRequiredToolCalls("List 3 movies from the library.", requiredTools)!
    expect(numeric.retryMessage).toContain("limit 3")
    const count = sanctuaryMediaCatalogRequiredToolCalls("How many films do we have?", requiredTools)!
    expect(count.validateRequiredToolResult?.("sanctuary_search_media_catalog", catalogResult(11_870), {})).toBe(true)
    expect(count.validateTerminalAnswer("There are 11,870 movies and episodes on the shelf.")).toBeUndefined()
    expect(count.validateTerminalAnswer("There are 12,900 movies and episodes on the shelf.")).toContain("11,870")
    expect(count.validateTerminalAnswer("About 12,000.")).toBeUndefined()
    expect(count.validateTerminalAnswer("11870 in all, films and episodes together. Heat's a good one tonight.")).toBeUndefined()
    expect(count.validateTerminalAnswer("Quite a few!")).toContain("11,870")

    const visibleCount = sanctuaryMediaCatalogRequiredToolCalls("How many movies can you see in the library?", requiredTools)!
    expect(visibleCount.retryMessage).toBe("Still needed: sanctuary_search_media_catalog.")
    expect(visibleCount.validateRequiredToolResult?.("sanctuary_search_media_catalog", catalogResult(11_870), {})).toBe(true)
    expect(visibleCount.validateTerminalAnswer("There are 11,870 movies and episodes on the shelf.")).toBeUndefined()
  })

  it("rejects malformed or failed catalog evidence", () => {
    const contract = sanctuaryMediaCatalogRequiredToolCalls("Can you see the library?", requiredTools)!
    expect(contract.validateRequiredToolResult?.("other", catalogResult(), {})).toBe(false)
    expect(contract.validateRequiredToolResult?.("sanctuary_search_media_catalog", "not-json", {})).toBe(false)
    expect(contract.validateRequiredToolResult?.("sanctuary_search_media_catalog", JSON.stringify({ ok: false, error: { code: "unavailable" } }), {})).toBe(false)
    expect(contract.validateRequiredToolResult?.("sanctuary_search_media_catalog", JSON.stringify({ ok: true, data: { totalItems: 4, matchedItems: 1, items: [null, "bad", [], {}, { untrustedTitle: 7 }, { untrustedTitle: " " }, { untrustedTitle: "Moonstruck" }] } }), {})).toBe(true)
    expect(contract.validateToolCallBeforeDispatch?.("other", {})).toBeUndefined()
  })

  it.each([
    "status?",
    "Why is storage so full?",
    "Can you restart Books?",
    "Show me the logs.",
    "Show me my tasks.",
  ])("does not activate outside media catalog intent (%s)", (request) => {
    expect(sanctuaryMediaCatalogRequiredToolCalls(request, requiredTools)).toBeUndefined()
  })

  it("does not activate when the relationship profile cannot use the catalog tool", () => {
    expect(sanctuaryMediaCatalogRequiredToolCalls("Do we have Moonstruck?", ["unraid_get_system"])).toBeUndefined()
  })
})

const mediaTools = ["media_search", "media_request", "media_request_status"]

function mediaSearchResult(items: { title: string; year?: number; on_shelf?: boolean }[]): string {
  return JSON.stringify({
    source: "discover",
    matched: items.length,
    items: items.map(({ title, year = 1999, on_shelf = true }) => ({ title, year, kind: "movie", on_shelf, shelf_state: on_shelf ? "available" : "not_on_shelf", tmdb_id: 1 })),
    applied_filters: { kind: "movie", on_shelf: "any" },
  })
}

describe("Sanctuary media catalog contract with the media tools", () => {
  it("requires media_search instead of the legacy catalog read when it is advertised", () => {
    const contract = sanctuaryMediaCatalogRequiredToolCalls("Show me 3 films from the shelf.", ["settle", ...requiredTools, ...mediaTools])
    expect(contract?.names).toEqual(["media_search"])
    expect(contract?.retryMessage).toMatch(/media_search/u)
  })

  it("keeps the legacy catalog read when the media tools are absent", () => {
    const contract = sanctuaryMediaCatalogRequiredToolCalls("Show me 3 films from the shelf.", ["settle", ...requiredTools])
    expect(contract?.names).toEqual(requiredTools)
  })

  it("rejects a media_search result that is not usable evidence", () => {
    const contract = sanctuaryMediaCatalogRequiredToolCalls("Show me 3 films from the shelf.", ["settle", ...mediaTools])!
    expect(contract.validateRequiredToolResult("media_search", JSON.stringify({ error: "credentials_unavailable" }), {})).toBe(false)
  })
})

describe("Sanctuary media catalog contract media_search edge cases", () => {
  it("treats malformed media_search output as unusable evidence", () => {
    const contract = sanctuaryMediaCatalogRequiredToolCalls("Show me 3 films from the shelf.", ["settle", ...mediaTools])!
    expect(contract.validateRequiredToolResult("media_search", "not json at all", {})).toBe(false)
  })

  it("holds a list to what the search says is on the shelf", () => {
    const list = (items: { title: string; on_shelf?: boolean }[]) => {
      const contract = sanctuaryMediaCatalogRequiredToolCalls("Show me 3 films from the shelf.", ["settle", ...mediaTools])!
      contract.validateRequiredToolResult("media_search", mediaSearchResult(items), {})
      return contract
    }
    const elsewhere = list([{ title: "Heat", on_shelf: false }, { title: "Jaws", on_shelf: false }])
    expect(elsewhere.validateTerminalAnswer("Heat and Jaws are both on the shelf.")).toContain("not on the shelf: Heat, Jaws")
    expect(elsewhere.validateTerminalAnswer("Heat and Jaws aren't here yet.")).toBeUndefined()
    expect(list([]).validateTerminalAnswer("Heat, Jaws and Solaris are on the shelf.")).toContain("returned no titles")
    expect(list([]).validateTerminalAnswer("Nothing came up.")).toBeUndefined()
  })

  it("skips media_search entries that are not usable titles", () => {
    const contract = sanctuaryMediaCatalogRequiredToolCalls("Show me 3 films from the shelf.", ["settle", ...mediaTools])!
    const noisy = JSON.stringify({
      matched: 2,
      items: [null, "not an object", ["array"], { title: 42 }, { title: "   " }, { title: "Little Lanterns", on_shelf: true }],
    })
    expect(contract.validateRequiredToolResult("media_search", noisy, {})).toBe(true)
    expect(contract.validateTerminalAnswer("Little Lanterns it is.")).toBeUndefined()
    expect(contract.validateToolCallBeforeDispatch("media_search", { genres: "Drama" })).toBeUndefined()
  })

  it("grounds a general shelf listing in the titles media_search returned", () => {
    const contract = sanctuaryMediaCatalogRequiredToolCalls("Show me 3 films from the shelf.", ["settle", ...mediaTools])!
    expect(contract.validateRequiredToolResult("media_search", mediaSearchResult([{ title: "Little Lanterns" }, { title: "Knives Out" }]), {})).toBe(true)
    expect(contract.validateTerminalAnswer("Little Lanterns and Knives Out are both there.")).toBeUndefined()
    expect(contract.validateTerminalAnswer("Casablanca and Vertigo are both there.")).toContain("The search returned: Little Lanterns, Knives Out.")
  })
})

describe("Sanctuary media catalog contract: what each read can prove", () => {
  const lookup = (result: Record<string, unknown>) => {
    const contract = sanctuaryMediaCatalogRequiredToolCalls("Do we have Moonstruck?", ["settle", ...requiredTools, ...mediaTools])!
    expect(contract.validateRequiredToolResult("media_search", JSON.stringify({ matched: 1, items: [], ...result }), { query: "Moonstruck" })).toBe(true)
    return contract
  }

  it("counts the shelf with the read that knows its size, not with one search's matches", () => {
    const contract = sanctuaryMediaCatalogRequiredToolCalls("How many films do we have?", ["settle", ...requiredTools, ...mediaTools])!
    expect(contract.names).toEqual(requiredTools)
    const searchOnly = sanctuaryMediaCatalogRequiredToolCalls("How many films do we have?", ["settle", ...mediaTools])!
    expect(searchOnly.names).toEqual(["media_search"])
    expect(searchOnly.validateRequiredToolResult("media_search", mediaSearchResult([{ title: "Little Lanterns" }]), {})).toBe(true)
    expect(searchOnly.validateTerminalAnswer("Around 900 films.")).toBeUndefined()
  })

  it("does not take a title media_search found elsewhere as being on the shelf", () => {
    const contract = lookup({ items: [{ title: "Moonstruck", on_shelf: false }] })
    expect(contract.validateTerminalAnswer("Not yet, I'm getting it now.")).toBeUndefined()
    expect(contract.validateTerminalAnswer("Yes, it's on the shelf.")).toContain("did not find moonstruck on the shelf")
  })

  it("reads a tracked title's file from library_matches", () => {
    const contract = lookup({ library_matches: [{ title: "Moonstruck", has_file: true }] })
    expect(contract.validateTerminalAnswer("We do!")).toBeUndefined()
    expect(contract.validateTerminalAnswer("No, we don't have it.")).toContain("found moonstruck on the shelf")
  })

  it("leaves a near title or an unreadable shelf state to him", () => {
    for (const result of [{ library_matches: [{ title: "Moonstruck (1987)", has_file: true }] }, { items: [{ title: "Moonstruck", on_shelf: null }] }]) {
      expect(lookup(result).validateTerminalAnswer("Yes, the 1987 one is on the shelf.")).toBeUndefined()
      expect(lookup(result).validateTerminalAnswer("No, only a near match.")).toBeUndefined()
    }
  })
})
