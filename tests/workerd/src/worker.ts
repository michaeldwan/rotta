// A Worker with one SQLite-backed Durable Object class, the shape the
// Cloudflare host will give each project. The tests drive it with
// runInDurableObject; it has no behavior of its own.
import { DurableObject } from "cloudflare:workers";

export class ProjectStore extends DurableObject {}

export default {
  fetch: () => new Response(null, { status: 404 }),
} satisfies ExportedHandler;
