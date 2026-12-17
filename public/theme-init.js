(function () {
  try {
    var stored = localStorage.getItem("kubik_theme");
    var t = stored === "dark" ? "dark" : "light";
    var root = document.documentElement;
    root.dataset.theme = t;
    if (t === "dark") root.classList.add("dark");
    else root.classList.remove("dark");
  } catch (_e) {}
})();
