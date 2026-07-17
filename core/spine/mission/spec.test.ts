import { describe, expect, test } from "bun:test";
import {
  parseMissionSpec,
  safeParseMissionSpec,
  missionSpecToOptions,
  summarizeSpec,
  DEFAULT_MISSION_BUDGET,
  type MissionSpec,
} from "./spec.ts";
import { Mission } from "./index.ts";

const MINIMAL = {
  objective: "Audit the scope gate for off-scope bypasses",
  scope: { hosts: [], paths: ["src/safety"] },
  successCriteria: ["off-scope calls return SCOPE DENIED"],
};

describe("parseMissionSpec", () => {
  test("applies fail-closed defaults", () => {
    const spec = parseMissionSpec(MINIMAL);
    expect(spec.version).toBe("1");
    expect(spec.budget.maxSteps).toBe(DEFAULT_MISSION_BUDGET.maxSteps);
    expect(spec.priority).toBe("normal");
    expect(spec.specialists).toEqual([]);
    expect(spec.phases).toEqual([]);
    expect(spec.constraints).toEqual([]);
    expect(spec.tags).toEqual([]);
  });

  test("rejects a spec with no success criterion (not runnable)", () => {
    expect(() => parseMissionSpec({ ...MINIMAL, successCriteria: [] })).toThrow(/success criterion/);
  });

  test("rejects a missing objective with a readable error", () => {
    const { objective, ...noObjective } = MINIMAL;
    void objective;
    const res = safeParseMissionSpec(noObjective);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("objective");
  });

  test("rejects a non-positive or oversized step budget", () => {
    expect(() => parseMissionSpec({ ...MINIMAL, budget: { maxSteps: 0 } })).toThrow(/mission spec/);
    expect(() => parseMissionSpec({ ...MINIMAL, budget: { maxSteps: 5000 } })).toThrow(/mission spec/);
  });

  test("preserves detailed fields", () => {
    const spec = parseMissionSpec({
      ...MINIMAL,
      loadout: "codebase-audit",
      phases: [{ id: "read", description: "read scope.ts" }],
      constraints: ["do not modify files"],
      budget: { maxSteps: 40, maxTokens: 100_000 },
      priority: "high",
      tags: ["security"],
    });
    expect(spec.loadout).toBe("codebase-audit");
    expect(spec.phases).toHaveLength(1);
    expect(spec.budget.maxTokens).toBe(100_000);
    expect(spec.priority).toBe("high");
  });
});

describe("summarizeSpec", () => {
  test("is a compact one-liner", () => {
    const spec = parseMissionSpec({ ...MINIMAL, loadout: "research", budget: { maxSteps: 12 } });
    expect(summarizeSpec(spec)).toBe("loadout=research steps≤12 criteria=1");
  });
});

describe("Mission from spec (creation + execution)", () => {
  const spec: MissionSpec = parseMissionSpec({ ...MINIMAL, loadout: "codebase-audit", budget: { maxSteps: 3 } });

  test("missionSpecToOptions bridges objective + scope", () => {
    const opts = missionSpecToOptions(spec, { id: "m1" });
    expect(opts.objective).toBe(spec.objective);
    expect(opts.scope.paths).toEqual(["src/safety"]);
    expect(opts.spec).toBe(spec);
  });

  test("Mission derives objective from spec and records its shape", () => {
    const m = new Mission({ scope: spec.scope, spec, id: "m1", now: () => "t", idGen: () => "x" });
    expect(m.objective).toBe(spec.objective);
    expect(m.snapshot().spec?.loadout).toBe("codebase-audit");
    // transcript seeds objective then a spec note
    const kinds = m.entries.map((e) => e.kind);
    expect(kinds).toEqual(["objective", "note"]);
    expect(m.entries[1]!.content).toContain("spec:");
  });

  test("budget helpers enforce the step cap", () => {
    const m = new Mission({ scope: spec.scope, spec });
    expect(m.budget.maxSteps).toBe(3);
    expect(m.stepsRemaining(1)).toBe(2);
    expect(m.isOverStepBudget(2)).toBe(false);
    expect(m.isOverStepBudget(3)).toBe(true);
    expect(m.stepsRemaining(9)).toBe(0);
  });

  test("without a spec, budget falls back to the default and no spec note is recorded", () => {
    const m = new Mission({ objective: "bare", scope: { hosts: [], paths: [] } });
    expect(m.budget).toEqual(DEFAULT_MISSION_BUDGET);
    expect(m.snapshot().spec).toBeUndefined();
    expect(m.entries.map((e) => e.kind)).toEqual(["objective"]);
  });

  test("a Mission with neither objective nor spec throws", () => {
    expect(() => new Mission({ scope: { hosts: [], paths: [] } })).toThrow(/objective/);
  });
});
