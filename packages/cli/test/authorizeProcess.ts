// A relay's sign-in, as its own process, for the test of concurrent refreshes
// in credentials.test.ts: prints "ready", waits until the file named by its
// second argument exists, then authorizes for the URL in its first and prints
// the result as JSON.
import { existsSync } from "node:fs";
import { authorize } from "../src/credentials.ts";
import { runEffect } from "./services.ts";

const [url, go] = process.argv.slice(2) as [string, string];
process.stdout.write("ready\n");
while (!existsSync(go)) await new Promise((resolve) => setTimeout(resolve, 5));
process.stdout.write(`${JSON.stringify(await runEffect(authorize(url)))}\n`);
