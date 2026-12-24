export type Helper = { bashPath?: string; bundledUv?: string; uvPath?: string; label: string; program: string; script: string; nodeHome?: string; searchPath: string; pathPrefix?: string; npmCli?: string; serviceDir?: string;
  piEntry?: string; runtimeEnv?: { ALTER_RUNTIME?: string; ALTER_DEV_BRAIN_RUNTIME?: string } };

export function helperEnvironment(helper: Helper) {
  const env: Record<string, string> = { ELECTRON_RUN_AS_NODE: "1" };
  if (helper.bashPath) env.ALTER_BASH_PATH = helper.bashPath;
  if (helper.bundledUv) env.ALTER_UV_BUNDLED_PATH = helper.bundledUv;
  if (helper.uvPath) env.ALTER_UV_PATH = helper.uvPath;
  if (helper.nodeHome) env.ALTER_NODE_HOME = helper.nodeHome;
  if (helper.pathPrefix) env.ALTER_NODE_PATH_PREFIX = helper.pathPrefix;
  if (helper.npmCli) env.ALTER_NODE_NPM_CLI = helper.npmCli;
  if (helper.runtimeEnv?.ALTER_RUNTIME === "development" && helper.runtimeEnv.ALTER_DEV_BRAIN_RUNTIME) {
    env.ALTER_RUNTIME = "development";
    env.ALTER_DEV_BRAIN_RUNTIME = helper.runtimeEnv.ALTER_DEV_BRAIN_RUNTIME;
  }
  return env;
}
