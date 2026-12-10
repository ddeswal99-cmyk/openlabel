/**
 * Windows spooler transport. Raw printer languages (ZPL/EPL/TSPL) are written straight to
 * the queue with winspool's WritePrinter (the same path BarTender's drivers use for raw
 * jobs); PDF/PNG go through the shell's PrintTo verb. Built on PowerShell so no native
 * module or driver SDK is needed.
 */
import { spawn } from 'node:child_process';
import { unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const RAW_PRINT_SCRIPT = `param([Parameter(Mandatory=$true)][string]$Printer,[Parameter(Mandatory=$true)][string]$Path)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class OpenLabelRaw {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Ansi)]
  public class DOCINFOA {
    [MarshalAs(UnmanagedType.LPStr)] public string pDocName;
    [MarshalAs(UnmanagedType.LPStr)] public string pOutputFile;
    [MarshalAs(UnmanagedType.LPStr)] public string pDataType;
  }
  [DllImport("winspool.Drv", EntryPoint = "OpenPrinterA", SetLastError = true, CharSet = CharSet.Ansi, ExactSpelling = true)]
  public static extern bool OpenPrinter(string name, out IntPtr h, IntPtr defaults);
  [DllImport("winspool.Drv", SetLastError = true, ExactSpelling = true)] public static extern bool ClosePrinter(IntPtr h);
  [DllImport("winspool.Drv", EntryPoint = "StartDocPrinterA", SetLastError = true, CharSet = CharSet.Ansi, ExactSpelling = true)]
  public static extern bool StartDocPrinter(IntPtr h, int level, [In, MarshalAs(UnmanagedType.LPStruct)] DOCINFOA di);
  [DllImport("winspool.Drv", SetLastError = true, ExactSpelling = true)] public static extern bool EndDocPrinter(IntPtr h);
  [DllImport("winspool.Drv", SetLastError = true, ExactSpelling = true)] public static extern bool StartPagePrinter(IntPtr h);
  [DllImport("winspool.Drv", SetLastError = true, ExactSpelling = true)] public static extern bool EndPagePrinter(IntPtr h);
  [DllImport("winspool.Drv", SetLastError = true, ExactSpelling = true)]
  public static extern bool WritePrinter(IntPtr h, IntPtr bytes, int count, out int written);
  public static void Send(string printer, byte[] data) {
    IntPtr h;
    if (!OpenPrinter(printer, out h, IntPtr.Zero)) throw new Exception("Cannot open printer '" + printer + "' (error " + Marshal.GetLastWin32Error() + ")");
    try {
      var di = new DOCINFOA { pDocName = "OpenLabel", pDataType = "RAW" };
      if (!StartDocPrinter(h, 1, di)) throw new Exception("StartDocPrinter failed (" + Marshal.GetLastWin32Error() + ")");
      StartPagePrinter(h);
      IntPtr p = Marshal.AllocCoTaskMem(data.Length);
      try {
        Marshal.Copy(data, 0, p, data.Length);
        int written;
        if (!WritePrinter(h, p, data.Length, out written) || written != data.Length) throw new Exception("WritePrinter failed (" + Marshal.GetLastWin32Error() + ")");
      } finally { Marshal.FreeCoTaskMem(p); }
      EndPagePrinter(h);
      EndDocPrinter(h);
    } finally { ClosePrinter(h); }
  }
}
"@
[OpenLabelRaw]::Send($Printer, [System.IO.File]::ReadAllBytes($Path))
`;

export interface WindowsPrintCommand { command: string; args: string[]; script?: string }

/** Pure: build the PowerShell invocation (tested without Windows). */
export function windowsPrintCommand(printer: string, file: string, raw: boolean, scriptFile = 'openlabel-raw.ps1'): WindowsPrintCommand {
  const base = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];
  if (raw) return { command: 'powershell.exe', args: [...base, '-File', scriptFile, '-Printer', printer, '-Path', file], script: RAW_PRINT_SCRIPT };
  // Non-raw: hand the file to the associated application's PrintTo verb. Values are passed as
  // arguments through the environment-free -Command string only after escaping single quotes.
  const q = (v: string) => `'${v.replace(/'/g, "''")}'`;
  return { command: 'powershell.exe', args: [...base, '-Command', `Start-Process -FilePath ${q(file)} -Verb PrintTo -ArgumentList ${q(printer)} -Wait`] };
}

function run(cmd: string, args: string[], timeoutMs = 300_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let err = '';
    let timedOut = false;
    // PrintTo -Wait can wait on an interactive app; bound it anyway so a hung
    // PowerShell cannot hold the print request forever. Generous because a human
    // may be dismissing a dialog in the associated application.
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    timer.unref?.();
    child.stderr.on('data', (d) => { err += String(d); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error(`Windows print timed out after ${Math.round(timeoutMs / 1000)}s`));
      else if (code === 0) resolve();
      else reject(new Error(`Windows print failed (${code}): ${err.trim()}`));
    });
  });
}

export async function printWindows(bytes: Buffer, printer: string, raw: boolean, ext = 'prn'): Promise<void> {
  const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const file = join(tmpdir(), `openlabel-${stamp}.${ext}`);
  const scriptFile = join(tmpdir(), `openlabel-raw-${stamp}.ps1`);
  const cmd = windowsPrintCommand(printer, file, raw, scriptFile);
  await writeFile(file, bytes);
  if (cmd.script) await writeFile(scriptFile, cmd.script);
  try { await run(cmd.command, cmd.args); }
  finally { await Promise.all([unlink(file), unlink(scriptFile)].map((p) => p.catch(() => undefined))); }
}

/** Installed print queues (Windows spooler or CUPS). */
export function listSystemPrinters(): Promise<string[]> {
  return new Promise((resolve) => {
    const win = process.platform === 'win32';
    const child = spawn(win ? 'powershell.exe' : 'lpstat', win ? ['-NoProfile', '-Command', 'Get-Printer | ForEach-Object Name'] : ['-e'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    let out = '';
    const timer = setTimeout(() => { child.kill(); resolve([]); }, 4000);
    child.stdout.on('data', (d) => { out += String(d); });
    child.on('error', () => { clearTimeout(timer); resolve([]); });
    child.on('close', () => { clearTimeout(timer); resolve(out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)); });
  });
}
