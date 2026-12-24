import type { Plugin } from "@alter/plugin-sdk";
import type { FeishuAccount } from "./account.ts";

export function oauth(account:FeishuAccount, redirect:(origin?:string)=>string):NonNullable<Plugin["web"]> {
  return {
    async start({origin}) { return {status:302,body:account.start(redirect(origin))}; },
    async callback({query}) {
      try {
        if (await account.callback(query.state ?? null, query.code ?? null)) return {status:302,body:"/app"};
        return {status:400,body:{error:"授权请求无效或已过期，请从 Web 设置重新连接。"}};
      } catch {
        return {status:502,body:{error:"飞书账号连接失败，请检查应用权限和回调地址后重试。"}};
      }
    },
    async disconnect() { await account.disconnect(); return {status:204,body:null}; },
  };
}
