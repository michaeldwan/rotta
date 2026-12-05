import { ProjectAvatar } from "#components/Project";
import { ActorName, ThingId } from "#components/Thing";
import {
  backupNeedsYou,
  directoryBackup,
  isLiveProject,
  isQuietProject,
  matchProjects,
  projectBackup,
  runningClaims,
  type ProjectEntry,
  type ProjectSort,
} from "#domain/Project";
import { heldFor, timeAgo } from "#domain/Time";
import { ListProjects } from "#queries/ListProjects";
import { ServerStatus } from "#queries/ServerStatus";
import { Component, Head, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { projectHref } from "../routes.ts";
import { backupLine } from "./footer.ts";
import { Shell } from "./Shell.ts";

// The All projects home page, at `/`: live claims across every project at the
// top when agents are running, active projects sorted by liveness and recency
// above the fold, and quiet (> 14 days untouched) projects as a compact grid
// below, with instant filtering and an Active / A–Z toggle.

export const ProjectsPageProps = Schema.Struct({
  host: Schema.String,
  /** The project the person came from, for the way back; null on a first visit. */
  from: Schema.NullOr(Schema.String),
});
export type ProjectsPageProps = typeof ProjectsPageProps.Type;

export const ProjectsPageModel = Schema.Struct({
  query: Schema.String,
  sort: Schema.Literals(["active", "name"]),
});
export type ProjectsPageModel = typeof ProjectsPageModel.Type;

export const ProjectsPageMessage = UiSchema.TaggedEnum({
  UpdatedQuery: { value: Schema.String },
  SelectedSort: { sort: Schema.Literals(["active", "name"]) },
});
export type ProjectsPageMessage = typeof ProjectsPageMessage.Type;

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export const ProjectsPageNoDeps = Html.component({
  name: "ProjectsPage",
  props: ProjectsPageProps,
  model: ProjectsPageModel,
  message: ProjectsPageMessage,
  reads: { shell: Shell },
  queries: {
    projects: { query: ListProjects, args: () => ({}) },
    status: { query: ServerStatus, args: () => ({}) },
  },
}).make({
  init: (): ProjectsPageModel => ({ query: "", sort: "active" }),
  update: {
    UpdatedQuery: ($, { value }) => $.evolve({ query: value }),
    SelectedSort: ($, { sort }) => $.evolve({ sort }),
  },
  head: () => [Head.title("Projects")],
  view: (h, model) => {
    const { host, from } = h.props;
    const now = h.reads.shell.now;
    const status = Option.getOrUndefined(AsyncResult.value(h.queries.status));
    const directory = backupLine(directoryBackup(status), now);

    const focusLine = (entry: ProjectEntry) => {
      const focus = entry.focus;
      if (focus === undefined) return null;
      const prefix = focus.live
        ? "In flight: "
        : focus.frontier === "reviewable"
          ? "Ready to review: "
          : "Active plan: ";
      const progress = focus.total > 0 ? ` (${focus.done}/${focus.total} done)` : "";
      return h.span
        .class("pfocus")
        .children(prefix, h.strong(`T${focus.id} ${focus.title}`), progress);
    };

    const projectCard = (entry: ProjectEntry) => {
      const current = entry.project === from;
      const live = isLiveProject(entry);
      const backup = projectBackup(status, entry.project);
      const backupWarn = backupNeedsYou(backup) ? backupLine(backup, now) : undefined;
      const counts = entry.counts;
      const reviewable = counts?.reviewable ?? 0;
      const otherNeedsYou = Math.max(0, (counts?.needs_you ?? 0) - reviewable);
      return h.div
        .key(entry.project)
        .class("pcard", live && "is-live", current && "on")
        .children(
          ProjectAvatar(h, entry.project, true),
          h.div.class("pbody").children(
            h.div
              .class("ptop")
              .children(
                h.a.class("pname").attr("href", projectHref(entry.project)).children(entry.project),
                entry.aliases.length > 0 && h.small(`also ${entry.aliases.join(", ")}`),
                current && h.span.class("pcur").children("current"),
              ),
            focusLine(entry),
            h.div.class("pst").children(
              counts === undefined
                ? h.span("Its database couldn't be read.")
                : [
                    counts.claimed > 0 &&
                      h.a
                        .class("ppill", "agent")
                        .attr("href", projectHref(entry.project, "claimed"))
                        .children(
                          h.span.class("pdot", "agent").attr("aria-hidden", "true"),
                          `${counts.claimed} claimed`,
                        ),
                    counts.ready > 0 &&
                      h.a
                        .class("ppill", "ready")
                        .attr("href", projectHref(entry.project, "ready"))
                        .children(`${counts.ready} ready`),
                    reviewable > 0 &&
                      h.a
                        .class("ppill", "you")
                        .attr("href", projectHref(entry.project, "needs-you"))
                        .children(plural(reviewable, "needs review", "need review")),
                    otherNeedsYou > 0 &&
                      h.a
                        .class("ppill", "you-soft")
                        .attr("href", projectHref(entry.project, "needs-you"))
                        .children(
                          reviewable > 0
                            ? `${otherNeedsYou} more need you`
                            : plural(otherNeedsYou, "needs you", "need you"),
                        ),
                    counts.inbox > 0 &&
                      h.a
                        .class("ppill", "neutral")
                        .attr("href", projectHref(entry.project, "inbox"))
                        .children(`${counts.inbox} inbox`),
                  ],
            ),
          ),
          h.div
            .class("pside")
            .children(
              live
                ? [
                    h.span.class("plive").children("Live now"),
                    entry.updated_at !== undefined && h.span(timeAgo(entry.updated_at, now)),
                  ]
                : entry.updated_at !== undefined &&
                    h.span.class("pwhen").children(timeAgo(entry.updated_at, now)),
              backupWarn !== undefined &&
                h.span.class("warn").attr("title", backupWarn.title).children(backupWarn.text),
            ),
        );
    };

    const quietRow = (entry: ProjectEntry) => {
      const current = entry.project === from;
      const counts = entry.counts;
      const backup = projectBackup(status, entry.project);
      const stale = backupNeedsYou(backup);
      const meta = [
        entry.updated_at !== undefined ? timeAgo(entry.updated_at, now) : "no activity",
        counts !== undefined && counts.ready > 0 ? `${counts.ready} ready` : "",
        counts !== undefined && counts.reviewable > 0
          ? plural(counts.reviewable, "needs review", "need review")
          : counts !== undefined && counts.inbox > 0
            ? `${counts.inbox} inbox`
            : "",
      ]
        .filter((part) => part !== "")
        .join(" · ");
      return h.a
        .key(entry.project)
        .class("qrow", current && "on")
        .attr("href", projectHref(entry.project))
        .children(
          ProjectAvatar(h, entry.project),
          h.span.class("qname").children(entry.project),
          h.span
            .class("qmeta")
            .children(
              stale && h.span.class("warn").attr("title", "The backup is stale").children("! "),
              meta,
            ),
        );
    };

    const sortButton = (sort: ProjectSort, label: string) =>
      h.button
        .class("sbtn", model.sort === sort && "on")
        .attr("aria-pressed", model.sort === sort ? "true" : "false")
        .on("click", ProjectsPageMessage.SelectedSort({ sort }))
        .children(label);

    return h.main.class("ppage").children(
      h.div.class("pin").children(
        h.header.children(
          h.span.class("mark").attr("aria-hidden", "true").children("r"),
          h.b("rotta"),
          h.span.class("srv").children(host),
          h.span.class("sp"),
          from !== null &&
            h.a.class("btn").attr("href", projectHref(from)).children(`Back to ${from}`),
        ),
        AsyncResult.match(h.queries.projects, {
          onInitial: () => h.p.class("lede").children("Loading projects…"),
          onFailure: () =>
            h.p.class("lede").attr("role", "alert").children("The projects couldn't be loaded."),
          onSuccess: ({ value: { projects } }) => {
            const matches = matchProjects(projects, model.query, model.sort);
            const claims = model.query.trim() === "" ? runningClaims(projects) : [];
            const totalClaimed = projects.reduce(
              (sum, entry) => sum + (entry.counts?.claimed ?? 0),
              0,
            );
            const totalLiveProjects = projects.filter(isLiveProject).length;
            const splitByActivity = model.sort === "active" && model.query.trim() === "";
            const active = splitByActivity
              ? matches.filter((entry) => !isQuietProject(entry, now))
              : matches;
            const quiet = splitByActivity
              ? matches.filter((entry) => isQuietProject(entry, now))
              : [];
            const staleBackups = projects.filter((entry) =>
              backupNeedsYou(projectBackup(status, entry.project)),
            ).length;
            const hasBackups =
              status !== undefined && status.backups.some((entry) => "project" in entry);

            return h.div.class("pwrap").children(
              h.div.class("ptoolbar").children(
                h.h1("Projects", h.span(String(projects.length))),
                projects.length > 0 &&
                  h.div.class("pcontrols").children(
                    h.input
                      .class("pfilter")
                      .attr("placeholder", "Filter projects…")
                      .attr("aria-label", "Filter projects")
                      .attr("autocomplete", "off")
                      .value(model.query)
                      .on("input", ({ value }) => ProjectsPageMessage.UpdatedQuery({ value })),
                    h.div
                      .class("psort")
                      .attr("role", "group")
                      .attr("aria-label", "Sort projects")
                      .children(sortButton("active", "Active"), sortButton("name", "A–Z")),
                  ),
              ),
              claims.length > 0 &&
                h.section
                  .class("runstrip")
                  .attr("aria-label", "Running now")
                  .children(
                    h.div
                      .class("runhead")
                      .children(
                        h.span.class("pdot", "agent", "pulse").attr("aria-hidden", "true"),
                        `Running now · ${plural(totalClaimed, "active claim", "active claims")} across ${plural(totalLiveProjects, "project", "projects")}${claims.length < totalClaimed ? ` · showing newest ${claims.length}` : ""}`,
                      ),
                    h.div.class("runrows").children(
                      claims.map(({ project, claim }) =>
                        h.a
                          .key(`${project}-${claim.id}`)
                          .class("runrow")
                          .attr("href", projectHref(project, "activity", claim.id))
                          .children(
                            h.span.class("pchip").children(project),
                            h.span
                              .class("runtitle")
                              .children(
                                ThingId(h, claim.id),
                                " ",
                                claim.title,
                                claim.parent_title !== undefined &&
                                  h.span.class("runpar").children(` · in ${claim.parent_title}`),
                              ),
                            h.span
                              .class("runmeta")
                              .children(
                                ActorName(h, claim.claimed_by),
                                h.span(heldFor(claim.claimed_at, now)),
                              ),
                          ),
                      ),
                    ),
                  ),
              projects.length === 0
                ? h.p
                    .class("empty")
                    .children(h.b("No projects yet"), "An agent’s first write creates a project.")
                : matches.length === 0
                  ? h.p
                      .class("empty")
                      .children(
                        h.b("No matching projects"),
                        `Nothing matches “${model.query.trim()}”.`,
                      )
                  : splitByActivity && active.length > 0 && quiet.length > 0
                    ? [
                        h.h2
                          .key("h-active")
                          .class("psec")
                          .children(h.b("Active"), ` ${active.length}`, h.i),
                        h.div.key("l-active").class("plist").children(active.map(projectCard)),
                        h.h2
                          .key("h-quiet")
                          .class("psec")
                          .children(h.b("Quiet · untouched over 14 days"), ` ${quiet.length}`, h.i),
                        h.div.key("l-quiet").class("qgrid").children(quiet.map(quietRow)),
                      ]
                    : h.div.class("plist").children(matches.map(projectCard)),
              h.p
                .class("pnote")
                .children(
                  [
                    directory === undefined ? "" : `${directory.text} (directory)`,
                    hasBackups
                      ? staleBackups === 0
                        ? "All project backups current"
                        : `${plural(staleBackups, "stale project backup", "stale project backups")}`
                      : "",
                    "An agent’s first write creates a project.",
                  ]
                    .filter((part) => part !== "")
                    .join(" · "),
                ),
            );
          },
        }),
      ),
    );
  },
});

export const ProjectsPage = ProjectsPageNoDeps.pipe(
  Component.provide([ListProjects.layer, ServerStatus.layer]),
);
