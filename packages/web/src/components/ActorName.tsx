import { For, Show } from "solid-js";
import type { Actor } from "../types";
import { actorPieces, actorTitle } from "../actor";
import styles from "./ActorName.module.css";

// ActorName is who made a write in its compact form (actor.ts), `md@maco
// claude-code claude-opus-4-5 …7c9a2b`, each part in its own tone so the
// person, the machine, the program they worked through and its model and
// session read apart. The tooltip lists every part in full, so a shortened
// session id or model stays reachable. It renders nothing for an actor with no
// parts set; the caller decides whether to say "unknown".
export function ActorName(props: { actor: Actor | undefined }) {
  const pieces = () => actorPieces(props.actor);
  return (
    <Show when={pieces().length > 0}>
      <span class={styles.actor} title={actorTitle(props.actor)}>
        <For each={pieces()}>
          {(piece) => (
            <>
              {piece.before}
              <span class={styles[piece.part]} data-part={piece.part}>
                {piece.text}
              </span>
            </>
          )}
        </For>
      </span>
    </Show>
  );
}
