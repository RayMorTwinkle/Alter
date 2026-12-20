import type { AlterApp, PluginRouteContext } from "@alter/core";
import { HttpError } from "@alter/core/static";

export async function skillsRoute(skills: AlterApp["skills"], { req, path, body, json, mutation }: PluginRouteContext) {
  const { method } = req;
  if (path === "/api/skills") {
    if (method === "GET") return json(200, await skills.list());
    throw new HttpError(405, "Method not allowed");
  }
  const [name, resource, ...rest] = path.slice("/api/skills/".length).split("/");
  if (!name) throw new HttpError(400, "Expected a skill name");

  async function field(key: string) {
    const data = await body();
    if (Object.keys(data).length !== 1 || !Object.hasOwn(data, key)) throw new HttpError(400, `Expected ${key}`);
    return data[key];
  }
  async function string(key: string) {
    const value = await field(key);
    if (typeof value !== "string") throw new HttpError(400, `Expected string ${key}`);
    return value;
  }
  if (resource === undefined) {
    if (method === "GET") return json(200, await skills.get(name));
    if (method === "PUT") return mutation(200, await skills.put(name, await string("content")));
    if (method === "DELETE") {
      await skills.delete(name);
      return mutation(204);
    }
    if (method === "PATCH") {
      const enabled = await field("enabled");
      if (typeof enabled !== "boolean") throw new HttpError(400, "Expected boolean enabled");
      return mutation(200, await skills.setEnabled(name, enabled));
    }
  } else if (resource === "files" && rest.length) {
    const file = rest.join("/");
    if (method === "GET") return json(200, await skills.getFile(name, file));
    if (method === "PUT") return mutation(200, await skills.putFile(name, file, await string("content")));
    if (method === "DELETE") {
      await skills.deleteFile(name, file);
      return mutation(204);
    }
  } else if (resource === "copy" && !rest.length) {
    if (method === "POST") return mutation(200, await skills.copy(name));
  } else if (resource === "history" && rest.length <= 1) {
    if (method === "GET") return json(200, rest.length ? await skills.version(name, rest[0]!) : await skills.history(name));
  } else if (resource === "restore" && !rest.length) {
    if (method === "POST") return mutation(200, await skills.restore(name, await string("id")));
  } else throw new HttpError(404, "Unknown skill endpoint");
  throw new HttpError(405, "Method not allowed");
}
