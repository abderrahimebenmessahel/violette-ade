# Verification run summary

- Run: a94786d9-a12c-4dc4-a2b2-65d42ed6c6e4 (mode auto; layers security; git 86513f88a79085d6a80985d60a1245adfe506524, dirty)
- Generated: 2026-12-18T20:21:44.970Z
- Node/npm: 22.24.0 / 10.9.9
- Composition: violette-skeleton-composition (real; target violette-real-composition; reference fakes: false)
- Result: 6 PASS, 0 FAIL, 2 NOT_RUN (0 blocking), 0 NOT_APPLICABLE

| Status | Mode | ID | Owners | Detail |
|---|---|---|---|---|
| PASS | static | TOOLCHAIN | A6 | node 22.24.0, npm 10.9.9 |
| PASS | static | SEC-TOOLCHAIN | A6 | node 22.24.0, npm 10.9.9 |
| PASS | static | SEC-PROFILE:runtime-production | A6 | scanned 101 file(s) in 9 production package(s) [runtime-core, canon, compile, blob-store, runtime-host, client-sdk, execution, review, skeleton-composition]; 32 documented exclusion(s); 0 findings |
| PASS | static | SEC-PROFILE:shell-production | A5, A6 | scanned 79 file(s) under apps/ade; 145 classified allowance(s) by explicit rule; 16 documented exclusion(s); 0 findings |
| NOT_RUN | static | SEC-PROFILE:artifact | A5, A6 | 4 packaged executables found; set VIOLETTE_PACKAGED_APP to scan one |
| PASS | static | SEC-SECRET-HYGIENE | A6 | scanned 75 file(s) |
| NOT_RUN | real | SEC-REAL-PROVIDER-SMOKE | A4, A6 | LIVE_PROVIDER_SMOKE=NOT_RUN — no external-provider credentials were supplied; deterministic local mock provider only |
| PASS | static | TRACEABILITY-REPORT | A6 | 153 frozen row(s); 10 partial/uncovered recorded; 0 verified by real evidence; 0 failed |

