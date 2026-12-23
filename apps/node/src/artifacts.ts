import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import path from "node:path";
import { artifactMaxBytes, validArtifactName } from "@alter/node-protocol";
import { inside } from "./config.ts";

export class ArtifactError extends Error {}
const unavailable = "文件不存在或不在此插件的输出目录。";

/** Only this node plugin's output directory is reachable. Links that lead out of it are refused. */
export async function openArtifact(directory: string, name: unknown) {
  if (!validArtifactName(name)) throw new ArtifactError(unavailable);
  const missing = () => { throw new ArtifactError(unavailable); };
  const root = await realpath(directory).catch(missing);
  const file = await realpath(path.join(root, ...name.split("/"))).catch(missing);
  if (file === root || !inside(root, file)) throw new ArtifactError(unavailable);
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(missing);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new ArtifactError("请选择普通文件。");
    if (stat.size > artifactMaxBytes) throw new ArtifactError("文件超过 25 MB。");
    return { handle, size: stat.size };
  } catch (error) { await handle.close(); throw error; }
}
