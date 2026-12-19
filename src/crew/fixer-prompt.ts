import type { SafeIssue } from "../state/types.js";

export interface FixPromptInput {
  issue: SafeIssue;
  baseBranch: string;
  branch: string;
  maxFiles: number;
}

function describeLocations(issue: SafeIssue): string {
  const lines: string[] = [];
  for (const flow of issue.flows) {
    for (const location of flow) {
      const where = location.line
        ? `${location.file}:${location.line}`
        : location.file;
      if (!lines.includes(where)) lines.push(where);
    }
  }
  return lines.length > 0 ? lines.join(", ") : issue.file;
}

/** Issue-specific prompt handed to `tirion --prompt` by the Fixer. */
export function buildFixPrompt(input: FixPromptInput): string {
  const { issue, baseBranch, branch, maxFiles } = input;
  const location = issue.line ? `${issue.file}:${issue.line}` : issue.file;
  return [
    "You are the Fixer on night-crew, fixing exactly one SonarQube issue in this repository.",
    "",
    "Issue:",
    `- Key: ${issue.key}`,
    `- Rule: ${issue.rule}`,
    `- Type: ${issue.type}`,
    `- Severity: ${issue.severity}`,
    `- Location: ${location}`,
    `- Related locations: ${describeLocations(issue)}`,
    `- Message: ${issue.message}`,
    "",
    "Repository state:",
    `- Branch: ${branch} (already checked out; base branch is ${baseBranch})`,
    "- Work only inside this repository clone.",
    "",
    "Rules:",
    `- Change at most ${maxFiles} files, and only source or test files needed for this issue.`,
    "- Do not modify dependencies, lockfiles, or configuration files (package.json, lockfiles, tsconfig, CI, .env, etc.).",
    "- Do not switch branches, commit, push, open a pull request, merge, or install packages.",
    "- Make the smallest correct fix; do not refactor unrelated code.",
    "- Run the relevant existing tests if they are available locally without network access.",
    "- If the issue cannot be fixed safely, leave the repository unchanged and explain why.",
    "",
    "When done, reply with a short summary of what you changed and why.",
  ].join("\n");
}
