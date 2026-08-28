import { HttpError, readResponseExcerpt, SosumiError } from "./errors"
import { getRandomUserAgent } from "./fetch"

export interface SearchResult {
  title: string
  url: string
  description: string
  breadcrumbs: string[]
  tags: string[]
  type: string // 'documentation' | 'general' etc.
}

export interface AnswerSource {
  title: string
  url: string
}

export interface AnswerParagraph {
  body: string
  sources: AnswerSource[]
}

export interface AnswerSection {
  title?: string
  paragraphs: AnswerParagraph[]
}

export interface SearchResponse {
  query: string
  results: SearchResult[]
  answer?: AnswerSection[]
}

// Apple's current search backend, discovered from
// https://developer.apple.com/search/scripts/search.js (July 2026).
//
// Historical context:
//   - The legacy /search/ HTML scraper broke when Apple switched to a JS-rendered SPA
//   - PR #54 upstream (NSHipster/sosumi.ai) targeted /search/services/search.php with
//     NDJSON-style streamed events; that endpoint is now also gone (404)
//   - The previous /api/v1/search backend (May 2026) is also gone (404)
//   - The current backend is a JSONL-streaming POST API on Apple's MSC infrastructure.
//     The "ask" channel carries Apple's GenAI answer as incremental diffs over a JSON
//     buffer (removeLast chars, then append); "search"/"quickSearch" carry results.
const APPLE_SEARCH_SERVICE_URL = "https://devintserv.msc.sbz.apple.com/api/v1/query"
const DEFAULT_TARGET_RESULT_LOCALE = "en"
const TARGET_RESULT_LOCALE_BY_BASE_NAME = new Map([
  ["en", "en"],
  ["zh-CN", "zh-CN"],
  ["ja-JP", "ja-JP"],
  ["ko-KR", "ko-KR"],
  ["fr-FR", "fr-FR"],
  ["de-DE", "de-DE"],
  ["pt-BR", "pt-BR"],
  ["es-LA", "es-lamr"],
  ["es-419", "es-lamr"],
  ["it-IT", "it-IT"],
])

// Channels requested from the backend. "ask" is Apple's GenAI answer.
const INCLUDED_RESPONSES = ["quickSearch", "search", "ask"]
// Fallback when the ask channel is blocked (403): search results only.
const INCLUDED_SEARCH_ONLY = ["quickSearch", "search"]

type JsonRecord = Record<string, unknown>

interface StreamEvent {
  kind: string
  response?: unknown
  diff?: { append?: string; removeLast?: number }
}

interface ReconstructedAnswers {
  rawResults: unknown[]
  answer: AnswerSection[] | undefined
}

export async function searchAppleDeveloperDocs(query: string): Promise<SearchResponse> {
  const { rawResults, answer } = await queryAppleDeveloperDocsViaService(query)
  const results = extractSearchResults(rawResults)
  if (rawResults.length > 0 && results.length === 0) {
    // Every item was discarded by the parser: the response shape likely
    // changed. Surface it instead of reporting a false "no results".
    throw new SosumiError({
      operation: "search",
      kind: "processing",
      message: `None of the ${rawResults.length} search result(s) could be parsed`,
      url: APPLE_SEARCH_SERVICE_URL,
      input: query,
    })
  }
  return { query, results, answer }
}

async function queryAppleDeveloperDocsViaService(query: string): Promise<ReconstructedAnswers> {
  let response = await postQuery(query, INCLUDED_RESPONSES)

  // Apple's own client falls back to search-only when the AI answer channel is
  // gated (403), so mirror that instead of surfacing an error.
  if (response.status === 403) {
    response = await postQuery(query, INCLUDED_SEARCH_ONLY)
  }

  if (!response.ok) {
    // Preserve the historical message; classifyError maps HttpError to the
    // "http" kind with the status and a bounded response excerpt.
    throw new HttpError(response.status, `Search request failed: ${response.status}`, {
      url: APPLE_SEARCH_SERVICE_URL,
      excerpt: await readResponseExcerpt(response),
    })
  }

  const rawText = await response.text()
  return parseQueryStream(rawText, query)
}

function postQuery(query: string, includedResponses: string[]): Promise<Response> {
  return fetch(APPLE_SEARCH_SERVICE_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/jsonl",
      // The MSC backend requires a browser-style Origin/Referer pair to accept the request.
      Origin: "https://developer.apple.com",
      Referer: "https://developer.apple.com/search/",
      "User-Agent": getRandomUserAgent(),
    },
    body: JSON.stringify({
      text: query,
      targetResultLocale: resolveTargetResultLocale(),
      includedResponses,
    }),
  })
}

function parseQueryStream(rawText: string, query: string): ReconstructedAnswers {
  const events = splitJsonl(rawText, query)
  const quickSearchItems: unknown[] = []
  const searchItems: unknown[] = []
  let searchBuffer = ""
  let answerBuffer = ""
  let sawAsk = false

  for (const event of events) {
    switch (event.kind) {
      case "quickSearch": {
        const response = asJsonRecord(event.response)
        const results = response?.results
        if (Array.isArray(results)) quickSearchItems.push(...results)
        break
      }
      case "search": {
        searchBuffer = applyDiff(searchBuffer, event.diff)
        const parsed = tryParseJson(searchBuffer)
        const results = parsed?.results
        if (Array.isArray(results)) searchItems.push(...results)
        break
      }
      case "ask": {
        if (typeof event.response === "string") {
          // e.g. "askFailed" — no answer; leave buffer untouched
          break
        }
        sawAsk = true
        if (event.diff) {
          answerBuffer = applyDiff(answerBuffer, event.diff)
        } else if (event.response) {
          // Occasionally the backend delivers the full payload in one event
          answerBuffer = JSON.stringify(event.response)
        }
        break
      }
      default:
        break
    }
  }

  const rawResults = searchItems.length > 0 ? searchItems : quickSearchItems
  let answer: AnswerSection[] | undefined
  if (sawAsk) {
    const parsedAnswer = tryParseJson(answerBuffer)
    const sections = parsedAnswer?.sections
    if (Array.isArray(sections) && sections.length > 0) {
      answer = extractAnswerSections(sections)
    }
  }

  return { rawResults, answer }
}

function splitJsonl(rawText: string, query: string): StreamEvent[] {
  const events: StreamEvent[] = []
  for (const line of rawText.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const parsed = tryParseJson(trimmed)
    if (parsed && typeof parsed.kind === "string") {
      events.push({ kind: parsed.kind, response: parsed.response, diff: parsed.diff })
    }
  }
  if (rawText.trim().length > 0 && events.length === 0) {
    // A non-empty body that yields zero parseable JSONL events is a malformed
    // payload, not a successful zero-result search.
    throw new SosumiError({
      operation: "search",
      kind: "decode",
      message: "Search response was not valid JSONL",
      url: APPLE_SEARCH_SERVICE_URL,
      input: query,
    })
  }
  return events
}

function applyDiff(
  buffer: string,
  diff: { append?: string; removeLast?: number } | undefined,
): string {
  if (!diff) return buffer
  const removeLast = typeof diff.removeLast === "number" ? diff.removeLast : 0
  if (removeLast > 0) {
    buffer = buffer.slice(0, Math.max(0, buffer.length - removeLast))
  }
  return buffer + (diff.append ?? "")
}

function tryParseJson(text: string): JsonRecord | null {
  if (!text) return null
  try {
    const parsed = JSON.parse(text)
    return isJsonRecord(parsed) ? parsed : null
  } catch {
    // Partial streamed JSON mid-diff; ignore until complete
    return null
  }
}

function extractAnswerSections(sections: unknown[]): AnswerSection[] {
  return sections.flatMap((section) => {
    const record = asJsonRecord(section)
    if (!record) return []

    const title = optionalString(record.title)
    const paragraphs = Array.isArray(record.paragraphs)
      ? record.paragraphs.flatMap((paragraph) => {
          const body = optionalString(asJsonRecord(paragraph)?.body)
          if (!body) return []
          const sources: AnswerSource[] = Array.isArray(asJsonRecord(paragraph)?.sources)
            ? (asJsonRecord(paragraph)?.sources as unknown[]).flatMap((source) => {
                const metadata = asJsonRecord(asJsonRecord(source)?.metadata)
                const sourceTitle = optionalString(metadata?.title)
                const sourceUrl =
                  optionalString(metadata?.permalink) ?? optionalString(metadata?.sourceURL)
                if (!sourceTitle || !sourceUrl) return []
                return [{ title: decodeHtmlEntities(sourceTitle), url: sourceUrl }]
              })
            : []
          return sources.length > 0 ? [{ body: decodeHtmlEntities(body), sources }] : []
        })
      : []

    if (paragraphs.length === 0) return []
    return [{ title: title ? decodeHtmlEntities(title) : undefined, paragraphs }]
  })
}

function extractSearchResults(items: unknown[]): SearchResult[] {
  return items.flatMap((item) => {
    const result = normalizeSearchResult(item)
    return result ? [result] : []
  })
}

function normalizeSearchResult(item: unknown): SearchResult | null {
  if (!isJsonRecord(item)) {
    return null
  }

  // Search-channel items arrive wrapped: { excerpt, value: { metadata, origin } }
  const candidate = isJsonRecord(item.value) ? item.value : item

  // Current backend shape: metadata is a top-level field on the item,
  // with "origin" describing the source (documentation/developer/devsite/...).
  const metadata = isJsonRecord(candidate.metadata) ? candidate.metadata : null
  if (metadata) {
    return normalizeMetadataResult(metadata, candidate.origin)
  }

  // Legacy shape(s) retained for robustness: { documentation: { metadata } } etc.
  const documentation = extractMetadataRecord(item.documentation)
  if (documentation) {
    return normalizeMetadataResult(documentation, "documentation")
  }

  const developer = extractMetadataRecord(item.developer)
  if (developer) {
    return normalizeMetadataResult(developer, "developer")
  }

  const devsite = extractMetadataRecord(item.devsite)
  if (devsite) {
    return normalizeMetadataResult(devsite, "devsite")
  }

  const swiftdocs = extractMetadataRecord(item.swiftdocs)
  if (swiftdocs) {
    return normalizeMetadataResult(swiftdocs, "swiftdocs")
  }

  return null
}

function normalizeMetadataResult(metadata: JsonRecord, origin: unknown): SearchResult | null {
  const title = stringValue(metadata.title) ?? firstString(metadata.titles)
  const url =
    stringValue(metadata.permalink) ??
    firstString(metadata.permalinks) ??
    stringValue(metadata.sourceURL)
  if (!title || !url) {
    return null
  }

  const hierarchy = splitHierarchy(stringValue(metadata.hierarchy))
  const projectNames = compactStrings([firstString(metadata.projectNames)])
  const breadcrumbs = hierarchy.length > 0 ? hierarchy : projectNames

  const itemTypes = asStringArray(metadata.itemTypes)
  const tags = compactStrings([
    stringValue(metadata.kind) ?? undefined,
    ...itemTypes.slice(0, 2),
    firstString(metadata.deliveryLanguageCodes) ?? undefined,
  ])

  return {
    title: decodeHtmlEntities(title),
    url,
    description: decodeHtmlEntities(
      stringValue(metadata.description) ?? firstString(metadata.descriptions) ?? "",
    ),
    breadcrumbs,
    tags,
    type: resolveResultType(origin, itemTypes, stringValue(metadata.kind)),
  }
}

function resolveResultType(origin: unknown, itemTypes: string[], kind: string | null): string {
  if (itemTypes.length > 0) {
    return itemTypes[0].toLowerCase()
  }
  if (kind) {
    return "documentation"
  }
  switch (origin) {
    case "documentation":
      return "documentation"
    case "developer":
    case "developerWWDC":
      return "developer"
    case "devsite":
    case "swiftdocs":
    case "general":
      return "general"
    default:
      return "general"
  }
}

function extractMetadataRecord(container: unknown): JsonRecord | null {
  if (!isJsonRecord(container)) {
    return null
  }

  const metadata = container.metadata
  return isJsonRecord(metadata) ? metadata : null
}

function isJsonRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null
}

function asJsonRecord(value: unknown): JsonRecord | null {
  return isJsonRecord(value) ? value : null
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === "string")
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function firstString(value: unknown): string | null {
  if (!Array.isArray(value)) {
    return null
  }

  const first = value.find((item) => typeof item === "string" && item.length > 0)
  return typeof first === "string" ? first : null
}

function splitHierarchy(hierarchy: string | null): string[] {
  if (!hierarchy) {
    return []
  }

  return hierarchy
    .split(" > ")
    .map((segment) => segment.trim())
    .filter(Boolean)
}

function compactStrings(values: Array<string | undefined>): string[] {
  return values.filter((value): value is string => Boolean(value))
}

// Apple's MSC backend uses BCP-47 language tags ("en", "ja-JP", "zh-CN", etc.)
// instead of POSIX locale codes ("en_US").
// Mirror the mapping from
// https://developer.apple.com/search/scripts/helpers.js
function resolveTargetResultLocale(): string {
  const locale = Intl.DateTimeFormat().resolvedOptions().locale
  if (!locale) {
    return DEFAULT_TARGET_RESULT_LOCALE
  }

  try {
    const normalized = new Intl.Locale(locale)
    const lang = normalized.language
    const region = normalized.region
    const languageRegion = region ? `${lang}-${region}` : lang

    return (
      TARGET_RESULT_LOCALE_BY_BASE_NAME.get(normalized.baseName) ??
      TARGET_RESULT_LOCALE_BY_BASE_NAME.get(languageRegion) ??
      TARGET_RESULT_LOCALE_BY_BASE_NAME.get(lang) ??
      DEFAULT_TARGET_RESULT_LOCALE
    )
  } catch {
    return DEFAULT_TARGET_RESULT_LOCALE
  }
}

// Apple's answer bodies come HTML-escaped (e.g. &#x27; for apostrophes).
// Decode numeric + named entities so the output is clean text for models.
function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (_, entity: string) => {
    if (entity[0] === "#") {
      const isHex = entity[1]?.toLowerCase() === "x"
      const codePoint = Number.parseInt(entity.slice(isHex ? 2 : 1), isHex ? 16 : 10)
      if (Number.isFinite(codePoint) && codePoint > 0) {
        return String.fromCodePoint(codePoint)
      }
      return ""
    }

    switch (entity) {
      case "amp":
        return "&"
      case "lt":
        return "<"
      case "gt":
        return ">"
      case "quot":
        return '"'
      case "apos":
        return "'"
      case "nbsp":
        return " "
      default:
        return `&${entity};`
    }
  })
}
