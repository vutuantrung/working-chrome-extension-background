import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";

const previewRoot = fileURLToPath(new URL("./dev/sidepanel/", import.meta.url));
const sidepanelSource = fileURLToPath(new URL("./entrypoints/sidepanel/", import.meta.url));
const sharedSource = fileURLToPath(new URL("./entrypoints/shared/", import.meta.url));

export default {
  root: previewRoot,
  appType: "spa",
  esbuild: { jsx: "automatic" },
  plugins: [tailwindcss()],
  server: {
    host: "127.0.0.1",
    port: 4174,
    strictPort: true,
    origin: "http://127.0.0.1:4174",
    proxy: {},
    hmr: { host: "127.0.0.1", protocol: "ws", clientPort: 4174 },
    headers: {
      "Content-Security-Policy": [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data:",
        "font-src 'self' data:",
        "connect-src 'self' ws://127.0.0.1:4174",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ].join("; "),
    },
    fs: {
      strict: true,
      allow: [previewRoot, sidepanelSource, sharedSource],
      deny: [".env", ".env.*", "*.{crt,pem,key}", "**/.env*", "**/*.{crt,pem,key}", "**/{.git,.aws,.codex,.agents,prompts,reports}/**"],
    },
  },
};
