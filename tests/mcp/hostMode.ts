const host = process.env["THINGS_TEST_HOST"];
export const exampleHost =
  host === "example-node" ? "node" : host === "example-cloudflare" ? "cloudflare" : undefined;
export const hosted = exampleHost === "cloudflare" || host === "workers";
