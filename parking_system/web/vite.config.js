import { defineConfig } from "vite";

const BACKEND_TARGET = process.env.VITE_BACKEND_URL || "http://127.0.0.1:8000";

const proxyEntry = {
  target: BACKEND_TARGET,
  changeOrigin: true,
};

export default defineConfig({
  base: "/",
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/auth": proxyEntry,
      "/bookings": proxyEntry,
      "/gate": proxyEntry,
      "/payments": proxyEntry,
      "/admin": proxyEntry,
      "/vision": proxyEntry,
      "/slots": proxyEntry,
      "/health": proxyEntry,
      "/listings": proxyEntry,
      "/negotiations": proxyEntry,
      "/me": proxyEntry,
      "/config": proxyEntry,
    },
  },
  preview: {
    host: "127.0.0.1",
    port: 4173,
    strictPort: true,
  },
  css: {
    preprocessorOptions: {
      scss: {
        api: "modern-compiler",
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks: {
          gsap: ["gsap"],
          charts: ["chart.js"],
          qr: ["jsqr"],
          leaflet: ["leaflet"],
        },
      },
    },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.js"],
  },
});
