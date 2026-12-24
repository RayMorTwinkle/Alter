import pkg from "../package.json" with { type: "json" };

// A Windows release can advance without changing the version used by macOS.
export function desktopVersion(windows) {
  if (!windows || !process.env.ALTER_WINDOWS_VERSION) return pkg.version;
  const version = process.env.ALTER_WINDOWS_VERSION;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("无效的 Windows 版本号");
  return version;
}
