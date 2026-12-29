(function () {
  try {
    var colors = { light: "#fcf4e2", dusk: "#ffdcc0", dark: "#0b1540" };
    var stored = localStorage.getItem("kubik_theme");
    var t = stored === "dark" || stored === "dusk" ? stored : "light";
    var root = document.documentElement;
    root.dataset.theme = t;
    if (t === "dark") root.classList.add("dark");
    else root.classList.remove("dark");
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", colors[t]);
  } catch (_e) {}
})();
