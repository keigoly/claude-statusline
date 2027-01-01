#!/usr/bin/env node
/**
 * Claude Code ステータスライン — 多段表示
 *   1) [folder] カレントフォルダ（~ 省略）
 *   2) [repo] リポジトリ名 │ [branch] ブランチ [→ 作業中の worktree のブランチ]
 *        主ツリーが既定ブランチ(main)以外 / linked worktree が既定ブランチを保持 なら赤＋警告記号
 *   3) [ctx] コンテキスト使用量バー │ [model] モデル/工数(effort) [→ このセッションの外注先 · 配信事業者]
 *   4) [Claude] プラン種別 │ 5h 使用率 ([reset] リセット) │ 7d 使用率 ([reset] リセット) │
 *        モデル別週間枠 [[stale] 経過時間]   ← Pro/Max/Ultra のみ
 *        5h・7d は stdin と背景取得の、あとから届いたほう。5h は 5 時間枠のあるプランだけ（検証済みの Ultra には無い）
 *        プラン種別とモデル別週間枠は背景取得。古い間は薄く落として経過時間を赤で添える
 *   5) [OpenAI] ChatGPT のプラン │ 5h 使用率 ([reset] リセット) │ 7d 使用率 ([reset] リセット) [[stale] 経過時間]
 *        Codex の枠。Codex CLI の背景取得。Codex CLI が無い・一度も取れていなければ行ごと出ない
 *   6) [Antigravity] AG プラン │ グループごとの 5h・7d 使用率 ([reset] リセット) [[stale] 経過時間]
 *        agy usage の背景取得。agy が無い・一度も取れていなければ行ごと出ない
 *   7) [wallet] OR/RP/Anlas 残額 [[stale] 経過時間]（2026-12-11 に 4 行目から移した）。Anlas には Opus の無料枠の残り % を添える
 *   8) [pr] PR #番号
 *   4〜6 行目の先頭は、Ghostty か Orca でロゴの PNG が置いてあればロゴ画像、無ければ Nerd Font の記号。
 *   5・7 行目の値とロゴは、STATUSLINE_SHARE_DIR があれば、ほかの機械が置いたものも使う。
 *
 * stdin: Claude Code が渡す JSON（https://code.claude.com/docs/en/statusline 準拠）。
 *   model.display_name … 現在セッションのモデル
 *   effort.level        … 現在の reasoning effort（low/medium/high/xhigh/max）。/effort 変更も反映。
 *
 * 配色:
 *   - アイコン … オレンジ（#FF6A00, truecolor）で統一
 *   - モデル名 … Fable 5 のみレインボー（ultrathink 風、1文字ずつ7色循環）/ それ以外は teal 単色
 *   - 工数      … low=白 / medium=青 / high=緑 / xhigh=赤 / max=金
 *   - 使用率バー/％ … 0-30%=緑 / 31-60%=黄 / 61-90%=赤 / 91%+=紫
 *
 * 要 Nerd Font（端末側のフォント設定で指定する）。
 * `STATUSLINE_ICONS=emoji` で絵文字にフォールバック。例外時も最低1行返す。ネットワーク無し。
 * git は通常 1 回。`~/.claude/statusline-worktree/<session_id>.json` がある場合のみ
 * 作業中 worktree の確認で最大 3 回増える（実測 1 回あたり約 0.17 秒・全体で変化なし）。
 */
'use strict';
const { execSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// ---- アイコンセット（Nerd Font / 絵文字 切替）----
const ICON_SET = (process.env.STATUSLINE_ICONS || 'nerd').toLowerCase();
const ICONS = {
  nerd: {
    folder: '\u{F07B}',  //
    repo:   '\u{F1B2}',  //  (cube)
    branch: '\u{E725}',  //  (git branch)
    ctx:    '\u{F080}',  //  (bar chart)
    model:  '\u{F0E7}',  //  (bolt)
    rate:   '\u{F0726}', // 󰜦 (treasure chest)
    pr:     '\u{E726}',  //  (git pull request)
    reset:  '\u{F021}',  //  (refresh / reset)
    route:  '\u{2192}',  // → (外注経路の矢印。U+2192 は等幅フォントに必ずある字形を選ぶ)
    inflight: '\u{22EF}', // ⋯ (生成中。route と同じく等幅で必ず出る字形に限る)
    warn:   '\u{F071}',  //  (warning triangle。運用違反の印)
    stale:  '\u{F017}',  //  (clock。背景取得が止まって値が古い印)
    gpt:    '\u{F0B79}', // 󰭹 (chat。ChatGPT の行。ロゴ画像を出せないときの代わり)
    ag:     '\u{F14DE}', // 󱓞 (rocket launch。Antigravity の行。ロゴ画像を出せないときの代わり)
    wallet: '\u{F0584}', // 󰖄 (wallet。残額の行)
  },
  emoji: {
    folder: '📁', repo: '🐙', branch: '🌿', ctx: '🧠', model: '💪', rate: '💰', pr: 'PR', reset: '🔄',
    route: '→', inflight: '⋯', warn: '⚠', stale: '🕒', gpt: '💬', ag: '🚀', wallet: '👛',
  },
};
const I = ICONS[ICON_SET] || ICONS.nerd;

// ---- ANSI ----
const C = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  underline: '\x1b[4m',
  blue: '\x1b[38;5;75m',          // パス・リポジトリ名
  green: '\x1b[38;5;78m',         // ブランチ・低使用率・レート%
  teal: '\x1b[38;5;43m',          // モデル
  yellow: '\x1b[38;5;221m',       // PR番号
  gray: '\x1b[38;5;245m',         // 区切り・リセット時刻・モデル/工数区切り
  orange: '\x1b[38;2;255;106;0m', // アイコン色（#FF6A00）
  gold: '\x1b[38;5;220m',         // プラン種別（Ultra 等）
  route: '\x1b[38;2;167;139;250m',// 外注先モデル名（外部＝自前のモデル配色と混ざらない藤色）
  red: '\x1b[38;5;196m',          // 警告（主ツリーの運用違反・Anlas 契約切れ・背景取得の停止）
};
const paint = (s, c) => `${c}${s}${C.reset}`;
const SEP = ` ${C.gray}│${C.reset} `;
// アイコンはオレンジで統一
const ic = (g) => `${C.orange}${g}${C.reset}`;

// ---- ロゴ画像（Kitty の画像方式・Unicode プレースホルダ・2026-12-11）----
//
// Claude・ChatGPT・Antigravity の行の先頭に、記号ではなくロゴ画像を出す。仕組みは 2 段ある。
//   ① 画像の本体は、背景の送り手（logo-send.cjs）が端末へ直接送る。送るのはファイルの場所だけ
//      （Kitty の t=f）なので、1 回 100 バイト台で済む
//   ② 本体は、送ってある画像を指す「プレースホルダ文字」を出すだけ。U+10EEEE に位置を表す結合文字を
//      付けたもので、前景色が画像の番号になる。端末はその 2 マスに画像を描く
// 本体の stdout に画像の命令を混ぜる方法は使えない。Claude Code が取り除く（2026-12-11 実測・本体 2.1.345）。
// プレースホルダ文字のほうは取り除かれずに端末まで届く。/dev/tty を開く方法も使えない。Claude Code は
// ステータスラインを制御端末なしで起動する（ENXIO）。送り手は親をたどって本体の端末を見つけて書く。
//
// 出すのは、端末が Ghostty（cmux 内蔵のものを含む）か Orca（Kitty の画像方式を有効にしたもの）で、
// ロゴの PNG が置いてあるときだけ。
// それ以外は従来の Nerd Font の記号に戻る。Kitty の画像方式を知らない端末では、プレースホルダ文字が
// 豆腐（□）になるため。ロゴの PNG はリポジトリに入れない（各社の商標のため。置き場所は README）。
const LOGO_DIR = process.env.STATUSLINE_LOGO_DIR || path.join(os.homedir(), '.claude', 'statusline-logos');
// 機械の間で同期しているフォルダ（任意・2026-12-27）。既定パスは持たない。使い道は withShared() と logoFile()。
const SHARE_DIR = process.env.STATUSLINE_SHARE_DIR || null;
// 画像の番号。同じ端末でほかのプログラムが使う番号と重ならないよう、大きめの固定値にする。
const LOGOS = {
  claude:      { id: 0x5C0001, file: 'claude.png' },
  antigravity: { id: 0x5C0002, file: 'antigravity.png' },
  gemini:      { id: 0x5C0003, file: 'gemini.png' },  // 6 行目のグループ名の代わり（2026-12-12）
  openai:      { id: 0x5C0004, file: 'openai.png' },  // 5 行目の先頭。6 行目の Claude/GPT でも claude と並べる
};
// 画像を送り直す間隔（秒）。端末が画像を捨てる条件（画面の全消去・リセットなど）をすべては
// 確かめていないため、送ってあるはずでも一定時間ごとに送り直す（消えても最長この時間で戻る）。
const LOGO_RESEND_SEC = Number(process.env.STATUSLINE_LOGO_RESEND_SEC) || 60;
function logosEnabled() {
  const m = (process.env.STATUSLINE_LOGOS || 'auto').toLowerCase();
  if (m === 'off') return false;
  if (m === 'on') return true;
  // auto は実機で確かめた端末だけ。Ghostty（cmux 内蔵を含む）と、Kitty の画像方式を有効にした Orca。
  // Orca は画像の方式を有効にしたときだけ、子へ ORCA_IMAGE_PROTOCOL=kitty を渡す（1.4.277 / 1.4.304 で確認）。
  // Windows（Orca）では、送り手が Claude Code 本体（CLAUDE_PID）のコンソールへつないで書く（logo-send-win.ps1）。
  // CLAUDE_PID が無いと書く先が分からず、プレースホルダだけが届いて 2 マスが空白になるので出さない（2026-12-12）。
  if (process.platform === 'win32' && !/^\d+$/.test(process.env.CLAUDE_PID || '')) return false;
  const tp = process.env.TERM_PROGRAM || '';
  if (/^ghostty$/i.test(tp)) return true;
  return /^orca$/i.test(tp) && process.env.ORCA_IMAGE_PROTOCOL === 'kitty';
}
// 手元に無いロゴは、共有の置き場の logos/ から使う（足したロゴを機械ごとに配らなくて済むように）。
function logoFile(name) {
  const l = LOGOS[name];
  if (!l) return null;
  for (const dir of [LOGO_DIR, SHARE_DIR && path.join(SHARE_DIR, 'logos')]) {
    if (!dir) continue;
    const f = path.join(dir, l.file);
    try { fs.accessSync(f, fs.constants.R_OK); return f; } catch (_) {}
  }
  return null;
}
// ロゴを出せるならプレースホルダ文字（2 マス）、出せないなら null（呼び出し側が記号に戻す）。
// 結合文字は Kitty の対応表の先頭 2 つ（U+0305 = 0、U+030D = 1）で、行 0 の列 0・列 1 を表す。
function logo(name) {
  if (!logosEnabled() || !logoFile(name)) return null;
  const id = LOGOS[name].id;
  const cell = (col) => '\u{10EEEE}\u0305' + (col ? '\u030D' : '\u0305');
  return `\x1b[38;2;${(id >> 16) & 255};${(id >> 8) & 255};${id & 255}m${cell(0)}${cell(1)}${C.reset}`;
}
// 行頭の印。ロゴがあればロゴ、無ければ記号と空白。
// ロゴの 2 マスは「記号 1 マス + 空白 1 マス」と同じ幅なので、後ろに空白を足さない。足すと、その行だけ
// 文字が 1 マス右へずれる（2026-12-11 に実機で指摘）。絵文字は 2 マスなので、そのときだけ空白を足して揃える。
// ロゴの PNG は 2 マスの枠より横長に作り、左寄せで置く（README「ロゴ画像」）。正方形のままだと、端末が
// 2 マスの中央に大きく描くので、ほかの行の記号より右に出る。
function lead(name, icon) {
  const l = logo(name);
  if (!l) return `${ic(icon)} `;
  return ICON_SET === 'emoji' ? `${l} ` : l;
}
// 送り直しの時期なら、送り手を detached で起動する（描画はブロックしない）。
// 時期の判定はセッションごとのマーカーの mtime。送り手が見つけた端末もマーカーに残り、
// 2 回目からは親をたどる ps を省く。マーカーは一時ディレクトリに置く（端末と同じく使い捨て）。
function maybeSendLogos(sessionId) {
  if (!logosEnabled()) return;
  const specs = [];
  for (const name of Object.keys(LOGOS)) {
    const f = logoFile(name);
    if (f) specs.push(`${LOGOS[name].id}:${f}`);
  }
  if (!specs.length) return;
  const dir = path.join(os.tmpdir(), 'claude-statusline-logos');
  const marker = path.join(dir, String(sessionId || 'nosession').replace(/[^A-Za-z0-9_-]/g, '_'));
  try { if (Date.now() - fs.statSync(marker).mtimeMs < LOGO_RESEND_SEC * 1000) return; } catch (_) {}
  // 先に mtime を進めて、送り手が終わるまでの描画で何度も起動しないようにする
  // （中身は送り手が書いた端末の記録なので、上書きせず時刻だけ触る）。
  const now = new Date();
  try { fs.utimesSync(marker, now, now); }
  catch (_) {
    try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(marker, ''); } catch (__) { return; }
  }
  try {
    const { spawn } = require('node:child_process');
    const sender = path.join(path.dirname(fs.realpathSync(__filename)), 'logo-send.cjs');
    // 起点は Claude Code 本体の pid（本体が子へ渡す CLAUDE_PID）。自分の親（sh）を起点にすると、
    // 送り手が ps を叩く頃には親がもう終わっていて、たどれないことがある（2026-12-11 に再現）。
    // CLAUDE_PID の無い本体では自分の親から試す。
    const start = /^\d+$/.test(process.env.CLAUDE_PID || '') ? process.env.CLAUDE_PID : String(process.ppid);
    const p = spawn(process.execPath, [sender, start, marker, ...specs],
      { detached: true, stdio: 'ignore', windowsHide: true });
    p.on('error', () => {});
    p.unref();
  } catch (_) {}
}

// 工数(effort)ごとの色: low=白 / medium=青 / high=緑 / xhigh=赤 / max=金
const EFFORT_COLOR = {
  low:    '\x1b[38;5;231m', // 白
  medium: '\x1b[38;5;39m',  // 青
  high:   '\x1b[38;5;46m',  // 緑
  xhigh:  '\x1b[38;5;196m', // 赤
  max:    '\x1b[38;5;220m', // 金
};

// モデル別スタイル（ドラゴンボール超モチーフ・静的メタリックグラデ）:
//   Fable5 = 身勝手の極意（透き通るクールシルバー）/ Opus = スーパーサイヤ人ブルー（鮮やかメタリックブルー）
// いずれも中央がふわっと光る左右対称の sheen。穏やか＝動きなし・静的
// （statusline は最速でもアイドル1fpsで、動かすと必ず「1秒ずつ」カクつくため）。
const isFable  = (name) => /fable/i.test(name);
const isOpus   = (name) => /opus/i.test(name);
const isSonnet = (name) => /sonnet/i.test(name);
const FABLE_STYLE  = { base: [204, 213, 219], shine: [227, 236, 244] }; // 身勝手の極意: クールシルバー
const OPUS_STYLE   = { base: [30, 130, 240],  shine: [150, 225, 255] }; // 神ブルー: 鮮やかメタリックブルー
const SONNET_STYLE = { base: [226, 34, 96],   shine: [255, 102, 170] }; // 超サイヤ人ゴッド: マゼンタ寄りの鮮やか赤
function sheen(s, base, shine) {
  const vis = [...s].filter((c) => c !== ' ').length;    // 可視文字数
  let out = '', i = 0;
  for (const ch of s) {
    if (ch === ' ') { out += ch; continue; }
    const p = vis > 1 ? i / (vis - 1) : 0.5;             // 左0→右1
    const k = Math.sin(Math.PI * p);                     // 0(縁)→1(中央): 中央がふわっと光る
    const mix = (a, b) => Math.round(a + (b - a) * k);
    out += `\x1b[38;2;${mix(base[0], shine[0])};${mix(base[1], shine[1])};${mix(base[2], shine[2])}m${ch}`;
    i++;
  }
  return out + C.reset;
}

// 使用率バー/％の色: 0-30%=緑(現状) / 31-60%=黄 / 61-90%=赤 / 91%+=紫
function barColor(p) {
  return p >= 91 ? '\x1b[38;5;129m' // 紫
       : p >= 61 ? '\x1b[38;5;196m' // 赤
       : p >= 31 ? '\x1b[38;5;226m' // 黄
       :           C.green;          // 緑（現状の緑）
}

// 残額（USD）の色: >$15=緑 / $15以下=黄 / $10以下=赤 / $5以下=紫
//
// 使用率（barColor）とは別規則にしている。残額は「上限に対する割合」ではなく
// 「あと何ドル使えるか」で危険度が決まるため（上限 $50 の 30% 残と $5 の 30% 残では
// 意味が違う）。OpenRouter / RunPod の両方でこの絶対額のしきい値にそろえる。
function balanceColor(v) {
  return v <= 5  ? '\x1b[38;5;129m' // 紫
       : v <= 10 ? '\x1b[38;5;196m' // 赤
       : v <= 15 ? '\x1b[38;5;226m' // 黄
       :           C.green;
}

// Anlas 残高の色。**USD の balanceColor とは別規則。**
// Opus の月間付与が 10,000 で、Character Reference 付き生成が 1 枚 5、
// 1216x1856 まで上げると 49。つまり 1,000 を切ると本番構図で 20 枚しか引けない。
// そこを赤、月の 1/5 を割ったところを黄にしてある。
function anlasColor(v) {
  return v < 500   ? '\x1b[38;5;129m' // 紫（ほぼ枯渇）
       : v < 1000  ? '\x1b[38;5;196m' // 赤
       : v < 2000  ? '\x1b[38;5;226m' // 黄
       :             C.green;
}

// ---- Anthropic 由来の値の「古さ」----
//
// プラン種別とモデル別週間枠（Fable 等）だけは背景フェッチャ経由で、stdin には載らない。
// つまり取得が壊れると **前回の値がそのまま出続ける**。2026-09-05、Keychain の access token が
// 期限切れになったあと 30 時間ぶん、変更前のプラン種別と `Fable 16%` が貼り付いたまま、見た目は正常だった。
// 主ツリーの表示で学んだのと同じ話で、**正しい表示と、異常が伝わる表示は別物**。
// 古い間は値を薄く落とし、経過時間と理由を添える。
const STALE_SEC = Number(process.env.STATUSLINE_STALE_SEC) || 1800;
// 貼り付く（放っておいても直らない）失敗だけ理由を出す。一時的な通信断は経過時間だけでよい。
const STALE_REASON = {
  token_expired: 'token 期限切れ・claude -p で復帰',
  no_token: 'token 無し',
  http_401: '認証エラー',
  http_403: '認証エラー',
  http_429: 'レート制限',
  schema: '応答形式の変化',
};

// ログインの期限がこの秒数以内に迫ったら、4 行目に残りを出す（既定 5 日）。
// ログインは一定の日数で必ず切れ、使っても延びない。切れたあとは `claude -p` でも直せず、
// ブラウザでの再ログインしか無い。2026-12-09、期限を過ぎてから「token 期限切れ」と出て初めて気付いた。
// 切れてから知らせるのでは遅いので、切れる前から出す。期限はフェッチャがキャッシュへ写した値
// （anthropic.loginExpiresAt・epoch 秒）で、無い（旧キャッシュ・資格情報に期限が無い）ときは何も出さない。
const LOGIN_WARN_SEC = Number(process.env.STATUSLINE_LOGIN_WARN_SEC) || 432000;
// 本体は終わりを 3 日の幅で示し（`claude auth status --text` の `Sign-in ends: between A and B`）、早いほうより前に
// ログインし直すよう案内している。キャッシュにあるのは遅いほう（B）なので、残りは A までを数える。
// 2026-12-27、「残り 4日」と出ている機械が、早ければ 2 日足らずで切れるところだった。
const LOGIN_SPREAD_SEC = 259200;

// 最後に Anthropic の取得が成功してからの経過秒。旧形式キャッシュ（anthropic 無し）は
// fetchedAt が成功時のみ更新される値なのでそのまま使える。判定材料が無ければ null。
function anthropicAt(cache) {
  return (cache && cache.anthropic && cache.anthropic.lastSuccessAt) || (cache && cache.fetchedAt) || null;
}
function anthropicAge(cache) {
  const t = anthropicAt(cache);
  return t ? Math.max(0, Math.floor(Date.now() / 1000) - t) : null;
}

// 経過秒 → "45分" / "30時間" / "3日"（statusline は横幅が命なので 1 単位だけ出す）。
// 日へ丸めるのは 2 日から。30 時間を「1日前」と出すと実際より軽く見える。
function fmtAge(sec) {
  if (sec < 3600) return `${Math.floor(sec / 60)}分`;
  if (sec < 172800) return `${Math.floor(sec / 3600)}時間`;
  return `${Math.floor(sec / 86400)}日`;
}

function abbrevHome(p, home) {
  if (home && p && (p === home || p.startsWith(home + '/'))) return '~' + p.slice(home.length);
  return p;
}

// ブランチは JSON に無いので git を 1 回だけ叩く（HEAD 参照のみで高速）
function gitBranch(cwd) {
  const opts = { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 800 };
  try { return execSync('git symbolic-ref --quiet --short HEAD', opts).trim(); } catch (_) {}
  try { return execSync('git rev-parse --short HEAD', opts).trim(); } catch (_) { return ''; }
}

// ---- 主ツリーの運用違反（git を叩かず fs だけで判定）----
// 「主ツリーは常に既定ブランチ(main)」「linked worktree は既定ブランチを掴まない」という運用の
// **違反だけ** を赤く出す。2026-09-02、主ツリーが 10 日間 feat ブランチのままだったが、
// ブランチ名を正しく表示していただけでは異常が正常に見え、誰も気づかなかった。
//
// 判定は `.git` の実体で行う。主ツリーは `.git` が **ディレクトリ**、linked worktree は
// `gitdir: <common>/worktrees/<name>` を書いた **ファイル**。既定ブランチは
// `refs/remotes/origin/HEAD` → main → master の順で決める（packed-refs も見る）。
// 全て fs 読みなので、描画ごとの git 起動回数は増えない。判定できなければ従来表示（fail-open）。
function findGitEntry(dir) {
  let d = path.resolve(dir);
  for (let i = 0; i < 64; i++) {
    const g = path.join(d, '.git');
    try {
      const st = fs.statSync(g);
      return { top: d, entry: g, isDir: st.isDirectory() };
    } catch (_) {}
    const parent = path.dirname(d);
    if (parent === d) return null;
    d = parent;
  }
  return null;
}
function protectedBranchOf(commonDir) {
  try {
    const head = fs.readFileSync(path.join(commonDir, 'refs', 'remotes', 'origin', 'HEAD'), 'utf8').trim();
    const m = /^ref: refs\/remotes\/origin\/(.+)$/.exec(head);
    if (m) return m[1];
  } catch (_) {}
  let packed = '';
  try { packed = fs.readFileSync(path.join(commonDir, 'packed-refs'), 'utf8'); } catch (_) {}
  for (const b of ['main', 'master']) {
    if (fs.existsSync(path.join(commonDir, 'refs', 'heads', b))) return b;
    if (new RegExp(` refs/heads/${b}(\\n|$)`).test(packed)) return b;
  }
  return '';
}
// cwd が属するツリーの役割。{ kind: 'primary' | 'linked' | '', protected: 既定ブランチ名 }
function treeRole(cwd) {
  try {
    const g = findGitEntry(cwd);
    if (!g) return { kind: '', protected: '' };
    if (g.isDir) return { kind: 'primary', protected: protectedBranchOf(g.entry) };
    const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(g.entry, 'utf8'));
    if (!m) return { kind: '', protected: '' };
    const gitDir = path.resolve(g.top, m[1].trim());
    // <common>/worktrees/<name> の形だけを linked worktree と見なす（submodule の modules/ は対象外）
    if (path.basename(path.dirname(gitDir)) !== 'worktrees') return { kind: '', protected: '' };
    return { kind: 'linked', protected: protectedBranchOf(path.dirname(path.dirname(gitDir))) };
  } catch (_) { return { kind: '', protected: '' }; }
}

// ---- 作業中の git worktree ----
// **cwd のブランチが実態とは限らない。** ブランチ作業を専用 worktree で行う運用だと、
// エージェントのセッションは cwd をベースツリー（main）に置いたまま、実際の編集は
// 別ディレクトリで進む。cwd しか見ないと「ブランチを切り替え忘れている」ように見える。
//
// 置き換えではなく併記する。cwd が main であること自体は事実なので、これを消すと
// 別の嘘になる。`main → feat/xxx` と出せばどちらも正しく読める。
//
// マーカーはセッション単位（`~/.claude/statusline-worktree/<session_id>.json`）。
// 同じベースツリーを複数セッションが共有するため、リポジトリ単位だと他人の
// worktree を指す。書き手は worktree 作成スクリプト側。
//
// **1 セッションが複数リポジトリを触る**ので、中身はリポジトリごとの表にする。
// キーは git-common-dir（worktree 間で共有され、ベースツリーと worktree で同じ値）。
//   {"worktrees": {"<git-common-dir>": "<worktree の絶対パス>"}}
// キー自体がリポジトリの同一性なので、引けた時点で別リポジトリの混入は無い。
//
// 無い/壊れている/パスが消えた場合は、黙って従来表示に戻す（fail-open）。
// **古いマーカーで嘘を出さないことを、表示することより優先する。**
function gitCommonDir(dir) {
  try {
    const out = execSync('git rev-parse --git-common-dir', {
      cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 800,
    }).trim();
    return out ? fs.realpathSync(path.resolve(dir, out)) : '';
  } catch (_) { return ''; }
}

// このセッションが cwd のリポジトリで作業している worktree の絶対パス（無ければ ''）
function activeWorktreePath(cwd, sessionId) {
  if (!sessionId) return '';
  try {
    const f = path.join(os.homedir(), '.claude', 'statusline-worktree', `${sessionId}.json`);
    const m = JSON.parse(fs.readFileSync(f, 'utf8')) || {};
    const key = gitCommonDir(cwd);
    if (!key) return '';
    const wt = (m.worktrees || {})[key];
    return wt && fs.existsSync(wt) ? wt : '';
  } catch (_) { return ''; }
}

function bar(pct, width = 10) {
  const p = Math.max(0, Math.min(100, pct || 0));
  const filled = Math.round((p / 100) * width);
  return paint('█'.repeat(filled), barColor(p)) + paint('░'.repeat(width - filled), C.gray);
}

// epoch 秒 → ローカル時刻 "4am" / "10:30pm"
function fmtTime(epoch) {
  const d = new Date(epoch * 1000);
  let h = d.getHours();
  const m = d.getMinutes();
  const ampm = h < 12 ? 'am' : 'pm';
  h = h % 12; if (h === 0) h = 12;
  return m === 0 ? `${h}${ampm}` : `${h}:${String(m).padStart(2, '0')}${ampm}`;
}
// epoch 秒 → "3/13 10am"
function fmtDateTime(epoch) {
  const d = new Date(epoch * 1000);
  return `${d.getMonth() + 1}/${d.getDate()} ${fmtTime(epoch)}`;
}

// ---- プラン使用制限（Ultra 等）＆ 週間モデル別制限（Fable 等）----
// これらは Claude Code が statusline へ渡す JSON には含まれない（rate_limits は five_hour/seven_day のみ）。
// プラン種別 … 背景フェッチャが GET /api/oauth/profile の organization.plan_display_name（表示名 →
//   planName）と rate_limit_tier（識別子 → tier）を書いたキャッシュ。
//   Keychain の OAuth トークンにも rateLimitTier があるが、**ログイン時に焼き付く値**で
//   そのあとのプラン変更に追従しないため使わない（2026-09-05 実測: 上位プラン（当時の Max 20x・現 Ultra）へ
//   変更後、リフレッシュしても max_5x のまま／再ログインで初めて max_20x になる。~/.claude.json も同じ）。
// モデル別週間制限 … 同じフェッチャが GET /api/oauth/usage の結果を書いたキャッシュから読む。
const USAGE_CACHE = path.join(os.homedir(), '.claude', 'statusline-usage-cache.json');
const SEEN_DIR = path.join(os.homedir(), '.claude', 'statusline-live'); // liveSeenAt() の控え。片付けは usage-fetch.cjs

// "default_claude_max_20x" → "Ultra" / "default_claude_max_5x" → "Max" 等。
// 2026-10-30 に Max 5x は Max、Max 20x は Ultra へ改称された。識別子のほうは改称後も
// max_5x / max_20x のまま（2026-11-06 に profile で実測）なので、ここで今の名前へ読み替える。
function labelTier(t) {
  if (!t) return null;
  if (/max[_-]?20x/i.test(t)) return 'Ultra';
  if (/max[_-]?5x/i.test(t)) return 'Max';
  if (/team/i.test(t)) return 'Team';
  if (/max/i.test(t)) return 'Max';
  if (/pro/i.test(t)) return 'Pro';
  if (/free/i.test(t)) return 'Free';
  return t;
}

function readPlanTier(cache) {
  // 1) キャッシュ（フェッチャが profile から書いた値）を優先 → ~/.claude.json の巨大 read を避ける。
  //    表示名（planName = profile の plan_display_name）を第一に使う。先方が返す名前なので、
  //    改称にコードの変更なしで追従する。無い（旧キャッシュ・表示名を返さない応答）ときだけ
  //    tier を labelTier() の対応表で名前にする。
  if (cache && cache.planName) return cache.planName;
  if (cache && cache.tier) return labelTier(cache.tier);
  // 2) キャッシュ未生成時のみ ~/.claude.json を正規表現で軽量抽出（全体 JSON.parse はしない）。
  //    ここは Claude Code が写した値なので古いことがある。初回描画の穴埋め専用。
  //    表示名（planDisplayName）があればそれを、無ければ tier を名前にする（1 と同じ順）。
  try {
    const raw = fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8');
    const d = /"planDisplayName"\s*:\s*"([^"]+)"/.exec(raw);
    if (d) return d[1];
    const m = /"userRateLimitTier"\s*:\s*"([^"]+)"/.exec(raw)
           || /"organizationRateLimitTier"\s*:\s*"([^"]+)"/.exec(raw);
    return m ? labelTier(m[1]) : null;
  } catch (_) { return null; }
}

function readUsageCache() {
  try { return JSON.parse(fs.readFileSync(USAGE_CACHE, 'utf8')); } catch (_) { return null; }
}

// ---- ほかの機械が取った値を借りる（任意・2026-12-27）----
//
// Codex の枠と残額は、どの機械で見ても同じ値（アカウントに付く値）なのに、取れるのは Codex CLI にログインした機械と
// API キーを置いた機械だけだった。ログインや鍵を機械ごとに配る代わりに、取れた機械の値を借りる。
// STATUSLINE_SHARE_DIR のフォルダに、各機械のフェッチャが `usage/<機械>@<ユーザー>.json` を書いている
// （usage-fetch.cjs の writeShare）。
//   - 自分で取った新しい値があれば、それを使う。無いか古いものだけ、いちばん新しい値を借りる
//   - 借りた値は描くときに重ねるだけで、自分のキャッシュには書かない（書くと又貸しになり、古い値が新しく見える）
//   - Claude と Antigravity の枠は借りない。機械ごとにログインが違うことがあり、他人の枠を出しかねない
// 項目と、借りてよい形か。版の違う機械や壊れたファイルの値で、まともな値を押しのけないようにする。
// Codex CLI を外した機械の値（not_installed）も借りない。
const isNum = Number.isFinite; // 数でないもの（文字列など）も false
const isText = (v) => v == null || typeof v === 'string';
const SHARE_KEYS = {
  codex: (b) => isText(b.plan) && isText(b.status) && b.status !== 'not_installed' && Array.isArray(b.windows) && b.windows.length > 0
    && b.windows.every((w) => w && isNum(w.minutes) && isNum(w.used) && (w.resetsAt == null || isNum(w.resetsAt))),
  openrouter: (b) => isNum(b.remaining),
  runpod: (b) => isNum(b.balance),
  novelai: (b) => isNum(b.anlas),
};
// 取った時刻（epoch 秒）。時刻が無い・数でない・先の時刻（時計の進んだ機械）なら 0 = いちばん古い扱い。
function takenAt(b) {
  const t = b && (b.lastSuccessAt || b.fetchedAt);
  return isNum(t) && t <= Date.now() / 1000 + 300 ? t : 0;
}
const isOld = (b) => Math.floor(Date.now() / 1000) - takenAt(b) >= STALE_SEC;
function withShared(cache) {
  const want = SHARE_DIR ? Object.keys(SHARE_KEYS).filter((k) => isOld(cache && cache[k])) : [];
  if (!want.length) return cache;
  const dir = path.join(SHARE_DIR, 'usage');
  let names;
  try { names = fs.readdirSync(dir); } catch (_) { return cache; }
  const out = Object.assign({}, cache);
  for (const n of names) {
    if (n.startsWith('.') || !n.endsWith('.json')) continue; // 同期や書き込みの途中のファイルは読まない
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); } catch (_) { continue; }
    for (const k of want) if (j && j[k] && SHARE_KEYS[k](j[k]) && takenAt(j[k]) > takenAt(out[k])) out[k] = j[k];
  }
  return out;
}

// ---- 5h / 7d の出どころ（2026-12-27）----
//
// 値は 2 か所にある。stdin（そのセッションに届いた最後の応答の値）と、背景フェッチャのキャッシュ（session / weekly_all）。
// stdin だけを見ていると、次の 2 つで今の値にならない。
//   - 応答が届くまで載らないことがある。開いただけのセッションでは 7d が欠ける
//   - 待機中は最後の応答の値のまま。ほかのセッションや機械で使った分が出ない
// そこで、両方あるときは**あとから届いたほう**を出す。次の決め方では外れる（実測は DEVELOPMENT.md）。
//   - 同じ枠なら大きいほう … 枠の途中で下がることがあり、前の大きい値が残り続ける
//   - 会話の記録の更新時刻で比べる … 発言以外の行があとから足され、何日も前に止まったセッションでも新しく見える
// キャッシュは既定のログインで取る。CLAUDE_CONFIG_DIR を変えたセッションは別のアカウントのことがあり、
// 混ぜると他人の枠が出るので、そのときは従来どおり stdin だけを使う。
function pickWindow(live, cached, cacheIsNewer) {
  const a = live && live.used_percentage != null
    ? { used: Number(live.used_percentage), resetsAt: live.resets_at || null, cached: false } : null;
  if (process.env.CLAUDE_CONFIG_DIR) return a;
  const b = cached && isNum(cached.percent)
    ? { used: cached.percent, resetsAt: cached.resets_at || null, cached: true } : null;
  const over = (w) => !!w.resetsAt && w.resetsAt <= Date.now() / 1000;
  // 取得した側にもう枠が無く、stdin の枠も終わっている（5 時間枠の無いプランへ変えたあとなど）。
  // 終わる前の値は残す。キャッシュの null は「読めなかった」こともあるため。
  if (a && over(a) && cached === null && cacheIsNewer) return null;
  if (!a || !b) return a || b;
  // 片方だけリセット時刻を過ぎていれば、そちらは前の枠の値。届いた時刻が分からないとき（控えが無い）でも、これは確か。
  if (over(a) !== over(b)) return over(a) ? b : a;
  return cacheIsNewer ? b : a;
}

// stdin の枠が届いた時刻（ms）。本体は値に時刻を付けないので、セッションごとに前の描画と比べ、変わったときを届いた時刻とする。
// total_api_duration_ms は応答のたびに増えるので（サブエージェントの応答も含む）、使用率が同じままでも届いたと分かる。
// 控えは小さなファイルで、値が変わったときだけ書く（中身 = 値、mtime = 届いた時刻）。同じ会話を 2 つの画面で開くと、
// 片方だけに応答が届くので、本体の pid（CLAUDE_PID）も名前に入れて分ける。
// 控えが無い・書けないときは「いま届いた」とみなす = 従来どおり stdin を優先する。
function liveSeenAt(data) {
  const rl = data.rate_limits;
  if (!rl || !data.session_id) return Date.now();
  const seen = JSON.stringify([rl.five_hour, rl.seven_day, data.cost && data.cost.total_api_duration_ms]);
  const f = path.join(SEEN_DIR, `${data.session_id}-${process.env.CLAUDE_PID || ''}`.replace(/[^A-Za-z0-9_-]/g, '_'));
  try { if (fs.readFileSync(f, 'utf8') === seen) return fs.statSync(f).mtimeMs; } catch (_) {}
  try { fs.mkdirSync(SEEN_DIR, { recursive: true }); fs.writeFileSync(f, seen); } catch (_) {}
  return Date.now();
}

// 枠 1 つの表示。リセット時刻を過ぎた枠は 0 として扱う（5・6 行目と同じ。次の取得で新しい枠の値に変わる）。
// キャッシュから採った値が古い間は、ほかの取得した値と同じく薄く落とす。
function renderWindow(label, w, fmtReset, stale) {
  if (!w) return null;
  const passed = !!(w.resetsAt && w.resetsAt <= Math.floor(Date.now() / 1000));
  const pct = (passed ? 0 : Math.round(w.used)) + '%';
  if (w.cached && stale) return `${C.dim}${label} ${pct}${C.reset}`;
  const reset = w.resetsAt && !passed ? ` ${C.dim}(${ic(I.reset)}${C.dim} ${fmtReset(w.resetsAt)})${C.reset}` : '';
  return `${label} ${paint(pct, C.green)}${reset}`;
}

// キャッシュが TTL 超過なら背景フェッチャを detached spawn（描画はブロックしない）。
// ロックで多重起動を防ぐ（statusline はアクティブ時 ~3fps で走るため）。失敗は握りつぶす。
function maybeRefreshUsage() {
  const lock = USAGE_CACHE + '.lock';
  const TTL = (Number(process.env.STATUSLINE_USAGE_TTL_SEC) || 300) * 1000;
  const LOCK_TTL = 90 * 1000;
  const now = Date.now();
  let cacheAge = Infinity, lockAge = Infinity;
  try { cacheAge = now - fs.statSync(USAGE_CACHE).mtimeMs; } catch (_) {}
  try { lockAge = now - fs.statSync(lock).mtimeMs; } catch (_) {}
  if (cacheAge <= TTL) return;      // 十分に新しい
  if (lockAge <= LOCK_TTL) return;  // 取得が進行中（とみなす）
  // 排他は 'wx'（存在したら失敗）で取る。writeFileSync だと statSync との間に隙間があり、
  // 同じリポジトリを複数のウィンドウが毎秒 3 回描画する環境では、同じ tick で
  // 全員が「ロック無し」と判定して一斉に spawn する。
  try { fs.closeSync(fs.openSync(lock, 'wx')); }
  catch (_) {
    if (lockAge === Infinity) return;              // 作れず、かつ存在もしない → 書けない場所
    try { fs.writeFileSync(lock, String(now)); }   // 90 秒超えの残骸は奪ってよい
    catch (__) { return; }
  }
  try {
    const { spawn } = require('node:child_process');
    const fetcher = path.join(path.dirname(fs.realpathSync(__filename)), 'usage-fetch.cjs');
    // windowsHide: Windows で detached 起動するとコンソールが割り当てられ、ターミナルが開くため。
    const p = spawn(process.execPath, [fetcher], { detached: true, stdio: 'ignore', windowsHide: true });
    // error は次の tick で飛ぶので try/catch では捕まらない。付けないと
    // 「stdout は出したあとに exit 1 で落ちる」という一番たちの悪い壊れ方をする。
    p.on('error', () => {});
    p.unref();
  } catch (_) {}
}

// ---- OpenRouter 外注経路（イベントログから直読み）----
// LLM ゲートウェイ側が 1 呼び出しごとに JSONL へ 1 行追記している前提で、その末尾だけを読み
// 「直近に外注した先」を出す。ネットワークもプロセス起動も使わない。
//
// 期待する 1 行の形（余分なキーは無視される）:
//   {"timestamp":"<ISO8601>","payload":{"backend":"openrouter",
//     "model":"<provider/slug>","provider":"<配信事業者名>",
//     "claude_session_id":"<呼び出し元の session_id>"}}   ← 任意（isOwnRoute() を参照）
// ファイル名は JST 日付で `events_YYYY-MM-DD.jsonl`。
//
// STATUSLINE_EVENTS_DIR が未設定なら機能ごと無効（矢印は出ない）。既定パスは持たない。
const EVENTS_DIR = process.env.STATUSLINE_EVENTS_DIR || null;
const ROUTE_WINDOW_SEC = Number(process.env.STATUSLINE_ROUTE_WINDOW_SEC) || 900; // 既定 15 分
// 完了前（in_flight）の行は別の窓で切る。生成が落ちて完了行が書かれないまま
// 終わった場合、15 分も「生成中」を出し続けると嘘になるため短くする。
// 画像生成の実測は 1 枚 30-60 秒なので 180 秒あれば正常系は覆える。
const ROUTE_INFLIGHT_WINDOW_SEC = Number(process.env.STATUSLINE_ROUTE_INFLIGHT_WINDOW_SEC) || 180;
const ROUTE_TAIL_BYTES = 64 * 1024; // 1 日 30KB 前後を想定。末尾だけ読めば足りる
// テスト用の偽サーバ名を除外する（カンマ区切り）。既定は "FakeProv"。
// ゲートウェイの回帰テストが本番ログへ書き込む構成だと、これが無いとテストのたびに誤表示される。
const ROUTE_IGNORE = new Set(
  (process.env.STATUSLINE_ROUTE_IGNORE_PROVIDERS || 'FakeProv').split(',').map((s) => s.trim()).filter(Boolean)
);

// JST 基準の YYYY-MM-DD（マシンの TZ 設定に依存させない）
function jstDateStr(offsetDays = 0) {
  const t = Date.now() + (9 * 3600 + offsetDays * 86400) * 1000;
  return new Date(t).toISOString().slice(0, 10);
}

// ファイル末尾 bytes 分だけを行配列で返す（巨大化しても読み込み量は一定）
function tailLines(file, bytes) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.allocUnsafe(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    if (len < size) lines.shift(); // 先頭は行の途中で切れているので捨てる
    return lines;
  } catch (_) {
    return [];
  } finally {
    try { if (fd !== undefined) fs.closeSync(fd); } catch (_) {}
  }
}

// この外注が「このセッションのもの」か。呼び出し元は payload.claude_session_id で見分ける。
//
// **イベントログはホスト全体で 1 本。** 見分けないと、常駐ボットや cron の外注も、
// 別のセッションの外注も、同じホストのすべてのセッションに「自分の外注」として出る
// （2026-11-25 実機: 常駐ジョブが十数分おきに外注するホストで、外注していない
// セッションに矢印が出続けた）。
//
// Claude Code は起動するコマンドへ CLAUDE_CODE_SESSION_ID を渡す。値は statusline が
// stdin で受け取る session_id と同じなので、書き手がそれを記録すれば突き合わせられる。
//   文字列   … そのセッションからの外注。自分の session_id と一致したときだけ採る
//   null     … Claude Code の外（常駐ボット・cron 等）からの外注。どのセッションにも出さない
//   キー無し … 呼び出し元を記録しない書き手。従来どおり採る（記録しないゲートウェイでも矢印を出すため）
function isOwnRoute(p, sessionId) {
  if (!Object.prototype.hasOwnProperty.call(p, 'claude_session_id')) return true;
  const sid = p.claude_session_id;
  return typeof sid === 'string' && sid !== '' && sid === sessionId;
}

// 1 ディレクトリから「このセッションが最後に書いた外注 1 件」を返す（時間の窓はここでは見ない）
//
// 行は追記順＝時系列なので、末尾から遡って最初に当たった 1 件が「最新の状態」。
// 生成開始（in_flight:true）の後に完了行が来ていれば、完了行の方が後ろにあるので
// 自然に勝つ。完了行がまだ無ければ開始行に当たり、「生成中」を出せる。
// 他のセッションの行は読み飛ばすので、その後ろにある自分の行まで遡れる。
function latestRouteIn(dir, sessionId) {
  for (const off of [0, -1]) { // JST の日跨ぎ直後は前日ファイルにも当たる
    const lines = tailLines(path.join(dir, `events_${jstDateStr(off)}.jsonl`), ROUTE_TAIL_BYTES);
    for (let i = lines.length - 1; i >= 0; i--) {
      // JSON.parse 前の粗フィルタ。openrouter(テキスト/画像) と comfyui(画像) の両方を拾う。
      if (lines[i].indexOf('"openrouter"') < 0 && lines[i].indexOf('"comfyui"') < 0) continue;
      let e;
      try { e = JSON.parse(lines[i]); } catch (_) { continue; }
      const p = e && e.payload;
      if (!p || (p.backend !== 'openrouter' && p.backend !== 'comfyui') || !p.model) continue;
      if (p.provider && ROUTE_IGNORE.has(p.provider)) continue; // テスト用の偽サーバ
      if (!isOwnRoute(p, sessionId)) continue; // 別セッション・セッション外（常駐ジョブ等）の外注
      const ts = Date.parse(e.timestamp);
      if (!Number.isFinite(ts)) continue;
      return {
        ts, model: p.model, provider: p.provider || null,
        inFlight: p.in_flight === true, kind: p.kind || null,
      };
    }
  }
  return null;
}

// このセッションの直近の外注を 1 件返す（無ければ null）。複数のイベント置き場を
// 突き合わせ、**最も新しいものを採る**。
function readRoute(dirs, sessionId) {
  const now = Date.now();
  let best = null;
  for (const d of dirs) {
    const r = latestRouteIn(d, sessionId);
    if (r && (!best || r.ts > best.ts)) best = r;
  }
  if (!best) return null;
  const window = best.inFlight ? ROUTE_INFLIGHT_WINDOW_SEC : ROUTE_WINDOW_SEC;
  if (best.ts < now - window * 1000) return null; // 最新が窓外なら出さない
  return best;
}

function gitToplevel(dir) {
  try {
    return execSync('git rev-parse --show-toplevel', {
      cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 800,
    }).trim();
  } catch (_) { return ''; }
}

// 読むべきイベント置き場の一覧。
//
// **worktree で実行したぶんを取りこぼさない** (2026-08-13 に実機で判明)。
// 呼び出し元リポジトリの observability は**モジュールの位置**を基準に書き込み先を
// 決めるため、worktree からスクリプトを走らせるとイベントは
// `<worktree>/observability/state/` に落ちる。ベースツリーだけを見ていると、
// OpenRouter へも RunPod へも実際には外注しているのに、ステータスラインには
// 何も出ない (実測: OpenRouter 40 件 / ComfyUI 64 件を丸ごと見落としていた)。
//
// 置き場の**相対位置**を EVENTS_DIR から求めて worktree 側に当てる。
// "observability/state" を直接書かないのは、この構成に依存しないため。
function eventsDirs(cwd, wtPath) {
  const dirs = [];
  if (!EVENTS_DIR) return dirs; // 未設定＝機能オフ
  dirs.push(EVENTS_DIR);
  if (!wtPath) return dirs;
  const top = gitToplevel(cwd);
  if (!top) return dirs;
  const rel = path.relative(top, EVENTS_DIR);
  // EVENTS_DIR がリポジトリの外にあるなら worktree 側に対応物は無い
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) dirs.push(path.join(wtPath, rel));
  return dirs;
}

// "z-ai/glm-5.2" → "GLM 5.2" / "deepseek/deepseek-v4-pro" → "DeepSeek V4 Pro"
const VENDOR_LABEL = { glm: 'GLM', deepseek: 'DeepSeek', qwen: 'Qwen', kimi: 'Kimi', gpt: 'GPT', llama: 'Llama' };
function routeLabel(slug) {
  return String(slug).split('/').pop().split('-').map((w) => {
    const k = VENDOR_LABEL[w.toLowerCase()];
    if (k) return k;
    if (/^v\d/i.test(w)) return w.toUpperCase();          // v4 → V4
    if (/^[\d.]+$/.test(w)) return w;                     // 5.2 はそのまま
    return w.charAt(0).toUpperCase() + w.slice(1);        // pro → Pro
  }).join(' ');
}

// 残額 → "$12.3" / "$9.50" / "$0.42"（$10 以上は小数1桁、未満は2桁）
function fmtUsd(v) {
  const n = Math.max(0, Number(v) || 0);
  return '$' + (n >= 10 ? n.toFixed(1) : n.toFixed(2));
}

// モデル別週間制限の表示: モデル名は既存のモデル配色（Fable=シルバー等）で、％は使用率カラー。
// 古い（背景取得が止まっている）間は sheen も使用率カラーも捨てて薄く落とす。
// 光っていて色が付いていると「今の値」に見えてしまい、凍結に気づけない。
function renderScoped(b, stale) {
  if (!b || b.percent == null) return null;
  const pct = Math.round(b.percent) + '%';
  if (stale) return `${C.dim}${b.name} ${pct}${C.reset}`;
  const style = isFable(b.name) ? FABLE_STYLE : isOpus(b.name) ? OPUS_STYLE : isSonnet(b.name) ? SONNET_STYLE : null;
  const nm = style ? sheen(b.name, style.base, style.shine) : paint(b.name, C.teal);
  return `${nm} ${paint(pct, barColor(b.percent))}`;
}

// ---- ChatGPT プランの Codex の枠（5 行目・2026-12-25）----
// 値は背景フェッチャが Codex CLI の app-server から取ってキャッシュの codex に置いたもの。
// 放っておいても直らない失敗だけ理由を出す（STALE_REASON と同じ考え方）。
const CODEX_STALE_REASON = { not_logged_in: 'codex 要ログイン', schema: '応答形式の変化' };

// 枠の長さ（分）→ "5h" / "7d"。長さは先方が返すので、ほかの長さになっても名前が付くようにする。
function fmtWindow(min) {
  if (min % 1440 === 0) return `${min / 1440}d`;
  return min % 60 === 0 ? `${min / 60}h` : `${min}m`;
}

function renderCodex(cx) {
  if (!cx || cx.status === 'not_installed' || !Array.isArray(cx.windows) || !cx.windows.length) return null;
  const nowSec = Math.floor(Date.now() / 1000);
  const age = cx.lastSuccessAt ? Math.max(0, nowSec - cx.lastSuccessAt) : null;
  const stale = age == null || age >= STALE_SEC;
  // "plus" → "Plus"。行頭の印が ChatGPT を示すので、ほかの行と同じくプラン名だけにする。
  // ほかの機械から借りた値のこともあるので、制御文字を落としてから端末へ出す。
  const name = String(cx.plan || '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
  const plan = name ? name.charAt(0).toUpperCase() + name.slice(1) : 'GPT';
  const seg = [stale ? `${C.dim}${plan}${C.reset}` : `${C.gold}${plan}${C.reset}`];
  for (const w of cx.windows) {
    if (!w || typeof w.used !== 'number' || typeof w.minutes !== 'number') continue;
    const win = fmtWindow(w.minutes);
    // リセット時刻を過ぎた枠は 0 として扱う（キャッシュは最大 5 分古い。Antigravity の行と同じ）。
    const passed = !!(w.resetsAt && w.resetsAt <= nowSec);
    const used = passed ? 0 : Math.round(w.used);
    if (stale) { seg.push(`${C.dim}${win} ${used}%${C.reset}`); continue; }
    let s = `${win} ${paint(used + '%', barColor(used))}`;
    if (w.resetsAt && !passed) {
      s += ` ${C.dim}(${ic(I.reset)}${C.dim} ${w.minutes < 1440 ? fmtTime(w.resetsAt) : fmtDateTime(w.resetsAt)})${C.reset}`;
    }
    seg.push(s);
  }
  if (seg.length < 2) return null;
  if (stale && age != null) {
    const why = CODEX_STALE_REASON[cx.status];
    seg.push(`${ic(I.stale)} ${paint(fmtAge(age) + '前', C.red)}${why ? ` ${C.dim}(${why})${C.reset}` : ''}`);
  }
  return `${lead('openai', I.gpt)}${seg.join(SEP)}`;
}

// ---- Antigravity の枠（6 行目・2026-12-11）----
// 値は背景フェッチャが `agy usage --json` から取ってキャッシュの antigravity に置いたもの。
// 枠はモデルのグループごとに 5 時間枠と週次枠があり、グループ内のモデルが共有する。
// Antigravity で Claude を使うと減るのはここ（Claude・GPT 系）で、4 行目の Claude Code の枠とは別勘定。

// グループ名 → 表示名。"Gemini Models" → "Gemini"、"Claude and GPT models" → "Claude/GPT"。
// 対応表にせず機械的に縮める（グループが増えても壊れないように）。
function agGroupLabel(name) {
  const s = String(name || '').replace(/\s+models?$/i, '').replace(/\s+and\s+/gi, '/').trim();
  return s || String(name || '');
}
// 放っておいても直らない失敗だけ理由を出す（Anthropic 側の STALE_REASON と同じ考え方）。
const AG_STALE_REASON = { not_logged_in: 'agy 要ログイン', schema: '応答形式の変化' };
const AG_WINDOW_ORDER = { '5h': 0, weekly: 1 };
// グループ名の代わりに出すロゴ（表示名の小文字 → LOGOS のキーの並び）。並べたロゴが 1 つでも出せないときは
// 名前のまま（"Claude/GPT" の片方だけがロゴになると、何のグループか分かりにくいため）。
const AG_GROUP_LOGO = { gemini: ['gemini'], 'claude/gpt': ['claude', 'openai'] };
// 出さないグループ（2026-12-12）。表示名（"Claude/GPT"）か agy の元の名前を、カンマ区切りで書く。大文字小文字は問わない。
// キャッシュには全グループを残し、表示だけを絞る（ほかのツールも読むため）。
const AG_HIDE = new Set((process.env.STATUSLINE_AG_HIDE || '').split(',')
  .map((s) => s.trim().toLowerCase()).filter(Boolean));

function renderAntigravity(ag) {
  if (!ag || ag.status === 'not_installed' || !Array.isArray(ag.groups) || !ag.groups.length) return null;
  const nowSec = Math.floor(Date.now() / 1000);
  const age = ag.lastSuccessAt ? Math.max(0, nowSec - ag.lastSuccessAt) : null;
  const stale = age == null || age >= STALE_SEC;
  // プラン名は agy の応答にもローカルのファイルにも無い。設定で名乗ったものを出す（無ければ "AG"）。
  // 行頭の印（ロゴか記号）が Antigravity を示すので、4 行目の "Ultra" と同じくプラン名だけにする（2026-12-12）。
  const plan = (process.env.STATUSLINE_AG_PLAN || '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
  const label = plan || 'AG';
  const seg = [stale ? `${C.dim}${label}${C.reset}` : `${C.gold}${label}${C.reset}`];
  for (const g of ag.groups) {
    if (!g || !Array.isArray(g.buckets)) continue;
    const name = agGroupLabel(g.name);
    if (AG_HIDE.has(name.toLowerCase()) || AG_HIDE.has(String(g.name || '').trim().toLowerCase())) continue;
    const buckets = g.buckets.filter((b) => b && typeof b.used === 'number')
      .sort((a, b) => (AG_WINDOW_ORDER[a.window] ?? 9) - (AG_WINDOW_ORDER[b.window] ?? 9));
    const parts = [];
    for (const b of buckets) {
      const win = b.window === 'weekly' ? '7d' : b.window;
      // リセット時刻を過ぎた枠は全量に戻っている（agy の説明文 "it will fully refresh in …"）。
      // キャッシュは最大 5 分古いので、そのあいだ前の窓の値を出し続けないよう 0 として扱う。
      const passed = !!(b.resetsAt && b.resetsAt <= nowSec);
      const used = passed ? 0 : Math.round(b.used);
      if (stale) { parts.push(`${win} ${used}%`); continue; }
      let s = `${win} ${paint(used + '%', barColor(used))}`;
      if (b.resetsAt && !passed) {
        s += ` ${C.dim}(${ic(I.reset)}${C.dim} ${win === '5h' ? fmtTime(b.resetsAt) : fmtDateTime(b.resetsAt)})${C.reset}`;
      }
      parts.push(s);
    }
    if (!parts.length) continue;
    // ロゴの画像を出せるなら名前の代わりに置く（2 マス。後ろの空白は画像の右の余白が兼ねる。行頭の lead と同じ）。
    const marks = (AG_GROUP_LOGO[name.toLowerCase()] || []).map(logo);
    const mark = marks.length && marks.every(Boolean) ? marks.join('') : null;
    // 古い間は色と sheen を捨てて薄く落とす（4 行目と同じ。色が付いていると今の値に見える）。
    // ロゴの後ろでは logo() が色を戻すので、薄くする指定を入れ直す。
    if (stale) {
      seg.push(`${mark || `${C.dim}${name} `}${C.dim}${parts.join(' · ')}${C.reset}`);
    } else {
      seg.push(`${mark || `${paint(name, C.teal)} `}${parts.join(` ${C.gray}·${C.reset} `)}`);
    }
  }
  if (seg.length < 2) return null;
  if (stale && age != null) {
    const why = AG_STALE_REASON[ag.status];
    seg.push(`${ic(I.stale)} ${paint(fmtAge(age) + '前', C.red)}${why ? ` ${C.dim}(${why})${C.reset}` : ''}`);
  }
  return `${lead('antigravity', I.ag)}${seg.join(SEP)}`;
}

function render(data) {
  const home = process.env.HOME || '';
  const ws = data.workspace || {};
  const cwd = ws.current_dir || data.cwd || home || '.';
  const model = (data.model && data.model.display_name) || '';
  const effort = (data.effort && data.effort.level) || '';
  const cw = data.context_window || {};
  const pct = Math.floor(Number(cw.used_percentage) || 0);
  const repoName = (ws.repo && ws.repo.name) || '';
  const branch = gitBranch(cwd);
  // 作業中 worktree は「ブランチ表示」と「イベント置き場」の両方で要るので 1 回だけ引く
  const wtPath = activeWorktreePath(cwd, data.session_id);
  const rl = data.rate_limits || {};
  const pr = data.pr || {};
  const lines = [];

  // 1) フォルダ
  lines.push(`${ic(I.folder)} ${paint(abbrevHome(cwd, home), C.blue)}`);

  // 2) リポジトリ │ ブランチ
  const seg2 = [];
  if (repoName) seg2.push(`${ic(I.repo)} ${paint(repoName, C.blue)}`);
  if (branch) {
    // 運用違反だけ赤く出す（正常時は従来どおり緑）。
    //   主ツリーが既定ブランチ以外 … 全ワークスペース・別アカウント・launchd が同じ状態を見ている
    //   linked worktree が既定ブランチ … 主ツリーが既定ブランチへ戻れなくなっている
    const role = treeRole(cwd);
    let base = paint(branch, C.green);
    if (role.kind === 'primary' && role.protected && branch !== role.protected) {
      base = `${C.red}${I.warn} ${branch}${C.reset} ${C.gray}主ツリー≠${role.protected}${C.reset}`;
    } else if (role.kind === 'linked' && role.protected && branch === role.protected) {
      base = `${C.red}${I.warn} ${branch}${C.reset} ${C.gray}worktree が ${role.protected} を保持${C.reset}`;
    }
    // 作業中の worktree が別ブランチなら「cwd のブランチ → 作業中のブランチ」と併記する。
    // 同じブランチなら足さない（情報が増えないうえ、見た目が変わる理由も無い）。
    const wt = wtPath ? gitBranch(wtPath) : '';
    const text = (wt && wt !== branch) ? `${base} ${C.gray}→${C.reset} ${paint(wt, C.yellow)}` : base;
    seg2.push(`${ic(I.branch)} ${text}`);
  }
  if (seg2.length) lines.push(seg2.join(SEP));

  // 3) コンテキスト │ モデル(/工数)
  const seg3 = [`${ic(I.ctx)} ${bar(pct)} ${paint(pct + '%', barColor(pct))}`];
  if (model) {
    // モデル名: Fable5=シルバー / Opus=メタリックブルー / その他=teal。"/"=gray、工数は段階別(low白/medium青/high緑/xhigh赤/max金)
    const effortColor = EFFORT_COLOR[effort.toLowerCase()] || C.teal;
    const style = isFable(model) ? FABLE_STYLE : isOpus(model) ? OPUS_STYLE : isSonnet(model) ? SONNET_STYLE : null;
    const modelText = style ? sheen(model, style.base, style.shine) : paint(model, C.teal);
    let m = effort ? `${modelText}${C.gray}/${effortColor}${effort}${C.reset}` : modelText;
    // このセッションが外注していた場合のみ「→ 外注先モデル · 配信事業者」を足す。
    // 直近 ROUTE_WINDOW_SEC 以内に実績が無ければ何も出さない（現状の見た目のまま）。
    const route = readRoute(eventsDirs(cwd, wtPath), data.session_id);
    if (route) {
      m += ` ${C.gray}${I.route}${C.reset} ${paint(routeLabel(route.model), C.route)}`;
      // 完了前は配信事業者がまだ判らないので、代わりに「生成中」を示す。
      // 画像は 30-60 秒かかるため、この表示が無いと無反応に見える。
      if (route.inFlight) m += ` ${C.yellow}${I.inflight}${C.reset}`;
      else if (route.provider) m += ` ${C.dim}· ${route.provider}${C.reset}`;
    }
    seg3.push(`${ic(I.model)} ${m}`);
  }
  lines.push(seg3.join(SEP));

  // 4) プラン種別 & レート制限（Max │ 5h │ 7d │ Fable…）
  //    5h/7d は stdin(rate_limits) とキャッシュの、あとから届いたほう（pickWindow）。プラン種別と Fable 等モデル別枠は
  //    背景キャッシュ由来。
  const usage = withShared(readUsageCache());
  const seg4 = [];
  const age = anthropicAge(usage);
  const newer = anthropicAt(usage) * 1000 > liveSeenAt(data); // キャッシュがまだ無くても、stdin の届いた時刻は控えておく
  const w5 = pickWindow(rl.five_hour, usage && usage.session, newer);
  const w7 = pickWindow(rl.seven_day, usage && usage.weekly_all, newer);
  // stdin 由来の 5h/7d はそのまま出す。プラン種別・Fable 等と、キャッシュから採った 5h/7d が古くなりうる。
  // 古さを言うのは「取得由来の値を実際に出しているとき」だけ。何も出していない行に
  // 経過時間だけ置いても読み手には何が古いのか分からない。
  const hasFetched = !!(usage && (usage.tier || (Array.isArray(usage.scoped) && usage.scoped.length)))
    || [w5, w7].some((w) => w && w.cached);
  const stale = hasFetched && age != null && age >= STALE_SEC;
  // キャッシュ未生成時は ~/.claude.json 由来の暫定値になる。あれは Claude Code が写した値で
  // プラン変更に追従しないため、金（確定色）では出さない。初回の取得が済めば金に変わる。
  const plan = readPlanTier(usage);
  const planUnverified = !(usage && usage.tier);
  if (plan) seg4.push((stale || planUnverified) ? `${C.dim}${plan}${C.reset}` : `${C.gold}${plan}${C.reset}`);
  // 5h は、stdin かキャッシュに 5 時間枠があるときだけ出る。どちらも API が枠を報告している間だけ載り、
  // 2026-10-30 以降、検証済みの Ultra には 5 時間枠そのものが無い（キャッシュの session も null）。
  for (const s of [renderWindow('5h', w5, fmtTime, stale), renderWindow('7d', w7, fmtDateTime, stale)]) if (s) seg4.push(s);
  // 週間モデル別制限（Fable 等）: 背景キャッシュから。リセットは 7d と同一のため省略。
  if (usage && Array.isArray(usage.scoped)) {
    for (const b of usage.scoped) { const s = renderScoped(b, stale); if (s) seg4.push(s); }
  }
  // ログインの期限が近い（残り LOGIN_WARN_SEC 以内）なら残りを出す。1 日を切ったら赤。いつ切れてもおかしくない
  // 3 日の幅に入ったら「わずか」。切れたあとは下の古さの表示（ログイン期限切れ）が引き継ぐ。
  const an = usage && usage.anthropic;
  const loginEnd = an && typeof an.loginExpiresAt === 'number' ? an.loginExpiresAt - Math.floor(Date.now() / 1000) : 0;
  const loginLeft = loginEnd - LOGIN_SPREAD_SEC;
  if (loginEnd > 0 && loginLeft <= LOGIN_WARN_SEC) {
    seg4.push(`ログイン残り ${paint(loginLeft > 0 ? fmtAge(loginLeft) : 'わずか', loginLeft < 86400 ? C.red : C.yellow)}`);
  }
  // ここまでが Anthropic 由来。古ければ経過時間を赤で添える（貼り付く失敗だけ理由も出す）。
  if (stale) {
    let why = STALE_REASON[an && an.status];
    // 期限切れは通常フェッチャが `claude -p` を起動して直す。それでも出ているなら、refresh token
    // 自体が切れて再ログインが要るか、起動が失敗している。前者は対処が違うので言い分ける。
    // 「token 期限切れ」と同じ言葉で始めると、自動で戻るはずのものが戻っていないように読める
    // （2026-12-10）。ログインそのものの期限だと分かる言葉にし、直す操作を添える。
    if (an && an.status === 'token_expired' && an.refresh && an.refresh.result === 'refresh_token_expired') why = 'ログイン期限切れ・claude auth login で復帰';
    seg4.push(`${ic(I.stale)} ${paint(fmtAge(age) + '前', C.red)}${why ? ` ${C.dim}(${why})${C.reset}` : ''}`);
  }
  if (seg4.length) lines.push(`${lead('claude', I.rate)}${seg4.join(SEP)}`);

  // 5) ChatGPT プランの Codex の枠（Codex CLI が無い・一度も取れていなければ行ごと出ない）
  const cxLine = renderCodex(usage && usage.codex);
  if (cxLine) lines.push(cxLine);

  // 6) Antigravity（agy が無い・一度も取れていなければ行ごと出ない）
  const agLine = renderAntigravity(usage && usage.antigravity);
  if (agLine) lines.push(agLine);

  // 7) 残額（2026-12-11 に 4 行目から移した。4 行目はプランの枠だけにする）
  const seg6 = [];
  // 残額の古さ（2026-12-27）。取得が止まっても前回の値を残すうえ、借りた値は相手の機械が止まっている間そのまま残る。
  // ほかの行と同じく、古いものは色を捨てて薄く落とし、最後に経過時間を添える。取得時刻の無い旧キャッシュは従来どおり。
  let lag = 0;
  const fade = (b, s) => {
    const t = takenAt(b);
    if (!t || !isOld(b)) return s;
    lag = Math.max(lag, Math.floor(Date.now() / 1000) - t);
    return `${C.dim}${s.replace(/\x1b\[[0-9;]*m/g, '')}${C.reset}`;
  };
  // OpenRouter 残額（背景キャッシュ由来）。min(クレジット残高, キー期間上限残) = 実際に使い切れる額。
  // 着色は balanceColor（残額の絶対値）。使用率ではなく「あと何ドル使えるか」で危険度が決まるため。
  const or = usage && usage.openrouter;
  if (or && typeof or.remaining === 'number') {
    seg6.push(fade(or, `OR ${paint(fmtUsd(or.remaining), balanceColor(or.remaining))}`));
  }
  // RunPod 残額。純粋なプリペイドで上限の概念が無いため、％ではなく実額の絶対値で着色する。
  // ここが枯れると画像生成が全停止し、ネットワークボリューム（=モデル）ごと失われ得るので、
  // 残額は常に見えている方がよい。しきい値は OpenRouter と共通（balanceColor）。
  const rp = usage && usage.runpod;
  if (rp && typeof rp.balance === 'number') {
    seg6.push(fade(rp, `RP ${paint(fmtUsd(rp.balance), balanceColor(rp.balance))}`));
  }
  // NovelAI の Anlas 残高。**USD ではないので balanceColor は使えない**
  // （あちらはドルの絶対額に合わせたしきい値）。Opus の月間付与 10,000 を基準に、
  // 1 か月ぶんの余力がどれだけ残っているかで着色する。
  // 契約が切れていると生成そのものが止まるので、その場合は残高より先に赤で出す。
  // 残高は月の付与分 (anlas) と購入分 (purchased) の合計。付与分を使い切って購入分（=実費）を
  // 減らしている間は「(購入分)」を添える（2026-10-03、購入分が残っているのに「Anlas 0」と出ていた）。
  // purchased の無い旧キャッシュは 0 として扱う＝従来の表示のまま。
  const nai = usage && usage.novelai;
  if (nai && typeof nai.anlas === 'number') {
    const purchased = typeof nai.purchased === 'number' ? nai.purchased : 0;
    const total = nai.anlas + purchased;
    let label;
    if (nai.active === false) {
      label = paint('Anlas 契約切れ', C.red);
    } else {
      label = `Anlas ${paint(String(total), anlasColor(total))}`;
      if (nai.anlas <= 0 && purchased > 0) label += paint('(購入分)', C.yellow);
      // Opus の V5 無料枠。ほかの行の % は使用率で向きが逆なので「残り」と書き、色は使った割合に直して決める。
      if (isNum(nai.freePercent)) {
        const free = Math.round(nai.freePercent);
        label += ` (無料枠 残り${paint(free + '%', barColor(100 - free))})`;
      }
    }
    seg6.push(fade(nai, label));
  }
  if (lag) seg6.push(`${ic(I.stale)} ${paint(fmtAge(lag) + '前', C.red)}`);
  if (seg6.length) lines.push(`${ic(I.wallet)} ${seg6.join(SEP)}`);

  // 8) PR
  if (pr && pr.number) {
    lines.push(`${ic(I.pr)} ${C.yellow}${C.underline}#${pr.number}${C.reset}`);
  }

  return lines.join('\n');
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  try { maybeRefreshUsage(); } catch (_) {} // TTL 超過時のみ背景取得を起動（detached・非ブロッキング）
  let out;
  try {
    const data = JSON.parse(input || '{}');
    try { maybeSendLogos(data.session_id); } catch (_) {} // ロゴ画像の送り直し（detached・非ブロッキング）
    out = render(data);
  } catch (_) {
    // フォールバック（ステータス行を空にしない）
    out = `${ic(I.folder)} ${abbrevHome(process.env.PWD || '.', process.env.HOME || '')}`;
  }
  process.stdout.write(out + '\n');
});
