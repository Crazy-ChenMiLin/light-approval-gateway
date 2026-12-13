import { createServer } from 'node:http';
import { harness } from '../tests/harness.mjs';
import { seed } from '../test-support.mjs';
import approval from '../worker.js';
import demo from '../dist/demo-worker.js';
const h = await harness();
seed(h.env);
function serve(port, worker, env) {
  createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const part of req) chunks.push(part);
      const body = Buffer.concat(chunks);
      const request = new Request('http://127.0.0.1:' + port + req.url, {
        method: req.method,
        headers: req.headers,
        ...(!['GET', 'HEAD'].includes(req.method) ? { body, duplex: 'half' } : {}),
      });
      const result = await worker.fetch(request, env);
      res.writeHead(result.status, Object.fromEntries(result.headers));
      const text = await result.text();
      res.end(
        text
          .replaceAll('https://approval.example', 'http://127.0.0.1:8792')
          .replaceAll('https://ai-access-demo.2648740368-855.workers.dev', 'http://127.0.0.1:8794'),
      );
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end(e.message);
    }
  }).listen(port, '127.0.0.1', () => console.log('Local fixture: http://127.0.0.1:' + port));
}
serve(8792, approval, h.env);
serve(8794, demo, h.demoEnv);
console.log('Local-only administrator key: local-preview-key. State is discarded on restart.');
