import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const url = "http://127.0.0.1:3000/api/";
const email = "docker-" + Date.now() + "@example.test";
const request = (path, body, session) => fetch(url + path, {
  method: body === undefined ? "GET" : "POST",
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  headers: { Connection: "close", ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(session ? { Cookie: session } : {}) },
  signal: AbortSignal.timeout(10000)
});

assert.equal((await request("health/")).status, 200);
const account = await request("auth/register/", { email, password: "ci-password-2026", name: "Docker test" });
assert.equal(account.status, 201);
const session = account.headers.get("set-cookie").split(";")[0];
const message = await request("messages/", { text: "Persistent check" }, session);
assert.equal(message.status, 201);
const id = (await message.json()).message.id;

execFileSync("docker", ["compose", "up", "-d", "--force-recreate", "--wait"], { stdio: "inherit" });

const history = await request("messages/", undefined, session);
assert.equal(history.status, 200);
assert.ok((await history.json()).messages.some(item => item.id === id && item.text === "Persistent check"));
console.log("Docker Compose health, sign-in session and message storage verified after container recreation.");
