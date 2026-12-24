import { execFile, spawn } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

const shell = () => path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const encoded = (command: string) => ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden",
  "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")];
const literal = (s: string) => "'" + s.replaceAll("'", "''") + "'";

export async function verifyWindowsInstaller(installer: string, installed: string, version: string) {
  const { stdout } = await promisify(execFile)(shell(), encoded([
    "$ErrorActionPreference = 'Stop'",
    "Import-Module (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1')",
    `$current = Get-AuthenticodeSignature -LiteralPath ${literal(installed)}`,
    `$next = Get-AuthenticodeSignature -LiteralPath ${literal(installer)}`,
    "if ($current.Status -ne 'Valid' -or $next.Status -ne 'Valid' -or !$current.SignerCertificate.Thumbprint -or $current.SignerCertificate.Thumbprint -ne $next.SignerCertificate.Thumbprint) { exit 1 }",
    `$info = (Get-Item -LiteralPath ${literal(installer)}).VersionInfo`,
    `if ($info.ProductName -ne 'Alter' -or $info.ProductVersion -cne ${literal(version)}) { exit 2 }`,
    "$next.SignerCertificate.Thumbprint",
  ].join("\r\n")), { windowsHide: true, timeout: 30_000 }).catch(() => {
    throw new Error("Windows 更新包的签名、发布者或版本校验失败");
  });
  return stdout.trim();
}

export async function startWindowsReplacement(installer: string) {
  const child = spawn(shell(), encoded([
    `Wait-Process -Id ${process.pid} -ErrorAction SilentlyContinue`,
    `Start-Process -FilePath ${literal(installer)} -ArgumentList '/S', '--updated', '--force-run' -WindowStyle Hidden`,
  ].join("\r\n")), { detached: true, windowsHide: true, stdio: "ignore" });
  await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
  child.unref();
}
