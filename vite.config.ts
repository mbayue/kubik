import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "path";

const LATIN_FONT_PRELOAD_RE =
  /^assets\/(instrument-sans-latin-wght|geist-mono-latin-wght|hedvig-letters-serif-latin-400)-normal-.*\.woff2$/;

function preloadLatinFonts(): Plugin {
  return {
    name: "kubik-preload-latin-fonts",
    transformIndexHtml: {
      order: "post",
      handler(html, ctx) {
        if (!ctx.bundle) {
          return html;
        }
        const fontFiles = Object.keys(ctx.bundle)
          .filter((fileName) => LATIN_FONT_PRELOAD_RE.test(fileName))
          .sort();
        if (fontFiles.length === 0) {
          return html;
        }
        return {
          html,
          tags: fontFiles.map((fileName) => ({
            tag: "link",
            attrs: {
              rel: "preload",
              as: "font",
              type: "font/woff2",
              href: `/${fileName}`,
              crossorigin: true,
            },
            injectTo: "head" as const,
          })),
        };
      },
    },
  };
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss(), preloadLatinFonts()],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
    },
  },
});
