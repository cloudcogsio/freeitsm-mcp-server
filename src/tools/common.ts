/** Helpers shared by the dedicated tools (curated.ts, tasks.ts). */
import * as z from "zod/v4";
import type { Query } from "../api.js";
import { call, permitted, type Deps } from "../context.js";
import { render } from "../format.js";

export const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
export const CREATE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const;
export const UPDATE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true } as const;

export const id = (what: string) => z.number().int().positive().describe(`${what} id`);
export const page = {
  page: z.number().int().min(1).default(1).describe("Page number, from 1"),
  per_page: z.number().int().min(1).max(100).default(25).describe("Results per page (max 100)"),
};
export const state = z.enum(["open", "closed", "all"]).optional().describe("Open, closed or all (default all)");
export const isoDate = (what: string) => z.string().optional().describe(`${what}, ISO 8601 e.g. 2026-11-01T00:00:00Z`);
// Scheduled work (ticket work start, change work window) is local wall-clock time:
// FreeITSM 5.5+ refuses a Z or offset; older installs accept the same form.
export const WALL_CLOCK = "local wall-clock time YYYY-MM-DDTHH:MM:SS, no Z or offset";
export const wallClock = (what: string) => z.string().optional().describe(`${what}, ${WALL_CLOCK}, e.g. 2026-11-01T00:00:00`);

/** Drop undefined so only the fields the model set are sent (PATCH semantics). */
export function defined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** Extra parts a get tool can fetch with its record: part name -> GET endpoint template with {id}. */
export type Parts = Record<string, string>;

/** The `include` input for a get tool's parts. */
export function includeField(parts: Parts) {
  const names = Object.keys(parts) as [string, ...string[]];
  return z.array(z.enum(names)).default([]).describe(`Extra parts to fetch: ${names.join(", ")}`);
}

/**
 * GET one record and, in the same call, the extra parts asked for. A part the key
 * may not read, or that fails, is reported as unavailable instead of failing the
 * whole call (and a part the key may not read is never requested).
 *
 * With `inline`, and when the install documents an `include` query parameter on the
 * record's endpoint (GET /tickets/{id}, FreeITSM 6.4+), the readable parts come in the
 * same request as the record: ?include=a,b answers each under `included.<part>` as
 * {data, meta?} or {error}. The part names must be FreeITSM's own. Otherwise each
 * part is its own request.
 */
export async function getWithParts(
  deps: Deps,
  opts: { key: string; path: string; label: string; parts: Parts; include: string[]; id: number; query?: Query; inline?: boolean; signal: AbortSignal },
) {
  const { parts, id: recordId, signal } = opts;
  const result: Record<string, unknown> = {};
  const readable: string[] = [];
  for (const part of new Set(opts.include)) {
    const template = parts[part];
    if (template && permitted(deps, "GET", template)) readable.push(part);
    else result[part] = UNREADABLE;
  }

  const record = deps.catalogue.find("GET", opts.path);
  if (opts.inline && readable.length && record?.params.some((p) => p.in === "query" && p.name === "include")) {
    const base = await call(deps, "GET", opts.path, { query: { include: readable.join(",") }, signal });
    const data = base.kind === "json" && base.data && typeof base.data === "object" ? { ...(base.data as Record<string, unknown>) } : null;
    const included = (data?.included ?? {}) as Record<string, { data?: unknown; error?: { message?: string } } | undefined>;
    if (data) delete data.included;
    for (const part of readable) {
      const got = included[part];
      result[part] =
        got && "data" in got ? got.data : `unavailable: ${got?.error?.message ?? "FreeITSM did not return this part"}`;
    }
    return render({ kind: "json", status: 200, data: { [opts.key]: data, ...result }, raw: null }, opts.label);
  }

  const base = await call(deps, "GET", opts.path, { signal });
  await Promise.all(
    readable.map(async (part) => {
      try {
        const res = await call(deps, "GET", parts[part].replace("{id}", String(recordId)), { query: opts.query, signal });
        result[part] = res.kind === "json" ? res.data : null;
      } catch (e) {
        result[part] = `unavailable: ${(e as Error).message}`;
      }
    }),
  );
  return render({ kind: "json", status: 200, data: { [opts.key]: base.kind === "json" ? base.data : null, ...result }, raw: null }, opts.label);
}

const UNREADABLE = "unavailable: this key may not read it";

/** A real calendar date (2026-02-30 is not): FreeITSM ignores or refuses impossible ones. */
export function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

export const dateOnly = (what: string) =>
  z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isCalendarDate, "must be a real date, YYYY-MM-DD").describe(`${what}, YYYY-MM-DD`);
