import { Clock, Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";

// A claim expires: expires_at is when, in Unix milliseconds, unless a call
// carrying its token renews it first. Its default, 0, reads as expired, so a
// row written without one holds nothing. A claim taken before claims expired gets
// a full lease from when this migration runs, so a run holding one when it
// lands isn't taken over before its next call can renew it. The lease length
// (30 minutes) is written out here, not imported, so this migration keeps
// doing what it did if the core's lease ever changes.
const leaseMs = 30 * 60 * 1000;

export default Effect.gen(function* () {
  const sql = yield* SqlClient;
  const now = yield* Clock.currentTimeMillis;
  yield* sql.unsafe(`ALTER TABLE claims ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0`);
  yield* sql`UPDATE claims SET expires_at = ${now + leaseMs}`;
});
