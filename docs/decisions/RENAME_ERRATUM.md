# Rename Erratum — NOVAADE to Violette ADE

- **Date:** 2026-12-23
- **Branch:** `chore/violette-public` (from `main` at `2916cf6`)
- **Change class:** rename-only identity change (pre-1.0, no compatibility promised)
- **Protocol:** pre-1.0 breaking wire-identifier rename; semantics unchanged

## 1. What changed

NOVAADE / Nova ADE / novaade was renamed to Violette ADE / Violette across the
repository, packages, executable, UI, docs, tests and evidence. This is a
rename-only change:

- Contract semantic versions are **unchanged**: contract `2.0.0`, RPC protocol
  `2.0`, Canon format `2.0.0`, and every `schemaVersion` / `contractVersion` /
  `canonVersion` constant stays exactly as frozen.
- Event/command/tool catalogs, state machines, caps and validation semantics are
  **unchanged**. Schema files differ only where project-name identifiers were
  renamed: titles (`Violette ADE ...`), `$defs/novaError` -> `$defs/violetteError`
  (and `$ref`s), and `const` proposal kind `novaade.tool-proposal` ->
  `violette.tool-proposal`.
- Wire-level identifiers renamed (breaking before 1.0): Canon frame magic
  `NOVAADE-CANON-FRAME 2` -> `VIOLETTE-CANON-FRAME 2`; proposal kind
  `novaade.tool-proposal` -> `violette.tool-proposal`; JSON-RPC method namespace
  `novaade/*` -> `violette/*`; error class names `NovaError`/`NovaErrorCode` ->
  `VioletteError`/`VioletteErrorCode` (helper `novaError` -> `violetteError`,
  `isNovaError` -> `isVioletteError`, etc.); schema `$defs/novaError` ->
  `$defs/violetteError`.
- Storage/OS surfaces renamed: Electron `productName` / executable
  `Violette ADE.exe`, appId `com.violette.ade`, state directory
  `<userData>/violette`, project-local reference path `.violette`, automation
  pipe/socket prefix `violette-automation-`, preview session partition
  `violette-preview-<hash>`, keychain service `violette.ade.provider`, IPC paths
  `/services/violette/ade` and `/services/violette/preview`, temp prefix
  `.violette-tmp-`, CLI flags `--violette-*`, query params
  `violetteTask`/`violetteTest`/`violetteTokenRefresh`, E2E globals
  `__violetteE2E` etc., CSS/test ids `violette-shell`.
- Package scope `@novaade/*` -> `@violette/*`; bins `novaade-automation` ->
  `violette-automation`, `novaade-mcp` -> `violette-mcp`,
  `novaade-runtime-sidecar` -> `violette-runtime-sidecar`,
  `novaade-runtime-composition` -> `violette-runtime-composition`; environment
  variables `NOVAADE_*` -> `VIOLETTE_*` (and `NOVA_*` gateway/toolchain
  variables to `VIOLETTE_*`).
- Repository references `nova-ade-ci` -> `violette-ade`; docs that described the
  repository as private were updated (the GitHub repository rename itself is a
  later task).
- The complete pre-rename enumeration and mapping is in
  [RENAME_INVENTORY.md](RENAME_INVENTORY.md).

## 2. No compatibility with pre-rename NOVAADE-named local data

Because this is pre-1.0, **no compatibility is provided** for pre-rename local
data or identifiers: existing `<userData>/novaade` state, `~/.novaade/ade`
directories, `.novaade` project paths, `novaade-preview-*` partitions,
`novaade.ade.provider` keychain entries, `\\.\pipe\novaade-automation-*`
endpoints, `NOVAADE_*` environment variables, `NOVAADE-CANON-FRAME 2` Canon
files, `novaade/*` JSON-RPC methods, or `novaade.tool-proposal` proposals are not
read, migrated or accepted. Users must start fresh or migrate externally.

## 3. Superseded frozen 2.0.0 digests (old and new)

The contract version stays `2.0.0`; this erratum records the renamed-file digests
that supersede the original pre-rename freeze record
([CONTRACTS_FREEZE_V2.md](CONTRACTS_FREEZE_V2.md)). Digests are SHA-256 over
LF-committed/working bytes; `.gitattributes` now enforces LF text
(`* text=auto eol=lf`).

### 3.1 Schema manifest and schema-set digests

- **Schema manifest digest** (SHA-256 of
  `packages/contracts/schemas/v2/index.json`): old
  `a8da6464905883e7da69a9578433f416b80d7d63c1567a792dffec47cfa8cf5c` -> new
  `a8da6464905883e7da69a9578433f416b80d7d63c1567a792dffec47cfa8cf5c`
  (unchanged; `index.json` contains no project-name identifiers).
- **Schema-set digest** (ascending filename order,
  `<filename>\0<sha256(file bytes)>\n`): old
  `8708b4e8e32ff9f6e37b660bdc032bc35dbccf6f48883bd064dd651890a7085a` -> new
  `fa0f003371ab79deb60bedd73d8084a1c50fe6b78e86a4c1656d7e6fe1c39a3d`.

| Schema file | Old SHA-256 | New SHA-256 | Change |
|---|---|---|---|
| `command.schema.json` | `ebd42166d05d9e9987c0bb2418e7d9f65b0dbf76ea8491b8d571305dedd24e56` | `cb57d0b0bbaf93278a8e7464c5a3cbb48015163df9fb1beb75dff9f9630aeb0d` | renamed identifiers |
| `common.schema.json` | `e14ddd2464c8f325f0d29fa8044444512461982e18a29a2df0bebe6747529423` | `26b67df46cdfe754c6b17c55236df1efdf007daeb662964752c715f8eeef7ac6` | renamed identifiers |
| `errors.schema.json` | `325d8e66ad0efbee1af15bff20fc4073d0c58344f4b096a501b393c5ed2d71ab` | `2efb4bfd8108c6310d7159cacb84af8dca0bae0e2daf3ccba8db2f41c76af282` | renamed identifiers |
| `event.schema.json` | `b33542d38ad6131abd66eca75f2a23b19bcc68c44374547d2a5385e46bc89af1` | `13658d3c93ec72a08fd39d3f919a1ac00291d87109e7570bf83ae563eba09065` | renamed identifiers |
| `index.json` | `a8da6464905883e7da69a9578433f416b80d7d63c1567a792dffec47cfa8cf5c` | `a8da6464905883e7da69a9578433f416b80d7d63c1567a792dffec47cfa8cf5c` | unchanged |
| `ports.schema.json` | `db6a5adfec688d36b5816ccffecaf2e5b3429582f405bf0ee2e1d93dc3faf57d` | `105c1cc71815833e54db240856eda5e6193a001fde8898033b49bb64ec5d1b74` | renamed identifiers |

### 3.2 MT-17 wire-neutrality baseline

- `tests/fixtures/wire-neutrality-baseline.json` covers 96 frozen files under
  `packages/contracts`, `packages/conformance`,
  `packages/conformance-adversarial` and `docs/contracts`.
- Old baseline file SHA-256:
  `516344af41eb3f167a40ef7c49fadf9347eae398195fceab134a331451356cff`
  (96 files, recorded on a CRLF working tree from pre-rename sources).
- New baseline file SHA-256:
  `ebc301ab719f4f0ee3d9ef9bb56806fdd84ce0baac09c34f11549d1237154dac`
  (96 files, regenerated from LF-normalized post-rename sources).
- All 96 per-file entries changed because the baseline was re-baselined over
  renamed identifiers and the LF-normalized working tree; there are no added or
  removed frozen files.
- Verify locally with `node scripts/wire-neutrality.mjs` (PASS: 96 frozen
  file(s) unchanged).

<details>
<summary>All 96 frozen-file digests (old -> new)</summary>

| Frozen file | Old SHA-256 | New SHA-256 |
|---|---|---|
| `docs/contracts/CONTRACTS.md` | `231159d9efbed2124969a7ede0b58e3a30f7bcaf399de173147dee1682180103` | `b0990b95bdd712226f9ecea014b3c025377520a9d38ffe0d30212812416fa5eb` |
| `docs/contracts/ERRATA_2_0_1.md` | `96cd25bf7358497293e139150e9ca441b43a0d8d412e08d47878bec1729a7be9` | `30226c8344ef24662458628f965e195058625eea2ba347e3d6d2df6abc70dd5c` |
| `docs/contracts/IMPLEMENTATION_GUIDE.md` | `250cebf004551481848a3e804455c0026630f4dcc0ec05b916f5bac8e94c1020` | `b7e5e01b1ff54b64851dc036297873712a77b5faac10ebf60b2a2642e3c18165` |
| `docs/contracts/OPEN_QUESTIONS.md` | `1f2f571d3f2063fe48e94d63b2354da39bcc446420336c55cd82aa7e71849716` | `f9b07a30e093d586b3ab73dddab4a4fcd63e14e2b4c097ad6da74e001562f449` |
| `docs/contracts/TRACEABILITY.md` | `19d0db9e5cdb65760a506468c57e08f7a0fe876b8f2d396e4b4f3d2b5366bc97` | `94919cc0f14289baf4a1e5b6922dc655734d47523ff9ec5199edad4bc08523de` |
| `docs/contracts/V2_SKELETON_LIMITATIONS.md` | `5bd6328886ed1a8ee9f66d7b9fb270491e214a0fe662f851ef99676d6ad635b4` | `dbadbb1cba306c360909db31979bbe3f32aff4427c0b614c9f2838e6a5d4505a` |
| `packages/conformance-adversarial/.gitignore` | `6ba36307348c383be0861e28679b6861202d8a7972b8f94876d32faa7d61ce16` | `d9d86edcd5c3c24e4d6a26e9d0bf471e0789a8f2bddeaad9bd0387bc2e075c91` |
| `packages/conformance-adversarial/package-lock.json` | `01f37f6c9ca7b0f33f6c09cfacd6c46732c82f703f8caca9d32a9d9b26d7d1fc` | `12ad2feafdf2bf3fdf732f41f2c15b0d0f86f9bd96473f7d855d95bdcf0fd2ae` |
| `packages/conformance-adversarial/package.json` | `bf653c2de9b75d1619b97cef0623b277f9635754d338440d1cfb9d7bd1b5bc9f` | `2c4dd687b2c9fd15575c54936e09f2ecefbeeaf2fc0832b61874aeb646e35445` |
| `packages/conformance-adversarial/probes/probe.ts` | `d640606b60ee358c3393f412a05dd538dfc0e6ca11d0d198f2aae5023e220e27` | `c927c4cf8f7f37cd5c6afbd5e5cb38726a9c811a9f8d6771ec1b7abb0d58ee5c` |
| `packages/conformance-adversarial/README.md` | `93f16c2c17bd8b1ee7ef3f53e19ee2fb9d4f14211a366e8ea550a74ceeaa60e0` | `f0699079cccc42b887291e032a40d07e448a43b9f02cfec5d3f4063259554e29` |
| `packages/conformance-adversarial/test/adjudications.test.ts` | `fb008a4551f76f9a076396b33338974574a3a8a44d9b2082c8eeb950d2f8c978` | `29e186c710ff0a98033b8dba3c23b2458c33252b1fb71ec6bb370ce74983e271` |
| `packages/conformance-adversarial/test/codes.test.ts` | `ac0f2e7a25db3c250daac3a413b5d09271801f6e3369e70ac5726a3517fe09e2` | `9becbcb429e588d8543a6f7dbf09230be4ebacdba3379d25e16cfc0ed3e15c10` |
| `packages/conformance-adversarial/test/compile.test.ts` | `eaffbc6cdbde0f1f2d00efe73e92c58f534dd193583692ec2a0783e8c6520699` | `5e9c0d14a44f08de2f0db9be6b642f8e7e9cabfbe7965085d903cdfefe8e92a3` |
| `packages/conformance-adversarial/test/concurrency.test.ts` | `e947a8836513a8810af6cbc1f1dd7a9b787018b02e1af148c88c3ac5a8b26f46` | `081c3269a12168b032bd7abfc9dd778a24ea61885a569842b3936e1ff311e853` |
| `packages/conformance-adversarial/test/confinement.test.ts` | `e5fe6fc9c9f281d9264426e0e47214d8779978e8ec1713c9f46040ec929970b6` | `2c6f817352c2c776656a6ec2243339acffdb055ac71a3c7a85ffc4ede46b6267` |
| `packages/conformance-adversarial/test/lifecycle.test.ts` | `ef9b4c4953ed3fd61b7885acdd1efd3751cc2a57c89aea78ae2c74bada18d9ad` | `1130f8b3dca518cbd7f05f22da4b60014025184f45772c7e8eb661423ba2e3ef` |
| `packages/conformance-adversarial/test/recovery.test.ts` | `551ed70661a4d55505775cf0c4d5fa2f7d32d539d6bcd35c658a5746d47ce3cf` | `775f4e2ec86c418c71159b1c466668e2f172f3d1b6ece9235d3b0cd6879411b6` |
| `packages/conformance-adversarial/test/surface.test.ts` | `db46c75e41348fe6e0457388901d7b4d632c75cbfcb2452a384ef73e6db43a90` | `a34f110b6fbc35c3883e3a8b5e2d98831b11ac2c5b1ecc88523c3482bea84ed0` |
| `packages/conformance-adversarial/test/util.ts` | `9cadcb361b54767d7aa34148d849665d0fb81749c88dc9a8c5b751f392be1959` | `82f3b368ecc8b9e778839e0359153e42bae130cd4abdbcec723b9137b971e9fb` |
| `packages/conformance-adversarial/tsconfig.json` | `0335eba25ecc36de0a687b13d2cc7a42f53d241051cd3f906ebac34b24150f0d` | `f082367f1781a919f71a48334a92312caa11b82de3b689b477de6fdff9be0148` |
| `packages/conformance/.gitignore` | `03eeb868dfc2f3ffbb00d55d2b5df849b5df4234291283826a0cf61ab2dd7b69` | `9f809852006b60706241677da5662fca026d635b86dfc72faf013b2df6f8aa41` |
| `packages/conformance/package-lock.json` | `edd0d4b7d669e162a75b8a63ed38e7460acac0d5ca76114096e3bbdbc4e29bab` | `abb8a7d80833585045a9110178fbd7f8c91d3e870fac8a3459c8cb92fe1eb159` |
| `packages/conformance/package.json` | `74f242fb05633cb11cbdf727263d03b9584a17532c58853864dd69a04d8858ab` | `6fbdc512f4857d848640e05574067a62ffe02064477285406ab3c87402ae55a0` |
| `packages/conformance/README.md` | `d1e764b8efd09122d1d7da7307ec5525aa98a957ced7722abbb52219fe53181d` | `61ef206e87a3a4734a77ce6750a03cdf8c8927883c5ef7bc567af3d7e3e58a5a` |
| `packages/conformance/src/index.ts` | `e98d6bf68f69ba6a48ccb8de7747cd6e044ec383681ceb4af369c913e8a77ad3` | `81f2831594158d43fd65d3900907f1b43a160651a8515f18a08db09f158c0c01` |
| `packages/conformance/src/kit/harness.ts` | `e8a3521a3f905527d5823aef543ef97be89345d5c826578e97b95b428b9d7efe` | `f6772413789de5236787b472a8913facfd3dc1894ad9fb0e8d94662813f286db` |
| `packages/conformance/src/kit/helpers.ts` | `62eeeccb06cfff41e55bbf5317b9931d2f31569b9d6e300ab3e81c29411dbcfe` | `3f6b9fae3292762243f8ba439d1b0beb88428c55b1849b189ac18d5e36187497` |
| `packages/conformance/src/kit/target.ts` | `458c758348e1dd8aa973aa63c0241796ac2f42f0a35574bbad6b8096da14f37e` | `daa8ce96fcabca302cf278cfaeadaac21222cd12273c406c3db5906f056e132d` |
| `packages/conformance/src/reference/blob-store.ts` | `4d55e8c8ee688fe5aad0302db3606d96f35766da0d63adf9903ef0ee40152360` | `50062cdecdf0f2518246103c3f22a1fe6bfafcc85373c6f7d8a167486ec05a6b` |
| `packages/conformance/src/reference/canon.ts` | `50b9ae073c4e91590ea90ea188ddb16b4486d26da047c0bb8601b866f6b4c83d` | `6f566def8bc471d907b9482bd9c09adcff55e127164eb4f142a7170fbce9ade1` |
| `packages/conformance/src/reference/compiler.ts` | `a313947bb74957571db66c307663a5c8ab5bd3564a8ceec2ee68c9049d79a2da` | `e65136b1cc530894534fcce2682d0eae127ae6e72b75290af74dd0eabc6a31f1` |
| `packages/conformance/src/reference/file-mutator.ts` | `27f013dd4a5bc8e0f258adb8f199478cbd3aa2c8f07cce4db2a311f46d06c1a2` | `66e70b938081cd0af71d1f642a7b2ab6b48384ae7a890c1e2f87d9099a5ff0c5` |
| `packages/conformance/src/reference/fs-audit.ts` | `925904f71de953674ebc444ccbb1e69884091d5a33796da52084230a83965b09` | `5424f6d6a23240355df573eae44421f9d98542c2eeccccdf1c966c9747d717cf` |
| `packages/conformance/src/reference/provider.ts` | `707d192bb564bbca2e006833c25ef6d173bce882e679b113c9c29c36a629aaa1` | `aa7c3396a8dbbff77085a04fa308dbe7db6185286eef384763c2dec4965a6090` |
| `packages/conformance/src/reference/redaction.ts` | `09254a56f6c1e02a1600f948c09ec23c6fec0df9269855a3d3bff30721e94287` | `4b7f6ea21b2d26ad0bbda6a4c0326e0beec2fda3af87549691397ec325d47d52` |
| `packages/conformance/src/reference/rpc-client.ts` | `2c4a1d47a6cc379d1d7f4cea274d22887c9f9b68d1f60f5e3a763fd46de8f96f` | `c25ed4ffad0b13f504b9982dbcda69e825a7b169752d21cf60d8e88bb16a6d0b` |
| `packages/conformance/src/reference/rpc-server.ts` | `7a1d6844c1e3828741b065bd5b220f72172d7ef0500722d46a89efb08fe690db` | `79cc5b295f983437a41b46ae09a1b013bc1cae2907874a299ff49479b56e45bb` |
| `packages/conformance/src/reference/sidecar.ts` | `fcaa3b32b4968ac05abecf86c5a3510cf8af322ca25cdd2714efb27a6b95168b` | `d0e20e288e115323c3817d2f25602557d5b38803b1178635abf49ab72afd0dd0` |
| `packages/conformance/src/reference/system.ts` | `71faf4f7284dd502eb8ad208abc4815bf216873ac4e3870e29fd1bbe4f50d4a7` | `7eb1c9269a59efe23e9f25844c5cc93b2035f4ca760e5f22d2996163694920cc` |
| `packages/conformance/src/reference/target.ts` | `c49b7df83d31d31867c8c9f0d6a77965eed1ca0f9f1d58a1f02ea5ed2fe2715b` | `5c964e4b9fe644b624de2048e2f94e508d741780d211c04eaacc182691f5c88f` |
| `packages/conformance/src/reference/transport.ts` | `f782ce1a08b5d498d01b18fa4fa69f0dadce6298597696ddc1bb305644a13b59` | `742484656d77fb9a276c5ea2824f32fea4edf364f6c30495f51c2fcf164f5d99` |
| `packages/conformance/src/scenarios/canon.ts` | `83ce69c6623857ef7493dea932702e653771d17676427077b17a64aa0bbf8971` | `c79a966545d4e38e7f930f432a17cc884d32c009020d7c6a292aa11d8748c307` |
| `packages/conformance/src/scenarios/core.ts` | `9a51a75724b838a2986339bb595af28808c4be38ee60002368c2311674a72776` | `96076d043ed8cfb49c68fbf6430d40bae5c502dea648dc06b04ab0d718e804c9` |
| `packages/conformance/src/scenarios/crash.ts` | `d3a445d2a1efab51a7dba7555771995e8228064a82a65888909dd02dff88190e` | `3924cb9254cdee79577f9613aa3d696f2e1572f9b4cc6b6f801d8febde82e9c5` |
| `packages/conformance/src/scenarios/durability.ts` | `e0d09de6a9a8b762c254d0b606739386ef1fc1ebbd8b376f44b80b1370230f87` | `fc038261fa76bda6174817bb03623108465dd58e608b6de880134087a6509219` |
| `packages/conformance/src/scenarios/index.ts` | `0f859dde663aefa449f97d5b7bf0d38f9ee0265ab27e831c64a4488b04ee87c6` | `583ca807667aac3cf1c076692d0eab477b7309716209baf0deeb3b6c1d5b2d7b` |
| `packages/conformance/src/scenarios/provider.ts` | `c76f3005475266052303b5c5beb6e17562a34b6993a0e972fca16429bd330dd5` | `9beb9ecb5c863f0ed33b8a89f07b8c4c54ecfe00fe764485051da028dc09f715` |
| `packages/conformance/src/scenarios/transport.ts` | `bbd976474a4caee0947b17f6f312813cada46e8e86347944416973171101de99` | `586c472fbeb40f662f038523ee1233d98e3d81545c2a5c9a6c301a1d0c7d6d74` |
| `packages/conformance/src/scenarios/v2-boundaries.ts` | `e630b19eff68995cc6767fbda43928b570956bd3cd0c7fdae1c2a9ed94139867` | `36a24542f41b0587bfd4c8fe06eb590cbb5ccb3275054c83c58fefbe9b1f92cc` |
| `packages/conformance/src/scenarios/v2-runtime.ts` | `3c7af9375ae5551c0d791a286b650dfa8b6999c219b5e28f2f6e18289a1ce7cc` | `663c76722fdc7eae84b7ca7cbbba36a10f4af1796ced0d80d62443deb7d49404` |
| `packages/conformance/src/security/guard.ts` | `567b51f60b7af5facee453498671894504cf762140f35ffbbdfa03f6e893df10` | `f230bd25dd467dd83ac0a2ca8fadb01048522637ed15cfd989f288b5e3889bab` |
| `packages/conformance/test/contracts.test.ts` | `75f62e1d935bab2e8cbbdd709dd669f3c3f2e6a87653f81ba8a5aaa154d1255b` | `004b1a9080993a8f77a6a80353dde87f4dc1e531a8bea86ad8f48dea61e0519f` |
| `packages/conformance/test/scenarios.test.ts` | `c50c40120b770241a892cb3b0dbd769a0b29ee9fdd415da7a79ca116087b5cc1` | `ac280aadfc1c639eb648775d7c28acae02e105deac1ffd60b2dc5e3352e9376d` |
| `packages/conformance/test/schemas.test.ts` | `2297910b30d3e20d4b64942a2aaa2e50d06b80d6e91e7e76d79ec38fc6190d9f` | `15d7542f1f8aec4ac74cf782525d76ef14ba901f64a5719e23d5a1d7e7be6829` |
| `packages/conformance/test/security.test.ts` | `d72159ca65e11958e3b7b866e878c37c0b4aa157731f9cd426c189e3c86256dc` | `30f9fe8851d28ccdd6f55ef2aec10c11087e0dce969a37fb7c0a5329f3afa0e4` |
| `packages/conformance/tsconfig.json` | `6060286fb9fe741d4a507390374f544c145014e516e31a2c42c874cd43feb893` | `7b54d1af9f7b9b3bc71b602295fa60db6709ae876d56fcea7286350f16299f4a` |
| `packages/contracts/.gitignore` | `b025b0c5f73d6545595087a96ff91bf97e2aa56b0b0888bc17362b26bae37d9d` | `292c5dd5d6c7f580e0dd9c3e894403810fbd78b331d2b80071a3be24dec495df` |
| `packages/contracts/package-lock.json` | `ad065e8c53c3dce27f8134fd59818f2cd7f1d354ab92063d88157154dc6f3ce7` | `1f7dd2dc556fec72ab917253fa9eb37d3bf0ad7c60509ca6156dc7346f0acc89` |
| `packages/contracts/package.json` | `ce64f895df44c2a84ab7efcd3587e643d319fa4baed276bce90607be990ff3a4` | `578059daff1fdf5fb3e5f1b1f4138372010c6463851b8b03bc0577798c5527dc` |
| `packages/contracts/README.md` | `26ca124bc4c7e59d76192f310347409bc29af3ac0b234839716484748f63841c` | `1c3089c958d713794e09554e7f50090f014fb76ac97dca2fffd6aaebe61821ba` |
| `packages/contracts/schemas/v1/command.schema.json` | `b15906e13b080e7c00d7bd0c027afb150a481446893f949b6e2fc0e966ed0147` | `de9fca6c8aeece0780520aac3258d1dea7e9d1186ab89bf15f10610cee7c01aa` |
| `packages/contracts/schemas/v1/common.schema.json` | `ce7fdbcac6df66e0aaaaa7712dd7d0af4688d6f60965d59b9f0ec309bbd57d66` | `1211ff61a778b7170521a1aa1a7539e4fd451afb23de8413a9fdc7de9f67aa2b` |
| `packages/contracts/schemas/v1/errors.schema.json` | `f149dcf91da30d6d6ea3c763c1fd907baaf7043de3ac369ccaa1b033d590efd8` | `7c8c9ea858d64022ff0d71948b5346a6c0d793c32033758cd38f1dfed67ee9c5` |
| `packages/contracts/schemas/v1/event.schema.json` | `8bb814bf1a0cc81366f446552a8e0985ad6c5c0fbe73175d1228882528b6401f` | `7a3ada77bbfe65bef94e0014b0331410a76647c256614fa2cc2505fa467fc7f5` |
| `packages/contracts/schemas/v1/index.json` | `bc411a10f425ffe0657244b15defd8c6c7dc5d1a900942684b2d183eb4d6be4c` | `d9befb8556ee096715741acaf81c11bb652214f8148cf9e917835cf01d6c6998` |
| `packages/contracts/schemas/v1/ports.schema.json` | `31bef78fb44ce2ab8d7cd5bf0ddb00df76e61288679797c2e07145dbed0ec10f` | `40b59e8a8cb8e88bc97bbc21cf447f453639cdb23fb73efb4c6b114259162c89` |
| `packages/contracts/schemas/v2/command.schema.json` | `f3689405f768114a014f2b32ce8ae0a598742aedc9c4e00024193143ebd37b10` | `cb57d0b0bbaf93278a8e7464c5a3cbb48015163df9fb1beb75dff9f9630aeb0d` |
| `packages/contracts/schemas/v2/common.schema.json` | `3f7543ba70a69e8fa35b8a8e12ef54605a2605c1caa95bd282a56006f9a95f8b` | `26b67df46cdfe754c6b17c55236df1efdf007daeb662964752c715f8eeef7ac6` |
| `packages/contracts/schemas/v2/errors.schema.json` | `4bc011ad6cbff17f020921ec45c94de9ad5a3f832d882ceacc8c23df5491a708` | `2efb4bfd8108c6310d7159cacb84af8dca0bae0e2daf3ccba8db2f41c76af282` |
| `packages/contracts/schemas/v2/event.schema.json` | `e3e3c77f89a8dfda6997504ee1b5217404629c5f4ac0a12c314287cafc8c1e30` | `13658d3c93ec72a08fd39d3f919a1ac00291d87109e7570bf83ae563eba09065` |
| `packages/contracts/schemas/v2/index.json` | `57265d4217d0be405bf52b31e094219773bd06560a4576ac0bf281784663e12f` | `a8da6464905883e7da69a9578433f416b80d7d63c1567a792dffec47cfa8cf5c` |
| `packages/contracts/schemas/v2/ports.schema.json` | `64fe35b531bbabc7df2c19e9549b41b5c63499478180363a483ed0549b3ae494` | `105c1cc71815833e54db240856eda5e6193a001fde8898033b49bb64ec5d1b74` |
| `packages/contracts/src/agent.ts` | `928e2c436388ff3035189a92ede3861e356df5e03a3aab77d4cd7ac55c51964d` | `6a85fd4b9ec177ee651f956ac8e2c0e6379176c206ea1c3007f27ca927b0ee4e` |
| `packages/contracts/src/budget.ts` | `394071467105a89df4d4e6f2139210ed8e3423a2d9921337f924da752fd75ee6` | `f8de7abc8bc2f59640b7d7df635806789800d644c19c6a43d99c0a4247ecde33` |
| `packages/contracts/src/canon-frame.ts` | `cded11e93be1680c03ed6111756a5f6fe80e479af18c216c2066bf0942bb9449` | `db81f3798a65f4624e1bdf5e2566c905548c1d4733a0fb187778fc14232e4b98` |
| `packages/contracts/src/canon-row.ts` | `ccea829df140d0be7e849271c1f6710a82a03e1936bffd13553cbea2214b0026` | `5d12803840f479e756c1cfd561b22e7b22a73590a2ddb0a64db1d9ad75fc96a2` |
| `packages/contracts/src/canonical-json.ts` | `ecd3f6be07eeaec731ddd71563bf027fa0d5ecb9a11740e40273a282d42a61df` | `70e792f4b06ed6db2b5ce30959a779937dc0a1648f197eb4be6d685b439cc63d` |
| `packages/contracts/src/commands.ts` | `d74f8b51d3386de406684854f6cb17f333309f9dd63cba9d4ce845f5c27bcb28` | `fbcf12964ac89af8bb51724936689b3582848771bd3696e2817c85d0c7d461db` |
| `packages/contracts/src/envelope.ts` | `7ba9affad547fb33f51042c7cbaa88d849ffe2f71aff020914094afcb0d5e940` | `7a049a4bbb1ccc97b94affd0064f8f41f2b087638e3d91164e04566e95733242` |
| `packages/contracts/src/errors.ts` | `8f63a5ab1a12592bed18dfaae4344317143bb601aa72b4ae83747eaad97eff9a` | `2af59b1c7b5ff2cfd8918dd941ba034a616f77868112ec387e9629f0fe1c39ec` |
| `packages/contracts/src/event-consumer.ts` | `27644b9bb35c3df27e5ccd73e6695fa8aa16e24e3ac798f6e67be1003e76dbc1` | `7c7c08410b7d96b77335c0ecd9a6c6ebe5e39ec20044959c151f327ea03e5154` |
| `packages/contracts/src/events.ts` | `22d2fd8c5830b035bb5bcfd75d12e5bb9e272df7ff63e295cf2726ac67333e19` | `7c6b38c7ece11a9cd8c6eae31eec96c7d583159a42ef93ecbdf562a6262812e5` |
| `packages/contracts/src/ids.ts` | `30ee3a9c38874b0459e24afcb275a8b33d677fdf60b353dd82621783c51f8ec7` | `7060fb23d30b4dd647f6c5247596bb3c2d385b32e690c2c9a302a940d89fb183` |
| `packages/contracts/src/index.ts` | `0ebd6f011d62a03f64832cf098997432476c01aa85f8e92fa497c981f3155309` | `cc6f4568d4880226c8aeb7074c3734a4bed666f625521695bee7e476d2b29ab9` |
| `packages/contracts/src/jsonrpc.ts` | `226978ccebbbbcd0cf31677a9a1a7ba98348172e064c4023ca948031355426d0` | `0dab449a36a268621b5f7b7371c6c60119f034e635aeaf191cf50e3234a517e8` |
| `packages/contracts/src/paths.ts` | `90c4b84792563d3d372951ffca0b8e19b9eca00ee43618ba01fb03f397f289f1` | `eba9cd07815890379e4ad4b265b8e04f02f42676f7a25e2aa40724578e7d0053` |
| `packages/contracts/src/ports/canon.ts` | `94bdb4f897067dac1541c53026aaf9e290dff5f063b2d9f8541850cadba43d96` | `45adf191541f05a60c899baad4b01f565f9287200098333fb2e423f0a72a22ec` |
| `packages/contracts/src/ports/compile.ts` | `bb4fa35f8e8e1ab3b1c3af77337853bc064900531e866e8755df6f5c3a101cb2` | `5c37b448872d543fb0bf0569ef0677f08d1a37dd93f29fd42dcbf0bb193ede71` |
| `packages/contracts/src/ports/event-transport.ts` | `30a48c0c026d96e6db194a44f6003f0d4fae6fda4d0e32ee4f206b216d4cc0c9` | `7a036d3f0b1da64b56a20d879957ca3973026d204884581b176b2a11fc0b78bc` |
| `packages/contracts/src/ports/provider.ts` | `a9078eefd25050dc35b0db837e63dcb4d4a95e9e015d0526ecbc60d593781493` | `d142cfbf7cffd3906dcf5028065ba4bc9a5679064f1261bd38ff5be65f1dd9d7` |
| `packages/contracts/src/ports/tool-gateway.ts` | `ba81928653ed0727c9612df55448803e541f7643c822502acac54d45273f58a7` | `f7f692c26add8d76e47e91f0533c1583904b37ae46b44eca9b511111169111ae` |
| `packages/contracts/src/state-machines.ts` | `fa2a1ed5f75e2827cb021d852336fd8eae2b75bf69154ccfb9eb87132a27533c` | `78eca5883708610d9a8ea0f0cf37ef89762d799b02ba457235cee1d05b32ee8c` |
| `packages/contracts/src/tool-types.ts` | `a269cb4b266757229e372f63e253fe94f14aadf140a2699d7b1126861d044aa5` | `d87ff380ba1431eadb606cbbac2293e4b65969114be948a1873de256f6f56b37` |
| `packages/contracts/src/version.ts` | `14e0da2a874351978570a607af3841dd98142d2e93de79a644649cca47f2a096` | `b9e3bd9e1b132498e6879a72d737897402c51697e56a42539112bca28006727f` |
| `packages/contracts/tsconfig.json` | `c32da071507e43b6d929479f8db41664ef9a98fda3c44426ad162dcb04afcbe3` | `076d04a84b8e7592d1469f7f9056ec5b093a22df26b41e6d0a0c7d23090f6f39` |

</details>

## 4. Contract status

This is **not a contract change**: contract `2.0.0` remains frozen (with the
renamed wire identifiers above), and **`2.1.0` remains the next contract
version**. The `docs/agent-command-v0.5.0-design` branch (2.1.0 design) is
intentionally not merged here.

## 5. Verification note

Because no pre-rename local data is accepted and the rename is breaking before
1.0, no compatibility adapter, dual-read path or alias is provided. The rename is
validated by: root clean install, typecheck and build; root unit; frozen 71 + 30
conformance tests; 46 real-composition conformance cases; real integration
INT 16, MT 17 and PV 22; `apps/ade` unit tests; wire-neutrality gate; security
profiles; unsigned normal and E2E package builds with packaged smoke (14
scenarios) and packaged E2E (E2E-01..09, E2E-AUTO, E2E-MT, E2E-PV); and the
standard CI workflow with `strict=true` and `run_packaged=true`.
