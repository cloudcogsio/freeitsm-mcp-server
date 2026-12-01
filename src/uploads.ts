/**
 * Files sent to FreeITSM in pieces (FreeITSM 5.12+): POST /uploads, then each piece
 * as raw bytes with PUT /uploads/{upload_id}?offset=N, then the finished upload's
 * upload_id is handed to the record that wants it. This gets round PHP's limit on
 * one request (upload_max_filesize is 2 MB by default).
 *
 * The routes have no permission of their own: an upload needs its purpose's create
 * permission, so every call names just that one (`only`).
 */
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { ApiError, type ApiResponse } from "./api.js";
import { call, permitted, type Deps } from "./context.js";

/** Files up to this size go in one multipart request, below PHP's default upload_max_filesize. */
export const SINGLE_REQUEST_MAX_BYTES = 1024 * 1024;

/** How often one piece is retried after the key's rate limit, and the longest wait each time. */
const RATE_LIMIT_RETRIES = 3;
const MAX_WAIT_SECONDS = 60;

const PURPOSE_PERMISSION = {
  knowledge_document: "knowledge_documents.create",
  knowledge_image: "knowledge_images.create",
} as const;
export type UploadPurpose = keyof typeof PURPOSE_PERMISSION;

interface UploadState {
  upload_id: string;
  size: number;
  received: number;
  complete: boolean;
  chunk_bytes: number;
}

const only = (purpose: UploadPurpose) => [PURPOSE_PERMISSION[purpose]];

/** Whether this install and key can send a file for `purpose` in pieces. */
export function canUploadInPieces(deps: Deps, purpose: UploadPurpose): boolean {
  return ["POST /uploads", "PUT /uploads/{upload_id}", "DELETE /uploads/{upload_id}"].every((route) => {
    const [method, path] = route.split(" ") as ["POST" | "PUT" | "DELETE", string];
    return !!permitted(deps, method, path, only(purpose));
  });
}

function uploadState(res: ApiResponse): UploadState {
  const d = (res.kind === "json" ? res.data : null) as Partial<UploadState> | null;
  if (
    !d ||
    typeof d.upload_id !== "string" ||
    !/^[A-Za-z0-9_]+$/.test(d.upload_id) ||
    typeof d.size !== "number" ||
    typeof d.received !== "number" ||
    typeof d.chunk_bytes !== "number" ||
    d.chunk_bytes < 1
  ) {
    throw new Error("FreeITSM returned an unexpected answer to an upload request.");
  }
  return { ...(d as UploadState), complete: d.complete === true || d.received >= d.size };
}

/** Run `send`, waiting out the key's rate limit (HTTP 429, Retry-After) a few times. */
async function withRateLimit<T>(send: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await send();
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 429 || attempt >= RATE_LIMIT_RETRIES) throw e;
      const seconds = Math.min(Math.max(Number(e.retryAfter) || 10, 0), MAX_WAIT_SECONDS);
      await sleep(seconds * 1000, undefined, { signal });
    }
  }
}

/** Throw away an unfinished (or used) upload. Best effort: FreeITSM expires it after 24 hours anyway. */
export async function discardUpload(deps: Deps, purpose: UploadPurpose, uploadId: string): Promise<void> {
  try {
    await call(deps, "DELETE", `/uploads/${uploadId}`, { only: only(purpose) });
  } catch {
    // ignored: see above
  }
}

/**
 * Send a file in pieces and return its upload_id, complete and ready to hand over.
 * FreeITSM checks the file's size and type at the start and its sha256 at the end.
 * If anything fails, the unfinished upload is discarded and the error rethrown.
 */
export async function uploadInPieces(
  deps: Deps,
  purpose: UploadPurpose,
  file: { bytes: Uint8Array; name: string },
  signal?: AbortSignal,
): Promise<string> {
  const sha256 = createHash("sha256").update(file.bytes).digest("hex");
  const body = { purpose, filename: file.name, size: file.bytes.byteLength, sha256 };
  let state = uploadState(await withRateLimit(() => call(deps, "POST", "/uploads", { only: only(purpose), body, signal }), signal));
  const uploadId = state.upload_id;
  try {
    while (!state.complete) {
      const from = state.received;
      const piece = file.bytes.subarray(from, Math.min(from + state.chunk_bytes, file.bytes.byteLength));
      const send = () => call(deps, "PUT", `/uploads/${uploadId}`, { only: only(purpose), query: { offset: from }, bytes: piece, signal });
      try {
        state = uploadState(await withRateLimit(send, signal));
      } catch (e) {
        // A piece that arrived although its answer was lost: carry on from what FreeITSM has.
        if (!(e instanceof ApiError) || e.code !== "offset_mismatch") throw e;
        state = uploadState(await call(deps, "GET", `/uploads/${uploadId}`, { only: only(purpose), signal }));
      }
      if (!state.complete && state.received <= from) throw new Error(`The upload of ${file.name} stopped at byte ${from}.`);
    }
    return uploadId;
  } catch (e) {
    await discardUpload(deps, purpose, uploadId);
    throw e;
  }
}
