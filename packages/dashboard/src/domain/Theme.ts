import { Schema } from "effect";

// The colour theme: the system's, or one the person chose, which the page
// keeps in localStorage. The stylesheet follows the system through
// `color-scheme: light dark` and `light-dark()`; a choice sets `data-theme`
// on the root element, which pins `color-scheme` to it. index.html applies a
// stored choice before the first paint.

export const ThemeChoice = Schema.Literals(["system", "light", "dark"]);
export type ThemeChoice = typeof ThemeChoice.Type;

/** The localStorage key a choice is kept under; index.html reads the same key. */
export const themeStorageKey = "things-theme";

/** The choice after this one, as the footer's Theme button cycles: system, light, dark. */
export const nextTheme = (choice: ThemeChoice): ThemeChoice =>
  choice === "system" ? "light" : choice === "light" ? "dark" : "system";

/** A stored value as a choice: anything but `light` or `dark` is the system's. */
export const parseTheme = (stored: string | null | undefined): ThemeChoice =>
  stored === "light" || stored === "dark" ? stored : "system";
