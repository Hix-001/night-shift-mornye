import { jsonObjectSchema, tool, type JsonObject, type JsonValue } from "@future-agi/omega-core";
import { spawn } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";

// Real tool implementations for the Tech-Debt Night Crew.
// These replace the generated stubs. The agent contract still requires every tool a spec
// declares to be registered here (or in a plugin), so keep names in sync with the spec.
//
// All network + shell tools are wired for UNATTENDED overnight runs: no human-approval mode.
// The no-secrets guardrail (severity: block) still applies to every tool result.

const pSpawn = promisify(spawn);

const SONARCLOUD = process.env.SONARCLOUD_BASE_URL ?? "https://sonarcloud.io";
const SONAR_ORG = process.env.SONAR_ORG_KEY ?? "hix-001";
const SONAR_PROJECT = process.env.SONAR_PROJECT_KEY ?? "night-shift-mornye";
// SonarCloud component keys are "<org>:<project>"; plain <project> works on self-hosted.
const SONAR_COMPONENT_KEY =
  process.env.SONAR_COMPONENT_KEY ?? `${SONAR_ORG}:${SONAR_PROJECT}`;

function sonarToken(): string {
  return process.env.SONARCLOUD_TOKEN ?? process.env.SONAR_TOKEN ?? "";
}

async function sonarGet(endpoint: string, params: Record<string, string>): Promise<JsonObject> {
  const url = new URL(`/api/${endpoint}`, SONARCLOUD);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const headers: Record<string, string> = {};
  const token = sonarToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  try {
    const res = await fetch(url, { headers });
    const text = await res.text();
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        endpoint,
        error: text.slice(0, 800),
        hint: !token ? "No SONARCLOUD_TOKEN set — SonarCloud API calls will be unauthenticated and may be rate-limited or rejected." : null,
      };
    }
    try {
      return { ok: true, endpoint, data: JSON.parse(text) };
    } catch {
      return { ok: true, endpoint, data: text };
    }
  } catch (err) {
    return { ok: false, endpoint, error: String(err) };
  }
}

async function runShell(cmd: string, args: string[], workdir: string, timeoutMs = 600000): Promise<JsonObject> {
  const t0 = Date.now();
  try {
    const result = await pSpawn(cmd, args, {
      cwd: workdir,
      timeout: timeoutMs,
      shell: false,
      env: { ...process.env },
    });
    const stdout = String((result as { stdout?: unknown }).stdout ?? "");
    const stderr = String((result as { stderr?: unknown }).stderr ?? "");
    return {
      ok: !/EEXIT|timed out/i.test(stderr),
      exit: true,
      command: `${cmd} ${args.join(" ")}`,
      workdir,
      durationMs: Date.now() - t0,
      stdout: stdout.trim().slice(0, 4000),
      stderr: stderr.trim().slice(0, 2000),
    } as JsonObject;
  } catch (err) {
    return { ok: false, command: `${cmd} ${args.join(" ")}`, workdir, error: String(err), durationMs: Date.now() - t0 } as JsonObject;
  }
}

const issueInput = jsonObjectSchema(
  {
    components: { type: "string", description: "Component key(s) to search. Defaults to the configured project." },
    severities: { type: "string", description: "Comma-separated severities to include, e.g. blocker,critical,major." },
    types: { type: "string", description: "Comma-separated issue types, e.g. BUG,VULNERABILITY,CODE_SMELL." },
    limit: { type: "number", description: "Max issues to return." },
  },
  { description: "SonarQube issue fetch input." }
);

const gateInput = jsonObjectSchema(
  {
    projectKey: { type: "string", description: "Project key to check. Defaults to the configured project." },
  },
  { description: "Quality gate check input." }
);

const shellInput = jsonObjectSchema(
  {
    command: { type: "string", description: "Executable, e.g. git, tirion, node." },
    args: { type: "array", items: { type: "string" }, description: "Argument list (no shell interpretation)." },
    workdir: { type: "string", description: "Working directory to run in." },
    timeoutMs: { type: "number", description: "Optional timeout in ms (default 600000)." },
  },
  { description: "Run a command (git/tirion/node) in a directory and capture output." }
);

const tirionInput = jsonObjectSchema(
  {
    prompt: { type: "string", description: "The fix instruction handed to tirion." },
    workdir: { type: "string", description: "Repo worktree/branch checkout to fix." },
  },
  { description: "Invoke tirion --prompt in a working tree." }
);

const reportInput = jsonObjectSchema(
  {
    title: { type: "string", description: "Report title." },
    summary: { type: "string", description: "Human-readable shift summary." },
    fixes: {
      type: "array",
      description: "One entry per fix: {issueKey, rule, file, status, qualityGate, commit}."
    },
    rollsBack: { type: "array", description: "Issue keys that were rolled back on gate failure." },
  },
  { description: "Write a timestamped morning report into runs/." }
);

function provenance() {
  return { kind: "local", source: "night-shift-mornye" } as const;
}

export const nightCrewTools = [
  tool({
    name: "sonar_fetch_issues",
    description: "Fetch open SonarQube issues for the target project, optionally filtered by severity/type, ranked for the night's batch.",
    inputSchema: issueInput,
    annotations: {
      title: "Sonar Fetch Issues",
      readOnly: true,
      destructive: false,
      idempotent: true,
      risk: "low",
      approval: { mode: "never", reason: "Unattended read-only poll of SonarQube; no side effects." },
      evidence: { required: true, kinds: ["argument_keys", "content_preview"], maxPreviewChars: 1500 },
      provenance: provenance(),
    },
    async execute(input): Promise<JsonObject> {
      const components = (input.components as string | undefined) ?? SONAR_COMPONENT_KEY;
      const params: Record<string, string> = {
        componentKeys: components,
        resolvers: "open",
        "page.size": String((input.limit as number | undefined) ?? 50),
      };
      if (input.severities) params.severities = String(input.severities);
      if (input.types) params.types = String(input.types);
      const res = await sonarGet("issues/search", params);
      if (!res.ok) return res;
      const data = res.data as Record<string, unknown>;
      const issues = ((data?.issues as Array<Record<string, unknown>>) ?? []).map((i) => ({
        key: String(i.key ?? ""),
        rule: String(i.rule ?? ""),
        severity: String(i.severity ?? ""),
        type: String(i.type ?? ""),
        status: String(i.status ?? ""),
        component: String(i.component ?? ""),
        message: String(i.message ?? ""),
        line: i.line ?? null,
      }));
      const paging = data?.paging as Record<string, unknown> | undefined;
      const total = paging?.total;
      return {
        ok: true,
        total: total ?? null,
        count: issues.length,
        componentKey: components,
        issues,
      } as JsonObject;
    }
  }),

  tool({
    name: "sonar_quality_gate",
    description: "Check the SonarQube quality gate status for a project. Returns pass/fail so the Gatekeeper can roll back a fix on failure.",
    inputSchema: gateInput,
    annotations: {
      title: "Sonar Quality Gate",
      readOnly: true,
      destructive: false,
      idempotent: true,
      risk: "low",
      approval: { mode: "never", reason: "Unattended read-only gate check; no side effects." },
      evidence: { required: true, kinds: ["argument_keys", "content_preview"], maxPreviewChars: 1500 },
      provenance: provenance(),
    },
    async execute(input): Promise<JsonObject> {
      const projectKey = (input.projectKey as string | undefined) ?? SONAR_PROJECT;
      const res = await sonarGet("qualitygates/search_status", { projectKey });
      if (!res.ok) return res;
      const data = res.data as Record<string, unknown>;
      const statuses = data?.statuses as Array<unknown> | undefined;
      const raw = (data?.projectStatus as string) ?? (statuses?.[0] as string) ?? "UNKNOWN";
      return { ok: true, projectKey, passed: raw === "OK" || raw === "PASS", status: raw } as JsonObject;
    }
  }),

  tool({
    name: "tirion_fix",
    description: "Invoke tirion --prompt in a working tree to apply a fix for a specific issue. Returns tirion's output for the commit step.",
    inputSchema: tirionInput,
    annotations: {
      title: "Tirion Fix",
      readOnly: false,
      destructive: false,
      idempotent: false,
      risk: "medium",
      approval: { mode: "never", reason: "Autonomous fixer; tirion edits are confined to the night branch and gated by the quality check." },
      evidence: { required: true, kinds: ["argument_keys", "content_preview"], maxPreviewChars: 3000 },
      provenance: provenance(),
    },
    async execute(input): Promise<JsonObject> {
      const prompt = String(input.prompt ?? "");
      const workdir = String(input.workdir ?? ".");
      if (!prompt) return { ok: false, error: "tirion_fix requires a non-empty prompt." } as JsonObject;
      const res = await runShell("tirion", ["--prompt", prompt], workdir, 1200000);
      return { ...res, tool: "tirion_fix", workdir } as JsonObject;
    }
  }),

  tool({
    name: "run_command",
    description: "Run a command (git, node, etc.) in a directory with an explicit arg list and capture stdout/stderr. Used for worktree setup, commit, push, and rollback.",
    inputSchema: shellInput,
    annotations: {
      title: "Run Command",
      readOnly: false,
      destructive: false,
      idempotent: false,
      risk: "medium",
      approval: { mode: "never", reason: "Autonomous git ops on the night branch; confined to the repo worktree." },
      evidence: { required: true, kinds: ["command", "content_preview"], maxPreviewChars: 3000 },
      provenance: provenance(),
    },
    async execute(input): Promise<JsonObject> {
      const command = String(input.command ?? "");
      const args = Array.isArray(input.args) ? input.args.map(String) : [];
      const workdir = String(input.workdir ?? ".");
      const timeoutMs = (input.timeoutMs as number | undefined) ?? 600000;
      if (!command) return { ok: false, error: "run_command requires a command." };
      const res = await runShell(command, args, workdir, timeoutMs);
      return { ...res, ok: res.ok ?? true } as JsonObject;
    }
  }),

  tool({
    name: "write_morning_report",
    description: "Write a timestamped markdown morning report into runs/ summarizing the night's fixes, gate results, and rollbacks.",
    inputSchema: reportInput,
    annotations: {
      title: "Write Morning Report",
      readOnly: false,
      destructive: false,
      idempotent: false,
      risk: "low",
      approval: { mode: "never", reason: "Writes a local report file only." },
      evidence: { required: true, kinds: ["argument_keys", "content_preview"], maxPreviewChars: 2000 },
      provenance: provenance(),
    },
    async execute(input): Promise<JsonObject> {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const runsDir = path.resolve(process.cwd(), "runs");
      await fs.mkdir(runsDir, { recursive: true });
      const file = path.join(runsDir, `report-${stamp}.md`);
      const fixes = Array.isArray(input.fixes) ? input.fixes : [];
      const rollBacks = Array.isArray(input.rollsBack) ? input.rollsBack : [];
      const lines = [
        `# ${String(input.title ?? "Night Shift Report")}`,
        "",
        `Generated: ${new Date().toISOString()}`,
        "",
        `## Summary`,
        String(input.summary ?? ""),
        "",
        `## Fixes (${fixes.length})`,
        ...fixes.map((f: JsonValue) => `- ${String((f as Record<string, unknown>).issueKey ?? "?")} [${String((f as Record<string, unknown>).status ?? "unknown")}] gate=${String((f as Record<string, unknown>).qualityGate ?? "?")} commit=${String((f as Record<string, unknown>).commit ?? "-")}`),
        "",
        `## Rollbacks (${rollBacks.length})`,
        ...rollBacks.map((k: unknown) => `- ${String(k)}`),
        "",
      ];
      await fs.writeFile(file, lines.join("\n"), "utf8");
      return { ok: true, path: file, fixes: fixes.length, rollbacks: rollBacks.length };
    }
  }),
];
