import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {defineConfig} from 'vite';

export default defineConfig(() => {
  return {
    plugins: [
      react(),
      tailwindcss(),
      {
        name: 'serve-pure-static-assets',
        configureServer(server) {
          server.middlewares.use((req, res, next) => {
            const urlPath = (req.url || '').split('?')[0];
            if (
              urlPath.startsWith('/js/') ||
              urlPath.startsWith('/css/') ||
              urlPath.startsWith('/config/')
            ) {
              const filePath = path.resolve(__dirname, `.${urlPath}`);
              if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
                const ext = path.extname(filePath).toLowerCase();
                const mime =
                  ext === '.js'
                    ? 'application/javascript; charset=utf-8'
                    : ext === '.css'
                      ? 'text/css; charset=utf-8'
                      : ext === '.json'
                        ? 'application/json; charset=utf-8'
                        : 'application/octet-stream';
                res.setHeader('Content-Type', mime);
                fs.createReadStream(filePath).pipe(res);
                return;
              }
            }
            next();
          });
        },
      },
      // Copies static folders into dist/ so builds resolve ./config/settings.json, etc.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(__dirname, 'dist');
          for (const dir of ['src/assets', 'config', 'css', 'js']) {
            const srcDir = path.resolve(__dirname, dir);
            const targetDir = path.resolve(distDir, dir);
            if (fs.existsSync(distDir) && fs.existsSync(srcDir)) {
              fs.cpSync(srcDir, targetDir, {recursive: true, force: true});
            }
          }
        },
      },
    ],
    build: {
      rollupOptions: {
        external: [/^three($|\/)/, /^https?:\/\//],
      },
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
