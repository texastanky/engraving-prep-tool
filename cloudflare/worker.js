// Cloudflare Worker that reproduces the Vercel deployment of this app:
// the static Vite build (dist/) plus the Node-style handlers in api/*.js,
// run unchanged through a small Vercel-compatible req/res adapter.
import licensePublicPem from "../server/license-public.pem";

const ROUTES = {
  "/api/auth": () => import("../api/auth.js"),
  "/api/license": () => import("../api/license.js"),
  "/api/presets": () => import("../api/presets.js"),
  "/api/assistant": () => import("../api/assistant.js"),
  "/api/ai-compose": () => import("../api/ai-compose.js"),
};

// The rewrites and headers from vercel.json.
const LEGAL_PAGES = { "/terms": "/terms.html", "/privacy": "/privacy.html", "/refunds": "/refunds.html" };

let fsReady = false;
async function prepareRuntime(env) {
  // Server modules read their settings from process.env when first imported.
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") process.env[key] = value;
  }
  process.env.NODE_ENV ||= "production";
  // Writable stores live in /tmp (ephemeral, like Vercel's function storage).
  process.env.AUTH_USER_FILE ||= "/tmp/data/auth-users.json";
  process.env.LICENSE_STORE_FILE ||= "/tmp/data/licensing.json";
  process.env.PRESET_STORE_FILE ||= "/tmp/data/parts-presets.json";
  // licensing.js loads the public key from a file path.
  process.env.LICENSE_PUBLIC_KEY_FILE = "/tmp/license-public.pem";
  const fs = await import("node:fs/promises");
  await fs.mkdir("/tmp", { recursive: true }).catch(() => {});
  await fs.writeFile("/tmp/license-public.pem", licensePublicPem);
  fsReady = true;
}

async function readBody(request) {
  if (request.method === "GET" || request.method === "HEAD") return undefined;
  const text = await request.text();
  if (!text) return undefined;
  const type = request.headers.get("content-type") || "";
  if (type.includes("application/json")) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  if (type.includes("application/x-www-form-urlencoded")) {
    return Object.fromEntries(new URLSearchParams(text));
  }
  return text;
}

async function runHandler(handler, request, url) {
  const req = {
    method: request.method,
    url: url.pathname + url.search,
    headers: Object.fromEntries([...request.headers].map(([k, v]) => [k.toLowerCase(), v])),
    query: Object.fromEntries(url.searchParams),
    body: await readBody(request),
  };

  const headers = new Headers();
  let status = 200;
  let body = null;
  let done;
  const finished = new Promise((resolve) => (done = resolve));

  const res = {
    statusCode: 200,
    status(code) {
      status = code;
      this.statusCode = code;
      return this;
    },
    setHeader(name, value) {
      if (Array.isArray(value)) {
        headers.delete(name);
        value.forEach((v) => headers.append(name, v));
      } else {
        headers.set(name, String(value));
      }
      return this;
    },
    getHeader(name) {
      return headers.get(name);
    },
    json(data) {
      if (!headers.has("content-type")) headers.set("content-type", "application/json; charset=utf-8");
      body = JSON.stringify(data);
      done();
      return this;
    },
    send(data) {
      if (data !== null && typeof data === "object" && !(data instanceof Uint8Array)) return this.json(data);
      body = data ?? null;
      done();
      return this;
    },
    end(data) {
      body = data ?? body;
      done();
      return this;
    },
  };

  await Promise.race([Promise.resolve(handler(req, res)).then(() => done()), finished]);
  await finished;
  return new Response(status === 204 || status === 304 ? null : body, { status, headers });
}

function withHeaders(response, extra) {
  const out = new Response(response.body, response);
  for (const [k, v] of Object.entries(extra)) out.headers.set(k, v);
  return out;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    const route = ROUTES[path];
    if (route) {
      if (!fsReady) await prepareRuntime(env);
      try {
        const mod = await route();
        return await runHandler(mod.default, request, url);
      } catch (error) {
        console.error(path, error);
        return Response.json({ error: "server_error" }, { status: 500 });
      }
    }
    if (path.startsWith("/api/")) {
      return Response.json({ error: "not_found" }, { status: 404 });
    }

    if (path === "/update.json") {
      const res = await env.ASSETS.fetch(request);
      return withHeaders(res, { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" });
    }

    if (LEGAL_PAGES[path]) {
      return env.ASSETS.fetch(new Request(new URL(LEGAL_PAGES[path], url), request));
    }

    let res = await env.ASSETS.fetch(request);
    if (res.status === 404) {
      res = await env.ASSETS.fetch(new Request(new URL("/index.html", url), request));
    }
    if (/^\/([a-z]{2}(-[A-Za-z]{2})?\/)?canvas$/.test(path)) {
      res = withHeaders(res, { "X-Robots-Tag": "noindex" });
    }
    return res;
  },
};
