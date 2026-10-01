import { Effect } from "effect";

const encoder = new TextEncoder();

/**
 * A goal's `content_digest`: the first 128 bits of SHA-256 over `outcome`, a
 * NUL byte, and `verification`. The NUL keeps the split unambiguous ("ab" + "c"
 * and "a" + "bc" hash differently). A stamp stores the digest it blessed as
 * `bound_digest`; `goals_current` reads the goal as edited when they differ.
 */
export const contentDigest = (outcome: string, verification: string) =>
  Effect.promise(async () => {
    const outcomeBytes = encoder.encode(outcome);
    const verificationBytes = encoder.encode(verification);
    const input = new Uint8Array(outcomeBytes.length + 1 + verificationBytes.length);
    input.set(outcomeBytes, 0);
    input.set(verificationBytes, outcomeBytes.length + 1);
    const hash = await crypto.subtle.digest("SHA-256", input);
    return new Uint8Array(hash, 0, 16).slice();
  });
