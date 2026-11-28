const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { transformSync } = require('@babel/core');
const { JSDOM } = require('jsdom');
const prettier = require('prettier/standalone');
const plugins = ['acorn', 'angular', 'babel', 'estree', 'flow', 'glimmer', 'graphql', 'html', 'markdown', 'meriyah', 'postcss', 'typescript', 'yaml'].map(name => require(`prettier/plugins/${name}`));
const pluginId = 'acode.plugin.prettier';
const compile = file => transformSync(fs.readFileSync(file, 'utf8').replaceAll('import.meta.url', '"file:///plugin/main.js"'), { configFile: false, babelrc: false, presets: [['@babel/preset-env', { targets: { node: 'current' } }]] }).code;
const configModule = { exports: {} };
vm.runInNewContext(compile('src/config.js'), { module: configModule, exports: configModule.exports, require });
const { getConfigFile, parseConfig } = configModule.exports;
const source = compile('src/main.js');
let env;

async function setup(Worker, options = {}) {
    const dom = new JSDOM('<!doctype html><body></body>', { runScripts: 'outside-only' });
    const { window } = dom;
    window.eval(fs.readFileSync(require.resolve('ace-builds/src-noconflict/ace'), 'utf8'));
    const page = window.document.createElement('wc-page');
    const header = window.document.createElement('header');
    const body = window.document.createElement('main');
    page.append(header, body);
    page.body = body;
    page.settitle = title => { header.textContent = title; };
    page.get = selector => page.querySelector(selector);
    page.getAll = selector => page.querySelectorAll(selector);
    const stack = [];
    const actionStack = { has: id => stack.some(x => x.id === id), remove: id => { const i = stack.findIndex(x => x.id === id); if (i >= 0) stack.splice(i, 1); }, pop: () => stack.pop()?.action() };
    page.show = () => { stack.push({ id: pluginId, action: page.hide }); window.document.body.append(page); };
    page.onhide = () => actionStack.remove(pluginId);
    page.hide = () => { page.onhide(); page.remove(); };
    const settings = { value: options.savedSettings ? { [pluginId]: options.savedSettings } : {}, update() {} };
    const commands = {};
    const toasts = [];
    const timers = [];
    const originalSetTimeout = window.setTimeout.bind(window);
    if (options.fakeTimeouts) window.setTimeout = (cb, ms) => ms === 30000 ? (timers.push(cb), -timers.length) : originalSetTimeout(cb, ms);
    const files = new Map();
    const editor = {
        getCursorPosition: () => manager.activeFile.session.selection.getCursor(),
        getSelection: () => manager.activeFile.session.selection,
        commands: { addCommand: c => { commands[c.name] = c; }, removeCommand: c => { delete commands[c.name]; } },
    };
    const manager = { editor, getFile: id => files.get(id), on() {}, off() {} };
    const handles = new Map();
    const fsApi = uri => ({ exists: async () => handles.has(uri), readFile: async () => handles.get(uri) });
    let init, destroy, format, changeSetting;
    const api = {
        require: name => ({ settings, fs: fsApi, url: path.posix, sideButton: () => ({ show() {}, hide() {} }), helpers: { showAd() {} }, toast: message => toasts.push(message), actionStack })[name],
        setPluginInit: (id, fn, settings) => { init = fn; changeSetting = settings.cb; }, setPluginUnmount: (id, fn) => { destroy = fn; },
        registerFormatter: (id, extensions, fn) => { format = fn; }, unregisterFormatter() {},
    };
    window.acode = api;
    const context = dom.getInternalVMContext();
    Object.assign(context, { acode: api, editorManager: manager, Worker, require: name => {
        if (name === './config') return configModule.exports;
        if (name === './format') {
            const module = { exports: {} };
            vm.runInContext(`(function(module,exports){${compile('src/format.js')}\n})(__formatModule,__formatModule.exports)`, Object.assign(context, { __formatModule: module }));
            return module.exports;
        }
        if (name === './editor') {
            const module = { exports: {} };
            vm.runInContext(`(function(module,exports){${compile('src/editor.js')}\n})(__editorModule,__editorModule.exports)`, Object.assign(context, { __editorModule: module }));
            return module.exports;
        }
        if (name === './prettierPlugins') return { default: plugins, __esModule: true };
        if (name === '../plugin.json') return require('../plugin.json');
        if (name === 'html-tag-js') {
            // Use the real DOM helper in the same window as the plugin.
            const module = { exports: {} };
            vm.runInContext(`(function(module,exports){${fs.readFileSync(require.resolve('html-tag-js'), 'utf8')}\n})(__tagModule,__tagModule.exports)`, Object.assign(context, { __tagModule: module }));
            return module.exports;
        }
        return require(name);
    }, exports: {} });
    vm.runInContext(source, context);
    await init('/plugin/', page, {});
    const addFile = (name, code) => {
        const session = window.ace.createEditSession(code);
        session.setUseWorker(false);
        const file = { id: String(files.size + 1), name, session, makeActive() { manager.activeFile = file; } };
        files.set(file.id, file); manager.activeFile = file; return file;
    };
    env = { window, page, header, body, stack, actionStack, settings, commands, files, handles, manager, addFile, format: () => format(), init: () => init('/plugin/', page), destroy, changeSetting, toasts, timers, close: () => dom.window.close() };
    return env;
}
afterEach(() => { env?.destroy(); env?.close(); env = undefined; });

class DeferredWorker {
    static current;
    requests = [];
    constructor() { DeferredWorker.current = this; }
    postMessage(request) { this.requests.push(request); }
    terminate() { this.terminated = true; }
    async finish(index = 0) {
        const request = this.requests[index];
        try { this.onmessage({ data: { requestId: request.requestId, res: await prettier.formatWithCursor(request.code, { ...request.cursorOptions, plugins }) } }); }
        catch (error) { this.onmessage({ data: { requestId: request.requestId, error: { message: error.message } } }); }
    }
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('invalid TSX remains intact; logs stay below header, escape source, and Back closes once', async () => {
    const e = await setup();
    const code = "import Navbar from\nimport './globals.css';\n// <img src=x onerror=alert(1)>";
    const file = e.addFile('<img src=x>.tsx', code);
    for (let i = 0; i < 12; i++) await e.format();
    e.commands['Prettier Logs'].exec();
    assert.equal(file.session.getValue(), code);
    assert.equal(e.page.firstElementChild, e.header);
    assert.equal(e.body.children.length, 10);
    assert.equal(e.page.querySelector('img'), null);
    assert.match(e.body.textContent, /Expression expected/);
    assert.equal(e.stack.length, 1);
    e.actionStack.pop();
    assert.equal(e.page.isConnected, false);
    assert.equal(e.stack.length, 0);
});

test('valid TSX formats and clears previous errors, including an EOF cursor', async () => {
    const e = await setup();
    const file = e.addFile('layout.tsx', 'import Navbar from');
    await e.format();
    file.session.setValue("import Navbar from './Navbar';\nexport default function Layout(){return <Navbar/>}");
    file.session.selection.moveCursorToPosition(file.session.doc.indexToPosition(file.session.getValue().length));
    await e.format();
    assert.match(file.session.getValue(), /return <Navbar \/>;/);
    assert.equal(e.body.children.length, 0);
    assert.equal(file.session.selection.getCursor().row, 3);
});

test('selection formats in full TSX context and retains surrounding lines', async () => {
    const e = await setup();
    const file = e.addFile('layout.tsx', 'export default function Layout() {\n    return <div a = "x">hello</div>\n}\nconst untouched=1');
    file.session.selection.setSelectionRange({ start: { row: 1, column: 4 }, end: { row: 2, column: 0 } });
    await e.commands['Prettier: Format Selection'].exec();
    assert.equal(e.body.children.length, 0);
    assert.match(file.session.getValue(), /    return <div a="x">hello<\/div>;/);
    assert.ok(file.session.getValue().endsWith('const untouched=1'));
});

test('format promise waits for worker; edits and superseded requests are protected', async () => {
    const e = await setup(DeferredWorker);
    const file = e.addFile('a.js', 'const a=1');
    let settled = false;
    const first = e.format().then(() => { settled = true; });
    await tick();
    assert.equal(settled, false);
    file.session.setValue('const a=2');
    await DeferredWorker.current.finish(); await first;
    assert.equal(file.session.getValue(), 'const a=2');
    const second = e.format(); await tick();
    const third = e.format(); await tick();
    await DeferredWorker.current.finish(2); await third;
    await DeferredWorker.current.finish(1); await second;
    assert.equal(file.session.getValue(), 'const a = 2;\n');
});

test('switching files preserves the target cursor; closing files discards responses', async () => {
    const e = await setup(DeferredWorker);
    const file = e.addFile('a.js', 'const a=1');
    file.session.selection.moveCursorToPosition({ row: 0, column: 9 });
    const pending = e.format(); await tick();
    const other = e.addFile('b.js', 'x');
    await DeferredWorker.current.finish(); await pending;
    assert.equal(other.session.getValue(), 'x');
    assert.equal(file.session.selection.getCursor().column, 11);
    const removed = e.format(); await tick(); e.files.delete(other.id);
    await DeferredWorker.current.finish(1); await removed;
    assert.equal(other.session.getValue(), 'x');
});

test('worker failures settle pending work; retry restarts the worker and unload is safe', async () => {
    const e = await setup(DeferredWorker);
    const file = e.addFile('a.js', 'const a=1');
    const pending = e.format(); await tick();
    DeferredWorker.current.onerror({ preventDefault() {} }); await pending;
    assert.match(e.body.textContent, /worker stopped/);
    const failedWorker = DeferredWorker.current;
    const retry = e.format(); await tick();
    assert.notEqual(DeferredWorker.current, failedWorker);
    await DeferredWorker.current.finish(); await retry;
    assert.equal(file.session.getValue(), 'const a = 1;\n');
    assert.equal(e.body.children.length, 0);
    e.destroy();
    await e.format();
});

test('config lookup walks to workspace root, prefers nearest config and package key', async () => {
    const handles = new Map([['/project/.prettierrc', 'semi: false'], ['/project/package.json', '{}']]);
    const deps = { allowJavaScriptConfig: true, folders: [{ url: '/project' }, { url: '/project-other' }], url: path.posix, fs: uri => ({ exists: async () => handles.has(uri), readFile: async () => handles.get(uri) }) };
    const file = { uri: '/project/src/layout.tsx' };
    assert.equal((await getConfigFile(file, deps)).semi, false);
    handles.set('/project/src/prettier.config.mjs', 'const config = {tabWidth: 3}; export default config;');
    assert.equal((await getConfigFile(file, deps)).tabWidth, 3);
    handles.set('/project/src/package.json', '{"prettier":{"tabWidth":6}}');
    assert.equal((await getConfigFile(file, deps)).tabWidth, 6);
    assert.equal(await getConfigFile({ uri: '/project-other/a.js' }, deps), undefined);
    handles.set('/.prettierrc', 'tabWidth: 8');
    assert.equal((await getConfigFile({ uri: '/a.js' }, deps)).tabWidth, 8);
});

test('config formats parse and invalid config is reported without changing the file', async () => {
    assert.equal(parseConfig('.prettierrc.toml', 'tabWidth = 3').tabWidth, 3);
    assert.equal(parseConfig('prettier.config.cjs', 'module.exports = {semi:false};', { allowJavaScriptConfig: true }).semi, false);
    assert.throws(() => parseConfig('.prettierrc', '- semi'), /configuration object/);
    const e = await setup();
    const file = e.addFile('a.js', 'const a=1'); file.uri = '/project/a.js';
    e.handles.set('/project/.prettierrc.json', '{');
    await e.format();
    assert.equal(file.session.getValue(), 'const a=1');
    assert.match(e.body.textContent, /Cannot read/);
});

test('bundled parsers format the supported language families', async () => {
    const e = await setup();
    const samples = {
        'a.html': '<div><span>x</span></div>', 'a.css': 'a{color:red}',
        'a.scss': '$c:red;a{color:$c}', 'a.less': '@c:red;a{color:@c}',
        'a.js': 'const a={x:1}', 'a.jsx': 'const a=<div/>',
        'a.mts': 'const a:number=1', 'a.cts': 'const a:number=1',
        'a.vue': '<template><div>{{ x }}</div></template><script setup lang="ts">const x:number=1</script>',
        'a.json': '{"x":1}', 'a.json5': '{x:1}', 'a.hbs': '<div>{{name}}</div>',
        'a.md': '# hello\n\ntext', 'a.mdx': '# hello\n\n<Component a={1}/>',
        'a.yaml': 'x: [1,2]', 'a.graphql': 'query { user { id name } }',
    };
    for (const [name, code] of Object.entries(samples)) {
        const file = e.addFile(name, code);
        await e.format();
        assert.equal(e.body.children.length, 0, `${name}: ${e.body.textContent}`);
        assert.ok(file.session.getValue().length > 0, name);
    }
});

test('worker constructor fallback and teardown do not leave pending format requests', async () => {
    let e = await setup(class { constructor() { throw new Error('Worker unavailable'); } });
    const file = e.addFile('a.js', 'const a=1');
    await e.format(); assert.equal(file.session.getValue(), 'const a = 1;\n');
    e.destroy(); e.close();
    e = await setup(DeferredWorker);
    const other = e.addFile('b.js', 'const b=1');
    const pending = e.format(); await tick(); e.destroy(); await e.init(); await pending;
    assert.equal(other.session.getValue(), 'const b=1');
    assert.equal(e.body.children.length, 0);
});

test('CodeMirror uses live selection, and offsets handle CRLF and EOF', () => {
    const module = { exports: {} };
    vm.runInNewContext(compile('src/editor.js'), { module, exports: module.exports });
    const { getSelection, positionToOffset, offsetToPosition } = module.exports;
    const doc = { lineAt: offset => ({ number: offset < 4 ? 1 : 2, from: offset < 4 ? 0 : 4 }) };
    const file = { session: { doc, selection: { main: { from: 0, to: 0, head: 0 } } } };
    const live = { state: { doc, selection: { main: { from: 4, to: 7, head: 7 } } } };
    const selection = getSelection(file, live);
    assert.equal(selection.cursor.row, 1);
    assert.equal(selection.cursor.column, 3);
    assert.equal(selection.range.start.row, 1);
    assert.equal(positionToOffset('abc\r\ndef', { row: 1, column: 3 }), 8);
    assert.equal(offsetToPosition('abc\r\ndef', 8).column, 3);
    assert.equal(offsetToPosition('abc\r\n', 5).row, 1);
});

test('unsupported config keys preserve base options and warn once; empty arrays are accepted', async () => {
    const e = await setup();
    const file = e.addFile('a.js', 'const a=1'); file.uri = '/project/a.js';
    e.handles.set('/project/.prettierrc', JSON.stringify({ semi: false, plugins: ['prettier-plugin-tailwindcss'], overrides: [{ files: '*.md', options: { proseWrap: 'always' } }] }));
    await e.format(); await e.format();
    assert.equal(file.session.getValue(), 'const a = 1\n');
    assert.equal(e.toasts.length, 1);
    assert.match(e.toasts[0], /plugins and overrides are ignored/);
    assert.equal(e.body.children.length, 0);
    e.handles.set('/project/.prettierrc', '{"semi":true,"plugins":[],"overrides":[]}');
    await e.format();
    assert.equal(file.session.getValue(), 'const a = 1;\n');
    assert.equal(e.toasts.length, 1);
});

test('config probes run concurrently and skip failed probes without masking configs', async () => {
    const releases = [];
    const lookup = getConfigFile({ uri: '/project/a.js' }, {
        folders: [], url: path.posix,
        fs: uri => ({ exists: () => new Promise(resolve => releases.push(() => resolve(uri.endsWith('.prettierrc')))), readFile: async () => 'semi: false' }),
    });
    await tick(); assert.ok(releases.length > 1, 'probes should not wait for earlier probes');
    releases.forEach(resolve => resolve());
    assert.equal((await lookup).semi, false);
    const warnings = [];
    const deps = { folders: [{ url: '/project' }], url: path.posix, warn: message => warnings.push(message),
        fs: uri => ({ exists: async () => {
            if (uri.endsWith('package.json')) throw new Error('Permission denied');
            return uri === '/project/.prettierrc';
        }, readFile: async () => 'semi: false' }) };
    assert.equal((await getConfigFile({ uri: '/project/src/a.js' }, deps)).semi, false);
    assert.equal(warnings.length, 0);
    deps.fs = () => ({ exists: async () => { throw new Error('Permission denied'); } });
    assert.equal(await getConfigFile({ uri: '/project/a.js' }, deps), undefined);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Permission denied/);
});

test('malformed/null package manifests fall through, JSON5 and package.yaml configs work', async () => {
    const files = new Map([['/p/package.json', '{'], ['/p/.prettierrc.json5', '// comment\n{semi:false,}']]);
    const deps = { folders: [], url: path.posix, fs: uri => ({ exists: async () => files.has(uri), readFile: async () => files.get(uri) }) };
    assert.equal((await getConfigFile({ uri: '/p/a.js' }, deps)).semi, false);
    files.set('/p/package.json', '{"prettier":null}');
    files.set('/p/package.yaml', 'prettier:\n  tabWidth: 3');
    assert.equal((await getConfigFile({ uri: '/p/a.js' }, deps)).tabWidth, 3);
    assert.equal(parseConfig('.prettierrc.json5', '{singleQuote:true,}').singleQuote, true);
});

test('JavaScript configs default to disabled; opt-in errors cannot navigate source', async () => {
    const e = await setup();
    const file = e.addFile('a.js', 'const a=1'); file.uri = '/project/a.js';
    e.handles.set('/project/.prettierrc.js', 'throw new Error("executed (3:5)")');
    assert.equal(e.settings.value[pluginId].allowJavaScriptConfig, false);
    assert.equal(parseConfig('prettier.config.js', 'throw new Error("must not execute")'), undefined);
    await e.format();
    assert.equal(e.body.textContent, '');
    assert.equal(file.session.getValue(), 'const a = 1;\n');
    assert.match(e.toasts[0], /JavaScript config skipped/);
    e.changeSetting('allowJavaScriptConfig', true);
    await e.format();
    assert.match(e.body.textContent, /executed \(3:5\)/);
    const cursor = file.session.selection.getCursor();
    e.body.firstElementChild.click();
    assert.deepEqual(file.session.selection.getCursor(), cursor);
    assert.equal(e.page.isConnected, true);
});

test('covered logs come to the front with one stack entry, preserving non-error content', async () => {
    const e = await setup(); const file = e.addFile('a.js', 'const =');
    await e.format();
    const overlay = e.window.document.createElement('aside'); e.window.document.body.append(overlay);
    const entry = e.stack[0];
    await e.format();
    assert.equal(e.window.document.body.lastElementChild, overlay);
    assert.equal(e.stack[0], entry);
    const notice = e.window.document.createElement('aside'); e.body.append(notice);
    const cover = e.window.document.createElement('wc-page'); e.window.document.body.append(cover);
    e.commands['Prettier Logs'].exec();
    assert.equal(e.window.document.body.lastElementChild, e.page);
    assert.equal(e.stack.length, 1);
    for (let i = 0; i < 12; i++) await e.format();
    assert.equal(e.body.querySelectorAll('[data-type="error"]').length, 10);
    assert.equal(notice.parentNode, e.body);
    e.files.delete(file.id); file.id = 'id"[unsafe]'; e.files.set(file.id, file);
    await e.format(); file.session.setValue('const a=1'); await e.format();
    assert.equal(e.body.querySelectorAll('[data-type="error"]').length, 9);
});

test('range formatting only replaces changed text and keeps outside anchors intact', async () => {
    const e = await setup();
    const file = e.addFile('a.tsx', 'function Layout() {\n    return <div a = "x">hello</div>\n}\nconst untouched=1');
    const anchor = file.session.doc.createAnchor(3, 6);
    const replacements = [];
    const replace = file.session.replace.bind(file.session);
    file.session.replace = (range, text) => { replacements.push(range); return replace(range, text); };
    file.session.selection.setSelectionRange({ start: { row: 1, column: 4 }, end: { row: 2, column: 0 } });
    await e.commands['Prettier: Format Selection'].exec();
    assert.equal(replacements.length, 1);
    assert.equal(replacements[0].start.row, 1);
    assert.equal(replacements[0].end.row, 1);
    assert.equal(anchor.getPosition().row, 3);
    assert.equal(anchor.getPosition().column, 6);
});

test('timed-out request does not reject peers; an idle timed-out worker is replaced', async () => {
    const e = await setup(DeferredWorker, { fakeTimeouts: true });
    e.addFile('a.js', 'const a=1'); const first = e.format(); await tick();
    const aWorker = DeferredWorker.current;
    e.addFile('b.js', 'const b=1'); const second = e.format(); await tick();
    e.timers[0](); await first;
    assert.match(e.body.textContent, /timed out/);
    assert.equal(aWorker.terminated, undefined);
    await aWorker.finish(1); await second;
    assert.equal(e.manager.activeFile.session.getValue(), 'const b = 1;\n');
    assert.equal(aWorker.terminated, true);
    const retry = e.format(); await tick();
    assert.notEqual(DeferredWorker.current, aWorker);
    await DeferredWorker.current.finish(); await retry;
});

test('consecutive worker failures fall back, post failures settle, init/unload are idempotent', async () => {
    const e = await setup(DeferredWorker);
    const initial = DeferredWorker.current; await e.init(); assert.equal(DeferredWorker.current, initial);
    const file = e.addFile('a.js', 'const a=1');
    let run = e.format(); await tick(); initial.onmessageerror(); await run;
    run = e.format(); await tick(); DeferredWorker.current.onerror({ preventDefault() {} }); await run;
    await e.format(); assert.equal(file.session.getValue(), 'const a = 1;\n');
    e.destroy(); e.destroy(); await e.init();
    const failedPostWorker = DeferredWorker.current;
    failedPostWorker.postMessage = () => { throw new Error('Cannot clone request'); };
    await e.format(); assert.match(e.body.textContent, /Cannot clone request/);
    assert.equal(failedPostWorker.terminated, true);
    const retry = e.format(); await tick();
    assert.notEqual(DeferredWorker.current, failedPostWorker);
    await DeferredWorker.current.finish(); await retry;
    assert.equal(e.body.children.length, 0);
    assert.equal(Object.keys(e.commands).length, 2);
});

test('editor capture errors are logged and read-only files are not changed', async () => {
    const e = await setup(); const file = e.addFile('a.js', 'const a=1');
    file.editable = false; await e.format();
    assert.equal(file.session.getValue(), 'const a=1'); assert.match(e.toasts[0], /read-only/);
    Object.defineProperty(file, 'editable', { configurable: true, get() { throw new Error('editable failed'); } });
    await e.format(); assert.match(e.body.textContent, /editable failed/);
    Object.defineProperty(file, 'editable', { value: true });
    file.session.getValue = () => { throw new Error('capture failed'); };
    await e.format(); assert.match(e.body.textContent, /capture failed/);
});

test('minimal edits and cursor restoration work with real CodeMirror state, inactive tabs and CRLF', () => {
    const { EditorState } = require('@codemirror/state');
    const manager = { activeFile: null };
    const module = { exports: {} };
    vm.runInNewContext(compile('src/editor.js'), { module, exports: module.exports, editorManager: manager });
    const { replaceChangedText, moveCursor, getSelection } = module.exports;
    let state = EditorState.create({ doc: 'const a=1\r\nconst b=2' });
    const file = { get session() { return state; }, set session(value) { state = value; } };
    const session = { replace(range, insert) {
        const offset = pos => state.doc.line(pos.row + 1).from + pos.column;
        state = state.update({ changes: { from: offset(range.start), to: offset(range.end), insert } }).state;
    } };
    replaceChangedText(session, state.sliceDoc().replaceAll('\n', '\r\n'), 'const a = 1;\r\nconst b=2');
    assert.equal(state.sliceDoc(), 'const a = 1;\nconst b=2');
    moveCursor(file, { row: 1, column: 9 });
    assert.equal(state.selection.main.head, state.doc.length);
    manager.activeFile = file;
    manager.editor = { dispatch: transaction => { state = state.update(transaction).state; } };
    moveCursor(file, { row: 0, column: 6 }); assert.equal(state.selection.main.head, 6);
    replaceChangedText(session, state.sliceDoc(), 'const a = 1;\nconst b=2');
    assert.equal(state.doc.lines, 2);
    assert.equal(state.doc.line(2).text, 'const b=2');
    moveCursor(file, { row: -1, column: -2 }); assert.equal(state.selection.main.head, 0);
    const live = state.update({ selection: { anchor: state.doc.length, head: 6 } }).state;
    const selection = getSelection(file, { state: live });
    assert.equal(selection.cursor.row, 0);
    assert.equal(selection.cursor.column, 6);
    assert.equal(selection.range.start.column, 6);
    assert.equal(selection.range.end.row, 1);
    assert.equal(selection.range.end.column, state.doc.line(2).length);
    assert.equal(getSelection(file, { state }).range, null);
});


test('SAF tree, document and nested workspace roots retain config boundaries', async () => {
    const tree = 'content://com.android.externalstorage.documents/tree/primary%3AProject';
    // Mirrors Acode's tree::documentId URL representation and dirname trailing slash.
    const split = uri => [uri.split('::')[0], uri.split('::')[1] || decodeURIComponent(uri.split('/').pop())];
    const url = {
        dirname(uri) {
            const [base, doc] = split(uri);
            const parent = doc.replace(/\/$/, '').split('/').slice(0, -1).join('/');
            return parent ? `${base}::${parent}/` : base;
        },
        join(uri, name) { const [base, doc] = split(uri); return `${base}::${doc.replace(/\/$/, '')}/${name}`; },
    };
    const files = new Map([[`${tree}::primary:Project/.prettierrc`, 'semi: false']]);
    const visited = [];
    let existenceChecks = 0;
    const deps = { url, folders: [], fs: uri => ({
        exists: async () => { existenceChecks++; return files.has(uri); },
        lsDir: async () => { visited.push(uri); return [...files.keys()].filter(key => url.dirname(key) === uri).map(key => ({ name: key.split('/').pop(), url: key })); },
        readFile: async () => files.get(uri),
    }) };
    const volume = 'content://com.android.externalstorage.documents/tree/primary%3A';
    const volumeDeps = { ...deps, folders: [{ url: volume }], fs: uri => ({
        exists: async () => uri === `${volume}::primary:Project/.prettierrc`,
        readFile: async () => 'semi: false',
    }) };
    assert.equal((await getConfigFile({ uri: `${volume}::primary:Project/src/a.js` }, volumeDeps)).semi, false);
    const file = { uri: `${tree}::primary:Project/src/components/a.js` };
    for (const root of [tree, `${tree}::`, `${tree}::primary:Project`, `${tree}::primary:Project/`]) {
        deps.folders = [{ url: root }]; visited.length = 0;
        assert.equal((await getConfigFile(file, deps)).semi, false);
        assert.equal(visited.length, 3);
    }
    files.clear();
    deps.folders = [{ url: tree }]; visited.length = 0;
    assert.equal(await getConfigFile(file, deps), undefined);
    assert.equal(visited.length, 3, 'must not walk above the document root or revisit the bare tree');
    files.set(`${tree}::primary:Project/.prettierrc`, 'semi: false');
    deps.folders = [{ url: tree }, { url: `${tree}::primary:Project/src` }];
    assert.equal(await getConfigFile(file, deps), undefined, 'nearest nested workspace is the boundary');
    deps.folders = [{ url: `${tree}::primary:Project/src-other` }];
    assert.equal(await getConfigFile(file, deps), undefined, 'sibling prefixes are not ancestors');
    files.set(`${tree}::primary:Project/src/.prettierrc`, 'tabWidth: 3');
    deps.folders = [{ url: `${tree}::primary:Project/src` }];
    assert.equal((await getConfigFile(file, deps)).tabWidth, 3);
    assert.equal(existenceChecks, 0, 'complete external-storage SAF listings need no extra probes');
});

test('directory listing reduces probes, stays fresh, and disabled JS falls through to safe configs', async () => {
    const files = new Map([['/p/src/prettier.config.js', 'throw new Error("executed")'], ['/p/.prettierrc', 'semi: false']]);
    let listings = 0;
    const deps = { folders: [{ url: '/p' }], url: path.posix, allowJavaScriptConfig: false,
        fs: uri => ({
            lsDir: async () => { listings++; return [...files.keys()].filter(key => path.dirname(key) === uri).map(key => ({ name: path.basename(key), url: key })); },
            exists: async () => { assert.ok(!files.has(uri), 'listed configs need no probe'); return false; },
            readFile: async () => { assert.ok(!uri.endsWith('.js')); return files.get(uri); },
        }) };
    const file = { uri: '/p/src/a.js' };
    assert.equal((await getConfigFile(file, deps)).semi, false);
    assert.equal(listings, 2);
    files.set('/p/src/.prettierrc.json', '{"tabWidth":3}');
    assert.equal((await getConfigFile(file, deps)).tabWidth, 3);
    files.set('/p/src/package.json', '{"prettier":{"tabWidth":6}}');
    assert.equal((await getConfigFile(file, deps)).tabWidth, 6);
    deps.fs = () => ({ lsDir: async () => [{ name: '.prettierrc' }], readFile: async () => { throw new Error('read failed'); } });
    await assert.rejects(getConfigFile(file, deps), /Cannot read \/p\/src\/.prettierrc: read failed/);
    assert.equal(await getConfigFile(file, { ...deps, url: { dirname: () => null } }), undefined);
    assert.equal(await getConfigFile(file, { ...deps, url: { ...path.posix, join() { throw new Error('bad URI'); } } }), undefined);
});

test('repeated timeout retirements do not disable worker formatting', async () => {
    const e = await setup(DeferredWorker, { fakeTimeouts: true });
    e.addFile('a.js', 'const a=1');
    for (let i = 0; i < 3; i++) {
        const run = e.format(); await tick();
        const worker = DeferredWorker.current;
        assert.equal(worker.terminated, undefined);
        e.timers[i](); await run;
        assert.equal(worker.terminated, true);
    }
    const retry = e.format(); await tick();
    assert.equal(DeferredWorker.current.terminated, undefined);
    await DeferredWorker.current.finish(); await retry;
    assert.equal(e.manager.activeFile.session.getValue(), 'const a = 1;\n');
});

test('minimal edits preserve CRLF and surrogate boundaries for varied replacements', () => {
    const module = { exports: {} };
    vm.runInNewContext(compile('src/editor.js'), { module, exports: module.exports });
    const { replaceChangedText, positionToOffset } = module.exports;
    const samples = ['', 'a', 'a\r\nb', 'a\nb', 'a😀b', 'a😁b', '😀\r\n😁', '\r\n', 'abc\n'];
    for (const before of samples) for (const after of samples) {
        let result = before;
        replaceChangedText({ replace(range, insert) {
            const start = positionToOffset(before, range.start);
            const end = positionToOffset(before, range.end);
            for (const offset of [start, end]) {
                assert.ok(!(before[offset - 1] === '\r' && before[offset] === '\n'));
                assert.ok(!(/[\uD800-\uDBFF]/.test(before[offset - 1] || '') && /[\uDC00-\uDFFF]/.test(before[offset] || '')));
            }
            result = before.slice(0, start) + insert + before.slice(end);
        } }, before, after);
        assert.equal(result, after);
    }
});


test('partial and hidden listings cannot mask configs or change their precedence', async () => {
    const files = new Map([['/p/src/.prettierrc', 'semi: false'], ['/p/.prettierrc', 'semi: true']]);
    let listing = [{ name: 'README.md' }];
    const probes = [];
    const deps = { folders: [{ url: '/p' }], url: path.posix, fs: uri => ({
        lsDir: async () => listing,
        exists: async () => { probes.push(uri); return files.has(uri); },
        readFile: async () => files.get(uri),
    }) };
    const file = { uri: '/p/src/a.js' };
    for (const entries of [listing, []]) {
        listing = entries;
        assert.equal((await getConfigFile(file, deps)).semi, false);
        assert.ok(probes.includes('/p/src/.prettierrc'));
    }
    listing = [{ name: '.prettierrc', url: '/p/src/.prettierrc' }];
    files.set('/p/src/package.json', '{"prettier":{"semi":true}}');
    probes.length = 0;
    assert.equal((await getConfigFile(file, deps)).semi, true, 'omitted package still takes priority');
    assert.ok(!probes.includes('/p/src/.prettierrc'), 'listed entries skip exists');
    files.delete('/p/src/package.json');
    for (const lsDir of [async () => { throw new Error('listing unavailable'); }, async () => null, async () => ({ entries: [] })]) {
        deps.fs = uri => ({ lsDir, exists: async () => files.has(uri), readFile: async () => files.get(uri) });
        assert.equal((await getConfigFile(file, deps)).semi, false);
    }
});

test('content provider roots preserve relative, absolute and encoded document paths', async () => {
    for (const document of ['home/project', '/data/data/com.termux/files/home/project', 'primary:Projects/My Project', 'home/a::b', 'home/literal%2Fname']) {
        const tree = `content://com.termux.documents/tree/${encodeURIComponent(document)}`;
        const split = uri => { const separator = uri.indexOf('::'); return separator < 0
            ? [uri, decodeURIComponent(uri.split('/').pop())]
            : [uri.slice(0, separator), uri.slice(separator + 2)]; };
        const url = {
            dirname(uri) { const [base, doc] = split(uri); return `${base}::${path.posix.dirname(doc)}/`; },
            join(uri, name) { const [base, doc] = split(uri); return `${base}::${doc.replace(/\/$/, '')}/${name}`; },
        };
        const config = `${tree}::${document}/.prettierrc`;
        const deps = { folders: [{ url: tree }], url, fs: uri => ({
            lsDir: async () => [], exists: async () => uri === config, readFile: async () => 'semi: false',
        }) };
        assert.equal((await getConfigFile({ uri: `${tree}::${document}/src/a.js` }, deps)).semi, false, document);
        assert.equal(await getConfigFile({ uri: `${tree}::${document}-other/src/a.js` }, deps), undefined, 'sibling is excluded');
    }
});

test('uncloneable request does not abort another format or retire a healthy worker', async () => {
    const e = await setup(DeferredWorker);
    const firstFile = e.addFile('first.js', 'const first=1');
    const first = e.format(); await tick();
    const worker = DeferredWorker.current;
    const post = worker.postMessage;
    worker.postMessage = () => { const error = new Error('Uncloneable config'); error.name = 'DataCloneError'; throw error; };
    const secondFile = e.addFile('second.js', 'const second=2');
    await e.format();
    assert.match(e.body.textContent, /Uncloneable config/);
    assert.equal(worker.terminated, undefined);
    assert.equal(secondFile.session.getValue(), 'const second=2');
    await worker.finish(); await first;
    assert.equal(firstFile.session.getValue(), 'const first = 1;\n');
    worker.postMessage = post;
    const retry = e.format(); await tick();
    assert.equal(DeferredWorker.current, worker);
    await worker.finish(1); await retry;
    assert.equal(secondFile.session.getValue(), 'const second = 2;\n');
});


test('saved JS config preferences survive loading and settings migration; missing preferences stay disabled', async () => {
    for (const savedSettings of [
        { version: 3, allowJavaScriptConfig: true },
        { version: 3, allowJavaScriptConfig: false },
        { version: 3 },
        { version: 2, allowJavaScriptConfig: true },
        { version: 2, allowJavaScriptConfig: false },
        { version: 2 },
    ]) {
        const e = await setup(undefined, { savedSettings });
        try {
            const file = e.addFile('preferences.js', 'const preference=1'); file.uri = '/project/preferences.js';
            e.handles.set('/project/.prettierrc.js', 'module.exports={semi:false};');
            await e.format();
            assert.equal(file.session.getValue(), savedSettings.allowJavaScriptConfig === true
                ? 'const preference = 1\n' : 'const preference = 1;\n');
            assert.equal(e.body.children.length, 0);
        } finally { e.destroy(); e.close(); env = undefined; }
    }
});


test('enabled JS configs accept compact, parenthesized and spaced default exports', () => {
    for (const source of ['export default{semi:false};', 'export default({semi:false});', 'export default /* config */ {semi:false};', 'const options={semi:false}; export default options;']) {
        assert.equal(parseConfig('prettier.config.mjs', source, { allowJavaScriptConfig: true }).semi, false, source);
        assert.equal(parseConfig('prettier.config.mjs', source), undefined, 'disabled configs stay disabled');
    }
});

// Match Acode's fresh Proxy over a captured EditorState, Ace-compatible methods,
// active EditorView dispatch and inactive-file state replacement (editorFile.js).
function addCodeMirrorFile(e, name, code) {
    const { EditorState } = require('@codemirror/state');
    let state = EditorState.create({ doc: code });
    const manager = e.manager;
    const file = { id: String(e.files.size + 1), name,
        get session() {
            return new Proxy(state, { get(target, key) {
                if (key === 'getValue') return () => target.doc.toString();
                if (key === 'getLine') return row => target.doc.line(row + 1).text;
                if (key === 'replace') return (range, insert) => {
                    const offset = pos => target.doc.line(pos.row + 1).from + pos.column;
                    const spec = { changes: { from: offset(range.start), to: offset(range.end), insert } };
                    if (manager.activeFile === file) manager.editor.dispatch(spec);
                    else file.session = target.update(spec).state;
                };
                const value = target[key];
                return typeof value === 'function' ? value.bind(target) : value;
            } });
        },
        set session(value) { state = value; },
        makeActive() { manager.activeFile = file; manager.editor.state = state; },
    };
    manager.editor.dispatch = spec => {
        manager.editor.state = manager.editor.state.update(spec).state;
        manager.activeFile.session = manager.editor.state;
    };
    e.files.set(file.id, file); file.makeActive(); return file;
}

test('registered formatter applies CodeMirror selections to the captured tab and discards edited results', async () => {
    const e = await setup(DeferredWorker);
    const original = 'const first=1\nconst selected={x:1}\nconst untouched=3';
    const file = addCodeMirrorFile(e, 'cm.js', original);
    const doc = e.manager.editor.state.doc;
    // Selection can be newer in the live editor than the cached file session.
    e.manager.editor.state = e.manager.editor.state.update({ selection: {
        anchor: doc.line(2).from + 6, head: doc.line(2).to,
    } }).state;
    const pending = e.commands['Prettier: Format Selection'].exec(); await tick();
    const worker = DeferredWorker.current;
    assert.equal(worker.requests[0].cursorOptions.rangeStart, doc.line(2).from);
    assert.equal(worker.requests[0].cursorOptions.rangeEnd, doc.line(2).to);
    const other = addCodeMirrorFile(e, 'other.js', 'const other=4');
    const otherState = e.manager.editor.state;
    await worker.finish(); await pending;
    assert.equal(file.session.getValue(), 'const first=1\nconst selected = { x: 1 };\nconst untouched=3');
    assert.equal(file.session.selection.main.head, file.session.doc.line(2).to - 1, 'cursor stays before the inserted semicolon');
    assert.equal(other.session.getValue(), 'const other=4');
    assert.equal(e.manager.editor.state, otherState, 'inactive formatting must not dispatch into the current tab');
    file.makeActive();
    const run = e.format(); await tick();
    await worker.finish(1); await run;
    assert.equal(file.session.getValue(), 'const first = 1;\nconst selected = { x: 1 };\nconst untouched = 3;\n');
    e.manager.editor.dispatch({ changes: { from: 0, to: file.session.doc.length, insert: 'const stale=5' } });
    const stale = e.format(); await tick();
    e.manager.editor.dispatch({ changes: { from: 0, insert: '// newer edit\n' } });
    const edited = file.session.getValue();
    await worker.finish(2); await stale;
    assert.equal(file.session.getValue(), edited);
    assert.equal(e.body.children.length, 0);
});
