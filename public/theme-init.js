(function () {
  var stored;
  try {
    stored = localStorage.getItem("kubik_theme");
  } catch (_e) {}
  var colors = { light: "#fcf4e2", dusk: "#ffdcc0", dark: "#0b1540" };
  var t =
    stored === "light" || stored === "dusk" || stored === "dark"
      ? stored
      : window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light";
  var root = document.documentElement;
  root.dataset.theme = t;
  if (t === "dark") root.classList.add("dark");
  else root.classList.remove("dark");
  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", colors[t]);
})();
