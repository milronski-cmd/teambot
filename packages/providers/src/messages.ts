import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";
import { jsonSchema, tool, type ModelMessage, type ToolSet } from "ai";
import type { ChatPart, GenerateRequest, ToolSpec } from "@teambot/contracts";
import { InvalidRequestError } from "./errors.ts";

const PROVIDER_SAFE_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * Provider APIs only accept [a-zA-Z0-9_-]{1,64} as tool names; TeamBot tool ids ("mcp:gsc:query") do not
 * fit. The mapping is deterministic so tool calls in the history map to the same name on every turn.
 */
export function toolNameFor(toolId: string): string {
  if (PROVIDER_SAFE_NAME.test(toolId)) return toolId;
  const base = toolId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 55);
  return `${base}_${createHash("sha256").update(toolId).digest("hex").slice(0, 8)}`;
}

export interface PreparedPrompt {
  instructions?: string;
  messages: ModelMessage[];
  tools?: ToolSet;
  /** Provider tool name -> TeamBot tool id. */
  toolIds: Map<string, string>;
}

type JsonValue = null | string | number | boolean | JsonValue[] | { [k: string]: JsonValue };

function toJsonValue(v: unknown): JsonValue {
  if (v === undefined) return null;
  return JSON.parse(JSON.stringify(v)) as JsonValue;
}

function toolOutput(output: unknown, isError: boolean | undefined) {
  if (typeof output === "string") return isError ? ({ type: "error-text", value: output } as const) : ({ type: "text", value: output } as const);
  const value = toJsonValue(output);
  return isError ? ({ type: "error-json", value } as const) : ({ type: "json", value } as const);
}

/** Larger files are refused: every provider rejects them anyway, after the upload. */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

const inside = (dir: string, file: string): boolean => {
  const rel = relative(dir, file);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};

async function realOrUndefined(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch {
    return undefined;
  }
}

/**
 * Security invariant: an image is read only when its real path (symlinks and junctions resolved) lies inside one
 * of the directories the composition root allows (attachments, agent workspaces). Without allowed directories no
 * image is read, so a model or a message can never make the gateway upload an arbitrary local file.
 */
async function imagePart(p: Extract<ChatPart, { type: "image" }>, imageDirs: readonly string[]) {
  if (!p.mime.toLowerCase().startsWith("image/")) throw new InvalidRequestError(`image part has mime type ${p.mime}, expected image/*`);
  const file = isAbsolute(p.path) ? await realOrUndefined(p.path) : undefined;
  if (!file) throw new InvalidRequestError(`image ${p.path} does not exist or is not an absolute path`);
  const dirs = (await Promise.all(imageDirs.map(realOrUndefined))).filter((d): d is string => !!d);
  if (!dirs.some((d) => inside(d, file))) throw new InvalidRequestError(`image ${p.path} is outside the directories images may be read from`);
  const info = await stat(file);
  if (!info.isFile()) throw new InvalidRequestError(`image ${p.path} is not a file`);
  if (info.size > MAX_IMAGE_BYTES) throw new InvalidRequestError(`image ${p.path} is larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MB`);
  return { type: "image" as const, image: new Uint8Array(await readFile(file)), mediaType: p.mime };
}

function toolResultPart(p: Extract<ChatPart, { type: "tool-result" }>, toolIds: Map<string, string>) {
  const toolName = toolNameFor(p.toolId);
  toolIds.set(toolName, p.toolId);
  return { type: "tool-result" as const, toolCallId: p.callId, toolName, output: toolOutput(p.output, p.isError) };
}

/** Converts the contract's ChatMessage list into AI SDK model messages, tools and instructions. */
export async function preparePrompt(req: Pick<GenerateRequest, "system" | "messages" | "tools">, opts: { imageDirs?: readonly string[] } = {}): Promise<PreparedPrompt> {
  const toolIds = new Map<string, string>();
  const system: string[] = req.system?.trim() ? [req.system] : [];
  const messages: ModelMessage[] = [];

  for (const m of req.messages) {
    const results = m.parts.filter((p) => p.type === "tool-result").map((p) => toolResultPart(p, toolIds));
    const rest = m.parts.filter((p) => p.type !== "tool-result");
    switch (m.role) {
      case "system": {
        for (const p of rest) {
          if (p.type !== "text") throw new InvalidRequestError(`system messages may only contain text, got ${p.type}`);
          system.push(p.text);
        }
        break;
      }
      case "user": {
        const content = [];
        for (const p of rest) {
          if (p.type === "text") content.push({ type: "text" as const, text: p.text });
          else if (p.type === "image") content.push(await imagePart(p, opts.imageDirs ?? []));
          else throw new InvalidRequestError(`user messages may not contain ${p.type} parts`);
        }
        if (results.length > 0) messages.push({ role: "tool", content: results });
        if (content.length > 0) messages.push({ role: "user", content });
        break;
      }
      case "assistant": {
        const content = [];
        for (const p of rest) {
          if (p.type === "text") content.push({ type: "text" as const, text: p.text });
          else if (p.type === "tool-call") {
            const toolName = toolNameFor(p.toolId);
            toolIds.set(toolName, p.toolId);
            content.push({ type: "tool-call" as const, toolCallId: p.callId, toolName, input: p.input });
          } else throw new InvalidRequestError(`assistant messages may not contain ${p.type} parts`);
        }
        if (content.length > 0) messages.push({ role: "assistant", content });
        if (results.length > 0) messages.push({ role: "tool", content: results });
        break;
      }
      case "tool": {
        if (rest.length > 0) throw new InvalidRequestError("tool messages may only contain tool-result parts");
        if (results.length > 0) messages.push({ role: "tool", content: results });
        break;
      }
    }
  }

  let tools: ToolSet | undefined;
  if (req.tools && req.tools.length > 0) {
    tools = {};
    for (const spec of req.tools) {
      const name = toolNameFor(spec.id);
      const existing = toolIds.get(name);
      if (existing !== undefined && existing !== spec.id) throw new InvalidRequestError(`tool ids ${existing} and ${spec.id} map to the same name`);
      toolIds.set(name, spec.id);
      tools[name] = tool({ description: spec.description, inputSchema: jsonSchema(objectSchema(spec)) });
    }
  }

  const instructions = system.join("\n\n").trim();
  return { ...(instructions ? { instructions } : {}), messages, ...(tools ? { tools } : {}), toolIds };
}

function objectSchema(spec: ToolSpec): Record<string, unknown> {
  const s = spec.inputSchema;
  return s && typeof s === "object" && Object.keys(s).length > 0 ? s : { type: "object", properties: {} };
}
