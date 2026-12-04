import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    rollupOptions: {
      input: {
        app: fileURLToPath(new URL('./index.html',import.meta.url)),
        altaFrequencia2027: fileURLToPath(new URL('./eventos/alta-frequencia-2027/index.html',import.meta.url)),
      },
    },
  },
});
