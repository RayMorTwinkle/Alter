// Test double for Windows, where spawn cannot execute a shebang script.
using System;
using System.IO;
class PythonFixture {
    static int Main(string[] args) {
        if (args.Length == 2 && args[0] == "-c" && args[1] == "print(1)") {
            Console.WriteLine(1);
            return 0;
        }
        if (args.Length < 4 || args[0] != "venv") return 1;
        string exe = typeof(PythonFixture).Assembly.Location;
        if (Path.GetFileName(exe) == "slow.exe") System.Threading.Thread.Sleep(200);
        var bin = Directory.CreateDirectory(Path.Combine(args[3], "Scripts"));
        File.Copy(exe, Path.Combine(bin.FullName, "python.exe"));
        return 0;
    }
}
