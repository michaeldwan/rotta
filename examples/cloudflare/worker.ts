import { createWorker } from "@rotta/worker";
import { options } from "./things.ts";

const things = createWorker(options);
export const { Project, Directory, BackupAdmin } = things;
export default things.worker;
