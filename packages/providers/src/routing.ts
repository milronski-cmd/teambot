import { driverRefParts, ModelRole as ModelRoleSchema, type GenerateRequest, type ModelChoice, type ModelRef, type ModelRole, type RoutingPolicy } from "@teambot/contracts";
import { InvalidModelRefError, NoModelForRoleError, type CandidateFailure } from "./errors.ts";
import { DEFAULT_EMBEDDING_MODEL } from "./model-ref.ts";

/**
 * Roles without their own ModelChoice borrow from these, in order. cheap, local and embedding never
 * borrow: background work must not silently run on the expensive main model (Hermes spent 603M tokens
 * that way). vision is not inherited because the act/plan model may not read images.
 */
export const ROLE_INHERITANCE: Readonly<Partial<Record<ModelRole, readonly ModelRole[]>>> = {
  plan: ["act"],
  act: ["plan"],
  critic: ["plan", "act"],
};

/**
 * A subscription-only setup: act or plan run on an agent CLI and cheap has no model of its own. cheap then borrows that
 * CLI's small model ("cli:claude-code/haiku", ExternalAgentDriver.smallModel), so classify, verify, capture and the
 * other side roles run on the subscription instead of failing. cheap still never borrows an API model.
 */
export function withCliSideRoles(policy: RoutingPolicy, smallModelOf: (driverId: string) => string | undefined): RoutingPolicy {
  if (policy.roles?.cheap) return policy;
  for (const parent of ["act", "plan"] as const) {
    const primary = policy.roles?.[parent]?.primary;
    if (!primary?.startsWith("cli:")) continue;
    const { driver } = driverRefParts(primary);
    const small = smallModelOf(driver);
    if (small) return { ...policy, roles: { ...policy.roles, cheap: { primary: `${driver}/${small}`, fallback: [], pauseInsteadOfWeakerFallback: false } } };
  }
  return policy;
}

export function choiceForRole(policy: RoutingPolicy, role: ModelRole): ModelChoice | undefined {
  const own = policy.roles?.[role];
  if (own) return own;
  for (const parent of ROLE_INHERITANCE[role] ?? []) {
    const inherited = policy.roles?.[parent];
    if (inherited) return inherited;
  }
  return undefined;
}

/** A concrete fallback chain: no "role:" refs left, no duplicates. */
export interface Plan {
  role: ModelRole | undefined;
  primary: ModelRef;
  candidates: ModelRef[];
  pause: boolean;
  /** Fallback refs that could not be resolved (a "role:" ref to an unconfigured role or a cycle). */
  unresolved: CandidateFailure[];
}

type ChoiceLike = { primary: ModelRef; fallback?: readonly ModelRef[]; pauseInsteadOfWeakerFallback?: boolean };

const ROLE_PREFIX = "role:";

/** The role of a "role:<role>" ref, undefined for any other ref. */
export function roleOfRef(ref: string): ModelRole | undefined {
  if (!ref.startsWith(ROLE_PREFIX)) return undefined;
  const parsed = ModelRoleSchema.safeParse(ref.slice(ROLE_PREFIX.length));
  if (!parsed.success) throw new InvalidModelRefError(ref, `unknown role; expected one of ${ModelRoleSchema.options.join(", ")}`);
  return parsed.data;
}

interface Expanded {
  refs: ModelRef[];
  pause: boolean;
  unresolved: CandidateFailure[];
}

/**
 * Expands one ref. A "role:<role>" ref becomes that role's whole chain (primary + fallback, recursively), and its
 * pause flag comes along: "role:plan" as an agent's primary means "whatever routing does for plan".
 */
function expandRef(ref: ModelRef, policy: RoutingPolicy, stack: readonly ModelRole[]): Expanded {
  const role = roleOfRef(ref);
  if (!role) return { refs: [ref], pause: false, unresolved: [] };
  if (stack.includes(role)) throw new InvalidModelRefError(ref, `role refs form a cycle (${[...stack, role].join(" -> ")})`);
  const choice = choiceForRole(policy, role);
  if (!choice) throw new NoModelForRoleError(role);
  return expandChoice(choice, policy, [...stack, role]);
}

function expandChoice(choice: ChoiceLike, policy: RoutingPolicy, stack: readonly ModelRole[]): Expanded {
  const head = expandRef(choice.primary, policy, stack);
  const refs = [...head.refs];
  const unresolved = [...head.unresolved];
  for (const ref of choice.fallback ?? []) {
    try {
      const e = expandRef(ref, policy, stack);
      refs.push(...e.refs);
      unresolved.push(...e.unresolved);
    } catch (err) {
      if (!(err instanceof NoModelForRoleError || err instanceof InvalidModelRefError)) throw err;
      unresolved.push({ model: ref, kind: "not-configured", message: err.message });
    }
  }
  return { refs: [...new Set(refs)], pause: (choice.pauseInsteadOfWeakerFallback ?? false) || head.pause, unresolved };
}

function planOf(choice: ChoiceLike, policy: RoutingPolicy, role: ModelRole | undefined, stack: readonly ModelRole[]): Plan {
  const e = expandChoice(choice, policy, stack);
  return { role, primary: e.refs[0]!, candidates: e.refs, pause: e.pause, unresolved: e.unresolved };
}

/**
 * Which models a request may use, in order. Precedence: `choice` (an agent's own chain) > `model` (one ref, no
 * fallback; a "role:" ref means that role's chain) > `role` (default act). A primary that cannot be resolved throws
 * (NoModelForRoleError, InvalidModelRefError); an unresolvable fallback is recorded and skipped.
 */
export function planFor(req: Pick<GenerateRequest, "choice" | "model" | "role">, policy: RoutingPolicy): Plan {
  if (req.choice) return planOf(req.choice, policy, req.role ?? roleOfRef(req.choice.primary), []);
  if (req.model) {
    const role = roleOfRef(req.model);
    if (!role) return { role: req.role, primary: req.model, candidates: [req.model], pause: false, unresolved: [] };
    return planForRole(role, policy);
  }
  return planForRole(req.role ?? "act", policy);
}

export function planForRole(role: ModelRole, policy: RoutingPolicy): Plan {
  if (role === "embedding") return embeddingPlan(policy);
  const choice = choiceForRole(policy, role);
  if (!choice) throw new NoModelForRoleError(role);
  return planOf(choice, policy, role, [role]);
}

/** The embedding role; without a configured choice the bundled local multilingual model. */
export function embeddingPlan(policy: RoutingPolicy): Plan {
  const choice = policy.roles?.embedding ?? { primary: DEFAULT_EMBEDDING_MODEL };
  return planOf(choice, policy, "embedding", ["embedding"]);
}
