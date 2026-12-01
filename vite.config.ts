import { defineConfig, type Plugin } from "vite";

// Local same-origin stack: `npm run dev` / `npm run preview` forward /api and /ws to a local room server, the way Nginx does
// in production (docs/online-server.md). Without a running server those paths simply fail; the static game is unaffected.
const backend = process.env.SLOTRUSH_BACKEND ?? "http://127.0.0.1:8787";
const proxy = {
  "/api": { target: backend, changeOrigin: false },
  "/ws": { target: backend.replace(/^http/, "ws"), ws: true, changeOrigin: false },
};

// Load time (#188): the string table ships as one id -> text object (src/i18n.ts reads either shape); the authored list's
// per-entry "id"/"text" keys are a quarter of its size. (No modulepreload of the 3D view chunk in the HTML: measured on a
// throttled 1.6 Mbit/s link it held the title back by ~0.4 s; main.ts asks for the chunk as soon as the title is built.)
const loadTime: Plugin = {
  name: "slotrush-load-time",
  enforce: "pre",
  transform(code, id) {
    if (!/\/assets\/ui\/strings\.json$/.test(id)) return;
    const { strings } = JSON.parse(code) as { strings: { id: string; text: string }[] };
    return { code: JSON.stringify({ strings: Object.fromEntries(strings.map((s) => [s.id, s.text])) }), map: null };
  },
};

export default defineConfig({ base: "./", plugins: [loadTime], build: { target: "es2022", sourcemap: false, rollupOptions: { input: { main: "index.html", feedback: "feedback/index.html" } } }, server: { proxy }, preview: { proxy } });
