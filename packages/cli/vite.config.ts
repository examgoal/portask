import { defineConfig } from "vite"

export default defineConfig({
  root: "dashboard",
  base: "./",
  build: { outDir: "../dist/dashboard", emptyOutDir: true },
  // For working on the dashboard itself: `pnpm vite` next to a running `portask dev`.
  server: { proxy: { "/api": { target: "http://127.0.0.1:4400", changeOrigin: true } } },
})
