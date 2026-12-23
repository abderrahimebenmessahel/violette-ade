# Violette ADE Desktop Dependency and License Inventory

This inventory covers the resolved dependency closure of the Violette ADE desktop
application (`apps/ade`, including the `@violette/ade-shell` Theia extension),
resolved from `apps/ade/package-lock.json` and verified against the installed
`apps/ade/node_modules` tree on Windows (Node 22.24.0 / npm 10.9.9).

- **Installed package entries in the lockfile:** 986
- **Production (runtime) entries:** 618
- **Development/build-only entries:** 368
- **Windows-installed entries:** 986 (optional platform packages for other OS/architectures are in the lockfile but not installed here; they are omitted from this local inventory)

The desktop application does not modify any third-party package source. The only
project-authored code is the `@violette/ade-shell` extension and the `apps/ade`
Electron/Theia integration. See the root `THIRD_PARTY_NOTICES.md` for upstream
project links and what was added.

## Production license summary

| License expression | Packages |
|---|---:|
| MIT | 502 |
| ISC | 35 |
| BSD-3-Clause | 20 |
| Apache-2.0 | 18 |
| EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 | 17 |
| BlueOak-1.0.0 | 6 |
| BSD-2-Clause | 4 |
| (MIT OR CC0-1.0) | 2 |
| (MPL-2.0 OR Apache-2.0) | 2 |
| Unlicense | 2 |
| (BSD-2-Clause OR MIT OR Apache-2.0) | 1 |
| (MIT OR WTFPL) | 1 |
| (OFL-1.1 AND MIT) | 1 |
| 0BSD | 1 |
| CC-BY-4.0 | 1 |
| CC0-1.0 | 1 |
| LGPL-2.1+ | 1 |
| MIT/X11 | 1 |
| NO LICENSE FIELD | 1 |
| Python-2.0 | 1 |

## Full closure license summary (production + dev)

| License expression | Packages |
|---|---:|
| MIT | 780 |
| ISC | 76 |
| Apache-2.0 | 35 |
| BSD-3-Clause | 28 |
| EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 | 22 |
| BlueOak-1.0.0 | 12 |
| BSD-2-Clause | 9 |
| (MIT OR CC0-1.0) | 3 |
| (MPL-2.0 OR Apache-2.0) | 2 |
| (WTFPL OR MIT) | 2 |
| Unlicense | 2 |
| (Apache-2.0 AND MIT) | 1 |
| (BSD-2-Clause OR MIT OR Apache-2.0) | 1 |
| (MIT OR WTFPL) | 1 |
| (OFL-1.1 AND MIT) | 1 |
| 0BSD | 1 |
| CC-BY-4.0 | 1 |
| CC0-1.0 | 1 |
| EPL-2.0 OR GPL-2.0 WITH Classpath-exception-2.0 | 1 |
| LGPL-2.1+ | 1 |
| MIT/X11 | 1 |
| NO LICENSE FIELD | 1 |
| Public Domain | 1 |
| Python-2.0 | 1 |
| WTFPL | 1 |
| WTFPL OR ISC | 1 |

## Special / non-permissive production licenses

| Package | Version | License |
|---|---:|---|
| `@theia/application-package` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 |
| `@theia/core` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 |
| `@theia/editor` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 |
| `@theia/electron` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 |
| `@theia/ffmpeg` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 |
| `@theia/file-search` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 |
| `@theia/filesystem` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 |
| `@theia/markers` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 |
| `@theia/monaco` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 |
| `@theia/outline-view` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 |
| `@theia/preferences` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 |
| `@theia/process` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 |
| `@theia/request` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 |
| `@theia/terminal` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 |
| `@theia/userstorage` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 |
| `@theia/variable-resolver` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 |
| `@theia/workspace` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 |
| `@vscode/codicons` | 0.0.45 | CC-BY-4.0 |
| `argparse` | 2.0.1 | Python-2.0 |
| `big-integer` | 1.6.52 | Unlicense |
| `buffers` | 0.1.1 | NO LICENSE FIELD |
| `dompurify` | 3.2.7 | (MPL-2.0 OR Apache-2.0) |
| `dompurify` | 3.5.1 | (MPL-2.0 OR Apache-2.0) |
| `expand-template` | 2.0.3 | (MIT OR WTFPL) |
| `jschardet` | 2.3.0 | LGPL-2.1+ |
| `markdown-it-anchor` | 9.2.1 | Unlicense |
| `tslib` | 2.9.1 | 0BSD |

Notes:

- `@theia/*` packages are published under `EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0`; Violette ADE uses them under EPL-2.0 as unmodified dependencies and ships no modifications to Eclipse Theia.
- `node_modules/buffers@0.1.1` (a transitive dependency of `unzipper` via `binary`) publishes no license field in its npm metadata and ships no LICENSE file. It is listed as `NO LICENSE FIELD` for review; no code was copied or modified from it.
- `jschardet@2.3.0` (LGPL-2.1+, transitive via `@theia/core`) is used unmodified.
- `dompurify` is dual-licensed `(MPL-2.0 OR Apache-2.0)`.
- `@vscode/codicons` is CC-BY-4.0; `argparse@2.0.1` is Python-2.0.

## Full dependency closure

| Package | Version | License | Scope | Link |
|---|---:|---|---|---|
| `@babel/runtime` | 7.29.19 | MIT | production | [npm](https://www.npmjs.com/package/@babel/runtime) |
| `@electron-internal/extract-zip` | 1.0.11 | MIT | production | [npm](https://www.npmjs.com/package/@electron-internal/extract-zip) |
| `@electron/asar` | 3.4.1 | MIT | dev | [npm](https://www.npmjs.com/package/@electron/asar) |
| `@electron/fuses` | 1.8.0 | MIT | dev | [npm](https://www.npmjs.com/package/@electron/fuses) |
| `@electron/get` | 2.0.3 | MIT | production | [npm](https://www.npmjs.com/package/@electron/get) |
| `@electron/get` | 3.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/@electron/get) |
| `@electron/get` | 5.1.0 | MIT | production | [npm](https://www.npmjs.com/package/@electron/get) |
| `@electron/notarize` | 2.5.0 | MIT | dev | [npm](https://www.npmjs.com/package/@electron/notarize) |
| `@electron/osx-sign` | 1.3.3 | BSD-2-Clause | dev | [npm](https://www.npmjs.com/package/@electron/osx-sign) |
| `@electron/rebuild` | 4.2.1 | MIT | dev | [npm](https://www.npmjs.com/package/@electron/rebuild) |
| `@electron/universal` | 2.0.3 | MIT | dev | [npm](https://www.npmjs.com/package/@electron/universal) |
| `@electron/windows-sign` | 1.2.2 | BSD-2-Clause | dev | [npm](https://www.npmjs.com/package/@electron/windows-sign) |
| `@esbuild/win32-x64` | 0.28.2 | MIT | dev | [npm](https://www.npmjs.com/package/@esbuild/win32-x64) |
| `@inversifyjs/common` | 1.4.0 | MIT | production | [npm](https://www.npmjs.com/package/@inversifyjs/common) |
| `@inversifyjs/core` | 1.3.5 | MIT | production | [npm](https://www.npmjs.com/package/@inversifyjs/core) |
| `@inversifyjs/reflect-metadata-utils` | 0.2.4 | MIT | production | [npm](https://www.npmjs.com/package/@inversifyjs/reflect-metadata-utils) |
| `@isaacs/cliui` | 8.0.2 | ISC | production | [npm](https://www.npmjs.com/package/@isaacs/cliui) |
| `@isaacs/fs-minipass` | 4.0.1 | ISC | dev | [npm](https://www.npmjs.com/package/@isaacs/fs-minipass) |
| `@jspm/core` | 2.1.0 | Apache-2.0 | dev | [npm](https://www.npmjs.com/package/@jspm/core) |
| `@lumino/algorithm` | 2.0.5 | BSD-3-Clause | production | [npm](https://www.npmjs.com/package/@lumino/algorithm) |
| `@lumino/collections` | 2.0.5 | BSD-3-Clause | production | [npm](https://www.npmjs.com/package/@lumino/collections) |
| `@lumino/commands` | 2.3.4 | BSD-3-Clause | production | [npm](https://www.npmjs.com/package/@lumino/commands) |
| `@lumino/coreutils` | 2.2.3 | BSD-3-Clause | production | [npm](https://www.npmjs.com/package/@lumino/coreutils) |
| `@lumino/disposable` | 2.1.6 | BSD-3-Clause | production | [npm](https://www.npmjs.com/package/@lumino/disposable) |
| `@lumino/domutils` | 2.0.5 | BSD-3-Clause | production | [npm](https://www.npmjs.com/package/@lumino/domutils) |
| `@lumino/dragdrop` | 2.1.9 | BSD-3-Clause | production | [npm](https://www.npmjs.com/package/@lumino/dragdrop) |
| `@lumino/keyboard` | 2.0.5 | BSD-3-Clause | production | [npm](https://www.npmjs.com/package/@lumino/keyboard) |
| `@lumino/messaging` | 2.0.5 | BSD-3-Clause | production | [npm](https://www.npmjs.com/package/@lumino/messaging) |
| `@lumino/properties` | 2.0.5 | BSD-3-Clause | production | [npm](https://www.npmjs.com/package/@lumino/properties) |
| `@lumino/signaling` | 2.1.6 | BSD-3-Clause | production | [npm](https://www.npmjs.com/package/@lumino/signaling) |
| `@lumino/virtualdom` | 2.0.5 | BSD-3-Clause | production | [npm](https://www.npmjs.com/package/@lumino/virtualdom) |
| `@lumino/widgets` | 2.7.5 | BSD-3-Clause | production | [npm](https://www.npmjs.com/package/@lumino/widgets) |
| `@malept/cross-spawn-promise` | 2.0.0 | Apache-2.0 | dev | [npm](https://www.npmjs.com/package/@malept/cross-spawn-promise) |
| `@malept/flatpak-bundler` | 0.4.0 | MIT | dev | [npm](https://www.npmjs.com/package/@malept/flatpak-bundler) |
| `@msgpackr-extract/msgpackr-extract-win32-x64` | 3.0.7 | MIT | production | [npm](https://www.npmjs.com/package/@msgpackr-extract/msgpackr-extract-win32-x64) |
| `@noble/hashes` | 1.8.0 | MIT | dev | [npm](https://www.npmjs.com/package/@noble/hashes) |
| `@noble/hashes` | 1.8.2 | MIT | dev | [npm](https://www.npmjs.com/package/@noble/hashes) |
| `@nodelib/fs.scandir` | 2.1.5 | MIT | dev | [npm](https://www.npmjs.com/package/@nodelib/fs.scandir) |
| `@nodelib/fs.stat` | 2.0.5 | MIT | dev | [npm](https://www.npmjs.com/package/@nodelib/fs.stat) |
| `@nodelib/fs.walk` | 1.2.8 | MIT | dev | [npm](https://www.npmjs.com/package/@nodelib/fs.walk) |
| `@parcel/watcher` | 2.6.0 | MIT | production | [npm](https://www.npmjs.com/package/@parcel/watcher) |
| `@parcel/watcher-win32-x64` | 2.6.0 | MIT | production | [npm](https://www.npmjs.com/package/@parcel/watcher-win32-x64) |
| `@peculiar/asn1-schema` | 2.11.1 | MIT | dev | [npm](https://www.npmjs.com/package/@peculiar/asn1-schema) |
| `@peculiar/json-schema` | 1.1.12 | MIT | dev | [npm](https://www.npmjs.com/package/@peculiar/json-schema) |
| `@peculiar/utils` | 2.0.3 | MIT | dev | [npm](https://www.npmjs.com/package/@peculiar/utils) |
| `@peculiar/webcrypto` | 1.7.2 | MIT | dev | [npm](https://www.npmjs.com/package/@peculiar/webcrypto) |
| `@pkgjs/parseargs` | 0.11.0 | MIT | production | [npm](https://www.npmjs.com/package/@pkgjs/parseargs) |
| `@puppeteer/browsers` | 3.0.4 | Apache-2.0 | dev | [npm](https://www.npmjs.com/package/@puppeteer/browsers) |
| `@sindresorhus/df` | 1.0.1 | MIT | production | [npm](https://www.npmjs.com/package/@sindresorhus/df) |
| `@sindresorhus/df` | 3.1.1 | MIT | production | [npm](https://www.npmjs.com/package/@sindresorhus/df) |
| `@sindresorhus/is` | 4.6.0 | MIT | production | [npm](https://www.npmjs.com/package/@sindresorhus/is) |
| `@socket.io/component-emitter` | 3.1.2 | MIT | production | [npm](https://www.npmjs.com/package/@socket.io/component-emitter) |
| `@stroncium/procfs` | 1.2.1 | CC0-1.0 | production | [npm](https://www.npmjs.com/package/@stroncium/procfs) |
| `@szmarczak/http-timer` | 4.0.6 | MIT | production | [npm](https://www.npmjs.com/package/@szmarczak/http-timer) |
| `@theia/application-manager` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 | dev | [npm](https://www.npmjs.com/package/@theia/application-manager) |
| `@theia/application-package` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 | production | [npm](https://www.npmjs.com/package/@theia/application-package) |
| `@theia/bundle-plugin` | 1.77.1 | EPL-2.0 OR GPL-2.0 WITH Classpath-exception-2.0 | dev | [npm](https://www.npmjs.com/package/@theia/bundle-plugin) |
| `@theia/cli` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 | dev | [npm](https://www.npmjs.com/package/@theia/cli) |
| `@theia/core` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 | production | [npm](https://www.npmjs.com/package/@theia/core) |
| `@theia/editor` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 | production | [npm](https://www.npmjs.com/package/@theia/editor) |
| `@theia/electron` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 | production | [npm](https://www.npmjs.com/package/@theia/electron) |
| `@theia/ffmpeg` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 | production | [npm](https://www.npmjs.com/package/@theia/ffmpeg) |
| `@theia/file-search` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 | production | [npm](https://www.npmjs.com/package/@theia/file-search) |
| `@theia/filesystem` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 | production | [npm](https://www.npmjs.com/package/@theia/filesystem) |
| `@theia/localization-manager` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 | dev | [npm](https://www.npmjs.com/package/@theia/localization-manager) |
| `@theia/markers` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 | production | [npm](https://www.npmjs.com/package/@theia/markers) |
| `@theia/monaco` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 | production | [npm](https://www.npmjs.com/package/@theia/monaco) |
| `@theia/monaco-editor-core` | 1.108.201 | MIT | production | [npm](https://www.npmjs.com/package/@theia/monaco-editor-core) |
| `@theia/outline-view` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 | production | [npm](https://www.npmjs.com/package/@theia/outline-view) |
| `@theia/ovsx-client` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 | dev | [npm](https://www.npmjs.com/package/@theia/ovsx-client) |
| `@theia/plugin-utils` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 | dev | [npm](https://www.npmjs.com/package/@theia/plugin-utils) |
| `@theia/preferences` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 | production | [npm](https://www.npmjs.com/package/@theia/preferences) |
| `@theia/process` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 | production | [npm](https://www.npmjs.com/package/@theia/process) |
| `@theia/request` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 | production | [npm](https://www.npmjs.com/package/@theia/request) |
| `@theia/terminal` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 | production | [npm](https://www.npmjs.com/package/@theia/terminal) |
| `@theia/userstorage` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 | production | [npm](https://www.npmjs.com/package/@theia/userstorage) |
| `@theia/variable-resolver` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 | production | [npm](https://www.npmjs.com/package/@theia/variable-resolver) |
| `@theia/workspace` | 1.77.1 | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0 | production | [npm](https://www.npmjs.com/package/@theia/workspace) |
| `@tootallnate/once` | 2.0.1 | MIT | production | [npm](https://www.npmjs.com/package/@tootallnate/once) |
| `@types/bent` | 7.3.8 | MIT | dev | [npm](https://www.npmjs.com/package/@types/bent) |
| `@types/body-parser` | 1.19.6 | MIT | production | [npm](https://www.npmjs.com/package/@types/body-parser) |
| `@types/cacheable-request` | 6.0.3 | MIT | production | [npm](https://www.npmjs.com/package/@types/cacheable-request) |
| `@types/chai` | 4.3.20 | MIT | dev | [npm](https://www.npmjs.com/package/@types/chai) |
| `@types/connect` | 3.4.38 | MIT | production | [npm](https://www.npmjs.com/package/@types/connect) |
| `@types/cors` | 2.8.19 | MIT | production | [npm](https://www.npmjs.com/package/@types/cors) |
| `@types/debug` | 4.1.13 | MIT | dev | [npm](https://www.npmjs.com/package/@types/debug) |
| `@types/express` | 4.17.25 | MIT | production | [npm](https://www.npmjs.com/package/@types/express) |
| `@types/express-serve-static-core` | 4.19.9 | MIT | production | [npm](https://www.npmjs.com/package/@types/express-serve-static-core) |
| `@types/fs-extra` | 4.0.15 | MIT | production | [npm](https://www.npmjs.com/package/@types/fs-extra) |
| `@types/fs-extra` | 9.0.13 | MIT | dev | [npm](https://www.npmjs.com/package/@types/fs-extra) |
| `@types/fs-extra` | 9.0.13 | MIT | dev | [npm](https://www.npmjs.com/package/@types/fs-extra) |
| `@types/http-cache-semantics` | 4.2.0 | MIT | production | [npm](https://www.npmjs.com/package/@types/http-cache-semantics) |
| `@types/http-errors` | 2.0.5 | MIT | production | [npm](https://www.npmjs.com/package/@types/http-errors) |
| `@types/keyv` | 3.1.4 | MIT | production | [npm](https://www.npmjs.com/package/@types/keyv) |
| `@types/linkify-it` | 5.0.0 | MIT | production | [npm](https://www.npmjs.com/package/@types/linkify-it) |
| `@types/lodash` | 4.17.28 | MIT | production | [npm](https://www.npmjs.com/package/@types/lodash) |
| `@types/lodash.debounce` | 4.0.3 | MIT | production | [npm](https://www.npmjs.com/package/@types/lodash.debounce) |
| `@types/lodash.throttle` | 4.1.9 | MIT | production | [npm](https://www.npmjs.com/package/@types/lodash.throttle) |
| `@types/markdown-it` | 14.2.0 | MIT | production | [npm](https://www.npmjs.com/package/@types/markdown-it) |
| `@types/markdown-it-emoji` | 3.0.1 | MIT | production | [npm](https://www.npmjs.com/package/@types/markdown-it-emoji) |
| `@types/mdurl` | 2.0.0 | MIT | production | [npm](https://www.npmjs.com/package/@types/mdurl) |
| `@types/mime` | 1.3.5 | MIT | production | [npm](https://www.npmjs.com/package/@types/mime) |
| `@types/mocha` | 10.0.10 | MIT | dev | [npm](https://www.npmjs.com/package/@types/mocha) |
| `@types/ms` | 2.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/@types/ms) |
| `@types/multer` | 1.4.13 | MIT | production | [npm](https://www.npmjs.com/package/@types/multer) |
| `@types/node` | 24.9.0 | MIT | production | [npm](https://www.npmjs.com/package/@types/node) |
| `@types/node-fetch` | 2.6.13 | MIT | dev | [npm](https://www.npmjs.com/package/@types/node-fetch) |
| `@types/qs` | 6.15.1 | MIT | production | [npm](https://www.npmjs.com/package/@types/qs) |
| `@types/range-parser` | 1.2.7 | MIT | production | [npm](https://www.npmjs.com/package/@types/range-parser) |
| `@types/react` | 19.3.3 | MIT | production | [npm](https://www.npmjs.com/package/@types/react) |
| `@types/react-dom` | 19.3.0 | MIT | production | [npm](https://www.npmjs.com/package/@types/react-dom) |
| `@types/responselike` | 1.0.3 | MIT | production | [npm](https://www.npmjs.com/package/@types/responselike) |
| `@types/route-parser` | 0.1.7 | MIT | production | [npm](https://www.npmjs.com/package/@types/route-parser) |
| `@types/safer-buffer` | 2.1.3 | MIT | production | [npm](https://www.npmjs.com/package/@types/safer-buffer) |
| `@types/semver` | 7.8.0 | MIT | production | [npm](https://www.npmjs.com/package/@types/semver) |
| `@types/send` | 0.17.6 | MIT | production | [npm](https://www.npmjs.com/package/@types/send) |
| `@types/send` | 1.2.1 | MIT | production | [npm](https://www.npmjs.com/package/@types/send) |
| `@types/serve-static` | 1.15.10 | MIT | production | [npm](https://www.npmjs.com/package/@types/serve-static) |
| `@types/tar-fs` | 1.16.3 | MIT | production | [npm](https://www.npmjs.com/package/@types/tar-fs) |
| `@types/tar-stream` | 3.1.5 | MIT | production | [npm](https://www.npmjs.com/package/@types/tar-stream) |
| `@types/trusted-types` | 2.0.7 | MIT | production | [npm](https://www.npmjs.com/package/@types/trusted-types) |
| `@types/write-json-file` | 2.2.1 | MIT | production | [npm](https://www.npmjs.com/package/@types/write-json-file) |
| `@types/ws` | 8.18.2 | MIT | production | [npm](https://www.npmjs.com/package/@types/ws) |
| `@types/yargs` | 17.0.35 | MIT | production | [npm](https://www.npmjs.com/package/@types/yargs) |
| `@types/yargs-parser` | 21.0.3 | MIT | production | [npm](https://www.npmjs.com/package/@types/yargs-parser) |
| `@types/yauzl` | 3.4.0 | MIT | production | [npm](https://www.npmjs.com/package/@types/yauzl) |
| `@violette/ade-shell` | 0.1.0 | MIT | production | [npm](https://www.npmjs.com/package/@violette/ade-shell) |
| `@violette/automation-api` | 0.1.0 | MIT | production | [npm](https://www.npmjs.com/package/@violette/automation-api) |
| `@violette/client-sdk` | 0.1.0 | MIT | production | [npm](https://www.npmjs.com/package/@violette/client-sdk) |
| `@violette/execution` | 0.1.0 | MIT | production | [npm](https://www.npmjs.com/package/@violette/execution) |
| `@violette/review` | 0.1.0 | MIT | production | [npm](https://www.npmjs.com/package/@violette/review) |
| `@virtuoso.dev/react-urx` | 0.2.13 | MIT | production | [npm](https://www.npmjs.com/package/@virtuoso.dev/react-urx) |
| `@virtuoso.dev/urx` | 0.2.13 | MIT | production | [npm](https://www.npmjs.com/package/@virtuoso.dev/urx) |
| `@vscode/codicons` | 0.0.45 | CC-BY-4.0 | production | [npm](https://www.npmjs.com/package/@vscode/codicons) |
| `@vscode/ripgrep` | 1.18.0 | MIT | production | [npm](https://www.npmjs.com/package/@vscode/ripgrep) |
| `@vscode/ripgrep-win32-x64` | 1.18.0 | MIT | production | [npm](https://www.npmjs.com/package/@vscode/ripgrep-win32-x64) |
| `@xmldom/xmldom` | 0.8.15 | MIT | dev | [npm](https://www.npmjs.com/package/@xmldom/xmldom) |
| `@yarnpkg/lockfile` | 1.1.0 | BSD-2-Clause | dev | [npm](https://www.npmjs.com/package/@yarnpkg/lockfile) |
| `abbrev` | 4.0.0 | ISC | dev | [npm](https://www.npmjs.com/package/abbrev) |
| `accepts` | 1.3.9 | MIT | production | [npm](https://www.npmjs.com/package/accepts) |
| `acorn` | 8.19.2 | MIT | dev | [npm](https://www.npmjs.com/package/acorn) |
| `agent-base` | 6.0.2 | MIT | production | [npm](https://www.npmjs.com/package/agent-base) |
| `agent-base` | 7.1.4 | MIT | dev | [npm](https://www.npmjs.com/package/agent-base) |
| `aggregate-error` | 3.1.0 | MIT | production | [npm](https://www.npmjs.com/package/aggregate-error) |
| `ajv` | 6.15.0 | MIT | production | [npm](https://www.npmjs.com/package/ajv) |
| `ajv` | 8.20.0 | MIT | production | [npm](https://www.npmjs.com/package/ajv) |
| `ajv` | 8.20.0 | MIT | dev | [npm](https://www.npmjs.com/package/ajv) |
| `ajv` | 8.20.0 | MIT | production | [npm](https://www.npmjs.com/package/ajv) |
| `ajv-formats` | 2.1.1 | MIT | production | [npm](https://www.npmjs.com/package/ajv-formats) |
| `ansi-escapes` | 4.3.2 | MIT | dev | [npm](https://www.npmjs.com/package/ansi-escapes) |
| `ansi-regex` | 5.0.1 | MIT | production | [npm](https://www.npmjs.com/package/ansi-regex) |
| `ansi-regex` | 5.0.1 | MIT | dev | [npm](https://www.npmjs.com/package/ansi-regex) |
| `ansi-regex` | 5.0.1 | MIT | production | [npm](https://www.npmjs.com/package/ansi-regex) |
| `ansi-regex` | 5.0.1 | MIT | production | [npm](https://www.npmjs.com/package/ansi-regex) |
| `ansi-regex` | 5.0.1 | MIT | production | [npm](https://www.npmjs.com/package/ansi-regex) |
| `ansi-regex` | 5.0.1 | MIT | production | [npm](https://www.npmjs.com/package/ansi-regex) |
| `ansi-regex` | 5.0.1 | MIT | dev | [npm](https://www.npmjs.com/package/ansi-regex) |
| `ansi-regex` | 6.6.0 | MIT | production | [npm](https://www.npmjs.com/package/ansi-regex) |
| `ansi-styles` | 4.3.0 | MIT | production | [npm](https://www.npmjs.com/package/ansi-styles) |
| `ansi-styles` | 6.2.3 | MIT | production | [npm](https://www.npmjs.com/package/ansi-styles) |
| `anymatch` | 3.1.3 | ISC | dev | [npm](https://www.npmjs.com/package/anymatch) |
| `app-builder-lib` | 26.18.0 | MIT | dev | [npm](https://www.npmjs.com/package/app-builder-lib) |
| `append-field` | 1.0.0 | MIT | production | [npm](https://www.npmjs.com/package/append-field) |
| `argparse` | 2.0.1 | Python-2.0 | production | [npm](https://www.npmjs.com/package/argparse) |
| `array-buffer-byte-length` | 1.0.2 | MIT | production | [npm](https://www.npmjs.com/package/array-buffer-byte-length) |
| `array-flatten` | 1.1.1 | MIT | production | [npm](https://www.npmjs.com/package/array-flatten) |
| `array-union` | 1.0.2 | MIT | production | [npm](https://www.npmjs.com/package/array-union) |
| `array-union` | 2.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/array-union) |
| `array-uniq` | 1.0.3 | MIT | production | [npm](https://www.npmjs.com/package/array-uniq) |
| `arraybuffer.prototype.slice` | 1.0.4 | MIT | production | [npm](https://www.npmjs.com/package/arraybuffer.prototype.slice) |
| `asn1js` | 3.1.0 | BSD-3-Clause | dev | [npm](https://www.npmjs.com/package/asn1js) |
| `assertion-error` | 1.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/assertion-error) |
| `astral-regex` | 2.0.0 | MIT | dev | [npm](https://www.npmjs.com/package/astral-regex) |
| `async` | 3.2.6 | MIT | dev | [npm](https://www.npmjs.com/package/async) |
| `async-exit-hook` | 2.0.1 | MIT | dev | [npm](https://www.npmjs.com/package/async-exit-hook) |
| `async-function` | 1.0.0 | MIT | production | [npm](https://www.npmjs.com/package/async-function) |
| `async-mutex` | 0.3.2 | MIT | production | [npm](https://www.npmjs.com/package/async-mutex) |
| `async-mutex` | 0.3.2 | MIT | production | [npm](https://www.npmjs.com/package/async-mutex) |
| `async-mutex` | 0.4.1 | MIT | production | [npm](https://www.npmjs.com/package/async-mutex) |
| `asynckit` | 0.4.0 | MIT | production | [npm](https://www.npmjs.com/package/asynckit) |
| `at-least-node` | 1.0.0 | ISC | dev | [npm](https://www.npmjs.com/package/at-least-node) |
| `atomically` | 1.7.0 | MIT | production | [npm](https://www.npmjs.com/package/atomically) |
| `available-typed-arrays` | 1.0.7 | MIT | production | [npm](https://www.npmjs.com/package/available-typed-arrays) |
| `aws4` | 1.13.2 | MIT | dev | [npm](https://www.npmjs.com/package/aws4) |
| `axios` | 1.22.0 | MIT | production | [npm](https://www.npmjs.com/package/axios) |
| `b4a` | 1.9.1 | Apache-2.0 | production | [npm](https://www.npmjs.com/package/b4a) |
| `balanced-match` | 1.0.2 | MIT | dev | [npm](https://www.npmjs.com/package/balanced-match) |
| `balanced-match` | 1.0.2 | MIT | dev | [npm](https://www.npmjs.com/package/balanced-match) |
| `balanced-match` | 1.0.2 | MIT | dev | [npm](https://www.npmjs.com/package/balanced-match) |
| `balanced-match` | 1.0.2 | MIT | dev | [npm](https://www.npmjs.com/package/balanced-match) |
| `balanced-match` | 1.0.2 | MIT | dev | [npm](https://www.npmjs.com/package/balanced-match) |
| `balanced-match` | 1.0.2 | MIT | production | [npm](https://www.npmjs.com/package/balanced-match) |
| `balanced-match` | 1.0.2 | MIT | dev | [npm](https://www.npmjs.com/package/balanced-match) |
| `balanced-match` | 1.0.2 | MIT | dev | [npm](https://www.npmjs.com/package/balanced-match) |
| `balanced-match` | 1.0.2 | MIT | production | [npm](https://www.npmjs.com/package/balanced-match) |
| `balanced-match` | 1.0.2 | MIT | dev | [npm](https://www.npmjs.com/package/balanced-match) |
| `balanced-match` | 1.0.2 | MIT | production | [npm](https://www.npmjs.com/package/balanced-match) |
| `balanced-match` | 4.0.4 | MIT | production | [npm](https://www.npmjs.com/package/balanced-match) |
| `bare-buffer` | 3.7.4 | Apache-2.0 | production | [npm](https://www.npmjs.com/package/bare-buffer) |
| `bare-events` | 2.10.3 | Apache-2.0 | production | [npm](https://www.npmjs.com/package/bare-events) |
| `bare-fs` | 4.10.0 | Apache-2.0 | production | [npm](https://www.npmjs.com/package/bare-fs) |
| `bare-path` | 3.1.3 | Apache-2.0 | production | [npm](https://www.npmjs.com/package/bare-path) |
| `bare-stream` | 2.13.4 | Apache-2.0 | production | [npm](https://www.npmjs.com/package/bare-stream) |
| `bare-url` | 2.7.0 | Apache-2.0 | production | [npm](https://www.npmjs.com/package/bare-url) |
| `base64-js` | 1.5.1 | MIT | production | [npm](https://www.npmjs.com/package/base64-js) |
| `basic-auth` | 2.0.1 | MIT | dev | [npm](https://www.npmjs.com/package/basic-auth) |
| `bent` | 7.3.12 | Apache-2.0 | dev | [npm](https://www.npmjs.com/package/bent) |
| `big-integer` | 1.6.52 | Unlicense | production | [npm](https://www.npmjs.com/package/big-integer) |
| `binary` | 0.3.0 | MIT | production | [npm](https://www.npmjs.com/package/binary) |
| `binary-extensions` | 2.3.0 | MIT | dev | [npm](https://www.npmjs.com/package/binary-extensions) |
| `bindings` | 1.5.0 | MIT | production | [npm](https://www.npmjs.com/package/bindings) |
| `bl` | 4.1.0 | MIT | production | [npm](https://www.npmjs.com/package/bl) |
| `bluebird` | 3.4.7 | MIT | production | [npm](https://www.npmjs.com/package/bluebird) |
| `bluebird` | 3.7.2 | MIT | dev | [npm](https://www.npmjs.com/package/bluebird) |
| `body-parser` | 1.20.9 | MIT | production | [npm](https://www.npmjs.com/package/body-parser) |
| `boolean` | 3.2.0 | MIT | production | [npm](https://www.npmjs.com/package/boolean) |
| `brace-expansion` | 1.1.22 | MIT | dev | [npm](https://www.npmjs.com/package/brace-expansion) |
| `brace-expansion` | 1.1.22 | MIT | dev | [npm](https://www.npmjs.com/package/brace-expansion) |
| `brace-expansion` | 1.1.22 | MIT | dev | [npm](https://www.npmjs.com/package/brace-expansion) |
| `brace-expansion` | 1.1.22 | MIT | production | [npm](https://www.npmjs.com/package/brace-expansion) |
| `brace-expansion` | 1.1.22 | MIT | dev | [npm](https://www.npmjs.com/package/brace-expansion) |
| `brace-expansion` | 1.1.22 | MIT | production | [npm](https://www.npmjs.com/package/brace-expansion) |
| `brace-expansion` | 2.1.8 | MIT | dev | [npm](https://www.npmjs.com/package/brace-expansion) |
| `brace-expansion` | 2.1.8 | MIT | dev | [npm](https://www.npmjs.com/package/brace-expansion) |
| `brace-expansion` | 2.1.8 | MIT | dev | [npm](https://www.npmjs.com/package/brace-expansion) |
| `brace-expansion` | 2.1.8 | MIT | dev | [npm](https://www.npmjs.com/package/brace-expansion) |
| `brace-expansion` | 2.1.8 | MIT | production | [npm](https://www.npmjs.com/package/brace-expansion) |
| `brace-expansion` | 5.1.4 | MIT | production | [npm](https://www.npmjs.com/package/brace-expansion) |
| `braces` | 3.0.3 | MIT | dev | [npm](https://www.npmjs.com/package/braces) |
| `browser-stdout` | 1.3.1 | ISC | dev | [npm](https://www.npmjs.com/package/browser-stdout) |
| `buffer` | 5.7.1 | MIT | production | [npm](https://www.npmjs.com/package/buffer) |
| `buffer-from` | 1.1.2 | MIT | dev | [npm](https://www.npmjs.com/package/buffer-from) |
| `buffer-indexof-polyfill` | 1.0.2 | MIT | production | [npm](https://www.npmjs.com/package/buffer-indexof-polyfill) |
| `buffers` | 0.1.1 | NO LICENSE FIELD | production | [npm](https://www.npmjs.com/package/buffers) |
| `builder-util` | 26.16.0 | MIT | dev | [npm](https://www.npmjs.com/package/builder-util) |
| `builder-util-runtime` | 9.7.0 | MIT | dev | [npm](https://www.npmjs.com/package/builder-util-runtime) |
| `busboy` | 1.6.0 | MIT | production | [npm](https://www.npmjs.com/package/busboy) |
| `bytes` | 3.1.2 | MIT | production | [npm](https://www.npmjs.com/package/bytes) |
| `bytesish` | 0.4.4 | (Apache-2.0 AND MIT) | dev | [npm](https://www.npmjs.com/package/bytesish) |
| `bytestreamjs` | 2.0.1 | BSD-3-Clause | dev | [npm](https://www.npmjs.com/package/bytestreamjs) |
| `cacheable-lookup` | 5.0.4 | MIT | production | [npm](https://www.npmjs.com/package/cacheable-lookup) |
| `cacheable-request` | 7.0.4 | MIT | production | [npm](https://www.npmjs.com/package/cacheable-request) |
| `call-bind` | 1.0.9 | MIT | production | [npm](https://www.npmjs.com/package/call-bind) |
| `call-bind-apply-helpers` | 1.0.2 | MIT | production | [npm](https://www.npmjs.com/package/call-bind-apply-helpers) |
| `call-bound` | 1.0.4 | MIT | production | [npm](https://www.npmjs.com/package/call-bound) |
| `camelcase` | 5.3.1 | MIT | dev | [npm](https://www.npmjs.com/package/camelcase) |
| `camelcase` | 6.3.0 | MIT | dev | [npm](https://www.npmjs.com/package/camelcase) |
| `caseless` | 0.12.0 | Apache-2.0 | dev | [npm](https://www.npmjs.com/package/caseless) |
| `chai` | 4.5.0 | MIT | dev | [npm](https://www.npmjs.com/package/chai) |
| `chainsaw` | 0.1.0 | MIT/X11 | production | [npm](https://www.npmjs.com/package/chainsaw) |
| `chalk` | 4.0.0 | MIT | dev | [npm](https://www.npmjs.com/package/chalk) |
| `chalk` | 4.1.2 | MIT | dev | [npm](https://www.npmjs.com/package/chalk) |
| `chalk` | 4.1.2 | MIT | dev | [npm](https://www.npmjs.com/package/chalk) |
| `chalk` | 4.1.2 | MIT | dev | [npm](https://www.npmjs.com/package/chalk) |
| `chalk` | 4.1.2 | MIT | dev | [npm](https://www.npmjs.com/package/chalk) |
| `chalk` | 4.1.2 | MIT | dev | [npm](https://www.npmjs.com/package/chalk) |
| `chalk` | 4.1.2 | MIT | dev | [npm](https://www.npmjs.com/package/chalk) |
| `chalk` | 4.1.2 | MIT | dev | [npm](https://www.npmjs.com/package/chalk) |
| `chalk` | 4.1.2 | MIT | dev | [npm](https://www.npmjs.com/package/chalk) |
| `check-error` | 1.0.3 | MIT | dev | [npm](https://www.npmjs.com/package/check-error) |
| `chokidar` | 3.6.0 | MIT | dev | [npm](https://www.npmjs.com/package/chokidar) |
| `chokidar` | 4.0.3 | MIT | dev | [npm](https://www.npmjs.com/package/chokidar) |
| `chownr` | 1.1.4 | ISC | production | [npm](https://www.npmjs.com/package/chownr) |
| `chownr` | 3.0.0 | BlueOak-1.0.0 | dev | [npm](https://www.npmjs.com/package/chownr) |
| `chromium-bidi` | 16.0.1 | Apache-2.0 | dev | [npm](https://www.npmjs.com/package/chromium-bidi) |
| `chromium-pickle-js` | 0.2.0 | MIT | dev | [npm](https://www.npmjs.com/package/chromium-pickle-js) |
| `ci-info` | 3.9.0 | MIT | dev | [npm](https://www.npmjs.com/package/ci-info) |
| `ci-info` | 4.3.1 | MIT | dev | [npm](https://www.npmjs.com/package/ci-info) |
| `ci-info` | 4.5.0 | MIT | dev | [npm](https://www.npmjs.com/package/ci-info) |
| `clean-stack` | 2.2.0 | MIT | production | [npm](https://www.npmjs.com/package/clean-stack) |
| `cli-cursor` | 3.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/cli-cursor) |
| `cliui` | 6.0.0 | ISC | dev | [npm](https://www.npmjs.com/package/cliui) |
| `cliui` | 8.0.1 | ISC | production | [npm](https://www.npmjs.com/package/cliui) |
| `clone` | 2.1.2 | MIT | dev | [npm](https://www.npmjs.com/package/clone) |
| `clone-response` | 1.0.3 | MIT | production | [npm](https://www.npmjs.com/package/clone-response) |
| `color-convert` | 2.0.1 | MIT | production | [npm](https://www.npmjs.com/package/color-convert) |
| `color-name` | 1.1.4 | MIT | production | [npm](https://www.npmjs.com/package/color-name) |
| `combined-stream` | 1.0.8 | MIT | production | [npm](https://www.npmjs.com/package/combined-stream) |
| `comlink` | 4.4.2 | Apache-2.0 | production | [npm](https://www.npmjs.com/package/comlink) |
| `commander` | 5.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/commander) |
| `commander` | 9.5.0 | MIT | dev | [npm](https://www.npmjs.com/package/commander) |
| `compare-version` | 0.1.2 | MIT | dev | [npm](https://www.npmjs.com/package/compare-version) |
| `concat-map` | 0.0.1 | MIT | production | [npm](https://www.npmjs.com/package/concat-map) |
| `conf` | 10.2.0 | MIT | production | [npm](https://www.npmjs.com/package/conf) |
| `confbox` | 0.1.8 | MIT | dev | [npm](https://www.npmjs.com/package/confbox) |
| `confbox` | 0.3.2 | MIT | dev | [npm](https://www.npmjs.com/package/confbox) |
| `content-disposition` | 0.5.4 | MIT | production | [npm](https://www.npmjs.com/package/content-disposition) |
| `content-type` | 1.0.5 | MIT | production | [npm](https://www.npmjs.com/package/content-type) |
| `cookie` | 0.7.2 | MIT | production | [npm](https://www.npmjs.com/package/cookie) |
| `cookie` | 0.7.2 | MIT | production | [npm](https://www.npmjs.com/package/cookie) |
| `cookie` | 1.1.1 | MIT | production | [npm](https://www.npmjs.com/package/cookie) |
| `cookie-signature` | 1.0.7 | MIT | production | [npm](https://www.npmjs.com/package/cookie-signature) |
| `core-util-is` | 1.0.3 | MIT | production | [npm](https://www.npmjs.com/package/core-util-is) |
| `cors` | 2.8.6 | MIT | production | [npm](https://www.npmjs.com/package/cors) |
| `corser` | 2.0.1 | MIT | dev | [npm](https://www.npmjs.com/package/corser) |
| `cross-dirname` | 0.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/cross-dirname) |
| `cross-spawn` | 7.1.2 | MIT | production | [npm](https://www.npmjs.com/package/cross-spawn) |
| `csstype` | 3.2.4 | MIT | production | [npm](https://www.npmjs.com/package/csstype) |
| `data-view-buffer` | 1.0.2 | MIT | production | [npm](https://www.npmjs.com/package/data-view-buffer) |
| `data-view-byte-length` | 1.0.2 | MIT | production | [npm](https://www.npmjs.com/package/data-view-byte-length) |
| `data-view-byte-offset` | 1.0.1 | MIT | production | [npm](https://www.npmjs.com/package/data-view-byte-offset) |
| `debounce-fn` | 4.0.0 | MIT | production | [npm](https://www.npmjs.com/package/debounce-fn) |
| `debug` | 2.6.9 | MIT | production | [npm](https://www.npmjs.com/package/debug) |
| `debug` | 2.6.9 | MIT | production | [npm](https://www.npmjs.com/package/debug) |
| `debug` | 2.6.9 | MIT | production | [npm](https://www.npmjs.com/package/debug) |
| `debug` | 2.6.9 | MIT | production | [npm](https://www.npmjs.com/package/debug) |
| `debug` | 4.4.3 | MIT | production | [npm](https://www.npmjs.com/package/debug) |
| `decamelize` | 1.2.0 | MIT | dev | [npm](https://www.npmjs.com/package/decamelize) |
| `decamelize` | 4.0.0 | MIT | dev | [npm](https://www.npmjs.com/package/decamelize) |
| `decompress-response` | 6.0.0 | MIT | production | [npm](https://www.npmjs.com/package/decompress-response) |
| `deep-eql` | 4.1.4 | MIT | dev | [npm](https://www.npmjs.com/package/deep-eql) |
| `deep-extend` | 0.6.0 | MIT | production | [npm](https://www.npmjs.com/package/deep-extend) |
| `deepmerge` | 4.3.1 | MIT | production | [npm](https://www.npmjs.com/package/deepmerge) |
| `default-shell` | 2.2.0 | MIT | production | [npm](https://www.npmjs.com/package/default-shell) |
| `defer-to-connect` | 2.0.1 | MIT | production | [npm](https://www.npmjs.com/package/defer-to-connect) |
| `define-data-property` | 1.1.4 | MIT | production | [npm](https://www.npmjs.com/package/define-data-property) |
| `define-properties` | 1.2.1 | MIT | production | [npm](https://www.npmjs.com/package/define-properties) |
| `delayed-stream` | 1.0.0 | MIT | production | [npm](https://www.npmjs.com/package/delayed-stream) |
| `depd` | 2.0.0 | MIT | production | [npm](https://www.npmjs.com/package/depd) |
| `destroy` | 1.2.0 | MIT | production | [npm](https://www.npmjs.com/package/destroy) |
| `detect-indent` | 5.0.0 | MIT | production | [npm](https://www.npmjs.com/package/detect-indent) |
| `detect-libc` | 2.1.2 | Apache-2.0 | production | [npm](https://www.npmjs.com/package/detect-libc) |
| `detect-node` | 2.1.0 | MIT | production | [npm](https://www.npmjs.com/package/detect-node) |
| `devtools-protocol` | 0.0.1624250 | BSD-3-Clause | dev | [npm](https://www.npmjs.com/package/devtools-protocol) |
| `diff` | 7.0.0 | BSD-3-Clause | dev | [npm](https://www.npmjs.com/package/diff) |
| `dir-compare` | 4.2.0 | MIT | dev | [npm](https://www.npmjs.com/package/dir-compare) |
| `dir-glob` | 2.2.2 | MIT | production | [npm](https://www.npmjs.com/package/dir-glob) |
| `dir-glob` | 3.0.1 | MIT | dev | [npm](https://www.npmjs.com/package/dir-glob) |
| `dmg-builder` | 26.18.0 | MIT | dev | [npm](https://www.npmjs.com/package/dmg-builder) |
| `dompurify` | 3.2.7 | (MPL-2.0 OR Apache-2.0) | production | [npm](https://www.npmjs.com/package/dompurify) |
| `dompurify` | 3.5.1 | (MPL-2.0 OR Apache-2.0) | production | [npm](https://www.npmjs.com/package/dompurify) |
| `dot-prop` | 6.0.1 | MIT | production | [npm](https://www.npmjs.com/package/dot-prop) |
| `dotenv` | 16.6.1 | BSD-2-Clause | dev | [npm](https://www.npmjs.com/package/dotenv) |
| `dotenv-expand` | 11.0.7 | BSD-2-Clause | dev | [npm](https://www.npmjs.com/package/dotenv-expand) |
| `drivelist` | 12.0.2 | Apache-2.0 | production | [npm](https://www.npmjs.com/package/drivelist) |
| `dunder-proto` | 1.0.1 | MIT | production | [npm](https://www.npmjs.com/package/dunder-proto) |
| `duplexer2` | 0.1.4 | BSD-3-Clause | production | [npm](https://www.npmjs.com/package/duplexer2) |
| `eastasianwidth` | 0.2.0 | MIT | production | [npm](https://www.npmjs.com/package/eastasianwidth) |
| `ee-first` | 1.1.1 | MIT | production | [npm](https://www.npmjs.com/package/ee-first) |
| `ejs` | 3.1.10 | Apache-2.0 | dev | [npm](https://www.npmjs.com/package/ejs) |
| `electron` | 45.4.1 | MIT | production | [npm](https://www.npmjs.com/package/electron) |
| `electron-builder` | 26.18.0 | MIT | dev | [npm](https://www.npmjs.com/package/electron-builder) |
| `electron-builder-squirrel-windows` | 26.18.0 | MIT | dev | [npm](https://www.npmjs.com/package/electron-builder-squirrel-windows) |
| `electron-publish` | 26.18.0 | MIT | dev | [npm](https://www.npmjs.com/package/electron-publish) |
| `electron-store` | 8.2.0 | MIT | production | [npm](https://www.npmjs.com/package/electron-store) |
| `electron-winstaller` | 5.4.0 | MIT | dev | [npm](https://www.npmjs.com/package/electron-winstaller) |
| `emoji-regex` | 8.0.0 | MIT | production | [npm](https://www.npmjs.com/package/emoji-regex) |
| `emoji-regex` | 9.2.2 | MIT | production | [npm](https://www.npmjs.com/package/emoji-regex) |
| `encodeurl` | 2.0.3 | MIT | production | [npm](https://www.npmjs.com/package/encodeurl) |
| `end-of-stream` | 1.4.5 | MIT | production | [npm](https://www.npmjs.com/package/end-of-stream) |
| `engine.io` | 6.6.13 | MIT | production | [npm](https://www.npmjs.com/package/engine.io) |
| `engine.io-client` | 6.6.9 | MIT | production | [npm](https://www.npmjs.com/package/engine.io-client) |
| `engine.io-parser` | 5.2.3 | MIT | production | [npm](https://www.npmjs.com/package/engine.io-parser) |
| `entities` | 4.5.0 | BSD-2-Clause | production | [npm](https://www.npmjs.com/package/entities) |
| `env-paths` | 2.2.1 | MIT | production | [npm](https://www.npmjs.com/package/env-paths) |
| `env-paths` | 3.0.0 | MIT | production | [npm](https://www.npmjs.com/package/env-paths) |
| `err-code` | 2.0.3 | MIT | dev | [npm](https://www.npmjs.com/package/err-code) |
| `es-abstract` | 1.24.2 | MIT | production | [npm](https://www.npmjs.com/package/es-abstract) |
| `es-abstract-get` | 1.0.0 | MIT | production | [npm](https://www.npmjs.com/package/es-abstract-get) |
| `es-define-property` | 1.0.1 | MIT | production | [npm](https://www.npmjs.com/package/es-define-property) |
| `es-errors` | 1.3.0 | MIT | production | [npm](https://www.npmjs.com/package/es-errors) |
| `es-object-atoms` | 1.1.2 | MIT | production | [npm](https://www.npmjs.com/package/es-object-atoms) |
| `es-set-tostringtag` | 2.1.0 | MIT | production | [npm](https://www.npmjs.com/package/es-set-tostringtag) |
| `es-to-primitive` | 1.3.4 | MIT | production | [npm](https://www.npmjs.com/package/es-to-primitive) |
| `es6-error` | 4.1.1 | MIT | production | [npm](https://www.npmjs.com/package/es6-error) |
| `esbuild` | 0.28.2 | MIT | dev | [npm](https://www.npmjs.com/package/esbuild) |
| `esbuild-plugin-copy` | 2.1.1 | MIT | dev | [npm](https://www.npmjs.com/package/esbuild-plugin-copy) |
| `esbuild-plugins-node-modules-polyfill` | 1.8.3 | MIT | dev | [npm](https://www.npmjs.com/package/esbuild-plugins-node-modules-polyfill) |
| `escalade` | 3.2.0 | MIT | production | [npm](https://www.npmjs.com/package/escalade) |
| `escape-html` | 1.0.3 | MIT | production | [npm](https://www.npmjs.com/package/escape-html) |
| `escape-string-regexp` | 4.0.0 | MIT | production | [npm](https://www.npmjs.com/package/escape-string-regexp) |
| `etag` | 1.8.1 | MIT | production | [npm](https://www.npmjs.com/package/etag) |
| `eventemitter3` | 4.0.7 | MIT | dev | [npm](https://www.npmjs.com/package/eventemitter3) |
| `events-universal` | 1.0.1 | Apache-2.0 | production | [npm](https://www.npmjs.com/package/events-universal) |
| `execa` | 2.1.0 | MIT | production | [npm](https://www.npmjs.com/package/execa) |
| `execa` | 5.1.1 | MIT | production | [npm](https://www.npmjs.com/package/execa) |
| `expand-template` | 2.0.3 | (MIT OR WTFPL) | production | [npm](https://www.npmjs.com/package/expand-template) |
| `exponential-backoff` | 3.1.3 | Apache-2.0 | dev | [npm](https://www.npmjs.com/package/exponential-backoff) |
| `express` | 4.22.3 | MIT | production | [npm](https://www.npmjs.com/package/express) |
| `exsolve` | 1.3.1 | MIT | dev | [npm](https://www.npmjs.com/package/exsolve) |
| `fast-deep-equal` | 3.1.3 | MIT | production | [npm](https://www.npmjs.com/package/fast-deep-equal) |
| `fast-fifo` | 1.3.2 | MIT | production | [npm](https://www.npmjs.com/package/fast-fifo) |
| `fast-glob` | 3.3.3 | MIT | dev | [npm](https://www.npmjs.com/package/fast-glob) |
| `fast-json-stable-stringify` | 2.1.0 | MIT | production | [npm](https://www.npmjs.com/package/fast-json-stable-stringify) |
| `fast-plist` | 0.1.3 | MIT | production | [npm](https://www.npmjs.com/package/fast-plist) |
| `fast-uri` | 3.1.9 | BSD-3-Clause | production | [npm](https://www.npmjs.com/package/fast-uri) |
| `fastq` | 1.20.3 | ISC | dev | [npm](https://www.npmjs.com/package/fastq) |
| `fdir` | 6.5.0 | MIT | dev | [npm](https://www.npmjs.com/package/fdir) |
| `file-icons-js` | 1.0.3 | MIT | production | [npm](https://www.npmjs.com/package/file-icons-js) |
| `file-uri-to-path` | 1.0.0 | MIT | production | [npm](https://www.npmjs.com/package/file-uri-to-path) |
| `filelist` | 1.0.6 | Apache-2.0 | dev | [npm](https://www.npmjs.com/package/filelist) |
| `filename-reserved-regex` | 2.0.0 | MIT | production | [npm](https://www.npmjs.com/package/filename-reserved-regex) |
| `fill-range` | 7.1.1 | MIT | dev | [npm](https://www.npmjs.com/package/fill-range) |
| `finalhandler` | 1.3.2 | MIT | production | [npm](https://www.npmjs.com/package/finalhandler) |
| `find-up` | 3.0.0 | MIT | production | [npm](https://www.npmjs.com/package/find-up) |
| `find-up` | 4.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/find-up) |
| `find-up` | 5.0.0 | MIT | dev | [npm](https://www.npmjs.com/package/find-up) |
| `find-yarn-workspace-root` | 2.0.0 | Apache-2.0 | dev | [npm](https://www.npmjs.com/package/find-yarn-workspace-root) |
| `fix-path` | 4.0.0 | MIT | production | [npm](https://www.npmjs.com/package/fix-path) |
| `flat` | 5.0.2 | BSD-3-Clause | dev | [npm](https://www.npmjs.com/package/flat) |
| `follow-redirects` | 1.16.3 | MIT | production | [npm](https://www.npmjs.com/package/follow-redirects) |
| `font-awesome` | 4.7.0 | (OFL-1.1 AND MIT) | production | [npm](https://www.npmjs.com/package/font-awesome) |
| `for-each` | 0.3.5 | MIT | production | [npm](https://www.npmjs.com/package/for-each) |
| `foreground-child` | 3.3.1 | ISC | production | [npm](https://www.npmjs.com/package/foreground-child) |
| `form-data` | 4.0.7 | MIT | production | [npm](https://www.npmjs.com/package/form-data) |
| `forwarded` | 0.2.0 | MIT | production | [npm](https://www.npmjs.com/package/forwarded) |
| `fresh` | 0.5.2 | MIT | production | [npm](https://www.npmjs.com/package/fresh) |
| `fs-constants` | 1.0.0 | MIT | production | [npm](https://www.npmjs.com/package/fs-constants) |
| `fs-extra` | 10.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/fs-extra) |
| `fs-extra` | 10.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/fs-extra) |
| `fs-extra` | 10.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/fs-extra) |
| `fs-extra` | 10.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/fs-extra) |
| `fs-extra` | 10.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/fs-extra) |
| `fs-extra` | 10.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/fs-extra) |
| `fs-extra` | 10.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/fs-extra) |
| `fs-extra` | 10.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/fs-extra) |
| `fs-extra` | 10.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/fs-extra) |
| `fs-extra` | 11.3.1 | MIT | dev | [npm](https://www.npmjs.com/package/fs-extra) |
| `fs-extra` | 11.4.1 | MIT | dev | [npm](https://www.npmjs.com/package/fs-extra) |
| `fs-extra` | 11.4.1 | MIT | dev | [npm](https://www.npmjs.com/package/fs-extra) |
| `fs-extra` | 4.0.3 | MIT | production | [npm](https://www.npmjs.com/package/fs-extra) |
| `fs-extra` | 7.0.1 | MIT | dev | [npm](https://www.npmjs.com/package/fs-extra) |
| `fs-extra` | 8.1.0 | MIT | production | [npm](https://www.npmjs.com/package/fs-extra) |
| `fs-extra` | 8.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/fs-extra) |
| `fs-extra` | 9.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/fs-extra) |
| `fs-extra` | 9.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/fs-extra) |
| `fs-extra` | 9.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/fs-extra) |
| `fs.realpath` | 1.0.0 | ISC | production | [npm](https://www.npmjs.com/package/fs.realpath) |
| `fstream` | 1.0.12 | ISC | production | [npm](https://www.npmjs.com/package/fstream) |
| `function-bind` | 1.1.2 | MIT | production | [npm](https://www.npmjs.com/package/function-bind) |
| `function.prototype.name` | 1.2.0 | MIT | production | [npm](https://www.npmjs.com/package/function.prototype.name) |
| `functions-have-names` | 1.2.3 | MIT | production | [npm](https://www.npmjs.com/package/functions-have-names) |
| `fuzzy` | 0.1.3 | MIT | production | [npm](https://www.npmjs.com/package/fuzzy) |
| `generator-function` | 2.0.1 | MIT | production | [npm](https://www.npmjs.com/package/generator-function) |
| `get-caller-file` | 2.0.5 | ISC | production | [npm](https://www.npmjs.com/package/get-caller-file) |
| `get-func-name` | 2.0.2 | MIT | dev | [npm](https://www.npmjs.com/package/get-func-name) |
| `get-intrinsic` | 1.3.0 | MIT | production | [npm](https://www.npmjs.com/package/get-intrinsic) |
| `get-proto` | 1.0.1 | MIT | production | [npm](https://www.npmjs.com/package/get-proto) |
| `get-stream` | 5.2.0 | MIT | production | [npm](https://www.npmjs.com/package/get-stream) |
| `get-stream` | 6.0.1 | MIT | production | [npm](https://www.npmjs.com/package/get-stream) |
| `get-symbol-description` | 1.1.0 | MIT | production | [npm](https://www.npmjs.com/package/get-symbol-description) |
| `github-from-package` | 0.0.0 | MIT | production | [npm](https://www.npmjs.com/package/github-from-package) |
| `glob` | 10.5.0 | ISC | dev | [npm](https://www.npmjs.com/package/glob) |
| `glob` | 10.5.0 | ISC | production | [npm](https://www.npmjs.com/package/glob) |
| `glob` | 7.2.3 | ISC | dev | [npm](https://www.npmjs.com/package/glob) |
| `glob` | 7.2.3 | ISC | dev | [npm](https://www.npmjs.com/package/glob) |
| `glob` | 7.2.3 | ISC | production | [npm](https://www.npmjs.com/package/glob) |
| `glob` | 7.2.3 | ISC | dev | [npm](https://www.npmjs.com/package/glob) |
| `glob` | 7.2.3 | ISC | production | [npm](https://www.npmjs.com/package/glob) |
| `glob` | 8.1.0 | ISC | dev | [npm](https://www.npmjs.com/package/glob) |
| `glob-parent` | 5.1.2 | ISC | dev | [npm](https://www.npmjs.com/package/glob-parent) |
| `global-agent` | 3.0.0 | BSD-3-Clause | production | [npm](https://www.npmjs.com/package/global-agent) |
| `globalthis` | 1.0.4 | MIT | production | [npm](https://www.npmjs.com/package/globalthis) |
| `globby` | 11.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/globby) |
| `globby` | 7.1.1 | MIT | production | [npm](https://www.npmjs.com/package/globby) |
| `gopd` | 1.2.0 | MIT | production | [npm](https://www.npmjs.com/package/gopd) |
| `got` | 11.8.6 | MIT | production | [npm](https://www.npmjs.com/package/got) |
| `graceful-fs` | 4.2.12 | BlueOak-1.0.0 | production | [npm](https://www.npmjs.com/package/graceful-fs) |
| `has-bigints` | 1.1.0 | MIT | production | [npm](https://www.npmjs.com/package/has-bigints) |
| `has-flag` | 4.0.0 | MIT | dev | [npm](https://www.npmjs.com/package/has-flag) |
| `has-property-descriptors` | 1.0.2 | MIT | production | [npm](https://www.npmjs.com/package/has-property-descriptors) |
| `has-proto` | 1.2.0 | MIT | production | [npm](https://www.npmjs.com/package/has-proto) |
| `has-symbols` | 1.1.0 | MIT | production | [npm](https://www.npmjs.com/package/has-symbols) |
| `has-tostringtag` | 1.0.2 | MIT | production | [npm](https://www.npmjs.com/package/has-tostringtag) |
| `hasown` | 2.0.4 | MIT | production | [npm](https://www.npmjs.com/package/hasown) |
| `he` | 1.2.0 | MIT | dev | [npm](https://www.npmjs.com/package/he) |
| `hosted-git-info` | 4.1.0 | ISC | dev | [npm](https://www.npmjs.com/package/hosted-git-info) |
| `html-encoding-sniffer` | 3.0.0 | MIT | dev | [npm](https://www.npmjs.com/package/html-encoding-sniffer) |
| `http-cache-semantics` | 4.3.0 | BSD-2-Clause | production | [npm](https://www.npmjs.com/package/http-cache-semantics) |
| `http-errors` | 2.0.1 | MIT | production | [npm](https://www.npmjs.com/package/http-errors) |
| `http-proxy` | 1.18.1 | MIT | dev | [npm](https://www.npmjs.com/package/http-proxy) |
| `http-proxy-agent` | 5.0.0 | MIT | production | [npm](https://www.npmjs.com/package/http-proxy-agent) |
| `http-proxy-agent` | 7.0.2 | MIT | dev | [npm](https://www.npmjs.com/package/http-proxy-agent) |
| `http-server` | 14.1.1 | MIT | dev | [npm](https://www.npmjs.com/package/http-server) |
| `http-status-codes` | 1.4.0 | MIT | production | [npm](https://www.npmjs.com/package/http-status-codes) |
| `http2-wrapper` | 1.0.3 | MIT | production | [npm](https://www.npmjs.com/package/http2-wrapper) |
| `https-proxy-agent` | 5.0.1 | MIT | production | [npm](https://www.npmjs.com/package/https-proxy-agent) |
| `https-proxy-agent` | 7.0.6 | MIT | dev | [npm](https://www.npmjs.com/package/https-proxy-agent) |
| `human-signals` | 2.1.0 | Apache-2.0 | production | [npm](https://www.npmjs.com/package/human-signals) |
| `iconv-lite` | 0.4.24 | MIT | production | [npm](https://www.npmjs.com/package/iconv-lite) |
| `iconv-lite` | 0.4.24 | MIT | production | [npm](https://www.npmjs.com/package/iconv-lite) |
| `iconv-lite` | 0.6.3 | MIT | production | [npm](https://www.npmjs.com/package/iconv-lite) |
| `idb` | 4.0.5 | ISC | production | [npm](https://www.npmjs.com/package/idb) |
| `ieee754` | 1.2.1 | BSD-3-Clause | production | [npm](https://www.npmjs.com/package/ieee754) |
| `ignore` | 3.3.10 | MIT | production | [npm](https://www.npmjs.com/package/ignore) |
| `ignore` | 5.3.2 | MIT | dev | [npm](https://www.npmjs.com/package/ignore) |
| `ignore` | 6.0.2 | MIT | production | [npm](https://www.npmjs.com/package/ignore) |
| `imurmurhash` | 0.1.4 | MIT | production | [npm](https://www.npmjs.com/package/imurmurhash) |
| `indent-string` | 4.0.0 | MIT | production | [npm](https://www.npmjs.com/package/indent-string) |
| `inflight` | 1.0.6 | ISC | production | [npm](https://www.npmjs.com/package/inflight) |
| `inherits` | 2.0.4 | ISC | production | [npm](https://www.npmjs.com/package/inherits) |
| `ini` | 1.3.8 | ISC | production | [npm](https://www.npmjs.com/package/ini) |
| `internal-slot` | 1.1.0 | MIT | production | [npm](https://www.npmjs.com/package/internal-slot) |
| `inversify` | 6.2.2 | MIT | production | [npm](https://www.npmjs.com/package/inversify) |
| `ipaddr.js` | 1.9.1 | MIT | production | [npm](https://www.npmjs.com/package/ipaddr.js) |
| `is-array-buffer` | 3.0.5 | MIT | production | [npm](https://www.npmjs.com/package/is-array-buffer) |
| `is-async-function` | 2.1.1 | MIT | production | [npm](https://www.npmjs.com/package/is-async-function) |
| `is-bigint` | 1.1.0 | MIT | production | [npm](https://www.npmjs.com/package/is-bigint) |
| `is-binary-path` | 2.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/is-binary-path) |
| `is-boolean-object` | 1.2.2 | MIT | production | [npm](https://www.npmjs.com/package/is-boolean-object) |
| `is-callable` | 1.2.7 | MIT | production | [npm](https://www.npmjs.com/package/is-callable) |
| `is-data-view` | 1.0.2 | MIT | production | [npm](https://www.npmjs.com/package/is-data-view) |
| `is-date-object` | 1.1.0 | MIT | production | [npm](https://www.npmjs.com/package/is-date-object) |
| `is-docker` | 2.2.1 | MIT | dev | [npm](https://www.npmjs.com/package/is-docker) |
| `is-document.all` | 1.0.0 | MIT | production | [npm](https://www.npmjs.com/package/is-document.all) |
| `is-electron` | 2.2.2 | MIT | production | [npm](https://www.npmjs.com/package/is-electron) |
| `is-extglob` | 2.1.1 | MIT | production | [npm](https://www.npmjs.com/package/is-extglob) |
| `is-finalizationregistry` | 1.1.1 | MIT | production | [npm](https://www.npmjs.com/package/is-finalizationregistry) |
| `is-fullwidth-code-point` | 3.0.0 | MIT | production | [npm](https://www.npmjs.com/package/is-fullwidth-code-point) |
| `is-generator-function` | 1.1.2 | MIT | production | [npm](https://www.npmjs.com/package/is-generator-function) |
| `is-glob` | 4.0.3 | MIT | production | [npm](https://www.npmjs.com/package/is-glob) |
| `is-map` | 2.0.3 | MIT | production | [npm](https://www.npmjs.com/package/is-map) |
| `is-negative-zero` | 2.0.3 | MIT | production | [npm](https://www.npmjs.com/package/is-negative-zero) |
| `is-number` | 7.0.0 | MIT | dev | [npm](https://www.npmjs.com/package/is-number) |
| `is-number-object` | 1.1.1 | MIT | production | [npm](https://www.npmjs.com/package/is-number-object) |
| `is-obj` | 2.0.0 | MIT | production | [npm](https://www.npmjs.com/package/is-obj) |
| `is-path-inside` | 3.0.3 | MIT | production | [npm](https://www.npmjs.com/package/is-path-inside) |
| `is-plain-obj` | 1.1.0 | MIT | production | [npm](https://www.npmjs.com/package/is-plain-obj) |
| `is-plain-obj` | 2.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/is-plain-obj) |
| `is-regex` | 1.2.1 | MIT | production | [npm](https://www.npmjs.com/package/is-regex) |
| `is-set` | 2.0.3 | MIT | production | [npm](https://www.npmjs.com/package/is-set) |
| `is-shared-array-buffer` | 1.0.4 | MIT | production | [npm](https://www.npmjs.com/package/is-shared-array-buffer) |
| `is-stream` | 2.0.1 | MIT | production | [npm](https://www.npmjs.com/package/is-stream) |
| `is-string` | 1.1.1 | MIT | production | [npm](https://www.npmjs.com/package/is-string) |
| `is-symbol` | 1.1.1 | MIT | production | [npm](https://www.npmjs.com/package/is-symbol) |
| `is-typed-array` | 1.1.15 | MIT | production | [npm](https://www.npmjs.com/package/is-typed-array) |
| `is-unicode-supported` | 0.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/is-unicode-supported) |
| `is-weakmap` | 2.0.2 | MIT | production | [npm](https://www.npmjs.com/package/is-weakmap) |
| `is-weakref` | 1.1.1 | MIT | production | [npm](https://www.npmjs.com/package/is-weakref) |
| `is-weakset` | 2.0.4 | MIT | production | [npm](https://www.npmjs.com/package/is-weakset) |
| `is-wsl` | 2.2.0 | MIT | dev | [npm](https://www.npmjs.com/package/is-wsl) |
| `isarray` | 1.0.0 | MIT | production | [npm](https://www.npmjs.com/package/isarray) |
| `isarray` | 2.0.5 | MIT | production | [npm](https://www.npmjs.com/package/isarray) |
| `isbinaryfile` | 4.0.10 | MIT | dev | [npm](https://www.npmjs.com/package/isbinaryfile) |
| `isbinaryfile` | 5.0.7 | MIT | dev | [npm](https://www.npmjs.com/package/isbinaryfile) |
| `isexe` | 2.0.0 | ISC | production | [npm](https://www.npmjs.com/package/isexe) |
| `isexe` | 3.1.5 | BlueOak-1.0.0 | dev | [npm](https://www.npmjs.com/package/isexe) |
| `isexe` | 4.0.0 | BlueOak-1.0.0 | dev | [npm](https://www.npmjs.com/package/isexe) |
| `jackspeak` | 3.4.3 | BlueOak-1.0.0 | production | [npm](https://www.npmjs.com/package/jackspeak) |
| `jake` | 10.9.4 | Apache-2.0 | dev | [npm](https://www.npmjs.com/package/jake) |
| `jiti` | 2.7.0 | MIT | dev | [npm](https://www.npmjs.com/package/jiti) |
| `js-tokens` | 4.0.0 | MIT | production | [npm](https://www.npmjs.com/package/js-tokens) |
| `js-yaml` | 4.3.3 | MIT | dev | [npm](https://www.npmjs.com/package/js-yaml) |
| `jschardet` | 2.3.0 | LGPL-2.1+ | production | [npm](https://www.npmjs.com/package/jschardet) |
| `json-buffer` | 3.0.1 | MIT | production | [npm](https://www.npmjs.com/package/json-buffer) |
| `json-schema-traverse` | 0.4.1 | MIT | production | [npm](https://www.npmjs.com/package/json-schema-traverse) |
| `json-schema-traverse` | 1.0.0 | MIT | production | [npm](https://www.npmjs.com/package/json-schema-traverse) |
| `json-schema-traverse` | 1.0.0 | MIT | dev | [npm](https://www.npmjs.com/package/json-schema-traverse) |
| `json-schema-traverse` | 1.0.0 | MIT | production | [npm](https://www.npmjs.com/package/json-schema-traverse) |
| `json-schema-typed` | 7.0.3 | BSD-2-Clause | production | [npm](https://www.npmjs.com/package/json-schema-typed) |
| `json-stable-stringify` | 1.3.0 | MIT | dev | [npm](https://www.npmjs.com/package/json-stable-stringify) |
| `json-stringify-safe` | 5.0.1 | ISC | production | [npm](https://www.npmjs.com/package/json-stringify-safe) |
| `json5` | 2.2.3 | MIT | dev | [npm](https://www.npmjs.com/package/json5) |
| `jsonc-parser` | 3.3.1 | MIT | production | [npm](https://www.npmjs.com/package/jsonc-parser) |
| `jsonfile` | 4.0.0 | MIT | production | [npm](https://www.npmjs.com/package/jsonfile) |
| `jsonfile` | 6.2.1 | MIT | dev | [npm](https://www.npmjs.com/package/jsonfile) |
| `jsonfile` | 6.2.1 | MIT | dev | [npm](https://www.npmjs.com/package/jsonfile) |
| `jsonfile` | 6.2.1 | MIT | dev | [npm](https://www.npmjs.com/package/jsonfile) |
| `jsonfile` | 6.2.1 | MIT | dev | [npm](https://www.npmjs.com/package/jsonfile) |
| `jsonfile` | 6.2.1 | MIT | dev | [npm](https://www.npmjs.com/package/jsonfile) |
| `jsonfile` | 6.2.1 | MIT | dev | [npm](https://www.npmjs.com/package/jsonfile) |
| `jsonfile` | 6.2.1 | MIT | dev | [npm](https://www.npmjs.com/package/jsonfile) |
| `jsonfile` | 6.2.1 | MIT | dev | [npm](https://www.npmjs.com/package/jsonfile) |
| `jsonfile` | 6.2.1 | MIT | dev | [npm](https://www.npmjs.com/package/jsonfile) |
| `jsonfile` | 6.2.1 | MIT | dev | [npm](https://www.npmjs.com/package/jsonfile) |
| `jsonfile` | 6.2.1 | MIT | dev | [npm](https://www.npmjs.com/package/jsonfile) |
| `jsonfile` | 6.2.1 | MIT | dev | [npm](https://www.npmjs.com/package/jsonfile) |
| `jsonfile` | 6.2.1 | MIT | dev | [npm](https://www.npmjs.com/package/jsonfile) |
| `jsonfile` | 6.2.1 | MIT | dev | [npm](https://www.npmjs.com/package/jsonfile) |
| `jsonfile` | 6.2.1 | MIT | dev | [npm](https://www.npmjs.com/package/jsonfile) |
| `jsonify` | 0.0.1 | Public Domain | dev | [npm](https://www.npmjs.com/package/jsonify) |
| `just-performance` | 4.3.0 | MIT | dev | [npm](https://www.npmjs.com/package/just-performance) |
| `keytar` | 7.9.0 | MIT | production | [npm](https://www.npmjs.com/package/keytar) |
| `keyv` | 4.5.4 | MIT | production | [npm](https://www.npmjs.com/package/keyv) |
| `klaw-sync` | 6.0.0 | MIT | dev | [npm](https://www.npmjs.com/package/klaw-sync) |
| `lazy-val` | 1.0.5 | MIT | dev | [npm](https://www.npmjs.com/package/lazy-val) |
| `lilconfig` | 3.1.5 | MIT | dev | [npm](https://www.npmjs.com/package/lilconfig) |
| `limiter` | 2.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/limiter) |
| `linkify-it` | 5.0.3 | MIT | production | [npm](https://www.npmjs.com/package/linkify-it) |
| `listenercount` | 1.0.1 | ISC | production | [npm](https://www.npmjs.com/package/listenercount) |
| `local-pkg` | 1.2.1 | MIT | dev | [npm](https://www.npmjs.com/package/local-pkg) |
| `locate-path` | 3.0.0 | MIT | production | [npm](https://www.npmjs.com/package/locate-path) |
| `locate-path` | 5.0.0 | MIT | dev | [npm](https://www.npmjs.com/package/locate-path) |
| `locate-path` | 6.0.0 | MIT | dev | [npm](https://www.npmjs.com/package/locate-path) |
| `lodash` | 4.18.1 | MIT | dev | [npm](https://www.npmjs.com/package/lodash) |
| `lodash.debounce` | 4.0.8 | MIT | production | [npm](https://www.npmjs.com/package/lodash.debounce) |
| `lodash.throttle` | 4.1.1 | MIT | production | [npm](https://www.npmjs.com/package/lodash.throttle) |
| `log-symbols` | 4.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/log-symbols) |
| `log-update` | 4.0.0 | MIT | dev | [npm](https://www.npmjs.com/package/log-update) |
| `loose-envify` | 1.4.0 | MIT | production | [npm](https://www.npmjs.com/package/loose-envify) |
| `loupe` | 2.3.7 | MIT | dev | [npm](https://www.npmjs.com/package/loupe) |
| `lowercase-keys` | 2.0.0 | MIT | production | [npm](https://www.npmjs.com/package/lowercase-keys) |
| `lru-cache` | 10.4.3 | ISC | production | [npm](https://www.npmjs.com/package/lru-cache) |
| `lru-cache` | 6.0.0 | ISC | dev | [npm](https://www.npmjs.com/package/lru-cache) |
| `make-dir` | 1.3.0 | MIT | production | [npm](https://www.npmjs.com/package/make-dir) |
| `make-dir` | 3.1.0 | MIT | production | [npm](https://www.npmjs.com/package/make-dir) |
| `markdown-it` | 14.3.3 | MIT | production | [npm](https://www.npmjs.com/package/markdown-it) |
| `markdown-it-anchor` | 9.2.1 | Unlicense | production | [npm](https://www.npmjs.com/package/markdown-it-anchor) |
| `markdown-it-emoji` | 3.1.0 | MIT | production | [npm](https://www.npmjs.com/package/markdown-it-emoji) |
| `marked` | 14.0.0 | MIT | production | [npm](https://www.npmjs.com/package/marked) |
| `matcher` | 3.0.0 | MIT | production | [npm](https://www.npmjs.com/package/matcher) |
| `math-intrinsics` | 1.1.0 | MIT | production | [npm](https://www.npmjs.com/package/math-intrinsics) |
| `mdurl` | 2.1.0 | MIT | production | [npm](https://www.npmjs.com/package/mdurl) |
| `media-typer` | 0.3.0 | MIT | production | [npm](https://www.npmjs.com/package/media-typer) |
| `merge-descriptors` | 1.0.3 | MIT | production | [npm](https://www.npmjs.com/package/merge-descriptors) |
| `merge-stream` | 2.0.0 | MIT | production | [npm](https://www.npmjs.com/package/merge-stream) |
| `merge2` | 1.4.1 | MIT | dev | [npm](https://www.npmjs.com/package/merge2) |
| `methods` | 1.1.2 | MIT | production | [npm](https://www.npmjs.com/package/methods) |
| `micromatch` | 4.0.8 | MIT | dev | [npm](https://www.npmjs.com/package/micromatch) |
| `mime` | 1.6.0 | MIT | dev | [npm](https://www.npmjs.com/package/mime) |
| `mime` | 1.6.0 | MIT | production | [npm](https://www.npmjs.com/package/mime) |
| `mime` | 2.6.0 | MIT | dev | [npm](https://www.npmjs.com/package/mime) |
| `mime-db` | 1.52.0 | MIT | production | [npm](https://www.npmjs.com/package/mime-db) |
| `mime-types` | 2.1.35 | MIT | production | [npm](https://www.npmjs.com/package/mime-types) |
| `mimic-fn` | 2.1.0 | MIT | production | [npm](https://www.npmjs.com/package/mimic-fn) |
| `mimic-fn` | 3.1.0 | MIT | production | [npm](https://www.npmjs.com/package/mimic-fn) |
| `mimic-response` | 1.0.1 | MIT | production | [npm](https://www.npmjs.com/package/mimic-response) |
| `mimic-response` | 3.1.0 | MIT | production | [npm](https://www.npmjs.com/package/mimic-response) |
| `minimatch` | 10.2.6 | BlueOak-1.0.0 | production | [npm](https://www.npmjs.com/package/minimatch) |
| `minimatch` | 3.1.5 | ISC | dev | [npm](https://www.npmjs.com/package/minimatch) |
| `minimatch` | 3.1.5 | ISC | dev | [npm](https://www.npmjs.com/package/minimatch) |
| `minimatch` | 3.1.5 | ISC | dev | [npm](https://www.npmjs.com/package/minimatch) |
| `minimatch` | 3.1.5 | ISC | production | [npm](https://www.npmjs.com/package/minimatch) |
| `minimatch` | 3.1.5 | ISC | dev | [npm](https://www.npmjs.com/package/minimatch) |
| `minimatch` | 3.1.5 | ISC | production | [npm](https://www.npmjs.com/package/minimatch) |
| `minimatch` | 5.1.9 | ISC | dev | [npm](https://www.npmjs.com/package/minimatch) |
| `minimatch` | 5.1.9 | ISC | dev | [npm](https://www.npmjs.com/package/minimatch) |
| `minimatch` | 9.0.9 | ISC | dev | [npm](https://www.npmjs.com/package/minimatch) |
| `minimatch` | 9.0.9 | ISC | dev | [npm](https://www.npmjs.com/package/minimatch) |
| `minimatch` | 9.0.9 | ISC | production | [npm](https://www.npmjs.com/package/minimatch) |
| `minimist` | 1.2.8 | MIT | production | [npm](https://www.npmjs.com/package/minimist) |
| `minipass` | 7.1.3 | BlueOak-1.0.0 | production | [npm](https://www.npmjs.com/package/minipass) |
| `minizlib` | 3.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/minizlib) |
| `mitt` | 3.0.1 | MIT | dev | [npm](https://www.npmjs.com/package/mitt) |
| `mkdirp` | 0.5.6 | MIT | production | [npm](https://www.npmjs.com/package/mkdirp) |
| `mkdirp` | 0.5.6 | MIT | dev | [npm](https://www.npmjs.com/package/mkdirp) |
| `mkdirp` | 1.0.4 | MIT | dev | [npm](https://www.npmjs.com/package/mkdirp) |
| `mkdirp-classic` | 0.5.3 | MIT | production | [npm](https://www.npmjs.com/package/mkdirp-classic) |
| `mlly` | 1.8.2 | MIT | dev | [npm](https://www.npmjs.com/package/mlly) |
| `mocha` | 11.8.0 | MIT | dev | [npm](https://www.npmjs.com/package/mocha) |
| `modern-tar` | 0.7.7 | MIT | dev | [npm](https://www.npmjs.com/package/modern-tar) |
| `mount-point` | 3.0.0 | MIT | production | [npm](https://www.npmjs.com/package/mount-point) |
| `move-file` | 2.1.0 | MIT | production | [npm](https://www.npmjs.com/package/move-file) |
| `ms` | 2.0.0 | MIT | production | [npm](https://www.npmjs.com/package/ms) |
| `ms` | 2.0.0 | MIT | production | [npm](https://www.npmjs.com/package/ms) |
| `ms` | 2.0.0 | MIT | production | [npm](https://www.npmjs.com/package/ms) |
| `ms` | 2.0.0 | MIT | production | [npm](https://www.npmjs.com/package/ms) |
| `ms` | 2.1.3 | MIT | production | [npm](https://www.npmjs.com/package/ms) |
| `msgpackr` | 1.12.1 | MIT | production | [npm](https://www.npmjs.com/package/msgpackr) |
| `msgpackr-extract` | 3.0.7 | MIT | production | [npm](https://www.npmjs.com/package/msgpackr-extract) |
| `multer` | 2.5.0 | MIT | production | [npm](https://www.npmjs.com/package/multer) |
| `nano` | 10.1.4 | Apache-2.0 | production | [npm](https://www.npmjs.com/package/nano) |
| `napi-build-utils` | 2.0.0 | MIT | production | [npm](https://www.npmjs.com/package/napi-build-utils) |
| `native-keymap` | 2.5.0 | MIT | production | [npm](https://www.npmjs.com/package/native-keymap) |
| `negotiator` | 0.6.5 | MIT | production | [npm](https://www.npmjs.com/package/negotiator) |
| `node-abi` | 3.104.0 | MIT | production | [npm](https://www.npmjs.com/package/node-abi) |
| `node-abi` | 4.43.0 | MIT | dev | [npm](https://www.npmjs.com/package/node-abi) |
| `node-abort-controller` | 3.1.1 | MIT | production | [npm](https://www.npmjs.com/package/node-abort-controller) |
| `node-addon-api` | 4.3.0 | MIT | production | [npm](https://www.npmjs.com/package/node-addon-api) |
| `node-addon-api` | 7.1.1 | MIT | production | [npm](https://www.npmjs.com/package/node-addon-api) |
| `node-addon-api` | 8.9.2 | MIT | production | [npm](https://www.npmjs.com/package/node-addon-api) |
| `node-api-version` | 0.2.1 | MIT | dev | [npm](https://www.npmjs.com/package/node-api-version) |
| `node-gyp` | 12.4.0 | MIT | dev | [npm](https://www.npmjs.com/package/node-gyp) |
| `node-gyp-build-optional-packages` | 5.2.2 | MIT | production | [npm](https://www.npmjs.com/package/node-gyp-build-optional-packages) |
| `node-int64` | 0.4.0 | MIT | dev | [npm](https://www.npmjs.com/package/node-int64) |
| `node-pty` | 1.2.0-beta.12 | MIT | production | [npm](https://www.npmjs.com/package/node-pty) |
| `nopt` | 9.0.0 | ISC | dev | [npm](https://www.npmjs.com/package/nopt) |
| `normalize-path` | 3.0.0 | MIT | dev | [npm](https://www.npmjs.com/package/normalize-path) |
| `normalize-url` | 6.1.0 | MIT | production | [npm](https://www.npmjs.com/package/normalize-url) |
| `npm-run-path` | 3.1.0 | MIT | production | [npm](https://www.npmjs.com/package/npm-run-path) |
| `npm-run-path` | 4.0.1 | MIT | production | [npm](https://www.npmjs.com/package/npm-run-path) |
| `object-assign` | 4.1.1 | MIT | production | [npm](https://www.npmjs.com/package/object-assign) |
| `object-inspect` | 1.14.0 | MIT | production | [npm](https://www.npmjs.com/package/object-inspect) |
| `object-keys` | 1.1.1 | MIT | production | [npm](https://www.npmjs.com/package/object-keys) |
| `object.assign` | 4.1.7 | MIT | production | [npm](https://www.npmjs.com/package/object.assign) |
| `on-finished` | 2.4.2 | MIT | production | [npm](https://www.npmjs.com/package/on-finished) |
| `once` | 1.4.0 | ISC | production | [npm](https://www.npmjs.com/package/once) |
| `onetime` | 5.1.2 | MIT | production | [npm](https://www.npmjs.com/package/onetime) |
| `open` | 7.4.2 | MIT | dev | [npm](https://www.npmjs.com/package/open) |
| `opener` | 1.5.2 | (WTFPL OR MIT) | dev | [npm](https://www.npmjs.com/package/opener) |
| `opfs-worker` | 1.3.1 | MIT | production | [npm](https://www.npmjs.com/package/opfs-worker) |
| `os-homedir` | 1.0.2 | MIT | production | [npm](https://www.npmjs.com/package/os-homedir) |
| `own-keys` | 1.0.2 | MIT | production | [npm](https://www.npmjs.com/package/own-keys) |
| `p-cancelable` | 2.1.1 | MIT | production | [npm](https://www.npmjs.com/package/p-cancelable) |
| `p-debounce` | 2.1.0 | MIT | production | [npm](https://www.npmjs.com/package/p-debounce) |
| `p-finally` | 2.0.1 | MIT | production | [npm](https://www.npmjs.com/package/p-finally) |
| `p-limit` | 2.3.0 | MIT | production | [npm](https://www.npmjs.com/package/p-limit) |
| `p-limit` | 2.3.0 | MIT | dev | [npm](https://www.npmjs.com/package/p-limit) |
| `p-limit` | 3.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/p-limit) |
| `p-locate` | 3.0.0 | MIT | production | [npm](https://www.npmjs.com/package/p-locate) |
| `p-locate` | 4.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/p-locate) |
| `p-locate` | 5.0.0 | MIT | dev | [npm](https://www.npmjs.com/package/p-locate) |
| `p-map` | 4.0.0 | MIT | production | [npm](https://www.npmjs.com/package/p-map) |
| `p-try` | 2.2.0 | MIT | production | [npm](https://www.npmjs.com/package/p-try) |
| `package-json-from-dist` | 1.0.1 | BlueOak-1.0.0 | production | [npm](https://www.npmjs.com/package/package-json-from-dist) |
| `parseurl` | 1.3.3 | MIT | production | [npm](https://www.npmjs.com/package/parseurl) |
| `patch-package` | 8.0.1 | MIT | dev | [npm](https://www.npmjs.com/package/patch-package) |
| `path-exists` | 3.0.0 | MIT | production | [npm](https://www.npmjs.com/package/path-exists) |
| `path-exists` | 4.0.0 | MIT | production | [npm](https://www.npmjs.com/package/path-exists) |
| `path-is-absolute` | 1.0.1 | MIT | production | [npm](https://www.npmjs.com/package/path-is-absolute) |
| `path-key` | 3.1.1 | MIT | production | [npm](https://www.npmjs.com/package/path-key) |
| `path-root` | 0.1.1 | MIT | production | [npm](https://www.npmjs.com/package/path-root) |
| `path-root-regex` | 0.1.2 | MIT | production | [npm](https://www.npmjs.com/package/path-root-regex) |
| `path-scurry` | 1.11.1 | BlueOak-1.0.0 | production | [npm](https://www.npmjs.com/package/path-scurry) |
| `path-to-regexp` | 0.1.13 | MIT | production | [npm](https://www.npmjs.com/package/path-to-regexp) |
| `path-type` | 3.0.0 | MIT | production | [npm](https://www.npmjs.com/package/path-type) |
| `path-type` | 4.0.0 | MIT | dev | [npm](https://www.npmjs.com/package/path-type) |
| `pathe` | 2.0.3 | MIT | dev | [npm](https://www.npmjs.com/package/pathe) |
| `pathval` | 1.1.1 | MIT | dev | [npm](https://www.npmjs.com/package/pathval) |
| `pe-library` | 0.4.1 | MIT | dev | [npm](https://www.npmjs.com/package/pe-library) |
| `pend` | 1.2.0 | MIT | production | [npm](https://www.npmjs.com/package/pend) |
| `perfect-scrollbar` | 1.5.5 | MIT | production | [npm](https://www.npmjs.com/package/perfect-scrollbar) |
| `picocolors` | 1.1.1 | ISC | dev | [npm](https://www.npmjs.com/package/picocolors) |
| `picomatch` | 2.3.2 | MIT | dev | [npm](https://www.npmjs.com/package/picomatch) |
| `picomatch` | 2.3.2 | MIT | dev | [npm](https://www.npmjs.com/package/picomatch) |
| `picomatch` | 2.3.2 | MIT | dev | [npm](https://www.npmjs.com/package/picomatch) |
| `picomatch` | 4.0.7 | MIT | production | [npm](https://www.npmjs.com/package/picomatch) |
| `pify` | 2.3.0 | MIT | production | [npm](https://www.npmjs.com/package/pify) |
| `pify` | 3.0.0 | MIT | production | [npm](https://www.npmjs.com/package/pify) |
| `pinkie` | 2.0.4 | MIT | production | [npm](https://www.npmjs.com/package/pinkie) |
| `pinkie-promise` | 2.0.1 | MIT | production | [npm](https://www.npmjs.com/package/pinkie-promise) |
| `pkg-types` | 1.3.1 | MIT | dev | [npm](https://www.npmjs.com/package/pkg-types) |
| `pkg-types` | 2.4.0 | MIT | dev | [npm](https://www.npmjs.com/package/pkg-types) |
| `pkg-up` | 3.1.0 | MIT | production | [npm](https://www.npmjs.com/package/pkg-up) |
| `pkijs` | 3.4.3 | BSD-3-Clause | dev | [npm](https://www.npmjs.com/package/pkijs) |
| `playwright-core` | 1.66.0 | Apache-2.0 | dev | [npm](https://www.npmjs.com/package/playwright-core) |
| `plist` | 3.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/plist) |
| `portfinder` | 1.0.38 | MIT | dev | [npm](https://www.npmjs.com/package/portfinder) |
| `possible-typed-array-names` | 1.1.0 | MIT | production | [npm](https://www.npmjs.com/package/possible-typed-array-names) |
| `postject` | 1.0.0-alpha.6 | MIT | dev | [npm](https://www.npmjs.com/package/postject) |
| `prebuild-install` | 7.1.3 | MIT | production | [npm](https://www.npmjs.com/package/prebuild-install) |
| `proc-log` | 6.1.0 | ISC | dev | [npm](https://www.npmjs.com/package/proc-log) |
| `process-nextick-args` | 2.0.1 | MIT | production | [npm](https://www.npmjs.com/package/process-nextick-args) |
| `progress` | 2.0.3 | MIT | production | [npm](https://www.npmjs.com/package/progress) |
| `promise-retry` | 2.0.1 | MIT | dev | [npm](https://www.npmjs.com/package/promise-retry) |
| `prop-types` | 15.8.1 | MIT | production | [npm](https://www.npmjs.com/package/prop-types) |
| `proper-lockfile` | 4.1.2 | MIT | dev | [npm](https://www.npmjs.com/package/proper-lockfile) |
| `proxy-addr` | 2.0.8 | MIT | production | [npm](https://www.npmjs.com/package/proxy-addr) |
| `pump` | 3.0.4 | MIT | production | [npm](https://www.npmjs.com/package/pump) |
| `punycode` | 2.3.1 | MIT | production | [npm](https://www.npmjs.com/package/punycode) |
| `punycode.js` | 2.3.1 | MIT | production | [npm](https://www.npmjs.com/package/punycode.js) |
| `puppeteer` | 25.1.0 | Apache-2.0 | dev | [npm](https://www.npmjs.com/package/puppeteer) |
| `puppeteer-core` | 25.1.0 | Apache-2.0 | dev | [npm](https://www.npmjs.com/package/puppeteer-core) |
| `puppeteer-to-istanbul` | 1.4.0 | ISC | dev | [npm](https://www.npmjs.com/package/puppeteer-to-istanbul) |
| `pvtsutils` | 1.3.6 | MIT | dev | [npm](https://www.npmjs.com/package/pvtsutils) |
| `pvutils` | 1.2.0 | MIT | dev | [npm](https://www.npmjs.com/package/pvutils) |
| `qs` | 6.16.3 | BSD-3-Clause | production | [npm](https://www.npmjs.com/package/qs) |
| `quansync` | 0.2.11 | MIT | dev | [npm](https://www.npmjs.com/package/quansync) |
| `queue-microtask` | 1.2.3 | MIT | dev | [npm](https://www.npmjs.com/package/queue-microtask) |
| `quick-lru` | 5.1.1 | MIT | production | [npm](https://www.npmjs.com/package/quick-lru) |
| `randombytes` | 2.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/randombytes) |
| `range-parser` | 1.2.1 | MIT | production | [npm](https://www.npmjs.com/package/range-parser) |
| `raw-body` | 2.5.3 | MIT | production | [npm](https://www.npmjs.com/package/raw-body) |
| `rc` | 1.2.8 | (BSD-2-Clause OR MIT OR Apache-2.0) | production | [npm](https://www.npmjs.com/package/rc) |
| `react` | 19.3.1 | MIT | production | [npm](https://www.npmjs.com/package/react) |
| `react-dom` | 19.3.1 | MIT | production | [npm](https://www.npmjs.com/package/react-dom) |
| `react-is` | 16.13.1 | MIT | production | [npm](https://www.npmjs.com/package/react-is) |
| `react-tooltip` | 4.5.1 | MIT | production | [npm](https://www.npmjs.com/package/react-tooltip) |
| `react-virtuoso` | 2.19.1 | MIT | production | [npm](https://www.npmjs.com/package/react-virtuoso) |
| `read-binary-file-arch` | 1.0.6 | MIT | dev | [npm](https://www.npmjs.com/package/read-binary-file-arch) |
| `readable-stream` | 2.3.8 | MIT | production | [npm](https://www.npmjs.com/package/readable-stream) |
| `readable-stream` | 3.6.2 | MIT | production | [npm](https://www.npmjs.com/package/readable-stream) |
| `readable-stream` | 3.6.2 | MIT | production | [npm](https://www.npmjs.com/package/readable-stream) |
| `readdirp` | 3.6.0 | MIT | dev | [npm](https://www.npmjs.com/package/readdirp) |
| `readdirp` | 4.1.2 | MIT | dev | [npm](https://www.npmjs.com/package/readdirp) |
| `reflect-metadata` | 0.2.2 | Apache-2.0 | production | [npm](https://www.npmjs.com/package/reflect-metadata) |
| `reflect.getprototypeof` | 1.0.10 | MIT | production | [npm](https://www.npmjs.com/package/reflect.getprototypeof) |
| `regexp.prototype.flags` | 1.5.4 | MIT | production | [npm](https://www.npmjs.com/package/regexp.prototype.flags) |
| `require-directory` | 2.1.1 | MIT | production | [npm](https://www.npmjs.com/package/require-directory) |
| `require-from-string` | 2.0.2 | MIT | production | [npm](https://www.npmjs.com/package/require-from-string) |
| `require-main-filename` | 2.0.0 | ISC | dev | [npm](https://www.npmjs.com/package/require-main-filename) |
| `requires-port` | 1.0.0 | MIT | dev | [npm](https://www.npmjs.com/package/requires-port) |
| `resedit` | 1.7.2 | MIT | dev | [npm](https://www.npmjs.com/package/resedit) |
| `resolve-alpn` | 1.2.1 | MIT | production | [npm](https://www.npmjs.com/package/resolve-alpn) |
| `resolve-package-path` | 4.0.3 | MIT | production | [npm](https://www.npmjs.com/package/resolve-package-path) |
| `resolve.exports` | 2.0.4 | MIT | dev | [npm](https://www.npmjs.com/package/resolve.exports) |
| `responselike` | 2.0.1 | MIT | production | [npm](https://www.npmjs.com/package/responselike) |
| `restore-cursor` | 3.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/restore-cursor) |
| `retry` | 0.12.0 | MIT | dev | [npm](https://www.npmjs.com/package/retry) |
| `reusify` | 1.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/reusify) |
| `rimraf` | 2.6.3 | ISC | dev | [npm](https://www.npmjs.com/package/rimraf) |
| `rimraf` | 2.7.1 | ISC | production | [npm](https://www.npmjs.com/package/rimraf) |
| `rimraf` | 5.0.10 | ISC | production | [npm](https://www.npmjs.com/package/rimraf) |
| `roarr` | 2.15.4 | BSD-3-Clause | production | [npm](https://www.npmjs.com/package/roarr) |
| `route-parser` | 0.0.5 | MIT | production | [npm](https://www.npmjs.com/package/route-parser) |
| `run-parallel` | 1.2.0 | MIT | dev | [npm](https://www.npmjs.com/package/run-parallel) |
| `safe-array-concat` | 1.1.4 | MIT | production | [npm](https://www.npmjs.com/package/safe-array-concat) |
| `safe-buffer` | 5.1.2 | MIT | dev | [npm](https://www.npmjs.com/package/safe-buffer) |
| `safe-buffer` | 5.1.2 | MIT | production | [npm](https://www.npmjs.com/package/safe-buffer) |
| `safe-buffer` | 5.1.2 | MIT | production | [npm](https://www.npmjs.com/package/safe-buffer) |
| `safe-buffer` | 5.2.1 | MIT | production | [npm](https://www.npmjs.com/package/safe-buffer) |
| `safe-push-apply` | 1.0.0 | MIT | production | [npm](https://www.npmjs.com/package/safe-push-apply) |
| `safe-regex-test` | 1.1.0 | MIT | production | [npm](https://www.npmjs.com/package/safe-regex-test) |
| `safer-buffer` | 2.1.2 | MIT | production | [npm](https://www.npmjs.com/package/safer-buffer) |
| `sanitize-filename` | 1.6.5 | WTFPL OR ISC | dev | [npm](https://www.npmjs.com/package/sanitize-filename) |
| `sax` | 1.6.1 | BlueOak-1.0.0 | dev | [npm](https://www.npmjs.com/package/sax) |
| `scheduler` | 0.28.0 | MIT | production | [npm](https://www.npmjs.com/package/scheduler) |
| `secure-compare` | 3.0.1 | MIT | dev | [npm](https://www.npmjs.com/package/secure-compare) |
| `semver` | 5.7.3 | ISC | dev | [npm](https://www.npmjs.com/package/semver) |
| `semver` | 6.3.2 | ISC | production | [npm](https://www.npmjs.com/package/semver) |
| `semver` | 6.3.2 | ISC | dev | [npm](https://www.npmjs.com/package/semver) |
| `semver` | 6.3.2 | ISC | production | [npm](https://www.npmjs.com/package/semver) |
| `semver` | 7.7.4 | ISC | dev | [npm](https://www.npmjs.com/package/semver) |
| `semver` | 7.8.6 | ISC | production | [npm](https://www.npmjs.com/package/semver) |
| `semver-compare` | 1.0.0 | MIT | production | [npm](https://www.npmjs.com/package/semver-compare) |
| `send` | 0.19.2 | MIT | production | [npm](https://www.npmjs.com/package/send) |
| `serialize-error` | 7.0.1 | MIT | production | [npm](https://www.npmjs.com/package/serialize-error) |
| `serialize-javascript` | 6.0.2 | BSD-3-Clause | dev | [npm](https://www.npmjs.com/package/serialize-javascript) |
| `serve-static` | 1.16.3 | MIT | production | [npm](https://www.npmjs.com/package/serve-static) |
| `set-blocking` | 2.0.0 | ISC | dev | [npm](https://www.npmjs.com/package/set-blocking) |
| `set-function-length` | 1.2.2 | MIT | production | [npm](https://www.npmjs.com/package/set-function-length) |
| `set-function-name` | 2.0.2 | MIT | production | [npm](https://www.npmjs.com/package/set-function-name) |
| `set-proto` | 1.0.0 | MIT | production | [npm](https://www.npmjs.com/package/set-proto) |
| `setimmediate` | 1.0.5 | MIT | production | [npm](https://www.npmjs.com/package/setimmediate) |
| `setprototypeof` | 1.2.0 | ISC | production | [npm](https://www.npmjs.com/package/setprototypeof) |
| `shebang-command` | 2.0.0 | MIT | production | [npm](https://www.npmjs.com/package/shebang-command) |
| `shebang-regex` | 3.0.0 | MIT | production | [npm](https://www.npmjs.com/package/shebang-regex) |
| `shell-env` | 4.0.3 | MIT | production | [npm](https://www.npmjs.com/package/shell-env) |
| `shell-path` | 3.1.0 | MIT | production | [npm](https://www.npmjs.com/package/shell-path) |
| `side-channel` | 1.1.1 | MIT | production | [npm](https://www.npmjs.com/package/side-channel) |
| `side-channel-list` | 1.0.1 | MIT | production | [npm](https://www.npmjs.com/package/side-channel-list) |
| `side-channel-map` | 1.0.1 | MIT | production | [npm](https://www.npmjs.com/package/side-channel-map) |
| `side-channel-weakmap` | 1.0.2 | MIT | production | [npm](https://www.npmjs.com/package/side-channel-weakmap) |
| `signal-exit` | 3.0.7 | ISC | production | [npm](https://www.npmjs.com/package/signal-exit) |
| `signal-exit` | 4.1.0 | ISC | production | [npm](https://www.npmjs.com/package/signal-exit) |
| `simple-concat` | 1.0.1 | MIT | production | [npm](https://www.npmjs.com/package/simple-concat) |
| `simple-get` | 4.0.1 | MIT | production | [npm](https://www.npmjs.com/package/simple-get) |
| `simple-update-notifier` | 2.0.0 | MIT | dev | [npm](https://www.npmjs.com/package/simple-update-notifier) |
| `slash` | 1.0.0 | MIT | production | [npm](https://www.npmjs.com/package/slash) |
| `slash` | 2.0.0 | MIT | dev | [npm](https://www.npmjs.com/package/slash) |
| `slash` | 3.0.0 | MIT | dev | [npm](https://www.npmjs.com/package/slash) |
| `slice-ansi` | 4.0.0 | MIT | dev | [npm](https://www.npmjs.com/package/slice-ansi) |
| `socket.io` | 4.8.4 | MIT | production | [npm](https://www.npmjs.com/package/socket.io) |
| `socket.io-adapter` | 2.5.9 | MIT | production | [npm](https://www.npmjs.com/package/socket.io-adapter) |
| `socket.io-client` | 4.8.4 | MIT | production | [npm](https://www.npmjs.com/package/socket.io-client) |
| `socket.io-parser` | 4.2.7 | MIT | production | [npm](https://www.npmjs.com/package/socket.io-parser) |
| `sort-keys` | 2.0.0 | MIT | production | [npm](https://www.npmjs.com/package/sort-keys) |
| `source-map` | 0.6.1 | BSD-3-Clause | dev | [npm](https://www.npmjs.com/package/source-map) |
| `source-map-support` | 0.5.21 | MIT | dev | [npm](https://www.npmjs.com/package/source-map-support) |
| `sprintf-js` | 1.1.3 | BSD-3-Clause | production | [npm](https://www.npmjs.com/package/sprintf-js) |
| `stat-mode` | 1.0.0 | MIT | production | [npm](https://www.npmjs.com/package/stat-mode) |
| `statuses` | 2.0.2 | MIT | production | [npm](https://www.npmjs.com/package/statuses) |
| `stop-iteration-iterator` | 1.1.0 | MIT | production | [npm](https://www.npmjs.com/package/stop-iteration-iterator) |
| `streamsearch` | 1.1.0 | MIT | production | [npm](https://www.npmjs.com/package/streamsearch) |
| `streamx` | 2.28.1 | MIT | production | [npm](https://www.npmjs.com/package/streamx) |
| `string_decoder` | 1.1.1 | MIT | production | [npm](https://www.npmjs.com/package/string_decoder) |
| `string-argv` | 0.1.2 | MIT | production | [npm](https://www.npmjs.com/package/string-argv) |
| `string-width` | 4.2.3 | MIT | production | [npm](https://www.npmjs.com/package/string-width) |
| `string-width` | 5.1.2 | MIT | production | [npm](https://www.npmjs.com/package/string-width) |
| `string-width-cjs` | 4.2.3 | MIT | production | [npm](https://www.npmjs.com/package/string-width-cjs) |
| `string.prototype.trim` | 1.2.11 | MIT | production | [npm](https://www.npmjs.com/package/string.prototype.trim) |
| `string.prototype.trimend` | 1.0.10 | MIT | production | [npm](https://www.npmjs.com/package/string.prototype.trimend) |
| `string.prototype.trimstart` | 1.0.8 | MIT | production | [npm](https://www.npmjs.com/package/string.prototype.trimstart) |
| `strip-ansi` | 6.0.1 | MIT | production | [npm](https://www.npmjs.com/package/strip-ansi) |
| `strip-ansi` | 6.0.1 | MIT | dev | [npm](https://www.npmjs.com/package/strip-ansi) |
| `strip-ansi` | 6.0.1 | MIT | production | [npm](https://www.npmjs.com/package/strip-ansi) |
| `strip-ansi` | 6.0.1 | MIT | production | [npm](https://www.npmjs.com/package/strip-ansi) |
| `strip-ansi` | 6.0.1 | MIT | production | [npm](https://www.npmjs.com/package/strip-ansi) |
| `strip-ansi` | 6.0.1 | MIT | dev | [npm](https://www.npmjs.com/package/strip-ansi) |
| `strip-ansi` | 7.2.0 | MIT | production | [npm](https://www.npmjs.com/package/strip-ansi) |
| `strip-ansi-cjs` | 6.0.1 | MIT | production | [npm](https://www.npmjs.com/package/strip-ansi-cjs) |
| `strip-final-newline` | 2.0.0 | MIT | production | [npm](https://www.npmjs.com/package/strip-final-newline) |
| `strip-json-comments` | 2.0.1 | MIT | production | [npm](https://www.npmjs.com/package/strip-json-comments) |
| `strip-json-comments` | 3.1.1 | MIT | dev | [npm](https://www.npmjs.com/package/strip-json-comments) |
| `sumchecker` | 3.0.1 | Apache-2.0 | production | [npm](https://www.npmjs.com/package/sumchecker) |
| `supports-color` | 7.2.0 | MIT | dev | [npm](https://www.npmjs.com/package/supports-color) |
| `supports-color` | 8.1.1 | MIT | dev | [npm](https://www.npmjs.com/package/supports-color) |
| `tar` | 7.5.24 | BlueOak-1.0.0 | dev | [npm](https://www.npmjs.com/package/tar) |
| `tar-fs` | 2.1.6 | MIT | production | [npm](https://www.npmjs.com/package/tar-fs) |
| `tar-fs` | 3.1.4 | MIT | production | [npm](https://www.npmjs.com/package/tar-fs) |
| `tar-stream` | 2.2.0 | MIT | production | [npm](https://www.npmjs.com/package/tar-stream) |
| `tar-stream` | 3.3.0 | MIT | production | [npm](https://www.npmjs.com/package/tar-stream) |
| `teex` | 1.0.1 | MIT | production | [npm](https://www.npmjs.com/package/teex) |
| `temp` | 0.9.4 | MIT | dev | [npm](https://www.npmjs.com/package/temp) |
| `temp-file` | 3.4.0 | MIT | dev | [npm](https://www.npmjs.com/package/temp-file) |
| `text-decoder` | 1.2.7 | Apache-2.0 | production | [npm](https://www.npmjs.com/package/text-decoder) |
| `tiny-async-pool` | 1.3.0 | MIT | dev | [npm](https://www.npmjs.com/package/tiny-async-pool) |
| `tinyglobby` | 0.2.17 | MIT | dev | [npm](https://www.npmjs.com/package/tinyglobby) |
| `tmp` | 0.2.7 | MIT | dev | [npm](https://www.npmjs.com/package/tmp) |
| `tmp-promise` | 3.0.3 | MIT | dev | [npm](https://www.npmjs.com/package/tmp-promise) |
| `to-regex-range` | 5.0.1 | MIT | dev | [npm](https://www.npmjs.com/package/to-regex-range) |
| `toidentifier` | 1.0.1 | MIT | production | [npm](https://www.npmjs.com/package/toidentifier) |
| `trash` | 7.2.0 | MIT | production | [npm](https://www.npmjs.com/package/trash) |
| `traverse` | 0.3.10 | MIT | production | [npm](https://www.npmjs.com/package/traverse) |
| `truncate-utf8-bytes` | 1.0.2 | WTFPL | dev | [npm](https://www.npmjs.com/package/truncate-utf8-bytes) |
| `tslib` | 2.9.1 | 0BSD | production | [npm](https://www.npmjs.com/package/tslib) |
| `tunnel-agent` | 0.6.0 | Apache-2.0 | production | [npm](https://www.npmjs.com/package/tunnel-agent) |
| `type-detect` | 4.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/type-detect) |
| `type-fest` | 0.13.1 | (MIT OR CC0-1.0) | production | [npm](https://www.npmjs.com/package/type-fest) |
| `type-fest` | 0.21.3 | (MIT OR CC0-1.0) | dev | [npm](https://www.npmjs.com/package/type-fest) |
| `type-fest` | 2.19.0 | (MIT OR CC0-1.0) | production | [npm](https://www.npmjs.com/package/type-fest) |
| `type-is` | 1.6.18 | MIT | production | [npm](https://www.npmjs.com/package/type-is) |
| `typed-array-buffer` | 1.0.3 | MIT | production | [npm](https://www.npmjs.com/package/typed-array-buffer) |
| `typed-array-byte-length` | 1.0.3 | MIT | production | [npm](https://www.npmjs.com/package/typed-array-byte-length) |
| `typed-array-byte-offset` | 1.0.5 | MIT | production | [npm](https://www.npmjs.com/package/typed-array-byte-offset) |
| `typed-array-length` | 1.0.8 | MIT | production | [npm](https://www.npmjs.com/package/typed-array-length) |
| `typed-query-selector` | 2.12.4 | MIT | dev | [npm](https://www.npmjs.com/package/typed-query-selector) |
| `typedarray.prototype.slice` | 1.0.6 | MIT | production | [npm](https://www.npmjs.com/package/typedarray.prototype.slice) |
| `typescript` | 5.9.3 | Apache-2.0 | production | [npm](https://www.npmjs.com/package/typescript) |
| `typescript` | 6.0.3 | Apache-2.0 | dev | [npm](https://www.npmjs.com/package/typescript) |
| `uc.micro` | 2.1.0 | MIT | production | [npm](https://www.npmjs.com/package/uc.micro) |
| `ufo` | 1.6.4 | MIT | dev | [npm](https://www.npmjs.com/package/ufo) |
| `unbox-primitive` | 1.1.0 | MIT | production | [npm](https://www.npmjs.com/package/unbox-primitive) |
| `undici` | 6.29.2 | MIT | dev | [npm](https://www.npmjs.com/package/undici) |
| `undici` | 7.30.5 | MIT | production | [npm](https://www.npmjs.com/package/undici) |
| `undici-types` | 7.16.0 | MIT | production | [npm](https://www.npmjs.com/package/undici-types) |
| `union` | 0.5.0 | MIT | dev | [npm](https://www.npmjs.com/package/union) |
| `universalify` | 0.1.2 | MIT | production | [npm](https://www.npmjs.com/package/universalify) |
| `universalify` | 2.0.1 | MIT | dev | [npm](https://www.npmjs.com/package/universalify) |
| `universalify` | 2.0.1 | MIT | dev | [npm](https://www.npmjs.com/package/universalify) |
| `universalify` | 2.0.1 | MIT | dev | [npm](https://www.npmjs.com/package/universalify) |
| `universalify` | 2.0.1 | MIT | dev | [npm](https://www.npmjs.com/package/universalify) |
| `universalify` | 2.0.1 | MIT | dev | [npm](https://www.npmjs.com/package/universalify) |
| `universalify` | 2.0.1 | MIT | dev | [npm](https://www.npmjs.com/package/universalify) |
| `universalify` | 2.0.1 | MIT | dev | [npm](https://www.npmjs.com/package/universalify) |
| `universalify` | 2.0.1 | MIT | dev | [npm](https://www.npmjs.com/package/universalify) |
| `universalify` | 2.0.1 | MIT | dev | [npm](https://www.npmjs.com/package/universalify) |
| `universalify` | 2.0.1 | MIT | dev | [npm](https://www.npmjs.com/package/universalify) |
| `universalify` | 2.0.1 | MIT | dev | [npm](https://www.npmjs.com/package/universalify) |
| `universalify` | 2.0.1 | MIT | dev | [npm](https://www.npmjs.com/package/universalify) |
| `universalify` | 2.0.1 | MIT | dev | [npm](https://www.npmjs.com/package/universalify) |
| `universalify` | 2.0.1 | MIT | dev | [npm](https://www.npmjs.com/package/universalify) |
| `universalify` | 2.0.1 | MIT | dev | [npm](https://www.npmjs.com/package/universalify) |
| `unpipe` | 1.0.0 | MIT | production | [npm](https://www.npmjs.com/package/unpipe) |
| `unzipper` | 0.12.5 | MIT | dev | [npm](https://www.npmjs.com/package/unzipper) |
| `unzipper` | 0.9.15 | MIT | production | [npm](https://www.npmjs.com/package/unzipper) |
| `uri-js` | 4.4.1 | BSD-2-Clause | production | [npm](https://www.npmjs.com/package/uri-js) |
| `url-join` | 4.0.1 | MIT | dev | [npm](https://www.npmjs.com/package/url-join) |
| `user-home` | 2.0.0 | MIT | production | [npm](https://www.npmjs.com/package/user-home) |
| `utf8-byte-length` | 1.0.5 | (WTFPL OR MIT) | dev | [npm](https://www.npmjs.com/package/utf8-byte-length) |
| `util-deprecate` | 1.0.2 | MIT | production | [npm](https://www.npmjs.com/package/util-deprecate) |
| `utils-merge` | 1.0.1 | MIT | production | [npm](https://www.npmjs.com/package/utils-merge) |
| `uuid` | 11.1.1 | MIT | production | [npm](https://www.npmjs.com/package/uuid) |
| `uuid` | 7.0.3 | MIT | production | [npm](https://www.npmjs.com/package/uuid) |
| `uuid` | 8.3.2 | MIT | production | [npm](https://www.npmjs.com/package/uuid) |
| `v8-to-istanbul` | 1.2.1 | ISC | dev | [npm](https://www.npmjs.com/package/v8-to-istanbul) |
| `valid-filename` | 2.0.1 | MIT | production | [npm](https://www.npmjs.com/package/valid-filename) |
| `vary` | 1.1.2 | MIT | production | [npm](https://www.npmjs.com/package/vary) |
| `vscode-jsonrpc` | 8.2.0 | MIT | production | [npm](https://www.npmjs.com/package/vscode-jsonrpc) |
| `vscode-languageserver-protocol` | 3.17.5 | MIT | production | [npm](https://www.npmjs.com/package/vscode-languageserver-protocol) |
| `vscode-languageserver-textdocument` | 1.0.16 | MIT | production | [npm](https://www.npmjs.com/package/vscode-languageserver-textdocument) |
| `vscode-languageserver-types` | 3.17.5 | MIT | production | [npm](https://www.npmjs.com/package/vscode-languageserver-types) |
| `vscode-oniguruma` | 2.0.1 | MIT | production | [npm](https://www.npmjs.com/package/vscode-oniguruma) |
| `vscode-textmate` | 9.4.1 | MIT | production | [npm](https://www.npmjs.com/package/vscode-textmate) |
| `vscode-uri` | 3.0.8 | MIT | production | [npm](https://www.npmjs.com/package/vscode-uri) |
| `webcrypto-core` | 1.9.2 | MIT | dev | [npm](https://www.npmjs.com/package/webcrypto-core) |
| `webdriver-bidi-protocol` | 0.4.2 | Apache-2.0 | dev | [npm](https://www.npmjs.com/package/webdriver-bidi-protocol) |
| `whatwg-encoding` | 2.0.0 | MIT | dev | [npm](https://www.npmjs.com/package/whatwg-encoding) |
| `which` | 2.0.2 | ISC | production | [npm](https://www.npmjs.com/package/which) |
| `which` | 5.0.0 | ISC | dev | [npm](https://www.npmjs.com/package/which) |
| `which` | 6.0.1 | ISC | dev | [npm](https://www.npmjs.com/package/which) |
| `which-boxed-primitive` | 1.1.1 | MIT | production | [npm](https://www.npmjs.com/package/which-boxed-primitive) |
| `which-builtin-type` | 1.2.1 | MIT | production | [npm](https://www.npmjs.com/package/which-builtin-type) |
| `which-collection` | 1.0.2 | MIT | production | [npm](https://www.npmjs.com/package/which-collection) |
| `which-module` | 2.0.1 | ISC | dev | [npm](https://www.npmjs.com/package/which-module) |
| `which-typed-array` | 1.1.24 | MIT | production | [npm](https://www.npmjs.com/package/which-typed-array) |
| `workerpool` | 9.3.4 | Apache-2.0 | dev | [npm](https://www.npmjs.com/package/workerpool) |
| `wrap-ansi` | 6.2.0 | MIT | dev | [npm](https://www.npmjs.com/package/wrap-ansi) |
| `wrap-ansi` | 7.0.0 | MIT | production | [npm](https://www.npmjs.com/package/wrap-ansi) |
| `wrap-ansi` | 8.1.0 | MIT | production | [npm](https://www.npmjs.com/package/wrap-ansi) |
| `wrap-ansi-cjs` | 7.0.0 | MIT | production | [npm](https://www.npmjs.com/package/wrap-ansi-cjs) |
| `wrappy` | 1.0.2 | ISC | production | [npm](https://www.npmjs.com/package/wrappy) |
| `write-file-atomic` | 2.4.3 | ISC | production | [npm](https://www.npmjs.com/package/write-file-atomic) |
| `write-json-file` | 2.3.0 | MIT | production | [npm](https://www.npmjs.com/package/write-json-file) |
| `ws` | 8.23.2 | MIT | production | [npm](https://www.npmjs.com/package/ws) |
| `xdg-basedir` | 4.0.0 | MIT | production | [npm](https://www.npmjs.com/package/xdg-basedir) |
| `xdg-trashdir` | 3.1.0 | MIT | production | [npm](https://www.npmjs.com/package/xdg-trashdir) |
| `xmlbuilder` | 15.1.1 | MIT | dev | [npm](https://www.npmjs.com/package/xmlbuilder) |
| `xmlhttprequest-ssl` | 2.1.3 | MIT | production | [npm](https://www.npmjs.com/package/xmlhttprequest-ssl) |
| `xterm` | 5.3.0 | MIT | production | [npm](https://www.npmjs.com/package/xterm) |
| `xterm-addon-fit` | 0.8.0 | MIT | production | [npm](https://www.npmjs.com/package/xterm-addon-fit) |
| `xterm-addon-search` | 0.13.0 | MIT | production | [npm](https://www.npmjs.com/package/xterm-addon-search) |
| `xterm-addon-webgl` | 0.16.0 | MIT | production | [npm](https://www.npmjs.com/package/xterm-addon-webgl) |
| `y18n` | 4.0.3 | ISC | dev | [npm](https://www.npmjs.com/package/y18n) |
| `y18n` | 5.0.8 | ISC | production | [npm](https://www.npmjs.com/package/y18n) |
| `yallist` | 4.0.0 | ISC | dev | [npm](https://www.npmjs.com/package/yallist) |
| `yallist` | 5.0.0 | BlueOak-1.0.0 | dev | [npm](https://www.npmjs.com/package/yallist) |
| `yaml` | 2.9.1 | ISC | dev | [npm](https://www.npmjs.com/package/yaml) |
| `yargs` | 15.4.1 | MIT | dev | [npm](https://www.npmjs.com/package/yargs) |
| `yargs` | 17.7.3 | MIT | production | [npm](https://www.npmjs.com/package/yargs) |
| `yargs-parser` | 18.1.3 | ISC | dev | [npm](https://www.npmjs.com/package/yargs-parser) |
| `yargs-parser` | 21.1.1 | ISC | production | [npm](https://www.npmjs.com/package/yargs-parser) |
| `yargs-unparser` | 2.0.0 | MIT | dev | [npm](https://www.npmjs.com/package/yargs-unparser) |
| `yauzl` | 3.4.0 | MIT | production | [npm](https://www.npmjs.com/package/yauzl) |
| `yocto-queue` | 0.1.0 | MIT | dev | [npm](https://www.npmjs.com/package/yocto-queue) |
| `zod` | 3.25.76 | MIT | dev | [npm](https://www.npmjs.com/package/zod) |

