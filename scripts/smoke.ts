/**
 * Smoke test against a real FreeITSM: starts the built server over stdio with the
 * settings in .env (or the environment), lists its tools and makes read-only calls.
 * Run: npm run build && npm run smoke
 */
import { strict as assert } from "node:assert";
import { existsSync } from "node:fs";
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";

if (existsSync(".env")) process.loadEnvFile(".env");
const env = Object.fromEntries(
  // NODE_EXTRA_CA_CERTS too, so an install with a private CA works
  Object.entries(process.env).filter(([k]) => k.startsWith("FREEITSM_") || k === "NODE_EXTRA_CA_CERTS"),
) as Record<string, string>;
if (!env.FREEITSM_URL || !env.FREEITSM_API_KEY) {
  console.error("Set FREEITSM_URL and FREEITSM_API_KEY (see .env.example).");
  process.exit(2);
}

const client = new Client({ name: "smoke", version: "1.0.0" });
await client.connect(
  new StdioClientTransport({ command: "node", args: ["dist/index.js"], env: { ...getDefaultEnvironment(), ...env }, stderr: "inherit" }),
);
const textOf = (r: { content?: unknown }) => (r.content as { text?: string }[]).map((c) => c.text ?? "").join("\n");

const { tools } = await client.listTools();
console.error(`tools (${tools.length}): ${tools.map((t) => t.name).join(", ")}`);
for (const t of ["freeitsm_whoami", "freeitsm_list_endpoints", "freeitsm_describe_endpoint", "freeitsm_api_get"]) {
  assert.ok(tools.some((x) => x.name === t), `missing ${t}`);
}

const who = await client.callTool({ name: "freeitsm_whoami", arguments: {} });
assert.ok(!who.isError, textOf(who));
console.error(`whoami ok`);

const sections = await client.callTool({ name: "freeitsm_list_endpoints", arguments: {} });
assert.ok(!sections.isError, textOf(sections));
console.error(textOf(sections).split("\n")[0]);

if (tools.some((t) => t.name === "freeitsm_search_tickets")) {
  const r = await client.callTool({ name: "freeitsm_search_tickets", arguments: { per_page: 3 } });
  assert.ok(!r.isError, textOf(r));
  console.error(`search_tickets ok (${textOf(r).length} chars)`);
}
if (tools.some((t) => t.name === "freeitsm_reference_data")) {
  const r = await client.callTool({ name: "freeitsm_reference_data", arguments: { list: "statuses" } });
  assert.ok(!r.isError, textOf(r));
  console.error("reference_data ok");
}

/** Search with `search`, then open the first record found with `get` and its parts (ids come from the list, never guessed). */
async function searchThenGet(search: string, get: string, include: string[]) {
  if (!tools.some((t) => t.name === search)) return;
  const list = await client.callTool({ name: search, arguments: { per_page: 1 } });
  assert.ok(!list.isError, textOf(list));
  const id = Number(/"id": (\d+)/.exec(textOf(list))?.[1]);
  if (!id || !tools.some((t) => t.name === get)) return console.error(`${search} ok (nothing to open)`);
  const r = await client.callTool({ name: get, arguments: { id, include } });
  assert.ok(!r.isError, textOf(r));
  for (const part of include) assert.match(textOf(r), new RegExp(`"${part}":`), `${get} part ${part}`);
  const unavailable = include.filter((part) => new RegExp(`"${part}": "unavailable`).test(textOf(r)));
  console.error(`${search} + ${get} ${include.join(",")} ok${unavailable.length ? ` (unavailable: ${unavailable.join(",")})` : ""}`);
}
const searchTool = tools.find((t) => t.name === "freeitsm_search");
if (searchTool) {
  const grouped = await client.callTool({ name: "freeitsm_search", arguments: { query: "password" } });
  assert.ok(!grouped.isError, textOf(grouped));
  if (/"reason": "not_ready"/.test(textOf(grouped))) {
    console.error("global search: offered, but FreeITSM's search index is not built yet (System > Search)");
  } else {
    assert.match(textOf(grouped), /"groups":/);
    // The first group this key can search, as the tool offers it.
    const groupEnum = (searchTool.inputSchema.properties?.in as { items?: { enum?: string[] } } | undefined)?.items?.enum;
    const group = groupEnum?.[0];
    assert.ok(group, "freeitsm_search offers no group");
    const flat = await client.callTool({ name: "freeitsm_search", arguments: { query: "password", in: [group], limit: 2 } });
    assert.ok(!flat.isError, textOf(flat));
    assert.match(textOf(flat), /"results":/);
    console.error(`global search ok (${group} total ${/"total": (\d+)/.exec(textOf(flat))?.[1] ?? "?"})`);
    if (searchTool.inputSchema.properties?.sort) {
      const newest = await client.callTool({ name: "freeitsm_search", arguments: { query: "password", in: [group], limit: 2, sort: "newest" } });
      assert.ok(!newest.isError, textOf(newest));
      assert.match(textOf(newest), /"sort": "newest"/);
      assert.match(textOf(newest), /"counts":/);
      console.error("global search sort=newest ok (counts present)");
    }
  }
} else {
  console.error("global search: not offered (switched off, older FreeITSM, or the key reads nothing it covers)");
}
// Every part get_ticket offers (FreeITSM 6.4+ answers them in one request, under included).
const ticketParts = (tools.find((t) => t.name === "freeitsm_get_ticket")?.inputSchema.properties?.include as { items?: { enum?: string[] } } | undefined)
  ?.items?.enum;
if (ticketParts) await searchThenGet("freeitsm_search_tickets", "freeitsm_get_ticket", ticketParts);
await searchThenGet("freeitsm_search_changes", "freeitsm_get_change", ["impact"]);
await searchThenGet("freeitsm_search_tasks", "freeitsm_get_task", ["links", "history", "forms", "checklists"]);

const bad = await client.callTool({ name: "freeitsm_api_get", arguments: { path: "/no-such-thing" } });
assert.equal(bad.isError, true, "an unknown path must be a tool error");

await client.close();
console.error("Smoke test passed");
