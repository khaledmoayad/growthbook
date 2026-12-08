import type { QueryInterface } from "shared/types/query";
import { tryParseToolResultJson, type AIChatMessage } from "shared/ai-chat";
import {
  PRODUCT_ANALYTICS_RESULT_RETENTION_DAYS,
  PRODUCT_ANALYTICS_RETENTION_QUERY_TYPES,
} from "shared/constants";

const DAY_MS = 24 * 3600 * 1000;

// Rows produced before this are past retention. Reads hide them even before
// the retention job has deleted them.
export function getProductAnalyticsRetentionCutoff(
  now: Date = new Date(),
): Date {
  return new Date(
    now.getTime() - PRODUCT_ANALYTICS_RESULT_RETENTION_DAYS * DAY_MS,
  );
}

export function isExpiredProductAnalyticsQuery(
  query: Pick<QueryInterface, "queryType" | "createdAt">,
  cutoff: Date = getProductAnalyticsRetentionCutoff(),
): boolean {
  return (
    !!query.queryType &&
    (PRODUCT_ANALYTICS_RETENTION_QUERY_TYPES as readonly string[]).includes(
      query.queryType,
    ) &&
    new Date(query.createdAt) < cutoff
  );
}

const SNAPSHOT_CSV_MARKER = "Result data (CSV):";
export const EXPIRED_RESULT_NOTE = `Result data removed after ${PRODUCT_ANALYTICS_RESULT_RETENTION_DAYS} days. Run the exploration again with this config to get fresh results.`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Empties result rows (`result.rows`) and CSVs (`resultCsv`) at any depth.
// Returns whether anything was removed.
function stripRows(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.map(stripRows).some(Boolean);
  }
  if (!isRecord(value)) return false;
  let removed = false;
  for (const [key, child] of Object.entries(value)) {
    if (key === "resultCsv" && typeof child === "string" && child) {
      value[key] = null;
      removed = true;
    } else if (
      key === "result" &&
      isRecord(child) &&
      Array.isArray(child.rows) &&
      child.rows.length
    ) {
      child.rows = [];
      removed = true;
      stripRows(child);
    } else if (stripRows(child)) {
      removed = true;
    }
  }
  return removed;
}

/**
 * A chat tool result (as stored on the conversation) without the warehouse
 * rows it carried, keeping its config and summary. Marks the result, and a
 * callApi response body, with `resultsExpired: true`. Null when there was
 * nothing to remove.
 */
export function scrubExpiredToolResult(
  toolName: string,
  result: string,
): string | null {
  const value = tryParseToolResultJson(result);
  if (typeof value === "string") {
    // getSnapshot answers in text, with the CSV last
    const at = value.indexOf(SNAPSHOT_CSV_MARKER);
    if (toolName !== "getSnapshot" || at < 0) return null;
    return JSON.stringify(value.slice(0, at) + EXPIRED_RESULT_NOTE);
  }
  if (!isRecord(value) || !stripRows(value)) return null;
  value.resultsExpired = true;
  if (isRecord(value.body)) value.body.resultsExpired = true;
  return JSON.stringify(value);
}

/**
 * Removes result rows from tool results older than the cutoff, in place.
 * Returns each one changed, keyed by its path in the conversation document.
 */
export function scrubExpiredConversationMessages(
  messages: AIChatMessage[] | undefined,
  cutoff: Date = getProductAnalyticsRetentionCutoff(),
): Record<string, string> {
  const changed: Record<string, string> = {};
  const cutoffMs = cutoff.getTime();
  messages?.forEach((msg, i) => {
    if (msg.role !== "tool" || !(msg.ts < cutoffMs)) return;
    msg.content.forEach((part, j) => {
      if (part.type !== "tool-result" || typeof part.result !== "string") {
        return;
      }
      const scrubbed = scrubExpiredToolResult(part.toolName, part.result);
      if (scrubbed === null) return;
      part.result = scrubbed;
      changed[`messages.${i}.content.${j}.result`] = scrubbed;
    });
  });
  return changed;
}
