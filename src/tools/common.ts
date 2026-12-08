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
 */
export async function getWithParts(
  deps: Deps,
  opts: { key: string; path: string; label: string; parts: Parts; include: string[]; id: number; query?: Query; signal: AbortSignal },
) {
  const { parts, id: recordId, signal } = opts;
  const base = await call(deps, "GET", opts.path, { signal });
  const result: Record<string, unknown> = { [opts.key]: base.kind === "json" ? base.data : null };
  await Promise.all(
    [...new Set(opts.include)].map(async (part) => {
      const template = parts[part];
      if (!template || !permitted(deps, "GET", template)) {
        result[part] = "unavailable: this key may not read it";
        return;
      }
      try {
        const res = await call(deps, "GET", template.replace("{id}", String(recordId)), { query: opts.query, signal });
        result[part] = res.kind === "json" ? res.data : null;
      } catch (e) {
        result[part] = `unavailable: ${(e as Error).message}`;
      }
    }),
  );
  return render({ kind: "json", status: 200, data: result, raw: result }, opts.label);
}

/** A real calendar date (2026-02-30 is not): FreeITSM ignores or refuses impossible ones. */
export function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

export const dateOnly = (what: string) =>
  z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isCalendarDate, "must be a real date, YYYY-MM-DD").describe(`${what}, YYYY-MM-DD`);
