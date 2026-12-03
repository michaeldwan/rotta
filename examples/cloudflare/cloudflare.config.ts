import { rottaWorker } from "@rotta/worker/config";
import { defineConfig } from "cf/config";
import { options } from "./rotta.ts";

export default defineConfig({ worker: rottaWorker(options, "./worker.ts") });
