import path from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

const root = path.dirname(fileURLToPath(import.meta.url));
export default defineConfig({
  root,
  publicDir: path.join(root, "static"),
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.join(root, "src"),
      "@workspace/api-client-react": path.join(root, "src/api-client/index.ts"),
    },
    dedupe: ["react", "react-dom"],
  },
  build: { outDir: path.join(root, "public"), emptyOutDir: true },
  server: {
    host: "0.0.0.0",
    allowedHosts: true,
    proxy: {
      "/api": { target: "http://127.0.0.1:5000", changeOrigin: true },
      "/ws": { target: "ws://127.0.0.1:5000", ws: true },
    },
  },
});
