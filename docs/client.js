import { SERVER_URL } from "./config.js";

const origin = location.hostname.endsWith(".github.io") ? SERVER_URL.replace(/\/$/, "") : "";
const tokenKey = "liniya-session:" + origin;
let token = null;
try { if (origin) token = sessionStorage.getItem(tokenKey); } catch { /* Storage is optional. */ }

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function saveToken(value) {
  token = value || null;
  if (!origin) return;
  try {
    if (token) sessionStorage.setItem(tokenKey, token);
    else sessionStorage.removeItem(tokenKey);
  } catch { /* Keep the token in memory for the current page. */ }
}

export async function api(path, { method = "GET", data, signal, blob = false } = {}) {
  const headers = {};
  if (data !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = "Bearer " + token;
  let response;
  try {
    response = await fetch(origin + "/api/" + path, {
      method, headers, body: data === undefined ? undefined : JSON.stringify(data),
      credentials: origin ? "omit" : "same-origin", cache: "no-store",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000)
    });
  } catch {
    throw new ApiError(0, "Нет связи с сервером. Попробуйте ещё раз.");
  }
  if (blob && response.ok) return response.blob();
  const body = await response.json().catch(() => null);
  if (!response.ok || !body) throw new ApiError(response.status, body?.error ?? "Сервер вернул неожиданный ответ.");
  return body;
}

export const hasServer = Boolean(origin) || !location.hostname.endsWith(".github.io");

export function avatarData(file) {
  return new Promise((resolve, reject) => {
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > 10 * 1024 * 1024) {
      reject(Error("Выберите JPEG, PNG или WebP размером до 10 МБ."));
      return;
    }
    const image = new Image();
    const url = URL.createObjectURL(file);
    image.onload = () => {
      URL.revokeObjectURL(url);
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 192;
      const ctx = canvas.getContext("2d");
      const size = Math.min(image.naturalWidth, image.naturalHeight);
      ctx.fillStyle = "#e5e5e5";
      ctx.fillRect(0, 0, 192, 192);
      ctx.drawImage(image, (image.naturalWidth - size) / 2, (image.naturalHeight - size) / 2, size, size, 0, 0, 192, 192);
      try { resolve(canvas.toDataURL("image/jpeg", .82)); }
      catch { reject(Error("Не удалось обработать изображение.")); }
    };
    image.onerror = () => { URL.revokeObjectURL(url); reject(Error("Не удалось открыть изображение.")); };
    image.src = url;
  });
}
