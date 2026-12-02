import { sql, type SQLWrapper } from "drizzle-orm";
import { AppError } from "./errors.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STRICT_ISO_TS_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(Z|([+-])(\d{2}):(\d{2}))$/;

function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 2: {
      const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
      return isLeap ? 29 : 28;
    }
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

/**
 * Validates that a timestamp string is a real ISO-8601 calendar date/time with a PostgreSQL-safe
 * timezone offset ([-15:59, +15:59]) and optional 1–6 fractional second digits.
 * Rejects JS Date.parse rollover dates (e.g. 2026-02-30), year 0000, hour 24, and out-of-range offsets.
 */
function isValidCursorTimestamp(ts: string): boolean {
  const match = STRICT_ISO_TS_RE.exec(ts);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const tz = match[7];

  if (year < 1) return false;
  if (month < 1 || month > 12) return false;
  if (day < 1 || day > daysInMonth(year, month)) return false;
  if (hour < 0 || hour > 23) return false;
  if (minute < 0 || minute > 59) return false;
  if (second < 0 || second > 59) return false;

  if (tz !== "Z") {
    const tzHour = Number(match[9]);
    const tzMinute = Number(match[10]);
    if (tzHour > 15 || tzMinute > 59) return false;
  }

  return Number.isFinite(Date.parse(ts));
}

export type KeysetCursor = {
  /** Full microsecond-precision ISO-8601 timestamp string for exact PostgreSQL timestamptz comparison. */
  ts: string;
  id: string;
};

/**
 * Selects a PostgreSQL `timestamptz` column as a full microsecond-precision UTC ISO-8601 string
 * (`YYYY-MM-DD"T"HH24:MI:SS.US"Z"`) so keyset cursors never lose sub-millisecond precision to JS `Date`.
 */
export function pgCursorTimestampSql(col: SQLWrapper) {
  return sql<string>`to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

/**
 * Validates a full-precision ISO-8601 timestamp string (preserving microseconds).
 */
export function assertCursorTimestamp(ts: string): string {
  if (!isValidCursorTimestamp(ts)) {
    throw new AppError("VALIDATION_ERROR", "INVALID_CURSOR");
  }
  return ts;
}

/**
 * Encodes an opaque keyset cursor for stable descending/ascending pagination on (timestamp, id).
 * Preserves full microsecond precision when given a PostgreSQL ISO-8601 string.
 */
export function encodeKeysetCursor(ts: Date | string, id: string): string {
  if (!UUID_RE.test(id)) {
    throw new AppError("VALIDATION_ERROR", "INVALID_CURSOR");
  }
  let normalizedTs: string;
  if (typeof ts === "string") {
    if (STRICT_ISO_TS_RE.test(ts)) {
      normalizedTs = assertCursorTimestamp(ts);
    } else {
      const date = new Date(ts);
      if (!Number.isFinite(date.getTime())) {
        throw new AppError("VALIDATION_ERROR", "INVALID_CURSOR");
      }
      normalizedTs = date.toISOString();
    }
  } else {
    if (!Number.isFinite(ts.getTime())) {
      throw new AppError("VALIDATION_ERROR", "INVALID_CURSOR");
    }
    normalizedTs = ts.toISOString();
  }
  const payload = JSON.stringify({ t: normalizedTs, i: id });
  return Buffer.from(payload, "utf8").toString("base64url");
}

/**
 * Decodes and validates an opaque keyset cursor, preserving full microsecond precision.
 */
export function decodeKeysetCursor(cursor: string): KeysetCursor {
  if (!cursor || cursor.length > 256) {
    throw new AppError("VALIDATION_ERROR", "INVALID_CURSOR");
  }
  try {
    const raw = Buffer.from(cursor, "base64url").toString("utf8");
    const parsed = JSON.parse(raw) as { t?: unknown; i?: unknown };
    if (typeof parsed?.t !== "string" || typeof parsed?.i !== "string" || !UUID_RE.test(parsed.i)) {
      throw new AppError("VALIDATION_ERROR", "INVALID_CURSOR");
    }
    const ts = assertCursorTimestamp(parsed.t);
    return { ts, id: parsed.i };
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError("VALIDATION_ERROR", "INVALID_CURSOR");
  }
}

/**
 * Escapes LIKE/ILIKE wildcard characters so user search queries are matched literally.
 */
export function escapeLikePattern(query: string): string {
  return query.replace(/[\\%_]/g, ch => `\\${ch}`);
}
