import * as Effect from "effect/Effect";

type InteractionWaiter = (resume: () => void) => (() => void) | void;

const DEFAULT_PAUSE_TIMEOUT_MS = 1_500;
const INTERACTION_WAIT_CAP_MS = 400;
const MOBILE_CHUNK_YIELD_MS = 16;

const activePauseTokens = new Map<symbol, ReturnType<typeof setTimeout>>();
const idleWaiters = new Set<() => void>();
let interactionWaiter: InteractionWaiter | null = null;

function notifyIfIdle(): void {
  if (activePauseTokens.size > 0 || idleWaiters.size === 0) return;
  const waiters = [...idleWaiters];
  idleWaiters.clear();
  for (const waiter of waiters) waiter();
}

/**
 * Pause background cache encoding and SQLite writes during UI transitions or
 * thread opening, bounded by `maxDurationMs` so persistence cannot starve.
 */
export function beginCacheWritePause(maxDurationMs = DEFAULT_PAUSE_TIMEOUT_MS): () => void {
  const token = Symbol("cache-write-pause");
  const timeout = setTimeout(() => {
    if (activePauseTokens.delete(token)) notifyIfIdle();
  }, maxDurationMs);
  activePauseTokens.set(token, timeout);
  return () => {
    const timer = activePauseTokens.get(token);
    if (timer === undefined) return;
    clearTimeout(timer);
    activePauseTokens.delete(token);
    notifyIfIdle();
  };
}

/**
 * Registers the host's frame/interaction-idle hook without importing
 * `react-native` into Node-tested persistence modules.
 */
export function registerCacheWriteInteractionWaiter(waiter: InteractionWaiter | null): void {
  interactionWaiter = waiter;
}

const yieldToHostTimer: Effect.Effect<void> = Effect.callback<void>((resume) => {
  // @effect-diagnostics-next-line globalTimersInEffect:off - Host macrotask yield.
  const timer = setTimeout(() => resume(Effect.void), 0);
  return Effect.sync(() => clearTimeout(timer));
});

const waitForPauseRelease: Effect.Effect<void> = Effect.callback<void>((resume) => {
  if (activePauseTokens.size === 0) {
    resume(Effect.void);
    return;
  }
  const onIdle = () => {
    idleWaiters.delete(onIdle);
    resume(Effect.void);
  };
  idleWaiters.add(onIdle);
  return Effect.sync(() => {
    idleWaiters.delete(onIdle);
  });
});

const waitForInteractionsIfRegistered: Effect.Effect<void> = Effect.callback<void>((resume) => {
  const waiter = interactionWaiter;
  if (waiter === null) {
    resume(Effect.void);
    return;
  }
  let settled = false;
  let cancelInteraction: (() => void) | void;
  // @effect-diagnostics-next-line globalTimersInEffect:off - Bounds waiting on host animation/frame hooks.
  const capTimer = setTimeout(() => {
    if (settled) return;
    settled = true;
    if (typeof cancelInteraction === "function") cancelInteraction();
    resume(Effect.void);
  }, INTERACTION_WAIT_CAP_MS);
  cancelInteraction = waiter(() => {
    if (settled) return;
    settled = true;
    clearTimeout(capTimer);
    resume(Effect.void);
  });
  return Effect.sync(() => {
    if (settled) return;
    settled = true;
    clearTimeout(capTimer);
    if (typeof cancelInteraction === "function") cancelInteraction();
  });
});

/** Wait until active thread-open / UI interaction gates settle before running heavy cache work. */
export const waitForCacheWriteWindow: Effect.Effect<void> = Effect.gen(function* () {
  while (activePauseTokens.size > 0) {
    yield* waitForPauseRelease;
  }
  if (interactionWaiter !== null) {
    yield* waitForInteractionsIfRegistered;
    while (activePauseTokens.size > 0) {
      yield* waitForPauseRelease;
    }
  }
});

/** Yield between thread cache encoding chunks, pausing if an open transition starts. */
export const yieldMobileThreadCacheChunk: Effect.Effect<void> = Effect.gen(function* () {
  yield* waitForCacheWriteWindow;
  if (interactionWaiter === null) {
    yield* yieldToHostTimer;
    return;
  }
  yield* Effect.callback<void>((resume) => {
    // @effect-diagnostics-next-line globalTimersInEffect:off - Host frame pacing between encoding chunks.
    const timer = setTimeout(() => resume(Effect.void), MOBILE_CHUNK_YIELD_MS);
    return Effect.sync(() => clearTimeout(timer));
  });
  yield* waitForCacheWriteWindow;
});
