import { expect, it } from "vitest";
import { devLogin } from "../src/dev-login.ts";

const login = "devuser:/tmp/Alter Dev/password:local";

it.each(["http://127.0.0.1:4390", "http://127.7.8.9", "https://localhost:4390", "http://[::1]:4390"])(
  "accepts development login on %s", server => {
    expect(devLogin(server, login)).toEqual({ username: "devuser", passwordFile: "/tmp/Alter Dev/password:local" });
  });

it.each([undefined, "", "https://alter.raymor.top", "http://localhost.example", "http://127.0.0.1.example",
  "http://0.0.0.0", "http://[::]", "http://localhost@example.com", "http://user:pass@localhost", "file://localhost/tmp", "localhost:4390"])(
  "ignores development credentials for %s", server => {
    expect(devLogin(server, login)).toBeUndefined();
  });

it.each([undefined, "", "devuser", ":/tmp/password", "devuser:"])("ignores missing or invalid login %s", value => {
  expect(devLogin("http://127.0.0.1:4390", value)).toBeUndefined();
});

it("accepts a remote https server only when opted in", () => {
  expect(devLogin("https://alter.raymor.top", login, true)).toEqual({ username: "devuser", passwordFile: "/tmp/Alter Dev/password:local" });
  expect(devLogin("http://alter.raymor.top", login, true)).toBeUndefined();
  expect(devLogin("https://user:pass@alter.raymor.top", login, true)).toBeUndefined();
});
