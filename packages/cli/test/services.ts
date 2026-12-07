// The platform's services, for tests that run the CLI's Effects: provided to
// an `it.effect` or `it.live` test with `withServices`, or run to a Promise
// with `runEffect` by a test written with Promises. `layerWithServices`
// provides them to one of the CLI's layers.
import { Effect, Layer } from "effect";
import { layerServices } from "../src/platform.ts";

export type Services = Layer.Success<typeof layerServices>;

export const withServices = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provide(effect, layerServices);

export const runEffect = <A, E>(effect: Effect.Effect<A, E, Services>): Promise<A> =>
  Effect.runPromise(withServices(effect));

export const layerWithServices = <A, E, R>(layer: Layer.Layer<A, E, R>) =>
  Layer.provide(layer, layerServices);
