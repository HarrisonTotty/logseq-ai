/**
 * Environment-driven configuration for the MCP server.
 * @module
 */

import type { LogseqClientConfig } from "@logseq-ai/core";

/**
 * Parses an integer override, ignoring anything non-numeric.
 *
 * @remarks
 * A typo such as `LOGSEQ_MAX_RETRIES=two` should leave the client default in
 * place rather than turn into `NaN`. Range checks are the client's job, so a
 * negative value is passed through and clamped there.
 *
 * @internal
 */
function parseIntOverride(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Builds the {@link LogseqClientConfig} for the server from environment
 * variables.
 *
 * @param env - The environment to read, normally `process.env`
 *
 * @remarks
 * Kept apart from the entry point, which starts the server as a side effect
 * of being imported, so the parsing can be tested on its own. Unset variables
 * leave the client's own defaults in charge.
 *
 * - `LOGSEQ_API_URL` - API base URL (default `http://localhost:12315`)
 * - `LOGSEQ_API_TOKEN` - bearer token
 * - `LOGSEQ_MAX_RETRIES` - retries for transient failures
 * - `LOGSEQ_MIN_REQUEST_INTERVAL_MS` - minimum spacing between request starts;
 *   `0` disables it
 */
export function clientConfigFromEnv(env: NodeJS.ProcessEnv): LogseqClientConfig {
  const config: LogseqClientConfig = {
    baseUrl: env.LOGSEQ_API_URL ?? "http://localhost:12315",
  };

  const token = env.LOGSEQ_API_TOKEN;
  if (token) config.token = token;

  const maxRetries = parseIntOverride(env.LOGSEQ_MAX_RETRIES);
  if (maxRetries !== undefined) config.maxRetries = maxRetries;

  const minRequestIntervalMs = parseIntOverride(env.LOGSEQ_MIN_REQUEST_INTERVAL_MS);
  if (minRequestIntervalMs !== undefined) config.minRequestIntervalMs = minRequestIntervalMs;

  return config;
}
