import { readFile, mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { makeApi } from "./api.mjs";

const root = dirname(fileURLToPath(import.meta.url));
const types = Object.freeze({
  "index.html": "text/html; charset=utf-8",
  "about.html": "text/html; charset=utf-8",
  "api.html": "text/html; charset=utf-8",
  "privacy.html": "text/html; charset=utf-8",
  "style.css": "text/css; charset=utf-8",
  "client.js": "text/javascript; charset=utf-8",
  "app.js": "text/javascript; charset=utf-8",
  "appearance.js": "text/javascript; charset=utf-8",
  "api-docs.js": "text/javascript; charset=utf-8",
  "demo.json": "application/json; charset=utf-8",
  "openapi.json": "application/json; charset=utf-8",
  "config.js": "text/javascript; charset=utf-8",
  "manifest.webmanifest": "application/manifest+json",
  "favicon.png": "image/png"
});

async function migrate(db) {
  const journal = JSON.parse(await readFile(join(root, "drizzle", "meta", "_journal.json"), "utf8"));
  db.exec("CREATE TABLE IF NOT EXISTS applied_migrations (tag TEXT PRIMARY KEY)");
  const applied = db.prepare("SELECT tag FROM applied_migrations WHERE tag = ?");
  const record = db.prepare("INSERT INTO applied_migrations VALUES (?)");
  for (const { tag } of journal.entries) {
    const sql = await readFile(join(root, "drizzle", tag + ".sql"), "utf8");
    db.exec("BEGIN IMMEDIATE");
    try {
      if (!applied.get(tag)) {
        db.exec(sql);
        record.run(tag);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}

function sqliteAdapter(db) {
  return {
    prepare(sql) {
      const stmt = db.prepare(sql);
      return {
        bind(...args) {
          const values = () => ({ results: stmt.all(...args), success: true });
          return { first: () => stmt.get(...args) ?? null, all: values, run: () => ({ meta: stmt.run(...args) }) };
        }
      };
    },
    batch(statements) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const results = statements.map(stmt => stmt.all());
        db.exec("COMMIT");
        return results;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }
  };
}

export async function makeChatServer({
  databasePath = join(root, "data", "chat.sqlite"),
  pagesOrigin = "",
  secureCookies = false
} = {}) {
  if (databasePath !== ":memory:") await mkdir(dirname(resolve(databasePath)), { recursive: true });
  const db = new DatabaseSync(databasePath);
  db.function("casefold", { deterministic: true }, value => String(value ?? "").toLowerCase());
  try {
    db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
    await migrate(db);
  } catch (error) {
    db.close();
    throw error;
  }
  const api = makeApi(sqliteAdapter(db), { pagesOrigin, secureCookies });
  const server = createServer(async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    try {
      const protocol = secureCookies ? "https" : "http";
      const url = new URL(req.url, protocol + "://" + (req.headers.host || "localhost"));
      if (url.pathname.startsWith("/api/")) {
        const hasBody = !["GET", "HEAD"].includes(req.method);
        const request = new Request(url, {
          method: req.method,
          headers: req.headers,
          ...(hasBody ? { body: Readable.toWeb(req), duplex: "half" } : {})
        });
        const response = await api(request, { address: req.socket.remoteAddress });
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(Buffer.from(await response.arrayBuffer()));
        return;
      }
      const filename = url.pathname.slice(1) || "index.html";
      if (!Object.hasOwn(types, filename) || !["GET", "HEAD"].includes(req.method)) {
        res.writeHead(404).end();
        return;
      }
      const content = await readFile(join(root, "docs", filename));
      res.writeHead(200, {
        "Content-Type": types[filename],
        "Cache-Control": "no-cache",
        "Content-Security-Policy": "default-src 'self'; connect-src 'self' https:; img-src 'self' data: blob:; media-src 'self' blob:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
      });
      res.end(req.method === "HEAD" ? undefined : content);
    } catch (error) {
      console.error(error);
      res.writeHead(500).end();
    }
  });
  server.once("close", () => db.close());
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const host = process.env.HOST || "127.0.0.1";
  const port = Number(process.env.PORT || 3000);
  const server = await makeChatServer({
    databasePath: process.env.CHAT_DB || undefined,
    pagesOrigin: process.env.PAGES_ORIGIN || "",
    secureCookies: process.env.SECURE_COOKIES === "1"
  });
  server.listen(port, host, () => console.log("linechat: http://" + host + ":" + port));
}
