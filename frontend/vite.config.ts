import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    // Types and constants shared with the Lambdas: one definition, no drift.
    alias: { '@shared': fileURLToPath(new URL('../backend/src/shared', import.meta.url)) },
  },
  server: { fs: { allow: ['..'] } },
})
