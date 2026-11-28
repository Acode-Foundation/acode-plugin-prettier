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
