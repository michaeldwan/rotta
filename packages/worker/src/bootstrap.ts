// First-deployment placeholder: no identity, data, routes or bindings.
// It only lets the operator set secrets before deploying the real Worker.
export default {
  fetch: () => new Response("things isn't configured yet", { status: 503 }),
} satisfies ExportedHandler;
