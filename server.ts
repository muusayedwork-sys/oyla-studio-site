import express from 'express';
import type { Request } from 'express';
import { rateLimit } from 'express-rate-limit';
import path from 'path';
import dotenv from 'dotenv';
import { createServer as createViteServer } from 'vite';

dotenv.config();

const PORT = Number(process.env.PORT) || 3000;
const SITE_ORIGIN = process.env.SITE_ORIGIN || process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`;
const ALLOWED_ORIGIN = new URL(SITE_ORIGIN).origin;
const DEFAULT_SHARE_URL = 'https://higgsfield.ai/s/keldUFnImRA';
const ALLOWED_SHARE_HOSTS = new Set(['higgsfield.ai', 'www.higgsfield.ai']);
const MAX_SHARE_REDIRECTS = 5;

const videoRefreshRateLimit = rateLimit({
  windowMs: 60_000,
  limit: 30,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { success: false, error: 'Too many video refresh requests. Try again shortly.' },
});

function requestOrigin(req: Request): string | null {
  const originOrReferer = req.get('origin') || req.get('referer');
  if (!originOrReferer) return null;

  try {
    return new URL(originOrReferer).origin;
  } catch {
    return null;
  }
}

function validateShareUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl);
    if (!isAllowedShareHost(parsed)) return null;
    if (!parsed.pathname.startsWith('/s/')) return null;
    return parsed;
  } catch {
    return null;
  }
}

function isAllowedShareHost(url: URL): boolean {
  return (
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    ALLOWED_SHARE_HOSTS.has(url.hostname.toLowerCase())
  );
}

async function fetchSharePage(initialUrl: URL): Promise<Response | null> {
  let currentUrl = initialUrl;

  for (let redirectCount = 0; redirectCount <= MAX_SHARE_REDIRECTS; redirectCount += 1) {
    const response = await fetch(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(8000),
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; OYLAStudio/1.0)',
        Accept: 'text/html,application/xhtml+xml',
      },
    });

    if (response.status < 300 || response.status >= 400) {
      return response;
    }

    const location = response.headers.get('location');
    await response.body?.cancel();
    if (!location || redirectCount === MAX_SHARE_REDIRECTS) {
      return null;
    }

    let nextUrl: URL;
    try {
      nextUrl = new URL(location, currentUrl);
    } catch {
      return null;
    }
    if (!isAllowedShareHost(nextUrl)) {
      return null;
    }

    currentUrl = nextUrl;
  }

  return null;
}

function isSafeMediaUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host.endsWith('.cloudfront.net') ||
      host.endsWith('.higgsfield.ai') ||
      host === 'higgsfield.ai' ||
      host.endsWith('.amazonaws.com')
    );
  } catch {
    return false;
  }
}

function extractMp4FromHtml(html: string): string | null {
  const unescaped = html
    .replace(/\\u002F/g, '/')
    .replace(/\\u0026/g, '&')
    .replace(/\\\//g, '/');

  const metaPatterns = [
    /<meta[^>]+property=["']og:video(?::secure_url)?["'][^>]+content=["'](https:\/\/[^"']+\.mp4[^"']*)["']/i,
    /<meta[^>]+content=["'](https:\/\/[^"']+\.mp4[^"']*)["'][^>]+property=["']og:video(?::secure_url)?["']/i,
  ];

  for (const pattern of metaPatterns) {
    const match = unescaped.match(pattern);
    if (match?.[1] && isSafeMediaUrl(match[1])) {
      return match[1];
    }
  }

  const mp4Matches = unescaped.match(/https:\/\/[a-zA-Z0-9._~:/?#[\]@!$&'()*+,;=%-]+\.mp4(?:\?[^"'\s<>\\]*)?/g);
  if (mp4Matches) {
    for (const candidate of mp4Matches) {
      if (isSafeMediaUrl(candidate)) {
        return candidate;
      }
    }
  }

  return null;
}

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.get('/api/higgsfield-video', videoRefreshRateLimit, async (req, res) => {
    if (requestOrigin(req) !== ALLOWED_ORIGIN) {
      res.status(403).json({ success: false, error: 'Request origin is not allowed.' });
      return;
    }

    const requested = typeof req.query.url === 'string' && req.query.url.trim()
      ? req.query.url.trim()
      : DEFAULT_SHARE_URL;

    const validatedUrl = validateShareUrl(requested);
    if (!validatedUrl) {
      res.status(400).json({ success: false, error: 'Invalid Higgsfield share URL.' });
      return;
    }

    try {
      const response = await fetchSharePage(validatedUrl);

      if (!response || !response.ok) {
        res.status(502).json({ success: false, error: 'Upstream video page unavailable.' });
        return;
      }

      const html = await response.text();
      const videoUrl = extractMp4FromHtml(html);

      if (!videoUrl) {
        res.status(404).json({ success: false, error: 'Direct MP4 URL not found.' });
        return;
      }

      res.json({ success: true, url: videoUrl });
    } catch {
      res.status(502).json({ success: false, error: 'Failed to resolve video source.' });
    }
  });

  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`OYLA server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
