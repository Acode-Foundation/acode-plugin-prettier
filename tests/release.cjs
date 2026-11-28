const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { pathToFileURL, fileURLToPath } = require('node:url');
const JSZip = require('jszip');
const { JSDOM } = require('jsdom');
const dist = path.resolve(__dirname, '../dist');

test('release archive matches build assets, manifest, version and license', async () => {
    const zip = await JSZip.loadAsync(fs.readFileSync(path.join(dist, '../dist.zip')), { checkCRC32: true });
    const manifest = JSON.parse(await zip.file('plugin.json').async('text'));
    assert.equal(manifest.version, require('../package.json').version);
    assert.equal(manifest.main, 'main.js');
    assert.ok(zip.file('LICENSE'));
    const assets = fs.readdirSync(dist).sort();
    assert.deepEqual([...manifest.files, manifest.main].sort(), assets);
    for (const name of assets) assert.ok((await zip.file(name).async('nodebuffer')).equals(fs.readFileSync(path.join(dist, name))), name);
    assert.ok(fs.statSync(path.join(dist, 'main.js')).size < 300 * 1024, 'startup bundle must not eagerly include parsers');
});

test('built worker loads its real chunks and returns results and serializable errors', async () => {
    const entry = fs.readdirSync(dist).find(name => name.endsWith('.js') && fs.readFileSync(path.join(dist, name), 'utf8').includes('self.onmessage='));
    assert.ok(entry, 'worker entry');
    const messages = [];
    const context = vm.createContext({ console, URL, TextEncoder, TextDecoder, setTimeout, clearTimeout, performance });
    context.self = context;
    context.location = new URL(pathToFileURL(path.join(dist, entry)).href);
    context.importScripts = (...urls) => urls.forEach(url => vm.runInContext(fs.readFileSync(fileURLToPath(url), 'utf8'), context));
    context.postMessage = message => messages.push(message);
    vm.runInContext(fs.readFileSync(path.join(dist, entry), 'utf8'), context);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(typeof context.onmessage, 'function');
    const samples = [
        ['babel', 'const x=1'], ['typescript', 'const x:number=1'], ['html', '<div>x</div>'],
        ['flow', 'const x: number=1'], ['acorn', 'const x=1'], ['meriyah', 'const x=1'],
    ];
    for (const [parser, code] of samples) {
        await context.onmessage({ data: { requestId: parser, code, cursorOptions: { parser, cursorOffset: 0 } } });
        const response = messages.pop();
        assert.equal(response.requestId, parser);
        assert.equal(response.error, undefined, `${parser}: ${response.error?.message}`);
        assert.ok(response.res.formatted.length > 0);
    }
    await context.onmessage({ data: { requestId: 'bad', code: 'import Navbar from', cursorOptions: { parser: 'typescript' } } });
    assert.equal(typeof messages.pop().error.message, 'string');
});

test('built main-thread fallback dynamically loads actual release chunks', { timeout: 30000 }, async () => {
    let init, format, destroy, changeSetting;
    const id = 'acode.plugin.prettier';
    const stack = new Set();
    const manager = {};
    const settings = { value: {}, update() {} };
    const configs = new Map();
    const modules = { settings, fs: uri => ({ exists: async () => configs.has(uri), readFile: async () => configs.get(uri) }), url: path.posix,
        sideButton: () => ({ show() {}, hide() {} }), helpers: {}, toast() {},
        actionStack: { has: id => stack.has(id), remove: id => stack.delete(id) } };
    const api = { require: name => modules[name], setPluginInit: (_, fn, options) => { init = fn; changeSetting = options.cb; }, setPluginUnmount: (_, fn) => { destroy = fn; }, registerFormatter: (_, exts, fn) => { format = fn; }, unregisterFormatter() {} };
    const aceURL = pathToFileURL(require.resolve('ace-builds/src-noconflict/ace')).href;
    const mainURL = pathToFileURL(path.join(dist, 'main.js')).href;
    const dom = new JSDOM(`<script src="${aceURL}"></script><script src="${mainURL}"></script>`, {
        runScripts: 'dangerously', resources: 'usable', url: mainURL,
        beforeParse(window) { window.acode = api; window.editorManager = manager; },
    });
    try {
        await new Promise(resolve => dom.window.addEventListener('load', resolve, { once: true }));
        const page = dom.window.document.createElement('section');
        page.body = dom.window.document.createElement('main'); page.append(page.body);
        page.settitle = () => {}; page.show = () => { stack.add(id); dom.window.document.body.append(page); };
        page.hide = () => { page.onhide?.(); page.remove(); };
        page.get = selector => page.querySelector(selector); page.getAll = selector => page.querySelectorAll(selector);
        const session = dom.window.ace.createEditSession('const lazy=1'); session.setUseWorker(false);
        manager.activeFile = { id: 'file', name: 'lazy.js', session };
        manager.getFile = () => manager.activeFile; manager.on = manager.off = () => {};
        manager.editor = { getCursorPosition: () => session.selection.getCursor(), getSelection: () => session.selection, commands: { addCommand() {}, removeCommand() {} } };
        await init(pathToFileURL(dist).href, page);
        await format();
        assert.equal(session.getValue(), 'const lazy = 1;\n');
        assert.equal(page.body.children.length, 0);
        assert.ok(dom.window.document.scripts.length >= 2);
        manager.activeFile.uri = '/project/lazy.js';
        for (const [name, text] of [
            ['.prettierrc.toml', 'semi = false'],
            ['.prettierrc.json5', '// comment\n{semi:false,}'],
            ['package.yaml', 'prettier:\n  semi: false'],
        ]) {
            configs.clear(); configs.set(`/project/${name}`, text);
            session.setValue('const lazy=1'); await format();
            assert.equal(session.getValue(), 'const lazy = 1\n', name);
            assert.equal(page.body.children.length, 0, page.body.textContent);
        }
        configs.clear();
        configs.set('/project/prettier.config.js', 'globalThis.qaConfigExecuted=true; module.exports={semi:false};');
        session.setValue('const lazy=1'); await format();
        assert.equal(session.getValue(), 'const lazy = 1;\n');
        assert.equal(dom.window.qaConfigExecuted, undefined, 'new installs do not execute JS configs');
        changeSetting('allowJavaScriptConfig', true);
        await format();
        assert.equal(session.getValue(), 'const lazy = 1\n');
        assert.equal(dom.window.qaConfigExecuted, true, 'explicit opt-in executes the built JS loader');
        delete dom.window.qaConfigExecuted;
        changeSetting('allowJavaScriptConfig', false);
        await format();
        assert.equal(session.getValue(), 'const lazy = 1;\n');
        assert.equal(dom.window.qaConfigExecuted, undefined, 'opt-out takes effect immediately');
        assert.equal(page.body.children.length, 0, page.body.textContent);
    } finally {
        destroy?.(); dom.window.close();
    }
});
