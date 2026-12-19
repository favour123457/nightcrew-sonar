import { describe, expect, it } from "vitest";
import { CREW_ROLE_NAMES, crewAgents } from "../src/crew/roles.js";

describe("crewAgents", () => {
  it("defines a named Omega agent for every crew role", () => {
    for (const role of CREW_ROLE_NAMES) {
      const agent = crewAgents[role];
      expect(agent.spec.id).toBe(role.toLowerCase());
      expect(agent.spec.name).toBe(role);
      expect(agent.spec.instructions.length).toBeGreaterThan(20);
      expect(agent.spec.model).toBe("echo");
      expect(agent.spec.tools).toEqual([]);
    }
  });
});
