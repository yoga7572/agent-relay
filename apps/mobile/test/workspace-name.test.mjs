import { workspaceName } from "../src/lib/workspace-name.ts";

describe("workspaceName", () => {
  it("returns the final directory from POSIX and Windows paths", () => {
    expect(workspaceName("/Users/lea/projects/agent-relay")).toBe("agent-relay");
    expect(workspaceName("C:\\Users\\lea\\projects\\agent-relay")).toBe("agent-relay");
  });

  it("ignores trailing separators and empty paths", () => {
    expect(workspaceName("C:\\Users\\lea\\projects\\agent-relay\\")).toBe("agent-relay");
    expect(workspaceName("/Users/lea/projects/agent-relay/")).toBe("agent-relay");
    expect(workspaceName(undefined)).toBeUndefined();
  });
});
