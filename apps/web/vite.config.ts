import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'

// 开发时 /api 代理到本地 NestJS（pnpm dev:api，端口 8791）；生产由同一进程托管构建产物。
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5180,
    proxy: {
      '/api': { target: 'http://127.0.0.1:8791', changeOrigin: true },
    },
  },
  build: { outDir: 'dist', sourcemap: false },
})
