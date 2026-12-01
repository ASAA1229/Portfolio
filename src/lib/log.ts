/**
 * Structured (JSON-line) logging for local and Cloudflare Workers Logs. No third-party service.
 * Never pass secrets, tokens, request bodies or visitor identifiers in `fields`.
 */
import { describeError } from "@/lib/error-capture";

export type LogLevel = "info" | "warn" | "error";

export function formatLogLine(
  level: LogLevel,
  event: string,
  fields: Record<string, unknown> = {},
  now = new Date(),
): string {
  const { error, ...rest } = fields;
  return JSON.stringify({
    ts: now.toISOString(),
    level,
    event,
    ...rest,
    ...(error === undefined ? {} : { error: describeError(error) }),
  });
}

export function logEvent(level: LogLevel, event: string, fields?: Record<string, unknown>): void {
  const line = formatLogLine(level, event, fields);
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.info(line);
}
