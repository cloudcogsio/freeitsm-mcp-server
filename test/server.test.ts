/**
 * In-process tests: FreeITSM is replaced by a stubbed fetch that serves the
 * install's real openapi.json / spec.json (test/fixtures, refreshed with
 * `npm run fixtures`) and a /ping answer with the permissions under test.
 * Run: npm test
 */
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { bootstrap, createServerFactory } from "../src/server.js";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const OPENAPI = fixture("openapi.json");
const SPEC = fixture("spec.json");

type Seen = { method: string; path: string; search: string; body: unknown; form?: Record<string, string> };
let seen: Seen[] = [];
/** Whether the stubbed install has Global Search switched on (its API index then lists GET /search). */
let searchSwitchedOn = false;
/** The OpenAPI document the stubbed install serves, when a test needs an older one. */
let openapi = OPENAPI;
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  seen = [];
  searchSwitchedOn = false;
  openapi = OPENAPI;
});

/** The fixture OpenAPI document without some query parameters, as an older install documents it. */
function withoutParams(path: string, names: string[]): string {
  const doc = JSON.parse(OPENAPI);
  const op = doc.paths[path].get;
  op.parameters = op.parameters.filter((p: { name: string }) => !names.includes(p.name));
  return JSON.stringify(doc);
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** Uploads in pieces as FreeITSM 5.12+ keeps them (1 MB pieces); the first piece is rate-limited once. */
const PIECE = 1024 * 1024;

function stubFreeItsm(permissions: Record<string, string[]>) {
  const uploads = new Map<string, { size: number; received: number }>();
  let throttled = false;
  const state = (id: string) => {
    const u = uploads.get(id)!;
    return { upload_id: id, size: u.size, received: u.received, complete: u.received >= u.size, chunk_bytes: PIECE };
  };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const path = url.pathname.replace(/^\/api\/v1/, "");
    if (path === "/openapi.json") return new Response(openapi, { headers: { "content-type": "application/json" } });
    if (path === "/spec.json") return new Response(SPEC, { headers: { "content-type": "application/json" } });
    const auth = new Headers(init?.headers).get("authorization");
    if (auth !== "Bearer fitsm_test") return json({ error: { code: "unauthenticated", message: "Invalid API key." } }, 401);
    const body =
      typeof init?.body === "string"
        ? JSON.parse(init.body)
        : init?.body instanceof Uint8Array
          ? `<${init.body.byteLength} bytes>`
          : init?.body
            ? "<form>"
            : undefined;
    // A multipart form is recorded as its text fields, with file parts by their file name.
    const form =
      init?.body instanceof FormData
        ? Object.fromEntries([...init.body.entries()].map(([k, v]) => [k, typeof v === "string" ? v : v.name]))
        : undefined;
    seen.push({ method: init?.method ?? "GET", path, search: url.search, body, ...(form ? { form } : {}) });
    if (path === "/ping") {
      return json({ data: { ok: true, key: { name: "ZZ test", acts_as: "ZZ Analyst", permissions, companies: null, expires_at: null } } });
    }
    if (path === "/") {
      return json({ data: { name: "FreeITSM API", version: 1, endpoints: ["GET /ping", ...(searchSwitchedOn ? ["GET /search"] : []), "GET /tickets"] } });
    }
    if (path === "/search") {
      if (!searchSwitchedOn) return json({ error: { code: "not_found", message: "Global Search is switched off on this installation." } }, 404);
      const q = url.searchParams.get("q")!;
      const flat = q.includes("in:");
      const notices = q.includes('company:"Nope"') ? ["company_not_found"] : [];
      const record = (id: number, snippet = "ZZ printer jammed") => ({ type: "ticket", id, title: "ZZ printer", snippet, matched: ["ticket"] });
      if (flat && q.includes("zzbig")) {
        // 60 records of ~1 KB: more than one answer may hold.
        const offset = Number(url.searchParams.get("offset") ?? 0);
        const results = Array.from({ length: 60 }, (_, i) => record(offset + i + 1, "x".repeat(1000)));
        return json({ data: { ok: true, notices, group: "tickets", total: 500, results, limit: 60, offset, next_offset: offset + 60 } });
      }
      return json({
        data: flat
          ? { ok: true, notices, group: "tickets", total: 30, results: [record(1)], limit: 20, offset: 0, next_offset: 20 }
          : { ok: true, notices, groups: [{ group: "tickets", total: 1, results: [record(1)] }] },
      });
    }
    if (path === "/tickets") return json({ data: [{ id: 1, subject: "ZZ printer" }], meta: { page: 1, per_page: 25, total: 30, total_pages: 2 } });
    if (path === "/tickets/1") {
      // FreeITSM 6.4+: ?include= answers each part as its own endpoint would; sla is made to fail.
      const parts = url.searchParams.get("include")?.split(",") ?? [];
      const included = Object.fromEntries(
        parts.map((p) => [p, p === "sla" ? { error: { code: "server_error", message: "That part could not be read." } } : { data: [{ part: p }] }]),
      );
      return json({ data: { id: 1, subject: "ZZ printer", ...(parts.length ? { included } : {}) } });
    }
    if (path === "/tickets/1/notes") return json({ data: { id: 9 } }, 201);
    if (path === "/changes/1") return json({ data: { id: 1, title: "ZZ change" } });
    if (path === "/changes/1/configuration-items") return json({ data: { configuration_items: [{ id: 4 }], could_affect: [{ id: 5 }], overlapping_changes: [] } });
    if (/^\/tasks(\/1(\/(links|history|comments))?)?$/.test(path)) return json({ data: { id: 1, title: "ZZ task" } }, init?.method === "POST" ? 201 : 200);
    const method = init?.method ?? "GET";
    if (path === "/uploads" && method === "POST") {
      const id = `u_${String(uploads.size).padStart(32, "0")}`;
      uploads.set(id, { size: body.size, received: 0 });
      return json({ data: state(id) }, 201);
    }
    const upload = /^\/uploads\/(u_\w+)$/.exec(path)?.[1];
    if (upload && uploads.has(upload)) {
      if (method === "DELETE") return json({ data: { upload_id: upload, deleted: true } });
      if (method === "PUT") {
        if (!throttled) {
          throttled = true;
          return new Response(JSON.stringify({ error: { code: "rate_limited", message: "Slow down." } }), {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "0" },
          });
        }
        const u = uploads.get(upload)!;
        const length = (init!.body as Uint8Array).byteLength;
        if (url.searchParams.get("offset") !== String(u.received)) return json({ error: { code: "offset_mismatch", message: "Bad offset." } }, 409);
        if (length > PIECE) return json({ error: { code: "piece_too_large", message: "Too big." } }, 422);
        u.received += length;
        return json({ data: state(upload) });
      }
    }
    if (path === "/knowledge/articles/5/documents") return json({ data: { id: 11 } }, 201);
    if (path === "/knowledge/articles/6/documents") return json({ error: { code: "archived", message: "Archived." } }, 409);
    return json({ error: { code: "not_found", message: "Not found." } }, 404);
  }) as typeof fetch;
}

async function connect(permissions: Record<string, string[]>, extraEnv: Record<string, string> = {}) {
  stubFreeItsm(permissions);
  const deps = await bootstrap({ FREEITSM_URL: "http://freeitsm.test", FREEITSM_API_KEY: "fitsm_test", ...extraEnv });
  const server = createServerFactory(deps)();
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(b);
  const names = (await client.listTools()).tools.map((t) => t.name).sort();
  return { client, names, deps };
}

const textOf = (r: { content?: unknown }) => (r.content as { type: string; text?: string }[]).map((c) => c.text ?? "").join("\n");

test("a ticket-read key only gets reading tools", async () => {
  const { names } = await connect({ tickets: ["read"] });
  assert.ok(names.includes("freeitsm_search_tickets"));
  assert.ok(names.includes("freeitsm_get_ticket"));
  assert.ok(names.includes("freeitsm_api_get"));
  assert.ok(!names.includes("freeitsm_create_ticket"));
  assert.ok(!names.includes("freeitsm_api_write"), "no write permission means no write tool");
  assert.ok(!names.includes("freeitsm_reference_data"));
});

test("read-only mode hides write tools even for a full key", async () => {
  const { client, names } = await connect({ tickets: ["read", "create", "update"], ticket_notes: ["read", "create"] }, { FREEITSM_READ_ONLY: "true" });
  assert.ok(names.includes("freeitsm_search_tickets"));
  assert.ok(!names.includes("freeitsm_create_ticket"));
  assert.ok(!names.includes("freeitsm_add_ticket_note"));
  assert.ok(!names.includes("freeitsm_api_write"));
  assert.doesNotMatch(client.getInstructions() ?? "", /move-to-company/);
});

test("writable servers explain how to move records to another company", async () => {
  const { client } = await connect({ tickets: ["read", "update"] });
  assert.match(client.getInstructions() ?? "", /POST \/changes\/\{id\}\/move-to-company/);
});

test("search_tickets passes filters and reports more pages", async () => {
  const { client } = await connect({ tickets: ["read"] });
  const r = await client.callTool({ name: "freeitsm_search_tickets", arguments: { q: "printer", state: "open", unassigned: true } });
  assert.ok(!r.isError, textOf(r));
  assert.match(seen.at(-1)!.search, /q=printer/);
  assert.match(seen.at(-1)!.search, /unassigned=true/);
  assert.match(textOf(r), /page=2/);
});

test("search_changes and search_problems filter by company", async () => {
  const { client } = await connect({ changes: ["read"], problems: ["read"] });
  for (const [name, path] of [["freeitsm_search_changes", "/changes"], ["freeitsm_search_problems", "/problems"]]) {
    await client.callTool({ name, arguments: { company_id: 3 } });
    assert.equal(seen.at(-1)!.path, path);
    assert.match(seen.at(-1)!.search, /company_id=3/, name);
  }
});

test("get_ticket reports parts the key cannot read instead of failing", async () => {
  const { client } = await connect({ tickets: ["read"] });
  const r = await client.callTool({ name: "freeitsm_get_ticket", arguments: { id: 1, include: ["sla"] } });
  assert.ok(!r.isError, textOf(r));
  assert.match(textOf(r), /"sla": "unavailable/);
});

test("the generic tools refuse endpoints the key lacks, without calling FreeITSM", async () => {
  const { client } = await connect({ tickets: ["read"] });
  const before = seen.length;
  const r = await client.callTool({ name: "freeitsm_api_get", arguments: { path: "/changes" } });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /changes\.read/);
  assert.equal(seen.length, before);
});

test("api_write sends a JSON body to the matched endpoint", async () => {
  const { client } = await connect({ tickets: ["read"], ticket_notes: ["create"] });
  const r = await client.callTool({
    name: "freeitsm_api_write",
    arguments: { method: "POST", path: "/api/v1/tickets/1/notes", body: { text: "ZZ hello" } },
  });
  assert.ok(!r.isError, textOf(r));
  assert.deepEqual(seen.at(-1), { method: "POST", path: "/tickets/1/notes", search: "", body: { text: "ZZ hello" } });
});

test("list_endpoints explains what is missing", async () => {
  const { client } = await connect({ tickets: ["read"] });
  const r = await client.callTool({ name: "freeitsm_list_endpoints", arguments: { section: "Tickets", include_unavailable: true } });
  assert.match(textOf(r), /tickets\.create/);
});

test("a bad key stops startup with a clear message", async () => {
  stubFreeItsm({});
  await assert.rejects(bootstrap({ FREEITSM_URL: "http://freeitsm.test", FREEITSM_API_KEY: "wrong" }), /rejected the API key/);
});

// ---- Hardening (pre-publication review) ----

test("dot segments cannot reach a different endpoint than the one checked", async () => {
  const { client } = await connect({ problem_links: ["delete"], tickets: ["read"] });
  const before = seen.length;
  for (const path of ["/problems/../tickets/5", "/problems/%2e%2e/tickets/5", "/tickets/1/..", "/tickets\\1"]) {
    const r = await client.callTool({ name: "freeitsm_api_write", arguments: { method: "DELETE", path } });
    assert.equal(r.isError, true, `${path} should be refused`);
    assert.match(textOf(r), /not a plain API path/);
  }
  assert.equal(seen.length, before, "nothing may be sent");
});

test("the API root and the reserved ?path= parameter are not callable", async () => {
  const { client } = await connect({ tickets: ["read"] });
  const before = seen.length;
  const root = await client.callTool({ name: "freeitsm_api_get", arguments: { path: "/", query: { path: "/users" } } });
  assert.equal(root.isError, true);
  const smuggled = await client.callTool({ name: "freeitsm_api_get", arguments: { path: "/tickets", query: { path: "/users" } } });
  assert.equal(smuggled.isError, true);
  assert.match(textOf(smuggled), /not allowed/);
  const inline = await client.callTool({ name: "freeitsm_api_get", arguments: { path: "/tickets?path=/users" } });
  assert.equal(inline.isError, true);
  assert.equal(seen.length, before, "nothing may be sent");
});

test("a sub-path install URL and inline queries are handled", async () => {
  const { client } = await connect({ tickets: ["read"] });
  const r = await client.callTool({ name: "freeitsm_api_get", arguments: { path: "https://other.example/itsm/api/v1/tickets?q=a&q=b#x" } });
  assert.ok(!r.isError, textOf(r));
  assert.equal(seen.at(-1)!.path, "/tickets");
  assert.equal(seen.at(-1)!.search, "?q=a&q=b");
});

test("endpoints with an unknown permission are unavailable (fail closed)", async () => {
  // An install before 5.4 (no x-permission), spec.json missing, and an OpenAPI 403 text that names no permission
  const doc = JSON.parse(OPENAPI);
  for (const ops of Object.values(doc.paths) as Record<string, Record<string, unknown>>[]) {
    for (const op of Object.values(ops)) if (op && typeof op === "object") delete op["x-permission"], delete op["x-permissions-also"];
  }
  doc.paths["/tickets"].get.responses["403"].description = "Forbidden.";
  globalThis.fetch = (async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname.replace(/^\/api\/v1/, "");
    if (path === "/openapi.json") return json(doc);
    if (path === "/spec.json") return new Response("nope", { status: 404 });
    return json({ data: { ok: true, key: { name: "k", acts_as: "a", permissions: { tickets: ["read"] }, companies: null, expires_at: null } } });
  }) as typeof fetch;
  const deps = await bootstrap({ FREEITSM_URL: "http://freeitsm.test", FREEITSM_API_KEY: "fitsm_test" });
  const list = deps.catalogue.find("GET", "/tickets")!;
  assert.equal(list.permission, undefined);
  assert.equal(deps.access.allows(list), false);
  assert.equal(deps.access.allows(deps.catalogue.find("GET", "/tickets/{id}")), true, "the 403 text still gives other permissions");
  assert.ok(deps.catalogue.warnings.some((w) => /spec\.json/.test(w)));
  assert.ok(deps.catalogue.warnings.some((w) => /no known permission/.test(w)));
});

test("an endpoint that needs a second permission is unavailable without it", async () => {
  const content = "/projects/{id}/documents/{document_id}/content";
  const without = await connect({ projects: ["read"] });
  const ep = without.deps.catalogue.find("GET", content)!;
  assert.deepEqual(ep.extraPermissions, ["documents.download"]);
  const before = seen.length;
  const r = await without.client.callTool({ name: "freeitsm_api_get", arguments: { path: "/projects/4/documents/7/content" } });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /documents\.download/);
  assert.equal(seen.length, before, "a call FreeITSM would refuse is not sent");
  const withIt = await connect({ projects: ["read"], documents: ["download"] });
  assert.equal(withIt.deps.access.allows(withIt.deps.catalogue.find("GET", content)), true);
});

test("x-permission and x-permissions-also (FreeITSM 5.4+) are used first", async () => {
  // No spec.json and no usable 403 text: the permission comes from x-permission alone.
  const doc = JSON.parse(OPENAPI);
  doc.paths["/tickets"].get.responses["403"].description = "Forbidden.";
  doc.paths["/tickets"].get["x-permission"] = "tickets.read";
  doc.paths["/accounts/sync"].post["x-permission"] = "accounts.update";
  doc.paths["/accounts/sync"].post["x-permissions-also"] = ["accounts.create", "not a permission"];
  const key = (permissions: Record<string, string[]>) => async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname.replace(/^\/api\/v1/, "");
    if (path === "/openapi.json") return json(doc);
    if (path === "/spec.json") return new Response("nope", { status: 404 });
    return json({ data: { ok: true, key: { name: "k", acts_as: "a", permissions, companies: null, expires_at: null } } });
  };
  globalThis.fetch = key({ tickets: ["read"], accounts: ["update"] }) as typeof fetch;
  const deps = await bootstrap({ FREEITSM_URL: "http://freeitsm.test", FREEITSM_API_KEY: "fitsm_test" });
  assert.equal(deps.catalogue.find("GET", "/tickets")!.permission, "tickets.read");
  assert.equal(deps.access.allows(deps.catalogue.find("GET", "/tickets")), true);
  const sync = deps.catalogue.find("POST", "/accounts/sync")!;
  assert.deepEqual(sync.extraPermissions, ["accounts.create"]);
  assert.match((deps.access.check(sync) as { reason: string }).reason, /accounts\.create/);
  globalThis.fetch = key({ accounts: ["update", "create"] }) as typeof fetch;
  const full = await bootstrap({ FREEITSM_URL: "http://freeitsm.test", FREEITSM_API_KEY: "fitsm_test" });
  assert.equal(full.access.allows(full.catalogue.find("POST", "/accounts/sync")), true);
});

test("project documents: a link goes as JSON, a file as multipart", async () => {
  const { client, names } = await connect({ projects: ["read", "update"] });
  assert.ok(names.includes("freeitsm_add_project_document"));
  assert.ok(names.includes("freeitsm_api_write"), "JSON is allowed on an endpoint that also takes files");
  const add = (args: Record<string, unknown>) => client.callTool({ name: "freeitsm_add_project_document", arguments: { project_id: 4, ...args } });
  await add({ external_url: "https://example.com/zz.pdf", title: "ZZ design" });
  assert.deepEqual(seen.at(-1), {
    method: "POST",
    path: "/projects/4/documents",
    search: "",
    body: { external_url: "https://example.com/zz.pdf", title: "ZZ design" },
  });
  await add({ content_base64: Buffer.from("zz").toString("base64"), filename: "zz.txt" });
  assert.equal(seen.at(-1)!.body, "<form>");
  const before = seen.length;
  assert.match(textOf(await add({ external_url: "https://example.com/a", content_base64: "eno=", filename: "a" })), /not both/);
  assert.match(textOf(await add({})), /Give a file/);
  assert.equal(seen.length, before);
});

test("knowledge documents: a link goes as JSON, a file as multipart with text fields", async () => {
  const none = await connect({ knowledge: ["read"] });
  assert.ok(!none.names.includes("freeitsm_add_knowledge_document"));
  const { client, names } = await connect({ knowledge: ["read"], knowledge_documents: ["create"] });
  assert.ok(names.includes("freeitsm_add_knowledge_document"));
  const add = (args: Record<string, unknown>) => client.callTool({ name: "freeitsm_add_knowledge_document", arguments: { article_id: 5, ...args } });
  await add({ external_url: "https://example.com/zz.pdf", show_in_help_centre: true });
  assert.deepEqual(seen.at(-1), {
    method: "POST",
    path: "/knowledge/articles/5/documents",
    search: "",
    body: { external_url: "https://example.com/zz.pdf", show_in_help_centre: true },
  });
  await add({ content_base64: Buffer.from("zz").toString("base64"), filename: "zz.txt", title: "ZZ guide", show_in_help_centre: false });
  assert.equal(seen.at(-1)!.body, "<form>");
  assert.deepEqual(seen.at(-1)!.form, { file: "zz.txt", title: "ZZ guide", show_in_help_centre: "false" });
  const before = seen.length;
  assert.match(textOf(await add({ external_url: "https://example.com/a", content_base64: "eno=", filename: "a" })), /not both/);
  assert.match(textOf(await add({})), /Give a file/);
  assert.equal(seen.length, before);
});

test("knowledge documents: a large file goes in pieces, then by upload_id", async () => {
  // knowledge_documents.create alone is enough: an upload needs only its purpose's permission.
  const { client } = await connect({ knowledge_documents: ["create"] }, { FREEITSM_UPLOAD_MAX_MB: "5" });
  const big = Buffer.alloc(Math.round(2.5 * PIECE), 7);
  const add = (article_id: number) =>
    client.callTool({ name: "freeitsm_add_knowledge_document", arguments: { article_id, content_base64: big.toString("base64"), filename: "zz.pdf", title: "ZZ" } });
  const r = await add(5);
  assert.equal(r.isError, undefined, textOf(r));
  const { createHash } = await import("node:crypto");
  assert.deepEqual(
    seen.filter((s) => s.path !== "/ping").map((s) => [s.method, s.path + s.search, s.body]),
    [
      ["POST", "/uploads", { purpose: "knowledge_document", filename: "zz.pdf", size: big.length, sha256: createHash("sha256").update(big).digest("hex") }],
      ["PUT", "/uploads/u_00000000000000000000000000000000?offset=0", `<${PIECE} bytes>`], // rate-limited, sent again
      ["PUT", "/uploads/u_00000000000000000000000000000000?offset=0", `<${PIECE} bytes>`],
      ["PUT", `/uploads/u_00000000000000000000000000000000?offset=${PIECE}`, `<${PIECE} bytes>`],
      ["PUT", `/uploads/u_00000000000000000000000000000000?offset=${2 * PIECE}`, `<${big.length - 2 * PIECE} bytes>`],
      ["POST", "/knowledge/articles/5/documents", { upload_id: "u_00000000000000000000000000000000", title: "ZZ" }],
      ["DELETE", "/uploads/u_00000000000000000000000000000000", undefined], // never left behind
    ],
  );

  // A refused hand-over discards the upload too.
  seen = [];
  assert.match(textOf(await add(6)), /HTTP 409/);
  assert.deepEqual(seen.at(-1), { method: "DELETE", path: "/uploads/u_00000000000000000000000000000001", search: "", body: undefined });
});

test("upload-only endpoints are still refused by api_write", async () => {
  const { client } = await connect({ change_attachments: ["create"], ticket_notes: ["create"] });
  const r = await client.callTool({ name: "freeitsm_api_write", arguments: { method: "POST", path: "/changes/3/attachments", body: {} } });
  assert.match(textOf(r), /multipart file upload/);
});

test("uploads in pieces (5.12+): no permission of their own, raw-byte PUT refused by api_write", async () => {
  const { deps, client } = await connect({ knowledge_images: ["create"], knowledge_documents: ["create"] });
  const start = deps.catalogue.find("POST", "/uploads")!;
  assert.equal(start.permission, null, "the handler checks its purpose's permission itself");
  assert.deepEqual([...start.extraPermissions].sort(), ["knowledge_documents.create", "knowledge_images.create"]);
  assert.equal(deps.access.check(start).ok, true);
  // Fail closed: one of the two purpose permissions is not enough to be offered the route.
  const partial = await connect({ knowledge_images: ["create"] });
  assert.equal(partial.deps.access.check(partial.deps.catalogue.find("POST", "/uploads")!).ok, false);

  const put = deps.catalogue.find("PUT", "/uploads/u_0123")!;
  assert.equal(put.json, false);
  const before = seen.length;
  const r = await client.callTool({ name: "freeitsm_api_write", arguments: { method: "PUT", path: "/uploads/u_0123", body: {} } });
  assert.match(textOf(r), /raw application\/octet-stream body/);
  assert.equal(seen.length, before, "nothing sent");
});

test("get_ticket (FreeITSM 6.4+) gets the ticket and its readable parts in one request", async () => {
  const { client } = await connect({ tickets: ["read"], ticket_participants: ["read"], ticket_notes: ["read"], ticket_sla: ["read"] });
  seen = [];
  const r = await client.callTool({ name: "freeitsm_get_ticket", arguments: { id: 1, include: ["participants", "notes", "sla", "audit"] } });
  assert.ok(!r.isError, textOf(r));
  assert.equal(seen.length, 1, "one request");
  assert.equal(seen[0].path, "/tickets/1");
  assert.equal(new URLSearchParams(seen[0].search).get("include"), "participants,notes,sla", "audit is not readable: not asked for");
  const out = JSON.parse(textOf(r).split("\n\n")[0]);
  assert.deepEqual(out.participants, [{ part: "participants" }], "a part reads as its own endpoint's data");
  assert.deepEqual(out.notes, [{ part: "notes" }]);
  assert.equal(out.sla, "unavailable: That part could not be read.");
  assert.match(out.audit, /^unavailable: this key may not read it/);
  assert.equal(out.ticket.included, undefined, "the parts are not repeated inside the ticket");
  assert.equal(out.ticket.subject, "ZZ printer");
});

test("get_ticket on an install without include= asks for each readable part separately", async () => {
  openapi = withoutParams("/tickets/{id}", ["include"]);
  const { client } = await connect({ tickets: ["read"], ticket_participants: ["read"] });
  seen = [];
  const r = await client.callTool({ name: "freeitsm_get_ticket", arguments: { id: 1, include: ["participants", "audit"] } });
  assert.ok(!r.isError, textOf(r));
  assert.deepEqual(seen.map((s) => s.path + s.search).sort(), ["/tickets/1", "/tickets/1/participants"]);
});

test("local-file uploads: off by default, confined to FREEITSM_UPLOAD_DIR when on", async () => {
  const { mkdtempSync, writeFileSync, mkdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const perms = { change_attachments: ["create"] };

  const off = await connect(perms);
  const schema = (await off.client.listTools()).tools.find((t) => t.name === "freeitsm_upload_change_evidence")!.inputSchema;
  assert.ok(!("file_path" in (schema.properties ?? {})), "no file_path without FREEITSM_UPLOAD_DIR");

  const root = mkdtempSync(join(tmpdir(), "zz-fitsm-"));
  const dir = join(root, "uploads");
  mkdirSync(dir);
  writeFileSync(join(dir, "ok.txt"), "evidence");
  writeFileSync(join(root, "secret.txt"), "secret");
  writeFileSync(join(dir, "big.bin"), Buffer.alloc(2 * 1024 * 1024));

  const on = await connect(perms, { FREEITSM_UPLOAD_DIR: dir, FREEITSM_UPLOAD_MAX_MB: "1" });
  const call = (args: Record<string, unknown>) => on.client.callTool({ name: "freeitsm_upload_change_evidence", arguments: { change_id: 3, ...args } });
  for (const file_path of [join(root, "secret.txt"), "../secret.txt", join(dir, "..", "secret.txt")]) {
    const r = await call({ file_path });
    assert.equal(r.isError, true, `${file_path} must be refused`);
    assert.match(textOf(r), /only files inside/);
  }
  assert.match(textOf(await call({ file_path: "big.bin" })), /upload limit/);
  assert.match(textOf(await call({ content_base64: Buffer.alloc(1100 * 1024).toString("base64"), filename: "x.bin" })), /upload limit/);
  const before = seen.length;
  await call({ file_path: "ok.txt" }); // reaches the (stubbed) API
  assert.equal(seen.length, before + 1);
  assert.deepEqual(seen.at(-1)!.path, "/changes/3/attachments");
});

test("get_change can include the change's impact", async () => {
  const { client } = await connect({ changes: ["read"] });
  const r = await client.callTool({ name: "freeitsm_get_change", arguments: { id: 1, include: ["impact"] } });
  assert.ok(!r.isError, textOf(r));
  assert.ok(seen.some((s) => s.path === "/changes/1/configuration-items"));
  assert.match(textOf(r), /could_affect/);
});

test("task tools follow the key: read tools for tasks.read, write tools only with write permissions", async () => {
  const read = await connect({ tasks: ["read"] });
  assert.ok(read.names.includes("freeitsm_search_tasks"));
  assert.ok(read.names.includes("freeitsm_get_task"));
  for (const name of ["freeitsm_create_task", "freeitsm_update_task", "freeitsm_add_task_comment", "freeitsm_link_tasks"]) {
    assert.ok(!read.names.includes(name), name);
  }
  const full = await connect({ tasks: ["read", "create", "update"], task_comments: ["read", "create"] });
  for (const name of ["freeitsm_create_task", "freeitsm_update_task", "freeitsm_add_task_comment", "freeitsm_link_tasks"]) {
    assert.ok(full.names.includes(name), name);
  }
});

test("get_task fetches the parts the key may read and never requests the others", async () => {
  const { client } = await connect({ tasks: ["read"] });
  const r = await client.callTool({ name: "freeitsm_get_task", arguments: { id: 1, include: ["links", "history"] } });
  assert.ok(!r.isError, textOf(r));
  assert.ok(seen.some((s) => s.path === "/tasks/1/links"));
  assert.ok(!seen.some((s) => s.path === "/tasks/1/history"), "task_history.read missing: not requested");
  assert.match(textOf(r), /"history": "unavailable/);
});

test("search_tasks passes filters; update_task sends only what changes, null clears", async () => {
  const { client } = await connect({ tasks: ["read", "update"] });
  await client.callTool({ name: "freeitsm_search_tasks", arguments: { overdue: true, state: "open", ticket_id: 7 } });
  assert.equal(seen.at(-1)!.path, "/tasks");
  assert.match(seen.at(-1)!.search, /overdue=true/);
  assert.match(seen.at(-1)!.search, /ticket_id=7/);

  const before = seen.length;
  const empty = await client.callTool({ name: "freeitsm_update_task", arguments: { id: 1 } });
  assert.match(textOf(empty), /Nothing to change/);
  assert.equal(seen.length, before, "nothing sent");

  await client.callTool({ name: "freeitsm_update_task", arguments: { id: 1, status: "Done", due_date: null } });
  assert.deepEqual(seen.at(-1), { method: "PATCH", path: "/tasks/1", search: "", body: { status: "Done", due_date: null } });
});

test("create_task, add_task_comment and link_tasks send the documented bodies", async () => {
  const { client } = await connect({ tasks: ["read", "create", "update"], task_comments: ["create"] });
  await client.callTool({ name: "freeitsm_create_task", arguments: { title: "ZZ renew cert", due_date: "2026-12-20", tags: ["Security"] } });
  assert.deepEqual(seen.at(-1)!.body, { title: "ZZ renew cert", due_date: "2026-12-20", tags: ["Security"] });
  const bad = await client.callTool({ name: "freeitsm_create_task", arguments: { title: "ZZ", due_date: "20 Dec" } });
  assert.ok(bad.isError, "a date that is not YYYY-MM-DD is refused");
  await client.callTool({ name: "freeitsm_add_task_comment", arguments: { id: 1, text: "ZZ note" } });
  assert.deepEqual(seen.at(-1), { method: "POST", path: "/tasks/1/comments", search: "", body: { text: "ZZ note" } });
  await client.callTool({ name: "freeitsm_link_tasks", arguments: { id: 1, kind: "waits_for", task_id: 2 } });
  assert.deepEqual(seen.at(-1), { method: "POST", path: "/tasks/1/links", search: "", body: { task_id: 2, kind: "waits_for" } });
});

// ---- Global Search (FreeITSM 6.2+) ----

test("search: offered only when Global Search is switched on and the key reads a kind of record it covers", async () => {
  // Switched off: the API index does not list GET /search, so no tool (and no counted 404 later).
  const off = await connect({ tickets: ["read"] });
  assert.ok(!off.names.includes("freeitsm_search"));
  assert.ok(seen.some((s) => s.path === "/"), "the API index is asked once at startup");
  assert.ok(!seen.some((s) => s.path === "/search"));

  searchSwitchedOn = true;
  const on = await connect({ tickets: ["read"] });
  assert.ok(on.names.includes("freeitsm_search"));

  // A key that reads none of the covered records would get 403s: no tool, and the index is not even asked.
  seen = [];
  const none = await connect({ assets: ["read"] });
  assert.ok(!none.names.includes("freeitsm_search"));
  assert.ok(!seen.some((s) => s.path === "/"));
});

test("search: builds FreeITSM's query syntax from the filters, limited to groups the key can read", async () => {
  searchSwitchedOn = true;
  const { client } = await connect({ tickets: ["read"], knowledge: ["read"] });
  const tool = (await client.listTools()).tools.find((t) => t.name === "freeitsm_search")!;
  assert.match(tool.description ?? "", /tickets, knowledge/);
  assert.doesNotMatch(tool.description ?? "", /changes/, "only the groups this key can read are offered");

  const grouped = await client.callTool({ name: "freeitsm_search", arguments: { query: 'printer -toner "paper jam"' } });
  assert.ok(!grouped.isError, textOf(grouped));
  assert.equal(new URL(`http://x${seen.at(-1)!.search}`).searchParams.get("q"), 'printer -toner "paper jam"');
  assert.match(textOf(grouped), /ZZ printer jammed/);

  const flat = await client.callTool({
    name: "freeitsm_search",
    arguments: { query: "printer", in: ["tickets"], after: "2026-01-01", before: "2026-12-31", company: "Acme Ltd", limit: 20 },
  });
  assert.ok(!flat.isError, textOf(flat));
  const params = new URL(`http://x${seen.at(-1)!.search}`).searchParams;
  assert.equal(params.get("q"), 'in:tickets after:2026-01-01 before:2026-12-31 company:"Acme Ltd" printer', "filters first: words cannot swallow them");
  assert.equal(params.get("limit"), "20");
  assert.match(textOf(flat), /offset=20/, "says how to get the next page");

  const unreadable = await client.callTool({ name: "freeitsm_search", arguments: { query: "printer", in: ["changes"] } });
  assert.equal(unreadable.isError, true, "a group the key cannot read is refused by the schema");
  const before = seen.length;
  const quoted = await client.callTool({ name: "freeitsm_search", arguments: { query: "printer", company: 'Acme "Ltd"' } });
  assert.equal(quoted.isError, true, "a company name with a double quote cannot be written in the query");
  const paged = await client.callTool({ name: "freeitsm_search", arguments: { query: "printer", offset: 20 } });
  assert.match(textOf(paged), /exactly one/, "paging without exactly one group is explained, not sent");
  assert.equal(seen.length, before, "nothing sent");
});

test("search: sort (FreeITSM 6.3+) is offered only when the install documents it", async () => {
  searchSwitchedOn = true;
  const { client } = await connect({ tickets: ["read"] });
  const tool = (await client.listTools()).tools.find((t) => t.name === "freeitsm_search")!;
  assert.ok("sort" in (tool.inputSchema.properties ?? {}));
  assert.match(tool.description ?? "", /counts/);
  await client.callTool({ name: "freeitsm_search", arguments: { query: "printer", sort: "newest" } });
  assert.equal(new URLSearchParams(seen.at(-1)!.search).get("sort"), "newest");
  await client.callTool({ name: "freeitsm_search", arguments: { query: "printer" } });
  assert.equal(new URLSearchParams(seen.at(-1)!.search).get("sort"), null, "not sent unless chosen");

  openapi = withoutParams("/search", ["sort"]);
  const older = await connect({ tickets: ["read"] });
  const oldTool = (await older.client.listTools()).tools.find((t) => t.name === "freeitsm_search")!;
  assert.ok(!("sort" in (oldTool.inputSchema.properties ?? {})));
  assert.doesNotMatch(oldTool.description ?? "", /counts|newest/);
  const r = await older.client.callTool({ name: "freeitsm_search", arguments: { query: "printer", sort: "newest" } });
  assert.equal(r.isError, true, "the strict schema refuses it");
});

test("search: keywords typed into query are explained, not sent; quoted ones are words", async () => {
  searchSwitchedOn = true;
  const { client } = await connect({ tickets: ["read"], tasks: ["read"] });
  const before = seen.length;
  for (const query of ["printer in:tickets", "x company:\"Acme Ltd\"", "\"paper jam after:2026-01-01"]) {
    const r = await client.callTool({ name: "freeitsm_search", arguments: { query } });
    assert.match(textOf(r), /use the in, after, before and company fields/, query);
  }
  const long = await client.callTool({ name: "freeitsm_search", arguments: { query: "word ".repeat(199), company: "Acme Ltd" } });
  assert.match(textOf(long), /at most 1000/);
  const badDate = await client.callTool({ name: "freeitsm_search", arguments: { query: "printer", after: "2026-02-30" } });
  assert.equal(badDate.isError, true, "an impossible date is refused, not silently dropped by FreeITSM");
  assert.equal(seen.length, before, "nothing sent");

  await client.callTool({ name: "freeitsm_search", arguments: { query: '"in:tasks" printer' } });
  assert.equal(new URL(`http://x${seen.at(-1)!.search}`).searchParams.get("q"), '"in:tasks" printer', "a quoted keyword is text");
});

test("search: a flat page too large to show is trimmed to whole records, resuming after the last one shown", async () => {
  searchSwitchedOn = true;
  const { client } = await connect({ tickets: ["read"] });
  const r = await client.callTool({ name: "freeitsm_search", arguments: { query: "zzbig", in: ["tickets"], limit: 60, offset: 40 } });
  const out = textOf(r);
  const shown = [...out.matchAll(/"id": (\d+)/g)].map((m) => Number(m[1]));
  assert.ok(shown.length > 0 && shown.length < 60, `trimmed (${shown.length} shown)`);
  assert.equal(shown[0], 41);
  assert.match(out, new RegExp(`offset=${40 + shown.length}\\b`), "the next call starts at the first record left out");
  assert.match(out, new RegExp(`"next_offset": ${40 + shown.length}\\b`), "the shown next_offset agrees");
  assert.doesNotMatch(out, /offset=100|"next_offset": 100/);
  assert.ok(out.length < 30_000);
});

test("search: FreeITSM's notices are explained", async () => {
  searchSwitchedOn = true;
  const { client } = await connect({ tickets: ["read"] });
  const r = await client.callTool({ name: "freeitsm_search", arguments: { query: "printer", company: "Nope" } });
  assert.match(textOf(r), /No company named "Nope"/);
});
