import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { serveStatic } from "@alter/core/static";

it("makes HTML revalidate and caches hashed assets for good", async () => {
  const dist = await mkdtemp(join(tmpdir(), "alter-static-"));
  await mkdir(join(dist, "assets"));
  await writeFile(join(dist, "index.html"), "<script src=/assets/index-abc.js></script>");
  await writeFile(join(dist, "assets", "index-abc.js"), "");
  const server = createServer((req, res) => void serveStatic(dist, req.url!, res));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    expect((await fetch(`${base}/index.html`)).headers.get("cache-control")).toBe("no-cache");
    expect((await fetch(`${base}/missing-route`)).headers.get("cache-control")).toBe("no-cache");
    expect((await fetch(`${base}/assets/index-abc.js`)).headers.get("cache-control")).toContain("immutable");
  } finally {
    server.close();
    await rm(dist, { recursive: true, force: true });
  }
});
