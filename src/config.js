import { load } from 'js-yaml';
import JSON5 from 'json5';
import toml from 'toml';

const configNames = [
    'package.json', 'package.yaml', '.prettierrc', '.prettierrc.json',
    '.prettierrc.yml', '.prettierrc.yaml', '.prettierrc.json5',
    '.prettierrc.js', 'prettier.config.js', '.prettierrc.mjs', 'prettier.config.mjs',
    '.prettierrc.cjs', 'prettier.config.cjs', '.prettierrc.toml',
    // Keep accepting names supported by older plugin versions.
    '.prettier.config.js', '.prettierrc.config.mjs', '.prettierrc.config.cjs',
];

export function parseConfig(filename, text, { allowJavaScriptConfig = false, warn = () => {} } = {}) {
    let config;
    if (filename === 'package.json' || filename === 'package.yaml') {
        // Match Prettier: an unreadable package manifest must not mask .prettierrc.
        try {
            config = (filename === 'package.json' ? JSON.parse(text) : load(text))?.prettier;
        } catch {
            return;
        }
        if (!config) return;
    } else if (filename.endsWith('.json')) {
        config = JSON.parse(text);
    } else if (filename.endsWith('.json5')) {
        config = JSON5.parse(text);
    } else if (filename.endsWith('.toml')) {
        config = toml.parse(text);
    } else if (/\.[cm]?js$/.test(filename)) {
        if (allowJavaScriptConfig !== true) {
            warn('JavaScript config skipped because Allow JavaScript configs is disabled.');
            return;
        }
        const module = { exports: {} };
        // Explicit opt-in: JavaScript configs execute with WebView privileges.
        const source = text.replace(/\bexport\s+default\b\s*/, 'module.exports = ');
        new Function('module', 'exports', source)(module, module.exports);
        config = module.exports;
    } else {
        config = load(text);
    }
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
        throw new Error(`${filename}: expected a Prettier configuration object.`);
    }
    const { plugins, overrides, ...options } = config;
    const unsupported = ['plugins', 'overrides'].filter(key => {
        const value = key === 'plugins' ? plugins : overrides;
        return Array.isArray(value) ? value.length > 0 : Boolean(value);
    });
    if (unsupported.length) warn(`${unsupported.join(' and ')} are ignored; only bundled parsers and base options are supported.`);
    return options;
}

// Acode uses a bare SAF tree URI for the workspace and tree::documentId for
// descendants. Compare both as document URIs, retaining the workspace boundary.
function normalizeDirectory(uri) {
    if (typeof uri !== 'string' || !uri) return;
    let value = uri.split('?')[0].replace(/\/+$/, '');
    if (value.startsWith('content://')) {
        const separator = value.indexOf('::');
        const tree = separator < 0 ? value : value.slice(0, separator);
        let document = separator < 0 ? '' : value.slice(separator + 2);
        if (!document) {
            if (!tree.includes('/tree/')) return;
            try {
                document = decodeURIComponent(tree.slice(tree.lastIndexOf('/') + 1));
            } catch {
                return;
            }
        }
        // Decode only the encoded tree ID; explicit Acode document IDs are raw.
        // Volume roots use primary: while native children use primary:Project.
        value = `${tree}::${document.replace(/^([^/:]+:)\/*/, '$1/')}`.replace(/\/+$/, '');
    }
    return value;
}

export async function getConfigFile(file, { fs, url, folders, allowJavaScriptConfig, warn }) {
    if (!file.uri) return;
    const directory = url.dirname(file.uri);
    if (normalizeDirectory(directory) === undefined) return;
    const contains = (parent, child) => {
        const p = normalizeDirectory(parent);
        const c = normalizeDirectory(child);
        return p !== undefined && c !== undefined && (c === p || c.startsWith(`${p}/`));
    };
    const root = folders.map(folder => folder.url)
        .filter(folder => contains(folder, file.uri))
        .sort((a, b) => normalizeDirectory(b).length - normalizeDirectory(a).length)[0] || directory;

    const visited = new Set();
    let probeWarning;
    let current = directory;
    while (!visited.has(normalizeDirectory(current))) {
        visited.add(normalizeDirectory(current));
        let entries;
        try {
            const listing = await fs(current).lsDir?.();
            if (Array.isArray(listing)) entries = new Map(listing
                .filter(entry => !entry.isDirectory).map(entry => [entry.name, entry]));
        } catch {
            // Some providers allow reading known paths but cannot list directories.
        }
        // Acode drains the native cursor for Android's external-storage provider.
        // Other providers may return partial batches or hide dotfiles: use their
        // listed entries, but probe omitted names before deciding precedence.
        const completeListing = /^content:\/\/com\.android\.externalstorage\.documents\/tree\//.test(current);
        // No persistent cache: external edits must affect the next format.
        const probes = await Promise.all(configNames.map(async filename => {
            let uri;
            try {
                const entry = entries?.get(filename);
                if (entries && completeListing && !entry) return;
                uri = entry?.url || url.join(current, filename);
                if (!uri) return;
                const handle = fs(uri);
                if (entry || await handle.exists()) return { filename, uri, handle };
            } catch (error) {
                probeWarning ||= `Cannot check ${uri || current}: ${error.message || error}`;
            }
        }));
        for (const probe of probes) {
            if (!probe) continue;
            const { filename, uri, handle } = probe;
            const configOptions = { allowJavaScriptConfig, warn: message => warn?.(`${uri}: ${message}`) };
            try {
                // Skip without reading/executing disabled JS, including unreadable files.
                if (allowJavaScriptConfig !== true && /\.[cm]?js$/.test(filename)) {
                    parseConfig(filename, '', configOptions);
                    continue;
                }
                const config = parseConfig(filename, await handle.readFile('utf-8'), configOptions);
                if (config !== undefined) return config;
            } catch (error) {
                throw new Error(`Cannot read ${uri}: ${error.message || error}`);
            }
        }
        if (normalizeDirectory(current) === normalizeDirectory(root)) break;
        const parent = url.dirname(current);
        if (!contains(root, parent)) break;
        current = parent;
    }
    if (probeWarning) warn?.(probeWarning);
}
