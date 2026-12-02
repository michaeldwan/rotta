import { ProjectAvatar } from "#components/Project";
import { backupNeedsYou, directoryBackup, projectBackup } from "#domain/Project";
import { timeAgo } from "#domain/Time";
import { ListProjects } from "#queries/ListProjects";
import { ServerStatus } from "#queries/ServerStatus";
import { Component, Head } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { projectHref } from "../routes.ts";
import { backupLine } from "./footer.ts";
import { Shell } from "./Shell.ts";

// The All projects page, at `/`: every project in the store with its counts,
// when it last changed and the state of its backup, and a way back to the
// project the person came from.

export const ProjectsPageProps = Schema.Struct({
  host: Schema.String,
  /** The project the person came from, for the way back; null on a first visit. */
  from: Schema.NullOr(Schema.String),
});
export type ProjectsPageProps = typeof ProjectsPageProps.Type;

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export const ProjectsPageNoDeps = Html.component({
  name: "ProjectsPage",
  props: ProjectsPageProps,
  model: Schema.Null,
  message: Schema.Never,
  reads: { shell: Shell },
  queries: {
    projects: { query: ListProjects, args: () => ({}) },
    status: { query: ServerStatus, args: () => ({}) },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  head: () => [Head.title("Projects")],
  view: (h) => {
    const { host, from } = h.props;
    const now = h.reads.shell.now;
    const status = Option.getOrUndefined(AsyncResult.value(h.queries.status));
    const directory = backupLine(directoryBackup(status), now);
    return h.main.class("ppage").children(
      h.div.class("pin").children(
        h.header.children(
          h.span.class("mark").attr("aria-hidden", "true").children("t"),
          h.b("things"),
          h.span.class("srv").children(host),
          h.span.class("sp"),
          from !== null &&
            h.a.class("btn").attr("href", projectHref(from)).children(`Back to ${from}`),
        ),
        AsyncResult.match(h.queries.projects, {
          onInitial: () => h.p.class("lede").children("Loading projects…"),
          onFailure: () =>
            h.p.class("lede").attr("role", "alert").children("The projects couldn't be loaded."),
          onSuccess: ({ value: { projects } }) =>
            h.div.children(
              h.h1("Projects", h.span(String(projects.length))),
              h.p
                .class("lede")
                .children(
                  "Each project keeps its own plans, tasks and notes. Agents choose one by name.",
                ),
              projects.length === 0
                ? h.p
                    .class("empty")
                    .children(h.b("No projects yet"), "An agent’s first write creates a project.")
                : h.div.class("plist").children(
                    projects.map((entry) => {
                      const current = entry.project === from;
                      const backup = projectBackup(status, entry.project);
                      const counts = entry.counts;
                      return h.a
                        .key(entry.project)
                        .class("pcard", current && "on")
                        .attr("href", projectHref(entry.project))
                        .children(
                          ProjectAvatar(h, entry.project, true),
                          h.span.children(
                            h.b(entry.project),
                            entry.aliases.length > 0 && h.small(`also ${entry.aliases.join(", ")}`),
                            h.span
                              .class("pst")
                              .children(
                                counts === undefined
                                  ? h.span("Its database couldn't be read.")
                                  : [
                                      counts.needs_you > 0 &&
                                        h.span
                                          .class("cue", "you")
                                          .children(
                                            plural(counts.needs_you, "needs you", "need you"),
                                          ),
                                      counts.claimed > 0 &&
                                        h.span
                                          .class("cue", "agent")
                                          .children(`${counts.claimed} claimed`),
                                      counts.ready > 0 &&
                                        h.span
                                          .class("cue", "ready")
                                          .children(`${counts.ready} ready`),
                                      h.span(`${counts.inbox} in the inbox`),
                                    ],
                                entry.updated_at !== undefined &&
                                  h.span(`active ${timeAgo(entry.updated_at, now)}`),
                              ),
                          ),
                          h.span.class("pside").children(
                            current && h.span("current"),
                            (() => {
                              const line = backupLine(backup, now);
                              return line === undefined
                                ? null
                                : h.span
                                    .class(backupNeedsYou(backup) && "warn")
                                    .attr("title", line.title)
                                    .children(line.text);
                            })(),
                          ),
                        );
                    }),
                  ),
              h.p
                .class("pnote")
                .children(
                  directory === undefined
                    ? "An agent’s first write creates a project."
                    : `${directory.text}: the directory of projects and aliases. An agent’s first write creates a project.`,
                ),
            ),
        }),
      ),
    );
  },
});

export const ProjectsPage = ProjectsPageNoDeps.pipe(
  Component.provide([ListProjects.layer, ServerStatus.layer]),
);
