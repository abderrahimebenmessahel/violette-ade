# Verification run summary

- Run: a82e5538-bd4b-49af-aa46-565bfbec569f (mode real; layers e2e; git 5769474756a4b3eb01fe7991578efe77b7f115cc)
- Generated: 2026-12-18T10:21:55.563Z
- Node/npm: 22.24.0 / 10.9.9
- Composition: novaade-skeleton-composition (real; target novaade-real-composition; reference fakes: false)
- Result: 3 PASS, 3 FAIL, 0 NOT_RUN (0 blocking), 0 NOT_APPLICABLE

| Status | Mode | ID | Owners | Detail |
|---|---|---|---|---|
| PASS | static | TOOLCHAIN | A6 | node 22.24.0, npm 10.9.9 |
| FAIL | real | REAL:E2E-MT-01 | M1, M2, M3, COORDINATOR | page.evaluate: Error: This backend does not expose the multi-task shell state. |
| FAIL | real | REAL:E2E-MT-02 | M1, M2, M3, COORDINATOR | page.evaluate: Error: This backend does not expose the multi-task shell state. |
| FAIL | real | REAL:E2E-MT-03 | M1, M2, M3, COORDINATOR | page.evaluate: Error: This backend does not expose the multi-task shell state. |
| PASS | real | REAL:E2E-MT-04 | A5, M1, M2, M3, COORDINATOR | MT packaged E2E — designated E2E build, real A1-A4 sidecars, multi-task isolation |
| PASS | static | TRACEABILITY-REPORT | A6 | 153 frozen row(s); 10 partial/uncovered recorded; 0 verified by real evidence; 0 failed |

