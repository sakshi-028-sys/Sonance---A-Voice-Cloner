import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {defineConfig, type Plugin} from 'vite';
import {VitePWA} from 'vite-plugin-pwa';

function serveAndCopyOrtWasm(): Plugin {
  const ortDistDir = path.resolve(__dirname, 'node_modules/onnxruntime-web/dist');
  const shouldCopyOrtFile = (fileName: string) =>
    fileName.startsWith('ort-wasm') && (fileName.endsWith('.wasm') || fileName.endsWith('.mjs'));

  return {
    name: 'sonance-ort-wasm-assets',
    configureServer(server) {
      server.middlewares.use('/ort-wasm', (req, res, next) => {
        const rawPath = (req.url || '/').split('?')[0].replace(/^\/+/, '');
        if (!rawPath || !shouldCopyOrtFile(rawPath)) {
          next();
          return;
        }
        const filePath = path.join(ortDistDir, rawPath);
        if (!fs.existsSync(filePath)) {
          next();
          return;
        }
        res.setHeader(
          'Content-Type',
          rawPath.endsWith('.wasm') ? 'application/wasm' : 'application/javascript; charset=utf-8'
        );
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.end(fs.readFileSync(filePath));
      });
    },
    closeBundle(error?: Error): void {
      if (error) return;
      const distDir = path.resolve(__dirname, 'dist');
      const outOrtDir = path.join(distDir, 'ort-wasm');
      if (fs.existsSync(distDir) && fs.existsSync(ortDistDir)) {
        fs.mkdirSync(outOrtDir, {recursive: true});
        for (const entry of fs.readdirSync(ortDistDir)) {
          if (shouldCopyOrtFile(entry)) {
            fs.copyFileSync(path.join(ortDistDir, entry), path.join(outOrtDir, entry));
          }
        }
      }
    },
  };
}

export default defineConfig(() => {
  return {
    base: './',
    plugins: [
      react(),
      tailwindcss(),
      serveAndCopyOrtWasm(),
      VitePWA({
        registerType: 'autoUpdate',
        includeAssets: ['icon.svg', 'apple-touch-icon.png', 'pwa-192x192.png', 'pwa-512x512.png', 'pwa-maskable-512x512.png'],
        manifest: {
          name: 'Sonance Studio',
          short_name: 'Sonance',
          description: '100% browser-native, API-key-free reference voice cloning, local Whisper audio analysis, multi-track mixing, and studio music production.',
          theme_color: '#09090b',
          background_color: '#fafafa',
          display: 'standalone',
          orientation: 'any',
          scope: './',
          start_url: './',
          icons: [
            {
              src: 'pwa-192x192.png',
              sizes: '192x192',
              type: 'image/png',
            },
            {
              src: 'pwa-512x512.png',
              sizes: '512x512',
              type: 'image/png',
            },
            {
              src: 'pwa-maskable-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable',
            },
          ],
        },
        workbox: {
          maximumFileSizeToCacheInBytes: 30 * 1024 * 1024,
          globPatterns: ['**/*.{js,css,html,svg,png,ico,mjs}'],
          globIgnores: ['**/assets/aistudio/**'],
          runtimeCaching: [
            {
              urlPattern: /\.(?:wasm|mjs)$/i,
              handler: 'CacheFirst',
              options: {
                cacheName: 'sonance-ort-wasm-cache',
                expiration: {
                  maxEntries: 16,
                  maxAgeSeconds: 60 * 60 * 24 * 90,
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
            {
              urlPattern: /^https:\/\/huggingface\.co\/.*$/i,
              handler: 'CacheFirst',
              options: {
                cacheName: 'sonance-hf-weights-cache',
                expiration: {
                  maxEntries: 64,
                  maxAgeSeconds: 60 * 60 * 24 * 90,
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
          ],
        },
        devOptions: {
          enabled: false,
        },
      }),
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." still resolve in production builds.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(__dirname, 'dist');
          const srcAssets = path.resolve(__dirname, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
        },
      },
    ],
    optimizeDeps: {
      exclude: ['onnxruntime-web'],
    },
    worker: {
      format: 'es' as const,
    },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
