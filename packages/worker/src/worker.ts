// Local entrypoint used by worker-dev, web-dev and the test Workers.
import { access } from "./access.ts";
import { createWorker } from "./index.ts";

const rotta = createWorker({ name: "rotta", auth: access() });
export const { Project, Directory, BackupAdmin } = rotta;
export default rotta.worker;
