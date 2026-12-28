import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const workspaceRoot = path.dirname(fileURLToPath(import.meta.url));
const outDir = process.env.OWNCORE_TEST_HARNESS_OUT_DIR
  ? path.resolve(process.env.OWNCORE_TEST_HARNESS_OUT_DIR)
  : path.resolve(workspaceRoot, '..', '..', 'instances', 'test', 'ws12-test-harness-dist');

export default defineConfig({
  root: path.resolve(workspaceRoot, 'test-harness'),
  base: './',
  plugins: [tailwindcss(), react()],
  build: {
    outDir,
    emptyOutDir: true,
    sourcemap: false,
  },
});
