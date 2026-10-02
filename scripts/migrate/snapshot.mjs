// node --no-warnings snapshot.mjs [store dir]
// Makes a consistent copy of the live Go things.db (VACUUM INTO, safe with WAL
// and a running server) at <dir>/backups/things-<UTC time>-migrate.db and prints its path.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { storeDir } from "./lib.mjs";

const dir = storeDir(process.argv[2]);
const live = join(dir, "things.db");
if (!existsSync(live)) {
  console.error(`no Go store at ${live}`);
  process.exit(1);
}
const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
mkdirSync(join(dir, "backups"), { recursive: true });
const out = join(dir, "backups", `things-${stamp}-migrate.db`);
const db = new DatabaseSync(live, { readOnly: true });
db.exec(`VACUUM INTO '${out.replaceAll("'", "''")}'`);
db.close();
console.log(out);
