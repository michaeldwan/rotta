// Local entrypoint used by worker-dev, worker-demo and the test Workers.
import { access } from "./access.ts";
import { createWorker } from "./index.ts";

const things = createWorker({ name: "things", auth: access() });
export const { Project, Directory, BackupAdmin } = things;
export default things.worker;
