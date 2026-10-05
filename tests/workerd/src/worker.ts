// A Worker with SQLite-backed Durable Object classes, the shapes the
// Cloudflare host will give each project and the directory. The tests drive
// them with runInDurableObject; they have no behavior of their own.
import { DurableObject } from "cloudflare:workers";

export class ProjectStore extends DurableObject {}

export class DirectoryStore extends DurableObject {}

export default {
  fetch: () => new Response(null, { status: 404 }),
} satisfies ExportedHandler;
