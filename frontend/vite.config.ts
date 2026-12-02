import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      // Giữ nguyên tiền tố /api khi chuyển tiếp sang Spring Boot.
      "/api": "http://127.0.0.1:8080",
    },
  },
  test: {
    environment: "node",
  },
});
