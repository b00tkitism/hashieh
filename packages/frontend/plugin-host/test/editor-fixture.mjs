import { once } from 'node:events';
import { createServer } from 'node:http';

// Send the editor bundle directly. Routing a fresh copy through Playwright
// for every page can exhaust the navigation budget on a busy runner.
export async function serveEditor(contents) {
  const bundle = Buffer.from(contents);
  const html =
    '<!doctype html><meta charset="utf-8"><body><script type="module" src="/app.js"></script>';
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url ?? '/', 'http://127.0.0.1');
    const js = pathname.endsWith('.js');
    response.writeHead(200, {
      'content-type': js ? 'text/javascript' : 'text/html; charset=utf-8',
    });
    response.end(js ? bundle : html);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  server.unref();
  return {
    origin: `http://127.0.0.1:${server.address().port}/`,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}
