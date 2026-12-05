export type CliEffects = { read?: string[][]; irreversible?: string[][] };
export type CliEffectRules = { effects: CliEffects; ghApi?: true };

export function validCliEffects(value: unknown): value is CliEffects {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.entries(value).every(([key, prefixes]) => (key === "read" || key === "irreversible") &&
      Array.isArray(prefixes) && prefixes.every(prefix => Array.isArray(prefix) && prefix.length > 0 &&
        prefix.every(arg => typeof arg === "string" && arg.length > 0)));
}

const globalValueFlags = new Set(["-R", "--repo", "--hostname"]);
const apiValueFlags = new Set(["method", "field", "raw-field", "input", "hostname", "repo", "header", "preview", "template", "jq", "cache"]);
const apiBoolFlags = new Set(["include", "slurp", "paginate", "silent", "verbose", "allow-escape-sequences", "help"]);
const apiShortFlags: Record<string, string> = { X: "method", F: "field", f: "raw-field", H: "header",
  R: "repo", p: "preview", t: "template", q: "jq", i: "include", h: "help" };

function ghApiIsRead(args: string[]) {
  let method: string | undefined, body = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (arg === "-" || !arg.startsWith("-")) continue;
    let flag: string, value: string | undefined;
    if (arg.startsWith("--")) {
      const equals = arg.indexOf("=");
      flag = arg.slice(2, equals < 0 ? undefined : equals);
      if (equals >= 0) value = arg.slice(equals + 1);
    } else {
      // pflag permits grouped boolean shorthands before a value flag, e.g. -iXGET.
      let short = arg.slice(1);
      while (/^[ih][^=]/.test(short)) short = short.slice(1);
      flag = Object.hasOwn(apiShortFlags, short[0]!) ? apiShortFlags[short[0]!]! : "";
      if (short.length > 1) value = short.slice(1).replace(/^=/, "");
    }
    if (apiBoolFlags.has(flag)) continue;
    if (!apiValueFlags.has(flag)) return false;
    value ??= args[++i];
    if (value === undefined) return false;
    if (flag === "method") method = value;
    if (flag === "input" || flag === "field" || flag === "raw-field") body = true;
  }
  return method === undefined ? !body : method.toUpperCase() === "GET";
}

export function cliEffectFor({ effects, ghApi }: CliEffectRules, input: unknown): "read" | "write" | "irreversible" {
  const args = (input as { args?: unknown } | null)?.args;
  if (!Array.isArray(args) || !args.every(arg => typeof arg === "string")) return "write";
  let first = 0;
  while (args[first]?.startsWith("-") && args[first] !== "-") {
    const arg = args[first++]!;
    if (arg === "--") break;
    if (globalValueFlags.has(arg) || ghApi && (arg === "--method" || arg === "-X")) first++;
  }
  const matches = (prefix: string[]) => {
    let i = first;
    return prefix.every(token => {
      while (args[i] !== token && /^(?:-R.*|--(?:repo|hostname)(?:=.*)?)$/.test(args[i] ?? "")) {
        if (globalValueFlags.has(args[i++]!)) i++;
      }
      return args[i++] === token;
    });
  };
  if (ghApi && args[first] === "api" &&
    effects.read?.some(prefix => prefix.length === 3 && prefix[0] === "api" && prefix[1] === "--method" && prefix[2] === "GET")) {
    const leading = args.slice(0, first);
    return !leading.includes("--") && ghApiIsRead([...leading, ...args.slice(first + 1)]) ? "read" : "write";
  }
  if (effects.read?.some(matches)) return "read";
  if (effects.irreversible?.some(matches)) return "irreversible";
  return "write";
}
