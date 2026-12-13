import { createServer } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
const dir = new URL('../artifacts/', import.meta.url);
await mkdir(dir, { recursive: true });
createServer(async (req, res) => {
  if (req.method === 'POST') {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > 4 * 1024 * 1024) {
        res.writeHead(413);
        res.end();
        return;
      }
      chunks.push(c);
    }
    const form = new URLSearchParams(Buffer.concat(chunks).toString());
    const name = form.get('name');
    if (!['studio', 'approved', 'demo'].includes(name)) {
      res.writeHead(400);
      res.end();
      return;
    }
    const bytes = Buffer.from(form.get('image') || '', 'base64');
    await writeFile(new URL(name + '.png', dir), bytes);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<p>截图已保存</p>');
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; form-action 'self'",
  });
  res.end(
    '<form method="post"><label>截图名称<input name="name"></label><label>截图内容<textarea name="image"></textarea></label><button>保存截图</button></form>',
  );
}).listen(8796, '127.0.0.1', () => console.log('Local screenshot sink ready.'));
