(function () {
  try {
    var stored = localStorage.getItem("kubik_theme");
    var t = stored === "dark" ? "dark" : "light";
    var root = document.documentElement;
    root.dataset.theme = t;
    if (t === "dark") root.classList.add("dark");
    else root.classList.remove("dark");
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute("content", t === "dark" ? "#0d1017" : "#f7f7f2");
    }
  } catch (_e) {}
})();
