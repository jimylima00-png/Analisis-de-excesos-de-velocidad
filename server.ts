import express from 'express';
import fs from 'node:fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter',
];

const USER_AGENT = 'PuntosEnCarretera/1.0 (Geospatial Road Validator)';

// In-memory LRU caches with TTL and memory limits
interface TileCacheEntry {
  ts: number;
  contentType: string;
  buf: Buffer;
}

const MAX_TILE_CACHE_ENTRIES = 800;
const MAX_TILE_CACHE_BYTES = 64 * 1024 * 1024;
const TILE_TTL_MS = 1000 * 60 * 60 * 24;

const overpassCache = new Map<string, { ts: number; data: unknown }>();
const tileCache = new Map<string, TileCacheEntry>();
let tileCacheBytes = 0;

function getOverpassCache(key: string, ttlMs: number): unknown | undefined {
  const entry = overpassCache.get(key);
  if (!entry) return undefined;
  if (Date.now() - entry.ts >= ttlMs) {
    overpassCache.delete(key);
    return undefined;
  }
  overpassCache.delete(key);
  overpassCache.set(key, entry);
  return entry.data;
}

function setOverpassCache(key: string, data: unknown, maxEntries: number) {
  if (overpassCache.has(key)) overpassCache.delete(key);
  overpassCache.set(key, { ts: Date.now(), data });
  while (overpassCache.size > maxEntries) {
    const oldestKey = overpassCache.keys().next().value;
    if (oldestKey === undefined) break;
    overpassCache.delete(oldestKey);
  }
}

function getTileCache(key: string): TileCacheEntry | undefined {
  const entry = tileCache.get(key);
  if (!entry) return undefined;
  if (Date.now() - entry.ts >= TILE_TTL_MS) {
    tileCache.delete(key);
    tileCacheBytes -= entry.buf.length;
    return undefined;
  }
  tileCache.delete(key);
  tileCache.set(key, entry);
  return entry;
}

function setTileCache(key: string, entry: TileCacheEntry) {
  const prev = tileCache.get(key);
  if (prev) {
    tileCache.delete(key);
    tileCacheBytes -= prev.buf.length;
  }
  tileCache.set(key, entry);
  tileCacheBytes += entry.buf.length;

  while (tileCache.size > MAX_TILE_CACHE_ENTRIES || tileCacheBytes > MAX_TILE_CACHE_BYTES) {
    const oldestKey = tileCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = tileCache.get(oldestKey);
    tileCache.delete(oldestKey);
    if (oldest) tileCacheBytes -= oldest.buf.length;
  }
}

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT) || 3000;

  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: true, limit: '2mb' }));

  // Proxy for Overpass API with fast timeout so clients never hang on dead mirrors
  app.post('/api/overpass', async (req, res) => {
    const query = String(req.body?.data || req.body?.query || '');
    if (!query) {
      res.status(400).json({ error: 'Missing Overpass query' });
      return;
    }

    const cached = getOverpassCache(query, 1000 * 60 * 30);
    if (cached !== undefined) {
      res.json(cached);
      return;
    }

    const queryEndpoint = async (endpoint: string) => {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 4000);
      try {
        const upstream = await fetch(endpoint, {
          method: 'POST',
          signal: ctl.signal,
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Accept': 'application/json',
            'User-Agent': USER_AGENT,
          },
          body: 'data=' + encodeURIComponent(query),
        });
        if (!upstream.ok) {
          throw new Error(`${endpoint} -> HTTP ${upstream.status}`);
        }
        return await upstream.json();
      } finally {
        clearTimeout(timer);
      }
    };

    try {
      const json = await Promise.any(OVERPASS_ENDPOINTS.map(queryEndpoint));
      setOverpassCache(query, json, 250);
      res.json(json);
      return;
    } catch (err) {
      const msg = err instanceof AggregateError
        ? err.errors.map((e) => (e instanceof Error ? e.message : String(e))).join('; ')
        : String(err);
      res.status(502).json({ error: `Overpass unavailable: ${msg}` });
    }
  });

  // Fast OpenStreetMap official v0.6 vector map endpoint (reliable global CDN fallback)
  app.get('/api/osm-map', async (req, res) => {
    const bbox = String(req.query.bbox || '').trim();
    if (!/^-?\d+(\.\d+)?,-?\d+(\.\d+)?,-?\d+(\.\d+)?,-?\d+(\.\d+)?$/.test(bbox)) {
      res.status(400).json({ error: 'Invalid bbox parameter' });
      return;
    }

    const cacheKey = `osm_map:${bbox}`;
    const cached = getOverpassCache(cacheKey, 1000 * 60 * 60);
    if (cached !== undefined) {
      res.json(cached);
      return;
    }

    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 12000);
    try {
      const upstream = await fetch(`https://api.openstreetmap.org/api/0.6/map?bbox=${encodeURIComponent(bbox)}`, {
        signal: ctl.signal,
        headers: {
          Accept: 'application/json',
          'User-Agent': USER_AGENT,
        },
      });
      clearTimeout(timer);

      if (!upstream.ok) {
        res.status(upstream.status).json({ error: `OSM API HTTP ${upstream.status}` });
        return;
      }

      const json = await upstream.json();
      setOverpassCache(cacheKey, json, 300);
      res.json(json);
    } catch (err) {
      clearTimeout(timer);
      const msg = err instanceof Error ? err.message : String(err);
      res.status(502).json({ error: `OSM API unavailable: ${msg}` });
    }
  });

  // Proxy for OSM France raster tiles (adds CORS headers for Canvas pixel analysis)
  app.get('/api/tile/:z/:x/:y', async (req, res) => {
    const z = Number(req.params.z);
    const x = Number(req.params.x);
    const y = Number(req.params.y);
    if (!Number.isInteger(z) || !Number.isInteger(x) || !Number.isInteger(y) || z < 0 || z > 20) {
      res.status(400).send('Invalid tile coordinates');
      return;
    }

    const key = `${z}/${x}/${y}`;
    const cached = getTileCache(key);
    if (cached) {
      res.setHeader('Content-Type', cached.contentType);
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.send(cached.buf);
      return;
    }

    const idx = Math.abs(x + y) % 3;
    const subdomains = ['a', 'b', 'c'];
    const urls = [
      `https://${subdomains[idx]}.tile.openstreetmap.fr/osmfr/${z}/${x}/${y}.png`,
      `https://${subdomains[(idx + 1) % 3]}.tile.openstreetmap.fr/osmfr/${z}/${x}/${y}.png`,
      `https://${subdomains[(idx + 2) % 3]}.tile.openstreetmap.fr/osmfr/${z}/${x}/${y}.png`,
    ];

    for (const url of urls) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 12000);
      try {
        const upstream = await fetch(url, {
          signal: ctl.signal,
          headers: { 'User-Agent': USER_AGENT },
        });
        clearTimeout(timer);
        if (!upstream.ok) continue;

        const arrayBuf = await upstream.arrayBuffer();
        const buf = Buffer.from(arrayBuf);
        const contentType = upstream.headers.get('content-type') || 'image/png';

        setTileCache(key, { ts: Date.now(), contentType, buf });

        res.setHeader('Content-Type', contentType);
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.send(buf);
        return;
      } catch {
        clearTimeout(timer);
      }
    }

    res.status(502).send('Tile fetch failed');
  });

  // Proxy for Google Satellite tiles (caches z<=20 imagery with CORS headers)
  app.get('/api/sat-tile/:z/:x/:y', async (req, res) => {
    const z = Number(req.params.z);
    const x = Number(req.params.x);
    const y = Number(req.params.y);
    if (!Number.isInteger(z) || !Number.isInteger(x) || !Number.isInteger(y) || z < 0 || z > 21) {
      res.status(400).send('Invalid satellite tile coordinates');
      return;
    }

    const key = `sat:${z}/${x}/${y}`;
    const cached = getTileCache(key);
    if (cached) {
      res.setHeader('Content-Type', cached.contentType);
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.send(cached.buf);
      return;
    }

    const s = String(Math.abs(x + y) % 4);
    const urls = [
      `https://mt${s}.google.com/vt/lyrs=s&x=${x}&y=${y}&z=${z}`,
      `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`,
    ];

    for (const url of urls) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 12000);
      try {
        const upstream = await fetch(url, {
          signal: ctl.signal,
          headers: { 'User-Agent': USER_AGENT },
        });
        clearTimeout(timer);
        if (!upstream.ok) continue;

        const arrayBuf = await upstream.arrayBuffer();
        const buf = Buffer.from(arrayBuf);
        const contentType = upstream.headers.get('content-type') || 'image/jpeg';

        setTileCache(key, { ts: Date.now(), contentType, buf });

        res.setHeader('Content-Type', contentType);
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.send(buf);
        return;
      } catch {
        clearTimeout(timer);
      }
    }

    res.status(502).send('Satellite tile fetch failed');
  });

  const resolveAssetFile = (fileName: string): string | null => {
    const candidates = [
      path.resolve(__dirname, 'public', fileName),
      path.resolve(__dirname, 'dist', fileName),
    ];
    return candidates.find((p) => fs.existsSync(p)) ?? null;
  };

  app.get('/api/manual-docx', (_req, res) => {
    const fileName = 'Instructivo_Uso_Deteccion_Excesos_Velocidad.docx';
    const filePath = resolveAssetFile(fileName);
    if (!filePath) {
      res.status(404).json({ error: 'Manual DOCX no encontrado' });
      return;
    }
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    );
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(filePath);
  });

  app.get('/api/standalone-html', (_req, res) => {
    const fileName = 'puntos_en_carretera.html';
    const filePath = resolveAssetFile(fileName);
    if (!filePath) {
      res.status(404).json({ error: 'HTML standalone no encontrado' });
      return;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(filePath);
  });

  app.use(express.static(path.resolve(__dirname, 'public')));

  if (process.env.NODE_ENV !== 'production') {
    const vitePromise = createViteServer({
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR === 'true' ? false : undefined,
        // El preview del sandbox llega con un host externo (…e2b.app);
        // Vite 8 lo bloquea con 403 por defecto en modo dev.
        allowedHosts: true,
      },
      appType: 'spa',
    });

    app.use(async (req, res, next) => {
      try {
        const vite = await vitePromise;
        vite.middlewares(req, res, next);
      } catch (err) {
        next(err);
      }
    });
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
