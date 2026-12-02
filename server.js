#!/usr/bin/env node
/**
 * Cognito Forms MCP server (stdio).
 *
 * Exposes the Cognito Forms OData feed (read-only, discovery driven) and the
 * Cognito Forms REST API (forms / entries / files) as MCP tools.
 *
 * Configuration (environment variables):
 *   COGNITO_API_KEY       required. API key from Cognito Forms:
 *                         Organization Settings > Integrations > API Keys.
 *   COGNITO_BASE_URL      optional. Default https://www.cognitoforms.com/api
 *   COGNITO_ODATA_PATH    optional. Path of the OData service below the base URL. Default "odata".
 *   COGNITO_ALLOW_WRITES  optional. "true" enables create/update/delete tools and
 *                         non-GET requests via cognito_rest_request. Default off.
 *   COGNITO_MAX_CHARS     optional. Max characters returned per tool call. Default 100000.
 *
 * Everything is logged to stderr; stdout is reserved for the MCP protocol.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const API_KEY = (process.env.COGNITO_API_KEY || "").trim();
const BASE_URL = (process.env.COGNITO_BASE_URL || "https://www.cognitoforms.com/api").replace(/\/+$/, "");
const ODATA_PATH = (process.env.COGNITO_ODATA_PATH || "odata").replace(/^\/+|\/+$/g, "");
const ODATA_URL = `${BASE_URL}/${ODATA_PATH}`;
const ALLOW_WRITES = /^(1|true|yes)$/i.test(process.env.COGNITO_ALLOW_WRITES || "");
const MAX_CHARS = Number(process.env.COGNITO_MAX_CHARS) || 100_000;
const BASE_ORIGIN = new URL(BASE_URL).origin;

const log = (...a) => console.error("[cognito-forms-mcp]", ...a);

// ---------------------------------------------------------------- helpers

class CognitoError extends Error {}

/** Resolve a path or absolute URL; refuse anything outside the configured host. */
function resolveUrl(pathOrUrl, root) {
  const url = /^https?:\/\//i.test(pathOrUrl)
    ? new URL(pathOrUrl)
    : new URL(`${root}/${String(pathOrUrl).replace(/^\/+/, "")}`);
  if (url.origin !== BASE_ORIGIN) {
    throw new CognitoError(`Refusing to call ${url.origin}; only ${BASE_ORIGIN} is allowed.`);
  }
  return url;
}

async function request(url, { method = "GET", body, accept = "application/json" } = {}) {
  if (!API_KEY) throw new CognitoError("COGNITO_API_KEY is not set. Add it to the MCP server's env config.");
  const headers = { Authorization: `Bearer ${API_KEY}`, Accept: accept };
  if (body !== undefined) headers["Content-Type"] = "application/json";

  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    // Back off on rate limiting / transient errors (max 3 retries).
    if ((res.status === 429 || res.status >= 502) && attempt < 3) {
      const retryAfter = Number(res.headers.get("retry-after"));
      const wait = (retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt);
      log(`HTTP ${res.status} on ${method} ${url.pathname}; retrying in ${wait} ms`);
      await new Promise((r) => setTimeout(r, wait));
      continue;
    }
    const contentType = res.headers.get("content-type") || "";
    let data;
    if (contentType.includes("json")) {
      const text = await res.text();
      data = text ? JSON.parse(text) : null;
    } else if (/^(text\/|application\/(xml|atom))/.test(contentType) || contentType === "") {
      data = await res.text();
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      data = { contentType, bytes: buf.length, base64: buf.toString("base64") };
    }
    if (!res.ok) {
      const detail = typeof data === "string" ? data : JSON.stringify(data);
      throw new CognitoError(`HTTP ${res.status} ${res.statusText} for ${method} ${url}\n${detail}`.slice(0, 4000));
    }
    return { status: res.status, data };
  }
}

function truncate(text) {
  if (text.length <= MAX_CHARS) return text;
  return `${text.slice(0, MAX_CHARS)}\n\n…[truncated ${text.length - MAX_CHARS} characters; use $select/$top or a narrower query]`;
}

function ok(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return { content: [{ type: "text", text: truncate(text) }] };
}

function fail(err) {
  log(err?.stack || err);
  return { isError: true, content: [{ type: "text", text: String(err?.message || err) }] };
}

/** Wrap a tool handler with uniform error handling. */
const tool = (fn) => async (args) => {
  try {
    return ok(await fn(args ?? {}));
  } catch (err) {
    return fail(err);
  }
};

function requireWrites() {
  if (!ALLOW_WRITES) {
    throw new CognitoError("Write operations are disabled. Set COGNITO_ALLOW_WRITES=true in the MCP server env to enable them.");
  }
}

const seg = (s) => encodeURIComponent(String(s));

// ---------------------------------------------------------------- server

const server = new McpServer({ name: "cognito-forms", version: "1.0.0" });

// ---- OData ---------------------------------------------------------------

server.registerTool(
  "odata_list_entity_sets",
  {
    title: "List OData entity sets",
    description:
      "Returns the Cognito Forms OData service document: the entity sets (feeds) available to this API key, " +
      "usually one per form/repeating section. Call this first to discover entity set names for odata_query.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  tool(async () => {
    const { data } = await request(resolveUrl("", ODATA_URL));
    if (data && Array.isArray(data.value)) {
      return {
        serviceRoot: ODATA_URL,
        entitySets: data.value.map((v) => ({ name: v.name, url: v.url, kind: v.kind })),
      };
    }
    return data;
  })
);

server.registerTool(
  "odata_get_metadata",
  {
    title: "Get OData $metadata",
    description:
      "Returns the OData CSDL $metadata (XML) describing entity types, fields and navigation properties. " +
      "Pass entityType to return only that type's definition (recommended, the full document can be large). " +
      "Pass listTypes=true to get just the entity type names.",
    inputSchema: {
      entityType: z.string().optional().describe("Entity type name to extract, e.g. 'ContactUs' (case-insensitive)."),
      listTypes: z.boolean().optional().describe("Only list EntityType / ComplexType names."),
    },
    annotations: { readOnlyHint: true },
  },
  tool(async ({ entityType, listTypes }) => {
    const { data: xml } = await request(resolveUrl("$metadata", ODATA_URL), { accept: "application/xml" });
    const text = String(xml);
    if (listTypes) {
      const names = (kind) => [...text.matchAll(new RegExp(`<${kind}\\s+Name="([^"]+)"`, "g"))].map((m) => m[1]);
      const sets = [...text.matchAll(/<EntitySet\s+Name="([^"]+)"\s+EntityType="([^"]+)"/g)].map((m) => ({
        name: m[1],
        entityType: m[2],
      }));
      return { entitySets: sets, entityTypes: names("EntityType"), complexTypes: names("ComplexType") };
    }
    if (entityType) {
      const re = new RegExp(
        `<(EntityType|ComplexType)\\s+Name="${entityType.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"[\\s\\S]*?</\\1>`,
        "i"
      );
      const m = text.match(re);
      if (!m) throw new CognitoError(`Type '${entityType}' not found. Use listTypes=true to see available names.`);
      return m[0];
    }
    return text;
  })
);

server.registerTool(
  "odata_query",
  {
    title: "Query OData feed",
    description:
      "Read entries from the Cognito Forms OData feed using standard OData query options. " +
      "'path' is an entity set name from odata_list_entity_sets (e.g. 'ContactUs'), optionally with a key or " +
      "navigation, e.g. 'ContactUs(12)' or 'ContactUs(12)/Items'. " +
      "Examples: filter \"Status eq 'Submitted'\", filter \"Entry/DateSubmitted ge 2026-01-01T00:00:00Z\", " +
      "orderby \"Entry/DateSubmitted desc\". Follows @odata.nextLink up to maxPages.",
    inputSchema: {
      path: z.string().min(1).describe("Entity set name, optionally with key/navigation."),
      filter: z.string().optional().describe("$filter expression"),
      select: z.string().optional().describe("$select, comma-separated field list"),
      expand: z.string().optional().describe("$expand, comma-separated navigation properties"),
      orderby: z.string().optional().describe("$orderby, e.g. 'Name asc'"),
      top: z.number().int().positive().optional().describe("$top, max rows to return"),
      skip: z.number().int().nonnegative().optional().describe("$skip"),
      count: z.boolean().optional().describe("$count=true to include total count"),
      search: z.string().optional().describe("$search (only if the service supports it)"),
      apply: z.string().optional().describe("$apply aggregation (only if the service supports it)"),
      extraQuery: z.string().optional().describe("Any additional raw query string, e.g. '$format=json'"),
      maxPages: z.number().int().min(1).max(50).optional().describe("Pages to follow via @odata.nextLink (default 1)."),
    },
    annotations: { readOnlyHint: true },
  },
  tool(async (a) => {
    const url = resolveUrl(a.path, ODATA_URL);
    const opts = {
      $filter: a.filter,
      $select: a.select,
      $expand: a.expand,
      $orderby: a.orderby,
      $top: a.top,
      $skip: a.skip,
      $count: a.count ? "true" : undefined,
      $search: a.search,
      $apply: a.apply,
    };
    for (const [k, v] of Object.entries(opts)) if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
    if (a.extraQuery) {
      for (const [k, v] of new URLSearchParams(a.extraQuery.replace(/^\?/, ""))) url.searchParams.set(k, v);
    }

    let { data } = await request(url);
    if (!data || typeof data !== "object" || !Array.isArray(data.value)) return data; // single entity / raw value

    const rows = [...data.value];
    let next = data["@odata.nextLink"];
    let pages = 1;
    const maxPages = a.maxPages ?? 1;
    while (next && pages < maxPages && (a.top === undefined || rows.length < a.top)) {
      ({ data } = await request(resolveUrl(next, ODATA_URL)));
      rows.push(...(data.value || []));
      next = data["@odata.nextLink"];
      pages++;
    }
    return {
      count: data["@odata.count"],
      returned: rows.length,
      pagesFetched: pages,
      nextLink: next || undefined,
      value: a.top ? rows.slice(0, a.top) : rows,
    };
  })
);

server.registerTool(
  "odata_get_next_page",
  {
    title: "Fetch an @odata.nextLink",
    description: "Fetch the next page of a previous odata_query result using its nextLink URL.",
    inputSchema: { nextLink: z.string().url() },
    annotations: { readOnlyHint: true },
  },
  tool(async ({ nextLink }) => (await request(resolveUrl(nextLink, ODATA_URL))).data)
);

// ---- REST API ---------------------------------------------------------------

server.registerTool(
  "cognito_list_forms",
  {
    title: "List forms",
    description: "List the forms in the organization (REST: GET /forms).",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  tool(async () => (await request(resolveUrl("forms", BASE_URL))).data)
);

server.registerTool(
  "cognito_get_form_schema",
  {
    title: "Get form schema",
    description: "Get the JSON schema (fields, types) of a form (REST: GET /forms/{form}/schema).",
    inputSchema: {
      form: z.string().describe("Form id (number) or internal name"),
      includeLinks: z.boolean().optional().describe("Include file/link properties if supported"),
    },
    annotations: { readOnlyHint: true },
  },
  tool(async ({ form, includeLinks }) => {
    const url = resolveUrl(`forms/${seg(form)}/schema`, BASE_URL);
    if (includeLinks) url.searchParams.set("includeLinks", "true");
    return (await request(url)).data;
  })
);

server.registerTool(
  "cognito_get_entry",
  {
    title: "Get entry",
    description: "Get a single form entry (REST: GET /forms/{form}/entries/{id}). For listing/filtering many entries use odata_query.",
    inputSchema: {
      form: z.string().describe("Form id or internal name"),
      entryId: z.string().describe("Entry number/id"),
    },
    annotations: { readOnlyHint: true },
  },
  tool(async ({ form, entryId }) => (await request(resolveUrl(`forms/${seg(form)}/entries/${seg(entryId)}`, BASE_URL))).data)
);

server.registerTool(
  "cognito_get_file",
  {
    title: "Get file",
    description: "Download an uploaded file / generated document by its file id (REST: GET /files/{id}). Binary content is returned base64-encoded.",
    inputSchema: { fileId: z.string() },
    annotations: { readOnlyHint: true },
  },
  tool(async ({ fileId }) => (await request(resolveUrl(`files/${seg(fileId)}`, BASE_URL), { accept: "*/*" })).data)
);

server.registerTool(
  "cognito_create_entry",
  {
    title: "Create entry",
    description: "Create a new entry on a form (REST: POST /forms/{form}/entries). Requires COGNITO_ALLOW_WRITES=true. Field names must match the form schema.",
    inputSchema: {
      form: z.string(),
      entry: z.record(z.string(), z.any()).describe("Entry JSON, field names as in cognito_get_form_schema"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  tool(async ({ form, entry }) => {
    requireWrites();
    return (await request(resolveUrl(`forms/${seg(form)}/entries`, BASE_URL), { method: "POST", body: entry })).data;
  })
);

server.registerTool(
  "cognito_update_entry",
  {
    title: "Update entry",
    description: "Update fields of an existing entry (REST: PATCH /forms/{form}/entries/{id}). Requires COGNITO_ALLOW_WRITES=true.",
    inputSchema: {
      form: z.string(),
      entryId: z.string(),
      changes: z.record(z.string(), z.any()).describe("Only the fields to change"),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  },
  tool(async ({ form, entryId, changes }) => {
    requireWrites();
    return (
      await request(resolveUrl(`forms/${seg(form)}/entries/${seg(entryId)}`, BASE_URL), { method: "PATCH", body: changes })
    ).data;
  })
);

server.registerTool(
  "cognito_delete_entry",
  {
    title: "Delete entry",
    description: "Permanently delete an entry (REST: DELETE /forms/{form}/entries/{id}). Requires COGNITO_ALLOW_WRITES=true.",
    inputSchema: { form: z.string(), entryId: z.string() },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  tool(async ({ form, entryId }) => {
    requireWrites();
    const res = await request(resolveUrl(`forms/${seg(form)}/entries/${seg(entryId)}`, BASE_URL), { method: "DELETE" });
    return res.data ?? { deleted: true, status: res.status };
  })
);

server.registerTool(
  "cognito_rest_request",
  {
    title: "Raw REST request",
    description:
      "Escape hatch: call any Cognito Forms API path relative to COGNITO_BASE_URL (e.g. 'forms/5/entries/3/documents'). " +
      "GET is always allowed; other methods require COGNITO_ALLOW_WRITES=true.",
    inputSchema: {
      method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).default("GET"),
      path: z.string().describe("Path relative to the API base, or a full URL on the same host"),
      query: z.record(z.string(), z.string()).optional(),
      body: z.any().optional(),
    },
  },
  tool(async ({ method = "GET", path, query, body }) => {
    if (method !== "GET") requireWrites();
    const url = resolveUrl(path, BASE_URL);
    for (const [k, v] of Object.entries(query || {})) url.searchParams.set(k, v);
    const res = await request(url, { method, body, accept: "*/*" });
    return { status: res.status, data: res.data };
  })
);

// ---------------------------------------------------------------- start

const transport = new StdioServerTransport();
await server.connect(transport);
log(`ready. base=${BASE_URL} odata=${ODATA_URL} writes=${ALLOW_WRITES ? "enabled" : "disabled"} key=${API_KEY ? "set" : "MISSING"}`);
