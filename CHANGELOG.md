# 2.0.4

- Fix JavaScript configs using compact default exports such as `export default{semi:false}` when JavaScript configs are enabled.
- Keep development ZIP downloads consistent when a rebuild replaces the archive mid-request.
- Add formatter-level CodeMirror regression coverage for selections, tab switching, cursor restoration, and edits made while formatting.

Verified with 34 regression tests, three release tests, and Android 15 / WebView 124 running Acode 1.13.5: compact JS exports and delayed selection formatting across real CodeMirror tabs pass. The download regression deterministically replaces the archive between its size check and streaming. Existing parser-bundle size warning remains.

# 2.0.3

- Fix logs remaining open after Android Back when Acode lacks `helpers.hideAd`.
- Keep errors inside the page body, avoid duplicate navigation entries, render source and filenames as text, and retain only the ten latest errors.
- Await worker formatting before returning to Acode; discard results for edited, closed, or superseded files. Settle pending requests on worker failure/unload, retry a fresh worker after failure, and fall back only after consecutive failures. A timeout settles its request independently and retires the worker once other pending requests finish, without counting toward permanent worker fallback. Transport failures retire the worker too; a request-specific DataCloneError rejects only that request so other jobs can finish.
- Format selections in full-document context and restore cursors in the correct file, including EOF and CRLF. Support both Ace and CodeMirror editor APIs. Replace only the changed span to preserve unaffected anchors/folds.
- Find the nearest config up to the opened workspace root, including Android SAF tree/document roots and nested workspaces; support JSON5/YAML/TOML configs, package manifests, and standard JS config filenames. Use one complete listing per level for Android external-storage SAF, and probe omitted names for other providers with potentially partial/hidden listings; fall back to concurrent probes when listing is unavailable; failed probes and malformed package manifests fall through. Unsupported plugins/overrides warn once without blocking base formatting. JavaScript config execution defaults to disabled for new installs and upgrades without a saved preference; existing saved preferences are preserved; disabled configs are skipped so safe parent configs or plugin settings still apply.
- Update runtime/build dependencies, move ngrok to development dependencies, and remove redundant YAML type declarations. Prettier is now 3.10.1; Babel stays on compatible 7.x.
- Add `.mts`/`.cts`; stop registering XML without an XML parser.
- Fix clean release builds and packaging: await ZIP completion, generate the manifest's chunk list, include license notices, and compress the archive.
- Harden development downloads to serve only the built ZIP; package asynchronously and atomically during release or explicit dev watch builds. Include the plugin’s MIT license.

## Verification

- 30 Node regression tests use real Ace sessions, DOM elements, bundled parsers, and real CodeMirror EditorState objects behind a test adapter. Three separate release tests load the actual worker chunks and dynamically loaded fallback, verify archive contents, and load TOML/JSON5/package.yaml from the actual bundle, and verify JS configs execute only after opt-in.
- Android 15 / WebView 124 emulator, local Acode debug build 1.13.5 (1011): installed the release archive and exercised the real worker. Verified invalid TSX remains unchanged, header placement, repeated errors/Back navigation, valid TSX, EOF cursor, selection boundaries, edits during formatting, tab switching, and parent-folder YAML config via native file:// filesystem. A second pass selected a real Android SAF directory through DocumentsUI and verified tree/document roots, nested workspace boundaries, immediate config discovery, postMessage failure recovery, JS opt-out without execution, non-page overlays, and Back. The SAF lookup used three native listings for three directories. A third pass verified partial/hidden listing fallback over native files, omitted-package precedence, empty-document SAF roots, and a real DataCloneError while a peer request remained pending. A fourth pass verified a fresh preference state skips native JS configs, opt-in executes them, and opt-out immediately stops execution.
- Production build and archive integrity checks; npm audit reported zero known vulnerabilities on 2026-11-29.
- Physical-device and iOS testing were not performed.

## Further improvements

- Parser loading per language could further reduce worker startup cost. The fallback is now lazy and shares the worker’s parser bundle; the main entry is about 161 KiB.
- Add config `overrides`, `.prettierignore`, shared config packages, and external parser support as separate features. These need deliberate browser-compatible resolution and tests; unsupported overrides/plugins currently warn and are ignored.
- Add CI for `npm ci`, regression tests, and release archive validation.
