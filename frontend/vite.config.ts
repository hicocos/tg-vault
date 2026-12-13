import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  build: {
    // Merge small shared modules (especially individual icons) across lazy pages.
    rollupOptions: { output: { experimentalMinChunkSize: 25_000 } },
  },
  resolve: { dedupe: ['react', 'react-dom'] },
})
