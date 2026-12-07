import { api } from "./client.js";

const el = id => document.getElementById(id);
const form = el("api-form");
form.addEventListener("submit", async event => {
  event.preventDefault();
  const submit = form.querySelector("button");
  const status = el("api-result");
  const result = el("api-payload");
  submit.disabled = true;
  status.hidden = false;
  status.textContent = "Отправляем запрос…";
  result.hidden = true;
  try {
    const data = await api(el("api-method").value);
    status.textContent = "200 OK";
    result.firstElementChild.textContent = JSON.stringify(data, null, 2);
    result.hidden = false;
  } catch (error) {
    status.textContent = error.status ? error.status + " · " + error.message : error.message;
  } finally { submit.disabled = false; }
});

async function listRoutes() {
  try {
    const response = await fetch("./openapi.json");
    if (!response.ok) throw Error();
    const {paths} = await response.json();
    for (const [path, operations] of Object.entries(paths)) {
      for (const [method, operation] of Object.entries(operations)) {
        if (method === "parameters") continue;
        const row = el("api-list").insertRow();
        for (const value of [method.toUpperCase(), path, operation.summary]) row.insertCell().textContent = value;
      }
    }
  } catch {
    el("api-list-error").textContent = "Не удалось загрузить список маршрутов.";
    el("api-list-error").hidden = false;
  }
}
void listRoutes();
