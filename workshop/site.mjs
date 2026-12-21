// Unpacks and serves one commit's shop. Shared by the verify job and the film.
// It must not import verify.mjs: that module waits at its top level while it runs as the job,
// so a film importing it back would wait forever (it did, on GitHub, until each film timed out).
import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };

/** Unpacks shop/ exactly as it is in one commit. The working copy is never used. */
export function unpack(repo, commit, into) {
  mkdirSync(into, { recursive: true });
  const tar = execFileSync('git', ['archive', '--format=tar', commit, 'shop'], { cwd: repo, maxBuffer: 50_000_000 });
  execFileSync('tar', ['-x', '-C', into], { input: tar });
  return join(into, 'shop');
}
export function serve(root) {
  const server = createServer((req, res) => {
    const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname));
    const file = join(root, path.endsWith(sep) ? join(path, 'index.html') : path);
    if (req.method !== 'GET' || !file.startsWith(root + sep) || !existsSync(file) || !statSync(file).isFile()) {
      // Browsers ask for an icon on their own. That must not look like a page fault.
      res.writeHead(path === '/favicon.ico' ? 204 : 404); return res.end();
    }
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    createReadStream(file).pipe(res);
  });
  return new Promise((ok, no) => server.once('error', no).listen(0, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((d) => { server.close(d); server.closeAllConnections(); }) })));
}
