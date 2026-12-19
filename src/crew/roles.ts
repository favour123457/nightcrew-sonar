import { agent, type OmegaAgent } from "@future-agi/omega-sdk";

export const CREW_ROLE_NAMES = [
  "Scout",
  "Triage",
  "Fixer",
  "Gatekeeper",
  "Reporter",
] as const;

export type CrewRoleName = (typeof CREW_ROLE_NAMES)[number];

/**
 * Named Omega agents for the crew. Scout, Triage and Gatekeeper are
 * deterministic stages driven by their own code; the agent specs give every
 * role a stable Omega identity (id, name, instructions) for workflow stages,
 * traces and hand-offs. The default model is Omega's offline `echo` provider.
 */
export const crewAgents: Record<CrewRoleName, OmegaAgent> = {
  Scout: agent({
    id: "scout",
    name: "Scout",
    instructions:
      "Fetch every open SonarQube Cloud issue for the target project and write them to the queue.",
    model: "echo",
    tools: [],
  }),
  Triage: agent({
    id: "triage",
    name: "Triage",
    instructions:
      "Score each issue. Safe means bug or code smell, severity low/medium, at most 2 files, no dependency or config changes. Send everything else to Needs you with a one-line reason.",
    model: "echo",
    tools: [],
  }),
  Fixer: agent({
    id: "fixer",
    name: "Fixer",
    instructions:
      "For each safe issue, create a branch in a local clone of the target repo and run Tirion headless to write the fix.",
    model: "echo",
    tools: [],
  }),
  Gatekeeper: agent({
    id: "gatekeeper",
    name: "Gatekeeper",
    instructions:
      "Run the target repo's tests, publish the branch, wait for SonarQube analysis, and open a pull request only when tests and the quality gate pass. Never push to the base branch and never merge.",
    model: "echo",
    tools: [],
  }),
  Reporter: agent({
    id: "reporter",
    name: "Reporter",
    instructions:
      "Write an honest morning report: issues found, fixed, rejected and why, PR links, quality gate status, stop/resume events and a Needs you section.",
    model: "echo",
    tools: [],
  }),
};
