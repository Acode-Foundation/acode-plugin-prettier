const fs = require('node:fs');
const path = require('node:path');

// The public development tunnel only needs the installable archive.
module.exports = function handleRequest(req, res) {
  if (!['GET', 'HEAD'].includes(req.method)) {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    res.end();
    return;
  }
  if (req.url.split('?')[0] !== '/dist.zip') {
    res.writeHead(404);
    res.end('Not Found');
    return;
  }
  const archive = path.resolve(__dirname, '../dist.zip');
  fs.stat(archive, (error, stat) => {
    if (error || !stat.isFile()) {
      res.writeHead(404);
      res.end('Build the plugin first.');
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Length': stat.size,
      'Cache-Control': 'no-store',
    });
    if (req.method === 'HEAD') return res.end();
    const stream = fs.createReadStream(archive);
    stream.on('error', error => res.destroy(error));
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  });
};
