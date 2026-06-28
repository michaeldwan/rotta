import { ensureHostThingsBinary } from "./src/things-binary.js";

export default async function setup(): Promise<void> {
  process.env.THINGS_EVAL_HOST_THINGS_BIN = await ensureHostThingsBinary();
  console.warn("[eval] host things binary built");
}
