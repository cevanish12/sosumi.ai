// Preload harness for process-level CLI smoke tests.
//
// Usage:
//   node --no-deprecation --import ./tests/helpers/fetch-mock.mjs \
//     --import tsx/esm src/cli.ts search SwiftUI --json
//
// When SOSUMI_TEST_FETCH is set, global fetch is replaced with a deterministic
// mock BEFORE the CLI module is evaluated, so no live Apple/Sosumi service is
// ever contacted. Without the env var the module is a no-op.

const mode = process.env.SOSUMI_TEST_FETCH

function jsonlResponse(events) {
  return new Response(events.map((event) => JSON.stringify(event)).join("\n"), {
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

const SEARCH_RESULT_EVENTS = [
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

const mocks = {
  "search:empty": () => jsonlResponse([]),
  "search:results": () => jsonlResponse(SEARCH_RESULT_EVENTS),
  "search:answer": () => jsonlResponse(SEARCH_ANSWER_EVENTS),
  "http:500": () =>
    new Response(
      `${"upstream exploded ".repeat(400)}Authorization: Bearer sk-live-secret-123 Set-Cookie: session=supersecret-value`,
      { status: 500, headers: { "Content-Type": "text/plain" } },
    ),
  "http:404": () =>
    new Response("nope", { status: 404, headers: { "Content-Type": "text/plain" } }),
  "network:dns": () => {
    const cause = new Error("getaddrinfo ENOTFOUND devintserv.msc.sbz.apple.com")
    cause.code = "ENOTFOUND"
    throw new TypeError("fetch failed", { cause })
  },
  "network:timeout": () => {
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError")
  },
}

if (mode) {
  const mock = mocks[mode]
  if (!mock) {
    throw new Error(`Unknown SOSUMI_TEST_FETCH mode: ${mode}`)
  }
  globalThis.fetch = (...args) =>
    Promise.resolve().then(() => {
      void args
      return mock()
    })
}
