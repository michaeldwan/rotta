import { thingsWorker } from "@things/worker/config";
import { defineConfig } from "cf/config";
import { options } from "./things.ts";

export default defineConfig({ worker: thingsWorker(options, "./worker.ts") });
