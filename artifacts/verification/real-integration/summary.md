# Verification run summary

- Run: 70f68782-c2c4-4410-b998-9f0623a812b5 (mode real; layers integration; git 28b3d932f9fa20aaddd96708143ec6444ecbed9b, dirty)
- Generated: 2026-12-18T19:32:15.865Z
- Node/npm: 22.24.0 / 10.9.9
- Composition: violette-skeleton-composition (real; target violette-real-composition; reference fakes: false)
- Result: 18 PASS, 0 FAIL, 0 NOT_RUN (0 blocking), 0 NOT_APPLICABLE

| Status | Mode | ID | Owners | Detail |
|---|---|---|---|---|
| PASS | static | TOOLCHAIN | A6 | node 22.24.0, npm 10.9.9 |
| PASS | real | REAL:INT-01 | A4 | A6 objective 3 — model/tool/approval/diff/completion integration |
| PASS | real | REAL:INT-02 | A1, A3, A2 | A6 objective 3 — second sequential run (RUN-3a, TRANS-6) |
| PASS | real | REAL:INT-03 | A1, A4 | A6 objective 3 — concurrent approvals from two clients (CMD-1..3, TOOL-5) |
| PASS | real | REAL:INT-04 | A1, A4, A3 | A6 objective 3 — cancellation at provider completion (RUN-5, PROV-2) |
| PASS | real | REAL:INT-05 | A4 | A6 objective 3 — external modification while awaiting approval (TEX-6, TEX-8) |
| PASS | real | REAL:INT-06 | A4 | A6 objective 3 — crash matrix and reconciliation (REC-7, TOOL-8) |
| PASS | real | REAL:INT-07 | A4 | A6 objective 3 — crash matrix and reconciliation (REC-1, REC-2, REC-8) |
| PASS | real | REAL:INT-08 | A4 | A6 objective 3 — crash matrix and reconciliation (REC-2, REC-9, FS-7) |
| PASS | real | REAL:INT-09 | A2, A4 | A6 objective 3 — crash matrix and reconciliation (CANON-9, CANON-10) |
| PASS | real | REAL:INT-10 | A1, A4 | A6 objective 3 — crash matrix and reconciliation (REC-12, REC-13) |
| PASS | real | REAL:INT-11 | A1, A4, A2 | A6 objective 3 — unknown outcome, task-scoped recovery, crashed read (RUN-7, RUN-11, RUN-14, REC-6) |
| PASS | real | REAL:INT-12 | A1 | A6 objective 3 — unknown outcome, task-scoped recovery, crashed read — REC-14 terminal-run reconciliation (frozen partial row) |
| PASS | real | REAL:INT-13 | A4 | A6 objective 3 — unknown outcome, task-scoped recovery, crashed read (REC-1, READ-5) |
| PASS | real | REAL:INT-14 | A3, A6 | A6 objective 3 / RPC-7 / L3 — real sidecar pipe behavior (TRANS-10, RPC-7) |
| PASS | real | REAL:INT-15 | A3, A2 | A6 objective 3 / RPC-7 / L3 — real sidecar pipe behavior (TRANS-6, TRANS-9, CANON-6) |
| PASS | real | REAL:INT-16 | A2 | A6 objective 2 — close frozen CANON-1c (fencing under a live writer) |
| PASS | static | TRACEABILITY-REPORT | A6 | 153 frozen row(s); 10 partial/uncovered recorded; 3 verified by real evidence; 0 failed |

