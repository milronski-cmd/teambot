import { createHash } from "node:crypto";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { CHANGE_PROPOSAL_FIELD, callFields, type Capability, type McpServerConfig, type ToolCallDescriber, type ToolDescriptor } from "@teambot/contracts";

export const DEFAULT_DEFER_THRESHOLD = 20;
const MAX_DESCRIPTION = 2_000;
const MAX_TEXT = 100_000;
const MAX_IMAGE_BYTES = 2_000_000;
const MAX_BINARY_TOTAL = 8_000_000;
const VALID_NAME = /^[^\s]{1,128}$/;

export const toolId = (serverId: string, toolName: string): string => `mcp:${serverId}:${toolName}`;

export function usableTools(settings: McpServerConfig, tools: Tool[]): Tool[] {
  const disabled = new Set(settings.disabledTools ?? []);
  const seen = new Set<string>();
  return tools.filter((t) => {
    if (typeof t.name !== "string" || !VALID_NAME.test(t.name) || disabled.has(t.name) || seen.has(t.name)) return false;
    seen.add(t.name);
    return true;
  });
}

export function isDeferred(settings: McpServerConfig, toolCount: number, threshold = DEFAULT_DEFER_THRESHOLD): boolean {
  return settings.deferTools ?? toolCount > threshold;
}

/**
 * Conservative labels: every MCP result is untrusted input, and a tool changes the outside world unless the server
 * marks it read-only (and the server's annotations are trusted at all; annotations are hints from the server).
 * requireChangeProposal: true = every tool that is not read-only, a list = exactly those tools.
 */
export function toDescriptor(settings: McpServerConfig, tool: Tool, deferred: boolean, defaultTimeoutMs?: number): ToolDescriptor {
  const readOnly = settings.trustAnnotations !== false && tool.annotations?.readOnlyHint === true;
  const capabilities: Capability[] = readOnly ? ["reads-untrusted"] : ["reads-untrusted", "external-change"];
  const description = (tool.description ?? tool.annotations?.title ?? tool.title ?? tool.name).trim();
  const rule = settings.requireChangeProposal;
  const requiresChangeProposal = Array.isArray(rule) ? rule.includes(tool.name) : rule === true && !readOnly;
  const timeoutMs = settings.callTimeoutMs ?? defaultTimeoutMs;
  return {
    id: toolId(settings.id, tool.name),
    name: tool.name,
    description: description.length > MAX_DESCRIPTION ? `${description.slice(0, MAX_DESCRIPTION)}…` : description,
    inputSchema: (tool.inputSchema ?? { type: "object" }) as Record<string, unknown>,
    capabilities,
    action: readOnly ? "read" : "write",
    source: `mcp:${settings.id}`,
    requiresChangeProposal,
    deferred,
    ...(timeoutMs ? { timeoutMs } : {}),
  };
}

/**
 * Approval-card phrase of an MCP tool's call: the tool's title (or name) and the server's label, then the main input
 * fields. The title is the server's own label for the tool, quoted as such; the gate's explanation still names the
 * tool id and its action.
 */
export function describeMcpCall(settings: Pick<McpServerConfig, "label">, tool: Pick<Tool, "name" | "title" | "annotations">): ToolCallDescriber {
  const label = (tool.annotations?.title ?? tool.title ?? tool.name).replace(/\s+/g, " ").trim().slice(0, 80) || tool.name;
  return (input, locale) => {
    const detail = callFields(input, 3, [CHANGE_PROPOSAL_FIELD]);
    const base = locale === "en" ? `use “${label}” from ${settings.label}` : `“${label}” van ${settings.label} gebruiken`;
    return detail ? `${base} (${detail})` : base;
  };
}

/**
 * Fingerprint of what a tool tells the model and how it is labelled: description, title, input schema and
 * annotations. A change of any of these after the tool was first seen holds the tool (rug-pull guard).
 */
export function definitionHash(tool: Tool): string {
  const relevant = { description: tool.description ?? null, title: tool.title ?? null, inputSchema: tool.inputSchema ?? null, annotations: tool.annotations ?? null };
  return createHash("sha256").update(canonicalJson(relevant)).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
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
