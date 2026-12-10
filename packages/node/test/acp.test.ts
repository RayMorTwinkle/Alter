import { describe, expect, it } from "vitest";
import { permissionEnv as dshEnv } from "../src/executor-plugins/dsh.ts";
import { permissionEnv as opencodeEnv } from "../src/executor-plugins/opencode.ts";

describe("permission tiers reach the agent process", () => {
  it("maps tiers to dsh sandbox modes and opencode permission config", () => {
    expect(dshEnv("restricted", {}).DSH_PERMISSION_MODE).toBe("read-only");
    expect(dshEnv("full", {}).DSH_PERMISSION_MODE).toBe("danger-full-access");
    expect(JSON.parse(opencodeEnv("restricted", {}).OPENCODE_CONFIG_CONTENT!)).toEqual({ permission: { edit: "ask", bash: "ask", webfetch: "ask" } });
    expect(JSON.parse(opencodeEnv("auto", {}).OPENCODE_CONFIG_CONTENT!).permission.bash).toBe("ask");
  });
});
