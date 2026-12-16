import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwind from '@tailwindcss/vite'
const backend = 'http://localhost:3000'
export default defineConfig(({ command }) => ({
  plugins: [
    react(),
    tailwind(),
    {
      name: 'app-pages',
      configureServer(server) {
        server.middlewares.use((req, _res, next) => {
          if (
            /^\/app\/(dashboard|create|studio|plugins|stickers|debug-prompt|playground|wardrobe|memories|diary|bind|settings|admin|admin-user-profile|annotate|emotion-debug)\.html/.test(
              req.url || '',
            ) &&
            !/legacy=1/.test(req.url!)
          )
            req.url = '/index.html'
          next()
        })
      },
    },
  ],
  server: {
    proxy: {
      '/api': backend,
      '/app/': backend,
      '/vendor/': backend,
      '/avatars/': backend,
      '/logo': backend,
      '/default-avatar': backend,
    },
  },
  base: command === 'build' ? '/console/' : '/',
  build: {
    rolldownOptions: { external: ['/app/splat-viewer.js', '/vendor/model-viewer.min.js'] },
    outDir: '../public/console',
    emptyOutDir: true,
  },
}))
