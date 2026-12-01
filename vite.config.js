import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

// Dev server proxy: browser gọi cùng origin (/api, /health) nên cookie session + CSRF hoạt động.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const target = env.API_TARGET || 'http://localhost:3000';
  const publicOrigin = (env.VITE_PUBLIC_ORIGIN || '').trim().replace(/\/+$/, '');
  return {
    plugins: [
      react(),
      publicOrigin && {
        name: 'medshare-public-origin',
        transformIndexHtml(html) {
          return html.replaceAll('https://medshare.clinical.org', publicOrigin);
        },
      },
    ].filter(Boolean),
    server: {
      port: 5173,
      proxy: {
        '/api': { target, changeOrigin: true },
        '/health': { target, changeOrigin: true },
      },
    },
  };
});
