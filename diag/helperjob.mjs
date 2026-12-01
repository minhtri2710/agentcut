// Windows: the vision helper (python, started by uv) spawns ffmpeg. A hard kill (TerminateProcess) of python leaves that ffmpeg running.
// Does a kill-on-close job object that python puts itself in at startup take its ffmpeg with it? Run directly and under `uv run`,
// with a control without the job; and: does TerminateProcess of uv alone take python and its ffmpeg?
import { spawn, spawnSync } from "node:child_process";
const PY = String.raw`
import ctypes, subprocess, sys, time
from ctypes import wintypes
res = "nojob"
if sys.argv[1] == "job":
    k = ctypes.WinDLL("kernel32", use_last_error=True)
    k.CreateJobObjectW.restype = wintypes.HANDLE; k.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
    k.SetInformationJobObject.restype = wintypes.BOOL; k.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
    k.AssignProcessToJobObject.restype = wintypes.BOOL; k.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    k.GetCurrentProcess.restype = wintypes.HANDLE
    class Basic(ctypes.Structure): _fields_ = [("a", ctypes.c_int64), ("b", ctypes.c_int64), ("LimitFlags", wintypes.DWORD), ("c", ctypes.c_size_t), ("d", ctypes.c_size_t), ("e", wintypes.DWORD), ("f", ctypes.c_size_t), ("g", wintypes.DWORD), ("h", wintypes.DWORD)]
    class Ext(ctypes.Structure): _fields_ = [("basic", Basic), ("io", ctypes.c_uint64 * 6), ("m", ctypes.c_size_t * 4)]
    job = k.CreateJobObjectW(None, None)
    info = Ext(); info.basic.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    s = k.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info))  # JobObjectExtendedLimitInformation
    a = k.AssignProcessToJobObject(job, k.GetCurrentProcess())
    res = "job=%s set=%s assign=%s err=%s" % (bool(job), s, a, ctypes.get_last_error())
f = subprocess.Popen(["ffmpeg", "-v", "error", "-nostdin", "-re", "-f", "lavfi", "-i", "testsrc2=d=120", "-f", "null", "-"], stdin=subprocess.DEVNULL)
print("%d %d %s" % (__import__("os").getpid(), f.pid, res), flush=True)
time.sleep(120)
`;
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const py = spawnSync("python", ["-c", "import sys; print(sys.version)"], { encoding: "utf8" }).stdout.trim();
console.log(`python ${py}; uv ${spawnSync("uv", ["--version"], { encoding: "utf8" }).stdout?.trim()}`);
for (const launch of ["direct", "uv"]) for (const mode of ["nojob", "job"]) for (const kill of launch === "uv" ? ["python", "uv"] : ["python"]) {
  const args = ["-c", PY, mode];
  const ch = launch === "uv" ? spawn("uv", ["run", "--no-project", "--no-config", "--quiet", "python", ...args], { stdio: ["pipe", "pipe", "inherit"] }) : spawn("python", args, { stdio: ["pipe", "pipe", "inherit"] });
  let out = "";
  ch.stdout.on("data", (d) => (out += d));
  for (let i = 0; i < 200 && !out.includes("\n"); i++) await pause(50);
  const [pyPid, ffPid, ...res] = out.trim().split(" ");
  const p = +pyPid, f = +ffPid;
  if (kill === "uv") ch.kill(); else spawnSync("taskkill", ["/F", "/PID", String(p)]); // taskkill /F is TerminateProcess on that one pid, no tree
  await pause(1500);
  console.log(`${launch} ${mode} kill=${kill}: [${res.join(" ")}] python ${p} alive=${alive(p)}, ffmpeg ${f} alive=${alive(f)}`);
  for (const q of [f, p, ch.pid]) if (q && alive(q)) try { process.kill(q); } catch {}
}
