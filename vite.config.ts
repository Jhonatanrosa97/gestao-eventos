import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    rollupOptions: {
      input: {
        home: fileURLToPath(new URL('./index.html',import.meta.url)),
        app: fileURLToPath(new URL('./app/index.html',import.meta.url)),
        altaFrequencia2027: fileURLToPath(new URL('./eventos/alta-frequencia-2027/index.html',import.meta.url)),
      },
    },
  },
});
