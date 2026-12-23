import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CanonStore } from "../../dist/index.js";

const [mode, dir, branchId, extra] = process.argv.slice(2);

function fail(error) {
  process.stdout.write(JSON.stringify({ ok: false, code: error?.code ?? null }) + "\n");
  process.exitCode = 3;
}

if (mode === "hold") {
  const store = new CanonStore({ dir, branchId });
  try {
    await store.init();
    await writeFile(extra, "ready", "utf8");
    process.stdout.write("READY\n");
    setInterval(() => undefined, 1000);
  } catch (error) {
    fail(error);
  }
} else if (mode === "try") {
  const store = new CanonStore({ dir, branchId });
  try {
    await store.init();
    await store.close();
    process.stdout.write(JSON.stringify({ ok: true }) + "\n");
  } catch (error) {
    fail(error);
  }
} else if (mode === "torn") {
  const store = new CanonStore({ dir, branchId });
  try {
    await store.init();
    await store.close();
    await appendFile(
      join(dir, `${encodeURIComponent(branchId)}.branch`),
      "VIOLETTE-CANON-FRAME 2 42 ",
      "utf8",
    );
    process.stdout.write(JSON.stringify({ ok: true, torn: true }) + "\n");
  } catch (error) {
    fail(error);
  }
} else {
  process.stderr.write(`unknown mode ${mode}\n`);
  process.exitCode = 2;
}
