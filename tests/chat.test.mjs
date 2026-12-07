import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { scryptSync } from "node:crypto";
import { test } from "node:test";
import { makeChatServer } from "../server.mjs";

async function start(options) {
  const instance = await makeChatServer(options);
  instance.listen(0, "127.0.0.1");
  await once(instance, "listening");
  return {
    url: "http://127.0.0.1:" + instance.address().port,
    stop: () => new Promise(resolve => instance.close(resolve))
  };
}

async function call(host, route, { body, cookie, origin, token, method } = {}) {
  const response = await fetch(host.url + route, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: {
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(cookie ? { Cookie: cookie } : {}),
      ...(token ? { Authorization: "Bearer " + token } : {}),
      ...(origin ? { Origin: origin } : {})
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.status, headers: response.headers, result: await response.json() };
}

test("New accounts start with isolated notes that persist across a restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "line-chat-"));
  const databasePath = join(directory, "test.sqlite");
  let host = await start({ databasePath });
  try {
    assert.equal((await call(host, "/api/health/")).status, 200);
    assert.equal((await call(host, "/api/messages/")).status, 401);
    assert.equal((await call(host, "/api/nonexistent/")).status, 404);
    const body = { name: "Александр", email: "first@example.test", password: "example-2026" };
    const register = await call(host, "/api/auth/register/", { body });
    assert.equal(register.status, 201);
    assert.equal(register.result.user.canInvite, false);
    assert.match(register.result.user.inviteCode, /^[0-9a-f]{12}$/);
    assert.match(register.headers.get("set-cookie"), /HttpOnly; SameSite=Lax/);
    const a = register.headers.get("set-cookie").split(";")[0];
    assert.equal((await call(host, "/api/auth/register/", { body })).status, 409);
    assert.equal((await call(host, "/api/auth/login/", { body: { ...body, password: "incorrect" } })).status, 401);
    const second = await call(host, "/api/auth/register/", { body: { ...body, name: "Виктория", email: "second@example.test" } });
    const b = second.headers.get("set-cookie").split(";")[0];
    const [{ id: notesId, title }] = (await call(host, "/api/chats/", { cookie: a })).result.chats;
    assert.equal(title, "Заметки");
    assert.deepEqual((await call(host, "/api/messages/", { cookie: a })).result.messages, []);
    assert.equal((await call(host, "/api/chats/general/messages/", { cookie: a })).status, 404);
    assert.equal((await call(host, "/api/chats/" + notesId + "/messages/", { cookie: b })).status, 404);
    assert.equal((await call(host, "/api/chats/" + notesId + "/members/", { cookie: a, body: { code: "0123456789ab" } })).status, 403);

    for (const text of [" ", "ж".repeat(501)]) {
      assert.equal((await call(host, "/api/messages/", { cookie: a, body: { text } })).status, 400);
    }
    const first = await call(host, "/api/messages/", { cookie: a, body: { text: "  Первое сообщение  ", authorId: second.result.user.id } });
    assert.equal(first.status, 201);
    assert.equal(first.result.message.author, "Александр");
    assert.equal(first.result.message.text, "Первое сообщение");
    assert.ok(Date.parse(first.result.message.createdAt));
    await call(host, "/api/messages/", { cookie: b, body: { text: "Ответ" } });
    const { result } = await call(host, "/api/messages/?after=0", { cookie: a });
    assert.deepEqual(result.messages.map(message => message.text), ["Первое сообщение"]);

    await host.stop();
    host = await start({ databasePath });
    const history = await call(host, "/api/messages/", { cookie: b });
    assert.deepEqual(history.result.messages.map(message => message.text), ["Ответ"]);
    assert.equal((await call(host, "/api/auth/logout/", { cookie: a, body: {} })).status, 200);
    assert.equal((await call(host, "/api/messages/", { cookie: a })).status, 401);
  } finally {
    await host.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test("The configured website can use a separate HTTPS API origin", async () => {
  const pagesOrigin = "https://course.example.test";
  const host = await start({ databasePath: ":memory:", pagesOrigin });
  try {
    const demo = await call(host, "/api/demo/", { origin: pagesOrigin });
    assert.equal(demo.status, 200);
    assert.equal(demo.result.chat.title, "demo");
    assert.equal(demo.result.chat.peerAvatar, "linechat-mark");
    assert.equal(demo.headers.get("access-control-allow-origin"), pagesOrigin);
    assert.equal(demo.headers.get("set-cookie"), null);
    assert.equal((await call(host, "/api/demo/", { body: { text: "Запись" } })).status, 404);
    const body = { name: "Участник", email: "pages@example.test", password: "example-2026" };
    const denied = await call(host, "/api/auth/register/", { origin: "https://other.example.test", body });
    assert.equal(denied.status, 403);
    const registered = await call(host, "/api/auth/register/", { origin: pagesOrigin, body });
    assert.equal(registered.status, 201);
    assert.equal(registered.headers.get("access-control-allow-origin"), pagesOrigin);
    assert.equal(registered.headers.get("set-cookie"), null);
    const posted = await call(host, "/api/messages/", {
      origin: pagesOrigin,
      token: registered.result.sessionToken,
      body: { text: "Сообщение с отдельного источника" }
    });
    assert.equal(posted.status, 201);
  } finally {
    await host.stop();
  }
});

test("Existing groups and private lists retain their invitation rules", async () => {
  const dir = await mkdtemp(join(tmpdir(), "line-chat-members-"));
  const databasePath = join(dir, "test.sqlite");
  const host = await start({ databasePath });
  try {
    async function register(name, existing = true) {
      const email = name.toLowerCase() + "@example.test";
      const response = await call(host, "/api/auth/register/", { body: { name, email, password: "example-2026" } });
      assert.equal(response.status, 201);
      const cookie = response.headers.get("set-cookie").split(";")[0];
      if (existing) {
        const fixture = new DatabaseSync(databasePath);
        fixture.prepare("UPDATE users SET personal_mode = 0 WHERE id = ?").run(response.result.user.id);
        fixture.close();
      }
      return { cookie, ...(await call(host, "/api/profile/", { cookie })).result.user };
    }

    const alice = await register("Alice");
    const bob = await register("Bob");
    const outsider = await register("Eve");
    assert.match(bob.inviteCode, /^[0-9a-f]{12}$/);
    const newcomer = await register("Newcomer", false);
    const solo = await call(host, "/api/chats/", { cookie: newcomer.cookie, body: { title: "Личный список" } });
    assert.equal(solo.status, 201);
    assert.equal((await call(host, "/api/chats/" + solo.result.chat.id + "/members/", {
      cookie: newcomer.cookie, body: { code: bob.inviteCode }
    })).status, 403);
    const created = await call(host, "/api/chats/", { cookie: alice.cookie, body: { title: " Группа " } });
    assert.equal(created.status, 201);
    const { id, title } = created.result.chat;
    assert.equal(title, "Группа");
    const route = "/api/chats/" + id + "/";
    assert.equal((await call(host, route + "messages/", { cookie: bob.cookie })).status, 404);
    assert.equal((await call(host, "/api/chats/", { cookie: bob.cookie })).result.chats.some(chat => chat.id === id), false);

    for (let count = 0; count < 2; count++) {
      assert.equal((await call(host, route + "members/", { cookie: alice.cookie, body: { code: bob.inviteCode } })).status, 201);
    }
    const people = await call(host, route + "members/", { cookie: bob.cookie });
    assert.equal(people.status, 200);
    assert.equal(people.result.members.length, 2);
    assert.ok(people.result.members.every(person => !("email" in person) && !("inviteCode" in person)));

    const rename = { method: "PATCH", body: { title: "Проект" } };
    assert.equal((await call(host, route, { cookie: bob.cookie, ...rename })).status, 403);
    assert.equal((await call(host, route, { cookie: alice.cookie, ...rename })).result.chat.title, "Проект");
    assert.equal((await call(host, route + "members/", { cookie: bob.cookie, body: { code: outsider.inviteCode } })).status, 403);
    assert.equal((await call(host, route + "messages/", { cookie: outsider.cookie, body: { text: "Не участник" } })).status, 404);

    const avatar = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR42mNgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==";
    const profile = await call(host, "/api/profile/", { method: "PATCH", cookie: bob.cookie, body: { name: "Боб", avatar } });
    assert.equal(profile.status, 200);
    assert.equal(profile.result.user.name, "Боб");
    assert.equal(profile.result.user.avatar, avatar);
    assert.equal((await call(host, "/api/profile/", {
      method: "PATCH", cookie: bob.cookie, body: { name: "Боб", avatar: "data:image/jpeg;base64,PGh0bWw+" }
    })).status, 400);
    assert.equal((await call(host, "/api/profile/", {
      method: "PATCH", cookie: bob.cookie, body: { name: "Боб", avatar: null }
    })).result.user.avatar, null);

    const posted = await call(host, route + "messages/", { cookie: bob.cookie, body: { text: "Первый ответ" } });
    const message = posted.result.message;
    assert.equal(message.author, "Боб");
    const address = route + "messages/" + message.id + "/";
    const forward = { forward: { chatId: id, messageId: message.id } };
    const rejectedSource = await call(host, "/api/messages/", { cookie: outsider.cookie, body: forward });
    assert.equal(rejectedSource.status, 404);
    const notes = (await call(host, "/api/chats/", { cookie: alice.cookie })).result.chats[0];
    assert.equal(notes.title, "Заметки");
    const notesPath = "/api/chats/" + notes.id + "/messages/";
    assert.equal((await call(host, notesPath, { cookie: bob.cookie, body: forward })).status, 404);
    const copied = await call(host, "/api/messages/", { cookie: alice.cookie, body: { ...forward, text: "Подмена" } });
    assert.equal(copied.status, 201);
    assert.equal(copied.result.message.forwardedFrom, "Боб");
    assert.equal(copied.result.message.author, "Alice");
    assert.equal(copied.result.message.text, "Первый ответ");
    const reply = await call(host, route + "messages/", { cookie: bob.cookie, body: { text: "Ответ себе", replyToId: message.id } });
    assert.equal(reply.status, 201);
    assert.equal(reply.result.message.replyTo.id, message.id);
    assert.equal((await call(host, notesPath, { cookie: alice.cookie, body: { text: "Чужой чат", replyToId: message.id } })).status, 404);
    const sameRoomForward = await call(host, route + "messages/", { cookie: alice.cookie, body: forward });
    assert.equal(sameRoomForward.status, 201);
    assert.equal(sameRoomForward.result.message.forwardedFrom, "Боб");
    const pin = route + "pins/" + message.id + "/";
    const pinChange = { method: "PATCH", body: { pinned: true } };
    assert.equal((await call(host, pin, { cookie: outsider.cookie, ...pinChange })).status, 404);
    assert.equal((await call(host, pin, { cookie: alice.cookie, ...pinChange })).result.pins[0].id, message.id);
    assert.equal((await call(host, route + "messages/", { cookie: bob.cookie })).result.pins[0].id, message.id);
    const unpinned = await call(host, pin, { cookie: bob.cookie, method: "PATCH", body: { pinned: false } });
    assert.deepEqual(unpinned.result.pins, []);
    assert.equal((await call(host, pin, { cookie: alice.cookie, ...pinChange })).status, 200);
    assert.equal((await call(host, notesPath + copied.result.message.id + "/", {
      cookie: alice.cookie, method: "PATCH", body: { text: "Подмена" }
    })).status, 403);
    assert.equal((await call(host, address, { cookie: alice.cookie, method: "DELETE" })).status, 403);
    assert.equal((await call(host, address, { cookie: outsider.cookie, method: "DELETE" })).status, 404);
    const edited = await call(host, address, { cookie: bob.cookie, method: "PATCH", body: { text: "Исправленный ответ" } });
    assert.ok(edited.result.message.updatedAt);
    assert.equal((await call(host, route + "messages/", { cookie: alice.cookie })).result.messages[0].text, "Исправленный ответ");
    const savedNotes = (await call(host, "/api/messages/", { cookie: alice.cookie })).result.messages;
    assert.deepEqual(savedNotes.map(entry => [entry.text, entry.forwardedFrom]), [["Первый ответ", "Боб"]]);
    assert.equal((await call(host, address, { cookie: bob.cookie, method: "DELETE" })).status, 200);
    const afterDelete = (await call(host, route + "messages/", { cookie: alice.cookie })).result;
    assert.deepEqual(afterDelete.pins, []);
    assert.equal(afterDelete.messages.find(item => item.id === reply.result.message.id).replyTo, null);
    assert.equal((await call(host, route + "messages/" + reply.result.message.id + "/", { cookie: bob.cookie, method: "DELETE" })).status, 200);
    assert.equal((await call(host, route + "messages/" + sameRoomForward.result.message.id + "/", { cookie: alice.cookie, method: "DELETE" })).status, 200);
    assert.equal((await call(host, route + "messages/", { cookie: alice.cookie })).result.messages.length, 0);
    const next = await call(host, route + "messages/", { cookie: alice.cookie, body: { text: "Следующее сообщение" } });
    assert.ok(next.result.message.id > message.id);
  } finally {
    await host.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Group media stays private and unread cursors do not swallow newer messages", async () => {
  const host = await start({ databasePath: ":memory:" });
  try {
    async function register(name) {
      const {status, headers, result} = await call(host, "/api/auth/register/", {
        body: {name, email: name + "@media.example.test", password: "example-2026"}
      });
      assert.equal(status, 201);
      return { cookie: headers.get("set-cookie").split(";")[0], code: result.user.inviteCode };
    }
    const alice = await register("Alice");
    const bob = await register("Bob");
    const carol = await register("Carol");
    const group = await call(host, "/api/chats/", { ...alice, body: { title: "Тестовая группа", group: true } });
    assert.equal(group.result.chat.isGroup, 1);
    const chatId = group.result.chat.id;
    const chatPath = "/api/chats/" + chatId + "/";
    assert.equal((await call(host, chatPath + "members/", { ...alice, body: {code: bob.code} })).status, 201);
    const content = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aDz8AAAAASUVORK5CYII=";
    const upload = { media: { name: "test.png", type: "image/png", content } };
    const sent = await call(host, chatPath + "messages/", { ...alice, body: upload });
    assert.equal(sent.status, 201);
    const id = sent.result.message.id;
    assert.equal(sent.result.message.mediaType, "image/png");
    assert.equal((await call(host, chatPath + "messages/", { ...alice, body: {
      media: { ...upload.media, content: Buffer.from("not an image").toString("base64") }
    } })).status, 415);
    const older = await call(host, "/api/media/", bob);
    assert.equal(older.result.items[0].mediaName, "test.png");
    assert.deepEqual((await call(host, "/api/media/", carol)).result.items, []);
    const download = "/api/media/" + chatId + "/" + id + "/";
    assert.equal((await call(host, download, carol)).status, 404);
    const binary = await fetch(host.url + download, { headers: { Cookie: bob.cookie } });
    assert.equal(binary.headers.get("content-type"), "image/png");
    assert.equal(Buffer.from(await binary.arrayBuffer()).toString("base64"), content);
    const count = async credentials => (await call(host, "/api/chats/", credentials)).result.chats.find(chat => chat.id === chatId).unread;
    assert.equal(await count(alice), 0);
    assert.equal(await count(bob), 1);
    await call(host, chatPath + "messages/", { ...alice, body: {text: "Новое сообщение"} });
    await call(host, "/api/chats/read/", { ...bob, body: {chats: [{id: chatId, lastId: id}]} });
    assert.equal(await count(bob), 1);
    const history = await call(host, chatPath + "messages/", bob);
    await call(host, "/api/chats/read/", { ...bob, body: {chats: [{id: chatId, lastId: history.result.messages.at(-1).id}]} });
    assert.equal(await count(bob), 0);
    const forward = await call(host, "/api/messages/", { ...bob, body: {forward: {chatId, messageId: id}} });
    assert.equal(forward.status, 201);
    assert.equal(forward.result.message.mediaName, "test.png");
    await call(host, chatPath + "messages/" + id + "/", { ...alice, method:"DELETE" });
    assert.equal((await call(host, download, bob)).status, 404);
    assert.equal((await call(host, "/api/media/", bob)).result.items.length, 1);
  } finally {
    await host.stop();
  }
});

test("Existing accounts keep private notes while legacy messages stay in the database", async () => {
  const dir = await mkdtemp(join(tmpdir(), "line-chat-legacy-"));
  const databasePath = join(dir, "legacy.sqlite");
  const db = new DatabaseSync(databasePath);
  const salt = "original-salt";
  const password = "example-2026";
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, password_hash TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE sessions (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), token_hash TEXT UNIQUE NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), text TEXT NOT NULL, created_at TEXT NOT NULL);
  `);
  db.prepare("INSERT INTO users VALUES (1, ?, 'Автор', ?, '2026-01-01T09:00:00.000Z')")
    .run("author@example.test", salt + ":" + scryptSync(password, salt, 64).toString("hex"));
  db.exec("INSERT INTO messages VALUES (7, 1, 'Старое сообщение', '2026-01-01T10:00:00.000Z')");
  db.close();
  let host;
  try {
    host = await start({ databasePath });
    const login = await call(host, "/api/auth/login/", { body: { email: "author@example.test", password } });
    assert.equal(login.status, 200);
    assert.match(login.result.user.inviteCode, /^[0-9a-f]{12}$/);
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const { chats } = (await call(host, "/api/chats/", { cookie })).result;
    assert.deepEqual(chats.map(chat => chat.title), ["Заметки"]);
    assert.deepEqual((await call(host, "/api/messages/", { cookie })).result.messages, []);
    assert.equal((await call(host, "/api/chats/general/messages/", { cookie })).status, 404);
    assert.equal((await call(host, "/api/chats/general/messages/", { cookie, body: { text: "Новая запись" } })).status, 404);
    assert.equal((await call(host, "/api/messages/", {
      cookie, body: { forward: { chatId: "general", messageId: 7 } }
    })).status, 404);
    const stored = new DatabaseSync(databasePath, { readOnly: true });
    try {
      assert.equal(stored.prepare("SELECT text FROM messages WHERE id = 7 AND chat_id = 'general'").get()?.text, "Старое сообщение");
    } finally {
      stored.close();
    }
  } finally {
    if (host) await host.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Saved contacts open one private chat, with personal settings and history", async () => {
  const host = await start({ databasePath: ":memory:" });
  try {
    async function register(name) {
      const result = await call(host, "/api/auth/register/", {
        body: { name, email: name + "@contacts.example.test", password: "example-2026" }
      });
      assert.equal(result.status, 201);
      return {
        id: result.result.user.id, code: result.result.user.inviteCode,
        cookie: result.headers.get("set-cookie").split(";")[0]
      };
    }
    const a = await register("Alice");
    const b = await register("Bob");
    const stranger = await register("Carol");
    assert.equal((await call(host, "/api/contacts/open/", { ...a, body: { id: b.id } })).status, 404);
    assert.equal((await call(host, "/api/contacts/", { ...a, body: { code: b.code, name: "Борис" } })).status, 201);
    assert.equal((await call(host, "/api/contacts/", { ...a, body: { code: a.code } })).status, 404);
    assert.deepEqual((await call(host, "/api/contacts/", a)).result.contacts.map(c=>c.name), ["Борис"]);
    const opened = await Promise.all([1, 2].map(() => call(host, "/api/contacts/open/", { ...a, body: { id: b.id } })));
    assert.equal(opened[0].status, 200);
    assert.equal(opened[1].status, 200);
    const chat = opened[0].result.chat;
    assert.equal(opened[1].result.chat.id, chat.id);
    assert.equal(chat.title, "Борис");
    const chatRoute = "/api/chats/" + chat.id + "/";
    const search = chatRoute + "search/?" + new URLSearchParams({ q: "пРИВЕТ" });
    assert.equal((await call(host, chatRoute + "members/", { ...a, body: { code: stranger.code } })).status, 403);
    assert.equal((await call(host, chatRoute + "messages/", { ...b, body: { text: "Привет из группы" } })).status, 201);
    assert.equal((await call(host, search, stranger)).status, 404);
    assert.equal((await call(host, search, a)).result.messages.length, 1);

    const change = (account, action, value) => call(host, chatRoute + "settings/", { ...account, method: "PATCH", body: { action, value } });
    assert.equal((await change(a, "favorite", true)).result.chat.favorite, 1);
    assert.equal((await change(a, "theme", "ink")).result.chat.theme, "ink");
    assert.equal((await change(a, "mute", true)).result.chat.muted, 1);
    assert.equal((await change(b, "favorite", false)).result.chat.theme, "graphite");
    assert.equal((await change(a, "block", true)).result.chat.blocked, 1);
    assert.equal((await call(host, chatRoute + "messages/", { ...b, body: { text: "Блокировка" } })).status, 403);
    assert.equal((await change(a, "block", false)).result.chat.blocked, 0);
    assert.equal((await change(a, "clear")).status, 200);
    assert.deepEqual((await call(host, search, a)).result.messages, []);
    assert.deepEqual((await call(host, chatRoute + "messages/", a)).result.messages, []);
    assert.equal((await call(host, search, b)).result.messages.length, 1);
    assert.equal((await change(a, "hide")).result.chat, null);
    assert.ok(!(await call(host, "/api/chats/", a)).result.chats.some(c => c.id === chat.id));
    await call(host, chatRoute + "messages/", { ...b, body: { text: "После удаления" } });
    assert.ok((await call(host, "/api/chats/", a)).result.chats.some(c => c.id === chat.id));
    assert.deepEqual((await call(host, chatRoute + "messages/", a)).result.messages.map(m => m.text), ["После удаления"]);

    const group = await call(host, "/api/chats/", { ...a, body: { title: "Команда", group: true, members: [b.id] } });
    assert.equal(group.status, 201);
    const members = await call(host, "/api/chats/" + group.result.chat.id + "/members/", b);
    assert.deepEqual(members.result.members.map(person => person.id), [a.id, b.id]);
    assert.equal((await call(host, "/api/chats/", { ...a, body: {
      title: "Не контакт", group: true, members: [stranger.id]
    } })).status, 404);
  } finally { await host.stop(); }
});
