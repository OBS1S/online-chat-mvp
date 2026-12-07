import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";

const week = 7 * 86400;
const avatarLimit = 72 * 1024;
const requestLimit = 100 * 1024;
const mediaLimit = 8 * 1024 * 1024;
const mediaQuota = 64 * 1024 * 1024;
const fields = "id, name, avatar";
const mediaFields = "m.media_name AS mediaName, m.media_type AS mediaType";
const entryFields = "m.id, m.text, m.created_at AS createdAt, m.updated_at AS updatedAt, u.id AS authorId, u.name AS author, m.forwarded_from AS forwardedFrom, " + mediaFields;
const digest = value => createHash("sha256").update(value).digest("hex");
const random = length => randomBytes(length).toString("hex");
const clean = value => typeof value === "string" ? value.trim() : "";
const homeChat = user => "notes-" + user.id;
const isNotes = chatId => chatId.startsWith("notes-");

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function required(value, max, message) {
  const result = clean(value);
  if (!result || result.length > max) throw new HttpError(400, message);
  return result;
}

const nickname = value => required(value, 32, "Введите ник длиной от 1 до 32 символов.");
const chatTitle = value => required(value, 60, "Введите название длиной от 1 до 60 символов.");
const messageText = value => required(value, 500, "Введите сообщение длиной от 1 до 500 символов.");

async function readJson(request, limit = requestLimit) {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new HttpError(415, "Ожидается запрос в формате JSON.");
  }
  if (Number(request.headers.get("content-length")) > limit) throw new HttpError(413, "Слишком большой запрос.");
  const reader = request.body?.getReader();
  if (!reader) throw new HttpError(400, "Пустой запрос.");
  const decoder = new TextDecoder();
  let length = 0;
  let source = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        void reader.cancel().catch(() => {});
        throw new HttpError(413, "Слишком большой запрос.");
      }
      source += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  try {
    const data = JSON.parse(source + decoder.decode());
    if (!data || typeof data !== "object" || Array.isArray(data)) throw Error();
    return data;
  } catch {
    throw new HttpError(400, "Некорректный JSON.");
  }
}

function validateMedia(input) {
  const { name, type, content } = input ?? {};
  const mediaName = required(name, 180, "Укажите имя файла длиной до 180 символов.");
  if (typeof content !== "string" || content.length > Math.ceil(mediaLimit / 3) * 4) {
    throw new HttpError(413, "Размер вложения должен быть не больше 8 МБ.");
  }
  const bytes = Buffer.from(content, "base64");
  if (!bytes.length || bytes.length > mediaLimit || bytes.toString("base64") !== content) {
    throw new HttpError(400, "Не удалось прочитать файл.");
  }
  const hex = bytes.subarray(0, 12).toString("hex");
  const head = bytes.subarray(0, 12).toString("latin1");
  const valid = {
    "image/jpeg": hex.startsWith("ffd8ff"),
    "image/png": hex.startsWith("89504e470d0a1a0a"),
    "image/gif": /^GIF8[79]a/.test(head),
    "image/webp": head.startsWith("RIFF") && head.endsWith("WEBP"),
    "video/mp4": head.slice(4, 8) === "ftyp",
    "video/webm": hex.startsWith("1a45dfa3")
  };
  if (typeof type !== "string" || !Object.hasOwn(valid, type) || !valid[type]) {
    throw new HttpError(415, "Выберите JPEG, PNG, GIF, WebP, MP4 или WebM.");
  }
  return { mediaName, mediaType: type, bytes };
}

function derive(password, salt, cost) {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, { N: cost, maxmem: 40 * 1024 * 1024 }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

async function hashPassword(password) {
  const salt = random(16);
  const key = await derive(password, salt, 32768);
  return "scrypt:" + salt + ":" + key.toString("hex");
}

async function verifyPassword(password, hash) {
  const modern = hash?.startsWith("scrypt:");
  const [salt, encoded] = hash?.replace(/^scrypt:/, "").split(":") ?? ["missing-account", "00".repeat(64)];
  const key = await derive(password, salt, hash && !modern ? 16384 : 32768);
  return Boolean(hash) && timingSafeEqual(key, Buffer.from(encoded, "hex"));
}

function sessionToken(request) {
  const bearer = request.headers.get("authorization")?.match(/^Bearer ([0-9a-f]{64})$/);
  const cookie = (request.headers.get("cookie") ?? "").match(/(?:^|;\s*)chat_session=([0-9a-f]{64})(?:;|$)/);
  return bearer?.[1] ?? cookie?.[1] ?? "";
}

function validateAvatar(value) {
  if (value === null) return null;
  const fail = () => { throw new HttpError(400, "Выберите JPEG, PNG или WebP размером до 72 КБ."); };
  if (typeof value !== "string" || value.length > Math.ceil(avatarLimit / 3) * 4 + 30) return fail();
  const match = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match || match[2].length % 4) return fail();
  const bytes = atob(match[2]);
  const [, type] = match;
  const correct = type === "jpeg" ? bytes.startsWith("\xff\xd8") && bytes.endsWith("\xff\xd9")
    : type === "png" ? bytes.startsWith("\x89PNG\r\n\x1a\n")
    : bytes.startsWith("RIFF") && bytes.slice(8, 12) === "WEBP";
  if (!correct || bytes.length > avatarLimit) return fail();
  return value;
}

function cursor(value) {
  if (value === null) return null;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new HttpError(400, "Неверный идентификатор сообщения.");
  }
  return Number(value);
}

function queries(db) {
  const stmt = (sql, ...args) => db.prepare(sql).bind(...args);
  return {
    stmt,
    one: (sql, ...args) => stmt(sql, ...args).first(),
    all: async (sql, ...args) => (await stmt(sql, ...args).all()).results,
    run: (sql, ...args) => stmt(sql, ...args).run()
  };
}

export function makeApi(db, { pagesOrigin = "", secureCookies = false } = {}) {
  const { stmt, one, all, run } = queries(db);
  const cookie = (token, age, secure) => "chat_session=" + token + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" + age + (secure ? "; Secure" : "");

  async function throttle(email, address) {
    const time = Date.now();
    const window = time - 600000;
    const keys = [digest("mail:" + email)];
    if (address) keys.push(digest("ip:" + address));
    const results = await db.batch(keys.map(key => stmt(`
      INSERT INTO auth_attempts VALUES (?, ?, 1)
      ON CONFLICT(key) DO UPDATE SET
        attempts = CASE WHEN window_start <= ? THEN 1 ELSE MIN(attempts + 1, 1000) END,
        window_start = CASE WHEN window_start <= ? THEN excluded.window_start ELSE window_start END
      RETURNING attempts`, key, time, window, window)));
    if (results[0].results[0].attempts > 12 || results[1]?.results[0].attempts > 45) {
      throw new HttpError(429, "Слишком много попыток. Попробуйте позже.");
    }
    if (randomBytes(1)[0] < 4) await run("DELETE FROM auth_attempts WHERE window_start <= ?", time - 86400000);
  }

  async function getMe(id) {
    const sql = "SELECT " + fields + ", email, invite_code AS inviteCode, personal_mode AS personalMode FROM users WHERE id = ?";
    let user = await one(sql, id);
    if (!user.inviteCode) {
      await run("UPDATE users SET invite_code = ? WHERE id = ? AND invite_code IS NULL", random(6), id);
      user = await one(sql, id);
    }
    return { ...user, canInvite: !user.personalMode };
  }

  async function startSession(user, reply, crossOrigin, status, secure) {
    await ensureNotes(user);
    const token = random(32);
    const now = Date.now();
    await db.batch([
      stmt("DELETE FROM sessions WHERE expires_at <= ?", now),
      stmt("DELETE FROM auth_attempts WHERE window_start <= ?", now - 86400000),
      stmt("INSERT INTO sessions (user_id, token_hash, expires_at) VALUES (?, ?, ?)", user.id, digest(token), now + week * 1000)
    ]);
    if (crossOrigin) return reply(status, { user, sessionToken: token });
    return reply(status, { user }, { "Set-Cookie": cookie(token, week, secure) });
  }

  async function auth(request, route, reply, crossOrigin, secure, address) {
    const data = await readJson(request);
    const email = clean(data.email).toLowerCase();
    const password = typeof data.password === "string" ? data.password : "";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 120 || password.length < 8 || password.length > 128) {
      throw new HttpError(400, "Введите корректную почту и пароль длиной от 8 до 128 символов.");
    }
    await throttle(email, address);
    if (route === "/api/auth/register") {
      const name = nickname(data.name);
      const hash = await hashPassword(password);
      const account = await one(`
        INSERT INTO users (email, name, password_hash, created_at, personal_mode)
        VALUES (?, ?, ?, ?, 1) ON CONFLICT(email) DO NOTHING RETURNING id`,
        email, name, hash, new Date().toISOString());
      if (!account) throw new HttpError(409, "Аккаунт с такой почтой уже существует.");
      return startSession(await getMe(account.id), reply, crossOrigin, 201, secure);
    }
    const account = await one("SELECT id, password_hash FROM users WHERE email = ?", email);
    if (!await verifyPassword(password, account?.password_hash)) throw new HttpError(401, "Почта или пароль не подошли.");
    return startSession(await getMe(account.id), reply, crossOrigin, 200, secure);
  }

  async function ensureNotes(user) {
    await run(`
      INSERT INTO chats (id, title, owner_id, created_at) VALUES (?, 'Заметки', ?, ?)
      ON CONFLICT(id) DO NOTHING`, homeChat(user), user.id, new Date().toISOString());
  }

  async function requireChat(chatId, user) {
    if ((isNotes(chatId) && chatId !== homeChat(user)) || chatId === "general") {
      throw new HttpError(404, "Чат не найден.");
    }
    const chat = await one(`
      SELECT id, title, owner_id AS ownerId, is_group AS isGroup FROM chats
      WHERE id = ? AND (id = ? OR EXISTS (
        SELECT 1 FROM chat_members WHERE chat_id = chats.id AND user_id = ?
      ))`, chatId, homeChat(user), user.id);
    if (!chat) throw new HttpError(404, "Чат не найден.");
    return chat;
  }

  async function listChats(user) {
    return all(`
      SELECT c.id, c.title, c.owner_id AS ownerId, c.is_group AS isGroup, m.id AS lastId,
        COALESCE(NULLIF(m.text, ''), m.media_name) AS lastText, m.created_at AS lastAt,
        (SELECT COUNT(*) FROM messages WHERE chat_id = c.id AND user_id <> ?
          AND id > COALESCE(r.last_id, 0)) AS unread
      FROM chats c LEFT JOIN messages m ON m.id = (
        SELECT id FROM messages WHERE chat_id = c.id ORDER BY id DESC LIMIT 1
      )
      LEFT JOIN chat_reads r ON r.chat_id = c.id AND r.user_id = ?
      WHERE c.id = ? OR (c.id <> 'general' AND c.id NOT LIKE 'notes-%' AND EXISTS (
        SELECT 1 FROM chat_members WHERE chat_id = c.id AND user_id = ?
      ))
      ORDER BY (c.id = ?) DESC, COALESCE(m.created_at, c.created_at) DESC, c.id`, user.id, user.id, homeChat(user), user.id, homeChat(user));
  }

  async function markRead(request, user) {
    const { chats } = await readJson(request);
    if (!Array.isArray(chats) || chats.length > 200) throw new HttpError(400, "Укажите до 200 чатов.");
    const visible = new Map((await listChats(user)).map(chat => [chat.id, chat.lastId]));
    const writes = chats.flatMap(item => {
      const last = visible.get(item?.id);
      if (!last || !Number.isSafeInteger(item.lastId) || item.lastId < 1) return [];
      return [stmt(`INSERT INTO chat_reads (user_id, chat_id, last_id) VALUES (?, ?, ?)
        ON CONFLICT(user_id, chat_id) DO UPDATE SET last_id = MAX(last_id, excluded.last_id)`,
      user.id, item.id, Math.min(last, item.lastId))];
    });
    if (writes.length) await db.batch(writes);
    return { ok: true };
  }

  async function gallery(url, user) {
    const before = cursor(url.searchParams.get("before")) ?? Number.MAX_SAFE_INTEGER;
    const items = await all(`
      SELECT m.id, m.created_at AS createdAt, c.id AS chatId, c.title, ${mediaFields}
      FROM messages m JOIN chats c ON c.id = m.chat_id
      WHERE m.media_type IS NOT NULL AND m.id < ? AND (c.id = ? OR
        (c.id <> 'general' AND c.id NOT LIKE 'notes-%' AND EXISTS (
          SELECT 1 FROM chat_members WHERE chat_id = c.id AND user_id = ?
        )))
      ORDER BY m.id DESC LIMIT 25`, before, homeChat(user), user.id);
    return { items: items.slice(0, 24), more: items.length > 24 };
  }

  async function createChat(request, userId) {
    const data = await readJson(request);
    const title = chatTitle(data.title);
    const chat = { id: crypto.randomUUID(), title, ownerId: userId, isGroup: data.group === true ? 1 : 0 };
    await db.batch([
      stmt("INSERT INTO chats (id, title, owner_id, created_at, is_group) VALUES (?, ?, ?, ?, ?)",
        chat.id, title, userId, new Date().toISOString(), chat.isGroup),
      stmt("INSERT INTO chat_members VALUES (?, ?)", chat.id, userId)
    ]);
    return chat;
  }

  async function listMembers(chatId) {
    if (isNotes(chatId)) return [];
    return all(`
      SELECT u.id, u.name, u.avatar FROM chat_members cm JOIN users u ON cm.user_id = u.id
      WHERE cm.chat_id = ? ORDER BY u.name COLLATE NOCASE, u.id`, chatId);
  }

  async function addMember(request, chatId) {
    const code = clean((await readJson(request)).code).toLowerCase();
    if (!/^[a-f0-9]{12}$/.test(code)) throw new HttpError(400, "Введите 12 символов кода из профиля участника.");
    const result = await one(`
      INSERT INTO chat_members (chat_id, user_id)
      SELECT ?, id FROM users WHERE invite_code = ?
      ON CONFLICT(chat_id, user_id) DO UPDATE SET user_id = excluded.user_id RETURNING user_id`, chatId, code);
    if (!result) throw new HttpError(404, "Участник с таким кодом не найден.");
    return one("SELECT " + fields + " FROM users WHERE id = ?", result.user_id);
  }

  async function readHistory(url, chatId) {
    const after = cursor(url.searchParams.get("after"));
    const before = cursor(url.searchParams.get("before"));
    if (after !== null && before !== null) throw new HttpError(400, "Укажите только одну границу истории.");
    const from = " FROM messages m JOIN users u ON u.id = m.user_id WHERE m.chat_id = ?";
    const items = after !== null
      ? await all("SELECT " + entryFields + from + " AND m.id > ? ORDER BY m.id LIMIT 101", chatId, after)
      : await all("SELECT " + entryFields + from + " AND m.id < ? ORDER BY m.id DESC LIMIT 101", chatId, before ?? Number.MAX_SAFE_INTEGER);
    const more = items.length > 100;
    const messages = items.slice(0, 100);
    return { messages: after === null ? messages.reverse() : messages, more };
  }

  async function saveMessage(request, chatId, user) {
    const data = await readJson(request, Math.ceil(mediaLimit / 3) * 4 + requestLimit);
    let text;
    let forwardedFrom = null;
    let media = {};
    if (data.forward !== undefined) {
      const { chatId: sourceId, messageId } = data.forward ?? {};
      if (typeof sourceId !== "string" || !/^[a-z0-9-]+$/.test(sourceId) || !Number.isSafeInteger(messageId) || messageId < 1) {
        throw new HttpError(400, "Укажите сообщение для пересылки.");
      }
      await requireChat(sourceId, user);
      const source = await one(`
        SELECT m.text, m.forwarded_from AS forwardedFrom, u.name AS author, ${mediaFields}, m.media_bytes AS bytes
        FROM messages m JOIN users u ON u.id = m.user_id WHERE m.chat_id = ? AND m.id = ?`, sourceId, messageId);
      if (!source) throw new HttpError(404, "Сообщение для пересылки не найдено.");
      text = source.text;
      forwardedFrom = source.forwardedFrom ?? source.author;
      media = source;
    } else {
      if (data.media !== undefined) media = validateMedia(data.media);
      text = media.bytes && !clean(data.text) ? "" : messageText(data.text);
    }
    const createdAt = new Date().toISOString();
    const { mediaName = null, mediaType = null, bytes = null } = media;
    const row = await one(`
      INSERT INTO messages (chat_id, user_id, text, created_at, forwarded_from, media_name, media_type, media_bytes)
      SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ? = 0 OR ? + (
        SELECT COALESCE(SUM(length(media_bytes)), 0) FROM messages WHERE user_id = ? AND media_type IS NOT NULL
      ) <= ? RETURNING id`, chatId, user.id, text, createdAt, forwardedFrom,
    mediaName, mediaType, bytes, bytes?.length ?? 0, bytes?.length ?? 0, user.id, mediaQuota);
    if (!row) throw new HttpError(413, "Занято 64 МБ вложений. Удалите ненужные файлы.");
    return { id: row.id, text, createdAt, updatedAt: null, authorId: user.id, author: user.name, forwardedFrom, mediaName, mediaType };
  }

  async function changeMessage(request, chatId, user, id) {
    const current = await one("SELECT user_id AS owner, forwarded_from AS forwardedFrom, media_name AS mediaName, media_type AS mediaType FROM messages WHERE id = ? AND chat_id = ?", id, chatId);
    if (!current) throw new HttpError(404, "Сообщение не найдено.");
    if (current.owner !== user.id) throw new HttpError(403, "Можно изменить только своё сообщение.");
    if (request.method === "DELETE") {
      const result = await run("DELETE FROM messages WHERE id = ? AND chat_id = ?", id, chatId);
      if (!result.meta.changes) throw new HttpError(404, "Сообщение не найдено.");
      return { ok: true };
    }
    if (current.forwardedFrom !== null) throw new HttpError(403, "Текст пересланного сообщения нельзя изменить.");
    const value = (await readJson(request)).text;
    const text = current.mediaType && !clean(value) ? "" : messageText(value);
    const updatedAt = new Date().toISOString();
    const row = await one("UPDATE messages SET text = ?, updated_at = ? WHERE id = ? AND chat_id = ? RETURNING created_at AS createdAt",
      text, updatedAt, id, chatId);
    if (!row) throw new HttpError(404, "Сообщение не найдено.");
    return { message: { id, text, createdAt: row.createdAt, updatedAt, authorId: user.id, author: user.name,
      mediaName: current.mediaName, mediaType: current.mediaType } };
  }

  return async function handle(request, { address = "" } = {}) {
    const url = new URL(request.url);
    const route = url.pathname.replace(/\/$/, "");
    const origin = request.headers.get("origin");
    const crossOrigin = Boolean(origin && origin === pagesOrigin && origin !== url.origin);
    const secure = secureCookies || url.protocol === "https:";
    const method = request.method;
    const headers = { "Cache-Control": "no-store", Vary: "Origin", "X-Content-Type-Options": "nosniff" };
    if (crossOrigin) {
      headers["Access-Control-Allow-Origin"] = origin;
      headers["Access-Control-Allow-Methods"] = "GET, POST, PATCH, DELETE, OPTIONS";
      headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization";
    }
    const reply = (status, data, extra = {}) => new Response(data === null ? null : JSON.stringify(data), {
      status, headers: { ...headers, "Content-Type": "application/json; charset=utf-8", ...extra }
    });
    try {
      if (origin && origin !== url.origin && !crossOrigin && method !== "GET") throw new HttpError(403, "Источник запроса не разрешён.");
      if (method === "OPTIONS" && crossOrigin) return reply(204, null);
      if (method === "GET" && route === "/api/health") {
        await one("SELECT id FROM chats WHERE id = 'general'");
        return reply(200, { status: "ok" });
      }
      if (method === "POST" && ["/api/auth/login", "/api/auth/register"].includes(route)) {
        return await auth(request, route, reply, crossOrigin, secure, address);
      }
      const token = sessionToken(request);
      if (method === "POST" && route === "/api/auth/logout") {
        if (token) await run("DELETE FROM sessions WHERE token_hash = ?", digest(token));
        return reply(200, { ok: true }, { "Set-Cookie": cookie("", 0, secure) });
      }
      const chatRoute = route.match(/^\/api\/chats\/([a-z0-9-]+)(?:\/(members|messages)(?:\/(\d+))?)?$/);
      const mediaRoute = route.match(/^\/api\/media\/([a-z0-9-]+)\/(\d+)$/);
      if (!chatRoute && !mediaRoute && !["/api/auth/me", "/api/profile", "/api/chats", "/api/chats/read", "/api/messages", "/api/media"].includes(route)) {
        throw new HttpError(404, "Маршрут API не найден.");
      }
      const user = token && await one(`
        SELECT u.id, u.name, u.personal_mode AS personalMode FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ? AND s.expires_at > ?`, digest(token), Date.now());
      if (!user) throw new HttpError(401, "Войдите в чат, чтобы продолжить.");
      if (method === "GET" && route === "/api/media") return reply(200, await gallery(url, user));
      if (method === "GET" && mediaRoute) {
        const [, chatId, id] = mediaRoute;
        await requireChat(chatId, user);
        const file = await one("SELECT media_type, media_bytes FROM messages WHERE chat_id = ? AND id = ?", chatId, cursor(id));
        if (!file?.media_type) throw new HttpError(404, "Вложение не найдено.");
        return new Response(file.media_bytes, { headers: { ...headers,
          "Content-Type": file.media_type, "Content-Disposition": "attachment" } });
      }
      if (method === "POST" && route === "/api/chats/read") return reply(200, await markRead(request, user));
      if (method === "GET" && ["/api/auth/me", "/api/profile"].includes(route)) {
        return reply(200, { user: await getMe(user.id) });
      }
      if (method === "PATCH" && route === "/api/profile") {
        const data = await readJson(request);
        const name = nickname(data.name);
        if (data.avatar === undefined) await run("UPDATE users SET name = ? WHERE id = ?", name, user.id);
        else await run("UPDATE users SET name = ?, avatar = ? WHERE id = ?", name, validateAvatar(data.avatar), user.id);
        return reply(200, { user: await getMe(user.id) });
      }
      if (route === "/api/chats") {
        if (method === "GET") return reply(200, { chats: await listChats(user) });
        if (method === "POST") return reply(201, { chat: await createChat(request, user.id) });
      }
      if (chatRoute || route === "/api/messages") {
        const [, chatId, resource, id] = chatRoute ?? ["", homeChat(user), "messages"];
        const chat = await requireChat(chatId, user);
        if (method === "GET" && resource === "members" && id === undefined) {
          return reply(200, { members: await listMembers(chatId) });
        }
        if (method === "POST" && resource === "members" && id === undefined) {
          if (isNotes(chatId) || (user.personalMode && !chat.isGroup)) throw new HttpError(403, "В этом чате нельзя добавлять участников.");
          if (chat.ownerId !== user.id) throw new HttpError(403, "Добавлять участников может владелец чата.");
          return reply(201, { member: await addMember(request, chatId) });
        }
        if (method === "PATCH" && !resource) {
          if (isNotes(chatId)) throw new HttpError(403, "Название личных заметок нельзя изменить.");
          if (chat.ownerId !== user.id) throw new HttpError(403, "Переименовывать чат может его владелец.");
          const title = chatTitle((await readJson(request)).title);
          await run("UPDATE chats SET title = ? WHERE id = ?", title, chatId);
          return reply(200, { chat: { ...chat, title } });
        }
        if (resource === "messages") {
          if (id === undefined && method === "GET") return reply(200, await readHistory(url, chatId));
          if (id === undefined && method === "POST") return reply(201, { message: await saveMessage(request, chatId, user) });
          if (id !== undefined && ["PATCH", "DELETE"].includes(method)) {
            return reply(200, await changeMessage(request, chatId, user, cursor(id)));
          }
        }
      }
      throw new HttpError(404, "Маршрут API не найден.");
    } catch (error) {
      if (error instanceof HttpError) return reply(error.status, { error: error.message });
      console.error(error);
      return reply(500, { error: "Сервер временно не может выполнить запрос." });
    }
  };
}
