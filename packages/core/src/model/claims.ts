import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { type Actor, normalizeActor } from "../Actor.ts";
import { ClaimHeldError, ValidationError } from "../errors.ts";
import type { ThingId } from "../ThingId.ts";
import type { ClaimOutput } from "../tools/outputs.ts";
import { actorField, actorJson, recordActor } from "./actors.ts";
import { formatMs } from "./records.ts";
import { loadThingRow, resolveThingId } from "./things.ts";
import { isTerminal } from "./validate.ts";

// Claims: a thing is in use by whoever holds the token the server issued when
// it was claimed. A claim changes neither the thing nor its frontier; it only
// takes the thing out of plain `ready`. The token is compared on re-claim and
// release and never shown by a read.
//
// A claim is a lease: it expires CLAIM_LEASE_MS after the last call that
// carried its token. Any call with a token renews every claim the token holds,
// including an expired one nobody has taken since. An expired claim counts for
// nothing: reads show the thing unclaimed, ready offers it, and another token
// can claim it, which replaces the row. Until then the expired row stays.

/** How long a claim lasts after the last call carrying its token. */
export const CLAIM_LEASE_MS = 30 * 60 * 1000;

const tokenPrefix = "claim_";
/** Lowercase Crockford base32. */
const alphabet = "0123456789abcdefghjkmnpqrstvwxyz";
/** What the server issues: the prefix, then 16 random bytes as 26 base32 characters. */
const tokenPattern = /^claim_[0-9a-hjkmnp-tv-z]{26}$/;

/** A fresh token: "claim_" and 128 random bits in lowercase Crockford base32. */
export const mintClaimToken = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    // Only the bits not yet written matter, never more than 12.
    value = ((value << 8) | byte) & 0xfff;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return tokenPrefix + out;
};

/**
 * Refuses a presented token the server couldn't have issued, so a placeholder a
 * model makes up ("none", a thing id) doesn't become a holder another caller
 * could make up too.
 */
const validateToken = (token: string) =>
  tokenPattern.test(token)
    ? Effect.void
    : Effect.fail(
        new ValidationError({
          field: "token",
          reason: `${JSON.stringify(token)} is not a claim token: pass the token a claim returned, or none to get a new one`,
        }),
      );

/**
 * Renews every claim token holds, expired ones included, to a full lease from
 * at, refusing a token the server couldn't have issued. A token holding
 * nothing renews nothing.
 */
export const renewClaims = (token: string, at: number) =>
  Effect.gen(function* () {
    yield* validateToken(token);
    const sql = yield* SqlClient;
    yield* sql`UPDATE claims SET expires_at = ${at + CLAIM_LEASE_MS} WHERE token = ${token}`;
  });

/**
 * Refuses when another token holds a live claim on the thing at `at`. An
 * unclaimed thing, or one whose claim has expired, passes.
 */
const checkHolder = (thing: ThingId, token: string, at: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const [held] = yield* sql<{ readonly token: string; readonly claimed_by: string | null }>`
      SELECT token, ${sql.literal(actorJson("claimed_by"))} AS claimed_by
      FROM claims WHERE thing_id = ${thing} AND expires_at > ${at}
    `;
    if (held !== undefined && held.token !== token) {
      return yield* new ClaimHeldError({
        thing_id: thing,
        ...actorField("claimed_by", held.claimed_by),
      });
    }
  });

/**
 * Claims a live, open thing for the holder of token, minting one when none is
 * given, with a lease from at, recording actor as who claimed it. Re-claiming
 * with the token that holds it succeeds and keeps claimed_at, the time it was
 * first taken (and records actor as its claimed_by); any other token,
 * or none, is refused while the claim is live, and replaces it once it has
 * expired. A blocked thing can be claimed; a done or canceled one can't. The
 * caller has checked the token. Run it inside a write transaction so the
 * holder check and the write can't interleave with another caller's.
 */
export const claimThing = (ref: number, token: string | undefined, actor: Actor, at: number) =>
  Effect.gen(function* () {
    const id = yield* resolveThingId(ref);
    const row = yield* loadThingRow(id);
    if (isTerminal(row.status)) {
      return yield* new ValidationError({
        field: "id",
        reason: `#${id} is ${row.status}: a terminal thing cannot be claimed`,
      });
    }
    const holder = token ?? mintClaimToken();
    yield* checkHolder(id, holder, at);
    const sql = yield* SqlClient;
    const claimedBy = yield* recordActor(actor);
    const parts = normalizeActor(actor);
    const [held] = yield* sql<{ readonly claimed_at: number; readonly expires_at: number }>`
      INSERT INTO claims (thing_id, token, claimed_at, claimed_by, expires_at)
      VALUES (${id}, ${holder}, ${at}, ${claimedBy}, ${at + CLAIM_LEASE_MS})
      ON CONFLICT (thing_id) DO UPDATE SET
        claimed_at = CASE WHEN claims.token = excluded.token THEN claims.claimed_at ELSE excluded.claimed_at END,
        token = excluded.token, claimed_by = excluded.claimed_by, expires_at = excluded.expires_at
      RETURNING claimed_at, expires_at
    `;
    return {
      thing_id: id,
      token: holder,
      claimed_at: formatMs(held!.claimed_at),
      expires_at: formatMs(held!.expires_at),
      ...(parts === undefined ? {} : { claimed_by: parts }),
    } satisfies ClaimOutput;
  });

/**
 * Releases the claim on a live thing. With a token it releases only a claim
 * that token holds, refusing one another token holds live; without, it drops
 * the claim whoever holds it, which is how a lost token is recovered. An
 * unclaimed thing, or one whose expired claim another token holds, is not an
 * error, and that expired claim stays its holder's to renew. The caller has
 * checked the token.
 */
export const releaseThing = (ref: number, token: string | undefined, at: number) =>
  Effect.gen(function* () {
    const id = yield* resolveThingId(ref);
    const sql = yield* SqlClient;
    if (token === undefined) {
      yield* sql`DELETE FROM claims WHERE thing_id = ${id}`;
    } else {
      yield* checkHolder(id, token, at);
      yield* sql`DELETE FROM claims WHERE thing_id = ${id} AND token = ${token}`;
    }
    return { thing_id: id };
  });
