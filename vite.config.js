import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  // 相对 base：dist 可以直接放到任意子路径下托管。
  base: './',
  server: { host: '127.0.0.1', port: 5173 },
  preview: { host: '127.0.0.1', port: 4173 },
  build: {
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL('index.html', import.meta.url)),
        legacy: fileURLToPath(new URL('person-based.html', import.meta.url))
      }
    }
  }
});
