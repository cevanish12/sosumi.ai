import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { afterEach, describe, expect, it, vi } from "vitest"
import packageJson from "../package.json"
import { main } from "../src/cli"

const execFileAsync = promisify(execFile)
const packageRoot = process.cwd()

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface MainResult {
  exitCode: number
  stdout: string
  stderr: string
}

/**
 * Run the CLI's main() in-process with process.stdout/stderr writes captured
 * and process.exitCode saved/restored.
 */
async function runMain(argv: string[]): Promise<MainResult> {
  const stdout: string[] = []
  const stderr: string[] = []
  const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    stdout.push(String(chunk))
    return true
  })
  const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    stderr.push(String(chunk))
    return true
  })
  // printUsage uses console.error, which does not route through the
  // process.stderr.write property in every environment.
  const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    stderr.push(`${args.map((arg) => String(arg)).join(" ")}\n`)
  })
  const originalExitCode = process.exitCode
  process.exitCode = undefined

  let exitCode = 0
  try {
    await main(argv)
    exitCode = process.exitCode ?? 0
  } finally {
    stdoutSpy.mockRestore()
    stderrSpy.mockRestore()
    consoleErrorSpy.mockRestore()
    process.exitCode = originalExitCode
  }
  return {
    exitCode,
    stdout: stdout.join(""),
    stderr: stderr.join(""),
  }
}

function stubFetch(): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn()
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

function networkError(code: string, message: string): TypeError {
  const cause = new Error(message)
  ;(cause as Error & { code?: string }).code = code
  return new TypeError("fetch failed", { cause })
}

const QUERY_URL = "https://devintserv.msc.sbz.apple.com/api/v1/query"
const ARRAY_DOC_URL = "https://developer.apple.com/tutorials/data/documentation/swift/array.json"

function jsonlResponse(events: unknown[]): Response {
  const body = events.map((event) => JSON.stringify(event)).join("\n")
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "application/jsonl" },
  })
}

const SEARCH_DOC_ITEM = {
  metadata: {
    title: "matchedGeometryEffect(_:in:)",
    permalink:
      "https://developer.apple.com/documentation/swiftui/view/matchedgeometryeffect(_:in:)",
    description:
      "Synchronizes animation of a view property with another view in the given namespace.",
    hierarchy: "SwiftUI > View > matchedGeometryEffect(_:in:)",
    kind: "symbol",
  },
  origin: "documentation",
}

const SEARCH_DEVSITE_ITEM = {
  excerpt: "",
  value: {
    metadata: {
      title: "SwiftUI - Discover",
      sourceURL: "https://developer.apple.com/swiftui/",
      description: "Build apps across every Apple platform with SwiftUI.",
    },
    origin: "devsite",
  },
}

// JSONL stream carrying both results via the search channel's incremental
// diffs (seed `{"results":[]}`, then trim "]}" and append the items).
const SEARCH_EVENTS = [
  { kind: "quickSearch", response: { results: [] } },
  { kind: "search", diff: { append: '{"results":[]}', removeLast: 0 } },
  {
    kind: "search",
    diff: {
      append: `${JSON.stringify(SEARCH_DOC_ITEM)},${JSON.stringify(SEARCH_DEVSITE_ITEM)}]}`,
      removeLast: 2,
    },
  },
  { kind: "searchFinished" },
]

const SEARCH_ANSWER_EVENTS = [
  { kind: "quickSearch", response: { results: [] } },
  {
    kind: "ask",
    diff: {
      append:
        '{"sections":[{"title":"About matchedGeometryEffect","paragraphs":[{"body":"Synchronizes animation of a view property with another view.","sources":[{"metadata":{"title":"matchedGeometryEffect(_:in:)","permalink":"https://developer.apple.com/documentation/swiftui/view/matchedgeometryeffect(_:in:)"}}]}]}]}',
      removeLast: 0,
    },
  },
  { kind: "askFinished" },
]

const arrayFixtureJson = JSON.stringify(
  JSON.parse(await readFile(join(packageRoot, "tests/fixtures/reference/array.json"), "utf8")),
)

// ---------------------------------------------------------------------------
// Process-level helper: spawn the real CLI entry point
// ---------------------------------------------------------------------------

const cliEntry = join(packageRoot, "src", "cli.ts")
const fetchMockPreload = join(packageRoot, "tests", "helpers", "fetch-mock.mjs")
const baseProcessArgs = [
  "--no-deprecation",
  "--import",
  fetchMockPreload,
  "--import",
  "tsx/esm",
  cliEntry,
]

async function runCliProcess(args: string[], mockMode?: string): Promise<MainResult> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [...baseProcessArgs, ...args],
      {
        cwd: packageRoot,
        timeout: 60_000,
        env: { ...process.env, ...(mockMode ? { SOSUMI_TEST_FETCH: mockMode } : {}) },
      },
    )
    return { exitCode: 0, stdout, stderr }
  } catch (error) {
    const err = error as NodeJS.ErrnoException & {
      code?: number | string
      stdout?: string
      stderr?: string
    }
    return {
      exitCode: typeof err.code === "number" ? err.code : -1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? "",
    }
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("CLI: global options", () => {
  it("--help prints usage on stderr and exits 0", async () => {
    const result = await runMain(["--help"])
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain("Usage:")
    expect(result.stderr).toContain("sosumi fetch <url-or-path> [--json]")
    expect(result.stderr).toContain("sosumi search <query> [--json]")
    expect(result.stderr).toContain("--version")
    expect(result.stderr).toContain("--help")
  })

  it("-h behaves like --help", async () => {
    const result = await runMain(["-h"])
    expect(result.exitCode).toBe(0)
    expect(result.stderr).toContain("Usage:")
  })

  it("--version prints the package version to stdout, exits 0, and needs no network", async () => {
    const fetchMock = stubFetch()
    fetchMock.mockRejectedValue(new Error("network must not be accessed for --version"))

    const result = await runMain(["--version"])

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe(`sosumi ${packageJson.version}\n`)
    expect(result.stderr).toBe("")
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("--version reads the version from package.json rather than a hardcoded string", async () => {
    const diskPackage = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8")) as {
      version: string
    }
    const result = await runMain(["-v"])
    expect(result.stdout).toBe(`sosumi ${diskPackage.version}\n`)
    expect(result.exitCode).toBe(0)
  })
})

describe("CLI: successful fetch", () => {
  it("renders Markdown on stdout in human mode", async () => {
    const fetchMock = stubFetch()
    fetchMock.mockResolvedValue(
      new Response(arrayFixtureJson, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    )

    const result = await runMain(["fetch", "/documentation/swift/array"])

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe("")
    expect(result.stdout).toContain("source: https://developer.apple.com/documentation/swift/array")
    expect(result.stdout).toContain("## Creating an Array")
    expect(fetchMock).toHaveBeenCalledWith(ARRAY_DOC_URL, expect.anything())
  })

  it("emits exactly one valid JSON value on stdout in --json mode", async () => {
    const fetchMock = stubFetch()
    fetchMock.mockResolvedValue(
      new Response(arrayFixtureJson, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    )

    const result = await runMain(["fetch", "/documentation/swift/array", "--json"])

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe("")
    const parsed = JSON.parse(result.stdout) as { url: string; content: string }
    expect(Object.keys(parsed).sort()).toEqual(["content", "url"])
    expect(parsed.url).toBe("https://developer.apple.com/documentation/swift/array")
    expect(parsed.content).toContain("## Creating an Array")
  })
})

describe("CLI: successful search", () => {
  it("prints the AI answer on stdout in human mode when the backend provides one", async () => {
    const fetchMock = stubFetch()
    fetchMock.mockResolvedValue(jsonlResponse(SEARCH_ANSWER_EVENTS))

    const result = await runMain(["search", "SwiftUI matchedGeometryEffect"])

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe("")
    expect(fetchMock).toHaveBeenCalledWith(QUERY_URL, expect.anything())
    expect(result.stdout).toContain("About matchedGeometryEffect")
    expect(result.stdout).toContain("Synchronizes animation of a view property with another view.")
    expect(result.stdout).toContain("Sources:")
    expect(result.stdout).toContain(
      "- matchedGeometryEffect(_:in:): https://developer.apple.com/documentation/swiftui/view/matchedgeometryeffect(_:in:)",
    )
  })

  it("falls back to a compact result list when no AI answer is available", async () => {
    const fetchMock = stubFetch()
    fetchMock.mockResolvedValue(jsonlResponse(SEARCH_EVENTS))

    const result = await runMain(["search", "SwiftUI matchedGeometryEffect"])

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe("")
    expect(fetchMock).toHaveBeenCalledWith(QUERY_URL, expect.anything())
    expect(result.stdout).toContain(
      'No AI answer available for "SwiftUI matchedGeometryEffect". Top results:',
    )
    expect(result.stdout).toContain("1. matchedGeometryEffect(_:in:)")
    expect(result.stdout).toContain(
      "https://developer.apple.com/documentation/swiftui/view/matchedgeometryeffect(_:in:)",
    )
  })

  it("preserves the {query, results} JSON schema in --json mode", async () => {
    const fetchMock = stubFetch()
    fetchMock.mockResolvedValue(jsonlResponse(SEARCH_EVENTS))

    const result = await runMain(["search", "SwiftUI matchedGeometryEffect", "--json"])

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe("")
    const parsed = JSON.parse(result.stdout)
    expect(parsed).toEqual({
      query: "SwiftUI matchedGeometryEffect",
      results: [
        {
          title: "matchedGeometryEffect(_:in:)",
          url: "https://developer.apple.com/documentation/swiftui/view/matchedgeometryeffect(_:in:)",
          description:
            "Synchronizes animation of a view property with another view in the given namespace.",
          breadcrumbs: ["SwiftUI", "View", "matchedGeometryEffect(_:in:)"],
          tags: ["symbol"],
          type: "documentation",
        },
        {
          title: "SwiftUI - Discover",
          url: "https://developer.apple.com/swiftui/",
          description: "Build apps across every Apple platform with SwiftUI.",
          breadcrumbs: [],
          tags: [],
          type: "general",
        },
      ],
    })
  })

  it("prints 'No results found.' on stdout and exits 0 for an empty human search", async () => {
    const fetchMock = stubFetch()
    fetchMock.mockResolvedValue(jsonlResponse([]))

    const result = await runMain(["search", "no-such-symbol"])

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe("No results found.\n")
    expect(result.stderr).toBe("")
  })

  it("emits the normal empty success shape in --json mode", async () => {
    const fetchMock = stubFetch()
    fetchMock.mockResolvedValue(jsonlResponse([]))

    const result = await runMain(["search", "no-such-symbol", "--json"])

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe("")
    expect(JSON.parse(result.stdout)).toEqual({ query: "no-such-symbol", results: [] })
  })
})

describe("CLI: request failures are actionable", () => {
  it("classifies DNS/transport failures as network errors", async () => {
    const fetchMock = stubFetch()
    fetchMock.mockRejectedValue(
      networkError("ENOTFOUND", "getaddrinfo ENOTFOUND devintserv.msc.sbz.apple.com"),
    )

    const result = await runMain(["search", "SwiftUI", "--json"])

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe("")
    const payload = JSON.parse(result.stderr) as {
      error: Record<string, unknown>
    }
    expect(payload.error).toMatchObject({
      operation: "search",
      kind: "network",
      input: "SwiftUI",
      status: null,
    })
    expect(String(payload.error.message)).toContain("DNS lookup failed")
    expect(String(payload.error.cause)).toContain("ENOTFOUND")
  })

  it("renders a human diagnostic with operation, category, target, and cause", async () => {
    const fetchMock = stubFetch()
    fetchMock.mockRejectedValue(
      networkError("ENOTFOUND", "getaddrinfo ENOTFOUND devintserv.msc.sbz.apple.com"),
    )

    const result = await runMain(["search", "SwiftUI"])

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.stderr).toMatch(
      /^sosumi: search failed \[network\] for SwiftUI: DNS lookup failed: getaddrinfo ENOTFOUND/,
    )
  })

  it("classifies timeouts as network errors", async () => {
    const fetchMock = stubFetch()
    fetchMock.mockRejectedValue(
      new DOMException("The operation was aborted due to timeout", "TimeoutError"),
    )

    const result = await runMain(["search", "SwiftUI", "--json"])

    expect(result.exitCode).toBe(1)
    const payload = JSON.parse(result.stderr) as { error: Record<string, unknown> }
    expect(payload.error.kind).toBe("network")
    expect(String(payload.error.message)).toContain("request timed out")
  })

  it("classifies TLS failures as network errors", async () => {
    const fetchMock = stubFetch()
    fetchMock.mockRejectedValue(
      networkError("UNABLE_TO_VERIFY_LEAF_SIGNATURE", "unable to verify the first certificate"),
    )

    const result = await runMain(["search", "SwiftUI", "--json"])

    expect(result.exitCode).toBe(1)
    const payload = JSON.parse(result.stderr) as { error: Record<string, unknown> }
    expect(payload.error.kind).toBe("network")
    expect(String(payload.error.message)).toContain("TLS error")
  })

  it("reports HTTP 404 with the status code", async () => {
    const fetchMock = stubFetch()
    fetchMock.mockResolvedValue(new Response("", { status: 404 }))

    const result = await runMain(["search", "SwiftUI", "--json"])

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe("")
    const payload = JSON.parse(result.stderr) as { error: Record<string, unknown> }
    expect(payload.error).toMatchObject({
      operation: "search",
      kind: "http",
      status: 404,
      url: QUERY_URL,
    })
  })

  it("reports a fetch 404 as an HTTP failure in human mode", async () => {
    const fetchMock = stubFetch()
    fetchMock.mockResolvedValue(new Response("{}", { status: 404 }))

    const result = await runMain(["fetch", "/documentation/swift/nope"])

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain("sosumi: fetch failed [http]")
    expect(result.stderr).toContain("(HTTP 404)")
    expect(result.stderr).toContain("Apple documentation page not found")
  })

  it("includes a bounded, redacted response excerpt for HTTP 500", async () => {
    const fetchMock = stubFetch()
    const body = `${"upstream exploded ".repeat(300)}Authorization: Bearer sk-live-secret-123 Set-Cookie: session=supersecret-value`
    fetchMock.mockResolvedValue(new Response(body, { status: 500 }))

    const result = await runMain(["search", "SwiftUI", "--json"])

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe("")
    const payload = JSON.parse(result.stderr) as { error: { excerpt?: string; status: number } }
    expect(payload.error.status).toBe(500)
    expect(payload.error.excerpt).toBeDefined()
    expect(payload.error.excerpt?.length).toBeLessThanOrEqual(201)
    expect(payload.error.excerpt).not.toContain("sk-live-secret-123")
    expect(payload.error.excerpt).not.toContain("supersecret-value")
    expect(result.stderr).not.toContain("sk-live-secret-123")
    expect(result.stderr).not.toContain("supersecret-value")
  })

  it("classifies malformed response payloads as decode errors", async () => {
    const fetchMock = stubFetch()
    fetchMock.mockResolvedValue(
      new Response("not json", { status: 200, headers: { "Content-Type": "application/jsonl" } }),
    )

    const result = await runMain(["search", "SwiftUI", "--json"])

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe("")
    const payload = JSON.parse(result.stderr) as { error: Record<string, unknown> }
    expect(payload.error).toMatchObject({ operation: "search", kind: "decode" })
    expect(payload.error.message).toBe("Search response was not valid JSONL")
  })

  it("classifies valid responses that fail result processing as processing errors", async () => {
    const fetchMock = stubFetch()
    fetchMock.mockResolvedValue(
      jsonlResponse([
        {
          kind: "quickSearch",
          response: { results: [{ unknownShape: { metadata: { title: "Mystery" } } }] },
        },
      ]),
    )

    const result = await runMain(["search", "SwiftUI", "--json"])

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe("")
    const payload = JSON.parse(result.stderr) as { error: Record<string, unknown> }
    expect(payload.error).toMatchObject({ operation: "search", kind: "processing" })
    expect(String(payload.error.message)).toContain(
      "None of the 1 search result(s) could be parsed",
    )
  })

  it("redacts credentials embedded in the requested input", async () => {
    const fetchMock = stubFetch()
    fetchMock.mockRejectedValue(new TypeError("fetch failed"))

    const result = await runMain(["fetch", "https://example.com/docs?api_key=supersecret"])

    expect(result.exitCode).toBe(1)
    expect(result.stderr).not.toContain("supersecret")
    expect(result.stderr).toContain("api_key=[REDACTED]")
  })

  it("never prints request credentials such as cookies in human mode", async () => {
    const fetchMock = stubFetch()
    fetchMock.mockRejectedValue(networkError("ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:443"))

    const result = await runMain(["fetch", "https://example.com/docs?token=hunter2"])

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain("connection refused")
    expect(result.stderr).not.toContain("hunter2")
  })
})

describe("CLI: exit codes and stream separation", () => {
  it("exits 2 with a usage diagnostic for unknown options", async () => {
    const result = await runMain(["fetch", "swift", "--wat"])
    expect(result.exitCode).toBe(2)
    expect(result.stdout).toBe("")
    expect(result.stderr).toBe("sosumi: Unknown option: --wat\n")
  })

  it("exits 2 for unknown commands", async () => {
    const result = await runMain(["frobnicate", "x"])
    expect(result.exitCode).toBe(2)
    expect(result.stderr).toBe("sosumi: Unknown command: frobnicate\n")
  })

  it("exits 2 for an empty search query", async () => {
    const result = await runMain(["search", "   "])
    expect(result.exitCode).toBe(2)
    expect(result.stderr).toBe("sosumi: Search query cannot be empty\n")
  })

  it("exits 2 for invalid fetch input (non-https URL)", async () => {
    const result = await runMain(["fetch", "http://example.com/doc"])
    expect(result.exitCode).toBe(2)
    expect(result.stderr).toBe("sosumi: Only https URLs are supported\n")
  })

  it("exits 1 and prints usage when no command is given", async () => {
    const result = await runMain([])
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain("Usage:")
  })

  it("keeps stdout empty and emits one JSON error object on stderr for --json failures", async () => {
    const fetchMock = stubFetch()
    fetchMock.mockResolvedValue(new Response("boom", { status: 503 }))

    const result = await runMain(["search", "SwiftUI", "--json"])

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe("")
    // Exactly one write, ending in a newline, containing exactly one JSON value.
    expect(result.stderr.endsWith("\n")).toBe(true)
    expect(() => JSON.parse(result.stderr)).not.toThrow()
    const payload = JSON.parse(result.stderr) as { error: { status: number } }
    expect(payload.error.status).toBe(503)
  })
})

// ---------------------------------------------------------------------------
// Process-level smoke checks: the real `node --import tsx/esm src/cli.ts`
// entry point with a preloaded deterministic fetch mock.
// ---------------------------------------------------------------------------

describe("CLI: process-level smoke checks", () => {
  it("--help exits 0 with usage on stderr and empty stdout", async () => {
    const result = await runCliProcess(["--help"])
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain("Usage:")
  })

  it("--version exits 0 with the version on stdout and empty stderr", async () => {
    const result = await runCliProcess(["--version"])
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe(`sosumi ${packageJson.version}\n`)
    expect(result.stderr).toBe("")
  })

  it("empty mocked JSON search exits 0 with valid JSON on stdout", async () => {
    const result = await runCliProcess(["search", "SwiftUI", "--json"], "search:empty")
    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe("")
    expect(JSON.parse(result.stdout)).toEqual({ query: "SwiftUI", results: [] })
  })

  it("empty mocked human search exits 0 with 'No results found.' on stdout", async () => {
    const result = await runCliProcess(["search", "SwiftUI"], "search:empty")
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe("No results found.\n")
    expect(result.stderr).toBe("")
  })

  it("mocked search with results exits 0 with the compact result list on stdout", async () => {
    const result = await runCliProcess(["search", "SwiftUI"], "search:results")
    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe("")
    expect(result.stdout).toContain('No AI answer available for "SwiftUI". Top results:')
    expect(result.stdout).toContain("1. matchedGeometryEffect(_:in:)")
  })

  it("mocked search with an AI answer exits 0 with the answer on stdout", async () => {
    const result = await runCliProcess(["search", "SwiftUI"], "search:answer")
    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe("")
    expect(result.stdout).toContain("About matchedGeometryEffect")
    expect(result.stdout).toContain("Sources:")
  })

  it("mocked network failure exits 1 with a JSON error on stderr and empty stdout", async () => {
    const result = await runCliProcess(["search", "SwiftUI", "--json"], "network:dns")
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe("")
    const payload = JSON.parse(result.stderr) as { error: Record<string, unknown> }
    expect(payload.error).toMatchObject({ operation: "search", kind: "network" })
    expect(String(payload.error.message)).toContain("DNS lookup failed")
  })

  it("mocked HTTP failure exits 1 with a bounded redacted excerpt", async () => {
    const result = await runCliProcess(["search", "SwiftUI", "--json"], "http:500")
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe("")
    const payload = JSON.parse(result.stderr) as {
      error: { kind: string; status: number; excerpt?: string; url: string }
    }
    expect(payload.error.kind).toBe("http")
    expect(payload.error.status).toBe(500)
    expect(payload.error.url).toBe(QUERY_URL)
    expect(payload.error.excerpt?.length).toBeLessThanOrEqual(201)
    expect(result.stderr).not.toContain("sk-live-secret-123")
  })

  it("mocked human-mode network failure exits 1 with an actionable diagnostic on stderr", async () => {
    const result = await runCliProcess(["search", "SwiftUI"], "network:dns")
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.stderr).toMatch(
      /^sosumi: search failed \[network\] for SwiftUI: DNS lookup failed/,
    )
  })

  it("mocked timeout exits 1 with a network diagnostic", async () => {
    const result = await runCliProcess(["search", "SwiftUI", "--json"], "network:timeout")
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe("")
    const payload = JSON.parse(result.stderr) as { error: { kind: string; message: string } }
    expect(payload.error.kind).toBe("network")
    expect(payload.error.message).toContain("request timed out")
  })
})
