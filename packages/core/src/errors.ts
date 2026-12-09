/**
 * Base error class for all Logseq-related errors.
 */
export class LogseqError extends Error {
  constructor(
    message: string,
    public readonly context?: Record<string, unknown>
  ) {
    super(message);
    this.name = "LogseqError";
    Error.captureStackTrace?.(this, this.constructor);
  }

  /**
   * Returns a formatted error message with context.
   */
  toDetailedString(): string {
    if (!this.context || Object.keys(this.context).length === 0) {
      return this.message;
    }
    const contextStr = Object.entries(this.context)
      .map(([key, value]) => `  ${key}: ${JSON.stringify(value)}`)
      .join("\n");
    return `${this.message}\nContext:\n${contextStr}`;
  }
}

/**
 * Error thrown when the Logseq API returns an error response.
 */
export class LogseqApiError extends LogseqError {
  constructor(
    message: string,
    public readonly method: string,
    public readonly statusCode?: number,
    context?: Record<string, unknown>
  ) {
    super(message, { method, statusCode, ...context });
    this.name = "LogseqApiError";
  }

  static fromHttpError(method: string, status: number, statusText: string): LogseqApiError {
    return new LogseqApiError(`Logseq API error: ${status} ${statusText}`, method, status, {
      statusText,
    });
  }

  static fromMethodError(method: string, errorMessage: string): LogseqApiError {
    return new LogseqApiError(`Logseq API method failed: ${errorMessage}`, method, undefined, {
      errorMessage,
    });
  }
}

/**
 * Error thrown when unable to connect to the Logseq API server.
 */
export class LogseqConnectionError extends LogseqError {
  constructor(
    message: string,
    public readonly url: string,
    public readonly cause?: Error
  ) {
    super(message, { url, cause: cause?.message });
    this.name = "LogseqConnectionError";
  }

  static fromNetworkError(url: string, cause: Error): LogseqConnectionError {
    return new LogseqConnectionError(
      `Failed to connect to Logseq at ${url}: ${cause.message}`,
      url,
      cause
    );
  }
}

/**
 * Error thrown when a write timed out and may or may not have been applied.
 *
 * @remarks
 * Distinct from {@link LogseqApiError} because the correct response is
 * different: an API error means nothing happened, while this means nobody
 * knows. Logseq has no request cancellation and no idempotency keys, so a
 * handler that is already running will finish and commit long after the client
 * has given up. Retrying on this error without checking the graph first is what
 * turns one appended block into two.
 *
 * Where a cheap read-back exists, `outcome` says what was actually found.
 */
export class LogseqIndeterminateWriteError extends LogseqError {
  constructor(
    message: string,
    public readonly method: string,
    /** What a post-failure read-back found, when one was performed. */
    public readonly outcome?: string,
    context?: Record<string, unknown>
  ) {
    super(message, { method, ...(outcome ? { outcome } : {}), ...context });
    this.name = "LogseqIndeterminateWriteError";
  }
}

/**
 * Error thrown when a requested resource is not found.
 */
export class LogseqNotFoundError extends LogseqError {
  constructor(
    public readonly resourceType:
      | "page"
      | "block"
      | "graph"
      | "task"
      | "template"
      | "tag"
      | "property",
    public readonly identifier: string
  ) {
    super(`${resourceType} not found: ${identifier}`, { resourceType, identifier });
    this.name = "LogseqNotFoundError";
  }
}

/**
 * Error thrown when an operation receives invalid arguments.
 */
export class LogseqValidationError extends LogseqError {
  constructor(
    message: string,
    public readonly field?: string,
    public readonly value?: unknown
  ) {
    super(message, { field, value });
    this.name = "LogseqValidationError";
  }
}

/**
 * Type guard to check if an error is a LogseqError.
 */
export function isLogseqError(error: unknown): error is LogseqError {
  return error instanceof LogseqError;
}

/**
 * Type guard for a write whose outcome is unknown.
 *
 * @remarks
 * Callers with retry logic must check this before retrying.
 */
export function isIndeterminateWriteError(error: unknown): error is LogseqIndeterminateWriteError {
  return error instanceof LogseqIndeterminateWriteError;
}

/**
 * Formats any error into a user-friendly message.
 */
export function formatError(error: unknown): string {
  if (error instanceof LogseqError) {
    return error.toDetailedString();
  }
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
