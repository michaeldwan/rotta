import { createWorker } from "@michaeldwan/rotta-worker";
import { options } from "./rotta.ts";

const rotta = createWorker(options);
export const { Project, Directory, BackupAdmin } = rotta;
export default rotta.worker;
