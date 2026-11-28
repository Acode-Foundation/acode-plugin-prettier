import tag from 'html-tag-js';
import plugin from "../plugin.json";
import { getConfigFile } from './config';
import { getSelection, moveCursor, offsetToPosition, positionToOffset, replaceChangedText } from './editor';

const pluginId = plugin.id;
const appSettings = acode.require('settings');
const fs = acode.require('fs');
const url = acode.require('url');
const SideButton = acode.require('sideButton');
const helpers = acode.require('helpers');
const toast = acode.require('toast');
const actionStack = acode.require('actionStack');

class AcodePrettier {
    /**@type {Worker} */
    worker = null;
    pending = new Map();
    requestId = 0;
    latestRequests = new WeakMap();
    destroyed = false;
    initialized = false;
    workerDisabled = false;
    workerFailures = 0;
    workerTimedOut = false;
    configWarnings = new Set();
    originalOnHide;
    #sideButton;
    /**@type {HTMLElement} */
    #page;

    prettierOptions = {
        printWidth: 80,
        tabWidth: 4,
        useTabs: false,
        semi: true,
        singleQuote: false,
        quoteProps: "as-needed",
        jsxSingleQuote: false,
        trailingComma: "none",
        bracketSpacing: true,
        bracketSameLine: false,
        arrowParens: "avoid",
        rangeStart: 0,
        rangeEnd: Infinity,
        requirePragma: false,
        insertPragma: false,
        proseWrap: "preserve",
        htmlWhitespaceSensitivity: "css",
        vueIndentScriptAndStyle: false,
        endOfLine: "lf",
        embeddedLanguageFormatting: "auto",
        singleAttributePerLine: false,
        openErrorPageOnErrors: true,
        allowJavaScriptConfig: false,
        version: 3,
    };

    constructor() {
        this.run = this.run.bind(this);
        this.onSettingsChange = this.onSettingsChange.bind(this);
        this.removeErrorsByFile = this.removeErrorsByFile.bind(this);
        this.#sideButton = SideButton?.({
            text: plugin.name,
            icon: "warningreport_problem",
            backgroundColor: "var(--danger-color)",
            textColor: "var(--danger-text-color)",
            onclick: () => {
                this.#showLogs();
                helpers.showAd?.();
            }
        });

        const prettierSettings = appSettings.value[plugin.id];
        // Preserve an existing preference, including across settings migrations.
        if (typeof prettierSettings?.allowJavaScriptConfig === "boolean") {
            this.prettierOptions.allowJavaScriptConfig = prettierSettings.allowJavaScriptConfig;
        }
        if (!prettierSettings || prettierSettings?.version !== this.prettierOptions.version) {
            appSettings.value[plugin.id] = { ...this.prettierOptions };
            appSettings.update();
        } else {
            Object.assign(this.prettierOptions, prettierSettings);
            this.prettierOptions.rangeEnd = prettierSettings.rangeEnd ?? Infinity;
        }
    }

    static inferParser(filename) {
        const ext = filename.slice(filename.lastIndexOf(".") + 1).toLowerCase();
        switch (ext) {
            case "html":
            case "htm":
                return "html";

            case "js":
            case "cjs":
            case "es":
            case "mjs":
            case "jsx":
                return "babel";

            case "ts":
            case "tsx":
            case "mts":
            case "cts":
                return "typescript";

            case "hbs":
            case "handlebars":
                return "glimmer";

            case "md":
                return "markdown";

            case "yaml":
            case "yml":
                return "yaml";

            case "graphql":
            case "gql":
                return "graphql";

            case "mdx":
                return "mdx";

            case "json5":
                return "json5";

            default:
                return ext;
        }
    }

    async init($page) {
        if (this.initialized) return;
        this.initialized = true;
        this.destroyed = false;
        this.workerDisabled = false;
        this.workerFailures = 0;
        this.#page = $page;
        this.#page.settitle(`${plugin.name} logs`);

        const onhide = this.#page.onhide;
        this.originalOnHide = onhide;
        this.#page.onhide = () => {
            onhide?.call(this.#page);
            helpers.hideAd?.();
            actionStack.remove(plugin.id);
        };

        this.commands.forEach(command => {
            editorManager.editor.commands.addCommand(command);
        });

        if (typeof Worker !== "undefined") {
            this.#initializeWorker();
        }

        const extensions = [
            "html",
            "htm",
            "css",
            "scss",
            "less",
            "js",
            "cjs",
            "es",
            "mjs",
            "jsx",
            "ts",
            "tsx",
            "mts",
            "cts",
            "vue",
            "json",
            "json5",
            "hbs",
            "handlebars",
            "md",
            "mdx",
            "yaml",
            "yml",
            "graphql",
            "gql",
        ];

        acode.registerFormatter(pluginId, extensions, this.run);
        editorManager.on('remove-file', this.removeErrorsByFile);
    }

    async run() {
        return this.#format(false);
    }

    async runSelection() {
        return this.#format(true);
    }

    async #format(selectionOnly) {
        if (this.destroyed) return;
        const { editor, activeFile: file } = editorManager;
        if (!file || file.type === "page") return;
        let isCurrent = () => !this.destroyed && editorManager.getFile(file.id, "id") === file;
        let navigate = false;
        try {
            if (file.editable === false) {
                toast("This file is read-only.");
                return;
            }
            const { session } = file;
            if (!session) return;
            const code = session.getValue();
            const requestId = ++this.requestId;
            this.latestRequests.set(file, requestId);
            const selection = getSelection(file, editor);
            const cursorOffset = positionToOffset(code, selection.cursor);
            const range = selectionOnly ? selection.range : null;
            const selectionOptions = range ? {
                rangeStart: positionToOffset(code, { row: range.start.row, column: 0 }),
                rangeEnd: positionToOffset(code, range.end.column === 0
                    ? range.end
                    : { row: range.end.row, column: session.getLine(range.end.row).length }),
            } : {};
            isCurrent = () => !this.destroyed
                && editorManager.getFile(file.id, "id") === file
                && file.editable !== false
                && file.session?.doc === session.doc
                && this.latestRequests.get(file) === requestId
                && file.session.getValue() === code;
            const config = await getConfigFile(file, {
                fs, url, folders: window.addedFolder || [],
                allowJavaScriptConfig: this.prettierOptions.allowJavaScriptConfig,
                warn: message => {
                    if (this.configWarnings.has(message) || this.destroyed) return;
                    this.configWarnings.add(message);
                    toast(message);
                },
            });
            if (!isCurrent()) return;
            const { openErrorPageOnErrors, allowJavaScriptConfig, version, ...options } = config || this.prettierOptions;
            const cursorOptions = {
                parser: AcodePrettier.inferParser(file.name),
                ...options,
                filepath: file.name,
                cursorOffset,
                ...selectionOptions,
            };
            navigate = true;
            const result = await this.#formatCode({ requestId, code, cursorOptions });
            navigate = false;
            if (!isCurrent()) return;
            replaceChangedText(session, code, result.formatted);
            moveCursor(file, offsetToPosition(result.formatted, result.cursorOffset));
            this.#removeErrors(file.id);
        } catch (error) {
            if (isCurrent()) this.#showError(file.id, error, navigate);
        }
    }

    async #formatCode(request) {
        if (!this.worker && !this.workerDisabled && typeof Worker !== "undefined") this.#initializeWorker();
        if (!this.worker) {
            const { formatCode } = await import('./format');
            return formatCode(request);
        }
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(request.requestId);
                reject(new Error("Prettier formatting timed out. Please try again."));
                this.workerTimedOut = true;
                this.#resetTimedOutWorker();
            }, 30000);
            this.pending.set(request.requestId, { resolve, reject, timer });
            try {
                this.worker.postMessage(request);
            } catch (error) {
                clearTimeout(timer);
                this.pending.delete(request.requestId);
                reject(error);
                // Uncloneable options affect this request, not the worker or peers.
                if (error.name === 'DataCloneError') this.#resetTimedOutWorker();
                else this.#workerFailed();
            }
        });
    }

    #resetTimedOutWorker() {
        // Let other requests finish before retiring a worker with a timed-out job.
        if (this.workerTimedOut && !this.pending.size) this.#workerFailed(false);
    }

    destroy() {
        if (!this.initialized) return;
        this.initialized = false;
        this.destroyed = true;
        this.latestRequests = new WeakMap();
        this.#workerFailed();
        this.#sideButton?.hide();
        this.#page?.hide();
        this.#page.onhide = this.originalOnHide;
        this.configWarnings.clear();
        acode.unregisterFormatter(plugin.id);

        this.commands.forEach(command => {
            editorManager.editor.commands.removeCommand(command);
        });
        editorManager.off('remove-file', this.removeErrorsByFile);
    }

    #initializeWorker() {
        try {
            this.worker = new Worker(new URL("./worker.js", import.meta.url));
            this.worker.onmessage = ({ data }) => {
                const pending = this.pending.get(data.requestId);
                if (!pending) return;
                clearTimeout(pending.timer);
                this.pending.delete(data.requestId);
                this.workerFailures = 0;
                this.#resetTimedOutWorker();
                if (data.error) pending.reject(data.error);
                else pending.resolve(data.res);
            };
            this.worker.onerror = (event) => {
                event.preventDefault();
                this.#workerFailed();
            };
            this.worker.onmessageerror = () => this.#workerFailed();
        } catch {
            // WebViews without worker support can still format on the main thread.
            this.worker = null;
            this.workerDisabled = true;
        }
    }

    #workerFailed(countFailure = true) {
        this.workerTimedOut = false;
        if (countFailure && !this.destroyed && ++this.workerFailures >= 2) this.workerDisabled = true;
        if (this.worker) {
            this.worker.onmessage = null;
            this.worker.onerror = null;
            this.worker.onmessageerror = null;
            this.worker.terminate();
        }
        this.worker = null;
        for (const { reject, timer } of this.pending.values()) {
            clearTimeout(timer);
            reject(new Error("Prettier worker stopped. Please try formatting again."));
        }
        this.pending.clear();
    }

    #showLogs() {
        const parent = this.#page.parentElement;
        const pages = parent?.querySelectorAll(':scope > wc-page');
        if (pages?.[pages.length - 1] === this.#page && actionStack.has(plugin.id)) return;
        actionStack.remove(plugin.id);
        this.#page.show();
    }

    /**
     * Creates and append error to #page
     * @param {string} fileId 
     * @param {Error} error 
     */
    #showError(fileId, error, navigate = false) {
        const message = error.message || String(error);
        const now = new Date();
        const localDateTime = `${now.toLocaleDateString()} ${now.toLocaleTimeString()}`;
        const [line, column] = (navigate && message.match(/\d+:\d+/)?.[0]?.split(':')) || [];
        const file = editorManager.getFile(fileId, 'id');
        if (!file) return;
        const $error = tag('div', {
            dataset: {
                file: fileId,
                type: 'error',
            },
            onclick: () => {
                if (!line || !column) return
                if (editorManager.getFile(fileId, "id") !== file) return;
                file.makeActive?.();
                moveCursor(file, {
                    row: +line - 1,
                    column: +column - 1
                });
                this.#page.hide();
            },
            style: {
                borderBottom: '1px solid var(--border-color)',
                padding: '5px',
                marginBottom: '5px',
            },
            children: [
                tag('pre', {
                    textContent: message,
                    style: { overflow: 'auto', color: 'var(--danger-color)' },
                }),
                tag('div', {
                    textContent: `${file.name}${line ? ` (${line}:${column})` : ''} — ${localDateTime}`,
                }),
            ],
        });
        this.#sideButton?.show();
        const body = this.#page.body || this.#page;
        body.prepend($error);

        for (const entry of [...body.querySelectorAll('[data-type="error"]')].slice(10)) entry.remove();

        if (this.prettierOptions.openErrorPageOnErrors) {
            this.#showLogs();
        } else {
            toast(
                this.#sideButton && appSettings.value.showSideButtons
                    ? "Error occurred while formatting code. Click on the side button to view logs."
                    : "Error occurred while formatting code. Search for 'prettier logs' in the command palette to view logs."
            );
        }
    }

    removeErrorsByFile(file) {
        if (file?.id !== undefined) this.#removeErrors(file.id);
    }

    #removeErrors(fileId) {
        const $errors = [...this.#page.getAll('[data-type="error"]')].filter(entry => entry.dataset.file === String(fileId));
        for (const $error of $errors) {
            $error.remove();
        }
        if (!this.#page.get('[data-type="error"]')) {
            this.#sideButton?.hide();
        }
    }

    get commands() {
        return [
            {
                name: "Prettier: Format Selection",
                description: "Format the selection/all with Prettier.",
                bindKey: { win: "Ctrl-Shift-F", mac: "Cmd-Shift-F" },
                exec: () => this.runSelection(),
            },
            {
                name: "Prettier Logs",
                description: "View logs of prettier errors.",
                exec: () => this.#showLogs(),
            },
        ]
    }

    get settings() {
        return [
            {
                key: "allowJavaScriptConfig",
                text: "Allow JavaScript configs",
                info: "Disabled by default. Enable only for trusted projects: JavaScript configs run with Acode privileges.",
                checkbox: this.prettierOptions.allowJavaScriptConfig,
            },
            {
                key: "openErrorPageOnErrors",
                text: "Open logs page on error",
                info: "Open logs page when an error occurs.",
                checkbox: this.prettierOptions.openErrorPageOnErrors,
            },
            {
                key: "printWidth",
                text: "Print Width",
                info: "The line length where Prettier will try wrap.",
                value: this.prettierOptions.printWidth,
                prompt: "Enter print width",
                promptType: "number",
            },
            {
                key: "tabWidth",
                text: "Tab Width",
                info: "Number of spaces per indentation level.",
                value: this.prettierOptions.tabWidth,
                prompt: "Enter tab width",
                promptType: "number",
            },
            {
                key: "useTabs",
                text: "Use Tabs",
                info: "Indent lines with tabs instead of spaces.",
                checkbox: this.prettierOptions.useTabs,
            },
            {
                key: "semi",
                text: "Semicolons",
                info: "Print semicolons at the ends of statements.",
                checkbox: this.prettierOptions.semi,
            },
            {
                key: "singleQuote",
                text: "Single Quote",
                info: "Use single quotes instead of double quotes.",
                checkbox: this.prettierOptions.singleQuote,
            },
            {
                key: "quoteProps",
                text: "Quote Props",
                info: "Change when properties in objects are quoted.",
                value: this.prettierOptions.quoteProps,
                select: ["as-needed", "consistent", "preserve"],
            },
            {
                key: "jsxSingleQuote",
                text: "JSX Single Quote",
                info: "Use single quotes instead of double quotes in JSX.",
                checkbox: this.prettierOptions.jsxSingleQuote,
            },
            {
                key: "trailingComma",
                text: "Trailing Comma",
                info: "Print trailing commas wherever possible.",
                value: this.prettierOptions.trailingComma,
                select: ["none", "es5", "all"],
            },
            {
                key: "bracketSpacing",
                text: "Bracket Spacing",
                info: "Print spaces between brackets in object literals.",
                checkbox: this.prettierOptions.bracketSpacing,
            },
            {
                key: "bracketSameLine",
                text: "Bracket Same Line",
                info: "Put the > of a multi-line JSX element at the end of the last line instead of being alone on the next line.",
                checkbox: this.prettierOptions.bracketSameLine,
            },
            {
                key: "arrowParens",
                text: "Arrow Parens",
                info: "Include parentheses around a sole arrow function parameter.",
                value: this.prettierOptions.arrowParens,
                select: ["avoid", "always"],
            },
            {
                key: "rangeStart",
                text: "Range Start",
                info: "Format only a segment of a file.",
                value: this.prettierOptions.rangeStart,
                prompt: "Enter range start",
                promptType: "number",
            },
            {
                key: "rangeEnd",
                text: "Range End",
                info: "Format only a segment of a file.",
                value: this.prettierOptions.rangeEnd,
                prompt: "Enter range end",
                promptType: "number",
                promptOptions: {
                    placeholder: this.prettierOptions.rangeEnd === Infinity ? "Infinity" : undefined,
                }
            },
            {
                key: "requirePragma",
                text: "Require Pragma",
                info: "Require either '@prettier' or '@format' to be present in the file's first docblock comment.",
                checkbox: this.prettierOptions.requirePragma,
            },
            {
                key: "insertPragma",
                text: "Insert Pragma",
                info: "Insert '@format' pragma into the docblock, if none is present.",
                checkbox: this.prettierOptions.insertPragma,
            },
            {
                key: "proseWrap",
                text: "Prose Wrap",
                info: "How to wrap prose.",
                value: this.prettierOptions.proseWrap,
                select: ["always", "never", "preserve"],
            },
            {
                key: "htmlWhitespaceSensitivity",
                text: "HTML Whitespace Sensitivity",
                info: "How to handle whitespaces in HTML.",
                value: this.prettierOptions.htmlWhitespaceSensitivity,
                select: ["css", "strict", "ignore"],
            },
            {
                key: "vueIndentScriptAndStyle",
                text: "Vue Indent Script And Style",
                info: "Indent script and style tags in Vue files.",
                checkbox: this.prettierOptions.vueIndentScriptAndStyle,
            },
            {
                key: "endOfLine",
                text: "End Of Line",
                info: "Which end of line characters to apply.",
                value: this.prettierOptions.endOfLine,
                select: ["lf", "crlf", "cr", "auto"],
            },
            {
                key: "embeddedLanguageFormatting",
                text: "Embedded Language Formatting",
                info: "Enable/disable embedded language formatting.",
                value: this.prettierOptions.embeddedLanguageFormatting,
                select: ["auto", "off"],
            },
            {
                key: "singleAttributePerLine",
                text: "Single Attribute Per Line",
                info: "Put each attribute in a separate line.",
                checkbox: this.prettierOptions.singleAttributePerLine,
            }
        ]
    }

    onSettingsChange(key, value) {
        this.prettierOptions[key] = value;
        appSettings.value[plugin.id][key] = value;
        appSettings.update();
    }
}

if (window.acode) {
    const prettier = new AcodePrettier();
    acode.setPluginInit(pluginId, (_baseUrl, $page) => prettier.init($page), {
        list: prettier.settings, cb: prettier.onSettingsChange,
    });
    acode.setPluginUnmount(pluginId, () => {
        prettier.destroy();
    });
}
