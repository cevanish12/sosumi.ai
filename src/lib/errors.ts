/**
 * Error taxonomy for the Sosumi CLI.
 *
 * Every failure surfaced to the user is normalized into a `SosumiError` with a
 * stable `kind`, so the CLI can render either a human-readable diagnostic or a
 * structured JSON error without losing the underlying cause.
 */

export type ErrorKind = "network" | "http" | "decode" | "processing" | "usage"

export type Operation = "search" | "fetch" | "cli"

interface SosumiErrorContext {
  operation: Operation
  kind: ErrorKind
  message: string
  status?: number | null
  url?: string | null
  input?: string | null
  excerpt?: string | null
  cause?: unknown
}

export class SosumiError extends Error {
  readonly operation: Operation
  readonly kind: ErrorKind
  readonly status: number | null
  readonly url: string | null
  readonly input: string | null
  readonly excerpt: string | null

  constructor(context: SosumiErrorContext) {
    super(context.message, { cause: context.cause })
    this.name = "SosumiError"
    this.operation = context.operation
    this.kind = context.kind
    this.status = context.status ?? null
    this.url = context.url ?? null
    this.input = context.input ?? null
    this.excerpt = context.excerpt ?? null
  }
}

/**
 * Thrown by request paths that receive a non-success HTTP response, carrying
 * the status code, the request URL when known, and (optionally) a bounded,
 * sanitized response excerpt.
 */
export class HttpError extends Error {
  readonly status: number
  readonly url: string | null
  readonly excerpt: string | null

  constructor(
    status: number,
    message: string,
    options: { cause?: unknown; excerpt?: string | null; url?: string | null } = {},
  ) {
    super(message, { cause: options.cause })
    this.name = "HttpError"
    this.status = status
    this.url = options.url ?? null
    this.excerpt = options.excerpt ?? null
  }
}

const MAX_EXCERPT_LENGTH = 200

/**
 * Best-effort redaction of credential-shaped substrings (authorization
 * headers, cookies, bearer tokens, API keys, session tokens, passwords) so
 * that no rendered diagnostic can leak secrets from headers, URLs, or
 * response bodies.
 */
export function redactSensitive(text: string): string {
  return text
    .replace(/Bearer\s+[^\s'",;)]+/gi, "Bearer [REDACTED]")
    .replace(
      /(authorization|auth|cookie|set-cookie|x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token|session[-_]?id|session[-_]?token|password|passwd|pwd|credential|signature|sig|secret|token)\s*[=:]\s*("[^"]*"|'[^']*'|[^\s,;&"')]+)/gi,
      "$1=[REDACTED]",
    )
}

/**
 * Collapse whitespace, redact credential-shaped substrings, and bound length
 * so error output never leaks an unbounded or malformed response body (or
 * anything credential-shaped).
 */
export function sanitizeExcerpt(text: string): string {
  const cleaned = redactSensitive(text.replace(/\s+/g, " ").trim())
  return cleaned.length > MAX_EXCERPT_LENGTH ? `${cleaned.slice(0, MAX_EXCERPT_LENGTH)}…` : cleaned
}

/**
 * Read a non-2xx response body and convert it into a bounded, sanitized
 * excerpt suitable for diagnostics. Returns null when the body is empty or
 * cannot be read (so a failed diagnostic never masks the original error).
 */
export async function readResponseExcerpt(response: Response): Promise<string | null> {
  try {
    const text = await response.text()
    if (!text.trim()) {
      return null
    }
    return sanitizeExcerpt(text)
  } catch {
    return null
  }
}

function describeNetworkFailure(cause: unknown): string {
  if (cause instanceof Error) {
    const code = (cause as { code?: string }).code
    const message = cause.message
    if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
      return `DNS lookup failed: ${message}`
    }
    if (code === "ECONNREFUSED") {
      return `connection refused: ${message}`
    }
    if (code === "ECONNRESET") {
      return `connection reset: ${message}`
    }
    if (code === "ETIMEDOUT" || cause.name === "AbortError" || cause.name === "TimeoutError") {
      return `request timed out: ${message}`
    }
    if (
      code?.startsWith("CERT_") ||
      code?.startsWith("ERR_TLS") ||
      code?.startsWith("ERR_SSL") ||
      /certificate|TLS|SSL/i.test(message)
    ) {
      return `TLS error: ${message}`
    }
    return message || "network request failed"
  }
  return cause ? String(cause) : "network request failed"
}

/**
 * Normalize any thrown value into a `SosumiError` with the correct kind,
 * preserving the underlying cause for chaining.
 */
export function classifyError(
  error: unknown,
  operation: Operation,
  context: { url?: string | null; input?: string | null } = {},
): SosumiError {
  if (error instanceof SosumiError) {
    return error
  }

  const base = { operation, url: context.url ?? null, input: context.input ?? null }

  if (error instanceof HttpError) {
    return new SosumiError({
      ...base,
      kind: "http",
      status: error.status,
      message: error.message,
      url: error.url ?? base.url,
      excerpt: error.excerpt,
      cause: error.cause,
    })
  }

  const isError = error instanceof Error
  const message = isError ? error.message : String(error)

  // Subclasses of Error created without an explicit `name` assignment report
  // `name === "Error"` (the name lives on the constructor instead), so fall
  // back to the constructor name for well-known sentinel error classes.
  const errorName =
    isError && error.name === "Error" ? (error.constructor?.name ?? "") : isError ? error.name : ""

  if (errorName === "NotFoundError" || errorName === "TranscriptNotFoundError") {
    return new SosumiError({ ...base, kind: "http", status: 404, message, cause: error })
  }

  if (isError && (error.name === "AbortError" || error.name === "TimeoutError")) {
    return new SosumiError({
      ...base,
      kind: "network",
      message: describeNetworkFailure(error),
      cause: error,
    })
  }

  const status = (error as { status?: unknown } | null)?.status
  if (typeof status === "number") {
    return new SosumiError({ ...base, kind: "http", status, message, cause: error })
  }

  if (error instanceof TypeError) {
    const cause = (error as { cause?: unknown }).cause
    return new SosumiError({
      ...base,
      kind: "network",
      message: describeNetworkFailure(cause ?? error),
      cause: cause ?? error,
    })
  }

  if (error instanceof SyntaxError) {
    return new SosumiError({ ...base, kind: "decode", message, cause: error })
  }

  const statusMatch =
    message.match(/(?:status|failed)[^\d]{0,20}\b(\d{3})\b/i) ?? message.match(/\b(\d{3})\b/)
  if (statusMatch) {
    const parsedStatus = Number.parseInt(statusMatch[1], 10)
    if (parsedStatus >= 400 && parsedStatus <= 599) {
      return new SosumiError({ ...base, kind: "http", status: parsedStatus, message, cause: error })
    }
  }

  return new SosumiError({ ...base, kind: "processing", message, cause: error })
}
