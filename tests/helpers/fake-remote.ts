import {
  buildGitEnv,
  Git,
  runCommand,
  type CommandResult,
} from "../../src/integrations/git.js";

export interface FakeRemote {
  /** Branch names that exist on the emulated remote. */
  branches: Set<string>;
  /** Branches pushed, in order. */
  pushed: string[];
}

/**
 * Real git for everything local, with push/ls-remote emulated in memory so
 * tests never need a network or a working local push (sandboxes may fail
 * local pushes with EXDEV).
 */
export function createFakeRemoteGit(
  env: NodeJS.ProcessEnv,
  remote?: FakeRemote,
): { git: Git; remote: FakeRemote } {
  const resolvedRemote: FakeRemote = remote ?? {
    branches: new Set<string>(),
    pushed: [],
  };
  const gitEnv = buildGitEnv(env);
  const git = new Git({
    env: gitEnv,
    run: async (
      command: string,
      args: readonly string[],
      options,
    ): Promise<CommandResult> => {
      if (command === "git" && args[0] === "-C") {
        const dir = args[1]!;
        const rest = args.slice(2);
        if (rest[0] === "push") {
          if (rest.includes("--set-upstream")) {
            const refspec = rest[rest.length - 1] ?? "";
            const branch =
              refspec.replace(/^refs\/heads\//, "").split(":")[0] ?? "";
            resolvedRemote.branches.add(branch);
            resolvedRemote.pushed.push(branch);
            const update = await runCommand(
              "git",
              ["-C", dir, "update-ref", `refs/remotes/origin/${branch}`, "HEAD"],
              { env: gitEnv },
            );
            if (update.exitCode !== 0) return update;
            return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
          }
          if (rest.includes("--delete")) {
            const branch = rest[rest.length - 1] ?? "";
            if (!resolvedRemote.branches.delete(branch)) {
              return {
                stdout: "",
                stderr: "remote ref does not exist",
                exitCode: 1,
                timedOut: false,
              };
            }
            await runCommand(
              "git",
              ["-C", dir, "update-ref", "-d", `refs/remotes/origin/${branch}`],
              { env: gitEnv },
            );
            return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
          }
        }
        if (rest[0] === "ls-remote" && rest[1] === "--heads") {
          const branch = (rest[rest.length - 1] ?? "").replace(
            /^refs\/heads\//,
            "",
          );
          const line = resolvedRemote.branches.has(branch)
            ? `0000000000000000000000000000000000000000\trefs/heads/${branch}\n`
            : "";
          return { stdout: line, stderr: "", exitCode: 0, timedOut: false };
        }
      }
      return runCommand(command, args, options);
    },
  });
  return { git, remote: resolvedRemote };
}
