/**
 * CLI ↔ Postgres persistence integration (observability gap fix).
 *
 * `run(deps)` (cli.ts) is the CLI's injectable entry point — this drives an actual
 * `start` mission through it, exactly as a human would from the shell, and checks
 * that telemetry events land in Postgres when DATABASE_URL is configured. Guarded
 * by DATABASE_URL like persistence.test.ts: skipped when unset (default CI/local).
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "./cli.ts";
import { closeDb, getDb, type Db } from "./persistence/db.ts";
import { runMigrations } from "./persistence/migrate.ts";
import { events } from "./persistence/schema.ts";
import { eq } from "drizzle-orm";
import { LLMBackbone } from "@spine/llm/index.ts";
import type { Transport, TransportResponse } from "@spine/llm/types.ts";
import type { ProviderConfig } from "@spine/config/index.ts";

const DB_URL = process.env.DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;

const cfg: ProviderConfig = {
  provider: "anthropic",
  model: "fake",
  apiKey: "sk-test-000000000000",
  baseUrl: "http://localhost",
  maxTokens: 100,
  temperature: 0,
};
const zero = { inputTokens: 0, outputTokens: 0 };

function scripted(responses: TransportResponse[]): LLMBackbone {
  let i = 0;
  const transport: Transport = async (): Promise<TransportResponse> => responses[Math.min(i++, responses.length - 1)]!;
  return new LLMBackbone({ configs: [cfg], transport, sleep: async () => {} });
}

describeDb("CLI start → Postgres persistence", () => {
  let db: Db;

  beforeAll(async () => {
    await runMigrations(DB_URL);
    db = getDb(DB_URL);
  });
  afterAll(async () => {
    await closeDb();
  });

  it("a `start` mission run via the CLI writes its events to Postgres", async () => {
    const dir = await mkdtemp(join(tmpdir(), "veritas-cli-pg-"));
    const file = join(dir, "app.ts");
    await writeFile(file, "export const debug = true;");
    const runsDir = await mkdtemp(join(tmpdir(), "veritas-cli-pg-runs-"));

    const llm = scripted([
      { text: "", nativeToolCalls: [{ name: "read_file", input: { path: file } }], usage: zero },
      { text: '{"action":"final","answer":"done"}', nativeToolCalls: [], usage: zero },
    ]);

    const out: string[] = [];
    const code = await run({
      argv: ["start", "audit the file", "--target", dir, "--loadout", "codebase-audit"],
      print: (l) => out.push(l),
      printErr: (l) => out.push(l),
      buildLLM: () => llm,
      runsDir,
      banner: false,
    });
    expect(code).toBe(0);

    const missionLine = out.find((l) => l.startsWith("mission "));
    expect(missionLine).toBeDefined();
    const missionId = missionLine!.split(" ")[1]!;

    const rows = await db.select().from(events).where(eq(events.missionId, missionId));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.some((r) => r.kind === "mission.start")).toBe(true);
    expect(rows.some((r) => r.kind === "mission.end")).toBe(true);
  });
});
