// @ts-nocheck
/**
 * Minimal static server for a production build (`dist/`), standing in for the
 * CDN: hashed assets are immutable-cached, HTML/JSON revalidate. Serving from
 * localhost keeps transfer time out of the measurement — the benchmark is
 * about what the app does with the bytes, not how fast a CDN delivers them.
 */
import {createServer} from 'node:http';
import {createReadStream, existsSync, statSync} from 'node:fs';
import {extname, join, normalize} from 'node:path';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.mp3': 'audio/mpeg',
  '.tgs': 'application/octet-stream',
  '.bin': 'application/octet-stream',
  '.xml': 'application/xml'
};

const HASHED = /-[A-Za-z0-9_-]{8}\.(js|css|wasm)$/;

export async function startStaticServer(root: string, port = 8080): Promise<{close(): Promise<void>; url: string}> {
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    let pathname = decodeURIComponent(url.pathname);
    if(pathname.endsWith('/')) pathname += 'index.html';
    const file = normalize(join(root, pathname));
    if(!file.startsWith(normalize(root)) || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404, {'content-type': 'text/plain'});
      res.end('not found');
      return;
    }
    const headers: Record<string, string> = {
      'content-type': MIME[extname(file)] || 'application/octet-stream',
      'cache-control': HASHED.test(file) ? 'public, max-age=31536000, immutable' : 'no-cache'
    };
    res.writeHead(200, headers);
    createReadStream(file).pipe(res);
  });
  server.keepAliveTimeout = 60000;
  await new Promise<void>((resolve) => server.listen(port, 'localhost', resolve));
  return {
    url: `http://localhost:${port}`,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    })
  };
}
