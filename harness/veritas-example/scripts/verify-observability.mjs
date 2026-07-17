#!/usr/bin/env bun
/**
 * End-to-end observability + RSI-substrate proof — `bun run verify-observability`.
 *
 * Runs one real mission through the actual CLI entry point (src/cli.ts `run()`,
 * exactly what `bun run dev start ...` calls) with a deterministic scripted LLM,
 * then checks every downstream artifact that mission should have produced:
 *
 *   1. Telemetry reached its configured sink — NDJSON always (the default with no
 *      env vars set); Postgres too when DATABASE_URL is configured. Checks for the
 *      full event-kind set (mission.start, step.execute, step.observe, mission.end),
 *      not just "a file exists" — a truncated stream (e.g. the flush-before-close
 *      race this script was written to catch) fails loud, not silently.
 *   2. The RSI substrate (resources/experience/<id>/) was written — this is what
 *      weakness-mining.ts actually reads; it does not depend on telemetry at all,
 *      so this check would still pass even if (1) were broken. Verifying both
 *      separately is the point: they are two different guarantees.
 *
 * Exits non-zero and prints exactly what's missing on any gap — this is meant to
 * gate a deploy/release the same way verify-claims does, not just report status.
 *
 * Usage:
 *   bun run verify-observability                 # NDJSON-only (no DATABASE_URL)
 *   DATABASE_URL=postgres://... bun run verify-observability   # + Postgres
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../src/cli.ts";
import { LLMBackbone } from "../../../core/spine/llm/index.ts";

const checks = [];
const ok = (name, detail) => checks.push({ level: "ok", name, detail });
const fail = (name, detail) => checks.push({ level: "fail", name, detail });

const zero = { inputTokens: 0, outputTokens: 0 };
const cfg = {
  provider: "anthropic",
  model: "fake",
  apiKey: "sk-verify-observability-000000000000",
  baseUrl: "http://localhost",
  maxTokens: 100,
  temperature: 0,
};

const workDir = mkdtempSync(join(tmpdir(), "verify-observability-"));
const file = join(workDir, "app.ts");
writeFileSync(file, "export const debug = true;");
const runsDir = join(workDir, "runs");
const experienceRoot = join(workDir, "experience");

let i = 0;
const responses = [
  { text: "", nativeToolCalls: [{ name: "read_file", input: { path: file } }], usage: zero },
  { text: '{"action":"final","answer":"debug is a boolean constant"}', nativeToolCalls: [], usage: zero },
];
const transport = async () => responses[Math.min(i++, responses.length - 1)];
const llm = new LLMBackbone({ configs: [cfg], transport, sleep: async () => {} });

const out = [];
let missionId;
try {
  const code = await run({
    argv: ["start", "audit app.ts", "--target", workDir, "--loadout", "codebase-audit"],
    print: (l) => out.push(l),
    printErr: (l) => out.push(l),
    buildLLM: () => llm,
    runsDir,
    experienceStoreRoot: experienceRoot,
    banner: false,
  });
  if (code !== 0) {
    fail("mission run", `exited ${code}: ${out.join(" | ")}`);
  } else {
    const missionLine = out.find((l) => l.startsWith("mission "));
    missionId = missionLine?.split(" ")[1];
    if (missionId) ok("mission run", `${missionId} completed`);
    else fail("mission run", `could not parse mission id from output: ${out.join(" | ")}`);
  }
} catch (err) {
  fail("mission run", err.message);
}

// ── 1. Telemetry (NDJSON, always; Postgres when DATABASE_URL is configured) ──
const ndjsonPath = join(runsDir, "events.ndjson");
const REQUIRED_KINDS = ["mission.start", "step.execute", "step.observe", "mission.end"];

if (missionId) {
  if (!existsSync(ndjsonPath)) {
    fail("NDJSON telemetry", `${ndjsonPath} was never written — telemetry is being silently dropped`);
  } else {
    const lines = readFileSync(ndjsonPath, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const kinds = new Set(lines.map((l) => l.kind));
    const missing = REQUIRED_KINDS.filter((k) => !kinds.has(k));
    if (missing.length > 0) fail("NDJSON telemetry", `missing event kind(s): ${missing.join(", ")} (got: ${[...kinds].join(", ")})`);
    else ok("NDJSON telemetry", `${lines.length} events, all required kinds present`);
  }

  if (process.env.DATABASE_URL) {
    const { getDb, closeDb } = await import("../src/persistence/db.ts");
    const { events } = await import("../src/persistence/schema.ts");
    const { eq } = await import("drizzle-orm");
    try {
      const db = getDb();
      const rows = await db.select().from(events).where(eq(events.missionId, missionId));
      const kinds = new Set(rows.map((r) => r.kind));
      const missing = REQUIRED_KINDS.filter((k) => !kinds.has(k));
      if (rows.length === 0) fail("Postgres telemetry", "DATABASE_URL is set but zero rows landed for this mission");
      else if (missing.length > 0) fail("Postgres telemetry", `missing event kind(s): ${missing.join(", ")} (got: ${[...kinds].join(", ")})`);
      else ok("Postgres telemetry", `${rows.length} rows, all required kinds present`);
    } catch (err) {
      fail("Postgres telemetry", err.message);
    } finally {
      await closeDb();
    }
  } else {
    ok("Postgres telemetry", "DATABASE_URL not set — skipped (NDJSON-only mode)");
  }
}

// ── 2. RSI substrate — independent of telemetry; this is what weakness-mining reads ──
if (missionId) {
  const missionExperienceDir = join(experienceRoot, missionId);
  const expectedFiles = ["entry.json", "scores.json", "transcript.jsonl", "findings.jsonl"];
  const missingFiles = expectedFiles.filter((f) => !existsSync(join(missionExperienceDir, f)));
  if (!existsSync(missionExperienceDir)) {
    fail("RSI experience store", `${missionExperienceDir} was never written`);
  } else if (missingFiles.length > 0) {
    fail("RSI experience store", `missing file(s) in ${missionExperienceDir}: ${missingFiles.join(", ")}`);
  } else {
    ok("RSI experience store", `${missionExperienceDir} complete`);
  }
}

// ── Report ──
const icon = { ok: "✅", fail: "❌" };
for (const c of checks) console.log(`${icon[c.level]} ${c.name}: ${c.detail}`);
const failures = checks.filter((c) => c.level === "fail").length;

rmSync(workDir, { recursive: true, force: true });

if (failures > 0) {
  console.error(`\nverify-observability: ${failures} failure(s).`);
  process.exit(1);
} else {
  console.log("\nverify-observability: pipeline confirmed end-to-end.");
  process.exit(0);
}
