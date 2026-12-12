import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { Readable } from "node:stream";

const blocked = new BlockList();
for (const [ip, bits] of Object.entries({
  "0.0.0.0": 8, "10.0.0.0": 8, "100.64.0.0": 10, "127.0.0.0": 8, "169.254.0.0": 16, "172.16.0.0": 12,
  "192.0.0.0": 24, "192.0.2.0": 24, "192.31.196.0": 24, "192.52.193.0": 24, "192.88.99.0": 24,
  "192.168.0.0": 16, "192.175.48.0": 24, "198.18.0.0": 15, "198.51.100.0": 24, "203.0.113.0": 24, "224.0.0.0": 3,
  "168.63.129.16": 32,
})) blocked.addSubnet(ip, bits, "ipv4");
for (const [ip, bits] of Object.entries({ "2001::": 23, "2001:db8::": 32, "2002::": 16, "2620:4f:8000::": 48, "3fff::": 20 }))
  blocked.addSubnet(ip, bits, "ipv6");

const global6 = new BlockList();
global6.addSubnet("2000::", 3, "ipv6");

export function publicAddress(ip: string) {
  return isIP(ip) === 4 ? !blocked.check(ip, "ipv4") :
    isIP(ip) === 6 && global6.check(ip, "ipv6") && !blocked.check(ip, "ipv6");
}

// A local fake-ip proxy (TUN mode) answers DNS with addresses from a reserved range and resolves the real host itself.
// ALTER_FAKE_IP_RANGES lists those ranges (e.g. "198.18.0.0/15,fdfe:dcba:9876::/64") so hostnames still pass the check.
export function fakeIpRanges(value = process.env.ALTER_FAKE_IP_RANGES) {
  const list = new BlockList();
  for (const range of (value ?? "").split(",").map(part => part.trim()).filter(Boolean)) {
    const [ip, bits] = range.split("/");
    const family = isIP(ip ?? "");
    if (!family || !/^\d+$/.test(bits ?? "")) throw new Error(`ALTER_FAKE_IP_RANGES 格式不对：${range}`);
    list.addSubnet(ip!, Number(bits), family === 4 ? "ipv4" : "ipv6");
  }
  return list;
}

export function createPublicHttpFetch(options: {
  privateError: () => Error;
  allowFakeIp?: boolean;
}) {
  return async (url: URL, init: RequestInit): Promise<Response> => {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (isIP(host) && !publicAddress(host)) throw options.privateError();
    const fake = options.allowFakeIp ? fakeIpRanges() : undefined;
    const resolvedPublic = (address: string) => publicAddress(address) ||
      (fake ? fake.check(address, isIP(address) === 4 ? "ipv4" : "ipv6") : false);
    init.signal?.throwIfAborted();
    const transport = url.protocol === "https:" ? https : http;
    // Pin the checked address through connect while preserving the HTTP host and TLS name.
    return new Promise((resolve, reject) => {
      const req = transport.request(url, {
        method: init.method,
        headers: Object.fromEntries(new Headers(init.headers)),
        signal: init.signal ?? undefined,
        agent: false,
        lookup: (hostname, lookupOptions, cb) => {
          void lookup(hostname, { all: true }).then(addresses => {
            const first = addresses[0];
            if (!first || !addresses.every(({ address }) => resolvedPublic(address))) cb(options.privateError(), "", 0);
            else if (lookupOptions.all) cb(null, addresses);
            else cb(null, first.address, first.family);
          }, error => cb(error, "", 0));
        },
      }, res => {
        const status = res.statusCode!;
        if (status < 200 || status > 599) { res.destroy(); reject(new Error("Invalid upstream status")); return; }
        const headers = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (typeof value === "string") headers.set(key, value);
        }
        if ([204, 205, 304].includes(status)) {
          res.resume();
          resolve(new Response(null, { status, headers }));
        } else {
          const body = Readable.toWeb(res, {
            strategy: { highWaterMark: res.readableHighWaterMark, size: (chunk: Uint8Array) => chunk.byteLength },
          }) as ReadableStream<Uint8Array>;
          resolve(new Response(body, { status, headers }));
        }
      });
      req.on("error", reject);
      req.on("upgrade", (_, socket) => { socket.destroy(); reject(new Error("Unexpected upstream upgrade")); });
      req.end(typeof init.body === "string" ? init.body : undefined);
    });
  };
}
