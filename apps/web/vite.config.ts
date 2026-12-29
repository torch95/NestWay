import http from 'node:http';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

function aiProxyPlugin(): Plugin {
  const apiPort = Number(process.env.AI_API_PORT || 8090);
  return {
    name: 'nestway-ai-ocr-sse-proxy',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = req.url || '';
        const pathname = url.split('?')[0] ?? '';
        const matchesAiOrOcr =
          pathname === '/api/ai' ||
          pathname.startsWith('/api/ai/') ||
          pathname === '/api/ocr' ||
          pathname.startsWith('/api/ocr/');
        if (!matchesAiOrOcr) {
          next();
          return;
        }
        const upstreamReq = http.request(
          {
            hostname: '127.0.0.1',
            port: apiPort,
            path: url,
            method: req.method,
            headers: {
              ...req.headers,
              host: `127.0.0.1:${apiPort}`,
            },
          },
          (upstreamRes) => {
            res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
            if (typeof res.flushHeaders === 'function') {
              res.flushHeaders();
            }
            upstreamRes.on('error', () => {
              if (!res.destroyed) res.destroy();
            });
            upstreamRes.on('close', () => {
              if (!upstreamRes.complete) {
                if (!res.destroyed) res.destroy();
              } else if (!res.writableEnded) {
                res.end();
              }
            });
            upstreamRes.pipe(res);
          }
        );
        upstreamReq.on('error', () => {
          if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(
              JSON.stringify({
                code: 'AI_API_UNREACHABLE',
                message: 'AI/OCR 프록시 서버(포트 ' + apiPort + ')에 연결할 수 없습니다.',
              })
            );
          } else if (!res.destroyed) {
            res.destroy();
          }
        });
        req.on('error', () => upstreamReq.destroy());
        res.on('close', () => {
          if (!res.writableEnded) upstreamReq.destroy();
        });
        req.pipe(upstreamReq);
      });
    },
  };
}

export default defineConfig({
  plugins: [aiProxyPlugin(), react()],
  // `npm run dev` (Vite HMR) forwards API calls to the Python backend started with `npm start`.
  server: {
    proxy: { '/api': 'http://127.0.0.1:8089' },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
