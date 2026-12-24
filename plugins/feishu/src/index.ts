import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { definePlugin, type Plugin } from "@alter/plugin-sdk";
import { feishuConfigFromEnv } from "./config.ts";
import { connector } from "./connector.ts";
import { receipts } from "./receipts.ts";
import { surface } from "./surface.ts";
import { sdkTransport } from "./transport.ts";
import { checks, feishuGuide } from "./settings.ts";
import { oauth } from "./web.ts";

export default definePlugin(() => {
  let close = async () => {};
  let user:ReturnType<typeof connector>;
  let bot:ReturnType<typeof surface>;
  let web:NonNullable<Plugin["web"]>;
  let check:ReturnType<typeof checks>;
  const plugin:Plugin = {
    tools:Object.fromEntries(["chats","messages","search","message","download","contacts","chat_members","send","reply"]
      .map(name => [name,((args,ctx) => user.plugin.tools![name]!(args,ctx)) satisfies NonNullable<Plugin["tools"]>[string]])),
    describe:(input,ctx) => user.plugin.describe!(input,ctx),
    watchSource:{
      authorize:(where,ctx) => user.plugin.watchSource!.authorize(where,ctx),
      poll:(input,ctx) => user.plugin.watchSource!.poll(input,ctx),
    },
    channel:{
      notifications:(items,ctx) => bot.channel.notifications(items,ctx),
      approvals:(items,ctx) => bot.channel.approvals(items,ctx),
    },
    fileDelivery:(input,ctx) => bot.fileDelivery(input,ctx),
    check:(ctx,probe) => check(ctx,probe),
    web:{
      guide:(input,ctx) => web.guide!(input,ctx),
      start:(input,ctx) => web.start!(input,ctx),
      callback:(input,ctx) => web.callback!(input,ctx),
      disconnect:(input,ctx) => web.disconnect!(input,ctx),
    },
    async init(ctx) {
      const env = ctx.settings as NodeJS.ProcessEnv;
      const redirect = env.ALTER_FEISHU_REDIRECT_URI?.trim();
      const callback = (origin?:string) => redirect || origin + "/api/feishu/oauth/callback";
      web = {async guide({origin}) {
        const {permissionsJson,redirectUri,steps} = feishuGuide(callback(origin));
        return {status:200,body:{steps,fields:[{label:"权限 JSON",value:permissionsJson},{label:"OAuth 回调地址",value:redirectUri}]}};
      }};
      if (ctx.setupOnly) return;
      const config = feishuConfigFromEnv(env)!;
      const hash = createHash("sha256").update(config.domain + "/" + config.appId).digest("hex");
      const dataDir = join(ctx.dataDir,hash);
      mkdirSync(dataDir,{recursive:true,mode:0o700});
      const db = receipts(dataDir,ctx.dataDir);
      close = async () => db.close();
      const changed = () => { void ctx.statusChanged().catch(() => {}); };
      user = connector({config,dataDir,changed,db,now:ctx.now});
      const transport = sdkTransport(config,changed);
      bot = surface({transport,ctx,dataDir,changed,db,redirectUri:redirect});
      const stop = await user.watch();
      close = async () => { try { await bot.stop(); } finally { await stop(); db.close(); } };
      check = checks(config,transport,bot.pairing,user.account);
      Object.assign(web,oauth(user.account,callback));
      await bot.start();
    },
    close: () => close(),
  };
  return plugin;
});
