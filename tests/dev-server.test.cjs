const { test } = require('node:test');
const assert = require('node:assert/strict');
const handleRequest = require('../dev/serve-plugin.cjs');

test('development download handler cannot expose repository or sibling files', () => {
    for (const url of ['/.env', '/package.json', '/.git/config', '/../acode-plugin-prettier-secret/key', '/%2e%2e/secret', '/dist.zip/../.env', '/dist.zip%00/.env', '/']) {
        const response = { writeHead(status) { this.status = status; }, end(body) { this.body = body; } };
        handleRequest({ method: 'GET', url }, response);
        assert.equal(response.status, 404, url);
    }
    const response = { writeHead(status) { this.status = status; }, end() {} };
    handleRequest({ method: 'POST', url: '/dist.zip' }, response);
    assert.equal(response.status, 405);
});

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { PassThrough } = require('node:stream');
const { finished } = require('node:stream/promises');

function loadHandler(fileSystem) {
    const module = { exports: {} };
    const filename = require.resolve('../dev/serve-plugin.cjs');
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
        module, __dirname: path.dirname(filename),
        require: name => name === 'node:fs' ? fileSystem : require(name),
    });
    return module.exports;
}

function response() {
    const res = new PassThrough();
    res.writeHead = (status, headers) => { res.status = status; res.headers = headers; };
    res.chunks = [];
    res.on('data', chunk => res.chunks.push(chunk));
    return res;
}

test('download size and bytes use the same open archive across an atomic rebuild', { timeout: 5000 }, async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'prettier-download-'));
    const archive = path.join(directory, 'dist.zip');
    const replacement = path.join(directory, 'next.zip');
    const oldBytes = Buffer.from('old archive');
    const newBytes = Buffer.from('new archive with a different size');
    fs.writeFileSync(archive, oldBytes); fs.writeFileSync(replacement, newBytes);
    try {
        let rebuilt = false;
        const handler = loadHandler({ ...fs,
            open: (_, flags, callback) => fs.open(archive, flags, callback),
            fstat: (fd, callback) => fs.fstat(fd, (error, stat) => {
                if (!error && !rebuilt) { fs.renameSync(replacement, archive); rebuilt = true; }
                callback(error, stat);
            }),
        });
        const first = response();
        const complete = finished(first);
        handler({ method: 'GET', url: '/dist.zip?download=1' }, first);
        await complete;
        assert.equal(rebuilt, true);
        assert.equal(first.status, 200);
        assert.equal(first.headers['Content-Length'], oldBytes.length);
        assert.deepEqual(Buffer.concat(first.chunks), oldBytes);
        const second = response(); const secondComplete = finished(second);
        handler({ method: 'GET', url: '/dist.zip' }, second); await secondComplete;
        assert.equal(second.headers['Content-Length'], newBytes.length);
        assert.deepEqual(Buffer.concat(second.chunks), newBytes);
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('HEAD, stat failures and disconnected clients release the opened archive', { timeout: 5000 }, async () => {
    for (const mode of ['HEAD', 'stat-error', 'directory', 'disconnected']) {
        let close;
        const closed = new Promise(resolve => { close = resolve; });
        const res = response();
        const handler = loadHandler({
            open: (_, flags, callback) => callback(null, 42),
            fstat: (fd, callback) => {
                if (mode === 'disconnected') res.destroy();
                callback(mode === 'stat-error' ? new Error('unreadable') : null,
                    { size: 123, isFile: () => mode !== 'directory' });
            },
            close: (fd, callback) => { assert.equal(fd, 42); callback(null); close(); },
            createReadStream() { assert.fail('these paths must not open a stream'); },
        });
        handler({ method: mode === 'HEAD' ? 'HEAD' : 'GET', url: '/dist.zip' }, res);
        await closed;
        if (mode === 'HEAD') {
            assert.equal(res.status, 200);
            assert.equal(res.headers['Content-Length'], 123);
            assert.equal(Buffer.concat(res.chunks).length, 0);
        } else if (mode !== 'disconnected') assert.equal(res.status, 404);
        else assert.equal(res.status, undefined);
    }
});
