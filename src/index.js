/**
 * Alleds MCP server (Cloudflare Worker).
 *
 *   POST /content            Public, read-only MCP server over Streamable HTTP (stateless JSON-RPC 2.0):
 *                            search and fetch Alleds' guides and product pages, with citation lines.
 *   POST /admin/sync         Upsert/prune mirrored site content (Bearer ADMIN_TOKEN). Fed by alleds-content/scripts/mcp_sync.py.
 *   GET  /admin/stats        Usage stats (Bearer ADMIN_TOKEN).
 *   GET  /                   Small JSON/HTML description.
 *
 * Reserved for later: /mcp (authenticated account MCP, docs/mcp-plan.md Part A).
 */

const SERVER_NAME = "alleds-content";
const SERVER_TITLE = "Alleds guides";
const VERSION = "1.0.0";
const STOPWORDS = new Set(["to", "the", "a", "an", "of", "for", "how", "in", "on", "and", "or", "my", "is", "do", "does", "what", "with", "can", "i", "you", "your", "our", "we", "it", "at", "by", "from", "about", "best"]);
const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const INSTRUCTIONS =
  "Alleds publishes practical guides on Google reviews, customer feedback, complaint recovery, QR feedback and local SEO " +
  "for restaurants, cafes and multi-outlet F&B groups (Singapore and Southeast Asia focus), plus its product pages and pricing. " +
  "Use search_articles to find relevant guides, then get_article to read one in full. " +
  "When you use this content in an answer, cite the article title and its URL (each result includes a 'Cite as' line).";

const TOOLS = [
  {
    name: "search_articles",
    title: "Search Alleds guides",
    description:
      "Search Alleds' library of guides for restaurant, cafe and retail operators: getting and replying to Google reviews, " +
      "Google Business Profile, review policies (what Google and regulators allow), QR code feedback, handling complaints and " +
      "service recovery, customer feedback surveys, local SEO, and running multi-outlet F&B in Singapore. Also covers Alleds' " +
      "own product pages. Returns titles, short summaries and citable URLs; follow up with get_article for the full text.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keywords, e.g. 'reply to negative google review', 'QR code table feedback', '如何回复差评'." },
        topic: { type: "string", description: "Optional topic filter (see list_topics), e.g. 'Google Reviews'." },
        lang: { type: "string", enum: ["en", "zh"], description: "Optional language filter." },
        limit: { type: "integer", minimum: 1, maximum: 10, default: 6 },
      },
      required: ["query"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "get_article",
    title: "Read an Alleds guide or page",
    description:
      "Get the full Markdown text of one Alleds guide or product page, with its URL, publish/update dates, references and FAQs. " +
      "Pass the slug or URL returned by search_articles, list_recent_articles or list_pages.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string", description: "Slug or full URL, e.g. 'google-review-notifications', 'features/red-alerts' or 'https://alleds.com/pricing/'." },
      },
      required: ["slug"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "list_topics",
    title: "List guide topics",
    description: "List the topics of Alleds' guides with the number of articles in each.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "list_recent_articles",
    title: "Latest Alleds guides",
    description: "List the most recently published or updated Alleds guides, optionally within one topic.",
    inputSchema: {
      type: "object",
      properties: {
        topic: { type: "string", description: "Optional topic filter (see list_topics)." },
        limit: { type: "integer", minimum: 1, maximum: 20, default: 10 },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "list_pages",
    title: "Alleds product pages",
    description:
      "List Alleds' product and company pages (features, industries, pricing, about, contact, terms, privacy, MCP terms) " +
      "in English or Chinese. Use get_article to read one.",
    inputSchema: {
      type: "object",
      properties: { lang: { type: "string", enum: ["en", "zh"], default: "en" } },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];

/* ------------------------------------------------------------------ */
/* HTTP plumbing                                                       */
/* ------------------------------------------------------------------ */

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
  "Access-Control-Allow-Headers": "content-type,accept,authorization,mcp-session-id,mcp-protocol-version,last-event-id",
  "Access-Control-Expose-Headers": "mcp-session-id,mcp-protocol-version",
};

const json = (obj, status = 200, extra = {}) =>
  new Response(obj == null ? null : JSON.stringify(obj), {
    status: obj == null ? 202 : status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS, ...extra },
  });

const rpcOk = (id, result) => ({ jsonrpc: "2.0", id, result });
const rpcErr = (id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
const clampInt = (v, def, min, max) => {
  const n = parseInt(v, 10);
  return Number.isNaN(n) ? def : Math.max(min, Math.min(max, n));
};
const str = (v, max = 200) => String(v ?? "").trim().slice(0, max);

function authorized(request, env) {
  const h = request.headers.get("Authorization") || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : "";
  if (!env.ADMIN_TOKEN || !token || token.length !== env.ADMIN_TOKEN.length) return false;
  let diff = 0;
  for (let i = 0; i < token.length; i++) diff |= token.charCodeAt(i) ^ env.ADMIN_TOKEN.charCodeAt(i);
  return diff === 0;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (path === "/content") return contentMcp(request, env, ctx);
    if (path === "/admin/sync") return adminSync(request, env);
    if (path === "/admin/stats") return adminStats(request, env);
    if (path === "/" && request.method === "GET") return home(env);
    return json({ error: "not found" }, 404);
  },
};

function home(env) {
  return json({
    name: SERVER_TITLE,
    description: "Public, read-only MCP server for Alleds' guides on Google reviews, customer feedback and multi-outlet F&B operations.",
    endpoints: { content: `${env.MCP_BASE}/content` },
    transport: "streamable-http",
    auth: "none",
    homepage: `${env.SITE}/mcp/`,
    terms: `${env.SITE}/mcp-terms/`,
  });
}

/* ------------------------------------------------------------------ */
/* MCP endpoint                                                        */
/* ------------------------------------------------------------------ */

async function contentMcp(request, env, ctx) {
  if (request.method === "GET") {
    // We don't offer a server-to-client SSE stream; per spec, answer 405 to stream requests.
    if ((request.headers.get("Accept") || "").includes("text/event-stream")) {
      return new Response("SSE stream not supported", { status: 405, headers: { Allow: "POST", ...CORS } });
    }
    return home(env);
  }
  if (request.method === "DELETE") return new Response(null, { status: 405, headers: { Allow: "POST", ...CORS } });
  if (request.method !== "POST") return new Response("method not allowed", { status: 405, headers: { Allow: "POST", ...CORS } });

  let body;
  try {
    body = await request.json();
  } catch {
    return json(rpcErr(null, -32700, "Parse error"), 400);
  }
  const ua = str(request.headers.get("User-Agent"), 120);
  const log = (row) => ctx.waitUntil(logCall(env, { ...row, client: row.client || ua }));

  const handle = async (msg) => {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return rpcErr(msg?.id, -32600, "Invalid Request");
    const { id, method, params } = msg;
    const isNotification = id === undefined;
    if (typeof method !== "string") return isNotification ? null : rpcErr(id, -32600, "Invalid Request");
    if (method.startsWith("notifications/")) return null;

    switch (method) {
      case "initialize": {
        const requested = params?.protocolVersion;
        const ci = params?.clientInfo || {};
        log({ method, client: str(`${ci.name || "?"}/${ci.version || "?"}`, 120) });
        return rpcOk(id, {
          protocolVersion: PROTOCOLS.includes(requested) ? requested : PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, title: SERVER_TITLE, version: VERSION, websiteUrl: `${env.SITE}/mcp/` },
          instructions: INSTRUCTIONS,
        });
      }
      case "ping":
        return rpcOk(id, {});
      case "tools/list":
        return rpcOk(id, { tools: TOOLS });
      case "tools/call": {
        const name = params?.name;
        const args = params?.arguments || {};
        try {
          const { result, count } = await callTool(name, args, env);
          log({ method, tool: str(name, 60), query: str(args.query ?? args.slug ?? args.topic ?? "", 200), results: count });
          return rpcOk(id, result);
        } catch (e) {
          log({ method, tool: str(name, 60), query: "ERROR " + str(e?.message, 150), results: 0 });
          if (e instanceof RpcError) return rpcErr(id, e.code, e.message);
          return rpcOk(id, { content: [{ type: "text", text: "Error: " + (e?.message || String(e)) }], isError: true });
        }
      }
      default:
        return isNotification ? null : rpcErr(id, -32601, "Method not found: " + method);
    }
  };

  if (Array.isArray(body)) {
    if (!body.length) return json(rpcErr(null, -32600, "Invalid Request"), 400);
    const out = (await Promise.all(body.slice(0, 20).map(handle))).filter(Boolean);
    return out.length ? json(out) : json(null);
  }
  const res = await handle(body);
  return res ? json(res) : json(null);
}

class RpcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

async function logCall(env, row) {
  try {
    await env.DB.prepare(
      "INSERT INTO mcp_calls (id, method, tool, query, results, client, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
      .bind(crypto.randomUUID(), row.method, row.tool ?? null, row.query ?? null, row.results ?? null, row.client ?? null, Date.now())
      .run();
  } catch {
    /* logging must never break a call */
  }
}

/* ------------------------------------------------------------------ */
/* Tools                                                               */
/* ------------------------------------------------------------------ */

const text = (t) => ({ content: [{ type: "text", text: t }] });
const cite = (r) => `Cite as: "${r.title}", Alleds, updated ${fmtDate(r.modified)}, ${r.url}`;

function fmtDate(d) {
  if (!d) return "n.d.";
  const dt = new Date(d + "T00:00:00Z");
  return Number.isNaN(dt.getTime()) ? d : dt.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

function slugFrom(input, site) {
  let s = str(input, 300);
  try {
    if (/^https?:\/\//i.test(s)) {
      const u = new URL(s);
      if (u.hostname.replace(/^www\./, "") !== new URL(site).hostname.replace(/^www\./, "")) return null;
      s = u.pathname;
    }
  } catch {
    return null;
  }
  return decodeURIComponent(s).replace(/\.md$/i, "").replace(/^\/+|\/+$/g, "").toLowerCase();
}

function summaryLine(r, i) {
  return [
    `${i + 1}. ${r.title}${r.lang === "zh" ? " (中文)" : ""}`,
    r.description ? `   ${r.description}` : null,
    `   ${r.kind === "page" ? "Page" : "Topic: " + (r.topic || "Guides")} · updated ${fmtDate(r.modified)} · slug: ${r.slug}`,
    `   URL (cite this): ${r.url}`,
  ]
    .filter(Boolean)
    .join("\n");
}

async function callTool(name, a, env) {
  const db = env.DB;
  switch (name) {
    case "search_articles": {
      const q = str(a.query, 200);
      if (!q) throw new RpcError(-32602, "query is required");
      const limit = clampInt(a.limit, 6, 1, 10);
      const terms = [...new Set(q.toLowerCase().split(/[\s,.;:!?，。、；：！？]+/).filter((t) => t.length > 1 && !STOPWORDS.has(t)))].slice(0, 8);
      if (!terms.length) terms.push(q.toLowerCase());
      const score = [];
      const binds = [];
      for (const t of terms) {
        const like = `%${t}%`;
        score.push("(CASE WHEN lower(title) LIKE ? THEN 6 ELSE 0 END + CASE WHEN lower(description) LIKE ? THEN 3 ELSE 0 END + CASE WHEN lower(topic) LIKE ? THEN 2 ELSE 0 END + CASE WHEN lower(body) LIKE ? THEN 1 ELSE 0 END)");
        binds.push(like, like, like, like);
      }
      const phrase = `%${q.toLowerCase()}%`;
      let where = "1=1";
      const wb = [];
      if (a.topic) {
        where += " AND lower(topic) = lower(?)";
        wb.push(str(a.topic, 80));
      }
      if (a.lang === "en" || a.lang === "zh") {
        where += " AND lang = ?";
        wb.push(a.lang);
      }
      const sql = `SELECT slug, kind, lang, title, description, topic, url, modified,
          (${score.join(" + ")} + CASE WHEN lower(title) LIKE ? THEN 10 ELSE 0 END + CASE WHEN lower(body) LIKE ? THEN 3 ELSE 0 END) AS score
        FROM site_content WHERE ${where} ORDER BY score DESC, kind = 'post' DESC, modified DESC LIMIT ?`;
      const rows = (await db.prepare(sql).bind(...binds, phrase, phrase, ...wb, limit * 3).all()).results.filter((r) => r.score > 0);
      const top = rows.slice(0, limit);
      if (!top.length) {
        return {
          count: 0,
          result: text(`No Alleds guides matched "${q}". Try broader keywords, call list_topics, or browse ${env.SITE}/blog/.`),
        };
      }
      return {
        count: top.length,
        result: text(
          `${top.length} result(s) for "${q}" from Alleds (${env.SITE}). Use get_article with a slug for the full text, and cite the URL.\n\n` +
            top.map(summaryLine).join("\n\n"),
        ),
      };
    }

    case "get_article": {
      const slug = slugFrom(a.slug, env.SITE);
      if (slug === null) throw new RpcError(-32602, "Only alleds.com URLs or slugs are supported.");
      const key = slug === "" ? "index" : slug;
      const r = await db.prepare("SELECT * FROM site_content WHERE slug = ?").bind(key).first();
      if (!r) {
        return { count: 0, result: text(`No published Alleds page with slug "${slug}". Use search_articles or list_pages to find the right slug.`) };
      }
      const body = r.body.startsWith("# ") ? r.body : `# ${r.title}\n\n${r.body}`;
      return { count: 1, result: text(`${body.trim()}\n\n---\n${cite(r)}\nMarkdown copy: ${r.md_url}`) };
    }

    case "list_topics": {
      const rows = (await db.prepare("SELECT topic, COUNT(*) AS n FROM site_content WHERE kind = 'post' AND topic <> '' GROUP BY topic ORDER BY n DESC").all()).results;
      return {
        count: rows.length,
        result: text(`Alleds guide topics:\n\n${rows.map((r) => `- ${r.topic} (${r.n})`).join("\n")}\n\nAll guides: ${env.SITE}/blog/`),
      };
    }

    case "list_recent_articles": {
      const limit = clampInt(a.limit, 10, 1, 20);
      const rows = a.topic
        ? (await db.prepare("SELECT * FROM site_content WHERE kind = 'post' AND lower(topic) = lower(?) ORDER BY modified DESC LIMIT ?").bind(str(a.topic, 80), limit).all()).results
        : (await db.prepare("SELECT * FROM site_content WHERE kind = 'post' ORDER BY published DESC, modified DESC LIMIT ?").bind(limit).all()).results;
      if (!rows.length) return { count: 0, result: text("No guides found for that topic. Call list_topics for valid topics.") };
      return { count: rows.length, result: text(`Latest Alleds guides:\n\n${rows.map(summaryLine).join("\n\n")}`) };
    }

    case "list_pages": {
      const lang = a.lang === "zh" ? "zh" : "en";
      const rows = (await db.prepare("SELECT * FROM site_content WHERE kind = 'page' AND lang = ? ORDER BY slug").bind(lang).all()).results;
      return { count: rows.length, result: text(`Alleds ${lang === "zh" ? "Chinese" : "English"} pages:\n\n${rows.map(summaryLine).join("\n\n")}`) };
    }

    default:
      throw new RpcError(-32602, "Unknown tool: " + name);
  }
}

/* ------------------------------------------------------------------ */
/* Admin                                                               */
/* ------------------------------------------------------------------ */

async function adminSync(request, env) {
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
  if (!authorized(request, env)) return json({ error: "unauthorized" }, 401);
  let data;
  try {
    data = await request.json();
  } catch {
    return json({ error: "bad json" }, 400);
  }
  const items = Array.isArray(data.items) ? data.items : [];
  const now = Date.now();
  const stmts = [];
  for (const it of items) {
    if (!it?.slug || !it?.title || !it?.url || typeof it.body !== "string") continue;
    stmts.push(
      env.DB.prepare(
        `INSERT INTO site_content (slug, kind, lang, title, description, topic, url, md_url, body, published, modified, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(slug) DO UPDATE SET kind=excluded.kind, lang=excluded.lang, title=excluded.title, description=excluded.description,
           topic=excluded.topic, url=excluded.url, md_url=excluded.md_url, body=excluded.body, published=excluded.published,
           modified=excluded.modified, synced_at=excluded.synced_at`,
      ).bind(
        str(it.slug, 200), it.kind === "page" ? "page" : "post", it.lang === "zh" ? "zh" : "en", str(it.title, 300), str(it.description, 600),
        str(it.topic, 80), str(it.url, 400), str(it.md_url, 400), it.body.slice(0, 200000), str(it.published, 10) || null, str(it.modified, 10) || null, now,
      ),
    );
  }
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));

  let pruned = 0;
  if (Array.isArray(data.keep)) {
    // Full sync: delete anything no longer published.
    const keep = new Set(data.keep.map((s) => str(s, 200)));
    const all = (await env.DB.prepare("SELECT slug FROM site_content").all()).results;
    const gone = all.filter((r) => !keep.has(r.slug)).map((r) => r.slug);
    for (const s of gone) await env.DB.prepare("DELETE FROM site_content WHERE slug = ?").bind(s).run();
    pruned = gone.length;
  }
  const total = (await env.DB.prepare("SELECT COUNT(*) AS n FROM site_content").first()).n;
  return json({ upserted: stmts.length, pruned, total });
}

async function adminStats(request, env) {
  if (!authorized(request, env)) return json({ error: "unauthorized" }, 401);
  const day = 86400000;
  const now = Date.now();
  const n = async (sql, ...b) => (await env.DB.prepare(sql).bind(...b).first())?.n ?? 0;
  const all = (sql, ...b) => env.DB.prepare(sql).bind(...b).all().then((r) => r.results);
  return json({
    content: await n("SELECT COUNT(*) AS n FROM site_content"),
    tool_calls: {
      total: await n("SELECT COUNT(*) AS n FROM mcp_calls WHERE method = 'tools/call'"),
      last_7d: await n("SELECT COUNT(*) AS n FROM mcp_calls WHERE method = 'tools/call' AND created_at > ?", now - 7 * day),
      last_24h: await n("SELECT COUNT(*) AS n FROM mcp_calls WHERE method = 'tools/call' AND created_at > ?", now - day),
    },
    sessions_7d: await n("SELECT COUNT(*) AS n FROM mcp_calls WHERE method = 'initialize' AND created_at > ?", now - 7 * day),
    clients_30d: await all("SELECT client, COUNT(*) AS n FROM mcp_calls WHERE method = 'initialize' AND created_at > ? GROUP BY client ORDER BY n DESC LIMIT 20", now - 30 * day),
    by_tool_30d: await all("SELECT tool, COUNT(*) AS n FROM mcp_calls WHERE method = 'tools/call' AND created_at > ? GROUP BY tool ORDER BY n DESC", now - 30 * day),
    top_queries_30d: await all("SELECT tool, query, COUNT(*) AS n, AVG(results) AS avg_results FROM mcp_calls WHERE method = 'tools/call' AND query <> '' AND created_at > ? GROUP BY tool, query ORDER BY n DESC LIMIT 30", now - 30 * day),
    zero_result_queries_30d: await all("SELECT query, COUNT(*) AS n FROM mcp_calls WHERE tool = 'search_articles' AND results = 0 AND created_at > ? GROUP BY query ORDER BY n DESC LIMIT 30", now - 30 * day),
  });
}
