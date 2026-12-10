import { ExecutorRegistry } from "./executor-plugin.ts";
import { claudeCode } from "./executor-plugins/claude-code.ts";
import { codex } from "./executor-plugins/codex.ts";
import { dsh } from "./executor-plugins/dsh.ts";
import { opencode } from "./executor-plugins/opencode.ts";
import { pi } from "./executor-plugins/pi.ts";

export const executors = new ExecutorRegistry([claudeCode, codex, opencode, dsh, pi]);
