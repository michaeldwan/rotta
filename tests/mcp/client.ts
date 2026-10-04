export const protocolVersion = "2026-07-28";
export const defaultClientInfo: ClientInfo = { name: "claude-code", version: "mcp-suite" };

export interface ClientInfo {
  name: string;
  version: string;
}

/** Who made a write, as a by-field holds it: the parts that are set. */
export type Actor = Partial<Record<"user" | "host" | "agent" | "model" | "session", string>>;

// A refusal: one JSON object with its code, message, and the fields that
// locate and explain it.
export interface ToolError {
  code: string;
  message: string;
  // oxlint-disable-next-line typescript/no-explicit-any
  [key: string]: any;
}

export interface ToolResult<T> {
  isError: boolean;
  data: T | undefined;
  text: string;
  refusal: ToolError | undefined;
}

interface WireToolResult {
  isError?: boolean;
  structuredContent?: unknown;
  content: { type: string; text?: string }[];
}

export class HTTPError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: string,
  ) {
    super(`MCP HTTP ${status}: ${body}`);
  }
}

export class RPCError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: unknown,
  ) {
    super(message);
  }
}

// The header naming the project a request works in. A request without it
// reaches the server a session gets when it names no project.
export function projectHeaders(project: string | undefined): Record<string, string> {
  return project === undefined ? {} : { "X-Things-Project": project };
}

// Transport tests can override headers without duplicating the normal request.
export function post(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
}

// Every field of a thing as list and tree return it, for `fields`.
export const thingFields = [
  "id",
  "title",
  "status",
  "frontier",
  "frontier_reasons",
  "claimed",
  "claim",
  "stale",
  "type",
  "subtype",
  "body",
  "goals",
  "tags",
  "properties",
  "edges",
  "parent_ids",
  "created_at",
  "updated_at",
  "created_by",
  "updated_by",
];
// Every field of a row ready returns.
export const readyFields = [...thingFields, "unblocks"];

// A client of the server at `url` working in `project`, or in none, sending
// `headers` too on every request, as a harness sends its X-Things-* headers.
export function createClient(
  url: string,
  project: string | undefined,
  headers: Record<string, string> = {},
) {
  let nextID = 0;

  async function request<T>(
    method: string,
    params: Record<string, unknown> = {},
    clientInfo = defaultClientInfo,
  ): Promise<T> {
    const response = await post(
      url,
      {
        jsonrpc: "2.0",
        id: ++nextID,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": protocolVersion,
            "io.modelcontextprotocol/clientInfo": clientInfo,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      },
      {
        ...headers,
        ...projectHeaders(project),
        "MCP-Protocol-Version": protocolVersion,
        "Mcp-Method": method,
        ...(typeof params.name === "string" ? { "Mcp-Name": params.name } : {}),
      },
    );
    const text = await response.text();
    if (!response.ok) throw new HTTPError(response.status, text);
    const envelope = JSON.parse(text) as {
      result?: T;
      error?: { code: number; message: string; data?: unknown };
    };
    if (envelope.error)
      throw new RPCError(envelope.error.code, envelope.error.message, envelope.error.data);
    if (envelope.result === undefined) throw new Error(`MCP ${method} returned no result: ${text}`);
    return envelope.result;
  }

  async function callTool<T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown> = {},
    clientInfo = defaultClientInfo,
  ): Promise<ToolResult<T>> {
    const result = await request<WireToolResult>(
      "tools/call",
      { name, arguments: args },
      clientInfo,
    );
    const text = result.content
      .filter((block) => block.type === "text")
      .map((block) => block.text ?? "")
      .join("\n");
    if (result.isError) {
      return { isError: true, data: undefined, text, refusal: JSON.parse(text) as ToolError };
    }
    const data = result.structuredContent ?? (name === "prime" ? text : JSON.parse(text));
    return { isError: false, data: data as T, text, refusal: undefined };
  }

  // Use callTool for refusals; tool makes a failed setup call fail the test immediately.
  async function tool<T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown> = {},
    clientInfo = defaultClientInfo,
  ): Promise<T> {
    const result = await callTool<T>(name, args, clientInfo);
    if (result.isError || result.data === undefined) throw new Error(`${name}: ${result.text}`);
    return result.data;
  }

  // Runs a write that returns a thing (create, update, close, ...) and reads the thing back
  // whole, with the write's effects when it had any: writes return only their
  // working view.
  async function write<T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown> = {},
    clientInfo = defaultClientInfo,
  ): Promise<T> {
    const result = await tool<{ id: number; effects?: unknown }>(name, args, clientInfo);
    const shown = await tool<{ items: Record<string, unknown>[] }>(
      "show",
      { ids: [result.id], fields: thingFields },
      clientInfo,
    );
    const thing = shown.items[0];
    return (result.effects === undefined ? thing : { ...thing, effects: result.effects }) as T;
  }

  return { request, callTool, tool, write };
}

export type MCPClient = ReturnType<typeof createClient>;
