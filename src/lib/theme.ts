/** Time of day the whole app is drawn in. The stored names predate the harbor: `light` is day, `dark` is night. */
export type KubikTheme = "light" | "dusk" | "dark";

export const THEMES: ReadonlyArray<{ id: KubikTheme; label: string }> = [
  { id: "light", label: "Day" },
  { id: "dusk", label: "Dusk" },
  { id: "dark", label: "Night" },
];

const HEADER_COLORS: Record<KubikTheme, string> = {
  light: "#fcf4e2",
  dusk: "#ffdcc0",
  dark: "#0b1540",
};

const STORAGE_KEY = "kubik_theme";

export const COLOR_SCHEME_QUERY = "(prefers-color-scheme: dark)";

export function readStoredTheme(): KubikTheme | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw === "light" || raw === "dusk" || raw === "dark" ? raw : null;
  } catch {
    return null;
  }
}

export function getPreferredTheme(): KubikTheme {
  return (
    readStoredTheme() ??
    (typeof window !== "undefined" &&
    window.matchMedia(COLOR_SCHEME_QUERY).matches
      ? "dark"
      : "light")
  );
}

export function applyTheme(theme: KubikTheme, persist = true): void {
  const root = document.documentElement;
  root.classList.add("theme-switching");
  root.dataset.theme = theme;
  root.classList.toggle("dark", theme === "dark");

  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute("content", HEADER_COLORS[theme]);

  if (persist) {
    try {
      localStorage.setItem(STORAGE_KEY, theme);
    } catch {
      // Ignore storage quota or private-mode restrictions.
    }
  }

  window.requestAnimationFrame(() => {
    window.requestAnimationFrame(() => {
      root.classList.remove("theme-switching");
    });
  });
}
