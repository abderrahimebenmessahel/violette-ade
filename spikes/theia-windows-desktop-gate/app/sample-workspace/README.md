# Gate sample workspace

Two fixed files are used by the task console's Monaco diff step:

- `src/greeter.ts` — the "before" file.
- `src/greeter.proposed.ts` — the "after" file.

They are copied outside the asar archive in the packaged app so Theia's file
system can open them with real `file://` URIs.
