import { api, avatarData, chatWallpaper, demoHistory, hasServer, saveToken, wallpaperImage } from "./client.js";

const el = id => document.getElementById(id);
const clock = new Intl.DateTimeFormat("ru", { hour: "2-digit", minute: "2-digit" });
const calendar = new Intl.DateTimeFormat("ru", { dateStyle: "long" });
const mobile = matchMedia("(max-width: 700px)");
const notesId = id => id.startsWith("notes-");
const demoStorageKey = "liniya-demo-notes";
const state = {
  user: null, demo: false, register: false, chats: [], chat: null,
  messages: new Map(), drafts: new Map(), attachments: new Map(), seen: new Map(), selected: new Set(),
  selecting: false, unreadOnly: false, preferences: {}, gallery: null,
  panels: [], view: "list", contacts: [], group: new Set(), groupPending: null, jump: false, edit: null, pending: null,
  history: null, list: null, more: false, generation: 0, avatarVersion: 0,
  reply: null, pins: [], pinVersion: 0, forward: null
};
const send = (path, method, data) => api(path, { method, data });
const path = (chat, resource = "") => "chats/" + chat.id + "/" + resource;

function errorAt(id, message = "") {
  el(id).hidden = !message;
  el(id).textContent = message;
}
const format = new Intl.DateTimeFormat("ru", { dateStyle: "medium", timeStyle: "short" });
const mediaTypes = new Set(["image/jpeg", "image/png", "image/gif", "image/webp", "video/mp4", "video/webm"]);
const isVideo = entry => entry.mediaType.startsWith("video/");
const mediaPath = entry => "media/" + entry.chatId + "/" + entry.id + "/";
const queuedThumbnails = new Set();
const thumbnailObserver = new IntersectionObserver(items => {
  for (const {target, isIntersecting} of items) {
    if (!isIntersecting) continue;
    thumbnailObserver.unobserve(target);
    queuedThumbnails.delete(target);
    void loadThumbnail(target);
  }
}, { rootMargin: "80px" });
const thumbnails = new Map();
let playing = null;
const mediaBlob = entry => entry.mediaBlob ?? api(mediaPath(entry), { blob: true });

async function loadThumbnail(image) {
  const generation = state.generation;
  try {
    const blob = await mediaBlob(image.messageMedia);
    if (!image.isConnected || state.generation !== generation) return;
    const url = URL.createObjectURL(blob);
    thumbnails.set(image, url);
    image.src = url;
  } catch {
    // The accessible file button remains available for a manual retry.
  }
}
function releaseThumbnails() {
  for (const image of queuedThumbnails) {
    if (image.isConnected) continue;
    thumbnailObserver.unobserve(image);
    queuedThumbnails.delete(image);
  }
  for (const [image, url] of thumbnails) {
    if (image.isConnected && !el("workspace").hidden) continue;
    URL.revokeObjectURL(url);
    thumbnails.delete(image);
  }
}
function fileButton(entry) {
  const control = button("", () => void openMediaFile(entry), "file-button", "file:" + entry.chatId + ":" + entry.id);
  if (isVideo(entry)) {
    control.append(label("span", "▶", "video-preview"));
  } else {
    const image = new Image();
    image.alt = "";
    image.messageMedia = entry;
    queuedThumbnails.add(image);
    thumbnailObserver.observe(image);
    control.append(image);
  }
  control.append(label("span", entry.mediaName, "file-name"));
  return control;
}
async function openMediaFile(entry) {
  const marker = {};
  playing = marker;
  el("media-file-title").textContent = entry.mediaName;
  errorAt("media-file-error");
  el("media-download").hidden = true;
  el("media-player").replaceChildren(label("p", "Загружаем файл…", "hint"));
  openPanel("media-dialog");
  try {
    const blob = await mediaBlob(entry);
    if (playing !== marker || !panelIs("media-dialog")) return;
    marker.url = URL.createObjectURL(blob);
    const player = document.createElement(isVideo(entry) ? "video" : "img");
    if (player.tagName === "VIDEO") { player.controls = true; player.playsInline = true; }
    else player.alt = entry.mediaName;
    player.src = marker.url;
    el("media-player").replaceChildren(player);
    el("media-download").href = marker.url;
    el("media-download").download = entry.mediaName;
    el("media-download").hidden = false;
  } catch (error) {
    if (playing !== marker) return;
    el("media-player").replaceChildren();
    report("media-file-error", error);
  }
}
const sidebar = el("chat-sidebar");
const panels = [...sidebar.parentElement.querySelectorAll(".side-panel")];
const currentPanel = () => state.panels.at(-1);
const panelIs = id => currentPanel() === id;
function paintPanel(focusId) {
  const panel = currentPanel();
  sidebar.hidden = Boolean(panel);
  for (const section of panels) section.hidden = section.id !== panel;
  el("workspace").dataset.view = panel ? "list" : state.view;
  el("rail-chats").setAttribute("aria-current", String(!panel || !["media-view", "media-dialog", "settings-dialog", "profile-dialog", "chat-settings", "notification-settings"].includes(panel)));
  el("rail-media").setAttribute("aria-current", String(["media-view", "media-dialog"].includes(panel)));
  el("profile").setAttribute("aria-current", String(["settings-dialog", "profile-dialog", "chat-settings", "notification-settings"].includes(panel)));
  releaseThumbnails();
  if (focusId) el(focusId).focus({preventScroll:true});
  else if (panel) {
    const heading = el(panel).querySelector("h2");
    heading.tabIndex = -1;
    heading.focus({preventScroll:true});
  }
}
function leavePanel(id) {
  if (id === "forward-dialog") state.forward = null;
  if (id === "media-dialog") {
    if (playing?.url) URL.revokeObjectURL(playing.url);
    playing = null;
    el("media-player").replaceChildren();
  }
  if (id === "media-view") {
    state.gallery = null;
    el("media-grid").replaceChildren();
  }
  if (id === "profile-dialog") {
    state.avatarVersion++;
    el("profile-form").querySelector('button[type="submit"]').disabled = false;
  }
}
function openPanel(id, focusId) {
  if (narrowDetails.matches) closeDetails();
  if (currentPanel() !== id) state.panels.push(id);
  paintPanel(focusId);
}
function closePanel() {
  leavePanel(state.panels.pop());
  paintPanel(state.panels.length ? "" : "chat-search");
}
function returnToChats(view = state.view, focus = false) {
  closeDetails();
  for (const id of state.panels.splice(0).reverse()) leavePanel(id);
  state.view = view;
  paintPanel(focus ? "chat-search" : "");
}
function openGallery(chatId = "") {
  if (state.panels.includes("media-view")) {
    returnToChats();
  }
  state.galleryChat = chatId;
  el("media-title").textContent = chatId ? "Медиафайлы чата" : "Медиафайлы";
  el("media-empty").hidden = true;
  openPanel("media-view");
  void loadGallery();
}

async function loadGallery(append = false) {
  if (state.gallery?.loading || el("media-view").hidden) return;
  const previous = append ? state.gallery?.last : null;
  const marker = { loading: true, last: previous };
  state.gallery = marker;
  el("media-more").hidden = true;
  errorAt("media-error");
  try {
    const params = new URLSearchParams();
    if (previous) params.set("before", previous);
    if (state.galleryChat) params.set("chat", state.galleryChat);
    const {items, more} = state.demo ? demoMedia(state.galleryChat, previous) : await api("media/?" + params);
    if (state.gallery !== marker) return;
    for (const entry of items) {
      const row = label("li", "", "media-card");
      row.append(fileButton(entry), label("small", entry.title + " · " + format.format(new Date(entry.createdAt))));
      el("media-grid").append(row);
    }
    marker.last = items.at(-1)?.id ?? previous;
    el("media-more").hidden = !more;
    el("media-empty").hidden = Boolean(marker.last);
  } catch (error) {
    if (state.gallery !== marker) return;
    report("media-error", error);
    el("media-more").hidden = false;
  } finally { marker.loading = false; }
}

const menuToggle = el("chat-menu-toggle");
function setMenu(open) {
  el("chat-menu").hidden = !open;
  menuToggle.setAttribute("aria-expanded", String(open));
}
function selectMode(value) {
  state.selected.clear();
  state.selecting = value;
  el("selection").hidden = !value;
  renderChats();
}
function selectRow(chat) {
  if (!state.selecting) { selectChat(chat, true); return; }
  if (state.selected.has(chat.id)) state.selected.delete(chat.id);
  else state.selected.add(chat.id);
  renderChats();
}
function changeFilter(unread) {
  state.unreadOnly = unread;
  el("filter-unread").setAttribute("aria-pressed", String(unread));
  el("filter-all").setAttribute("aria-pressed", String(!unread));
  renderChats();
}
async function markChats(chats, explicit = false) {
  const generation = state.generation;
  try {
    for (let i = 0; i < chats.length; i += 200) {
      if (state.generation !== generation) return;
      await send("chats/read/", "POST", {chats: chats.slice(i, i + 200)});
    }
    if (state.generation !== generation) return;
    if (explicit) {
      selectMode(false);
      el("chat-feedback").textContent = "Отмечено как прочитанное.";
    }
    state.list = null;
    void refreshChats();
  } catch (error) {
    if (state.generation !== generation) return;
    for (const chat of chats) {
      if (state.seen.get(chat.id) === chat.lastId) state.seen.delete(chat.id);
    }
    if (explicit) report("list-error", error);
  }
}
function markVisible(id, items) {
  const lastId = items.at(-1)?.id;
  if (!lastId || state.demo || notesId(id) || document.hidden || state.jump ||
    (mobile.matches && el("workspace").dataset.view !== "chat") || lastId <= (state.seen.get(id) ?? 0)) return;
  state.seen.set(id, lastId);
  void markChats([{id, lastId}]);
}

function readPreferences() {
  try { return JSON.parse(localStorage.getItem("liniya-preferences:" + state.user.id)) ?? {}; }
  catch { return {}; }
}
function applyPreferences() {
  el("workspace").classList.toggle("compact", Boolean(state.preferences.compact));
  el("compact-setting").checked = Boolean(state.preferences.compact);
  el("enter-setting").checked = state.preferences.enter !== false;
  el("sound-setting").checked = Boolean(state.preferences.sound);
}
let soundContext;
function chime() {
  if (!soundContext || soundContext.state !== "running") return;
  const osc = soundContext.createOscillator();
  const gain = soundContext.createGain();
  const now = soundContext.currentTime;
  osc.frequency.value = 520;
  gain.gain.setValueAtTime(.055, now);
  gain.gain.exponentialRampToValueAtTime(.001, now + .15);
  osc.connect(gain).connect(soundContext.destination);
  osc.start(now);
  osc.stop(now + .16);
}
function prepareSound() {
  if (!state.preferences.sound) return;
  try {
    soundContext ??= new AudioContext();
    if (soundContext.state !== "running") void soundContext.resume().catch(() => {});
  } catch { /* Audio may be unavailable in the browser. */ }
}
for (const [id, key] of [["compact-setting", "compact"], ["enter-setting", "enter"], ["sound-setting", "sound"]]) {
  el(id).addEventListener("change", () => {
    state.preferences[key] = el(id).checked;
    try { localStorage.setItem("liniya-preferences:" + state.user.id, JSON.stringify(state.preferences)); } catch {}
    if (key === "sound") prepareSound();
    applyPreferences();
  });
}

function mediaData(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ name: file.name, type: file.type, content: reader.result.split(",")[1] });
    reader.onerror = () => reject(Error("Не удалось прочитать файл."));
    reader.readAsDataURL(file);
  });
}
function report(id, error) {
  if (error.status === 401 && state.user && !state.demo) showAccount(error.message);
  else errorAt(id, error.message);
}
function label(tag, text, cls = "") {
  const node = document.createElement(tag);
  node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
function button(text, fn, cls = "plain", key = "") {
  const node = label("button", text, cls);
  node.type = "button";
  if (key) node.dataset.key = key;
  node.addEventListener("click", fn);
  return node;
}
function replace(container, rows) {
  const key = document.activeElement?.dataset.key;
  container.replaceChildren(...rows);
  if (key && document.activeElement === document.body) {
    [...container.querySelectorAll("button")].find(node => node.dataset.key === key)?.focus({ preventScroll: true });
  }
}
function picture(container, user) {
  container.replaceChildren();
  const demoMark = user.avatar === "linechat-mark";
  container.classList.toggle("demo-avatar", demoMark);
  if (demoMark) {
    container.append(label("span", "", "logo"));
  } else if (user.avatar) {
    const image = new Image();
    image.src = user.avatar;
    image.alt = "";
    container.append(image);
  } else {
    container.textContent = user.name.trim().split(/\s+/).slice(0, 2).map(piece => [...piece][0]).join("").toUpperCase();
  }
}
function avatar(user) {
  const node = label("span", "", "avatar");
  node.setAttribute("aria-hidden", "true");
  picture(node, user);
  return node;
}
function busy(form, fn) {
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const submit = form.querySelector('button[type="submit"]');
    if (submit.disabled) return;
    submit.disabled = true;
    try { await fn(); } finally { submit.disabled = false; }
  });
}
function authMode(register) {
  state.register = register;
  el("account-title").textContent = register ? "Регистрация" : "Вход";
  el("account-submit").textContent = register ? "Зарегистрироваться" : "Войти";
  el("toggle-account").textContent = register ? "Уже есть аккаунт" : "Создать аккаунт";
  el("nickname-field").hidden = !register;
  el("account-name").disabled = !register;
  el("account-name").required = register;
  el("account-password").autocomplete = register ? "new-password" : "current-password";
  revealSecret(el("account-password"), false);
  errorAt("account-error");
}
function showHeader(view) {
  const landing = view === "landing";
  el("site-header").dataset.mode = view;
  el("landing-nav").hidden = !landing;
  el("source-link").hidden = !landing;
  el("app-project-link").hidden = view !== "account" && view !== "workspace";
  el("open-account").hidden = !landing && view !== "demo-workspace";
}
function showAccount(message = "") {
  state.generation++;
  state.demo = false;
  state.user = state.chat = state.list = null;
  refreshWallpaper();
  state.chats = [];
  state.messages.clear();
  state.drafts.clear();
  state.attachments.clear();
  state.seen.clear();
  setMenu(false);
  selectMode(false);
  state.contacts = [];
  state.groupPending = null;
  state.search = state.jumpRequest = null;
  state.reply = null;
  setPins([]);
  closeMessageMenu();
  returnToChats("list");
  setRoomMenu(false);
  state.history?.abort();
  state.history = state.pending = null;
  saveToken(null);
  el("workspace").hidden = true;
  replace(el("messages"), []);
  releaseThumbnails();
  el("demo-account").hidden = true;
  el("account").hidden = false;
  el("account-form").reset();
  showHeader("account");
  authMode(false);
  errorAt("account-error", message);
}
function renderProfile() {
  picture(el("profile-avatar"), state.user);
  el("settings-name").textContent = state.user.name;
  el("settings-email").textContent = state.user.email;
}
function showWorkspace(user) {
  state.generation++;
  state.user = user;
  el("account").hidden = true;
  el("demo-account").hidden = true;
  el("workspace").hidden = false;
  el("workspace").dataset.view = "list";
  el("room").hidden = true;
  el("no-chat").hidden = false;
  el("chat-search").value = "";
  showHeader(state.demo ? "demo-workspace" : "workspace");
  el("profile").hidden = state.demo;
  el("create").hidden = state.demo;
  el("new-group").hidden = state.demo;
  returnToChats("list");
  changeFilter(false);
  state.preferences = readPreferences();
  applyPreferences();
  if (state.demo) return;
  renderProfile();
  void refreshChats(true);
}
function renderChats() {
  const query = el("chat-search").value.trim().toLocaleLowerCase("ru");
  const unread = state.chats.filter(chat => chat.unread).length;
  for (const id of ["unread-count", "rail-unread"]) {
    el(id).textContent = unread ? String(unread) : "";
    el(id).hidden = !unread;
  }
  el("read-selected").disabled = !state.selected.size;
  const matches = state.chats.filter(chat => (!state.unreadOnly || chat.unread) && chat.title.toLocaleLowerCase("ru").includes(query));
  el("no-rooms").textContent = state.unreadOnly ? "Непрочитанных чатов нет." : "Чаты не найдены.";
  el("no-rooms").hidden = matches.length > 0;
  replace(el("rooms"), matches.map(chat => {
    const row = label("li", "");
    const item = button("", () => selectRow(chat), "chat", "chat:" + chat.id);
    if (state.chat?.id === chat.id) item.setAttribute("aria-current", "true");
    if (state.selecting) {
      const checked = state.selected.has(chat.id);
      item.setAttribute("aria-pressed", String(checked));
      item.append(label("span", checked ? "✓" : "", "selection-mark"));
    }
    const glyph = chat.peerId ? avatar({name:chat.title, avatar:chat.peerAvatar}) : label("span", [...chat.title][0].toUpperCase(), "chat-glyph");
    glyph.setAttribute("aria-hidden", "true");
    const text = label("span", "", "truncate");
    text.append(label("strong", chat.title), label("small", chat.lastText || "Нет сообщений"));
    item.append(glyph, text);
    if (chat.lastAt) {
      const time = label("time", clock.format(new Date(chat.lastAt)));
      time.dateTime = chat.lastAt;
      item.append(time);
    }
    if (chat.favorite) {
      const star = label("span", "★", "favorite-marker");
      star.setAttribute("aria-label", "В избранном");
      item.append(star);
    }
    if (chat.unread) item.append(label("span", String(chat.unread), "unread-badge"));
    row.append(item);
    return row;
  }));
}
function roomHeading() {
  el("room-title").textContent = state.chat.title;
  const chat = state.chat;
  el("room-type").textContent = notesId(chat.id) ? "Личные заметки" : chat.isGroup ? "Группа" : chat.peerId ? "Личная переписка" : "Частный";
  const avatarKey = JSON.stringify([chat.title,chat.peerAvatar]);
  if (el("room-avatar").dataset.key !== avatarKey) {
    picture(el("room-avatar"), {name:chat.title, avatar:chat.peerAvatar});
    el("room-avatar").dataset.key = avatarKey;
  }
  el("room").dataset.theme = chat.theme || "graphite";
  el("room-blocked").hidden = !chat.blocked;
  el("composer").hidden = Boolean(chat.blocked);
  el("room-block").hidden = !chat.peerId;
  el("room-block").textContent = chat.blocked ? "Разблокировать" : "Заблокировать";
  el("room-delete").hidden = notesId(chat.id);
  el("room-favorite-button").textContent = chat.favorite ? "Убрать из избранного" : "Добавить в избранное";
  if (detailsChat === chat.id) el("info-name").textContent = chat.title;
}
async function refreshChats(initial = false) {
  if (!state.user || state.demo || state.list) return;
  const marker = {};
  state.list = marker;
  try {
    const response = await api("chats/");
    const chats = response.chats.filter(chat => chat.id !== "general");
    if (state.list !== marker) return;
    const chat = chats.find(item => item.id === state.chat?.id);
    if (chat) { state.chat = chat; roomHeading(); }
    if (JSON.stringify(chats) !== JSON.stringify(state.chats)) {
      if (!initial && state.preferences.sound && state.chats.length && chats.some(next => {
        const last = state.chats.find(old => old.id === next.id);
        return !next.muted && next.unread > (last?.unread ?? 0) && next.lastId > (last?.lastId ?? 0);
      })) chime();
      state.chats = chats;
      renderChats();
    }
    errorAt("list-error");
    if (initial && !mobile.matches && !state.chat && !currentPanel() && chats.length) selectChat(chats[0]);
  } catch (error) {
    if (state.list === marker) report("list-error", error);
  } finally {
    if (state.list === marker) state.list = null;
  }
}
function updateComposer() {
  const input = el("message");
  input.rows = Math.min(input.value.split("\n").length, 4);
  const file = state.edit ? null : state.attachments.get(state.chat?.id);
  el("attachment-preview").hidden = !file;
  el("attachment-name").textContent = file?.name ?? "";
  el("attach").disabled = Boolean(state.edit || state.pending);
  el("send").disabled = Boolean(state.pending) || (!input.value.trim() && !file && !state.edit?.mediaType);
  el("send").textContent = state.edit ? "Сохранить" : "Отправить";
  el("editing").hidden = !state.edit;
  el("replying").hidden = Boolean(state.edit) || !state.reply;
  el("reply-author").textContent = state.reply ? "Ответ · " + state.reply.author : "";
  el("reply-preview").textContent = state.reply ? messagePreview(state.reply) : "";
}
function stopEdit() {
  state.edit = null;
  el("message").value = state.drafts.get(state.chat?.id) ?? "";
  updateComposer();
}
function selectChat(chat, focus = false) {
  returnToChats("chat");
  setRoomMenu(false);
  closeMessageMenu();
  if (chat.id !== state.chat?.id || state.jump) {
    state.history?.abort();
    state.history = state.pending = null;
    state.chat = chat;
    refreshWallpaper();
    state.jump = false;
    state.jumpRequest = null;
    el("room-latest").hidden = true;
    state.messages = new Map();
    state.more = false;
    state.reply = null;
    setPins([]);
    showPinList(false);
    errorAt("message-action-error");
    stopEdit();
    roomHeading();
    errorAt("send-error");
    showHistoryError();
    replace(el("messages"), []);
    releaseThumbnails();
    el("older").hidden = el("empty").hidden = true;
    el("older").disabled = false;
    el("loading").hidden = true;
  }
  el("room").hidden = false;
  el("no-chat").hidden = true;
  roomHeading();
  renderChats();
  if (focus) el("room-title").focus();
  if (!state.messages.size) void refreshHistory("initial");
  else markVisible(chat.id, [...state.messages.values()].sort((a, b) => a.id - b.id));
}
function showHistoryError(message = "") {
  el("history-error").hidden = !message;
  el("history-error-text").textContent = message;
}
const messagePreview = entry => entry.text || entry.mediaName || "Вложение";
const quote = ({id, author, text, mediaName}) => ({id, author, text, mediaName});
const iconPaths = {
  more: "m5 7 4 4 4-4",
  copy: "M6 13H4.5a1 1 0 0 1-1-1V3.5a1 1 0 0 1 1-1H12a1 1 0 0 1 1 1V5M7 6.5a1 1 0 0 1 1-1h6.5a1 1 0 0 1 1 1V15a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1Z",
  forward: "m10.5 3 6 6-6 6v-4c-4 0-7.5 1-9 4 0-6 3.5-9 9-9Z",
  reply: "m7.5 3-6 6 6 6v-4c4 0 7.5 1 9 4 0-6-3.5-9-9-9Z",
  edit: "m3 12.5-.8 3.3 3.3-.8 9.2-9.2a1.8 1.8 0 0 0-2.5-2.5ZM10.8 4.7l2.5 2.5",
  pin: "m12 2 4 4-3 1-2 2v3l-1.6 1.6-5-5L6 7h3l2-2 1-3ZM2 16l5-5",
  delete: "M2.5 4.5h13M6 4.5V3a.8.8 0 0 1 .8-.8h4.4a.8.8 0 0 1 .8.8v1.5M4 4.5l1 10.7a.8.8 0 0 0 .8.8h6.4a.8.8 0 0 0 .8-.8l1-10.7M7.2 7.5v5.3m3.6-5.3v5.3"
};
function messageIcon(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 18 18");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.35");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const shape = document.createElementNS(ns, "path");
  shape.setAttribute("d", iconPaths[name]);
  svg.append(shape);
  return svg;
}
const messageMenu = label("div", "", "message-menu");
messageMenu.id = "message-menu";
messageMenu.popover = "manual";
messageMenu.setAttribute("role", "group");
messageMenu.setAttribute("aria-label", "Действия с сообщением");
document.body.append(messageMenu);
let menuAnchor = null;
function closeMessageMenu(focus = false) {
  if (!menuAnchor) return;
  const anchor = menuAnchor;
  menuAnchor = null;
  messageMenu.hidePopover();
  anchor.setAttribute("aria-expanded", "false");
  if (focus) anchor.focus({preventScroll:true});
}
function openMessageMenu(entry, anchor, point) {
  if (menuAnchor === anchor && !point) { closeMessageMenu(true); return; }
  closeMessageMenu();
  const chat = state.chat;
  const mine = entry.authorId === state.user.id;
  const pinned = state.pins.some(item => item.id === entry.id);
  const actions = [
    ["copy", "Копировать", async () => {
      try {
        await navigator.clipboard.writeText(messagePreview(entry));
        el("announce").textContent = "Скопировано.";
      } catch {
        if (state.chat?.id === chat.id) errorAt("message-action-error", "Не удалось скопировать сообщение.");
      }
    }],
    ["forward", "Переслать", () => openForward(entry)],
    ["reply", "Ответить", () => {
      stopEdit();
      state.reply = quote(entry);
      errorAt("send-error");
      updateComposer();
      el("message").focus();
    }, !chat.blocked],
    ["edit", "Изменить", () => {
      state.edit = entry;
      el("message").value = entry.text;
      errorAt("send-error");
      updateComposer();
      el("message").focus();
    }, mine && !entry.forwardedFrom && !chat.blocked],
    ["pin", pinned ? "Открепить" : "Прикрепить", () => void changePin(chat, entry, !pinned), !chat.blocked],
    ["delete", "Удалить", () => {
      el("delete-dialog").dataset.message = entry.id;
      errorAt("delete-error");
      openPanel("delete-dialog");
    }, mine]
  ];
  messageMenu.replaceChildren(...actions.filter(action => action[3] !== false).map(([name, text, run]) => {
    const control = button("", () => {
      closeMessageMenu(true);
      errorAt("message-action-error");
      void run();
    }, name === "delete" ? "plain danger" : "plain");
    control.append(messageIcon(name), label("span", text));
    return control;
  }));
  menuAnchor = anchor;
  anchor.setAttribute("aria-expanded", "true");
  messageMenu.showPopover();
  const rect = anchor.getBoundingClientRect();
  const left = point?.x ?? rect.right - messageMenu.offsetWidth;
  const top = point?.y ?? rect.bottom + 5;
  messageMenu.style.left = Math.max(8, Math.min(left, window.innerWidth - messageMenu.offsetWidth - 8)) + "px";
  messageMenu.style.top = Math.max(8, Math.min(top, window.innerHeight - messageMenu.offsetHeight - 8)) + "px";
  messageMenu.querySelector("button").focus({preventScroll:true});
}
messageMenu.addEventListener("keydown", event => {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
  const buttons = [...messageMenu.querySelectorAll("button")];
  const index = buttons.indexOf(document.activeElement);
  const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
    : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
  event.preventDefault();
  buttons[next].focus();
});
document.addEventListener("focusin", event => {
  if (menuAnchor && !messageMenu.contains(event.target) && event.target !== menuAnchor) closeMessageMenu();
});
el("timeline").addEventListener("scroll", () => closeMessageMenu());
window.addEventListener("resize", () => closeMessageMenu());

function showPinList(open) {
  el("pins-toggle").setAttribute("aria-expanded", String(open));
  el("pinned-list").hidden = !open;
}
function setPins(pins) {
  if (JSON.stringify(pins) === JSON.stringify(state.pins)) return;
  state.pins = pins;
  el("pinned").hidden = pins.length === 0;
  if (!pins.length) showPinList(false);
  el("pins-title").textContent = pins.length === 1 ? "Закреплённое сообщение" : "Закреплённые сообщения · " + pins.length;
  el("pins-preview").textContent = pins[0] ? messagePreview(pins[0]) : "";
  const chat = state.chat;
  replace(el("pinned-list"), pins.map(entry => {
    const item = label("li", "");
    const jump = button("", () => void jumpToMessage(chat, entry.id), "settings-link truncate", "pin:" + entry.id);
    jump.append(label("strong", entry.author), label("small", messagePreview(entry)));
    item.append(jump);
    return item;
  }));
}
el("pins-toggle").addEventListener("click", () => showPinList(el("pinned-list").hidden));
async function changePin(chat, entry, pinned) {
  const generation = state.generation;
  const version = ++state.pinVersion;
  try {
    const { pins } = state.demo ? changeDemoPin(chat, entry, pinned)
      : await send(path(chat, "pins/" + entry.id + "/"), "PATCH", { pinned });
    if (state.generation !== generation || state.chat?.id !== chat.id || state.pinVersion !== version) return;
    state.history?.abort();
    state.history = null;
    el("loading").hidden = true;
    el("older").disabled = false;
    setPins(pins);
    el("announce").textContent = pinned ? "Сообщение закреплено." : "Сообщение откреплено.";
  } catch (error) {
    if (state.generation === generation && state.chat?.id === chat.id) report("message-action-error", error);
  }
}

function messageRow(entry) {
  const chat = state.chat;
  const mine = entry.authorId === state.user?.id;
  const row = label("li", "", mine ? "message mine" : "message");
  row.dataset.messageId = entry.id;
  const article = label("article", "");
  const head = label("div", "", "message-head");
  const time = label("time", clock.format(new Date(entry.createdAt)));
  time.dateTime = entry.createdAt;
  if (!mine && chat.peerId === entry.authorId) head.append(avatar({name:entry.author, avatar:chat.peerAvatar}));
  head.append(label("strong", mine ? state.user.name : entry.author), time);
  article.append(head);
  if (entry.forwardedFrom) {
    article.append(label("span", "Переслано от " + entry.forwardedFrom, "forwarded-label"));
  }
  if (entry.replyTo) {
    const quoted = button("", () => void jumpToMessage(chat, entry.replyTo.id), "plain message-quote", "quote:" + entry.id);
    const preview = label("span", "", "truncate");
    preview.append(label("strong", entry.replyTo.author), label("small", messagePreview(entry.replyTo)));
    quoted.append(preview);
    article.append(quoted);
  }
  if (entry.mediaType) article.append(fileButton({ ...entry, chatId: chat.id }));
  if (entry.text) article.append(label("p", entry.text));
  if (entry.updatedAt) article.append(label("small", "изменено", "muted"));
  const actions = button("", () => openMessageMenu(entry, actions), "plain message-trigger", "actions:" + entry.id);
  actions.setAttribute("aria-label", "Действия с сообщением");
  actions.setAttribute("aria-controls", messageMenu.id);
  actions.setAttribute("aria-expanded", "false");
  actions.append(messageIcon("more"));
  article.addEventListener("contextmenu", event => {
    if (event.target.closest("a, video") || !document.getSelection().isCollapsed) return;
    event.preventDefault();
    const point = event.detail || event.clientX || event.clientY ? {x:event.clientX, y:event.clientY} : undefined;
    if (!point && menuAnchor === actions) return;
    openMessageMenu(entry, actions, point);
  });
  article.append(actions);
  row.append(article);
  return row;
}
function drawMessages(scroll = "", changed = true) {
  const timeline = el("timeline");
  const top = timeline.scrollTop;
  const height = timeline.scrollHeight;
  const nearBottom = height - timeline.clientHeight - top < 90;
  const entries = [...state.messages.values()].sort((a, b) => a.id - b.id);
  if (changed) {
    closeMessageMenu(messageMenu.contains(document.activeElement));
    const rows = [];
    let lastDay;
    for (const entry of entries) {
      const day = calendar.format(new Date(entry.createdAt));
      if (day !== lastDay) { rows.push(label("li", day, "day")); lastDay = day; }
      rows.push(messageRow(entry));
    }
    replace(el("messages"), rows);
    releaseThumbnails();
  }
  el("older").hidden = !state.more;
  el("empty").hidden = entries.length > 0;
  if (scroll === "older") timeline.scrollTop = timeline.scrollHeight - height + top;
  else if (scroll === "end" || nearBottom) timeline.scrollTop = timeline.scrollHeight;
}
async function refreshHistory(mode = "") {
  const chat = state.chat;
  if (!chat || state.history || state.pending || (state.jump && mode !== "older")) return;
  if (state.demo) {
    loadDemoChat(chat);
    drawMessages("end");
    return;
  }
  const controller = new AbortController();
  state.history = controller;
  let before = null;
  for (const id of state.messages.keys()) if (before === null || id < before) before = id;
  if (mode === "initial") el("loading").hidden = false;
  if (mode === "older") el("older").disabled = true;
  try {
    const query = mode === "older" ? "?before=" + before : "";
    const data = await api(path(chat, "messages/" + query), { signal: controller.signal });
    if (state.history !== controller) return;
    const updated = new Map(state.messages);
    const first = data.messages[0]?.id ?? 0;
    if (mode !== "older") {
      const boundary = data.more ? first : 0;
      for (const id of updated.keys()) if (id >= boundary) updated.delete(id);
    }
    for (const item of data.messages) updated.set(item.id, item);
    if (mode === "older" || !data.more || before === null || before >= first) state.more = data.more;
    const changed = updated.size !== state.messages.size || [...updated].some(([id, entry]) => {
      const previous = state.messages.get(id);
      return !previous || JSON.stringify(previous) !== JSON.stringify(entry);
    });
    state.messages = updated;
    setPins(data.pins ?? []);
    el("loading").hidden = true;
    showHistoryError();
    drawMessages(mode === "older" ? "older" : mode === "initial" ? "end" : "", changed || mode === "initial");
    if (mode !== "older") markVisible(chat.id, data.messages);
  } catch (error) {
    if (state.history !== controller) return;
    if (error.status === 401) showAccount(error.message);
    else showHistoryError(error.message);
  } finally {
    if (state.history === controller) state.history = null;
    if (!controller.signal.aborted) {
      el("loading").hidden = true;
      el("older").disabled = false;
    }
  }
}

function openProfile() {
  const { name, email, inviteCode } = state.user;
  el("profile-form").reset();
  el("profile-nick").value = name;
  el("profile-email").textContent = email;
  el("my-code").textContent = inviteCode ?? "";
  el("invite-code-box").hidden = !inviteCode;
  el("copy-code").textContent = "Копировать";
  el("avatar-preview").dataset.changed = "";
  picture(el("avatar-preview"), state.user);
  errorAt("profile-error");
  state.avatarVersion++;
  openPanel("profile-dialog");
}
function openTitle(chat) {
  el("title-dialog").dataset.chat = chat.id;
  el("title-heading").textContent = "Переименовать чат";
  el("title-input").value = chat.title;
  errorAt("title-error");
  openPanel("title-dialog");
  el("title-input").focus();
}
function openForward(entry) {
  state.forward = {source:state.chat.id, entry, destination:null, pending:false};
  el("forward-query").value = "";
  errorAt("forward-error");
  renderForward();
  openPanel("forward-dialog", "forward-query");
}
function renderForward() {
  const forward = state.forward;
  if (!forward) return;
  const query = el("forward-query").value.trim().toLocaleLowerCase("ru");
  const chats = state.chats.filter(chat => chat.title.toLocaleLowerCase("ru").includes(query));
  el("forward-empty").hidden = chats.length > 0;
  el("forward-form").querySelector('[type="submit"]').disabled = !forward.destination || forward.pending;
  replace(el("forward-chats"), chats.map(chat => {
    const row = label("li", "");
    const item = button("", () => {
      forward.destination = chat.id;
      renderForward();
    }, "settings-link", "forward-to:" + chat.id);
    item.disabled = Boolean(chat.blocked) || forward.pending;
    item.setAttribute("aria-pressed", String(forward.destination === chat.id));
    const caption = label("span", "", "truncate");
    caption.append(label("strong", chat.title));
    if (chat.id === forward.source) caption.append(label("small", "Текущий чат"));
    item.append(avatar({name:chat.title, avatar:chat.peerAvatar}), caption);
    row.append(item);
    return row;
  }));
}
el("forward-query").addEventListener("input", renderForward);
el("forward-form").addEventListener("submit", async event => {
  event.preventDefault();
  const forward = state.forward;
  if (!forward || forward.pending) return;
  const generation = state.generation;
  const destination = state.chats.find(chat => chat.id === forward.destination);
  if (!destination || destination.blocked) return;
  forward.pending = true;
  renderForward();
  errorAt("forward-error");
  try {
    const { message } = state.demo ? {message:forwardDemoMessage(destination, forward)}
      : await send(path(destination, "messages/"), "POST", {
      forward: { chatId: forward.source, messageId: forward.entry.id }
    });
    if (state.generation !== generation) return;
    if (state.forward === forward && panelIs("forward-dialog")) {
      selectChat(destination, true);
    }
    if (state.chat?.id === destination.id) {
      state.messages.set(message.id, message);
      drawMessages("end");
    }
    el("announce").textContent = "Сообщение переслано.";
    void refreshChats();
  } catch (error) {
    if (state.generation === generation && state.forward === forward) report("forward-error", error);
  } finally {
    forward.pending = false;
    if (state.forward === forward) renderForward();
  }
});
const narrowDetails = matchMedia("(max-width: 1000px)");
let detailsChat = null;
function closeDetails(focus = false) {
  if (!detailsChat) return;
  detailsChat = null;
  el("info-dialog").hidden = true;
  el("room-info").setAttribute("aria-expanded", "false");
  delete el("workspace").dataset.details;
  if (focus) el("room-menu-toggle").focus({preventScroll:true});
}
el("info-dialog").querySelector("[data-close-details]").addEventListener("click", () => closeDetails(true));

async function updateMembers(chat) {
  if (notesId(chat.id)) return;
  const { members } = state.demo ? {members:[{id:chat.peerId, name:chat.title, avatar:chat.peerAvatar}, state.user]}
    : await api(path(chat, "members/"));
  if (detailsChat !== chat.id) return;
  el("members").replaceChildren(...members.map(user => {
    const row = label("li", "");
    row.append(avatar(user), label("span", user.name));
    if (user.id === chat.ownerId) row.append(label("small", "Владелец", "muted"));
    return row;
  }));
}
async function openInfo() {
  const chat = state.chat;
  if (!chat) return;
  if (state.panels.length) returnToChats("chat");
  const owner = chat.ownerId === state.user.id;
  el("info-name").textContent = chat.title;
  el("info-heading").textContent = chat.peerId ? "Данные контакта" : "Данные чата";
  picture(el("info-avatar"), {name:chat.title, avatar:chat.peerAvatar});
  el("rename").hidden = !owner || Boolean(chat.peerId) || notesId(chat.id);
  el("invite-form").hidden = !owner || Boolean(chat.peerId) || (!state.user.canInvite && !chat.isGroup) || notesId(chat.id);
  el("personal-notes-note").hidden = !notesId(chat.id);
  el("invite-form").reset();
  el("info-status").textContent = "";
  el("members").replaceChildren();
  errorAt("info-error");
  detailsChat = chat.id;
  el("workspace").dataset.details = "open";
  el("room-info").setAttribute("aria-expanded", "true");
  el("info-dialog").hidden = false;
  el("info-heading").focus({preventScroll:true});
  try { await updateMembers(chat); }
  catch (error) { if (detailsChat === chat.id) report("info-error", error); }
}

function revealSecret(input, visible) {
  const control = document.querySelector('[data-secret="' + input.id + '"]');
  input.type = visible ? "text" : "password";
  control.textContent = visible ? "Скрыть" : "Показать";
  control.setAttribute("aria-pressed", String(visible));
}
for (const control of document.querySelectorAll("[data-secret]")) {
  control.addEventListener("click", () => {
    const input = el(control.dataset.secret);
    revealSecret(input, input.type === "password");
  });
}
el("toggle-account").addEventListener("click", () => authMode(!state.register));
busy(el("account-form"), async () => {
  errorAt("account-error");
  el("toggle-account").disabled = true;
  try {
    const data = Object.fromEntries(new FormData(el("account-form")));
    const result = await send("auth/" + (state.register ? "register/" : "login/"), "POST", data);
    saveToken(result.sessionToken);
    el("account-form").reset();
    revealSecret(el("account-password"), false);
    showWorkspace(result.user);
  } catch (error) {
    errorAt("account-error", error.message);
  } finally {
    el("toggle-account").disabled = false;
  }
});
el("menu-logout").addEventListener("click", async () => {
  if (state.demo) { location.assign("./?demo"); return; }
  try {
    await send("auth/logout/", "POST", {});
    showAccount();
    el("account-email").focus();
  } catch (error) { report("list-error", error); }
});
menuToggle.addEventListener("click", () => setMenu(el("chat-menu").hidden));
el("chat-menu").addEventListener("click", event => { if (event.target.closest("button")) setMenu(false); });
document.addEventListener("pointerdown", event => {
  if (menuAnchor && !messageMenu.contains(event.target) && !menuAnchor.contains(event.target)) closeMessageMenu();
  if (!event.target.closest(".inbox-tools")) setMenu(false);
  if (!event.target.closest(".room-tools")) setRoomMenu(false);
  if (state.user) prepareSound();
});
document.addEventListener("keydown", event => {
  if (event.key !== "Escape") return;
  if (menuAnchor) closeMessageMenu(true);
  else if (!el("chat-menu").hidden) { setMenu(false); menuToggle.focus(); }
  else if (!el("room-menu").hidden) { setRoomMenu(false); roomMenu.focus(); }
  else if (detailsChat && !currentPanel()) closeDetails(true);
  else if (currentPanel()) closePanel();
});
el("new-group").addEventListener("click", () => { returnToChats(); openGroup(); });
el("select-chats").addEventListener("click", () => {
  selectMode(!state.selecting);
  el("rooms").querySelector("button")?.focus();
});
el("cancel-selection").addEventListener("click", () => { selectMode(false); menuToggle.focus(); });
el("read-all").addEventListener("click", () => {
  void markChats(state.chats.filter(chat => chat.unread), true);
  menuToggle.focus();
});
el("read-selected").addEventListener("click", () => {
  void markChats(state.chats.filter(chat => state.selected.has(chat.id) && chat.unread), true);
  menuToggle.focus();
});
el("filter-all").addEventListener("click", () => changeFilter(false));
el("filter-unread").addEventListener("click", () => changeFilter(true));
el("rail-chats").addEventListener("click", () => returnToChats(mobile.matches ? "list" : state.view, true));
el("rail-media").addEventListener("click", () => { returnToChats(); openGallery(); });
el("media-more").addEventListener("click", () => void loadGallery(Boolean(state.gallery?.last)));
el("profile").addEventListener("click", () => {
  renderProfile();
  el("settings-search").value = "";
  el("settings-search").dispatchEvent(new Event("input"));
  returnToChats();
  openPanel("settings-dialog");
});
el("settings-search").addEventListener("input", () => {
  const query = el("settings-search").value.trim().toLocaleLowerCase("ru");
  let found = false;
  for (const link of el("settings-dialog").querySelectorAll(".settings-link")) {
    link.hidden = !link.textContent.toLocaleLowerCase("ru").includes(query);
    found ||= !link.hidden;
  }
  el("settings-empty").hidden = found;
});
for (const [id, open] of [
  ["settings-profile", openProfile],
  ["settings-chats", () => openPanel("chat-settings")],
  ["settings-notifications", () => openPanel("notification-settings")]
]) {
  el(id).addEventListener("click", open);
}
el("attach").addEventListener("click", () => el("attachment").click());
el("attachment").addEventListener("change", () => {
  const file = el("attachment").files[0];
  el("attachment").value = "";
  if (!file || !state.chat || state.edit) return;
  if (!mediaTypes.has(file.type) || !file.size || file.size > 8 * 1024 * 1024 || file.name.length > 180) {
    errorAt("send-error", "Выберите JPEG, PNG, GIF, WebP, MP4 или WebM размером до 8 МБ.");
    return;
  }
  state.attachments.set(state.chat.id, file);
  errorAt("send-error");
  updateComposer();
});
el("detach").addEventListener("click", () => { state.attachments.delete(state.chat.id); updateComposer(); });

el("profile-file").addEventListener("change", async () => {
  const file = el("profile-file").files[0];
  const version = ++state.avatarVersion;
  const submit = el("profile-form").querySelector('button[type="submit"]');
  if (!file) { submit.disabled = false; return; }
  errorAt("profile-error");
  submit.disabled = true;
  try {
    const value = await avatarData(file);
    if (state.avatarVersion !== version) return;
    el("avatar-preview").dataset.changed = value;
    picture(el("avatar-preview"), { ...state.user, avatar: value });
  } catch (error) {
    if (state.avatarVersion === version) errorAt("profile-error", error.message);
  } finally {
    if (state.avatarVersion === version) submit.disabled = false;
  }
});
el("reset-avatar").addEventListener("click", () => {
  state.avatarVersion++;
  el("profile-file").value = "";
  el("avatar-preview").dataset.changed = "clear";
  picture(el("avatar-preview"), { name: el("profile-nick").value || state.user.name });
  el("profile-form").querySelector('button[type="submit"]').disabled = false;
});
el("copy-code").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(state.user.inviteCode);
    el("copy-code").textContent = "Скопировано";
    errorAt("profile-error");
  } catch { errorAt("profile-error", "Скопируйте код из профиля вручную."); }
});
busy(el("profile-form"), async () => {
  errorAt("profile-error");
  const generation = state.generation;
  const changed = el("avatar-preview").dataset.changed;
  const data = { name: el("profile-nick").value };
  if (changed) data.avatar = changed === "clear" ? null : changed;
  try {
    const { user } = await send("profile/", "PATCH", data);
    if (state.generation !== generation) return;
    state.user = user;
    renderProfile();
    drawMessages();
    if (panelIs("profile-dialog")) closePanel();
  } catch (error) { report("profile-error", error); }
});
el("chat-search").addEventListener("input", renderChats);
el("create").addEventListener("click", openNewChat);
el("room-info").addEventListener("click", openInfo);
el("rename").addEventListener("click", () => {
  openTitle(state.chat);
});
busy(el("title-form"), async () => {
  errorAt("title-error");
  const id = el("title-dialog").dataset.chat;
  const generation = state.generation;
  const title = el("title-input").value;
  try {
    const { chat } = await send(path({ id }), "PATCH", { title });
    if (generation !== state.generation) return;
    state.list = null;
    state.chats = state.chats.map(item => item.id === id ? { ...item, ...chat } : item);
    if (panelIs("title-dialog")) closePanel();
    if (state.chat?.id === id) { state.chat = { ...state.chat, ...chat }; roomHeading(); }
    renderChats();
    void refreshChats();
  } catch (error) { report("title-error", error); }
});
busy(el("invite-form"), async () => {
  errorAt("info-error");
  const chat = state.chat;
  try {
    const { member } = await send(path(chat, "members/"), "POST", { code: el("invite-code").value });
    if (detailsChat !== chat.id) return;
    el("invite-form").reset();
    el("info-status").textContent = member.name + " добавлен в чат.";
    await updateMembers(chat);
  } catch (error) { report("info-error", error); }
});
el("back").addEventListener("click", () => {
  returnToChats("list", true);
});
for (const node of document.querySelectorAll("[data-close]")) node.addEventListener("click", closePanel);
el("retry").addEventListener("click", () => void refreshHistory("initial"));
el("older").addEventListener("click", () => void refreshHistory("older"));
el("cancel-edit").addEventListener("click", stopEdit);
el("cancel-reply").addEventListener("click", () => {
  state.reply = null;
  updateComposer();
  el("message").focus();
});
el("message").addEventListener("input", () => {
  if (!state.edit) state.drafts.set(state.chat.id, el("message").value);
  updateComposer();
});
el("message").addEventListener("keydown", event => {
  if (state.preferences.enter !== false && event.key === "Enter" && !event.shiftKey && !event.isComposing && !matchMedia("(pointer: coarse)").matches) {
    event.preventDefault();
    if (!el("send").disabled) el("composer").requestSubmit();
  }
});
el("composer").addEventListener("submit", async event => {
  event.preventDefault();
  const chat = state.chat;
  const input = el("message");
  const initial = input.value;
  const text = initial.trim();
  const edit = state.edit;
  const replyTo = edit ? null : state.reply;
  const file = edit ? null : state.attachments.get(chat?.id);
  if (!chat || chat.blocked || (!text && !file && !edit?.mediaType) || state.pending) return;
  const generation = state.generation;
  const marker = {};
  state.pending = marker;
  state.history?.abort();
  state.history = null;
  errorAt("send-error");
  updateComposer();
  try {
    let entry;
    if (state.demo) {
      entry = saveDemoMessage(chat, {text, replyToId:replyTo?.id, mediaBlob:file, mediaName:file?.name, mediaType:file?.type}, edit);
    } else {
      const resource = "messages/" + (edit ? edit.id + "/" : "");
      const data = file ? { text, media: await mediaData(file) } : { text };
      if (replyTo) data.replyToId = replyTo.id;
      if (state.generation !== generation) return;
      entry = (await send(path(chat, resource), edit ? "PATCH" : "POST", data)).message;
    }
    if (file && state.generation === generation && state.attachments.get(chat.id) === file) state.attachments.delete(chat.id);
    if (state.pending !== marker) {
      if (state.generation !== generation) return;
      if (!edit && state.drafts.get(chat.id) === initial) state.drafts.delete(chat.id);
      if (state.chat?.id === chat.id) void refreshHistory();
      return;
    }
    state.messages.set(entry.id, entry);
    if (state.demo) loadDemoChat(chat);
    if (edit && state.edit?.id === edit.id && input.value === initial) stopEdit();
    if (!edit && input.value === initial) { state.drafts.delete(chat.id); input.value = ""; }
    if (replyTo && state.reply === replyTo) state.reply = null;
    drawMessages(edit ? "" : "end");
    el("announce").textContent = edit ? "Сообщение изменено." : "Сообщение отправлено.";
    void refreshChats();
    if (edit && !state.demo) setPins(state.pins.map(pin => pin.id === entry.id ? quote(entry) : pin));
  } catch (error) {
    if (state.pending === marker) report("send-error", error);
  } finally {
    if (state.pending === marker) { state.pending = null; updateComposer(); }
  }
});
busy(el("delete-form"), async () => {
  const chat = state.chat;
  const generation = state.generation;
  const id = Number(el("delete-dialog").dataset.message);
  errorAt("delete-error");
  try {
    if (state.demo) deleteDemoMessage(chat, id);
    else await api(path(chat, "messages/" + id + "/"), { method: "DELETE" });
    if (state.generation !== generation || chat.id !== state.chat?.id) return;
    state.history?.abort();
    state.history = null;
    state.messages.delete(id);
    for (const [key, entry] of state.messages) {
      if (entry.replyTo?.id === id) state.messages.set(key, {...entry, replyTo:null});
    }
    if (state.reply?.id === id) { state.reply = null; updateComposer(); }
    setPins(state.pins.filter(entry => entry.id !== id));
    if (state.demo) loadDemoChat(chat);
    if (state.edit?.id === id) stopEdit();
    if (panelIs("delete-dialog")) closePanel();
    drawMessages();
    void refreshChats();
  } catch (error) { if (state.generation === generation) report("delete-error", error); }
});

function renderContacts() {
  const group = panelIs("group-panel");
  if (!group && !panelIs("new-chat-panel")) return;
  const query = el(group ? "group-search" : "contact-search").value.trim().toLocaleLowerCase("ru");
  const visible = state.contacts.filter(person => (!group || !person.blocked) && person.name.toLocaleLowerCase("ru").includes(query));
  const list = el(group ? "group-list" : "contact-list");
  replace(list, visible.map(person => {
    const row = label("li", "");
    const control = button("", () => {
      if (!group) { void openContact(person.id, control); return; }
      if (state.group.has(person.id)) state.group.delete(person.id);
      else if (state.group.size < 50) state.group.add(person.id);
      renderContacts();
    }, "settings-link", "contact:" + person.id);
    control.append(avatar(person), label("strong", person.name));
    if (group) {
      const checked = state.group.has(person.id);
      control.setAttribute("aria-pressed", String(checked));
      control.append(label("span", checked ? "✓" : "", "selection-mark"));
    }
    row.append(control);
    return row;
  }));
  el(group ? "group-empty" : "contact-empty").hidden = visible.length > 0;
  if (group) {
    el("group-selected").textContent = state.group.size ? "Выбрано: " + state.group.size : "Выберите участников из контактов.";
    el("group-submit").disabled = !state.group.size || Boolean(state.groupPending);
  }
}
async function loadContacts() {
  const generation = state.generation;
  const errorId = panelIs("group-panel") ? "group-error" : "contact-error";
  errorAt(errorId);
  try {
    const result = await api("contacts/");
    if (state.generation !== generation) return;
    state.contacts = result.contacts;
    renderContacts();
  } catch (error) {
    if (state.generation === generation) report(errorId, error);
  }
}
function openNewChat() {
  returnToChats();
  el("contact-search").value = "";
  openPanel("new-chat-panel", "contact-search");
  renderContacts();
  void loadContacts();
}
function openGroup() {
  state.group.clear();
  el("group-form").reset();
  openPanel("group-panel");
  renderContacts();
  void loadContacts();
}
function openNewContact() {
  el("contact-form").reset();
  errorAt("contact-form-error");
  openPanel("contact-panel", "contact-code");
}
async function openContact(id, control) {
  control.disabled = true;
  const generation = state.generation;
  try {
    const {chat} = await send("contacts/open/", "POST", {id});
    if (state.generation !== generation || !panelIs("new-chat-panel")) return;
    changeFilter(false);
    selectChat(chat, true);
    state.list = null;
    void refreshChats();
  } catch (error) {
    if (state.generation === generation) report("contact-error", error);
  } finally { control.disabled = false; }
}
busy(el("contact-form"), async () => {
  const generation = state.generation;
  errorAt("contact-form-error");
  try {
    await send("contacts/", "POST", Object.fromEntries(new FormData(el("contact-form"))));
    if (state.generation !== generation || !panelIs("contact-panel")) return;
    closePanel();
    void loadContacts();
  } catch (error) {
    if (state.generation === generation) report("contact-form-error", error);
  }
});
el("group-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (!state.group.size || state.groupPending) return;
  const marker = {};
  state.groupPending = marker;
  renderContacts();
  errorAt("group-error");
  const generation = state.generation;
  try {
    const {chat} = await send("chats/", "POST", {
      group:true, title:el("group-title").value, members:[...state.group]
    });
    if (state.generation !== generation || !panelIs("group-panel")) return;
    changeFilter(false);
    selectChat(chat, true);
    state.list = null;
    void refreshChats();
  } catch (error) {
    if (state.generation === generation) report("group-error", error);
  } finally {
    if (state.groupPending === marker) { state.groupPending = null; renderContacts(); }
  }
});
el("new-group-inline").addEventListener("click", openGroup);
el("new-contact").addEventListener("click", openNewContact);
el("group-add-contact").addEventListener("click", openNewContact);
el("contact-search").addEventListener("input", renderContacts);
el("group-search").addEventListener("input", renderContacts);

const roomMenu = el("room-menu-toggle");
function setRoomMenu(open) {
  el("room-menu").hidden = !open;
  roomMenu.setAttribute("aria-expanded", String(open));
}
function closeRoom() {
  closeMessageMenu();
  state.history?.abort();
  state.history = state.pending = null;
  state.chat = null;
  refreshWallpaper();
  state.jump = false;
  state.reply = null;
  state.jumpRequest = null;
  showPinList(false);
  setPins([]);
  state.messages.clear();
  replace(el("messages"), []);
  releaseThumbnails();
  el("room").hidden = true;
  el("no-chat").hidden = false;
  setRoomMenu(false);
  returnToChats("list", true);
  renderChats();
}
function displayPreferences(mode = "all") {
  errorAt("room-preferences-error");
  for (const key of ["mute", "favorite", "theme"]) {
    el("room-" + key + "-row").hidden = !["all", key].includes(mode);
  }
  el("room-muted").checked = Boolean(state.chat.muted);
  el("room-favorite").checked = Boolean(state.chat.favorite);
  el("room-theme").value = state.chat.theme || "graphite";
  el("wallpaper-status").textContent = "";
  errorAt("wallpaper-error");
  syncWallpaperControls();
  openPanel("room-preferences-panel");
}
const wallpaperKey = () => state.user && state.chat ? (state.demo ? "demo" : state.user.id) + ":" + state.chat.id : null;
let wallpaperURL = "";
let wallpaperVersion = 0;
let wallpaperBusy = false;
function syncWallpaperControls() {
  el("room-wallpaper").disabled = wallpaperBusy;
  el("wallpaper-reset").disabled = wallpaperBusy;
  el("wallpaper-reset").hidden = !wallpaperURL;
}
function showWallpaper(blob) {
  if (wallpaperURL) URL.revokeObjectURL(wallpaperURL);
  wallpaperURL = blob ? URL.createObjectURL(blob) : "";
  const timeline = el("timeline");
  if (wallpaperURL) timeline.style.setProperty("--chat-wallpaper", 'url("' + wallpaperURL + '")');
  else timeline.style.removeProperty("--chat-wallpaper");
  timeline.classList.toggle("has-wallpaper", Boolean(wallpaperURL));
  syncWallpaperControls();
}
async function refreshWallpaper() {
  const version = ++wallpaperVersion;
  const key = wallpaperKey();
  showWallpaper(null);
  if (!key) return;
  try {
    const blob = await chatWallpaper(key);
    if (version === wallpaperVersion && key === wallpaperKey()) showWallpaper(blob);
  } catch {
    if (version === wallpaperVersion) errorAt("wallpaper-error", "Хранилище изображений недоступно.");
  }
}
async function changeWallpaper(file) {
  const key = wallpaperKey();
  if (!key || wallpaperBusy) return;
  wallpaperBusy = true;
  syncWallpaperControls();
  errorAt("wallpaper-error");
  el("wallpaper-status").textContent = "";
  try {
    const blob = file ? await wallpaperImage(file) : null;
    await chatWallpaper(key, blob);
    if (key !== wallpaperKey()) return;
    wallpaperVersion++;
    showWallpaper(blob);
    el("wallpaper-status").textContent = file ? "Фон сохранён." : "Фон убран.";
  } catch (error) {
    if (key === wallpaperKey()) errorAt("wallpaper-error", error.message || "Не удалось изменить фон.");
  } finally {
    wallpaperBusy = false;
    syncWallpaperControls();
  }
}
el("room-wallpaper").addEventListener("change", event => {
  const file = event.target.files[0];
  event.target.value = "";
  if (file) void changeWallpaper(file);
});
el("wallpaper-reset").addEventListener("click", () => void changeWallpaper(null));

async function saveRoom(action, value) {
  const chat = state.chat;
  const generation = state.generation;
  const result = state.demo ? changeDemoRoom(chat, action, value)
    : await send(path(chat, "settings/"), "PATCH", {action, value});
  if (state.generation !== generation) return;
  if (state.chat?.id === chat.id) {
    if (action === "hide") closeRoom();
    else {
      state.chat = result.chat ?? chat;
      roomHeading();
      if (action === "clear") {
        state.history?.abort();
        state.history = null;
        state.jump = false;
        state.messages.clear();
        state.reply = null;
        stopEdit();
        setPins([]);
        state.more = false;
        el("room-latest").hidden = true;
        drawMessages();
        void refreshHistory("initial");
      }
    }
  }
  state.list = null;
  void refreshChats();
}
for (const [id, action] of [["room-muted", "mute"], ["room-favorite", "favorite"], ["room-theme", "theme"]]) {
  const input = el(id);
  input.addEventListener("change", async () => {
    const original = {...state.chat};
    input.disabled = true;
    errorAt("room-preferences-error");
    try { await saveRoom(action, input.type === "checkbox" ? input.checked : input.value); }
    catch (error) {
      report("room-preferences-error", error);
      if (input.type === "checkbox") input.checked = Boolean(original[action === "mute" ? "muted" : "favorite"]);
      else input.value = original.theme || "graphite";
    } finally { input.disabled = false; }
  });
}
function roomAction(action) {
  const dialog = el("room-action-panel");
  dialog.dataset.action = action;
  const [title, caption, buttonText] = {
    hide:["Удалить чат?", "Чат и его текущая история будут убраны из вашего списка. У собеседников переписка останется.", "Удалить у себя"],
    clear:["Очистить чат?", "Текущая история будет скрыта только для вас.", "Очистить у себя"],
    block:state.chat.blocked
      ? ["Разблокировать контакт?", "Вы снова сможете обмениваться личными сообщениями.", "Разблокировать"]
      : ["Заблокировать контакт?", "Вы не сможете отправлять друг другу личные сообщения.", "Заблокировать"]
  }[action];
  el("room-action-panel-heading").textContent = title;
  el("room-action-caption").textContent = caption;
  el("room-action-submit").textContent = buttonText;
  errorAt("room-action-error");
  openPanel("room-action-panel");
}
busy(el("room-action-form"), async () => {
  const action = el("room-action-panel").dataset.action;
  const id = state.chat.id;
  try {
    await saveRoom(action, action === "block" ? !state.chat.blocked : undefined);
    if (state.chat?.id === id && panelIs("room-action-panel")) closePanel();
  } catch (error) { report("room-action-error", error); }
});
roomMenu.addEventListener("click", () => setRoomMenu(el("room-menu").hidden));
el("room-menu").addEventListener("click", event => { if (event.target.closest("button")) setRoomMenu(false); });
el("room-close").addEventListener("click", closeRoom);
el("room-mute").addEventListener("click", () => displayPreferences("mute"));
el("room-theme-button").addEventListener("click", () => displayPreferences("theme"));
el("room-favorite-button").addEventListener("click", () => displayPreferences("favorite"));
el("info-preferences").addEventListener("click", () => displayPreferences());
el("info-theme").addEventListener("click", () => displayPreferences("theme"));
el("room-media").addEventListener("click", () => openGallery(state.chat.id));
el("room-block").addEventListener("click", () => roomAction("block"));
el("room-clear").addEventListener("click", () => roomAction("clear"));
el("room-delete").addEventListener("click", () => roomAction("hide"));

el("room-search").addEventListener("click", () => {
  state.search = null;
  el("room-query").value = "";
  el("room-results").replaceChildren();
  el("room-search-more").hidden = el("room-search-empty").hidden = true;
  errorAt("room-search-error");
  openPanel("room-search-panel", "room-query");
});
async function searchRoom(append = false) {
  const chat = state.chat;
  const q = append ? state.search?.q : el("room-query").value.trim();
  if (!q || !chat) return;
  const before = append ? state.search?.last : null;
  const marker = {q,last:before};
  state.search = marker;
  errorAt("room-search-error");
  el("room-search-empty").hidden = el("room-search-more").hidden = true;
  if (!append) el("room-results").replaceChildren();
  try {
    const params = new URLSearchParams({q});
    if (before) params.set("before", before);
    const {messages,more} = state.demo ? searchDemo(chat, q, before) : await api(path(chat, "search/?" + params));
    if (state.search !== marker || !panelIs("room-search-panel") || state.chat?.id !== chat.id) return;
    for (const entry of messages) {
      const row = label("li", "");
      const item = button("", () => void jumpToMessage(chat, entry.id, true), "settings-link result-row");
      item.append(label("strong", entry.text || entry.mediaName), label("small", entry.author + " · " + format.format(new Date(entry.createdAt))));
      row.append(item);
      el("room-results").append(row);
    }
    marker.last = messages.at(-1)?.id ?? before;
    el("room-search-empty").hidden = Boolean(marker.last);
    el("room-search-more").hidden = !more;
  } catch (error) {
    if (state.search === marker) report("room-search-error", error);
  }
}
el("room-search-form").addEventListener("submit", event => {event.preventDefault(); void searchRoom();});
el("room-search-more").addEventListener("click", () => void searchRoom(true));

async function jumpToMessage(chat, id, fromSearch = false) {
  const generation = state.generation;
  const marker = {};
  state.jumpRequest = marker;
  const current = () => state.generation === generation && state.chat?.id === chat.id &&
    state.jumpRequest === marker && (!fromSearch || panelIs("room-search-panel"));
  const errorId = fromSearch ? "room-search-error" : "message-action-error";
  errorAt(errorId);
  try {
    if (!state.messages.has(id)) {
      if (state.demo) throw Error("Сообщение больше недоступно.");
      const data = await api(path(chat, "messages/?before=" + (id + 1)));
      if (!current()) return;
      if (!data.messages.some(message => message.id === id)) throw Error("Сообщение больше недоступно.");
      state.history?.abort();
      state.history = null;
      state.messages = new Map(data.messages.map(message => [message.id,message]));
      state.more = data.more;
      state.jump = true;
      setPins(data.pins ?? []);
      el("room-latest").hidden = false;
      drawMessages("end");
    }
    if (fromSearch && mobile.matches) returnToChats("chat");
    const row = el("messages").querySelector('[data-message-id="' + id + '"]');
    row?.scrollIntoView({block:"center", behavior:matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth"});
    row?.animate([{opacity:.55},{opacity:1}], {duration:matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 240});
  } catch (error) { if (current()) report(errorId, error); }
}
el("room-latest").addEventListener("click", () => {
  state.history?.abort();
  state.history = null;
  state.jump = false;
  state.messages.clear();
  state.more = false;
  el("room-latest").hidden = true;
  void refreshHistory("initial");
});

const demoMessagesKey = chat => notesId(chat.id) ? demoStorageKey : demoStorageKey + ":" + chat.id;
async function readDemoChat(chat) {
  const key = demoMessagesKey(chat);
  const migrated = await demoHistory(key).catch(() => null);
  if (migrated) return migrated;
  let items = [];
  try {
    const stored = JSON.parse(localStorage.getItem(key));
    if (Array.isArray(stored)) items = stored.filter(entry => entry.authorId === 1);
  } catch { /* Start with an empty chat when browser storage is unavailable. */ }
  return { items, pinIds:[], settings:{} };
}
const demoRoom = chat => state.demoRooms.get(chat.id);
const demoItem = (chat, id) => demoRoom(chat).items.find(item => item.id === id);
function demoPins(chat) {
  return demoRoom(chat).pinIds.map(id => demoItem(chat, id)).filter(Boolean).map(quote);
}
function loadDemoChat(chat) {
  state.messages = new Map(demoRoom(chat).items.map(item => {
    const target = demoItem(chat, item.replyToId);
    return [item.id, {...item, replyTo:target ? quote(target) : null}];
  }));
  setPins(demoPins(chat));
}
function updateDemoPreview(chat) {
  const last = demoRoom(chat).items.at(-1);
  chat.lastText = last ? messagePreview(last) : "";
  chat.lastAt = last?.createdAt;
}
function persistDemoRoom(chat) {
  const key = demoMessagesKey(chat);
  const room = structuredClone(demoRoom(chat));
  void demoHistory(key, room).catch(() => {
    try {
      const items = room.items.filter(item => !item.mediaBlob);
      localStorage.setItem(key, JSON.stringify(items));
    } catch { /* The current session keeps its history. */ }
  });
  updateDemoPreview(chat);
  renderChats();
}
function saveDemoMessage(chat, data, edit) {
  const {items, pinIds} = demoRoom(chat);
  if (data.replyToId && !demoItem(chat, data.replyToId)) throw Error("Сообщение для ответа не найдено.");
  if (edit) {
    const entry = demoItem(chat, edit.id);
    if (!entry || entry.authorId !== state.user.id || entry.forwardedFrom) throw Error("Сообщение недоступно для редактирования.");
    Object.assign(entry, {text:data.text, updatedAt:new Date().toISOString()});
    persistDemoRoom(chat);
    return entry;
  }
  const mediaUsed = items.reduce((total, item) => total + (item.mediaBlob?.size ?? 0), 0);
  if (data.mediaBlob && mediaUsed + data.mediaBlob.size > 64 * 1024 * 1024) throw Error("Занято 64 МБ вложений. Удалите ненужные файлы.");
  const latestId = Math.max(0, ...[...state.demoRooms.values()].map(room => room.items.at(-1)?.id ?? 0));
  const entry = {
    ...data, id:Math.max(Date.now(), latestId + 1),
    authorId:state.user.id, author:state.user.name, createdAt:new Date().toISOString()
  };
  items.push(entry);
  if (items.length > 100) {
    const oldest = items.findIndex(item => item !== entry && !pinIds.includes(item.id));
    if (oldest >= 0) items.splice(oldest, 1);
  }
  persistDemoRoom(chat);
  return entry;
}
function deleteDemoMessage(chat, id) {
  const entry = demoItem(chat, id);
  if (!entry || entry.authorId !== state.user.id) throw Error("Можно удалить только своё сообщение.");
  const room = demoRoom(chat);
  room.items = room.items.filter(item => item.id !== id);
  room.pinIds = room.pinIds.filter(value => value !== id);
  persistDemoRoom(chat);
}
function forwardDemoMessage(chat, forward) {
  const source = state.chats.find(item => item.id === forward.source);
  const entry = source && demoItem(source, forward.entry.id);
  if (!entry) throw Error("Сообщение для пересылки не найдено.");
  const {text, mediaBlob, mediaType, mediaName} = entry;
  return saveDemoMessage(chat, {text, mediaBlob, mediaType, mediaName, forwardedFrom:entry.forwardedFrom ?? entry.author});
}
function changeDemoPin(chat, entry, pinned) {
  const room = demoRoom(chat);
  if (!demoItem(chat, entry.id)) throw Error("Сообщение не найдено.");
  room.pinIds = room.pinIds.filter(id => id !== entry.id);
  if (pinned) room.pinIds.unshift(entry.id);
  persistDemoRoom(chat);
  return { pins:demoPins(chat) };
}
function changeDemoRoom(chat, action, value) {
  const room = demoRoom(chat);
  if (action === "clear" || action === "hide") {
    room.items = [];
    room.pinIds = [];
  } else {
    const key = {block:"blocked", favorite:"favorite", mute:"muted", theme:"theme"}[action];
    room.settings[key] = chat[key] = value;
  }
  if (action === "hide") state.chats = state.chats.filter(item => item.id !== chat.id);
  persistDemoRoom(chat);
  return { chat };
}
function searchDemo(chat, query, before) {
  const text = query.toLocaleLowerCase("ru");
  const matches = demoRoom(chat).items.filter(item => item.id < (before ?? Infinity) &&
    [item.text, item.mediaName].some(value => value?.toLocaleLowerCase("ru").includes(text))).reverse();
  return { messages:matches.slice(0, 40), more:matches.length > 40 };
}
function demoMedia(chatId, before) {
  const matches = state.chats.filter(chat => !chatId || chat.id === chatId).flatMap(chat => demoRoom(chat).items
    .filter(item => item.mediaBlob && item.id < (before ?? Infinity)).map(item => ({...item, chatId:chat.id, title:chat.title})));
  matches.sort((a, b) => b.id - a.id);
  return {items:matches.slice(0, 30), more:matches.length > 30};
}
async function demo() {
  const scenario = await api("demo/", { signal: AbortSignal.timeout(2000) }).catch(async () => {
    const response = await fetch("./demo.json");
    if (!response.ok) throw Error("Не удалось открыть демочат.");
    return response.json();
  });
  const chat = {...scenario.chat};
  const notes = { id: "notes-demo", title: "Заметки" };
  state.chats = [chat, notes];
  const stored = await Promise.all(state.chats.map(readDemoChat));
  state.demoRooms = new Map(state.chats.map((item, index) => [item.id, stored[index]]));
  for (const item of state.chats) {
    Object.assign(item, demoRoom(item).settings);
    updateDemoPreview(item);
  }
  state.demo = true;
  showWorkspace({ id: 1, name: "Гость" });
  if (!mobile.matches) selectChat(state.chats[0]);
}
const demoLogin = el("demo-login-value").textContent;
const demoKey = el("demo-key-value").textContent;
el("fill-demo").addEventListener("click", () => {
  el("demo-login").value = demoLogin;
  el("demo-key").value = demoKey;
  errorAt("demo-error");
  el("demo-form").querySelector('button[type="submit"]').focus();
});
busy(el("demo-form"), async () => {
  const form = el("demo-form");
  const values = new FormData(form);
  errorAt("demo-error");
  if (String(values.get("login")).trim().toLowerCase() !== demoLogin || values.get("key") !== demoKey) {
    errorAt("demo-error", "Проверьте логин и мастер-ключ.");
    return;
  }
  try {
    await demo();
    form.reset();
    revealSecret(el("demo-key"), false);
  } catch (error) {
    errorAt("demo-error", error.message);
  }
});
function refresh() {
  if (!state.user || state.demo || document.hidden) return;
  void refreshChats();
  void refreshHistory();
}
setInterval(refresh, 3000);
document.addEventListener("visibilitychange", refresh);
async function start() {
  const query = new URLSearchParams(location.search);
  if (query.get("view") === "about") {
    location.replace("./#project");
    return;
  }
  if (query.has("demo")) {
    showHeader("demo-entry");
    el("demo-account").hidden = false;
    return;
  }
  if (!query.has("account")) { showHeader("landing"); return; }
  showHeader("account");
  el("try-demo").hidden = false;
  try {
    const { user } = await api("auth/me/");
    showWorkspace(user);
  } catch (error) {
    if (error.status === 401) showAccount();
    else showAccount(hasServer ? error.message : "Для входа нужен работающий сервер.");
  }
}
void start();
