import { describe, expect, it } from "vitest"
import {
  classifyError,
  HttpError,
  redactSensitive,
  SosumiError,
  sanitizeExcerpt,
} from "../src/lib/errors"
import { NotFoundError } from "../src/lib/fetch"
import { TranscriptNotFoundError } from "../src/lib/video"

function networkTypeError(code: string, message: string): TypeError {
  const cause = new Error(message)
  ;(cause as Error & { code?: string }).code = code
  return new TypeError("fetch failed", { cause })
}

describe("classifyError", () => {
  it("passes SosumiError instances through unchanged", () => {
    const original = new SosumiError({
      operation: "search",
      kind: "usage",
      message: "Search query cannot be empty",
    })
    expect(classifyError(original, "search")).toBe(original)
  })

  it("maps HttpError to the http kind with status, url, excerpt, and cause", () => {
    const cause = new Error("socket hang up")
    const error = new HttpError(502, "Failed to fetch JSON: 502 Bad Gateway", {
      url: "https://developer.apple.com/tutorials/data/documentation/swift/array.json",
      excerpt: "upstream exploded",
      cause,
    })

    const classified = classifyError(error, "fetch")

    expect(classified.kind).toBe("http")
    expect(classified.status).toBe(502)
    expect(classified.url).toBe(
      "https://developer.apple.com/tutorials/data/documentation/swift/array.json",
    )
    expect(classified.excerpt).toBe("upstream exploded")
    expect(classified.cause).toBe(cause)
    expect(classified.message).toBe("Failed to fetch JSON: 502 Bad Gateway")
  })

  it("maps DNS failures to the network kind with a DNS message", () => {
    const classified = classifyError(
      networkTypeError("ENOTFOUND", "getaddrinfo ENOTFOUND devintserv.msc.sbz.apple.com"),
      "search",
      { input: "SwiftUI" },
    )
    expect(classified.kind).toBe("network")
    expect(classified.message).toBe(
      "DNS lookup failed: getaddrinfo ENOTFOUND devintserv.msc.sbz.apple.com",
    )
    expect(classified.cause).toBeInstanceOf(Error)
  })

  it("maps connection-refused failures to the network kind", () => {
    const classified = classifyError(
      networkTypeError("ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:443"),
      "fetch",
    )
    expect(classified.kind).toBe("network")
    expect(classified.message).toContain("connection refused")
  })

  it("maps TimeoutError to the network kind", () => {
    const classified = classifyError(
      new DOMException("The operation was aborted due to timeout", "TimeoutError"),
      "search",
    )
    expect(classified.kind).toBe("network")
    expect(classified.message).toContain("request timed out")
  })

  it("maps AbortError to the network kind", () => {
    const classified = classifyError(
      new DOMException("This operation was aborted", "AbortError"),
      "search",
    )
    expect(classified.kind).toBe("network")
    expect(classified.message).toContain("request timed out")
  })

  it("maps TLS failures to the network kind", () => {
    const classified = classifyError(
      networkTypeError("UNABLE_TO_VERIFY_LEAF_SIGNATURE", "unable to verify the first certificate"),
      "fetch",
    )
    expect(classified.kind).toBe("network")
    expect(classified.message).toContain("TLS error")
  })

  it("maps certificate code prefixes to the TLS message", () => {
    const classified = classifyError(
      networkTypeError("CERT_HAS_EXPIRED", "certificate has expired"),
      "fetch",
    )
    expect(classified.kind).toBe("network")
    expect(classified.message).toContain("TLS error")
  })

  it("maps SyntaxError to the decode kind", () => {
    const classified = classifyError(new SyntaxError("Unexpected token 'o', ..."), "search")
    expect(classified.kind).toBe("decode")
    expect(classified.cause).toBeInstanceOf(SyntaxError)
  })

  it("maps errors carrying a status property to the http kind", () => {
    const error = new Error("External host denied access") as Error & { status: number }
    error.status = 403
    const classified = classifyError(error, "fetch")
    expect(classified.kind).toBe("http")
    expect(classified.status).toBe(403)
  })

  it("maps real NotFoundError instances to the http kind with status 404", () => {
    const classified = classifyError(
      new NotFoundError("Apple documentation page not found at https://example.com/x.json"),
      "fetch",
    )
    expect(classified.kind).toBe("http")
    expect(classified.status).toBe(404)
  })

  it("maps real TranscriptNotFoundError instances to the http kind with status 404", () => {
    const classified = classifyError(
      new TranscriptNotFoundError("Transcript not found for this video."),
      "fetch",
    )
    expect(classified.kind).toBe("http")
    expect(classified.status).toBe(404)
  })

  it("recovers an HTTP status from the message of generic request errors", () => {
    const classified = classifyError(new Error("Search request failed: 429"), "search")
    expect(classified.kind).toBe("http")
    expect(classified.status).toBe(429)
  })

  it("falls back to the processing kind for unrelated errors", () => {
    const classified = classifyError(new Error("could not convert result"), "search")
    expect(classified.kind).toBe("processing")
    expect(classified.message).toBe("could not convert result")
    expect(classified.cause).toBeInstanceOf(Error)
  })

  it("keeps the context url and input on classified errors", () => {
    const classified = classifyError(new TypeError("fetch failed"), "fetch", {
      url: "https://developer.apple.com/tutorials/data/index/swiftui",
      input: "swiftui",
    })
    expect(classified.url).toBe("https://developer.apple.com/tutorials/data/index/swiftui")
    expect(classified.input).toBe("swiftui")
  })
})

describe("sanitizeExcerpt", () => {
  it("collapses whitespace and bounds the excerpt length", () => {
    const long = `line one\nline two\r\n${"x".repeat(500)}`
    const excerpt = sanitizeExcerpt(long)
    expect(excerpt).not.toContain("\n")
    expect(excerpt.length).toBeLessThanOrEqual(201)
    expect(excerpt.endsWith("…")).toBe(true)
  })

  it("leaves short excerpts unchanged", () => {
    expect(sanitizeExcerpt("short body")).toBe("short body")
  })
})

describe("redactSensitive", () => {
  it("redacts bearer tokens", () => {
    const redacted = redactSensitive("Authorization: Bearer sk-live-abc123")
    expect(redacted).not.toContain("sk-live-abc123")
    expect(redacted).toContain("[REDACTED]")
  })

  it("redacts cookie headers without leaking values", () => {
    const redacted = redactSensitive("Set-Cookie: session=supersecret-value; Path=/")
    expect(redacted).not.toContain("supersecret-value")
  })

  it("redacts api keys and tokens in query strings", () => {
    expect(redactSensitive("https://example.com/docs?api_key=secret&x=1")).toBe(
      "https://example.com/docs?api_key=[REDACTED]&x=1",
    )
    expect(redactSensitive("https://example.com/docs?token=hunter2")).not.toContain("hunter2")
  })

  it("redacts passwords", () => {
    expect(redactSensitive("password: hunter2")).not.toContain("hunter2")
  })

  it("leaves ordinary text and URLs untouched", () => {
    const text =
      "Failed to fetch https://developer.apple.com/tutorials/data/documentation/swift/array.json"
    expect(redactSensitive(text)).toBe(text)
  })
})
