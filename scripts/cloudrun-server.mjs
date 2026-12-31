import { spawn } from 'node:child_process';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { queryBuiltinEtfCatalog } from '../apps/web/api/dist/etfCatalog.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const webDistDir = resolve(repoRoot, 'apps/web/dist');
const apiEntry = resolve(repoRoot, 'apps/web/api/dist/server.mjs');

const PUBLIC_HOST = '0.0.0.0';
const PUBLIC_PORT = Number(process.env.PORT) || 8080;
const API_HOST = '127.0.0.1';
const API_PORT = Number(process.env.AI_API_PORT) || 8090;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

let isShuttingDown = false;

const apiChild = spawn(process.execPath, [apiEntry], {
  cwd: repoRoot,
  env: {
    ...process.env,
    AI_API_HOST: API_HOST,
    AI_API_PORT: String(API_PORT),
  },
  stdio: 'inherit',
});

apiChild.on('exit', (code, signal) => {
  if (!isShuttingDown) {
    console.error(`[cloudrun-server] API child exited unexpectedly (code=${code}, signal=${signal})`);
    process.exit(code && code !== 0 ? code : 1);
  }
});

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
};

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(body, 'utf8')),
    ...extraHeaders,
  });
  res.end(body);
}

function proxyToApi(req, res) {
  const headers = { ...req.headers };
  const remoteIp = req.socket.remoteAddress || '';
  if (!headers['x-forwarded-for'] && remoteIp) {
    headers['x-forwarded-for'] = remoteIp;
  }
  headers.host = `${API_HOST}:${API_PORT}`;

  const upstreamReq = httpRequest(
    {
      hostname: API_HOST,
      port: API_PORT,
      path: req.url,
      method: req.method,
      headers,
    },
    (upstreamRes) => {
      if (res.writableEnded || res.destroyed) {
        upstreamRes.destroy();
        return;
      }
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
      sendJson(
        res,
        502,
        {
          code: 'API_UPSTREAM_UNAVAILABLE',
          message: 'AI/OCR API 서버에 연결할 수 없습니다.',
        },
        { 'Cache-Control': 'no-store' }
      );
    } else if (!res.destroyed) {
      res.destroy();
    }
  });

  req.on('error', () => upstreamReq.destroy());
  res.on('close', () => {
    if (!res.writableEnded) {
      upstreamReq.destroy();
    }
  });

  req.pipe(upstreamReq);
}

function serveStaticFile(req, res, filePath, isIndexFallback = false) {
  let stat;
  try {
    stat = statSync(filePath);
    if (!stat.isFile()) return false;
  } catch {
    return false;
  }

  const ext = extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const isImmutableAsset = !isIndexFallback && (req.url || '').startsWith('/assets/');
  const cacheControl =
    isIndexFallback || ext === '.html'
      ? 'no-cache'
      : isImmutableAsset
        ? 'public, max-age=31536000, immutable'
        : 'public, max-age=3600';

  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': contentType,
    'Content-Length': String(stat.size),
    'Cache-Control': cacheControl,
  });

  if ((req.method || 'GET').toUpperCase() === 'HEAD') {
    res.end();
    return true;
  }

  const stream = createReadStream(filePath);
  stream.on('error', () => {
    if (!res.headersSent) {
      sendJson(res, 500, { code: 'STATIC_READ_ERROR', message: '파일을 읽을 수 없습니다.' });
    } else if (!res.writableEnded) {
      res.end();
    }
  });
  stream.pipe(res);
  return true;
}

const server = createServer((req, res) => {
  const rawUrl = req.url || '/';
  let pathname = '/';
  try {
    pathname = new URL(rawUrl, 'http://localhost').pathname;
  } catch {
    sendJson(res, 400, { code: 'BAD_REQUEST', message: '잘못된 요청 경로입니다.' });
    return;
  }

  if (
    pathname === '/api/ai' ||
    pathname.startsWith('/api/ai/') ||
    pathname === '/api/ocr' ||
    pathname.startsWith('/api/ocr/')
  ) {
    proxyToApi(req, res);
    return;
  }

  if (pathname === '/api/health') {
    if ((req.method || 'GET').toUpperCase() !== 'GET') {
      sendJson(
        res,
        405,
        { code: 'METHOD_NOT_ALLOWED', message: 'GET 메서드만 지원합니다.' },
        { 'Cache-Control': 'no-store' }
      );
      return;
    }
    sendJson(res, 200, { status: 'ok', port: PUBLIC_PORT }, { 'Cache-Control': 'no-store' });
    return;
  }

  if (pathname === '/api/etf/list') {
    if ((req.method || 'GET').toUpperCase() !== 'GET') {
      sendJson(
        res,
        405,
        { code: 'METHOD_NOT_ALLOWED', message: 'GET 메서드만 지원합니다.' },
        { 'Cache-Control': 'no-store' }
      );
      return;
    }
    let urlObj;
    try {
      urlObj = new URL(rawUrl, 'http://localhost');
    } catch {
      sendJson(
        res,
        400,
        { code: 'BAD_REQUEST', message: '잘못된 요청 경로입니다.' },
        { 'Cache-Control': 'no-store' }
      );
      return;
    }
    const q = (urlObj.searchParams.get('q') || urlObj.searchParams.get('query') || '').trim() || null;
    const rawMarket = (urlObj.searchParams.get('market') || 'ALL').trim().toUpperCase();
    const market = rawMarket === 'KR' ? 'KRX' : rawMarket;
    if (!['ALL', 'US', 'KRX'].includes(market)) {
      sendJson(
        res,
        400,
        { code: 'INVALID_QUERY', message: "market must be one of ('ALL', 'US', 'KRX')" },
        { 'Cache-Control': 'no-store' }
      );
      return;
    }
    const category = (urlObj.searchParams.get('category') || 'ALL').trim().toUpperCase();
    if (!['ALL', 'INDEX', 'DIVIDEND', 'COVERED_CALL', 'BOND_GOLD'].includes(category)) {
      sendJson(
        res,
        400,
        { code: 'INVALID_QUERY', message: "category must be one of ('ALL', 'INDEX', 'DIVIDEND', 'COVERED_CALL', 'BOND_GOLD')" },
        { 'Cache-Control': 'no-store' }
      );
      return;
    }
    const rawLimit = (urlObj.searchParams.get('limit') || '').trim();
    let limit = 100;
    if (rawLimit) {
      if (!/^\d+$/.test(rawLimit) || Number(rawLimit) <= 0) {
        sendJson(
          res,
          400,
          { code: 'INVALID_QUERY', message: 'limit must be a positive integer' },
          { 'Cache-Control': 'no-store' }
        );
        return;
      }
      limit = Math.min(Number(rawLimit), 300);
    }
    const rawTickers = (urlObj.searchParams.get('tickers') || '').trim();
    let tickers = null;
    if (rawTickers) {
      tickers = rawTickers.split(',').map((t) => t.trim().toUpperCase()).filter(Boolean);
      if (tickers.length === 0 || tickers.length > 20 || tickers.some((t) => !/^[A-Z0-9.-]{1,12}$/.test(t))) {
        sendJson(
          res,
          400,
          { code: 'INVALID_QUERY', message: 'tickers must contain 1..20 valid symbols' },
          { 'Cache-Control': 'no-store' }
        );
        return;
      }
    }
    sendJson(
      res,
      200,
      queryBuiltinEtfCatalog({ q, market, category, limit, tickers }),
      { 'Cache-Control': 'no-store' }
    );
    return;
  }

  if (pathname.startsWith('/api/')) {
    sendJson(
      res,
      404,
      { code: 'NOT_FOUND', message: '지원하지 않는 API 경로입니다.' },
      { 'Cache-Control': 'no-store' }
    );
    return;
  }

  const method = (req.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', message: 'GET/HEAD 메서드만 지원합니다.' });
    return;
  }

  if (pathname === '/favicon.ico' || pathname === '/favicon.svg') {
    const faviconSvg = resolve(webDistDir, 'favicon.svg');
    if (serveStaticFile(req, res, faviconSvg, false)) {
      return;
    }
  }

  let decodedPath = pathname;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    sendJson(res, 400, { code: 'BAD_REQUEST', message: '잘못된 경로 인코딩입니다.' });
    return;
  }

  const relativePath = decodedPath.replace(/^\/+/, '');
  const candidate = resolve(webDistDir, relativePath);
  const insideDist = candidate === webDistDir || candidate.startsWith(webDistDir + sep);

  if (insideDist && relativePath.length > 0 && serveStaticFile(req, res, candidate, false)) {
    return;
  }

  const indexHtml = resolve(webDistDir, 'index.html');
  if (existsSync(indexHtml) && serveStaticFile(req, res, indexHtml, true)) {
    return;
  }

  sendJson(res, 404, { code: 'NOT_FOUND', message: 'Not found' });
});

server.listen(PUBLIC_PORT, PUBLIC_HOST, () => {
  console.log(
    `[cloudrun-server] listening on http://${PUBLIC_HOST}:${PUBLIC_PORT} (api proxy -> http://${API_HOST}:${API_PORT})`
  );
});

function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  server.close(() => {
    if (!apiChild.killed) {
      apiChild.kill(signal);
    }
    process.exit(0);
  });
  setTimeout(() => {
    if (!apiChild.killed) apiChild.kill('SIGKILL');
    process.exit(0);
  }, 5000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
