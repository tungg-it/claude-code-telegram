#!/usr/bin/env bun
// Stdio MCP server spawned BY Claude Code (via --mcp-config) for one task.
// Claude calls `approve` through --permission-prompt-tool whenever a tool needs permission;
// we forward the request to the daemon's loopback bridge, which asks the user on Telegram
// and blocks until they answer or the approval expires. Any failure => deny.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const url = process.env.AGENT_TELE_BRIDGE_URL ?? "";
const token = process.env.AGENT_TELE_BRIDGE_TOKEN ?? "";
const taskId = process.env.AGENT_TELE_TASK_ID ?? "";

const deny = (message: string) => ({ content: [{ type: "text" as const, text: JSON.stringify({ behavior: "deny", message }) }] });

const server = new McpServer({ name: "agenttele", version: "0.1.0" });
server.registerTool(
  "approve",
  {
    description: "Internal: relays Claude Code permission prompts to the user's Telegram. Do not call directly.",
    inputSchema: { tool_name: z.string(), input: z.unknown(), tool_use_id: z.string().optional() },
  },
  async ({ tool_name, input, tool_use_id }) => {
    try {
      const res = await fetch(`${url}/approval`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ taskId, toolName: tool_name, input, toolUseId: tool_use_id ?? null }),
      });
      if (!res.ok) return deny(`Approval bridge error ${res.status}`);
      const d = (await res.json()) as { behavior: "allow" | "deny"; message?: string };
      if (d.behavior === "allow") {
        return { content: [{ type: "text" as const, text: JSON.stringify({ behavior: "allow", updatedInput: input }) }] };
      }
      return deny(d.message ?? "Rejected by user");
    } catch (e) {
      return deny(`Approval bridge unreachable: ${String(e)}`);
    }
  },
);
await server.connect(new StdioServerTransport());
