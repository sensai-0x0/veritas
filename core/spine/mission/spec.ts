/**
 * MissionSpec — the detailed, validated specification of a mission.
 *
 * The bare `Mission` object only needs an objective + scope. `MissionSpec` is the
 * richer contract that flows through the pipeline: the CREATION phase (ingest /
 * create-harness / an operator) produces one, and the EXECUTION phase (control
 * plane + agent loop) consumes it — reading budgets, phases, and success criteria
 * rather than re-deriving them ad hoc. It is generic (no domain schema import) so it
 * lives in the spine and every harness inherits it via `@spine/*`.
 *
 * Robustness is the point: a spec is zod-validated at the system boundary, carries
 * explicit resource budgets (fail-closed defaults), and forces a mission to declare
 * how it knows it is done (`successCriteria`) before it may run.
 */
import { z } from "zod";
import type { MissionScope } from "../safety/scope.ts";
import type { MissionOptions } from "./index.ts";

/** Zod mirror of `MissionScope` (safety/scope.ts). Deny-by-default flags stay optional. */
export const missionScopeSchema = z.object({
  hosts: z.array(z.string()).default([]),
  paths: z.array(z.string()).default([]),
  allowLoopback: z.boolean().optional(),
  allowPrivate: z.boolean().optional(),
  allowShell: z.boolean().optional(),
});

/** One ordered phase of the plan the agent should work through. */
export const missionPhaseSchema = z.object({
  id: z.string().min(1),
  description: z.string().min(1),
});

/** A specialist persona the loadout will run. */
export const missionSpecialistSchema = z.object({
  role: z.string().min(1),
  focus: z.string().min(1),
});

/**
 * Resource budget. Fail-closed: `maxSteps` always has a bounded default so an
 * unspecified budget can never mean "run forever". Token / wall-clock caps are
 * optional and enforced by the runner when a provider reports usage.
 */
export const missionBudgetSchema = z.object({
  maxSteps: z.number().int().positive().max(1000).default(20),
  maxTokens: z.number().int().positive().optional(),
  maxWallClockMs: z.number().int().positive().optional(),
});

export const DEFAULT_MISSION_BUDGET: MissionBudget = { maxSteps: 20 };

export const missionSpecSchema = z.object({
  /** Schema version — lets the pipeline evolve the contract without silent breakage. */
  version: z.literal("1").default("1"),
  objective: z.string().min(1, "objective is required"),
  scope: missionScopeSchema,
  /** Which loadout (specialist set + tools + adapter) runs this mission. */
  loadout: z.string().min(1).optional(),
  /** Optional single-specialist role override within the loadout. */
  role: z.string().min(1).optional(),
  specialists: z.array(missionSpecialistSchema).default([]),
  /** Ordered work plan. Empty ⇒ the agent plans its own steps. */
  phases: z.array(missionPhaseSchema).default([]),
  /** How the mission knows it succeeded. At least one — a mission with no exit test is not runnable. */
  successCriteria: z.array(z.string().min(1)).min(1, "declare at least one success criterion"),
  /** Explicit prohibitions surfaced to the model (e.g. "do not modify prod config"). */
  constraints: z.array(z.string().min(1)).default([]),
  budget: missionBudgetSchema.default({ maxSteps: 20 }),
  priority: z.enum(["low", "normal", "high"]).default("normal"),
  tags: z.array(z.string().min(1)).default([]),
  /** Provenance of the spec itself (who/what produced it). */
  metadata: z
    .object({
      slug: z.string().optional(),
      createdAt: z.string().optional(),
      source: z.string().optional(),
      model: z.string().optional(),
    })
    .default({}),
});

export type MissionSpec = z.infer<typeof missionSpecSchema>;
export type MissionBudget = z.infer<typeof missionBudgetSchema>;
export type MissionPhase = z.infer<typeof missionPhaseSchema>;

/** Parse + validate an untrusted spec, applying defaults. Throws a readable error. */
export function parseMissionSpec(input: unknown): MissionSpec {
  const result = missionSpecSchema.safeParse(input);
  if (!result.success) {
    const detail = result.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw new Error(`invalid mission spec: ${detail}`);
  }
  return result.data;
}

/** Non-throwing variant for boundaries that prefer a decision object. */
export function safeParseMissionSpec(
  input: unknown,
): { ok: true; spec: MissionSpec } | { ok: false; error: string } {
  const result = missionSpecSchema.safeParse(input);
  if (result.success) return { ok: true, spec: result.data };
  return {
    ok: false,
    error: result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "),
  };
}

/**
 * Bridge a MissionSpec into MissionOptions for the CREATION phase. Objective and
 * scope flow from the spec; the caller may still inject clocks/id-gens/validators.
 */
export function missionSpecToOptions(
  spec: MissionSpec,
  extra?: Omit<MissionOptions, "objective" | "scope" | "spec">,
): MissionOptions {
  return {
    ...extra,
    objective: spec.objective,
    scope: spec.scope as MissionScope,
    spec,
  };
}

/** A one-line human summary of the spec for transcripts and logs. */
export function summarizeSpec(spec: MissionSpec): string {
  const parts = [
    spec.loadout ? `loadout=${spec.loadout}` : undefined,
    `steps≤${spec.budget.maxSteps}`,
    spec.phases.length ? `phases=${spec.phases.length}` : undefined,
    `criteria=${spec.successCriteria.length}`,
    spec.priority !== "normal" ? `priority=${spec.priority}` : undefined,
  ].filter(Boolean);
  return parts.join(" ");
}
