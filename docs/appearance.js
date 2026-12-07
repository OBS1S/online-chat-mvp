(() => {
  const root = document.documentElement;
  const query = new URLSearchParams(location.search);
  if (query.has("demo") || query.has("account")) root.dataset.entry = "application";
  try {
    root.dataset.theme = localStorage.getItem("liniya-site-theme") === "light" ? "light" : "dark";
  } catch {
    root.dataset.theme = "dark";
  }
  function applyTheme() {
    const light = root.dataset.theme === "light";
    document.getElementById("theme-toggle")?.setAttribute("aria-pressed", String(light));
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", light ? "#f5f5f3" : "#17181b");
  }
  document.addEventListener("DOMContentLoaded", () => {
    applyTheme();
    document.getElementById("theme-toggle")?.addEventListener("click", () => {
      root.dataset.theme = root.dataset.theme === "light" ? "dark" : "light";
      try { localStorage.setItem("liniya-site-theme", root.dataset.theme); } catch { /* The theme remains active in this tab. */ }
      applyTheme();
    });
  });
})();
