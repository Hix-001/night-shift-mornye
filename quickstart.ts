import { createProviderFromModel, OmegaRuntime, ProviderRegistry, ToolRegistry, SkillRegistry, AgentWorkflowRunner, parseAgentWorkflow, type AgentWorkflowRunInput } from "@future-agi/omega-core";
import workflowJson from "./omega.workflow.json" with { type: "json" };
import { nightCrewTools } from "./tools.js";
import { skills } from "./skills.js";

// Use Groq free tier → openai/gpt-oss-120b (requires GROQ_API_KEY from console.groq.com)
const groqProvider = createProviderFromModel("groq:openai/gpt-oss-120b");

const providers = new ProviderRegistry().register(groqProvider);

const tools = new ToolRegistry();
for (const tool of nightCrewTools) {
  tools.register(tool);
}

const skillRegistry = new SkillRegistry();
for (const skill of skills) {
  skillRegistry.register(skill);
}

// Runtime shared by all agents in the workflow
const runtime = new OmegaRuntime({ providers, tools, skills: skillRegistry });

// Workflow runner with crash-safe checkpointing (resume from .omega/workspace/checkpoints)
const runner = new AgentWorkflowRunner({ runtime });

// Parse and validate the workflow
const workflow = parseAgentWorkflow(workflowJson);

// Run input for the overnight shift
const runInput: AgentWorkflowRunInput = {
  input: "Start the overnight shift: Scout polls SonarQube, Fixer applies fixes via tirion, Gatekeeper verifies quality gate, Reporter writes morning report.",
  sessionId: "night-shift-" + Date.now(),
  userId: "night-crew",
  workspaceId: "night-shift-mornye",
  // Enable cumulative superstep budget so resumes share the same limit
  metadata: { superstepBudget: "cumulative" },
};

async function main() {
  console.log("=== Night Shift Mornye — Starting overnight run ===");
  console.log("Workflow:", workflow.id, "v" + (workflow.version ?? "1"));
  console.log("Agents: scout → fixer → gatekeeper → reporter");
  console.log("Provider: groq:openai/gpt-oss-120b");
  console.log("Sandbox: Docker (node:22-bookworm), network: host for API access");
  console.log("");

  const output = await runner.run(workflow, runInput);

  console.log("");
  console.log("=== Run completed ===");
  console.log("Status:", output.status);
  console.log("Steps:", output.steps?.length ?? 0);
  console.log("Output:", JSON.stringify(output.output, null, 2));

  if (output.status === "failed") {
    console.error("Run failed. Check .omega/workspace/checkpoints for resume state.");
    process.exit(1);
  }

  console.log("Shift complete. Check runs/ for the morning report.");
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});