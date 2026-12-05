import { Context, Schema } from "effect";

/** Model ids per execution tier. An absent key is unset; `""` is an explicit empty value. */
export const Models = Schema.Struct({
  small: Schema.optionalKey(Schema.String),
  standard: Schema.optionalKey(Schema.String),
  large: Schema.optionalKey(Schema.String),
});
export type Models = typeof Models.Type;

/**
 * Prompts fired at execution checkpoints. An absent key is unset; `""` is an
 * explicit empty value. They're local to the agent's machine: a relay
 * resolves them from the user's config and sends them with each request
 * (`X-Rotta-Hooks`), so the install's config doesn't carry them.
 */
export const Hooks = Schema.Struct({
  after_task: Schema.optionalKey(Schema.String),
  after_run: Schema.optionalKey(Schema.String),
});
export type Hooks = typeof Hooks.Type;

/**
 * The per-install `config.json`. Decoding ignores unknown keys. Projects are
 * discovered from their databases, not this file.
 */
export const ConfigFile = Schema.Struct({
  owner: Schema.optionalKey(Schema.String),
  models: Schema.optionalKey(Models),
  harness: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Struct({ models: Schema.optionalKey(Models) })),
  ),
});
export type ConfigFile = typeof ConfigFile.Type;

/**
 * The install's configuration, read by the host (from `config.json` locally)
 * and provided to the core.
 */
export class RottaConfig extends Context.Service<RottaConfig, ConfigFile>()(
  "@rotta/core/RottaConfig",
) {}
