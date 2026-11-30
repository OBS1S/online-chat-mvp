import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

test("Accounts, validation, shared history and persistence across a restart", async () => {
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
    assert.match(register.headers.get("set-cookie"), /HttpOnly; SameSite=Lax/);
    const a = register.headers.get("set-cookie").split(";")[0];
    assert.equal((await call(host, "/api/auth/register/", { body })).status, 409);
    assert.equal((await call(host, "/api/auth/login/", { body: { ...body, password: "incorrect" } })).status, 401);
    const second = await call(host, "/api/auth/register/", { body: { ...body, name: "Виктория", email: "second@example.test" } });
    const b = second.headers.get("set-cookie").split(";")[0];

    for (const text of [" ", "ж".repeat(501)]) {
      assert.equal((await call(host, "/api/messages/", { cookie: a, body: { text } })).status, 400);
    }
    const first = await call(host, "/api/messages/", { cookie: a, body: { text: "  Первое сообщение  ", authorId: second.result.user.id } });
    assert.equal(first.status, 201);
    assert.equal(first.result.message.author, "Александр");
    assert.equal(first.result.message.text, "Первое сообщение");
    assert.ok(Date.parse(first.result.message.createdAt));
    await call(host, "/api/messages/", { cookie: b, body: { text: "Ответ" } });
    const { result } = await call(host, "/api/messages/?after=" + first.result.message.id, { cookie: a });
    assert.deepEqual(result.messages.map(message => message.text), ["Ответ"]);

    await host.stop();
    host = await start({ databasePath });
    const history = await call(host, "/api/messages/", { cookie: b });
    assert.deepEqual(history.result.messages.map(message => message.text), ["Первое сообщение", "Ответ"]);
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