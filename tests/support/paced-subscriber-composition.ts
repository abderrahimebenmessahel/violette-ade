/**
 * TEST-ONLY paced-subscriber composition adapter for INT-14.
 *
 * This module is loaded by the *real* A3 sidecar binary (`runtime-host/dist/bin/
 * sidecar.js`) in place of the production composition module. It loads the
 * production composition module named by `VIOLETTE_TEST_REAL_COMPOSITION`, opens
 * it unchanged, and replaces only the host-visible `transport.subscribe()` view
 * with a paced iterator. Appends, Canon persistence, the runtime core, the tool
 * gateway, the JSON-RPC server, framing, and the stdio pipe are all the real
 * ones.
 *
 * Why this exists: on this Windows runtime, pausing the parent's stdout reader
 * does not apply backpressure to the child (measured: the child wrote
 * 10,248,894 bytes while the parent was paused, with `writableLength = 0`).
 * A test cannot prove the bounded-subscriber contract by pausing the OS pipe.
 * It proves it by making the subscriber genuinely slow while the pipe is
 * drained continuously: the real `HostEventTransport` queue fills, overflows,
 * and the subscription fails with typed `BACKPRESSURE` carrying the last
 * delivered seq.
 *
 * This adapter is verification tooling. It lives under `tests/`, is never
 * imported by a production package, and is only spawnable through the A6
 * integration case. Production has no equivalent switch: the production
 * composition module has no pacing hook and no environment read.
 *
 * Environment (test-only; set by `probeRealSubscriberBackpressure`):
 *   VIOLETTE_TEST_REAL_COMPOSITION       absolute path to the production
 *                                       composition module to load
 *   VIOLETTE_TEST_SUBSCRIBER_PACING_MS   integer delay applied after each
 *                                       delivered event; 0 is allowed
 */
import { pathToFileURL } from "node:url";

/** Structural view of the frozen EventTransport port (no production import). */
interface EventTransportLike {
  append(draft: unknown): Promise<unknown>;
  subscribe(afterSeq: number): AsyncIterable<unknown>;
  headSeq(): Promise<number>;
  close(): Promise<void>;
}

interface OpenRuntimeLike {
  transport: EventTransportLike;
}

interface RuntimeCompositionLike {
  open(config: unknown): Promise<OpenRuntimeLike>;
}

interface CompositionModuleLike {
  createRuntimeComposition(
    config: unknown,
  ): RuntimeCompositionLike | Promise<RuntimeCompositionLike>;
}

const REAL_MODULE_ENV = "VIOLETTE_TEST_REAL_COMPOSITION";
const PACING_ENV = "VIOLETTE_TEST_SUBSCRIBER_PACING_MS";
const MAX_PACING_MS = 5_000;

function pacingMs(): number {
  const raw = process.env[PACING_ENV];
  if (raw === undefined) return 0;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_PACING_MS) {
    throw new Error(`${PACING_ENV} must be an integer in [0, ${MAX_PACING_MS}]`);
  }
  return parsed;
}

/**
 * Delay *after* yielding each event.
 *
 * Yielding first keeps the initial replay responsive (the probe asserts the
 * first replays arrive before the burst). The delay then suspends the pull side
 * of the real bounded queue, which is the only slowness this test introduces.
 */
async function* pace(
  source: AsyncIterable<unknown>,
  ms: number,
): AsyncGenerator<unknown> {
  for await (const event of source) {
    yield event;
    if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
  }
}

export async function createRuntimeComposition(
  config: unknown,
): Promise<RuntimeCompositionLike> {
  const realModulePath = process.env[REAL_MODULE_ENV];
  if (realModulePath === undefined || realModulePath.length === 0) {
    throw new Error(`${REAL_MODULE_ENV} must name the production composition module`);
  }
  const ms = pacingMs();
  const loaded = (await import(pathToFileURL(realModulePath).href)) as Partial<
    CompositionModuleLike
  >;
  if (typeof loaded.createRuntimeComposition !== "function") {
    throw new Error(
      `${realModulePath} does not export createRuntimeComposition(config)`,
    );
  }
  const real = await loaded.createRuntimeComposition(config);

  return {
    async open(openConfig: unknown): Promise<OpenRuntimeLike> {
      const runtime = await real.open(openConfig);
      const inner = runtime.transport;
      const paced: EventTransportLike = {
        append: (draft) => inner.append(draft),
        headSeq: () => inner.headSeq(),
        subscribe: (afterSeq) => pace(inner.subscribe(afterSeq), ms),
        close: () => inner.close(),
      };
      // Replace only the host-visible transport. The runtime core and tool
      // gateway keep their own reference to the real transport, so every append
      // and publication is unchanged; only the sidecar pump's pull is paced.
      runtime.transport = paced;
      return runtime;
    },
  };
}
