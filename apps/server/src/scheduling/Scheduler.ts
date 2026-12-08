import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

/** Sources load due work from their durable state; registration owns its execution lifetime. */
export class Scheduler extends Context.Service<
  Scheduler,
  {
    readonly register: <E, R>(
      name: string,
      runDueWork: Effect.Effect<void, E, R>,
    ) => Effect.Effect<void, never, R | Scope.Scope>;
    /** Lets held due work run. Idempotent. */
    readonly open: Effect.Effect<void>;
    /**
     * Holds new due work from starting (used on shutdown before
     * `prepareForShutdown` / `reconcile("shutdown")`). Idempotent.
     */
    readonly close?: Effect.Effect<void>;
  }
>()("t3/scheduling/Scheduler") {}

const make = (initiallyOpen: boolean) =>
  Effect.gen(function* () {
    const gate = yield* Latch.make(initiallyOpen);
    const sources = yield* Ref.make(new Map<symbol, Effect.Effect<void>>());
    const register: Scheduler["Service"]["register"] = Effect.fn("Scheduler.register")(function* <
      E,
      R,
    >(name: string, runDueWork: Effect.Effect<void, E, R>) {
      const scope = yield* Effect.scope;
      const context = yield* Effect.context<R>();
      const permit = yield* Semaphore.make(1);
      const run = gate.await.pipe(
        Effect.andThen(runDueWork),
        Effect.provideContext(context),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.logWarning("Scheduler source failed", { source: name, cause }),
        ),
        permit.withPermitsIfAvailable(1),
        Effect.forkIn(scope),
        Effect.asVoid,
      );
      const id = Symbol(name);
      yield* Effect.acquireRelease(
        Ref.update(sources, (current) => new Map(current).set(id, run)),
        () =>
          Ref.update(sources, (current) => {
            const next = new Map(current);
            next.delete(id);
            return next;
          }),
      );
      yield* run;
    });
    const tick = Ref.get(sources).pipe(
      Effect.flatMap((current) =>
        Effect.forEach(current.values(), (run) => run, { discard: true }),
      ),
    );
    // One clock for all due-work sources. A slow source cannot block another
    // source or overlap itself, and no extra missed-tick backlog is queued.
    yield* Effect.sleep("5 seconds").pipe(Effect.andThen(tick), Effect.forever, Effect.forkScoped);
    return Scheduler.of({
      register,
      open: gate.open.pipe(Effect.asVoid),
      close: gate.close.pipe(Effect.asVoid),
    });
  });

export const layer = Layer.effect(Scheduler, make(true));

/**
 * Holds every source until `open`. The server opens it after start-up
 * recovery, which cancels any run it finds unstarted: a task fired before
 * that would be cancelled as if the restart had cut it off.
 */
export const layerHeld = Layer.effect(Scheduler, make(false));
