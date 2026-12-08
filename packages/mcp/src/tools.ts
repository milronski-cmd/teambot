import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Capability, ToolDescriptor } from "@teambot/contracts";
import type { McpServerSettings } from "./types.ts";

export const DEFAULT_DEFER_THRESHOLD = 20;
const MAX_DESCRIPTION = 2_000;
const MAX_TEXT = 100_000;
const MAX_IMAGE_BYTES = 2_000_000;
const MAX_BINARY_TOTAL = 8_000_000;
const VALID_NAME = /^[^\s]{1,128}$/;

export const toolId = (serverId: string, toolName: string): string => `mcp:${serverId}:${toolName}`;

export function usableTools(settings: McpServerSettings, tools: Tool[]): Tool[] {
  const disabled = new Set(settings.disabledTools ?? []);
  const seen = new Set<string>();
  return tools.filter((t) => {
    if (typeof t.name !== "string" || !VALID_NAME.test(t.name) || disabled.has(t.name) || seen.has(t.name)) return false;
    seen.add(t.name);
    return true;
  });
}

export function isDeferred(settings: McpServerSettings, toolCount: number, threshold = DEFAULT_DEFER_THRESHOLD): boolean {
  return settings.deferTools ?? toolCount > threshold;
}

/**
 * Conservative labels: every MCP result is untrusted input, and a tool changes the outside world unless the server
 * marks it read-only (and the server's annotations are trusted at all; annotations are hints from the server).
 */
export function toDescriptor(settings: McpServerSettings, tool: Tool, deferred: boolean): ToolDescriptor {
  const readOnly = settings.trustAnnotations !== false && tool.annotations?.readOnlyHint === true;
  const capabilities: Capability[] = readOnly ? ["reads-untrusted"] : ["reads-untrusted", "external-change"];
  const description = (tool.description ?? tool.annotations?.title ?? tool.title ?? tool.name).trim();
  return {
    id: toolId(settings.id, tool.name),
    name: tool.name,
    description: description.length > MAX_DESCRIPTION ? `${description.slice(0, MAX_DESCRIPTION)}…` : description,
    inputSchema: (tool.inputSchema ?? { type: "object" }) as Record<string, unknown>,
    capabilities,
    action: readOnly ? "read" : "write",
    source: `mcp:${settings.id}`,
    requiresChangeProposal: false,
    deferred,
  };
}

export class McpToolError extends Error {
  readonly result: McpToolOutput;
  constructor(result: McpToolOutput) {
    super(result.text || "MCP tool reported an error");
    this.name = "McpToolError";
    this.result = result;
  }
}

export interface McpToolOutput {
  /** All text content joined. */
  text: string;
  structuredContent?: Record<string, unknown>;
  /** Non-text blocks (images, resources), size-capped. */
  content?: unknown[];
  truncated?: boolean;
}

/** Turns an MCP CallToolResult into the gate's handler output; an isError result becomes a thrown McpToolError. */
export function shapeResult(result: CallToolResult | { toolResult: unknown }): McpToolOutput {
  if ("toolResult" in result) return { text: typeof result.toolResult === "string" ? result.toolResult : JSON.stringify(result.toolResult) };
  const texts: string[] = [];
  const other: unknown[] = [];
  let binaryBytes = 0;
  const fits = (base64: string): boolean => {
    const bytes = base64.length * 0.75;
    if (bytes > MAX_IMAGE_BYTES || binaryBytes + bytes > MAX_BINARY_TOTAL) return false;
    binaryBytes += bytes;
    return true;
  };
  for (const block of result.content ?? []) {
    if (block.type === "text") texts.push(block.text);
    else if ((block.type === "image" || block.type === "audio") && !fits(block.data)) {
      other.push({ type: block.type, mimeType: block.mimeType, omitted: "too large" });
    } else if (block.type === "resource" && "text" in block.resource) {
      texts.push(block.resource.text);
    } else if (block.type === "resource" && "blob" in block.resource && !fits(block.resource.blob)) {
      other.push({ type: "resource", uri: block.resource.uri, mimeType: block.resource.mimeType, omitted: "too large" });
    } else {
      other.push(block);
    }
  }
  let text = texts.join("\n");
  let truncated = false;
  if (text.length > MAX_TEXT) {
    text = text.slice(0, MAX_TEXT);
    truncated = true;
  }
  const out: McpToolOutput = { text };
  if (result.structuredContent) out.structuredContent = result.structuredContent;
  if (other.length > 0) out.content = other;
  if (truncated) out.truncated = true;
  if (result.isError) throw new McpToolError(out);
  return out;
}
