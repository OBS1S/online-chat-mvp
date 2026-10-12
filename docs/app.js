import { SERVER_URL } from "./config.js";

const el = id => document.getElementById(id);
const remote = SERVER_URL.replace(/\/$/, "");
const tokenKey = "line-chat-token:" + remote;
const demoKey = "line-chat-demo-v1";
const timeFormat = new Intl.DateTimeFormat("ru", { hour: "2-digit", minute: "2-digit" });
const dayFormat = new Intl.DateTimeFormat("ru", { day: "numeric", month: "long", year: "numeric" });

function stored(storage, key, value) {
  try {
    if (value === undefined) return storage.getItem(key);
    if (value === null) storage.removeItem(key);
    else storage.setItem(key, value);
  } catch {
    // The current tab continues to work with its in-memory state.
  }
}

const state = {
  user: null, demo: false, messages: new Map(), cursor: null,
  token: remote ? stored(sessionStorage, tokenKey) : null,
  generation: 0, refreshing: false, sending: false, registering: false, demoSeed: []
};

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function api(path, body) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (state.token) headers.Authorization = "Bearer " + state.token;
  let response;
  try {
    response = await fetch(remote + "/api/" + path, {
      method: body === undefined ? "GET" : "POST", headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: remote ? "omit" : "same-origin", cache: "no-store",
      signal: AbortSignal.timeout(8000)
    });
  } catch {
    throw new ApiError(0, "Нет связи с сервером. Проверьте подключение и повторите.");
  }
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    throw new ApiError(response.status, data?.error ?? "Сервер вернул неожиданный ответ.");
  }
  return data;
}

function status(mode, copy) {
  el("network").dataset.mode = mode;
  el("network").lastElementChild.textContent = copy;
}

function errorAt(id, message) {
  el(id).hidden = !message;
  el(id).textContent = message;
}

function editAuth(registering) {
  state.registering = registering;
  el("name-field").hidden = !registering;
  el("name").disabled = !registering;
  el("name").required = registering;
  el("password").autocomplete = registering ? "new-password" : "current-password";
  el("auth-title").textContent = registering ? "Создание аккаунта" : "Вход в чат";
  el("auth-copy").textContent = registering ? "Выберите имя, которое увидят участники чата." : "Войдите, чтобы продолжить переписку.";
  el("auth-submit").textContent = registering ? "Зарегистрироваться" : "Войти";
  el("auth-toggle").textContent = registering ? "Уже есть аккаунт? Войти" : "Создать аккаунт";
  errorAt("auth-error", "");
}

function showAuth(message = "") {
  state.generation++;
  state.user = null;
  state.refreshing = false;
  state.sending = false;
  state.cursor = null;
  state.messages.clear();
  state.token = null;
  if (remote) stored(sessionStorage, tokenKey, null);
  el("workspace").hidden = true;
  el("messages").replaceChildren();
  el("message-form").reset();
  updateComposer();
  editAuth(false);
  el("auth").hidden = false;
  errorAt("auth-error", message);
}

function initials(name) {
  return name.trim().split(/\s+/).slice(0, 2).map(part => [...part][0]).join("").toUpperCase();
}

function avatar(name, id) {
  const node = document.createElement("span");
  node.className = "avatar";
  node.dataset.tone = String(Number(id) % 4);
  node.setAttribute("aria-hidden", "true");
  node.textContent = initials(name);
  return node;
}

function messageList(values) {
  const records = document.createDocumentFragment();
  let currentDay;
  for (const entry of values) {
    const date = new Date(entry.createdAt);
    const day = dayFormat.format(date);
    if (day !== currentDay) {
      const divider = document.createElement("li");
      divider.className = "day";
      divider.textContent = day;
      records.append(divider);
      currentDay = day;
    }
    const row = document.createElement("li");
    row.className = entry.authorId === state.user.id ? "message mine" : "message";
    const content = document.createElement("div");
    content.className = "message-content";
    const header = document.createElement("div");
    header.className = "message-meta";
    const author = document.createElement("strong");
    author.textContent = entry.author;
    const time = document.createElement("time");
    time.dateTime = entry.createdAt;
    time.textContent = timeFormat.format(date);
    header.append(author, time);
    const bubble = document.createElement("p");
    bubble.className = "bubble";
    bubble.textContent = entry.text;
    content.append(header, bubble);
    row.append(avatar(entry.author, entry.authorId), content);
    records.append(row);
  }
  return records;
}

function renderMessages(forceScroll) {
  const feed = el("timeline");
  const values = [...state.messages.values()].sort((a, b) => a.id - b.id);
  const position = feed.scrollTop;
  const nearBottom = feed.scrollHeight - feed.clientHeight - position < 90;
  el("messages").replaceChildren(messageList(values));
  const recent = values.at(-1);
  el("preview").textContent = recent?.text ?? "Переписка участников";
  el("preview-time").textContent = recent ? timeFormat.format(new Date(recent.createdAt)) : "";
  el("preview-time").dateTime = recent?.createdAt ?? "";
  el("empty").hidden = Boolean(recent);
  const authors = new Map([[state.user.id, state.user.name]]);
  for (const entry of values) authors.set(entry.authorId, entry.author);
  el("authors-count").textContent = String(authors.size);
  el("authors").replaceChildren(...Array.from(authors, ([id, name]) => {
    const row = document.createElement("li");
    const text = document.createElement("span");
    text.textContent = name;
    row.append(avatar(name, id), text);
    return row;
  }));
  feed.scrollTop = forceScroll || nearBottom ? feed.scrollHeight : position;
}

function mergeMessages(messages, forceScroll = false) {
  let changed = false;
  for (const entry of messages) {
    if (!state.messages.has(entry.id)) {
      state.messages.set(entry.id, entry);
      changed = true;
    }
  }
  if (changed || forceScroll) renderMessages(forceScroll);
}

function localMessages() {
  try {
    const result = JSON.parse(stored(localStorage, demoKey) || "[]");
    return Array.isArray(result) ? result : [];
  } catch {
    return [];
  }
}

function showHistoryError(message) {
  el("history-error").hidden = !message;
  el("history-error-copy").textContent = message;
  if (message) el("empty").hidden = true;
}

async function refresh(force = false) {
  if (!state.user || state.refreshing) return;
  const generation = state.generation;
  state.refreshing = true;
  if (force) {
    showHistoryError("");
    el("loading").hidden = false;
    el("empty").hidden = true;
  }
  try {
    if (state.demo) {
      mergeMessages([...state.demoSeed, ...localMessages()], force);
      status("demo", "Демо-режим");
    } else {
      const suffix = state.cursor === null ? "" : "?after=" + state.cursor;
      const data = await api("messages/" + suffix);
      if (state.generation !== generation) return;
      if (data.messages.length) state.cursor = data.messages.at(-1).id;
      else if (state.cursor === null) state.cursor = 0;
      mergeMessages(data.messages, force);
      status("online", "На связи");
    }
    el("loading").hidden = true;
    showHistoryError("");
    el("empty").hidden = state.messages.size !== 0;
  } catch (error) {
    if (state.generation !== generation) return;
    if (error.status === 401) {
      showAuth(error.message);
    } else {
      el("loading").hidden = true;
      showHistoryError(error.message);
      status("error", "Проблема связи");
    }
  } finally {
    if (state.generation === generation) state.refreshing = false;
  }
}

function openChat(user) {
  state.generation++;
  state.user = user;
  state.cursor = null;
  el("auth-form").reset();
  el("auth").hidden = true;
  el("workspace").hidden = false;
  el("workspace").dataset.view = "inbox";
  el("profile-avatar").textContent = initials(user.name);
  el("profile-name").textContent = user.name;
  el("profile-note").textContent = state.demo ? "Локальное демо" : "Участник";
  el("mode-note").textContent = state.demo ? "Демонстрационная история и новые сообщения хранятся в этом браузере." : "История обновляется автоматически.";
  el("logout").hidden = state.demo;
  errorAt("send-error", "");
  updateComposer();
  void refresh(true);
}

function updateComposer() {
  const textarea = el("message");
  el("count").textContent = String(textarea.value.length);
  const lines = textarea.value.split("\n").length;
  textarea.rows = Math.min(4, lines);
  el("send").disabled = state.sending || textarea.value.trim().length === 0;
}

function showDetails(open) {
  el("details").classList.toggle("open", open);
  el("show-info").setAttribute("aria-expanded", String(open));
  if (open) el("close-info").focus();
  else if (el("show-info").offsetWidth) el("show-info").focus();
}

el("auth-toggle").addEventListener("click", () => editAuth(!state.registering));
el("auth-form").addEventListener("submit", async event => {
  event.preventDefault();
  errorAt("auth-error", "");
  const submit = el("auth-submit");
  submit.disabled = true;
  el("auth-toggle").disabled = true;
  try {
    const data = await api("auth/" + (state.registering ? "register/" : "login/"), {
      name: el("name").value, email: el("email").value, password: el("password").value
    });
    if (remote) {
      state.token = data.sessionToken;
      stored(sessionStorage, tokenKey, state.token);
    }
    openChat(data.user);
  } catch (error) {
    errorAt("auth-error", error.message);
  } finally {
    submit.disabled = false;
    el("auth-toggle").disabled = false;
  }
});
el("logout").addEventListener("click", async () => {
  el("logout").disabled = true;
  try {
    await api("auth/logout/", {});
    showDetails(false);
    showAuth();
    el("email").focus();
  } catch (error) {
    errorAt("send-error", error.message);
  } finally {
    el("logout").disabled = false;
  }
});
el("channel").addEventListener("click", () => {
  el("workspace").dataset.view = "conversation";
  el("conversation").focus();
  el("timeline").scrollTop = el("timeline").scrollHeight;
});
el("back").addEventListener("click", () => {
  showDetails(false);
  el("workspace").dataset.view = "inbox";
  el("channel").focus();
});
el("show-info").addEventListener("click", () => showDetails(!el("details").classList.contains("open")));
el("close-info").addEventListener("click", () => showDetails(false));
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && el("details").classList.contains("open")) showDetails(false);
});
el("retry").addEventListener("click", () => void refresh(true));
el("message").addEventListener("input", updateComposer);
el("message").addEventListener("keydown", event => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing && !matchMedia("(pointer: coarse)").matches) {
    event.preventDefault();
    if (!el("send").disabled) el("message-form").requestSubmit();
  }
});
el("message-form").addEventListener("submit", async event => {
  event.preventDefault();
  const generation = state.generation;
  const textarea = el("message");
  const original = textarea.value;
  const value = original.trim();
  if (state.sending || !value || !state.user) return;
  state.sending = true;
  updateComposer();
  errorAt("send-error", "");
  try {
    let entry;
    if (state.demo) {
      entry = {
        id: Date.now() * 1000 + Math.floor(Math.random() * 1000), text: value,
        authorId: state.user.id, author: state.user.name, createdAt: new Date().toISOString()
      };
      stored(localStorage, demoKey, JSON.stringify([...localMessages(), entry].slice(-100)));
    } else {
      const data = await api("messages/", { text: value });
      entry = data.message;
    }
    if (state.generation !== generation) return;
    mergeMessages([entry], true);
    if (textarea.value === original) textarea.value = "";
    el("announcement").textContent = "Сообщение отправлено.";
    if (!matchMedia("(pointer: coarse)").matches) textarea.focus();
  } catch (error) {
    if (state.generation !== generation) return;
    if (error.status === 401) {
      showAuth(error.message);
    } else {
      errorAt("send-error", error.message);
    }
  } finally {
    if (state.generation === generation) {
      state.sending = false;
      updateComposer();
    }
  }
});
window.addEventListener("storage", event => {
  if (state.demo && event.key === demoKey) void refresh();
});
setInterval(() => {
  if (!state.demo && state.user && !document.hidden) void refresh();
}, 3000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && state.user) void refresh();
});

async function start() {
  if (new URLSearchParams(location.search).get("view") === "about") {
    el("about").hidden = false;
    el("network").hidden = true;
    el("conversation").tabIndex = -1;
    return;
  }

  if (!remote) {
    try {
      await api("health/");
    } catch (error) {
      if ([200, 404, 405].includes(error.status)) {
        state.demo = true;
        status("demo", "Демо-режим");
        try {
          const response = await fetch("./demo.json");
          if (!response.ok) throw Error();
          state.demoSeed = (await response.json()).messages;
        } catch {
          status("error", "Ошибка загрузки");
        }
        openChat({ id: 1, name: "Вы" });
        return;
      }
    }
  }
  try {
    const data = await api("auth/me/");
    status("online", "На связи");
    openChat(data.user);
  } catch (error) {
    const reachable = error.status === 401;
    status(reachable ? "online" : "error", reachable ? "На связи" : "Проблема связи");
    showAuth(reachable ? "" : error.message);
  }
}

void start();