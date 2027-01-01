#!/usr/bin/env node
'use strict';
/**
 * statusline 用 背景 usage フェッチャ
 *   Claude Code の GET /api/oauth/usage を叩き、週間モデル別制限（Fable 等）を含む
 *   正規化キャッシュを ~/.claude/statusline-usage-cache.json へ atomic に書く。
 *   2026-08-09 追加: OpenRouter の残額（GET /api/v1/key + /credits）も同じキャッシュへ載せる。
 *   2 系統は独立に取得し、片方が落ちても他方は前回値を保って出続ける（fail-open）。
 *
 * 呼び出し: statusline.cjs から detached spawn される（描画をブロックしない）。
 *   statusline はキャッシュを「読むだけ」でネットワークに触れない。実 fetch はこの子プロセスのみ。
 *
 * 認証: macOS Keychain "Claude Code-credentials" の claudeAiOauth.accessToken
 *   （本体が平文へ退避している環境では ~/.claude/.credentials.json）。
 *   トークンのリフレッシュは Claude Code 本体が行うため、ここでは現在値を読むだけ（リフレッシュ実装なし）。
 *   **期限切れのトークンでは 1 回も叩かない**（後述の cooldown / expiresAt 判定）。
 *   ただし本体の対話セッションは更新したトークンを Keychain に書き戻さないので、期限切れを見たら
 *   `claude -p` を 1 回起動して本体に書き戻させる（2026-09-05・後述 maybeTriggerRefresh）。
 *
 * 失敗方針（fail-open）: 認証不可・ネットワーク不通・非200・パース失敗のいずれでも
 *   既存キャッシュを壊さず、ロックだけ解放して静かに終了する。statusline は Fable を出さないだけ。
 *   ただし「静かに終了した」事実は cache.anthropic に残す（statusline が古さを表示に出せるように）。
 *
 * 2026-09-05 追加: プラン種別（Max / Ultra 等）は GET /api/oauth/profile の
 *   organization.rate_limit_tier から取る。OAuth トークン内の rateLimitTier は
 *   **ログイン時に焼き付く値**で、そのあとのプラン変更に追従しない（max_20x へ変更後、
 *   リフレッシュしても max_5x のまま。再ログインで初めて max_20x になる）ことを実測した。
 * 2026-11-06 追加: 2026-10-30 に Max 5x は Max、Max 20x は Ultra へ改称された。rate_limit_tier は
 *   default_claude_max_5x / _20x のまま変わらず、名前だけが変わった。表示名は同じ応答の
 *   organization.plan_display_name を planName へ写す（tier は識別子のまま残す）。
 * 2026-12-11 追加: Antigravity（Google）の 5 時間枠と週次枠を `agy usage --json` から取り、
 *   cache.antigravity へ載せる（後述 fetchAntigravity）。他の系統とは独立に取得する。
 * 2026-12-25 追加: ChatGPT プランの Codex の枠（5 時間・週次）とプラン名を、公式の Codex CLI の
 *   app-server に聞いて cache.codex へ載せる（後述 fetchCodex）。これも他の系統とは独立。
 *
 * 応答スキーマ（実測・2026-07 / Claude Code v2.1.210）:
 *   { five_hour:{utilization,resets_at}, seven_day:{...},
 *     limits:[ {kind:"session"|"weekly_all"|"weekly_scoped", percent, resets_at, is_active,
 *               scope:{model:{display_name:"Fable"}}|null }, ... ],
 *     extra_usage:{is_enabled,utilization,...} }
 *   resets_at は ISO8601 文字列。ここで epoch 秒へ変換して statusline の時刻整形に合わせる。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execSync, execFile, execFileSync, spawn, spawnSync } = require('node:child_process');

const CACHE = path.join(os.homedir(), '.claude', 'statusline-usage-cache.json');
const LOCK = CACHE + '.lock';
// STATUSLINE_KEYCHAIN_SERVICE はテスト用（本物のトークンに触れずに期限切れ経路を通すため）。
const KEYCHAIN_SERVICE = process.env.STATUSLINE_KEYCHAIN_SERVICE || 'Claude Code-credentials';
const CLI_VERSION = process.env.STATUSLINE_CLI_VERSION || '2.1.210';

// プラン種別（/api/oauth/profile）の再取得間隔。プラン変更を察知するのが目的なので
// usage ほど頻繁でなくてよいが、変更に何時間も気づかないのも困る。既定 1 時間。
const PROFILE_TTL_SEC = Number(process.env.STATUSLINE_PROFILE_TTL_SEC) || 3600;
// access token の期限判定に使う余裕（秒）。境界ぴったりで叩いて 401 を貰うのを避ける。
const TOKEN_SKEW_SEC = 60;
// 連続失敗時の指数バックオフ（秒）。60 → 120 → 240 … で 30 分頭打ち。
const BACKOFF_BASE_SEC = 60;
const BACKOFF_MAX_SEC = 1800;
// `claude -p` による Keychain 書き戻しを起動する最短間隔（秒）。トークンは 8 時間有効なので
// 通常は 1 日 3 回で足りる。本体側の不調で書き戻せない時に 5 分ごとに起動し続けないための下限。
const REFRESH_INTERVAL_SEC = Number(process.env.STATUSLINE_REFRESH_INTERVAL_SEC) || 1800;
// `claude -p` の待ち時間上限（ms）。実測 7 秒。statusline 側のロック（90 秒）の内側に収める。
const REFRESH_TIMEOUT_MS = Number(process.env.STATUSLINE_REFRESH_TIMEOUT_MS) || 45000;

function unlock() { try { fs.unlinkSync(LOCK); } catch (_) {} }

function readCache() {
  try { return JSON.parse(fs.readFileSync(CACHE, 'utf8')); } catch (_) { return null; }
}

function writeCache(obj) {
  try {
    // .tmp をプロセス毎に分ける。固定名だと、statusline が起動した子と手で叩いた
    // `node usage-fetch.cjs`（README / DEVELOPMENT.md が案内している）が同じ .tmp を
    // 奪い合い、書きかけを rename して**壊れた JSON** をキャッシュへ置いてしまう。
    // そうなると statusline 側は readUsageCache が null になり 4 行目が丸ごと消える。
    const tmp = `${CACHE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj));
    fs.renameSync(tmp, CACHE); // atomic 置換
  } catch (_) { try { fs.unlinkSync(`${CACHE}.${process.pid}.tmp`); } catch (__) {} }
}

// ---- ほかの機械へ値を渡す（任意・2026-12-27）----
// STATUSLINE_SHARE_DIR は、機械の間で同期しているフォルダ（Syncthing など）。未設定なら何もしない。
// `usage/<機械>@<ユーザー>.json` に、この機械が自分で取った Codex の枠と残額を書く。借りる側と、Claude・Antigravity の
// 枠を渡さない理由は statusline.cjs の withShared を参照。1 つのファイルに書くのは 1 つの機械だけなので、同期は衝突しない。
// フォルダそのものは作らない（パスの書き間違いで、同期されない場所に書き続けないように）。
const SHARE_DIR = process.env.STATUSLINE_SHARE_DIR || null;
function writeShare(cache) {
  if (!SHARE_DIR) return;
  const out = {};
  if (cache.codex && cache.codex.lastSuccessAt) out.codex = cache.codex;
  for (const k of ['openrouter', 'runpod', 'novelai']) if (cache[k]) out[k] = cache[k];
  if (!Object.keys(out).length) return;
  let tmp;
  try {
    const dir = path.join(SHARE_DIR, 'usage');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir);
    // 記号と日本語の名前は符号化する。`_` などに置き換えると、違う機械やユーザーが同じファイル名になりうる。
    const name = [os.hostname(), os.userInfo().username].map(encodeURIComponent).join('@');
    tmp = path.join(dir, `.${name}.${process.pid}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(out));
    fs.renameSync(tmp, path.join(dir, `${name}.json`));
  } catch (_) { try { fs.unlinkSync(tmp); } catch (__) {} }
}

// statusline.cjs の liveSeenAt が残す、セッションごとの控えを片付ける（中身と使い道はそちらを参照）。
// 7 日たてば週の枠も替わっていて、役目を終えている。
function sweepSeen() {
  const dir = path.join(os.homedir(), '.claude', 'statusline-live');
  try {
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f);
      try { if (Date.now() - fs.statSync(p).mtimeMs > 7 * 86400000) fs.unlinkSync(p); } catch (_) {}
    }
  } catch (_) {}
}

// API キーの解決。env が最優先。無ければ STATUSLINE_ENV_FILE が指す dotenv 形式
// （`KEY=VALUE`・`#` 始まりはコメント）のファイルから 1 キーだけ取り出す。既定パスは持たない。
// 値はメモリ上のみ。ログにも stdout にも一切出さない（このプロセスは stdio:'ignore' で起動される）。
function readSecret(key) {
  if (process.env[key]) return process.env[key];
  const SECRETS = process.env.STATUSLINE_ENV_FILE;
  if (!SECRETS) return null;
  try {
    for (const ln of fs.readFileSync(SECRETS, 'utf8').split('\n')) {
      const s = ln.trim();
      if (!s || s.startsWith('#')) continue;
      const i = s.indexOf('=');
      if (i < 0 || s.slice(0, i).trim() !== key) continue;
      return s.slice(i + 1).trim().replace(/^["']|["']$/g, '');
    }
  } catch (_) {}
  return null;
}

/**
 * OpenRouter の残額。上限が 2 系統あり、先に枯れる方が実際の制約になる:
 *   ① クレジット残高   = /credits の total_credits - total_usage
 *   ② キーの期間上限残 = /key の limit_remaining（limit 未設定なら上限なし）
 * remaining は min(①,②)、base はその remaining が出た側の総額（％着色に使う）。
 * 同じキーを複数の環境で使い回している場合、この値はそれらの消費が合算された実額になる。
 * 失敗時は null（呼び出し側が既存キャッシュを保つ）。
 */
async function fetchOpenRouter() {
  const key = readSecret('OPENROUTER_API_KEY');
  if (!key) return null;
  const get = async (p) => {
    const r = await fetch('https://openrouter.ai/api/v1' + p, {
      headers: { 'Authorization': `Bearer ${key}`, 'Accept': 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) throw new Error(String(r.status));
    return (await r.json()).data || {};
  };

  let k, c;
  try { [k, c] = await Promise.all([get('/key'), get('/credits')]); } catch (_) { return null; }

  const cands = [];
  if (typeof c.total_credits === 'number' && typeof c.total_usage === 'number') {
    cands.push({ remaining: c.total_credits - c.total_usage, base: c.total_credits, source: 'credits' });
  }
  if (typeof k.limit_remaining === 'number' && typeof k.limit === 'number' && k.limit > 0) {
    cands.push({ remaining: k.limit_remaining, base: k.limit, source: 'key_limit' });
  }
  if (!cands.length) return null;

  const win = cands.reduce((a, b) => (b.remaining < a.remaining ? b : a));
  return {
    remaining: win.remaining,
    base: win.base,
    source: win.source,
    usage_monthly: typeof k.usage_monthly === 'number' ? k.usage_monthly : null,
    limit_reset: k.limit_reset || null,
    fetchedAt: Math.floor(Date.now() / 1000),
  };
}

/**
 * RunPod のクレジット残高。
 *
 * REST (rest.runpod.io/v1) に残高を返す口が無いため、旧 GraphQL の
 * `myself { clientBalance }` を使う。**User-Agent が要る** — 既定の UA だと
 * Cloudflare が 403 (error 1010) で弾く。
 *
 * OpenRouter と違い上限の概念が無い純粋なプリペイド残高なので base は持たない。
 * 失敗時は null（呼び出し側が既存キャッシュを保つ）。
 */
async function fetchRunPod() {
  const key = readSecret('RUNPOD_API_KEY');
  if (!key) return null;
  try {
    const r = await fetch('https://api.runpod.io/graphql', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${key}`,
        'Content-Type': 'application/json',
        // 既定 UA だと Cloudflare に 403 で落とされる（2026-08-09 実測）
        'User-Agent': 'claude-statusline/1.0',
        'Accept': 'application/json',
      },
      body: JSON.stringify({ query: 'query { myself { clientBalance } }' }),
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return null;
    const j = await r.json();
    const bal = j && j.data && j.data.myself && j.data.myself.clientBalance;
    if (typeof bal !== 'number') return null;
    return { balance: bal, fetchedAt: Math.floor(Date.now() / 1000) };
  } catch (_) { return null; }
}

/**
 * NovelAI の Anlas 残高。
 *
 * **ホストは `image.novelai.net`。** `api.novelai.net` は 400 で
 * 「third-party tool は image URL へ更新せよ」と返す（2026-08-17 実測）。
 * 「NovelAI の画像 API は 2024 年に廃止された」という記述が各所に残っているが、
 * 実際は移転しただけで、この誤情報の出どころがここ。
 *
 * Anlas は API では `trainingStepsLeft` の 2 項目で返る（元は学習ステップ数だった名残）:
 * 月の付与分 `fixedTrainingStepsLeft`（Opus は月 10,000）と、買い足した分 `purchasedTrainingSteps`。
 * 使える残高はこの 2 つの合計。サブスクの定額なので USD 残高は存在せず、従量なのはこの Anlas だけ。
 * 2026-10-03、付与分を使い切って 0 になると、購入分が残っていても付与分だけを見て「Anlas 0」と出ていた。
 * 合計は描画側で出す（購入分の無い旧キャッシュでも従来どおり描けるように、`anlas` の意味は変えない）。
 *
 * `usage.percent` は、Opus に付く V5 の無料枠の**残り**（%。使った割合ではない）。作ると減り、時間がたつと戻る。
 * 0 のまま V5 で作ると、買い足した枠（`usage.purchasedPercent`）が無ければ Anlas が減る。
 * API 仕様では `isNegative` が true のあいだは使えないので、0 として扱う。
 * ほかのプランには無料枠が無いので、Opus（tier 3）のときだけ載せる（2027-01-02）。
 *
 * **UA が要る** — DNS/CDN/TLS 終端がすべて Cloudflare のため、既定 UA だと弾かれる。
 * 失敗時は null（呼び出し側が既存キャッシュを保つ）。
 */
async function fetchNovelAI() {
  const key = readSecret('NOVELAI_API_KEY');
  if (!key) return null;
  try {
    const r = await fetch('https://image.novelai.net/user/subscription', {
      headers: {
        'Authorization': `Bearer ${key}`,
        'User-Agent': 'claude-statusline/1.0',
        'Accept': 'application/json',
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return null;
    const j = await r.json();
    const left = j && j.trainingStepsLeft;
    const anlas = left && left.fixedTrainingStepsLeft;
    if (typeof anlas !== 'number') return null;
    const free = j.tier === 3 && j.usage && typeof j.usage.percent === 'number' ? j.usage : null;
    return {
      anlas,
      purchased: typeof left.purchasedTrainingSteps === 'number' ? left.purchasedTrainingSteps : 0,
      freePercent: free ? (free.isNegative ? 0 : free.percent) : null,
      tier: typeof j.tier === 'number' ? j.tier : null,
      active: !!j.active,
      expiresAt: typeof j.expiresAt === 'number' ? j.expiresAt : null,
      fetchedAt: Math.floor(Date.now() / 1000),
    };
  } catch (_) { return null; }
}

// `agy usage` の待ち時間上限（ms）。実測 5〜6 秒。statusline 側のロック（90 秒）の内側に収める。
const AGY_TIMEOUT_MS = Number(process.env.STATUSLINE_AGY_TIMEOUT_MS) || 30000;

// Antigravity CLI（agy）の実体。STATUSLINE_AGY_BIN は上書き用（空文字で機能ごと無効化）。
// 既定は通常のインストール先、次に PATH。cmux が PATH の先頭に置く同名のラッパー（cmux のフックを
// 入れてから本物へ渡すもの）は飛ばす。5 分ごとの取得のたびにフックの処理を挟む理由が無い。
// Windows のインストール先は %LOCALAPPDATA%\agy\bin（2026-12-11 実測）。インストーラは PATH にも足すが、
// インストールより前から動いている Claude Code の子には PATH の変更が届かないので、先に直接見る。
function agyBinary() {
  if (process.env.STATUSLINE_AGY_BIN !== undefined) return process.env.STATUSLINE_AGY_BIN || null;
  const name = process.platform === 'win32' ? 'agy.exe' : 'agy';
  const cands = [path.join(os.homedir(), '.local', 'bin', name)];
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) cands.push(path.join(process.env.LOCALAPPDATA, 'agy', 'bin', name));
  for (const d of (process.env.PATH || '').split(path.delimiter)) {
    if (d && !/cmux\.app/i.test(d)) cands.push(path.join(d, name));
  }
  for (const c of cands) {
    try { fs.accessSync(c, fs.constants.X_OK); return c; } catch (_) {}
  }
  return null;
}

/**
 * Antigravity の枠（2026-12-11 追加・agy 1.5.28 で実測）。
 *
 * `agy usage --json` は次の形を返す。枠はモデルのグループごとに 5 時間枠と週次枠の 2 本で、
 * グループ内のモデルはその 2 本を共有する（Gemini 系と Claude・GPT 系の 2 グループ）。
 *   { status:"SUCCESS", command:{ name:"usage", data:{ groups:[
 *       { name:"Gemini Models", buckets:[
 *           { window:"weekly", remaining_fraction:0.99, reset_time:"2026-12-17T21:03:04Z" },
 *           { window:"5h",     remaining_fraction:0.97, reset_time:"2026-12-11T02:03:04Z" } ] },
 *       { name:"Claude and GPT models", buckets:[ { window:"weekly", remaining_fraction:1 }, ... ] } ] } } }
 * 値は「残り」の割合。Claude の行と向きをそろえるため、ここで使用率（%）へ直す。使っていない枠には
 * reset_time が付かない。プラン名（Pro など）はこの応答にもローカルのファイルにも無い。
 *
 * `--log-file` を渡さないと、起動のたびに ~/.gemini/antigravity-cli/log/ へログが 1 つ増える
 * （5 分ごとの取得では 1 日 288 個）。os.devNull へ捨てる。
 *
 * 戻り値はキャッシュへそのまま入れる状態。取れなかったときは前回の groups と lastSuccessAt を保ち、
 * status と lastAttemptAt だけを進める（statusline が古さとして出す）。agy が無く前回値も無ければ null。
 */
// agy のログの出し先。macOS / Linux は /dev/null で捨てる。Windows の agy は --log-file の親ディレクトリを
// 作ろうとするので、NUL デバイス（\\.\nul）を渡すと「mkdir \\.\nul」で起動前に失敗する（2026-12-11 実測）。
// Windows だけ一時ディレクトリの固定のファイルへ向ける。実行のたびに上書きされるので増えない（実測 約 9KB）。
const AGY_LOG = process.platform === 'win32' ? path.join(os.tmpdir(), 'claude-statusline-agy.log') : os.devNull;

function runAgy(bin) {
  return new Promise((resolve) => {
    execFile(bin, ['--log-file', AGY_LOG, 'usage', '--json'], {
      cwd: os.tmpdir(), timeout: AGY_TIMEOUT_MS, maxBuffer: 1 << 20, windowsHide: true,
    }, (err, stdout, stderr) => resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') }));
  });
}

async function fetchAntigravity(prev, nowSec) {
  const keep = (status) => {
    if (!prev) return status === 'not_installed' ? null : { groups: [], lastSuccessAt: null, lastAttemptAt: nowSec, status };
    return Object.assign({}, prev, { lastAttemptAt: nowSec, status });
  };
  const bin = agyBinary();
  if (!bin) return keep('not_installed');

  const { err, stdout, stderr } = await runAgy(bin);
  const said = `${stdout}\n${stderr}`;
  // ログインしていないときの文言は 1.5.28 のバイナリにある "Not currently signed in." を基準にする。
  const loginHint = /not (currently )?signed in|sign in|log ?in|unauthenticated|credentials/i;
  if (err) {
    if (err.code === 'ENOENT') return keep('not_installed');
    if (err.killed) return keep('timeout');
    return keep(loginHint.test(said) ? 'not_logged_in' : 'error');
  }
  let j;
  try { j = JSON.parse(stdout); } catch (_) { return keep(loginHint.test(said) ? 'not_logged_in' : 'schema'); }
  const groups = j && j.command && j.command.data && j.command.data.groups;
  if (!j || j.status !== 'SUCCESS' || !Array.isArray(groups)) {
    return keep(loginHint.test(said) ? 'not_logged_in' : 'schema');
  }
  const out = [];
  for (const g of groups) {
    const name = cleanPlanName(g && g.name); // 制御文字を落とす（statusline がそのまま端末へ出すため）
    const buckets = [];
    for (const b of (g && Array.isArray(g.buckets) ? g.buckets : [])) {
      if (!b || typeof b.remaining_fraction !== 'number') continue;
      const win = cleanPlanName(b.window);
      if (!win) continue;
      const used = Math.min(100, Math.max(0, (1 - b.remaining_fraction) * 100));
      buckets.push({ window: win, used: Math.round(used * 10) / 10, resetsAt: toEpochSec(b.reset_time || null) });
    }
    if (name && buckets.length) out.push({ name, buckets });
  }
  // 成功なのに 1 件も読めない ＝ 先方の形が変わった。前回値を捨てると「枠が無い」のと見分けが付かない。
  if (!out.length) return keep('schema');
  return { groups: out, lastSuccessAt: nowSec, lastAttemptAt: nowSec, status: 'ok' };
}

// Codex の app-server の待ち時間上限（ms）。実測 0.4〜0.6 秒。statusline 側のロック（90 秒）の内側に収める。
const CODEX_TIMEOUT_MS = Number(process.env.STATUSLINE_CODEX_TIMEOUT_MS) || 20000;
// app-server のログ（SQLite）の置き場。渡さないと ~/.codex のログへ 5 分ごとの取得の分が混ざる。
// 繰り返し実行しても増え続けない（2026-12-25 実測・約 49KB のまま）。
const CODEX_LOG_DIR = path.join(os.tmpdir(), 'claude-statusline-codex');

// Codex CLI の実体。STATUSLINE_CODEX_BIN は上書き用（空文字で機能ごと無効化）。
// 既定は ~/.local/bin → PATH → ChatGPT のデスクトップ版に同梱のもの（macOS）の順。
// PATH では cmux のラッパーを飛ばす（agy と同じ理由。codex は cmux.app の外の cmux-cli-shims にもある）。
function codexBinary() {
  if (process.env.STATUSLINE_CODEX_BIN !== undefined) return process.env.STATUSLINE_CODEX_BIN || null;
  const name = process.platform === 'win32' ? 'codex.exe' : 'codex';
  const cands = [path.join(os.homedir(), '.local', 'bin', name)];
  for (const d of (process.env.PATH || '').split(path.delimiter)) {
    if (d && !/cmux\.app|cmux-cli-shims/i.test(d)) cands.push(path.join(d, name));
  }
  if (process.platform === 'darwin') {
    const inApp = 'ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
    cands.push(path.join('/Applications', inApp), path.join(os.homedir(), 'Applications', inApp));
  }
  for (const c of cands) {
    try { fs.accessSync(c, fs.constants.X_OK); return c; } catch (_) {}
  }
  return null;
}

/**
 * app-server を 1 回起動し、account/rateLimits/read の応答を受け取ったら終わらせる。
 * やり取りは標準入出力の 1 行 1 JSON（initialize → initialized → account/rateLimits/read）。
 * 会話は始めないので、枠は減らない。例外は投げず { result } か { fail, message } を返す。
 */
function readCodexRateLimits(bin) {
  return new Promise((resolve) => {
    let child, timer, buf = '', settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // 入出力も閉じる。ラッパー経由の codex だと、kill がラッパーにしか届かず孫が残ることがある
      // （孫は標準入力が閉じたのを見て終わる。こちらも出力の終わりを待たずに済む）。
      try { child.stdin.destroy(); child.stdout.destroy(); child.kill(); } catch (_) {}
      resolve(v);
    };
    try {
      fs.mkdirSync(CODEX_LOG_DIR, { recursive: true });
      child = spawn(bin, ['app-server', '--log-dir', CODEX_LOG_DIR],
        { cwd: os.tmpdir(), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    } catch (_) { resolve({ fail: 'error' }); return; }
    timer = setTimeout(() => done({ fail: 'timeout' }), CODEX_TIMEOUT_MS);
    child.on('error', (e) => done({ fail: e && e.code === 'ENOENT' ? 'not_installed' : 'error' }));
    child.on('close', () => done({ fail: 'error' })); // 応答の前に終わった
    child.stdin.on('error', () => {});                // 先に終わった相手への書き込み（EPIPE）。close 側で扱う
    const send = (o) => child.stdin.write(JSON.stringify(o) + '\n');
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buf += d;
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let m;
        try { m = JSON.parse(line); } catch (_) { continue; }
        if (!m || (m.id !== 1 && m.id !== 2)) continue; // 通知は読み飛ばす
        if (m.error) { done({ fail: 'error', message: String(m.error.message || '') }); return; }
        if (m.id === 1) {
          send({ method: 'initialized' });
          send({ id: 2, method: 'account/rateLimits/read' });
        } else { done({ result: m.result }); return; }
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'claude-statusline', version: '1.0' } } });
  });
}

/**
 * ChatGPT プランの Codex の枠（2026-12-25 追加・codex-cli 0.180.0-alpha.5.1 で実測）。
 *
 * account/rateLimits/read の応答のうち、rateLimits（Codex 本体の枠）だけを使う。
 *   { rateLimits: { planType:"plus",
 *       primary:   { usedPercent:0, windowDurationMins:300,   resetsAt:1798223555 },
 *       secondary: { usedPercent:0, windowDurationMins:10080, resetsAt:1798810355 } }, ... }
 * 値は「使った」割合で、Claude の行と向きが同じ。どちらの枠が 5 時間かは primary / secondary では決めず、
 * windowDurationMins で見分ける（枠が 1 本のプランでも名前を取り違えないため）。
 *
 * ログイン情報（~/.codex/auth.json）はここでは読まない。更新も含めて Codex CLI に任せる。
 *
 * 戻り値の考え方は fetchAntigravity と同じ（失敗時は前回の値を保ち、status と lastAttemptAt だけ進める）。
 */
async function fetchCodex(prev, nowSec) {
  const keep = (status) => {
    if (!prev) return status === 'not_installed' ? null : { plan: null, windows: [], lastSuccessAt: null, lastAttemptAt: nowSec, status };
    return Object.assign({}, prev, { lastAttemptAt: nowSec, status });
  };
  const bin = codexBinary();
  if (!bin) return keep('not_installed');

  const r = await readCodexRateLimits(bin);
  if (r.fail) {
    // 未ログインと API キーでのログインは、どちらも「authentication required」の文言で返る。
    const auth = /auth|log ?in|sign(ed)? ?in|unauthorized|\b401\b/i.test(r.message || '');
    return keep(r.fail === 'error' && auth ? 'not_logged_in' : r.fail);
  }
  const rl = r.result && r.result.rateLimits;
  const windows = [];
  for (const w of [rl && rl.primary, rl && rl.secondary]) {
    if (!w || typeof w.usedPercent !== 'number' || typeof w.windowDurationMins !== 'number') continue;
    windows.push({
      minutes: w.windowDurationMins,
      used: Math.min(100, Math.max(0, w.usedPercent)),
      resetsAt: toEpochSec(w.resetsAt),
    });
  }
  if (!windows.length) return keep('schema');
  windows.sort((a, b) => a.minutes - b.minutes);
  return { plan: cleanPlanName(rl.planType), windows, lastSuccessAt: nowSec, lastAttemptAt: nowSec, status: 'ok' };
}

/**
 * Claude Code の OAuth 資格情報を読む（読むだけ・書かない）。
 *
 * 本体の保存先は「Keychain 優先・失敗したら平文フォールバック」の 2 段構えで、
 * 平文へ退避したときは **Keychain 項目の方を削除する**。Keychain だけを見ていると
 * その環境で永久に「トークン無し」になるため、両方を見る。
 *
 * リフレッシュはしない。本体はリフレッシュトークンをローテートし、ロックと
 * compare-and-swap で保存しているので、こちらが割り込むとログアウトさせうる。
 */
function readOAuth() {
  // Keychain は macOS のみ。他 OS で `security` を叩くと cmd.exe が起動してターミナルが開くだけ。
  if (process.platform === 'darwin') {
    try {
      const raw = execSync(`security find-generic-password -s "${KEYCHAIN_SERVICE}" -w`, {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 4000,
      }).trim();
      const o = JSON.parse(raw).claudeAiOauth;
      if (o && o.accessToken) return o;
    } catch (_) {}
  }
  try {
    const raw = fs.readFileSync(path.join(os.homedir(), '.claude', '.credentials.json'), 'utf8');
    return JSON.parse(raw).claudeAiOauth || null;
  } catch (_) { return null; }
}

// 期限切れ判定（TOKEN_SKEW_SEC の余裕つき）。expiresAt が無ければ期限不明として有効扱い。
function tokenExpired(oauth, nowSec) {
  const expSec = typeof oauth.expiresAt === 'number' ? Math.floor(oauth.expiresAt / 1000) : null;
  return !!expSec && nowSec >= expSec - TOKEN_SKEW_SEC;
}

// ログインの期限（refresh token の期限）を epoch 秒で返す。資格情報に無ければ null。
// 本体のログインは一定の日数で切れ、リフレッシュしても延びない（2026-12-09 実測: 11-10 のログインが
// 約 30 日後に失効。その 6 時間前の書き戻しでも期限は動かなかった）。切れたあとは再ログインしか無いので、
// 期限そのものをキャッシュへ写し、statusline が切れる前から残りを出せるようにする（anthropic.loginExpiresAt）。
function loginExpiry(oauth) {
  return oauth && typeof oauth.refreshTokenExpiresAt === 'number' ? Math.floor(oauth.refreshTokenExpiresAt / 1000) : null;
}

// `claude -p` に使う本体バイナリ。statusline は本体から spawn されるので CLAUDE_CODE_EXECPATH が
// 「いま動いている本体そのもの」を指す。無ければ通常のインストール先、最後は PATH に任せる。
// STATUSLINE_CLAUDE_BIN は上書き用（テストで偽物を差す / 空文字で機能ごと無効化）。
function claudeBinary() {
  if (process.env.STATUSLINE_CLAUDE_BIN !== undefined) return process.env.STATUSLINE_CLAUDE_BIN || null;
  for (const c of [process.env.CLAUDE_CODE_EXECPATH, path.join(os.homedir(), '.local', 'bin', 'claude')]) {
    if (!c) continue;
    try { fs.accessSync(c, fs.constants.X_OK); return c; } catch (_) {}
  }
  return 'claude';
}

/**
 * 書き戻し用の `claude -p` に渡す env。フェッチャが読むのは既定の保存先（readOAuth）なので、
 * 本体にも**同じ保存先**を使わせる。statusline は本体から spawn されるため、本体の env をそのまま
 * 引き継ぐと次の 2 つが保存先をずらす（2026-12-01 実測・本体 2.1.332）。
 *   CLAUDE_CONFIG_DIR       … 本体は設定ディレクトリごとに別の Keychain 項目を使う（項目名の末尾に
 *                             ハッシュが付く）。そこにログインが無ければ「Not logged in」で終わり、
 *                             既定の項目は期限切れのまま残る
 *   CLAUDE_CODE_OAUTH_TOKEN … Keychain のログインより優先される（無効な値を渡すと、Keychain に有効な
 *                             ログインがあっても 401 で終わる）。Keychain 側の更新に頼れなくなる
 */
function refreshEnv() {
  const env = Object.assign({}, process.env);
  delete env.CLAUDE_CONFIG_DIR;
  delete env.CLAUDE_CODE_OAUTH_TOKEN;
  return env;
}

/**
 * Claude Code 本体に Keychain のトークンを書き戻させる。
 *
 * 2026-09-05 実測（本体 2.1.261）: 対話セッションはリフレッシュしたトークンを**メモリに持つだけで
 * Keychain に書き戻さない**。書き戻すのは `claude -p`（起動直後・最初の API 呼び出しより前）と
 * ログインだけ。対話セッションしか動いていない限り Keychain は失効したままで、フェッチャは
 * 「本体が直すのを待つ」だけでは復帰しない（2026-09-04 は 30 時間、09-05 は 1 時間止まった）。
 *
 * 自前でリフレッシュはしない。本体は refresh token をローテートし、ロックと compare-and-swap で
 * 保存している。ここが割り込んで別の refresh token を書くと本体をログアウトさせうる。
 * `claude -p` なら本体自身の手順（ロック・CAS・並走セッションの追従）に乗る。
 *
 * 起動条件: 前回の起動から REFRESH_INTERVAL_SEC 以上。refresh token 自体が切れていれば
 * 本体でも直せない（再ログインが要る）ので起動しない。
 * 戻り値: 今回の記録 { at, result, ms? }。起動しなかったなら null。
 */
function maybeTriggerRefresh(oauth, prev, nowSec) {
  if (prev && prev.at && nowSec - prev.at < REFRESH_INTERVAL_SEC) return null;
  const rec = (result, extra) => Object.assign({ at: nowSec, result }, extra || {});
  const rtExp = loginExpiry(oauth);
  if (rtExp && nowSec >= rtExp) return rec('refresh_token_expired');
  const bin = claudeBinary();
  if (!bin) return rec('disabled');
  // cwd は一時ディレクトリ: プロジェクトの CLAUDE.md / hook を拾わせない。
  // --no-session-persistence でセッションを残さず、--tools '' で 1 往復で終わらせる。
  // --setting-sources project,local: ユーザー設定を読ませない（cwd が一時ディレクトリなので、結果として
  // どの設定ファイルも読まない）。ユーザー設定の env に CLAUDE_CONFIG_DIR があると、子の env から
  // 外しても本体が起動後に入れ直し、別の保存先を見て「Not logged in」で終わる（refreshEnv のコメント）。
  const args = ['-p', 'ok', '--model', 'haiku', '--no-session-persistence', '--disable-slash-commands', '--tools', '',
    '--setting-sources', 'project,local'];
  const t0 = Date.now();
  const r = spawnSync(bin, args, { cwd: os.tmpdir(), env: refreshEnv(), stdio: 'ignore', timeout: REFRESH_TIMEOUT_MS, windowsHide: true });
  const ms = Date.now() - t0;
  if (r.error) {
    if (r.error.code === 'ENOENT') return rec('no_binary', { ms });
    if (r.error.code === 'ETIMEDOUT') return rec('timeout', { ms });
    return rec('error', { ms });
  }
  if (r.status !== 0) return rec(`exit_${r.status}`, { ms });
  return rec('ran', { ms });
}

// ISO8601 文字列 or epoch(秒/ミリ秒・数値でも数値文字列でも) → epoch 秒。
// 1e12 を境にミリ秒とみなす（2001-09-09 以降の秒 epoch は 1e9 台なので衝突しない）。
function toEpochSec(v) {
  if (v == null) return null;
  const n = typeof v === 'number' ? v : (/^\d+$/.test(String(v).trim()) ? Number(v) : NaN);
  if (Number.isFinite(n)) return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}

// profile の plan_display_name（"Ultra" 等）→ キャッシュの planName。statusline がそのまま端末へ
// 出すので、制御文字（ANSI のエスケープを含む）を落とす。文字列でない・空なら null。
function cleanPlanName(v) {
  if (typeof v !== 'string') return null;
  const s = v.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
  return s || null;
}

// Retry-After は「秒数」か「HTTP-date」のどちらかで来る。両方を秒へ寄せる。
function parseRetryAfter(v, nowSec) {
  if (!v) return 0;
  const n = Number(v);
  if (Number.isFinite(n)) return Math.max(0, Math.floor(n));
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, Math.floor(t / 1000) - nowSec) : 0;
}

/**
 * Claude Code 本体と同じ体裁で Anthropic の OAuth API を 1 回叩く。
 * 例外を投げず、必ず { ok, status, retryAfter, json } を返す（呼び出し側で分岐しやすくする）。
 * status 0 は「接続できなかった / タイムアウト」。
 */
async function anthropicGet(pathname, token, nowSec) {
  try {
    const r = await fetch('https://api.anthropic.com' + pathname, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${token}`,
        'anthropic-beta': 'oauth-2025-04-20',
        'anthropic-version': '2023-06-01',
        'User-Agent': `claude-cli/${CLI_VERSION} (external, cli)`,
        'Accept': 'application/json',
      },
      signal: AbortSignal.timeout(8000),
    });
    const retryAfter = parseRetryAfter(r.headers.get('retry-after'), nowSec);
    if (!r.ok) return { ok: false, status: r.status, retryAfter, json: null };
    try { return { ok: true, status: r.status, retryAfter, json: await r.json() }; }
    catch (_) { return { ok: false, status: r.status, retryAfter, json: null }; }
  } catch (_) {
    return { ok: false, status: 0, retryAfter: 0, json: null };
  }
}

async function main() {
  const prev = readCache();
  const nowSec = Math.floor(Date.now() / 1000);

  // 課金元と Antigravity・Codex は Anthropic 側の成否と独立に取る（片方が落ちても他方は出続ける）。
  const [or, rp, nai, ag, cx] = await Promise.all([
    fetchOpenRouter(), fetchRunPod(), fetchNovelAI(),
    fetchAntigravity(prev && prev.antigravity, nowSec),
    fetchCodex(prev && prev.codex, nowSec),
  ]);

  // Anthropic の結果を載せる土台。前回値を引き継いだうえで残額だけ今回値で上書きする。
  // 今回取れなければ前回値を残す（残額は緩やかにしか動かないため、欠落より鮮度落ちを選ぶ）。
  // antigravity と codex は失敗時も前回値を中に保った状態が返るので、そのまま入れる。
  const base = Object.assign({}, prev || {}, {
    openrouter: or || (prev && prev.openrouter) || null,
    runpod: rp || (prev && prev.runpod) || null,
    novelai: nai || (prev && prev.novelai) || null,
    antigravity: ag,
    codex: cx,
  });

  // ---- Anthropic 側だけが持つ取得スケジュール ----
  //
  // ここだけ独自に「次に叩いてよい時刻」を持つ。理由は 2 つある。
  //   ① access token が期限切れの間は 100% 失敗する。ローカルで判るのだから 1 回も叩かない
  //   ② GET /api/oauth/usage の 429 は **認証より前** に返る（期限切れトークンでも 401 ではなく
  //      429 が返り、retry-after ≒ 3549 が付く）。叩き続けると窓が延び続け、トークンが直っても
  //      復帰できない
  //
  // 2026-09-05、この 2 つが重なって 30 時間ぶん Fable の％とプラン種別が凍結した。しかも
  // bail 経路が残額だけ書き戻すのでキャッシュの mtime は 5 分ごとに新しくなり、statusline からは
  // 「新鮮なキャッシュ」に見えていた。**古いことが判る状態で止まる**のがここの責務。
  const sched = (prev && prev.anthropic) || {};
  // `claude -p` を最後に起動した記録。成功・失敗どちらの経路でも引き継ぐ（間隔判定と診断用）。
  let refresh = sched.refresh || null;
  // ログインの期限（epoch 秒）。資格情報を読んだあとに決まり、成功・失敗どちらの経路でも書く。
  let loginExpiresAt = null;
  const finish = (anthropic) => { writeCache(Object.assign(base, { anthropic })); writeShare(base); unlock(); };
  // 失敗・見送り時: 最後に成功した時刻は保ったまま、状態だけ更新して終わる。
  const halt = (status, cooldownUntil, failures) => finish({
    lastSuccessAt: sched.lastSuccessAt || null,
    lastAttemptAt: nowSec,
    status,
    cooldownUntil: cooldownUntil || null,
    failures: failures == null ? (sched.failures || 0) : failures,
    refresh,
    loginExpiresAt,
  });

  // ① クールダウン中はネットワークへ出ない
  if (sched.cooldownUntil && nowSec < sched.cooldownUntil) {
    finish(Object.assign({}, sched, { lastAttemptAt: nowSec }));
    return;
  }

  let oauth = readOAuth();
  loginExpiresAt = loginExpiry(oauth);
  if (!oauth || !oauth.accessToken) { halt('no_token', nowSec + 300, 0); return; }

  // ② 期限切れトークンでは叩かない（判定はローカルで無料なので cooldown も置かない）。
  //    ただし待つだけでは復帰しない。本体の対話セッションは Keychain に書き戻さないため、
  //    `claude -p` を 1 回起動して書き戻させ、同じ実行内で Keychain を読み直す（maybeTriggerRefresh）。
  if (tokenExpired(oauth, nowSec)) {
    const r = maybeTriggerRefresh(oauth, refresh, nowSec);
    if (r) {
      refresh = r;
      if (r.result === 'ran') {
        oauth = readOAuth() || oauth;
        loginExpiresAt = loginExpiry(oauth);
        r.result = tokenExpired(oauth, nowSec) ? 'still_expired' : 'refreshed';
      }
    }
    if (tokenExpired(oauth, nowSec)) { halt('token_expired', null, sched.failures || 0); return; }
  }

  // ③ 使用量。取得した時刻は、聞く直前のものを残す。始めからここまでに、Antigravity などの取得で数十秒かかることがあり、
  //    statusline は、この時刻と stdin の値が届いた時刻を比べて新しいほうを出すため（2026-12-27）。
  const askedAt = Math.floor(Date.now() / 1000);
  const usage = await anthropicGet('/api/oauth/usage', oauth.accessToken, nowSec);
  if (!usage.ok) {
    const failures = (sched.failures || 0) + 1;
    let cooldown;
    if (usage.status === 429) cooldown = nowSec + Math.max(usage.retryAfter, BACKOFF_BASE_SEC);
    else if (usage.status === 401 || usage.status === 403) cooldown = nowSec + 300;
    else cooldown = nowSec + Math.min(BACKOFF_BASE_SEC * Math.pow(2, failures - 1), BACKOFF_MAX_SEC);
    halt(usage.status ? `http_${usage.status}` : 'network', cooldown, failures);
    return;
  }
  const data = usage.json || {};

  // ④ プラン種別。**OAuth トークン内の rateLimitTier は使わない。**
  //    2026-09-05 実測: 上位プラン（当時の Max 20x・現 Ultra）へ変更したあと、トークンをリフレッシュしても
  //    claudeAiOauth.rateLimitTier は default_claude_max_5x のままで、~/.claude.json の
  //    organizationRateLimitTier も同じ古い値を写していた（再ログインで初めて両方 max_20x になる）。
  //    リフレッシュ前の時点で現況を返せたのは profile だけ。
  //    プラン変更は稀なので PROFILE_TTL_SEC（既定 1 時間）に 1 回しか叩かない。
  //    表示名は同じ応答の plan_display_name を planName に写す。2026-10-30 の改称（Max 5x → Max、
  //    Max 20x → Ultra）では rate_limit_tier は変わらず名前だけが変わったので、名前は先方が返すものを
  //    使う。tier は他のツールが識別子として読むので、名前に置き換えず別の項目にする。
  //    planName のキーが無い（この版より前の）キャッシュは、TTL を待たずに 1 回だけ取り直す。
  let tier = (prev && prev.tier) || null;
  let tierSource = (prev && prev.tierSource) || null;
  let tierFetchedAt = (prev && prev.tierFetchedAt) || null;
  let planName = prev ? prev.planName : undefined;
  if (tierSource !== 'profile' || !tierFetchedAt || nowSec - tierFetchedAt >= PROFILE_TTL_SEC || planName === undefined) {
    const prof = await anthropicGet('/api/oauth/profile', oauth.accessToken, nowSec);
    const org = prof.ok && prof.json && prof.json.organization;
    const t = org && org.rate_limit_tier;
    if (typeof t === 'string' && t) {
      tier = t; tierSource = 'profile'; tierFetchedAt = nowSec;
      planName = cleanPlanName(org.plan_display_name);
    }
  }
  // profile が一度も取れていない時だけ、トークン側の値で穴を埋める（古い可能性がある値）。
  if (!tier && oauth.rateLimitTier) { tier = oauth.rateLimitTier; tierSource = 'oauth'; tierFetchedAt = nowSec; }

  // limits[] を正規化。将来モデル枠が増えても scoped に自動追加される。
  const out = Object.assign(base, {
    fetchedAt: askedAt,
    tier,
    tierSource,
    tierFetchedAt,
    // 表示名。null は「profile は取れたが表示名が無かった」（statusline は tier から名前を作る）。
    // undefined のまま（profile がまだ取れていない）ならキーごと書かれず、次の実行で取り直す。
    planName,
    subscriptionType: oauth.subscriptionType || null,
    session: null,
    weekly_all: null,
    scoped: [],
    overage: null,
    anthropic: { lastSuccessAt: askedAt, lastAttemptAt: askedAt, status: 'ok', cooldownUntil: null, failures: 0, refresh, loginExpiresAt },
  });
  const limits = Array.isArray(data.limits) ? data.limits : [];
  let parsed = 0;
  for (const l of limits) {
    if (!l || typeof l.percent !== 'number') continue;
    const entry = { percent: l.percent, resets_at: toEpochSec(l.resets_at), is_active: !!l.is_active };
    parsed++;
    if (l.kind === 'session') out.session = entry;
    else if (l.kind === 'weekly_all') out.weekly_all = entry;
    else if (l.kind === 'weekly_scoped') {
      const name = l.scope && l.scope.model && l.scope.model.display_name;
      if (name) out.scoped.push(Object.assign({ name }, entry));
    }
  }
  // 200 なのに 1 件も読めない ＝ 先方のスキーマが変わった可能性。ここで前回値を捨てると
  // Fable の枠が「元から無い」のと見分けが付かなくなる。前回値を残し、成功時刻は進めない
  // （statusline 側が古さとして出す）。README の「壊れても fail-open」はこの意味。
  // ただし前回も空だったなら「元から枠が無いアカウント」なので騒がない。
  const hadData = !!(prev && ((prev.scoped && prev.scoped.length) || prev.session || prev.weekly_all));
  if (!parsed && hadData) {
    out.session = (prev && prev.session) || null;
    out.weekly_all = (prev && prev.weekly_all) || null;
    out.scoped = (prev && prev.scoped) || [];
    out.fetchedAt = (prev && prev.fetchedAt) || null;
    out.anthropic = {
      lastSuccessAt: sched.lastSuccessAt || null,
      lastAttemptAt: nowSec,
      status: 'schema',
      cooldownUntil: nowSec + 300,
      failures: (sched.failures || 0) + 1,
      refresh,
      loginExpiresAt,
    };
  }
  if (data.extra_usage && data.extra_usage.is_enabled) {
    const u = data.extra_usage.utilization;
    out.overage = { enabled: true, percent: typeof u === 'number' ? u : null };
  }

  writeCache(out);
  writeShare(out);
  unlock();
}

// ---- 自分の更新（任意・2026-12-27）----
// STATUSLINE_SELF_UPDATE=1 のときだけ、この clone の main を origin/main まで早送りする。何台もの機械で使っていると、
// 1 台で直しても、ほかの機械は手で `git pull` するまで古い表示のまま残るため。
// ただ早送りできるときにしか動かない。ほかのブランチにいる・手元に変更がある・枝分かれしている・通信できない・
// 新しい版が動かない、のどれでも何もせず、次の取得のときにまた試す。結果は SELF_STATUS に残す。
// 値をキャッシュに書いてロックを放したあとに動かすので、時間がかかっても表示には響かない。
const SELF_STATUS = path.join(os.homedir(), '.claude', 'statusline-self-update.json');
// 試して動かなかった版を、もう一度試すまでの時間（秒）。取得のたびに試すと、止まらない版のプロセスが溜まっていく。
// 二度と試さないことにすると、機械が重かっただけのときも、その版に進めなくなる。
const SELF_RETRY_SEC = 6 * 3600;
function selfUpdate() {
  if (process.env.STATUSLINE_SELF_UPDATE !== '1') return;
  const cwd = path.dirname(fs.realpathSync(__filename));
  if (!fs.existsSync(path.join(cwd, '.git'))) return; // clone ではなく、ファイルだけを置いた場所
  const env = Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0' });
  const run = (cmd, args, more) => execFileSync(cmd, args, {
    cwd, env: Object.assign({}, env, more), encoding: 'utf8', timeout: 30000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  const git = (...args) => run('git', args);
  const now = Math.floor(Date.now() / 1000);
  const firstLine = (e) => String(e && e.message).split('\n')[0];
  // 試して動かなかった版（{version, at, why}）。通信の失敗など、ほかの理由で終わった回にも書き継ぐ。消すと、同じ版をすぐにまた試す。
  let rejected, status, tmp;
  try { ({ rejected } = JSON.parse(fs.readFileSync(SELF_STATUS, 'utf8'))); } catch (_) {}
  try {
    // git のフックの中などで始まったセッションでは、GIT_DIR などが別の repo を指している。残すとそちらを動かしてしまう。
    for (const k of git('rev-parse', '--local-env-vars').split(/\s+/)) delete env[k];
    // dotfiles などの repo の直下にファイルを置いた場合も、.git は同じフォルダにある。その repo は動かさない。
    // `git config` は URL が複数あると最後のものを返す。git fetch が使うのは最初のもので、get-url はそれを返す。
    if (!/[/\\:]claude-statusline(\.git)?\/?$/.test(git('remote', 'get-url', 'origin'))) throw new Error('origin が claude-statusline ではない');
    const ready = () => {
      if (git('symbolic-ref', '--short', 'HEAD') !== 'main') throw new Error('main にいない');
      if (git('status', '--porcelain', '--untracked-files=no')) throw new Error('手元に変更がある');
    };
    ready();
    git('fetch', '--quiet', 'origin', '+refs/heads/main:refs/remotes/origin/main');
    const next = git('rev-parse', 'refs/remotes/origin/main');
    if (next === git('rev-parse', 'HEAD')) { status = '最新'; return; }
    git('merge-base', '--is-ancestor', 'HEAD', next);
    if (rejected && rejected.version === next && now - rejected.at < SELF_RETRY_SEC) throw new Error(rejected.why);
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-statusline-new-'));
    const index = { GIT_INDEX_FILE: path.join(tmp, 'index') }; // 本物の index に触れずに、新しい版を書き出す
    run('git', ['read-tree', next], index);
    run('git', ['checkout-index', '-a', `--prefix=${tmp}/new/`], index);
    try {
      tryOut(path.join(tmp, 'new'), path.join(tmp, 'home1'), false);
      tryOut(path.join(tmp, 'new'), path.join(tmp, 'home2'), true);
    } catch (e) {
      rejected = { version: next, at: now, why: firstLine(e) };
      throw e;
    }
    rejected = undefined;
    ready(); // 取得と試しの間に、ブランチを替えたり編集を始めたりしているかもしれない
    // --no-overwrite-ignore: 無視対象のファイル（CLAUDE.local.md など）を上流が追跡し始めたとき、git は既定では黙って上書きする
    git('merge', '--quiet', '--ff-only', '--no-overwrite-ignore', next);
    status = '更新した';
  } catch (e) {
    status = firstLine(e);
  } finally {
    try { if (tmp) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch (_) {}
    try { fs.writeFileSync(SELF_STATUS, JSON.stringify({ status, at: now, rejected })); } catch (_) {}
  }
}

// 新しい版を取り込む前に、写しを動かしてみる。動かなければ例外にする。
// 起動で落ちる版が入ると、どの機械でも表示が消え、直した版を取りに行くこのファイルも動かないので、自分では戻れないため。
// 見るのは、渡したモデル名を描くことと、描画が起動したフェッチャがキャッシュを書き直すことだけ（守る約束は DEVELOPMENT.md）。
// 「何か出る」だけでは足りない。描画は例外を握りつぶして、フォルダ名だけの行を出すため。
// キャッシュの無い HOME と、この機械のキャッシュの写しを置いた HOME（cached）で 1 回ずつ動かす。前者だけだと、
// Codex が null の機械でだけ落ちる版などが通り、後者だけだと、キャッシュが無いと取得を始めない版が通る。
// どちらも一時の HOME で、鍵もログインも渡さないので、通信はせず、本物のキャッシュにも触れない。
function tryOut(dir, home, cached) {
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  const input = JSON.stringify({ session_id: 'tryout', model: { display_name: 'tryout' }, context_window: { used_percentage: 1 },
    rate_limits: { seven_day: { used_percentage: 1, resets_at: 1 } } });
  const opts = {
    cwd: home, input, encoding: 'utf8', timeout: 30000, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
      STATUSLINE_LOGOS: 'off', STATUSLINE_KEYCHAIN_SERVICE: 'none', STATUSLINE_SELF_UPDATE: '1',
      STATUSLINE_CLAUDE_BIN: '', STATUSLINE_AGY_BIN: '', STATUSLINE_CODEX_BIN: '',
    },
  };
  const cache = path.join(home, '.claude', path.basename(CACHE));
  if (cached && fs.existsSync(CACHE)) { fs.copyFileSync(CACHE, cache); fs.utimesSync(cache, 1, 1); } // 1970 年 = 期限切れ。書き直されたことも時刻で分かる
  const written = () => { try { return fs.statSync(cache).mtimeMs > 1000; } catch (_) { return false; } };
  for (const f of fs.readdirSync(dir)) if (f.endsWith('.cjs')) execFileSync(process.execPath, ['--check', path.join(dir, f)], opts);
  const out = execFileSync(process.execPath, [path.join(dir, 'statusline.cjs')], opts);
  if (!out.replace(/\x1b\[[0-9;]*m/g, '').includes('tryout')) throw new Error('新しい版が描けない');
  for (let i = 0; i < 100 && !written(); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  if (!written()) throw new Error('新しい版がキャッシュを書かない');
}

main().catch(() => unlock()).then(sweepSeen).then(selfUpdate);
