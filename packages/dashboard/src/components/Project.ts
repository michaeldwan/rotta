import type { Html } from "@effect/ui/html";
import { avatarColor } from "#domain/Actor";

/**
 * A project's square: its initial on a muted colour from its name, so no
 * project reads as a state colour. `large` is the All projects page's size.
 */
export const ProjectAvatar = <M>(h: Html.H<M>, project: string, large = false) =>
  h.span
    .class("pa", large && "lg")
    .attr("aria-hidden", "true")
    .style({ background: avatarColor(project) })
    .children((project[0] ?? "?").toUpperCase());
