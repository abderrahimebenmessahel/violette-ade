# Violette ADE Workspace Dependency and License Inventory

This inventory covers the resolved dependency closure of the root npm workspace
(`package.json`, `packages/*`, `tests`), resolved from the root
`package-lock.json` and verified against the installed root `node_modules` on
Windows (Node 22.24.0 / npm 10.9.9). It is the development/test closure for the
runtime packages and the MCP adapter; the packaged desktop runtime closure is in
`ADE_DEPENDENCY_LICENSE_INVENTORY.md`.

- **Installed package entries in the lockfile:** 117
- **All workspace packages** are MIT-licensed project code (`@violette/*`).
- **Runtime third-party dependency of the workspace packages:** `@modelcontextprotocol/sdk` (MIT, used by `@violette/mcp-adapter`); its complete runtime closure is listed in `packages/mcp-adapter/DEPENDENCY_LICENSE_INVENTORY.md`.
- **Other entries** are development/test/build tooling (for example TypeScript, esbuild, Ajv, Playwright Core, `@types/*`).

## License summary

| License expression | Packages |
|---|---:|
| MIT | 105 |
| ISC | 7 |
| Apache-2.0 | 2 |
| BSD-3-Clause | 2 |
| BSD-2-Clause | 1 |

## Full dependency closure

| Package | Version | License | Scope | Link |
|---|---:|---|---|---|
| `@esbuild/win32-x64` | 0.28.2 | MIT | dev | [npm](https://www.npmjs.com/package/@esbuild/win32-x64) |
| `@hono/node-server` | 2.1.13 | MIT | production | [npm](https://www.npmjs.com/package/@hono/node-server) |
| `@modelcontextprotocol/sdk` | 1.32.3 | MIT | production | [npm](https://www.npmjs.com/package/@modelcontextprotocol/sdk) |
| `@types/node` | 24.19.5 | MIT | dev | [npm](https://www.npmjs.com/package/@types/node) |
| `@violette/automation-api` | 0.1.0 | MIT | production | [npm](https://www.npmjs.com/package/@violette/automation-api) |
| `@violette/blob-store` | 2.0.0 | MIT | production | [npm](https://www.npmjs.com/package/@violette/blob-store) |
| `@violette/canon` | 2.0.0 | MIT | production | [npm](https://www.npmjs.com/package/@violette/canon) |
| `@violette/client-sdk` | 0.1.0 | MIT | production | [npm](https://www.npmjs.com/package/@violette/client-sdk) |
| `@violette/compile` | 2.0.0 | MIT | production | [npm](https://www.npmjs.com/package/@violette/compile) |
| `@violette/conformance` | 2.0.0 | MIT | production | [npm](https://www.npmjs.com/package/@violette/conformance) |
| `@violette/conformance-adversarial` | 2.0.0 | MIT | production | [npm](https://www.npmjs.com/package/@violette/conformance-adversarial) |
| `@violette/contracts` | 2.0.0 | MIT | production | [npm](https://www.npmjs.com/package/@violette/contracts) |
| `@violette/execution` | 0.1.0 | MIT | production | [npm](https://www.npmjs.com/package/@violette/execution) |
| `@violette/mcp-adapter` | 0.2.0 | MIT | production | [npm](https://www.npmjs.com/package/@violette/mcp-adapter) |
| `@violette/review` | 0.1.0 | MIT | production | [npm](https://www.npmjs.com/package/@violette/review) |
| `@violette/runtime-core` | 0.1.0 | MIT | production | [npm](https://www.npmjs.com/package/@violette/runtime-core) |
| `@violette/runtime-host` | 0.1.0 | MIT | production | [npm](https://www.npmjs.com/package/@violette/runtime-host) |
| `@violette/skeleton-composition` | 0.1.0 | MIT | production | [npm](https://www.npmjs.com/package/@violette/skeleton-composition) |
| `@violette/verification` | 0.1.0 | MIT | production | [npm](https://www.npmjs.com/package/@violette/verification) |
| `@violette/verification-tests` | 0.1.0 | MIT | production | [npm](https://www.npmjs.com/package/@violette/verification-tests) |
| `accepts` | 2.0.0 | MIT | production | [npm](https://www.npmjs.com/package/accepts) |
| `ajv` | 8.17.1 | MIT | production | [npm](https://www.npmjs.com/package/ajv) |
| `ajv-formats` | 3.0.1 | MIT | production | [npm](https://www.npmjs.com/package/ajv-formats) |
| `body-parser` | 2.4.0 | MIT | production | [npm](https://www.npmjs.com/package/body-parser) |
| `bytes` | 3.1.2 | MIT | production | [npm](https://www.npmjs.com/package/bytes) |
| `call-bind-apply-helpers` | 1.0.2 | MIT | production | [npm](https://www.npmjs.com/package/call-bind-apply-helpers) |
| `call-bound` | 1.0.4 | MIT | production | [npm](https://www.npmjs.com/package/call-bound) |
| `content-disposition` | 2.0.1 | MIT | production | [npm](https://www.npmjs.com/package/content-disposition) |
| `content-type` | 1.0.5 | MIT | production | [npm](https://www.npmjs.com/package/content-type) |
| `content-type` | 2.1.0 | MIT | production | [npm](https://www.npmjs.com/package/content-type) |
| `content-type` | 2.1.0 | MIT | production | [npm](https://www.npmjs.com/package/content-type) |
| `content-type` | 2.1.0 | MIT | production | [npm](https://www.npmjs.com/package/content-type) |
| `content-type` | 2.1.0 | MIT | production | [npm](https://www.npmjs.com/package/content-type) |
| `cookie` | 0.7.2 | MIT | production | [npm](https://www.npmjs.com/package/cookie) |
| `cookie-signature` | 1.2.2 | MIT | production | [npm](https://www.npmjs.com/package/cookie-signature) |
| `cors` | 2.8.6 | MIT | production | [npm](https://www.npmjs.com/package/cors) |
| `cross-spawn` | 7.1.2 | MIT | production | [npm](https://www.npmjs.com/package/cross-spawn) |
| `debug` | 4.4.3 | MIT | production | [npm](https://www.npmjs.com/package/debug) |
| `depd` | 2.0.0 | MIT | production | [npm](https://www.npmjs.com/package/depd) |
| `dunder-proto` | 1.0.1 | MIT | production | [npm](https://www.npmjs.com/package/dunder-proto) |
| `ee-first` | 1.1.1 | MIT | production | [npm](https://www.npmjs.com/package/ee-first) |
| `encodeurl` | 2.0.3 | MIT | production | [npm](https://www.npmjs.com/package/encodeurl) |
| `es-define-property` | 1.0.1 | MIT | production | [npm](https://www.npmjs.com/package/es-define-property) |
| `es-errors` | 1.3.0 | MIT | production | [npm](https://www.npmjs.com/package/es-errors) |
| `es-object-atoms` | 1.1.2 | MIT | production | [npm](https://www.npmjs.com/package/es-object-atoms) |
| `esbuild` | 0.28.2 | MIT | dev | [npm](https://www.npmjs.com/package/esbuild) |
| `escape-html` | 1.0.3 | MIT | production | [npm](https://www.npmjs.com/package/escape-html) |
| `etag` | 1.8.1 | MIT | production | [npm](https://www.npmjs.com/package/etag) |
| `eventsource` | 3.0.7 | MIT | production | [npm](https://www.npmjs.com/package/eventsource) |
| `eventsource-parser` | 3.1.1 | MIT | production | [npm](https://www.npmjs.com/package/eventsource-parser) |
| `express` | 5.3.0 | MIT | production | [npm](https://www.npmjs.com/package/express) |
| `express-rate-limit` | 8.7.6 | MIT | production | [npm](https://www.npmjs.com/package/express-rate-limit) |
| `fast-deep-equal` | 3.1.3 | MIT | production | [npm](https://www.npmjs.com/package/fast-deep-equal) |
| `fast-uri` | 3.1.9 | BSD-3-Clause | production | [npm](https://www.npmjs.com/package/fast-uri) |
| `finalhandler` | 2.1.1 | MIT | production | [npm](https://www.npmjs.com/package/finalhandler) |
| `forwarded` | 0.2.0 | MIT | production | [npm](https://www.npmjs.com/package/forwarded) |
| `fresh` | 2.0.0 | MIT | production | [npm](https://www.npmjs.com/package/fresh) |
| `function-bind` | 1.1.2 | MIT | production | [npm](https://www.npmjs.com/package/function-bind) |
| `get-intrinsic` | 1.3.0 | MIT | production | [npm](https://www.npmjs.com/package/get-intrinsic) |
| `get-proto` | 1.0.1 | MIT | production | [npm](https://www.npmjs.com/package/get-proto) |
| `gopd` | 1.2.0 | MIT | production | [npm](https://www.npmjs.com/package/gopd) |
| `has-symbols` | 1.1.0 | MIT | production | [npm](https://www.npmjs.com/package/has-symbols) |
| `hasown` | 2.0.4 | MIT | production | [npm](https://www.npmjs.com/package/hasown) |
| `hono` | 4.13.27 | MIT | production | [npm](https://www.npmjs.com/package/hono) |
| `http-errors` | 2.0.1 | MIT | production | [npm](https://www.npmjs.com/package/http-errors) |
| `iconv-lite` | 0.7.3 | MIT | production | [npm](https://www.npmjs.com/package/iconv-lite) |
| `inherits` | 2.0.4 | ISC | production | [npm](https://www.npmjs.com/package/inherits) |
| `ip-address` | 10.7.7 | MIT | production | [npm](https://www.npmjs.com/package/ip-address) |
| `ipaddr.js` | 1.9.1 | MIT | production | [npm](https://www.npmjs.com/package/ipaddr.js) |
| `is-promise` | 4.0.0 | MIT | production | [npm](https://www.npmjs.com/package/is-promise) |
| `isexe` | 2.0.0 | ISC | production | [npm](https://www.npmjs.com/package/isexe) |
| `jose` | 6.3.1 | MIT | production | [npm](https://www.npmjs.com/package/jose) |
| `json-schema-traverse` | 1.0.0 | MIT | production | [npm](https://www.npmjs.com/package/json-schema-traverse) |
| `json-schema-typed` | 8.0.2 | BSD-2-Clause | production | [npm](https://www.npmjs.com/package/json-schema-typed) |
| `math-intrinsics` | 1.1.0 | MIT | production | [npm](https://www.npmjs.com/package/math-intrinsics) |
| `media-typer` | 1.1.1 | MIT | production | [npm](https://www.npmjs.com/package/media-typer) |
| `merge-descriptors` | 2.0.0 | MIT | production | [npm](https://www.npmjs.com/package/merge-descriptors) |
| `mime-db` | 1.54.0 | MIT | production | [npm](https://www.npmjs.com/package/mime-db) |
| `mime-types` | 3.0.2 | MIT | production | [npm](https://www.npmjs.com/package/mime-types) |
| `ms` | 2.1.3 | MIT | production | [npm](https://www.npmjs.com/package/ms) |
| `negotiator` | 1.1.0 | MIT | production | [npm](https://www.npmjs.com/package/negotiator) |
| `object-assign` | 4.1.1 | MIT | production | [npm](https://www.npmjs.com/package/object-assign) |
| `object-inspect` | 1.14.0 | MIT | production | [npm](https://www.npmjs.com/package/object-inspect) |
| `on-finished` | 2.4.2 | MIT | production | [npm](https://www.npmjs.com/package/on-finished) |
| `once` | 1.4.0 | ISC | production | [npm](https://www.npmjs.com/package/once) |
| `parseurl` | 1.3.3 | MIT | production | [npm](https://www.npmjs.com/package/parseurl) |
| `path-key` | 3.1.1 | MIT | production | [npm](https://www.npmjs.com/package/path-key) |
| `path-to-regexp` | 8.4.2 | MIT | production | [npm](https://www.npmjs.com/package/path-to-regexp) |
| `pkce-challenge` | 5.0.2 | MIT | production | [npm](https://www.npmjs.com/package/pkce-challenge) |
| `playwright-core` | 1.66.0 | Apache-2.0 | dev | [npm](https://www.npmjs.com/package/playwright-core) |
| `proxy-addr` | 2.0.8 | MIT | production | [npm](https://www.npmjs.com/package/proxy-addr) |
| `qs` | 6.17.2 | BSD-3-Clause | production | [npm](https://www.npmjs.com/package/qs) |
| `range-parser` | 1.3.0 | MIT | production | [npm](https://www.npmjs.com/package/range-parser) |
| `raw-body` | 3.0.2 | MIT | production | [npm](https://www.npmjs.com/package/raw-body) |
| `require-from-string` | 2.0.2 | MIT | production | [npm](https://www.npmjs.com/package/require-from-string) |
| `router` | 2.3.0 | MIT | production | [npm](https://www.npmjs.com/package/router) |
| `safer-buffer` | 2.1.2 | MIT | production | [npm](https://www.npmjs.com/package/safer-buffer) |
| `send` | 1.2.1 | MIT | production | [npm](https://www.npmjs.com/package/send) |
| `serve-static` | 2.2.1 | MIT | production | [npm](https://www.npmjs.com/package/serve-static) |
| `setprototypeof` | 1.2.0 | ISC | production | [npm](https://www.npmjs.com/package/setprototypeof) |
| `shebang-command` | 2.0.0 | MIT | production | [npm](https://www.npmjs.com/package/shebang-command) |
| `shebang-regex` | 3.0.0 | MIT | production | [npm](https://www.npmjs.com/package/shebang-regex) |
| `side-channel` | 1.1.1 | MIT | production | [npm](https://www.npmjs.com/package/side-channel) |
| `side-channel-list` | 1.0.1 | MIT | production | [npm](https://www.npmjs.com/package/side-channel-list) |
| `side-channel-map` | 1.0.1 | MIT | production | [npm](https://www.npmjs.com/package/side-channel-map) |
| `side-channel-weakmap` | 1.0.2 | MIT | production | [npm](https://www.npmjs.com/package/side-channel-weakmap) |
| `statuses` | 2.0.2 | MIT | production | [npm](https://www.npmjs.com/package/statuses) |
| `toidentifier` | 1.0.1 | MIT | production | [npm](https://www.npmjs.com/package/toidentifier) |
| `type-is` | 2.1.0 | MIT | production | [npm](https://www.npmjs.com/package/type-is) |
| `typescript` | 5.9.3 | Apache-2.0 | dev | [npm](https://www.npmjs.com/package/typescript) |
| `undici-types` | 7.24.6 | MIT | dev | [npm](https://www.npmjs.com/package/undici-types) |
| `unpipe` | 1.0.0 | MIT | production | [npm](https://www.npmjs.com/package/unpipe) |
| `vary` | 1.1.2 | MIT | production | [npm](https://www.npmjs.com/package/vary) |
| `which` | 2.0.2 | ISC | production | [npm](https://www.npmjs.com/package/which) |
| `wrappy` | 1.0.2 | ISC | production | [npm](https://www.npmjs.com/package/wrappy) |
| `zod` | 4.6.7 | MIT | production | [npm](https://www.npmjs.com/package/zod) |
| `zod-to-json-schema` | 3.25.2 | ISC | production | [npm](https://www.npmjs.com/package/zod-to-json-schema) |

