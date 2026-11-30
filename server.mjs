import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { readFile, mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const passwordKey = promisify(scrypt);
const root = dirname(fileURLToPath(import.meta.url));
const sessionAge = 7 * 24 * 60 * 60;
const assets = new Map([
  ["", ["index.html", "text/html; charset=utf-8"]],
  ["index.html", ["index.html", "text/html; charset=utf-8"]],
  ["style.css", ["style.css", "text/css; charset=utf-8"]],
  ["app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["config.js", ["config.js", "text/javascript; charset=utf-8"]],
  ["demo.json", ["demo.json", "application/json; charset=utf-8"]],
  ["manifest.webmanifest", ["manifest.webmanifest", "application/manifest+json"]],
  ["favicon.png", ["favicon.png", "image/png"]]
]);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(response, status, data, headers = {}) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...headers });
  response.end(JSON.stringify(data));
}

async function bodyOf(request) {
  if (request.headers["content-type"]?.split(";")[0].trim() !== "application/json") {
    throw new HttpError(415, "Ожидается запрос в формате JSON.");
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > 8192) {
      request.resume();
      throw new HttpError(413, "Слишком большой запрос.");
    }
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || Array.isArray(value) || typeof value !== "object") throw Error();
    return value;
  } catch {
    throw new HttpError(400, "Проверьте формат запроса.");
  }
}

const digest = value => createHash("sha256").update(value).digest("hex");
const clean = value => typeof value === "string" ? value.trim() : "";
const publicUser = ({ id, name }) => ({ id, name });
const sessionToken = request => {
  const bearer = request.headers.authorization?.match(/^Bearer ([0-9a-f]{64})$/);
  const cookie = (request.headers.cookie ?? "").match(/(?:^|;\s*)chat_session=([0-9a-f]{64})(?:;|$)/);
  return bearer?.[1] ?? cookie?.[1] ?? "";
};

async function hashPassword(password) {
  const salt = randomBytes(16).toString("hex");
  const key = await passwordKey(password, salt, 64);
  return salt + ":" + key.toString("hex");
}

async function comparePassword(password, hash) {
  const [salt, encoded] = hash?.split(":") ?? ["missing-account", "00".repeat(64)];
  const key = await passwordKey(password, salt, 64);
  return Boolean(hash) && timingSafeEqual(key, Buffer.from(encoded, "hex"));
}

export async function makeChatServer({
  databasePath = join(root, "data", "chat.sqlite"),
  pagesOrigin = "",
  secureCookies = false
} = {}) {
  if (databasePath !== ":memory:") await mkdir(dirname(resolve(databasePath)), { recursive: true });
  const db = new DatabaseSync(databasePath);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
      password_hash TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id),
      token_hash TEXT UNIQUE NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id),
      text TEXT NOT NULL, created_at TEXT NOT NULL
    );
  `);
  const queries = {
    userByEmail: db.prepare("SELECT id, name, password_hash FROM users WHERE email = ?"),
    addUser: db.prepare("INSERT INTO users (email, name, password_hash, created_at) VALUES (?, ?, ?, ?)"),
    sessionUser: db.prepare("SELECT u.id, u.name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?"),
    addSession: db.prepare("INSERT INTO sessions (user_id, token_hash, expires_at) VALUES (?, ?, ?)"),
    deleteSession: db.prepare("DELETE FROM sessions WHERE token_hash = ?"),
    deleteExpired: db.prepare("DELETE FROM sessions WHERE expires_at <= ?"),
    latest: db.prepare(`SELECT * FROM (
      SELECT m.id, m.text, m.created_at AS createdAt, u.id AS authorId, u.name AS author
      FROM messages m JOIN users u ON u.id = m.user_id ORDER BY m.id DESC LIMIT 100
    ) ORDER BY id`),
    after: db.prepare(`SELECT m.id, m.text, m.created_at AS createdAt, u.id AS authorId, u.name AS author
      FROM messages m JOIN users u ON u.id = m.user_id WHERE m.id > ? ORDER BY m.id LIMIT 100`),
    addMessage: db.prepare("INSERT INTO messages (user_id, text, created_at) VALUES (?, ?, ?)")
  };
  const cookie = (token, age) => "chat_session=" + token + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" + age + (secureCookies ? "; Secure" : "");

  function startSession(response, user, crossOrigin, status) {
    const token = randomBytes(32).toString("hex");
    queries.deleteExpired.run(Date.now());
    queries.addSession.run(user.id, digest(token), Date.now() + sessionAge * 1000);
    const data = { user: publicUser(user) };
    if (crossOrigin) {
      json(response, status, { ...data, sessionToken: token });
    } else {
      json(response, status, data, { "Set-Cookie": cookie(token, sessionAge) });
    }
  }

  async function handleApi(request, response, url) {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Vary", "Origin");
    const origin = request.headers.origin;
    const crossOrigin = Boolean(origin && pagesOrigin && origin === pagesOrigin);
    if (crossOrigin) {
      response.setHeader("Access-Control-Allow-Origin", pagesOrigin);
      response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      response.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    }
    const method = request.method;
    const route = url.pathname.replace(/\/$/, "");
    const currentHost = request.headers.host;
    const sameOrigin = origin === "http://" + currentHost || origin === "https://" + currentHost;
    if (origin && !sameOrigin && !crossOrigin && method !== "GET") throw new HttpError(403, "Источник запроса не разрешён.");
    if (method === "OPTIONS" && crossOrigin) {
      response.writeHead(204).end();
      return;
    }
    if (method === "GET" && route === "/api/health") {
      json(response, 200, { status: "ok" });
      return;
    }
    if (method === "POST" && (route === "/api/auth/register" || route === "/api/auth/login")) {
      const body = await bodyOf(request);
      const email = clean(body.email).toLowerCase();
      const password = typeof body.password === "string" ? body.password : "";
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 120 || password.length < 8 || password.length > 128) {
        throw new HttpError(400, "Введите корректную почту и пароль длиной от 8 до 128 символов.");
      }
      if (route.endsWith("register")) {
        const name = clean(body.name);
        if (!name || name.length > 32) throw new HttpError(400, "Введите имя длиной от 1 до 32 символов.");
        const passwordHash = await hashPassword(password);
        if (queries.userByEmail.get(email)) throw new HttpError(409, "Аккаунт с такой почтой уже существует.");
        const result = queries.addUser.run(email, name, passwordHash, new Date().toISOString());
        startSession(response, { id: Number(result.lastInsertRowid), name }, crossOrigin, 201);
      } else {
        const user = queries.userByEmail.get(email);
        if (!await comparePassword(password, user?.password_hash)) throw new HttpError(401, "Почта или пароль не подошли.");
        startSession(response, user, crossOrigin, 200);
      }
      return;
    }
    const token = sessionToken(request);
    if (method === "POST" && route === "/api/auth/logout") {
      if (token) queries.deleteSession.run(digest(token));
      json(response, 200, { ok: true }, { "Set-Cookie": cookie("", 0) });
      return;
    }
    if (!((method === "GET" && route === "/api/auth/me") || (["GET", "POST"].includes(method) && route === "/api/messages"))) {
      throw new HttpError(404, "Маршрут API не найден.");
    }
    const user = token ? queries.sessionUser.get(digest(token), Date.now()) : undefined;
    if (!user) throw new HttpError(401, "Войдите в чат, чтобы продолжить.");
    if (route === "/api/auth/me") {
      json(response, 200, { user: publicUser(user) });
    } else if (method === "GET") {
      const after = url.searchParams.get("after");
      if (after !== null && (!/^\d+$/.test(after) || !Number.isSafeInteger(Number(after)))) {
        throw new HttpError(400, "Неверный идентификатор сообщения.");
      }
      const messages = after === null ? queries.latest.all() : queries.after.all(Number(after));
      json(response, 200, { messages });
    } else {
      const value = await bodyOf(request);
      const message = clean(value.text);
      if (!message || message.length > 500) throw new HttpError(400, "Введите сообщение длиной от 1 до 500 символов.");
      const createdAt = new Date().toISOString();
      const result = queries.addMessage.run(user.id, message, createdAt);
      json(response, 201, { message: { id: Number(result.lastInsertRowid), text: message, createdAt, authorId: user.id, author: user.name } });
    }
  }

  const server = createServer(async (request, response) => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    try {
      const url = new URL(request.url, "http://localhost");
      if (url.pathname.startsWith("/api/")) {
        await handleApi(request, response, url);
        return;
      }
      const asset = assets.get(url.pathname.slice(1));
      if (!asset || !["GET", "HEAD"].includes(request.method)) throw new HttpError(404, "Страница не найдена.");
      const [filename, mime] = asset;
      const content = await readFile(join(root, "docs", filename));
      response.writeHead(200, {
        "Content-Type": mime,
        "Cache-Control": "no-cache",
        "Content-Security-Policy": "default-src 'self'; connect-src 'self' https:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
      });
      response.end(request.method === "HEAD" ? undefined : content);
    } catch (error) {
      if (error instanceof HttpError) {
        json(response, error.status, { error: error.message });
      } else {
        console.error(error);
        json(response, 500, { error: "Сервер временно не может выполнить запрос." });
      }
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
  server.listen(port, host, () => console.log("Линия: http://" + host + ":" + port));
}