export function devLogin(server: string | undefined, login: string | undefined) {
  const url = server && URL.parse(server);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      !(url.hostname === "localhost" || url.hostname === "[::1]" || /^127(?:\.\d+){3}$/.test(url.hostname))) return;
  const separator = login?.indexOf(":") ?? -1;
  if (!login || separator < 1 || separator === login.length - 1) return;
  return { username: login.slice(0, separator), passwordFile: login.slice(separator + 1) };
}
