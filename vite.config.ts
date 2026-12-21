import { defineConfig } from "vite";

export const backendOrigin =
  process.env.SPEECHSTATE_BACKEND_ORIGIN || "http://localhost:4000";

export default defineConfig({
  server: {
    proxy: {
      "/api": {
        target: backendOrigin,
        changeOrigin: true,
      },
      "/users": {
        target: backendOrigin,
        changeOrigin: true,
      },
    },
  },
});
