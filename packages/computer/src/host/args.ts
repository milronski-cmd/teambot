// Adapted from OpenMausBot electron/lent-screen-tools.mjs (Apache-2.0, Copyright Milind Soni and OpenMausBot contributors)
// Argument names and types of cua-driver 0.63.3 (`describe` schemas), limited to what TeamBot's host tools offer.
// Only listed arguments reach the driver: nothing that names a path, command line or port.
import { z } from "zod";

const id = z.string().min(1).max(200);
const int = z.number().int();
const num = z.number().finite();
const keys = z.array(z.string().min(1).max(100)).max(20);
const delivery = z.enum(["background", "foreground"]);
const scope = z.enum(["window", "desktop"]);

const target = { pid: int.optional(), window_id: int.optional(), session: id.optional() };
const element = { element_token: id.optional() };
const at = { x: num.optional(), y: num.optional() };

const atOrElement = (a: { element_token?: string | undefined; x?: number | undefined; y?: number | undefined }) =>
  a.element_token !== undefined || (a.x !== undefined && a.y !== undefined);

export const screenshotArgs = z.strictObject({});

export const accessibilityArgs = z
  .strictObject({
    ...target,
    capture_mode: z.enum(["ax", "vision"]).optional(),
    include_screenshot: z.boolean().optional(),
    max_depth: int.min(1).max(100).optional(),
    max_elements: int.min(1).max(5000).optional(),
    query: z.string().max(1000).optional(),
  })
  .refine((a) => (a.pid === undefined) === (a.window_id === undefined), "give pid and window_id together (one window), or neither (the whole desktop)")
  .refine((a) => a.pid !== undefined || Object.keys(a).length === 0, "options only apply to one window: give pid and window_id");

export const clickArgs = z
  .strictObject({
    ...target,
    ...element,
    ...at,
    action: z.enum(["press", "show_menu", "pick", "confirm", "cancel", "open"]).optional(),
    button: z.enum(["left", "right", "middle"]).optional(),
    count: int.min(1).max(3).optional(),
    delivery_mode: delivery.optional(),
    modifier: keys.optional(),
    scope: scope.optional(),
  })
  .refine(atOrElement, "give element_token, or both x and y");

export const typeArgs = z.strictObject({
  ...target,
  ...element,
  ...at,
  text: z.string().min(1).max(20_000),
  delay_ms: int.min(0).max(1000).optional(),
  delivery_mode: delivery.optional(),
  scope: scope.optional(),
});

export const keyArgs = z
  .strictObject({
    ...target,
    ...element,
    ...at,
    key: id.optional(),
    keys: keys.min(1).optional(),
    modifiers: keys.optional(),
    delivery_mode: delivery.optional(),
    scope: scope.optional(),
  })
  .refine((a) => (a.key === undefined) !== (a.keys === undefined), "give key (one key, optional modifiers) or keys (a combination), not both")
  .refine((a) => a.keys === undefined || (a.element_token === undefined && a.modifiers === undefined), "a key combination (keys) takes no element_token or modifiers");

/** cua-driver tool for each host tool, with exactly the arguments that tool takes. */
export function driverCall(toolId: string, args: Record<string, unknown>): { name: string; args: Record<string, unknown> } {
  switch (toolId) {
    case "computer_screenshot":
      return { name: "get_desktop_state", args: {} };
    case "computer_accessibility_tree":
      return args["pid"] !== undefined ? { name: "get_window_state", args } : { name: "get_accessibility_tree", args: {} };
    case "computer_click":
      return { name: "click", args };
    case "computer_type":
      return { name: "type_text", args };
    case "computer_key":
      return { name: args["keys"] === undefined ? "press_key" : "hotkey", args };
    default:
      throw new Error(`not a host tool: ${toolId}`);
  }
}

/** What the audit log keeps of a host call: never the typed text itself. */
export function auditArgs(driverTool: string, args: Record<string, unknown>): Record<string, unknown> {
  if (driverTool !== "type_text") return args;
  const { text, ...rest } = args;
  return { ...rest, textLength: typeof text === "string" ? text.length : 0 };
}
