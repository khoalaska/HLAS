import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const backendOrigin = "http://127.0.0.1:" + (process.env.HLAS_LOCAL_BACKEND_PORT ?? "8080");
const webPort = Number(process.env.HLAS_LOCAL_WEB_PORT ?? "5173");

export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: webPort,
    strictPort: true,
    proxy: {
      // Giữ nguyên tiền tố /api khi chuyển tiếp sang Spring Boot.
      "/api": backendOrigin,
    },
  },
  preview: {
    host: "127.0.0.1",
    port: webPort,
    strictPort: true,
    proxy: { "/api": backendOrigin },
  },
  test: {
    environment: "node",
  },
});
