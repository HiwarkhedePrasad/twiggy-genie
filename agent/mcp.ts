import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export interface McpToolDef {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

export interface McpCallResult {
  ok: boolean;
  isError: boolean;
  data: Record<string, any>;
}

export class McpConnection {
  private client: Client;
  private transport: StreamableHTTPClientTransport;

  private constructor(client: Client, transport: StreamableHTTPClientTransport) {
    this.client = client;
    this.transport = transport;
  }

  static async connect(url: string, token?: string): Promise<McpConnection> {
    const client = new Client({ name: "twiggy-genie-client", version: "1.1.0" });
    const transport = new StreamableHTTPClientTransport(
      new URL(url),
      token ? { requestInit: { headers: { Authorization: `Bearer ${token}` } } } : undefined,
    );
    await client.connect(transport);
    return new McpConnection(client, transport);
  }

  async listTools(): Promise<McpToolDef[]> {
    const res = await this.client.listTools();
    return res.tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema as Record<string, unknown>,
    }));
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult> {
    const res = await this.client.callTool({ name, arguments: args }, undefined, { timeout: 30000 });
    const content = (res as any).content as Array<{ type: string; text?: string }> | undefined;
    const text = content?.find((c) => c.type === "text")?.text;
    let data: Record<string, any> = {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { ok: !(res as any).isError, message: text };
      }
    } else if ((res as any).structuredContent) {
      data = (res as any).structuredContent as Record<string, any>;
    }
    const isError = Boolean((res as any).isError);
    return { ok: !isError && data.ok !== false, isError, data };
  }

  async close(): Promise<void> {
    try {
      await this.transport.close();
    } catch {
      /* ignore */
    }
    try {
      await this.client.close();
    } catch {
      /* ignore */
    }
  }
}
