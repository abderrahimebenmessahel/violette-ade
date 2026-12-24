# @violette/conformance-2.1

Contract 2.1.0 command-tool conformance suite (design/future runtime evidence).
Freezes schema boundaries for `schemas/v2.1/` against `schemas/v2/`, the
accepted 2.1.0 TypeScript contract surface, and the contract-level
CMD-V01..CMD-V16 cases.

This package is owned by the 2.1.0 contract pack and is registered in the
verification manifest with its own count gate; the frozen 2.0.0 suites
(`@violette/conformance` 71 tests, `@violette/conformance-adversarial` 30
tests) and the 46-scenario gate remain unchanged.
