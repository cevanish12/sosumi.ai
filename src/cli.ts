import packageJson from "../package.json"
import { type CliParseResult, parseCliArgs, resolveFetchEndpoint } from "./lib/cli-endpoints"
import { classifyError, type Operation, redactSensitive, SosumiError } from "./lib/errors"
import { fetchExternalDocumentationMarkdown } from "./lib/external"
import { NotFoundError } from "./lib/fetch"
import {
  extractHIGPaths,
  fetchHIGPageData,
  fetchHIGTableOfContents,
  renderHIGFromJSON,
  renderHIGTableOfContents,
} from "./lib/hig"
import { fetchJSONData, renderFromJSON } from "./lib/reference"
import { type AnswerSection, searchAppleDeveloperDocs } from "./lib/search"
import { generateAppleDocUrl, normalizeDocumentationPath } from "./lib/url"
import { fetchVideoTranscriptMarkdown } from "./lib/video"

function printUsage() {
  console.error(`Usage:
  sosumi fetch <url-or-path> [--json]
  sosumi search <query> [--json]
  sosumi serve [wrangler-dev-args...]

Options:
  --version    Print the version and exit
  --help       Print this help and exit

Examples:
  npx @nshipster/sosumi fetch https://developer.apple.com/documentation/swift/array
  npx @nshipster/sosumi fetch /videos/play/wwdc2021/10133
  npx @nshipster/sosumi search "SwiftData"
  npx @nshipster/sosumi serve --port 8787
`)
}

function printVersion() {
  process.stdout.write(`sosumi ${packageJson.version}\n`)
}

function printTextOutput(text: string) {
  process.stdout.write(text)
}

function printJsonOutput(value: unknown) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

async function runFetch(input: string, json: boolean) {
  let endpoint: string
  try {
    endpoint = resolveFetchEndpoint(input)
  } catch (error) {
    // Invalid fetch input (unparseable URL, unsupported path, ...) is a usage
    // error, not a request failure.
    throw new SosumiError({
      operation: "fetch",
      kind: "usage",
      message: error instanceof Error ? error.message : String(error),
      cause: error,
      input,
    })
  }

  if (endpoint.startsWith("/documentation/")) {
    const documentationPath = endpoint.replace(/^\/documentation\//, "")
    const normalizedPath = normalizeDocumentationPath(documentationPath)
    const appleUrl = generateAppleDocUrl(normalizedPath)
    const jsonData = await fetchJSONData(normalizedPath)
    const markdown = await renderFromJSON(jsonData, appleUrl)
    if (json) {
      printJsonOutput({ url: appleUrl, content: markdown })
    } else {
      printTextOutput(markdown)
    }
    return
  }

  if (endpoint === "/design/human-interface-guidelines") {
    const markdown = await renderHIGTableOfContents(await fetchHIGTableOfContents())
    const sourceUrl = "https://developer.apple.com/design/human-interface-guidelines/"
    if (json) {
      printJsonOutput({ url: sourceUrl, content: markdown })
    } else {
      printTextOutput(markdown)
    }
    return
  }

  if (endpoint.startsWith("/design/human-interface-guidelines/")) {
    const higPath = endpoint.replace(/^\/design\/human-interface-guidelines\//, "")
    const { sourceUrl, markdown } = await fetchHigMarkdown(higPath)
    if (json) {
      printJsonOutput({ url: sourceUrl, content: markdown })
    } else {
      printTextOutput(markdown)
    }
    return
  }

  if (endpoint.startsWith("/videos/play/")) {
    const segments = endpoint.split("/")
    const collection = segments[3] as string
    const videoId = segments[4] as string
    const sourceUrl = `https://developer.apple.com/videos/play/${collection}/${videoId}/`
    const markdown = await fetchVideoTranscriptMarkdown(sourceUrl, collection, videoId)
    if (json) {
      printJsonOutput({ url: sourceUrl, content: markdown })
    } else {
      printTextOutput(markdown)
    }
    return
  }

  if (endpoint.startsWith("/external/")) {
    const externalUrl = endpoint.replace(/^\/external\//, "")
    const markdown = await fetchExternalDocumentationMarkdown(externalUrl, {
      EXTERNAL_DOC_HOST_ALLOWLIST: process.env.EXTERNAL_DOC_HOST_ALLOWLIST,
      EXTERNAL_DOC_HOST_BLOCKLIST: process.env.EXTERNAL_DOC_HOST_BLOCKLIST,
    })
    if (json) {
      printJsonOutput({ url: externalUrl, content: markdown })
    } else {
      printTextOutput(markdown)
    }
    return
  }

  throw new Error(`Unsupported fetch endpoint: ${endpoint}`)
}

async function fetchHigMarkdown(higPath: string): Promise<{ sourceUrl: string; markdown: string }> {
  const sourceUrlFor = (path: string) =>
    `https://developer.apple.com/design/human-interface-guidelines/${path}`

  const resolvedPath = await resolveHigPathForFetch(higPath)

  try {
    const sourceUrl = sourceUrlFor(resolvedPath)
    const markdown = await renderHIGFromJSON(await fetchHIGPageData(resolvedPath), sourceUrl)
    return { sourceUrl, markdown }
  } catch (error) {
    if (error instanceof NotFoundError && resolvedPath !== higPath) {
      const sourceUrl = sourceUrlFor(higPath)
      const markdown = await renderHIGFromJSON(await fetchHIGPageData(higPath), sourceUrl)
      return { sourceUrl, markdown }
    }
    throw error
  }
}

async function resolveHigPathForFetch(higPath: string): Promise<string> {
  if (!higPath.includes("/")) {
    return higPath
  }

  // HIG moved many topics from grouped paths (e.g. foundations/color -> color).
  // Resolve legacy grouped paths by leaf slug from the live ToC when unique.
  const leaf = higPath.split("/").filter(Boolean).pop()
  if (!leaf) {
    return higPath
  }

  const paths = extractHIGPaths(await fetchHIGTableOfContents())
  const matches = paths.filter((path) => path === leaf || path.endsWith(`/${leaf}`))
  return matches.length === 1 ? matches[0] : higPath
}

async function runSearch(query: string, json: boolean) {
  const trimmedQuery = query.trim()
  if (!trimmedQuery) {
    throw new SosumiError({
      operation: "search",
      kind: "usage",
      message: "Search query cannot be empty",
    })
  }

  const searchResponse = await searchAppleDeveloperDocs(trimmedQuery)
  if (json) {
    // Always emit exactly one JSON value — even for an empty result set.
    printJsonOutput(searchResponse)
    return
  }

  // The AI answer IS the useful output — no raw stream, no result dump.
  const answerText = searchResponse.answer ? formatAnswer(searchResponse.answer) : null
  if (answerText) {
    printTextOutput(answerText)
    return
  }

  // No AI answer was generated for this query — fall back to a compact result list
  if (searchResponse.results.length === 0) {
    printTextOutput("No results found.\n")
    return
  }

  const topResults = searchResponse.results.slice(0, 10)
  const resultText =
    `No AI answer available for "${trimmedQuery}". Top results:\n\n` +
    topResults
      .map(
        (result, index) =>
          `${index + 1}. ${result.title}\n   ${result.url}\n   ${result.description || "No description"}`,
      )
      .join("\n\n") +
    (searchResponse.results.length > 10
      ? `\n\n...and ${searchResponse.results.length - 10} more (use --json for the full list)`
      : "")
  printTextOutput(resultText)
}

function formatAnswer(answer: AnswerSection[]): string {
  return answer
    .map((section) => {
      const heading = section.title ? `${section.title}\n` : ""
      const body = section.paragraphs.map((paragraph) => paragraph.body).join("\n\n")
      const seenSources = new Set<string>()
      const sources = section.paragraphs
        .flatMap((paragraph) => paragraph.sources)
        .filter((source) => {
          if (seenSources.has(source.url)) return false
          seenSources.add(source.url)
          return true
        })
        .map((source) => `- ${source.title}: ${source.url}`)

      return [heading, body, ...(sources.length > 0 ? [`Sources:\n${sources.join("\n")}`] : [])]
        .filter(Boolean)
        .join("\n\n")
    })
    .join("\n\n")
}

function humanErrorLine(error: SosumiError): string {
  if (error.kind === "usage") {
    return `sosumi: ${redactSensitive(error.message)}`
  }

  const target = error.url ?? error.input
  const targetPart = target ? ` for ${redactSensitive(target)}` : ""
  const statusPart = error.status != null ? ` (HTTP ${error.status})` : ""
  const excerptPart = error.excerpt ? ` — ${redactSensitive(error.excerpt)}` : ""
  return `sosumi: ${error.operation} failed [${error.kind}]${targetPart}: ${redactSensitive(error.message)}${statusPart}${excerptPart}`
}

function jsonErrorPayload(error: SosumiError): unknown {
  return {
    error: {
      operation: error.operation,
      kind: error.kind,
      message: error.message,
      input: error.input != null ? redactSensitive(error.input) : null,
      url: error.url != null ? redactSensitive(error.url) : null,
      status: error.status,
      cause:
        error.cause instanceof Error
          ? redactSensitive(error.cause.message)
          : error.cause != null
            ? String(error.cause)
            : null,
      ...(error.excerpt ? { excerpt: redactSensitive(error.excerpt) } : {}),
    },
  }
}

function reportError(
  error: unknown,
  operation: Operation,
  json: boolean,
  context: { url?: string | null; input?: string | null } = {},
) {
  const sosumiError =
    error instanceof SosumiError ? error : classifyError(error, operation, context)

  if (json) {
    // Structured errors go to stderr; stdout stays empty so consumers never
    // mistake an error payload for a successful result.
    process.stderr.write(`${JSON.stringify(jsonErrorPayload(sosumiError), null, 2)}\n`)
  } else {
    process.stderr.write(`${humanErrorLine(sosumiError)}\n`)
  }

  process.exitCode = sosumiError.kind === "usage" ? 2 : 1
}

export async function main(argv: string[] = process.argv.slice(2)) {
  let parsed: CliParseResult
  try {
    parsed = parseCliArgs(argv)
  } catch (error) {
    reportError(
      new SosumiError({
        operation: "cli",
        kind: "usage",
        message: error instanceof Error ? error.message : String(error),
        cause: error,
      }),
      "cli",
      false,
    )
    return
  }

  if (parsed.help) {
    printUsage()
    return
  }

  if (parsed.version) {
    printVersion()
    return
  }

  if (parsed.positionals.length < 2) {
    printUsage()
    process.exitCode = 1
    return
  }

  const [command, ...rest] = parsed.positionals
  const payload = rest.join(" ")

  try {
    if (command === "fetch") {
      await runFetch(payload, parsed.flags.json)
      return
    }

    if (command === "search") {
      await runSearch(payload, parsed.flags.json)
      return
    }

    // "serve" is still handled by bin wrapper to keep wrangler process behavior.
    if (command === "serve") {
      return
    }

    throw new SosumiError({
      operation: "cli",
      kind: "usage",
      message: `Unknown command: ${command}`,
    })
  } catch (error) {
    const operation: Operation =
      command === "fetch" ? "fetch" : command === "search" ? "search" : "cli"
    reportError(error, operation, parsed.flags.json, { input: payload })
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1]
  if (!entry) {
    return false
  }
  const entryFile = entry.split(/[\\/]/).pop()
  const moduleFile = import.meta.url.split(/[\\/]/).pop()?.split("?")[0]
  return Boolean(entryFile && moduleFile && entryFile === moduleFile)
}

if (isMainModule()) {
  main().catch((error) => {
    reportError(error, "cli", false)
  })
}
