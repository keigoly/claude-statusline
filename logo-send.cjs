#!/usr/bin/env node
'use strict';
/**
 * statusline 用 ロゴ画像の送り手（2026-12-11 追加）
 *   Claude の行と Antigravity の行の先頭に出すロゴ画像を、Kitty の画像方式で端末へ送る。
 *   statusline.cjs が描くのは画像を指すプレースホルダ文字だけで、画像の本体はここが送る。
 *
 * 呼び出し: statusline.cjs から detached spawn される（描画をブロックしない）。
 *   引数: <起点の pid> <マーカーのパス> <画像番号>:<PNG のパス> ...
 *
 * なぜ別プロセスで、なぜ端末を探すのか（2026-12-11 実測・Claude Code 2.1.345 / cmux 内蔵 Ghostty 1.3.2）:
 *   - statusline の stdout に画像の命令（APC `ESC _ G … ESC \`）を混ぜても、Claude Code が取り除く
 *   - /dev/tty は開けない。Claude Code はステータスラインを制御端末なしで起動する（ENXIO）
 *   - 親をたどると Claude Code 本体が端末（/dev/ttysNNN）を持っている。そこへ直接書くと端末に届き、
 *     プレースホルダ文字の位置にロゴが描かれた
 *   親をたどるには ps を起動する（1 回 10〜50ms）。描画の中ではやらず、ここでやる。見つけた端末は
 *   マーカーに書いておき、持ち主の Claude Code が生きている間は 2 回目から ps を省く。
 *   起点は Claude Code 本体の pid（本体が子へ渡す env の CLAUDE_PID）。statusline の親（sh）を起点に
 *   すると、ここが ps を叩く頃には親がもう終わっていて、たどれないことがあった。
 *
 * 送る命令: a=T（受け取って配置）・U=1（プレースホルダ文字で描く仮想配置）・f=100（PNG）・
 *   t=f（ファイルの場所を渡す。端末が自分でファイルを読む）・c=2,r=1（2 マス × 1 行）・
 *   q=2（端末からの返事を止める。返事は Claude Code の入力に混ざるので必須）。
 *   ファイルの場所だけを送るので 1 枚 100 バイト台で、Claude Code の出力と混ざる余地が小さい。
 *
 * 渡すファイルは、元の PNG を一時ディレクトリへ写したもの（2026-12-12 追加）:
 *   Orca（1.4.277 / 1.4.304）は t=f で読むファイルを「その端末の作業フォルダか一時フォルダの中にある」
 *   「ハードリンクもシンボリックリンクも無い普通のファイル」に限っている。~/.claude/statusline-logos は
 *   外れるので、マーカーと同じ一時ディレクトリの img/ へ写して、その場所を渡す。Ghostty は場所を問わないが、
 *   端末ごとに分けず同じ写しを渡す。写しは元と大きさか更新時刻が違うときだけ作り直す。
 *   Orca の画面がほかの機械にあっても（別の機械の端末を手元の Orca で見るなど）、ファイルは端末が動いている
 *   機械の Orca が読む。写しも端末と同じ機械に置くので、そのまま届く。
 *
 * Windows（2026-12-12 追加）:
 *   Windows には /dev/ttysNNN のような端末のファイルが無い。代わりに logo-send-win.ps1（PowerShell）が
 *   Claude Code 本体（CLAUDE_PID）のコンソールへ AttachConsole でつなぎ、同じ命令を書く。Orca 1.4.304 の
 *   Windows の端末（同梱の ConPTY = OpenConsole 1.23）は、Kitty の命令を素通しして Orca まで届けた
 *   （実機で確認。プレースホルダ文字も届く）。PowerShell の起動に 1 回 0.5 秒前後かかるが、送り手は
 *   detached で、送るのは既定 60 秒に 1 回なので描画は待たない。
 *
 * 失敗方針（fail-open）: 端末が見つからない・書けない（O_NONBLOCK で EAGAIN 等）ときは何もせず終わる。
 *   ロゴの欄が空白になるだけで、次の送り直しの時期にまた試す。
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const [startPid, marker, ...specs] = process.argv.slice(2);

// pid の親と端末を返す。端末が無ければ tty は null（ps は "??" や "?" を出す）。
function psOf(pid) {
  const out = execFileSync('ps', ['-o', 'ppid=,tty=', '-p', String(pid)], {
    encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'],
  }).trim().split(/\s+/);
  const tty = out[1] && !/^\?+$/.test(out[1]) ? out[1] : null;
  return { ppid: Number(out[0]), tty };
}

// 起点から親へたどり、最初に端末を持つプロセスを返す（statusline → sh → Claude Code 本体）。
function findTty(pid) {
  for (let i = 0; i < 8 && pid > 1; i++) {
    let r;
    try { r = psOf(pid); } catch (_) { return null; }
    if (r.tty) return { pid, tty: r.tty.startsWith('/dev/') ? r.tty : `/dev/${r.tty}` };
    pid = r.ppid;
  }
  return null;
}

// 元の PNG を dir へ写し、写しの場所を返す。写しが元と同じ大きさ・同じ更新時刻なら作り直さない。
// 途中のファイルを端末に読ませないよう、別名で書いてから置き換える。
function stage(file, dir) {
  const src = fs.statSync(file);
  const dst = path.join(dir, path.basename(file));
  try {
    const d = fs.lstatSync(dst);
    if (d.isFile() && d.nlink === 1 && d.size === src.size && Math.floor(d.mtimeMs) === Math.floor(src.mtimeMs)) return dst;
  } catch (_) {}
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${dst}.${process.pid}.tmp`;
  try {
    fs.copyFileSync(file, tmp);
    fs.utimesSync(tmp, src.atime, src.mtime);
    fs.renameSync(tmp, dst);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
  return dst;
}

// Windows: 下請けの PowerShell に、pid のコンソールへ seq を書かせる。失敗は例外で返る（終了コードが 0 以外）。
// windowsHide で PowerShell は見えない新しいコンソールで起動し、下請けがそこから離れて相手へつなぐ。
function writeWin(pid, seq) {
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const helper = path.join(__dirname, 'logo-send-win.ps1');
  execFileSync(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper,
    '-TargetPid', String(pid), '-B64', Buffer.from(seq).toString('base64')],
  { stdio: 'ignore', windowsHide: true, timeout: 20000 });
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function main() {
  if (!marker || !specs.length) return;
  const win = process.platform === 'win32';
  let found = null;
  if (win) {
    // Windows は端末を探さない。起点（CLAUDE_PID）のコンソールへ直接つなぐ。
    const pid = Number(startPid);
    if (Number.isInteger(pid) && pid > 0 && alive(pid)) found = { pid, tty: null };
  } else {
    // 前回見つけた端末を使い回す（持ち主がまだ生きている間だけ）。
    try {
      const m = JSON.parse(fs.readFileSync(marker, 'utf8'));
      if (m && typeof m.tty === 'string' && Number.isInteger(m.pid) && alive(m.pid)) found = { pid: m.pid, tty: m.tty };
    } catch (_) {}
    if (!found) found = findTty(Number(startPid));
  }
  if (!found) return;

  const imgDir = path.join(path.dirname(marker), 'img');
  let seq = '';
  for (const s of specs) {
    const i = s.indexOf(':');
    const id = Number(s.slice(0, i));
    let file = s.slice(i + 1);
    if (!Number.isInteger(id) || id <= 0 || !file) continue;
    try { file = stage(file, imgDir); } catch (_) { continue; }
    seq += `\x1b_Ga=T,U=1,f=100,t=f,i=${id},c=2,r=1,q=2;${Buffer.from(file).toString('base64')}\x1b\\`;
  }
  if (!seq) return;

  if (win) {
    try { writeWin(found.pid, seq); } catch (_) { return; }
  } else {
    let fd;
    try {
      // O_NOCTTY: この端末を自分の制御端末にしない / O_NONBLOCK: 端末が詰まっていても待たない
      fd = fs.openSync(found.tty, fs.constants.O_WRONLY | fs.constants.O_NOCTTY | fs.constants.O_NONBLOCK);
      fs.writeSync(fd, seq);
    } catch (_) {
      return;
    } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) {} }
    }
  }
  try { fs.writeFileSync(marker, JSON.stringify({ pid: found.pid, tty: found.tty, sentAt: Math.floor(Date.now() / 1000) })); } catch (_) {}

  // 1 日以上触られていないマーカー（終わったセッションのもの）を片付ける。写しを置く img/ は消さない。
  try {
    const dir = path.dirname(marker);
    const now = Date.now();
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f);
      try { const st = fs.statSync(p); if (st.isFile() && now - st.mtimeMs > 86400000) fs.unlinkSync(p); } catch (_) {}
    }
  } catch (_) {}
}

try { main(); } catch (_) {}
