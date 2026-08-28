import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { HttpError } from "../src/lib/errors"
import { searchAppleDeveloperDocs } from "../src/lib/search"

const QUERY_URL = "https://devintserv.msc.sbz.apple.com/api/v1/query"

function jsonlResponse(events: unknown[]): Response {
  const body = events.map((event) => JSON.stringify(event)).join("\n")
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "application/jsonl" },
  })
}

describe("searchAppleDeveloperDocs", () => {
  const originalFetch = global.fetch

  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    global.fetch = originalFetch
  })

  it("POSTs to Apple's JSONL query backend with the ask channel enabled", async () => {
    global.fetch = vi.fn().mockResolvedValue(jsonlResponse([]))

    await searchAppleDeveloperDocs("SchemaMigrationPlan")

    expect(global.fetch).toHaveBeenCalledTimes(1)
    const [requestUrl, requestInit] = vi.mocked(global.fetch).mock.calls[0] ?? []
    expect(requestUrl).toBe(QUERY_URL)
    expect(requestInit).toEqual(
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          "Content-Type": "application/json",
          Accept: "application/jsonl",
          Origin: "https://developer.apple.com",
          Referer: "https://developer.apple.com/search/",
          "User-Agent": expect.stringMatching(/AppleWebKit/),
        }),
      }),
    )
    expect(JSON.parse(String(requestInit?.body))).toEqual({
      text: "SchemaMigrationPlan",
      targetResultLocale: expect.any(String),
      includedResponses: ["quickSearch", "search", "ask"],
    })
  })

  it("parses quickSearch results and the AI answer from the streamed JSONL response", async () => {
    const answerEvent = {
      kind: "ask",
      diff: {
        append:
          '{"paragraphs":[{"body":"SchemaMigrationPlan describes schema evolution.","sources":[{"metadata":{"title":"SchemaMigrationPlan","permalink":"https://developer.apple.com/documentation/swiftdata/schemamigrationplan"},"origin":"documentation"}]}],"title":"Understand SchemaMigrationPlan"}]}',
        removeLast: 2,
      },
    }
    const events = [
      {
        kind: "quickSearch",
        response: {
          results: [
            {
              metadata: {
                title: "SchemaMigrationPlan",
                permalink:
                  "https://developer.apple.com/documentation/swiftdata/schemamigrationplan",
                description:
                  "An interface for describing the evolution of a schema and how to migrate between specific versions.",
                hierarchy: "SwiftData > SchemaMigrationPlan",
                kind: "symbol",
              },
              origin: "documentation",
            },
          ],
        },
      },
      { kind: "quickSearchFinished" },
      { kind: "ask", diff: { append: '{"sections":[]}', removeLast: 0 } },
      answerEvent,
      { kind: "askFinished" },
    ]

    global.fetch = vi.fn().mockResolvedValue(jsonlResponse(events))

    const result = await searchAppleDeveloperDocs("SchemaMigrationPlan")

    expect(result.results).toEqual([
      {
        title: "SchemaMigrationPlan",
        url: "https://developer.apple.com/documentation/swiftdata/schemamigrationplan",
        description:
          "An interface for describing the evolution of a schema and how to migrate between specific versions.",
        breadcrumbs: ["SwiftData", "SchemaMigrationPlan"],
        tags: ["symbol"],
        type: "documentation",
      },
    ])
    expect(result.answer).toEqual([
      {
        title: "Understand SchemaMigrationPlan",
        paragraphs: [
          {
            body: "SchemaMigrationPlan describes schema evolution.",
            sources: [
              {
                title: "SchemaMigrationPlan",
                url: "https://developer.apple.com/documentation/swiftdata/schemamigrationplan",
              },
            ],
          },
        ],
      },
    ])
  })

  it("replays search-channel diffs and unwraps value-wrapped result items", async () => {
    const item = {
      excerpt: "",
      value: {
        metadata: {
          title: "Model your schema with SwiftData",
          permalinks: ["https://developer.apple.com/videos/play/wwdc2023/10195"],
          descriptions: ["Learn how to use schema macros and migration plans with SwiftData."],
          projectNames: ["WWDC23"],
          itemTypes: ["Video"],
          deliveryLanguageCodes: ["eng"],
        },
        origin: "developerWWDC",
      },
    }
    const events = [
      { kind: "quickSearch", response: { results: [] } },
      { kind: "search", diff: { append: '{"results":[]}', removeLast: 0 } },
      // Real protocol: trim "]}" from the seed buffer, then append items + "]}""
      { kind: "search", diff: { append: `${JSON.stringify(item)}]}`, removeLast: 2 } },
      { kind: "searchFinished" },
    ]

    global.fetch = vi.fn().mockResolvedValue(jsonlResponse(events))

    // Replaying the diffs yields {"results":[{...item...}]}
    const result = await searchAppleDeveloperDocs("WWDC23")
    expect(result.results).toEqual([
      {
        title: "Model your schema with SwiftData",
        url: "https://developer.apple.com/videos/play/wwdc2023/10195",
        description: "Learn how to use schema macros and migration plans with SwiftData.",
        breadcrumbs: ["WWDC23"],
        tags: ["Video", "eng"],
        type: "video",
      },
    ])
  })

  it("omits the answer when the backend signals a failure", async () => {
    const events = [
      { kind: "quickSearch", response: { results: [] } },
      { kind: "search", diff: { append: '{"results":[]}', removeLast: 0 } },
      { kind: "ask", response: "askFailed" },
      { kind: "askFinished" },
    ]

    global.fetch = vi.fn().mockResolvedValue(jsonlResponse(events))

    const result = await searchAppleDeveloperDocs("anything")
    expect(result.results).toEqual([])
    expect(result.answer).toBeUndefined()
  })

  it("collapses 'en-*' locales to bare 'en' to match Apple's accepted target locales", async () => {
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(
      () =>
        ({
          resolvedOptions: () => ({ locale: "en-US-u-hc-h23" }),
        }) as Intl.DateTimeFormat,
    )

    global.fetch = vi.fn().mockResolvedValue(jsonlResponse([]))

    await searchAppleDeveloperDocs("SchemaMigrationPlan")

    const [, requestInit] = vi.mocked(global.fetch).mock.calls[0] ?? []
    expect(JSON.parse(String(requestInit?.body))).toEqual(
      expect.objectContaining({ targetResultLocale: "en" }),
    )
  })

  it("preserves language-region subtags for non-English locales", async () => {
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(
      () =>
        ({
          resolvedOptions: () => ({ locale: "ja-JP" }),
        }) as Intl.DateTimeFormat,
    )

    global.fetch = vi.fn().mockResolvedValue(jsonlResponse([]))

    await searchAppleDeveloperDocs("Foundation")

    const [, requestInit] = vi.mocked(global.fetch).mock.calls[0] ?? []
    expect(JSON.parse(String(requestInit?.body))).toEqual(
      expect.objectContaining({ targetResultLocale: "ja-JP" }),
    )
  })

  it("maps Latin American Spanish to Apple's search locale token", async () => {
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(
      () =>
        ({
          resolvedOptions: () => ({ locale: "es-419" }),
        }) as Intl.DateTimeFormat,
    )

    global.fetch = vi.fn().mockResolvedValue(jsonlResponse([]))

    await searchAppleDeveloperDocs("Foundation")

    const [, requestInit] = vi.mocked(global.fetch).mock.calls[0] ?? []
    expect(JSON.parse(String(requestInit?.body))).toEqual(
      expect.objectContaining({ targetResultLocale: "es-lamr" }),
    )
  })

  it("returns an empty result set when Apple search returns no matches", async () => {
    global.fetch = vi.fn().mockResolvedValue(jsonlResponse([]))

    const result = await searchAppleDeveloperDocs("no-such-symbol")

    expect(result).toEqual({
      query: "no-such-symbol",
      results: [],
    })
  })

  it("rejects with a processing error when every streamed result fails to parse", async () => {
    const events = [
      { kind: "quickSearch", response: { results: [] } },
      {
        kind: "search",
        diff: { append: '{"results":[{"excerpt":"","value":{}}]}', removeLast: 0 },
      },
    ]

    global.fetch = vi.fn().mockResolvedValue(jsonlResponse(events))

    // Every item was discarded by the parser: the response shape likely
    // changed. Surface it instead of reporting a false "no results".
    await expect(searchAppleDeveloperDocs("ambiguous-shape")).rejects.toThrow(
      "None of the 1 search result(s) could be parsed",
    )
  })

  it("degrades to results-only when the ask channel is gated (403)", async () => {
    const resultsOnlyStream = [
      {
        kind: "quickSearch",
        response: {
          results: [
            {
              metadata: {
                title: "SchemaMigrationPlan",
                permalink:
                  "https://developer.apple.com/documentation/swiftdata/schemamigrationplan",
                description: "An interface for describing the evolution of a schema.",
                hierarchy: "SwiftData > SchemaMigrationPlan",
                kind: "symbol",
              },
              origin: "documentation",
            },
          ],
        },
      },
      { kind: "quickSearchFinished" },
    ]

    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("", { status: 403, headers: { "Content-Type": "text/plain" } }),
      )
      .mockResolvedValueOnce(jsonlResponse(resultsOnlyStream))

    const result = await searchAppleDeveloperDocs("SchemaMigrationPlan")

    expect(global.fetch).toHaveBeenCalledTimes(2)
    const [, secondInit] = vi.mocked(global.fetch).mock.calls[1] ?? []
    expect(JSON.parse(String(secondInit?.body))).toEqual(
      expect.objectContaining({ includedResponses: ["quickSearch", "search"] }),
    )
    expect(result.answer).toBeUndefined()
    expect(result.results).toHaveLength(1)
    expect(result.results[0]?.title).toBe("SchemaMigrationPlan")
  })

  it("throws a clear error when Apple's backend returns a non-2xx status", async () => {
    global.fetch = vi.fn().mockResolvedValue(
      new Response("upstream exploded", {
        status: 500,
        headers: { "Content-Type": "text/plain" },
      }),
    )

    const error = await searchAppleDeveloperDocs("anything").catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(HttpError)
    const httpError = error as HttpError
    expect(httpError.message).toBe("Search request failed: 500")
    expect(httpError.status).toBe(500)
    expect(httpError.excerpt).toBe("upstream exploded")
    expect(httpError.url).toBe(QUERY_URL)
  })

  it("throws a clear error when Apple's backend returns malformed JSONL", async () => {
    global.fetch = vi.fn().mockResolvedValue(
      new Response("not json", {
        status: 200,
        headers: { "Content-Type": "application/jsonl" },
      }),
    )

    await expect(searchAppleDeveloperDocs("anything")).rejects.toThrow(
      "Search response was not valid JSONL",
    )
  })
})
