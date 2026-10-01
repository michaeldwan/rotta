import { Context, Schema } from "effect";

/** Model ids per execution tier. An absent key is unset; `""` is an explicit empty value. */
export const Models = Schema.Struct({
  small: Schema.optionalKey(Schema.String),
  standard: Schema.optionalKey(Schema.String),
  large: Schema.optionalKey(Schema.String),
});
export type Models = typeof Models.Type;

/** Prompts fired at execution checkpoints. An absent key is unset; `""` is an explicit empty value. */
export const Hooks = Schema.Struct({
  after_task: Schema.optionalKey(Schema.String),
  after_run: Schema.optionalKey(Schema.String),
});
export type Hooks = typeof Hooks.Type;

/**
 * The per-install `config.json`. Decoding ignores keys it doesn't name, which
 * is how the Go server's `projects` map is skipped: a project exists when its
 * database does.
 */
export const ConfigFile = Schema.Struct({
  owner: Schema.optionalKey(Schema.String),
  models: Schema.optionalKey(Models),
  hooks: Schema.optionalKey(Hooks),
  harness: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        models: Schema.optionalKey(Models),
        hooks: Schema.optionalKey(Hooks),
      }),
    ),
  ),
});
export type ConfigFile = typeof ConfigFile.Type;

/**
 * The install's configuration, read by the host (from `config.json` locally)
 * and provided to the core.
 */
export class ThingsConfig extends Context.Service<ThingsConfig, ConfigFile>()(
  "@things/core/ThingsConfig",
) {}
