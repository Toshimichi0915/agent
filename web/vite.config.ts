import { resolve } from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@shared": resolve(import.meta.dirname, "../src/shared"),
      "@": resolve(import.meta.dirname, "./src"),
      "react-remove-scroll": resolve(import.meta.dirname, "./src/lib/remove-scroll.tsx"),
    },
  },
  build: { assetsInlineLimit: 0, chunkSizeWarningLimit: 800 },
  server: { proxy: { "/api": { target: "http://127.0.0.1:7443", ws: true } } },
})
