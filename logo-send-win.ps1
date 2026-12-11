# statusline 用 ロゴ画像の送り手の Windows 版の下請け（2026-12-12 追加）
#
# logo-send.cjs が Windows で呼ぶ。指定した pid のプロセス（Claude Code 本体）のコンソールへつなぎ、
# 受け取ったバイト列（Kitty の画像の命令）をそのまま書いて、すぐに離れる。
#
# なぜ PowerShell なのか: Windows には macOS の /dev/ttysNNN のような「端末のファイル」が無い。
# ほかのプロセスのコンソールへ書くには AttachConsole（kernel32）を呼ぶしかなく、Node だけでは呼べない。
# Windows に必ずある PowerShell 5.1 の Add-Type で呼ぶ（依存パッケージを増やさない）。
#
# 呼び出し: powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File logo-send-win.ps1 -TargetPid <pid> -B64 <base64>
# 終了コード: 0 = 書けた / 1xxxxx = つなげなかった / 2xxxxx = CONOUT$ を開けなかった / 3xxxxx = 書けなかった
#   （下 5 桁は Win32 のエラー番号）。失敗しても何も表示しない（fail-open）。
param([int]$TargetPid, [string]$B64)

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ClaudeStatuslineConsole {
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AttachConsole(uint pid);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sec, uint disp, uint flags, IntPtr tmpl);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool WriteFile(IntPtr h, byte[] buf, uint n, out uint written, IntPtr ov);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);
  public static int Write(uint pid, byte[] data) {
    FreeConsole();  // 自分のコンソール（見えない新しいもの）から離れてから、相手のコンソールへつなぐ
    if (!AttachConsole(pid)) return 100000 + Marshal.GetLastWin32Error();
    // GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, OPEN_EXISTING
    IntPtr h = CreateFileW("CONOUT$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
    if (h == new IntPtr(-1)) { int e = Marshal.GetLastWin32Error(); FreeConsole(); return 200000 + e; }
    uint written;
    bool ok = WriteFile(h, data, (uint)data.Length, out written, IntPtr.Zero);
    int err = ok ? 0 : 300000 + Marshal.GetLastWin32Error();
    CloseHandle(h);
    FreeConsole();
    return err;
  }
}
'@

exit [ClaudeStatuslineConsole]::Write([uint32]$TargetPid, [Convert]::FromBase64String($B64))
