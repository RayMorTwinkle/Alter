import { dirname } from "node:path";
import { createGatewayModels, openAlter, openNodeSqliteStorage, submitMessage } from "../../src/index.ts";
import { gatewayConfig } from "../../src/config.ts";

const [, , database, address] = process.argv;
const config = gatewayConfig({ ALTER_DATA_DIR: dirname(database!), ALTER_LLM_BASE_URL: address, ALTER_LLM_API_KEY: "offline-key",
  ALTER_MAIN_MODEL: "offline/primary,offline/backup", ALTER_TASK_MODEL: "offline/backup" });
const { models, mainModel, taskModel, thinking } = await createGatewayModels(config, { fetch: async () => new Response(null, { status: 503 }) });
const app = await openAlter(await openNodeSqliteStorage(database!), models, mainModel, taskModel, thinking);
app.harness.resume();
await submitMessage(app.main, "test");
