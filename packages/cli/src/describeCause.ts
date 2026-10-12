/**
 * A failure's message with the messages of what caused it, such as an SQL
 * error's reason and the SQLite error under it.
 */
export const describeCause = (cause: unknown): string => {
  const messages: Array<string> = [];
  let next: unknown = cause;
  for (let depth = 0; typeof next === "object" && next !== null && depth < 5; depth++) {
    const { message } = next as { readonly message?: unknown };
    if (typeof message === "string" && message !== "" && !messages.includes(message)) {
      messages.push(message);
    }
    const { reason, cause: inner } = next as {
      readonly reason?: unknown;
      readonly cause?: unknown;
    };
    next = reason ?? inner;
  }
  return messages.length > 0 ? messages.join(": ") : String(cause);
};
