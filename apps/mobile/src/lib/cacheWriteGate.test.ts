import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import {
  beginCacheWritePause,
  registerCacheWriteInteractionWaiter,
  waitForCacheWriteWindow,
} from "./cacheWriteGate";

describe("cacheWriteGate", () => {
  it.effect("waits until overlapping pause tokens release", () =>
    Effect.gen(function* () {
      const releaseFirst = beginCacheWritePause(5_000);
      const releaseSecond = beginCacheWritePause(5_000);
      try {
        let completed = false;
        const fiber = yield* waitForCacheWriteWindow.pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              completed = true;
            }),
          ),
          Effect.forkChild({ startImmediately: true }),
        );
        expect(completed).toBe(false);

        releaseFirst();
        yield* Effect.yieldNow;
        expect(completed).toBe(false);

        releaseSecond();
        yield* Fiber.join(fiber);
        expect(completed).toBe(true);
      } finally {
        releaseFirst();
        releaseSecond();
      }
    }),
  );

  it.effect("cancels an active interaction waiter when interrupted", () =>
    Effect.gen(function* () {
      let cancelled = false;
      registerCacheWriteInteractionWaiter(() => () => {
        cancelled = true;
      });
      try {
        const fiber = yield* waitForCacheWriteWindow.pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Fiber.interrupt(fiber);
        expect(cancelled).toBe(true);
      } finally {
        registerCacheWriteInteractionWaiter(null);
      }
    }),
  );
});
