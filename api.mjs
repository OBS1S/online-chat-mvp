import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import demoScenario from "./docs/demo.json" with { type: "json" };

const week = 7 * 86400;
const avatarLimit = 72 * 1024;
const requestLimit = 100 * 1024;
const mediaLimit = 8 * 1024 * 1024;
const mediaQuota = 64 * 1024 * 1024;
const fields = "id, name, avatar";
const mediaFields = "m.media_name AS mediaName, m.media_type AS mediaType";
const entryFields = "m.id, m.text, m.created_at AS createdAt, m.updated_at AS updatedAt, u.id AS authorId, u.name AS author, m.forwarded_from AS forwardedFrom, " + mediaFields;
const entrySelect = `SELECT ${entryFields}, quoted.id AS quoteId, quoted.text AS quoteText,
  quoted.media_name AS quoteMediaName, qu.name AS quoteAuthor
  FROM messages m JOIN users u ON u.id = m.user_id
  LEFT JOIN messages quoted ON quoted.id = m.reply_to_id AND quoted.chat_id = m.chat_id AND quoted.id > ?
  LEFT JOIN users qu ON qu.id = quoted.user_id`;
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

function messageEntry({ quoteId, quoteText, quoteMediaName, quoteAuthor, ...entry }) {
  return { ...entry, replyTo: quoteId === null ? null : {
    id: quoteId, text: quoteText, mediaName: quoteMediaName, author: quoteAuthor
  } };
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
      SELECT c.id, c.title, c.owner_id AS ownerId, c.is_group AS isGroup, COALESCE(p.cleared_id, 0) AS clearedId
      FROM chats c LEFT JOIN room_preferences p ON p.chat_id = c.id AND p.user_id = ?
      WHERE c.id = ? AND (c.id = ? OR EXISTS (
        SELECT 1 FROM chat_members WHERE chat_id = c.id AND user_id = ?
      ))`, user.id, chatId, homeChat(user), user.id);
    if (!chat) throw new HttpError(404, "Чат не найден.");
    return chat;
  }

  async function listChats(user) {
    return all(`
      SELECT c.id, COALESCE(NULLIF(contact.alias, ''), peer.name, c.title) AS title,
        peer.id AS peerId, peer.avatar AS peerAvatar, COALESCE(contact.blocked, 0) AS blocked,
        c.owner_id AS ownerId, c.is_group AS isGroup, m.id AS lastId,
        COALESCE(NULLIF(m.text, ''), m.media_name) AS lastText, m.created_at AS lastAt,
        COALESCE(p.favorite, 0) AS favorite, COALESCE(p.muted, 0) AS muted, COALESCE(p.theme, 'graphite') AS theme, COALESCE(p.cleared_id, 0) AS clearedId,
        (SELECT COUNT(*) FROM messages WHERE chat_id = c.id AND user_id <> ?
          AND id > MAX(COALESCE(r.last_id, 0), COALESCE(p.cleared_id, 0))) AS unread
      FROM chats c
      LEFT JOIN room_preferences p ON p.chat_id = c.id AND p.user_id = ?
      LEFT JOIN direct_pairs d ON d.chat_id = c.id
      LEFT JOIN users peer ON peer.id = CASE WHEN d.first_id = ? THEN d.second_id ELSE d.first_id END
      LEFT JOIN contacts contact ON contact.user_id = ? AND contact.target_id = peer.id
      LEFT JOIN messages m ON m.id = (
        SELECT id FROM messages WHERE chat_id = c.id AND id > COALESCE(p.cleared_id, 0) ORDER BY id DESC LIMIT 1
      )
      LEFT JOIN chat_reads r ON r.chat_id = c.id AND r.user_id = ?
      WHERE (COALESCE(p.hidden, 0) = 0 OR m.id IS NOT NULL) AND
        (c.id = ? OR (c.id <> 'general' AND c.id NOT LIKE 'notes-%' AND EXISTS (
          SELECT 1 FROM chat_members WHERE chat_id = c.id AND user_id = ?
        )))
      ORDER BY (c.id = ?) DESC, favorite DESC, COALESCE(m.created_at, c.created_at) DESC, c.id`,
      user.id, user.id, user.id, user.id, user.id, homeChat(user), user.id, homeChat(user));
  }

  const contactId = value => {
    if (!Number.isSafeInteger(value) || value < 1) throw new HttpError(400, "Укажите контакт.");
    return value;
  };

  function contacts(userId) {
    return all(`
      SELECT u.id, COALESCE(NULLIF(c.alias, ''), u.name) AS name, u.avatar, c.blocked
      FROM contacts c JOIN users u ON u.id = c.target_id
      WHERE c.user_id = ? AND c.saved = 1 ORDER BY casefold(COALESCE(NULLIF(c.alias, ''), u.name)), u.id`, userId);
  }
  async function saveContact(request, user) {
    const { code, name } = await readJson(request);
    if (!/^[a-f0-9]{12}$/i.test(clean(code))) throw new HttpError(400, "Введите код участника из его профиля.");
    const person = await one("SELECT " + fields + " FROM users WHERE invite_code = ? AND id <> ?", clean(code).toLowerCase(), user.id);
    if (!person) throw new HttpError(404, "Контакт не найден.");
    const alias = clean(name);
    if (alias.length > 32) throw new HttpError(400, "Имя контакта должно быть не длиннее 32 символов.");
    await run(`INSERT INTO contacts (user_id, target_id, alias) VALUES (?, ?, ?)
      ON CONFLICT(user_id, target_id) DO UPDATE SET saved = 1, alias = excluded.alias`, user.id, person.id, alias);
    return { contact: { ...person, name: alias || person.name } };
  }
  async function assertUnblocked(a, b) {
    const block = await one(`SELECT 1 FROM contacts WHERE blocked = 1
      AND ((user_id = ? AND target_id = ?) OR (user_id = ? AND target_id = ?))`, a, b, b, a);
    if (block) throw new HttpError(403, "Связь с этим контактом недоступна.");
  }
  function directPeer(chatId, userId) {
    return one(`SELECT CASE WHEN first_id = ? THEN second_id ELSE first_id END AS id
      FROM direct_pairs WHERE chat_id = ? AND (first_id = ? OR second_id = ?)`, userId, chatId, userId, userId);
  }
  async function openContact(request, user) {
    const id = contactId((await readJson(request)).id);
    const contact = await one("SELECT 1 FROM contacts WHERE user_id = ? AND target_id = ? AND saved = 1", user.id, id);
    if (!contact) throw new HttpError(404, "Добавьте участника в контакты.");
    const [first, second] = [Math.min(id, user.id), Math.max(id, user.id)];
    const original = await one("SELECT chat_id AS id FROM direct_pairs WHERE first_id = ? AND second_id = ?", first, second);
    let chatId = original?.id;
    if (!chatId) {
      await assertUnblocked(user.id, id);
      const candidate = crypto.randomUUID();
      const person = await one("SELECT name FROM users WHERE id = ?", id);
      await db.batch([
        stmt("INSERT INTO direct_pairs VALUES (?, ?, ?) ON CONFLICT(first_id, second_id) DO NOTHING", first, second, candidate),
        stmt(`INSERT INTO chats (id, title, owner_id, created_at)
          SELECT chat_id, ?, ?, ? FROM direct_pairs WHERE chat_id = ?`, person.name, user.id, new Date().toISOString(), candidate),
        stmt(`INSERT INTO chat_members SELECT chat_id, first_id FROM direct_pairs WHERE chat_id = ?
          UNION ALL SELECT chat_id, second_id FROM direct_pairs WHERE chat_id = ?`, candidate, candidate)
      ]);
      chatId = (await one("SELECT chat_id AS id FROM direct_pairs WHERE first_id = ? AND second_id = ?", first, second)).id;
    }
    await run("UPDATE room_preferences SET hidden = 0 WHERE user_id = ? AND chat_id = ?", user.id, chatId);
    return { chat: (await listChats(user)).find(chat => chat.id === chatId) };
  }

  async function changeRoom(request, chat, user) {
    const { action, value } = await readJson(request);
    const keys = new Map([["mute", "muted"], ["favorite", "favorite"], ["theme", "theme"]]);
    if (keys.has(action)) {
      const field = keys.get(action);
      const valid = action === "theme" ? ["graphite", "slate", "ink"].includes(value) : typeof value === "boolean";
      if (!valid) throw new HttpError(400, "Неизвестный параметр чата.");
      await run(`INSERT INTO room_preferences (user_id, chat_id, ${field}) VALUES (?, ?, ?)
        ON CONFLICT(user_id, chat_id) DO UPDATE SET ${field} = excluded.${field}`,
        user.id, chat.id, action === "theme" ? value : Number(value));
    } else if (action === "block") {
      const peer = await directPeer(chat.id, user.id);
      if (!peer || typeof value !== "boolean") throw new HttpError(400, "Блокировка доступна в личной переписке.");
      await run(`INSERT INTO contacts (user_id, target_id, saved, blocked) VALUES (?, ?, 0, ?)
        ON CONFLICT(user_id, target_id) DO UPDATE SET blocked = excluded.blocked`, user.id, peer.id, Number(value));
    } else if (action === "clear" || action === "hide") {
      if (action === "hide" && isNotes(chat.id)) throw new HttpError(403, "Личные заметки нельзя убрать из списка.");
      await run(`INSERT INTO room_preferences (user_id, chat_id, cleared_id, hidden)
        VALUES (?, ?, COALESCE((SELECT MAX(id) FROM messages WHERE chat_id = ?), 0), ?)
        ON CONFLICT(user_id, chat_id) DO UPDATE
        SET cleared_id = MAX(cleared_id, excluded.cleared_id), hidden = excluded.hidden`,
        user.id, chat.id, chat.id, Number(action === "hide"));
    } else throw new HttpError(400, "Неизвестное действие.");
    return { ok: true, chat: (await listChats(user)).find(item => item.id === chat.id) ?? null };
  }

  async function searchRoom(url, chat) {
    const query = required(url.searchParams.get("q"), 100, "Введите запрос длиной до 100 символов.").toLowerCase();
    const before = cursor(url.searchParams.get("before")) ?? Number.MAX_SAFE_INTEGER;
    const items = await all(`${entrySelect}
      WHERE m.chat_id = ? AND m.id > ? AND m.id < ?
        AND (instr(casefold(m.text), ?) > 0 OR instr(casefold(COALESCE(m.media_name, '')), ?) > 0)
      ORDER BY m.id DESC LIMIT 41`, chat.clearedId, chat.id, chat.clearedId, before, query, query);
    return { messages: items.slice(0, 40).map(messageEntry), more: items.length > 40 };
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
    const chatId = url.searchParams.get("chat");
    if (chatId) await requireChat(chatId, user);
    const items = await all(`
      SELECT m.id, m.created_at AS createdAt, c.id AS chatId,
        COALESCE(NULLIF(contact.alias, ''), peer.name, c.title) AS title, ${mediaFields}
      FROM messages m JOIN chats c ON c.id = m.chat_id
      LEFT JOIN room_preferences p ON p.chat_id = c.id AND p.user_id = ?
      LEFT JOIN direct_pairs d ON d.chat_id = c.id
      LEFT JOIN users peer ON peer.id = CASE WHEN d.first_id = ? THEN d.second_id ELSE d.first_id END
      LEFT JOIN contacts contact ON contact.user_id = ? AND contact.target_id = peer.id
      WHERE m.media_type IS NOT NULL AND m.id < ? AND m.id > COALESCE(p.cleared_id, 0)
        AND (? IS NULL OR c.id = ?) AND (c.id = ? OR
        (c.id <> 'general' AND c.id NOT LIKE 'notes-%' AND EXISTS (
          SELECT 1 FROM chat_members WHERE chat_id = c.id AND user_id = ?
        )))
      ORDER BY m.id DESC LIMIT 25`, user.id, user.id, user.id, before, chatId, chatId, homeChat(user), user.id);
    return { items: items.slice(0, 24), more: items.length > 24 };
  }

  async function createChat(request, userId) {
    const data = await readJson(request);
    const title = chatTitle(data.title);
    const chat = { id: crypto.randomUUID(), title, ownerId: userId, isGroup: data.group === true ? 1 : 0 };
    let members = [];
    if (data.members !== undefined) {
      if (!chat.isGroup || !Array.isArray(data.members) || data.members.length > 50) {
        throw new HttpError(400, "Можно выбрать до 50 контактов для группы.");
      }
      members = [...new Set(data.members.map(contactId))];
      const saved = new Set((await contacts(userId)).filter(person => !person.blocked).map(person => person.id));
      for (const id of members) {
        if (!saved.has(id)) throw new HttpError(404, "Для группы можно выбрать сохранённые контакты.");
        await assertUnblocked(userId, id);
      }
    }
    await db.batch([
      stmt("INSERT INTO chats (id, title, owner_id, created_at, is_group) VALUES (?, ?, ?, ?, ?)",
        chat.id, title, userId, new Date().toISOString(), chat.isGroup),
      stmt("INSERT INTO chat_members VALUES (?, ?)", chat.id, userId),
      ...members.map(id => stmt("INSERT INTO chat_members VALUES (?, ?)", chat.id, id))
    ]);
    return chat;
  }

  async function listMembers(chatId) {
    if (isNotes(chatId)) return [];
    return all(`
      SELECT u.id, u.name, u.avatar FROM chat_members cm JOIN users u ON cm.user_id = u.id
      WHERE cm.chat_id = ? ORDER BY u.name COLLATE NOCASE, u.id`, chatId);
  }

  async function addMember(request, chatId, user) {
    const code = clean((await readJson(request)).code).toLowerCase();
    if (!/^[a-f0-9]{12}$/.test(code)) throw new HttpError(400, "Введите 12 символов кода из профиля участника.");
    const person = await one("SELECT id FROM users WHERE invite_code = ?", code);
    if (!person) throw new HttpError(404, "Участник с таким кодом не найден.");
    await assertUnblocked(user.id, person.id);
    const result = await one(`
      INSERT INTO chat_members (chat_id, user_id)
      VALUES (?, ?)
      ON CONFLICT(chat_id, user_id) DO UPDATE SET user_id = excluded.user_id RETURNING user_id`, chatId, person.id);
    if (!result) throw new HttpError(404, "Участник с таким кодом не найден.");
    return one("SELECT " + fields + " FROM users WHERE id = ?", result.user_id);
  }

  async function readHistory(url, chat) {
    const after = cursor(url.searchParams.get("after"));
    const before = cursor(url.searchParams.get("before"));
    if (after !== null && before !== null) throw new HttpError(400, "Укажите только одну границу истории.");
    const from = entrySelect + " WHERE m.chat_id = ? AND m.id > ?";
    const items = after !== null
      ? await all(from + " AND m.id > ? ORDER BY m.id LIMIT 101", chat.clearedId, chat.id, chat.clearedId, after)
      : await all(from + " AND m.id < ? ORDER BY m.id DESC LIMIT 101", chat.clearedId, chat.id, chat.clearedId, before ?? Number.MAX_SAFE_INTEGER);
    const more = items.length > 100;
    const messages = items.slice(0, 100).map(messageEntry);
    return { messages: after === null ? messages.reverse() : messages, more, pins: await pinnedMessages(chat) };
  }

  async function pinnedMessages(chat) {
    return all(`SELECT m.id, m.text, m.media_name AS mediaName, u.name AS author
      FROM pinned_messages p JOIN messages m ON m.id = p.message_id JOIN users u ON u.id = m.user_id
      WHERE m.chat_id = ? AND m.id > ? ORDER BY p.pinned_at DESC, m.id DESC`, chat.id, chat.clearedId);
  }

  async function setPin(request, chat, user, id) {
    const peer = await directPeer(chat.id, user.id);
    if (peer) await assertUnblocked(user.id, peer.id);
    const { pinned } = await readJson(request);
    if (typeof pinned !== "boolean") throw new HttpError(400, "Укажите, нужно ли закрепить сообщение.");
    if (!await one("SELECT id FROM messages WHERE id = ? AND chat_id = ? AND id > ?", id, chat.id, chat.clearedId)) {
      throw new HttpError(404, "Сообщение не найдено.");
    }
    if (!pinned) {
      await run("DELETE FROM pinned_messages WHERE message_id = ?", id);
    } else {
      await run(`INSERT OR IGNORE INTO pinned_messages (message_id, pinned_at)
        SELECT id, ? FROM messages WHERE id = ? AND chat_id = ?`, new Date().toISOString(), id, chat.id);
    }
    const pins = await pinnedMessages(chat);
    if (pinned && !pins.some(entry => entry.id === id)) throw new HttpError(404, "Сообщение не найдено.");
    return { pins };
  }

  async function readMessage(chat, id) {
    const row = await one(entrySelect + " WHERE m.chat_id = ? AND m.id = ?", chat.clearedId, chat.id, id);
    if (!row) throw new HttpError(404, "Сообщение не найдено.");
    return messageEntry(row);
  }

  async function saveMessage(request, chat, user) {
    const chatId = chat.id;
    const data = await readJson(request, Math.ceil(mediaLimit / 3) * 4 + requestLimit);
    const peer = await directPeer(chatId, user.id);
    if (peer) await assertUnblocked(user.id, peer.id);
    let text;
    let forwardedFrom = null;
    const replyTo = data.replyToId ?? null;
    if (replyTo !== null && (!Number.isSafeInteger(replyTo) || replyTo < 1 || data.forward !== undefined)) {
      throw new HttpError(400, "Укажите сообщение для ответа.");
    }
    let media = {};
    if (data.forward !== undefined) {
      const { chatId: sourceId, messageId } = data.forward ?? {};
      if (typeof sourceId !== "string" || !/^[a-z0-9-]+$/.test(sourceId) || !Number.isSafeInteger(messageId) || messageId < 1) {
        throw new HttpError(400, "Укажите сообщение для пересылки.");
      }
      const sourceChat = await requireChat(sourceId, user);
      const source = await one(`
        SELECT m.text, m.forwarded_from AS forwardedFrom, u.name AS author, ${mediaFields}, m.media_bytes AS bytes
        FROM messages m JOIN users u ON u.id = m.user_id WHERE m.chat_id = ? AND m.id = ? AND m.id > ?`, sourceId, messageId, sourceChat.clearedId);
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
      INSERT INTO messages (chat_id, user_id, text, created_at, forwarded_from, media_name, media_type, media_bytes, reply_to_id)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE (? IS NULL OR EXISTS (
        SELECT 1 FROM messages WHERE id = ? AND chat_id = ? AND id > ?
      )) AND (? = 0 OR ? + (
        SELECT COALESCE(SUM(length(media_bytes)), 0) FROM messages WHERE user_id = ? AND media_type IS NOT NULL
      ) <= ?) RETURNING id`, chatId, user.id, text, createdAt, forwardedFrom, mediaName, mediaType, bytes, replyTo,
    replyTo, replyTo, chatId, chat.clearedId, bytes?.length ?? 0, bytes?.length ?? 0, user.id, mediaQuota);
    if (!row && replyTo !== null && !await one("SELECT id FROM messages WHERE id = ? AND chat_id = ? AND id > ?", replyTo, chatId, chat.clearedId)) {
      throw new HttpError(404, "Сообщение для ответа не найдено.");
    }
    if (!row) throw new HttpError(413, "Занято 64 МБ вложений. Удалите ненужные файлы.");
    return readMessage(chat, row.id);
  }

  async function changeMessage(request, chat, user, id) {
    const chatId = chat.id;
    const current = await one("SELECT user_id AS owner, forwarded_from AS forwardedFrom, media_type AS mediaType FROM messages WHERE id = ? AND chat_id = ?", id, chatId);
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
    const row = await one("UPDATE messages SET text = ?, updated_at = ? WHERE id = ? AND chat_id = ? RETURNING id",
      text, updatedAt, id, chatId);
    if (!row) throw new HttpError(404, "Сообщение не найдено.");
    return { message: await readMessage(chat, id) };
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
      if (method === "GET" && route === "/api/demo") return reply(200, demoScenario);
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
      const chatRoute = route.match(/^\/api\/chats\/([a-z0-9-]+)(?:\/(members|messages|settings|search|pins)(?:\/(\d+))?)?$/);
      const mediaRoute = route.match(/^\/api\/media\/([a-z0-9-]+)\/(\d+)$/);
      if (!chatRoute && !mediaRoute && !["/api/auth/me", "/api/profile", "/api/chats", "/api/chats/read", "/api/messages", "/api/media", "/api/contacts", "/api/contacts/open"].includes(route)) {
        throw new HttpError(404, "Маршрут API не найден.");
      }
      const user = token && await one(`
        SELECT u.id, u.name, u.personal_mode AS personalMode FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ? AND s.expires_at > ?`, digest(token), Date.now());
      if (!user) throw new HttpError(401, "Войдите в чат, чтобы продолжить.");
      if (route === "/api/contacts") {
        if (method === "GET") return reply(200, { contacts: await contacts(user.id) });
        if (method === "POST") return reply(201, await saveContact(request, user));
      }
      if (route === "/api/contacts/open" && method === "POST") return reply(200, await openContact(request, user));
      if (method === "GET" && route === "/api/media") return reply(200, await gallery(url, user));
      if (method === "GET" && mediaRoute) {
        const [, chatId, id] = mediaRoute;
        const chat = await requireChat(chatId, user);
        const file = await one("SELECT media_type, media_bytes FROM messages WHERE chat_id = ? AND id = ? AND id > ?", chatId, cursor(id), chat.clearedId);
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
        if (id === undefined && resource === "settings" && method === "PATCH") return reply(200, await changeRoom(request, chat, user));
        if (id === undefined && resource === "search" && method === "GET") return reply(200, await searchRoom(url, chat));
        if (resource === "pins") {
          if (id === undefined && method === "GET") return reply(200, { pins: await pinnedMessages(chat) });
          if (id !== undefined && method === "PATCH") return reply(200, await setPin(request, chat, user, cursor(id)));
        }
        if (method === "GET" && resource === "members" && id === undefined) {
          return reply(200, { members: await listMembers(chatId) });
        }
        if (method === "POST" && resource === "members" && id === undefined) {
          if (isNotes(chatId) || await directPeer(chatId, user.id) || (user.personalMode && !chat.isGroup)) throw new HttpError(403, "В этом чате нельзя добавлять участников.");
          if (chat.ownerId !== user.id) throw new HttpError(403, "Добавлять участников может владелец чата.");
          return reply(201, { member: await addMember(request, chatId, user) });
        }
        if (method === "PATCH" && !resource) {
          if (isNotes(chatId) || await directPeer(chatId, user.id)) throw new HttpError(403, "Название этого чата нельзя изменить.");
          if (chat.ownerId !== user.id) throw new HttpError(403, "Переименовывать чат может его владелец.");
          const title = chatTitle((await readJson(request)).title);
          await run("UPDATE chats SET title = ? WHERE id = ?", title, chatId);
          return reply(200, { chat: { ...chat, title } });
        }
        if (resource === "messages") {
          if (id === undefined && method === "GET") return reply(200, await readHistory(url, chat));
          if (id === undefined && method === "POST") return reply(201, { message: await saveMessage(request, chat, user) });
          if (id !== undefined && ["PATCH", "DELETE"].includes(method)) {
            const messageId = cursor(id);
            if (messageId <= chat.clearedId) throw new HttpError(404, "Сообщение не найдено.");
            return reply(200, await changeMessage(request, chat, user, messageId));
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
