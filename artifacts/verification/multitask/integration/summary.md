# Verification run summary

- Run: 2a8ead87-d2fd-401e-b40d-48fa3b7748d4 (mode real; layers integration; git 5769474756a4b3eb01fe7991578efe77b7f115cc)
- Generated: 2026-12-18T10:15:31.971Z
- Node/npm: 22.24.0 / 10.9.9
- Composition: novaade-skeleton-composition (real; target novaade-real-composition; reference fakes: false)
- Result: 18 PASS, 1 FAIL, 0 NOT_RUN (0 blocking), 0 NOT_APPLICABLE

| Status | Mode | ID | Owners | Detail |
|---|---|---|---|---|
| PASS | static | TOOLCHAIN | A6 | node 22.24.0, npm 10.9.9 |
| PASS | real | REAL:MT-01 | M1, COORDINATOR | MT-01..MT-10 — multi-task isolation, sequencing, supervision and recovery |
| PASS | real | REAL:MT-02 | M1, M2, COORDINATOR | MT-01..MT-10 — multi-task isolation, sequencing, supervision and recovery |
| PASS | real | REAL:MT-03 | M1, A4, COORDINATOR | MT-01..MT-10 — multi-task isolation, sequencing, supervision and recovery |
| FAIL | real | REAL:MT-04 | M1, A2, COORDINATOR | AssertionError [ERR_ASSERTION]: locked Canon lease must surface canon_locked; got ["runtime_failed"] |
| PASS | real | REAL:MT-05 | M1, M2, COORDINATOR | MT-01..MT-10 — multi-task isolation, sequencing, supervision and recovery |
| PASS | real | REAL:MT-06 | M1, M2, COORDINATOR | MT-01..MT-10 — multi-task isolation, sequencing, supervision and recovery |
| PASS | real | REAL:MT-07 | M1, M2, COORDINATOR | MT-01..MT-10 — multi-task isolation, sequencing, supervision and recovery |
| PASS | real | REAL:MT-08 | M1, A3, COORDINATOR | MT-01..MT-10 — multi-task isolation, sequencing, supervision and recovery |
| PASS | real | REAL:MT-09 | M1, A3, A4, COORDINATOR | MT-01..MT-10 — multi-task isolation, sequencing, supervision and recovery |
| PASS | real | REAL:MT-10 | M1, COORDINATOR | MT-01..MT-10 — multi-task isolation, sequencing, supervision and recovery |
| PASS | real | REAL:MT-11 | M1, M2, COORDINATOR | MT-11..MT-17 — anomalies, merge, retention policy, limits, Automation 1.1, wire neutrality |
| PASS | real | REAL:MT-12 | M1, M2, COORDINATOR | MT-11..MT-17 — anomalies, merge, retention policy, limits, Automation 1.1, wire neutrality |
| PASS | real | REAL:MT-13 | M1, M2, COORDINATOR | MT-11..MT-17 — anomalies, merge, retention policy, limits, Automation 1.1, wire neutrality |
| PASS | real | REAL:MT-14 | M1, M2, COORDINATOR | MT-11..MT-17 — anomalies, merge, retention policy, limits, Automation 1.1, wire neutrality |
| PASS | real | REAL:MT-15 | M1, M2, COORDINATOR | MT-11..MT-17 — anomalies, merge, retention policy, limits, Automation 1.1, wire neutrality |
| PASS | real | REAL:MT-16 | M1, M2, COORDINATOR | MT-11..MT-17 — anomalies, merge, retention policy, limits, Automation 1.1, wire neutrality |
| PASS | real | REAL:MT-17 | M1, M2, M3, COORDINATOR | MT-11..MT-17 — anomalies, merge, retention policy, limits, Automation 1.1, wire neutrality |
| PASS | static | TRACEABILITY-REPORT | A6 | 153 frozen row(s); 10 partial/uncovered recorded; 0 verified by real evidence; 0 failed |

