import { UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { Shell, ShellAction, shellActionTags, ShellValue } from "./Shell.ts";

// The owner of the `Shell` key: every area reads where the person is from it
// and sends it `ShellAction`s. It keeps nothing of its own. App passes the
// value as props, and the owner hands each action up to App as its
// `RequestedAction` event, where App decides what it means for the route
// and the overlays.

export const ShellProviderEvents = UiSchema.TaggedEnum({
  RequestedAction: { action: ShellAction },
});
export type ShellProviderEvents = typeof ShellProviderEvents.Type;

export const ShellProvider = Html.component({
  name: "ShellProvider",
  props: ShellValue,
  model: Schema.Null,
  message: ShellAction,
  events: ShellProviderEvents,
  shares: {
    key: Shell,
    value: ({ props }) => props,
    schema: ShellValue,
    receives: shellActionTags,
  },
  restore: false,
}).make({
  init: () => null,
  update: ($, action) => $.emit(ShellProviderEvents.RequestedAction({ action })),
});
