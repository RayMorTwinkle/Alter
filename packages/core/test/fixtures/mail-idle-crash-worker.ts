import { setTimeout as delay } from "node:timers/promises";
import { createModels } from "@earendil-works/pi-ai/models";
import { createMailPlugin } from "../../../../plugins/mail/test/fixture.ts";
import { config, fakeMail } from "../../../../plugins/mail/test/fake.ts";
import { context, Events, openAlter, openNodeSqliteStorage } from "../../src/index.ts";

const mail = fakeMail();
mail.inbox.set(1, { uid: 1, seq: 1, internalDate: new Date(0), envelope: { messageId: "<old>" } });
const app = await openAlter(await openNodeSqliteStorage(process.argv[2]!), createModels(), { provider: "unused", modelId: "unused" },
  undefined, {}, { plugins: [createMailPlugin({...config,dataDir:process.argv[2]!+".mail"}, mail.clients)] });
mail.inbox.set(3, { uid: 3, seq: 3, internalDate: new Date(), envelope: { messageId: "<first>" } });
mail.sessions.at(-1)!.emit("exists");
while (!(await app.harness.snapshot(Events, app.main.id, context))?.entries.some(event => event.ref === "INBOX/11/3")) await delay(10);
process.channel!.ref();
process.send!("INBOX/11/3");
