import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

/**
 * Dev shell reaches the api same-origin through this proxy, so there is no
 * cross-origin path in local development at all. CORS only ever matters when
 * the shell is hosted somewhere else, which is configured on the api side.
 *
 * Keep PORT in sync with MONITOR_PORT in apps/api/.env (8200).
 */
const API = 'http://127.0.0.1:8200';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': { target: API, changeOrigin: false },
      '/embed': { target: API, changeOrigin: false },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
