#!/usr/bin/env node
'use strict';
/**
 * login-renew.cjs — Claude Code のログインを、承認 1 回で更新する（macOS）
 *
 * ログインは約 30 日で必ず切れ、使っても延びない。更新にはブラウザでの承認が要り、そこは本人の操作のまま残す。
 * これが引き受けるのは承認の前後だけ:
 *
 *   check          launchd から定期的に呼ぶ。終わりが近い機械があり、本人が画面の前にいるときだけ「更新しますか」と出す
 *   renew <名前>   今すぐ承認ページを開く
 *   status         機械ごとの終わりを出す
 *   install        check を launchd に登録する（uninstall で外す）
 *
 * ssh の先の Mac のログインも、この Mac のブラウザで承認できる。承認の結果は http://localhost:<番号>/callback へ
 * 返る決まりなので、その番号だけを ssh でつなぎ、待っている claude へ届ける。資格情報は機械の間を通らない
 * （承認の結果は 1 回きりの符号で、それを鍵に替えて保存するのは対象の機械の claude）。
 *
 * 対象は ~/.claude/login-renew/config.json に書く:
 *   { "targets": [ { "name": "この Mac" }, { "name": "mini", "ssh": "<ssh の接続先>" } ] }
 */
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');

const DIR = path.join(os.homedir(), '.claude', 'login-renew');
const CONFIG = path.join(DIR, 'config.json');
const STATE = path.join(DIR, 'state.json');
const LOG = path.join(DIR, 'log.jsonl');
const LABEL = 'local.claude-login-renew';
const DAY = 86400;
// 本体は終わりを「3 日の幅」で示し、早いほうより前にログインし直すよう案内している
// （`claude auth status --text` の `Sign-in ends: between A and B`。資格情報にあるのは B だけ）。
const EARLY = 3 * DAY;
const WARN = 5 * DAY; // 早いほうの終わりの何秒前から知らせるか
const now = () => Math.floor(Date.now() / 1000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const md = (sec) => new Date(sec * 1000).toLocaleDateString('ja-JP', { month: 'numeric', day: 'numeric' });

const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return d; } };
function writeState(s) {
  fs.writeFileSync(`${STATE}.tmp`, JSON.stringify(s, null, 1));
  fs.renameSync(`${STATE}.tmp`, STATE);
}
// 控えるのは段階・所要時間・結果だけ。URL・アカウント・トークンは書かない。
const runId = crypto.randomBytes(3).toString('hex');
function log(target, phase, startedAt, result) {
  const line = { at: new Date().toISOString(), id: runId, target, phase, ms: Date.now() - startedAt, result };
  try {
    if (fs.existsSync(LOG) && fs.statSync(LOG).size > 200000) fs.renameSync(LOG, `${LOG}.1`);
    fs.appendFileSync(LOG, `${JSON.stringify(line)}\n`);
  } catch (_) {}
  if (process.stdout.isTTY) console.log(`${target} ${phase}: ${result}`);
}

function run(file, args, { input, timeout = 20 } = {}) {
  return new Promise((resolve) => {
    const c = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => c.kill('SIGKILL'), timeout * 1000);
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    c.stdin.on('error', () => {});
    c.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, out, err: e.message }); });
    c.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err: err.trim() }); });
    c.stdin.end(input || '');
  });
}

// 対象の Mac でコマンドを 1 行動かす。ssh の設定で接続を使い回していても、これは専用の接続にする。
const SSH = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=15', '-o', 'ControlMaster=no', '-o', 'ControlPath=none'];
const on = (t, line, opt) => (t.ssh ? run('ssh', [...SSH, t.ssh, line], opt) : run('/bin/bash', ['-c', line], opt));

// 対象の Mac に job.sh を送り、画面側で動かす。fn には「ファイルができるのを待って読む」関数を渡す。
async function withJob(t, what, fn) {
  const made = await on(t, `d=$(mktemp -d /tmp/claude-login.XXXXXX) && cat > "$d/job.sh" && echo "$d" && /bin/bash "$d/job.sh" start "$d" ${what}`, {
    input: fs.readFileSync(path.join(__dirname, 'job.sh')),
  });
  const [dir] = /^\/tmp\/claude-login\.\w+$/m.exec(made.out) || [];
  if (!dir) throw new Error(`${t.name} につながりません`);
  const job = (args, opt) => on(t, `/bin/bash ${dir}/job.sh ${args}`, opt);
  try {
    if (made.code !== 0) throw new Error(`${t.name} の画面側で動かせません（画面にログインしていない可能性があります）`);
    return await fn(async (file, sec) => {
      const r = await job(`wait ${dir} ${file} ${sec}`, { timeout: sec + 15 });
      if (r.code > 1) throw new Error(`${t.name} とのつながりが切れました`);
      return r.code === 0 ? r.out : null;
    });
  } finally {
    await job(`stop ${dir}`);
  }
}

// auth status の JSON から要る分だけを取り出す。アカウントは、前後で同じかを比べる印にする。
function parseStatus(text) {
  let j = null;
  try { j = JSON.parse(text); } catch (_) {}
  if (!j) throw new Error('claude auth status を読めません');
  const loggedIn = !!(j.loggedIn && j.storedClaudeAiLogin !== false);
  const end = Math.floor(Date.parse(j.loginExpiresAt) / 1000) || null;
  if (loggedIn && !end) throw new Error('ログインの終わりの日が分かりません（Claude Code を 2.1.318 以降にしてください）');
  return {
    loggedIn,
    end,
    who: j.email || j.orgId ? crypto.createHash('sha256').update(`${j.email}|${j.orgId}`).digest('hex').slice(0, 12) : null,
  };
}

async function readStatus(t) {
  return withJob(t, 'status', async (wait) => {
    if (!(await wait('done', 40))) throw new Error('claude auth status が終わりません');
    return parseStatus(await wait('before', 1));
  });
}

const PAGES = ['https://claude.ai/oauth/authorize', 'https://claude.com/cai/oauth/authorize'];
// 開いてよい承認ページか。対象の機械から届いた文字列をブラウザへ渡すので、行き先と戻り先を確かめる。
// 渡すのは解釈し直した URL のほう（元の文字列のままだと、ブラウザが別の行き先と読むことがある）。
function approvalPage(text) {
  try {
    const u = new URL(text);
    const back = new URL(u.searchParams.get('redirect_uri'));
    const port = Number(back.port);
    if (PAGES.includes(u.origin + u.pathname) && back.protocol === 'http:' && back.hostname === 'localhost'
      && back.pathname === '/callback' && port >= 1024) {
      return { href: u.href, port };
    }
  } catch (_) {}
  throw new Error('承認ページの URL が想定と違うので開きません');
}

function connects(port) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    s.on('connect', () => { s.destroy(); resolve(true); });
    s.on('error', () => resolve(false));
  });
}

async function openTunnel(host, port) {
  // 同じ番号をほかが使っていると、承認の結果がそちらへ届く。ssh も失敗するが、下の確認はつながったと読み違える
  if (await connects(port)) throw new Error('承認の結果を受け取る番号が、この Mac で使われています');
  // -N でなく cat を動かす。こちらが急に落ちても、標準入力が閉じて cat が終わり、通り道も閉じる
  const c = spawn('ssh', [...SSH, '-o', 'ExitOnForwardFailure=yes', '-L', `127.0.0.1:${port}:127.0.0.1:${port}`,
    '-L', `[::1]:${port}:127.0.0.1:${port}`, host, 'cat'], { stdio: ['pipe', 'ignore', 'ignore'] });
  let gone = false;
  c.on('exit', () => { gone = true; });
  c.on('error', () => { gone = true; });
  for (let i = 0; i < 40 && !gone; i++) {
    if (await connects(port)) return c;
    await sleep(250);
  }
  c.kill();
  throw new Error('承認の結果を受け取る通り道を作れません');
}

async function renew(t) {
  const startedAt = Date.now();
  let tunnel;
  try {
    return await withJob(t, 'login', async (wait) => {
      const url = await wait('url', 40);
      if (!url) throw new Error('承認ページの URL が届きません');
      const before = parseStatus(await wait('before', 1));
      const page = approvalPage(url);
      if (t.ssh) tunnel = await openTunnel(t.ssh, page.port);
      const opened = await run('open', [page.href]);
      if (opened.code !== 0) throw new Error('ブラウザを開けません');
      log(t.name, '承認ページ', startedAt, '開いた');
      if (!(await wait('done', 900))) throw new Error('15 分以内に承認されませんでした');
      const after = parseStatus(await wait('after', 1));
      // 長さはログインのたびに 2 日ほど違うので、続けて更新すると前より早い終わりになることもある。変わったかで見る
      if (!after.loggedIn || after.end === before.end) throw new Error('承認が完了しませんでした');
      log(t.name, '更新', startedAt, `ok 終わり ${new Date(after.end * 1000).toISOString()}`);
      return { ...after, otherAccount: !!(before.who && before.who !== after.who) };
    });
  } catch (e) {
    log(t.name, '更新', startedAt, `失敗: ${e.message}`);
    throw e;
  } finally {
    if (tunnel) tunnel.kill();
  }
}

// 画面に出す。文は引数で渡す（AppleScript の文字列に混ぜると、記号で壊れる）。
// 2 択には既定のボタンを付けない。ほかの窓で入力している最中に出ても、Enter で押してしまわないように。
async function dialog(text, buttons, giveUp) {
  const list = buttons.map((b) => `"${b}"`).join(', ');
  const r = await run('osascript', ['-e', 'on run a', '-e',
    `display dialog (item 1 of a) with title "Claude のログイン" buttons {${list}}${buttons.length === 1 ? ' default button 1' : ''} giving up after ${giveUp}`,
    '-e', 'end run', text], { timeout: giveUp + 30 });
  const m = /button returned:(.*), gave up:(true|false)/.exec(r.out);
  return m && m[2] === 'false' ? m[1].normalize() : null;
}

// 本人が画面の前にいるか。席を外している間に出しても、気付かないまま時間切れになる。
function present() {
  try {
    if (execFileSync('/usr/bin/stat', ['-f', '%Su', '/dev/console'], { encoding: 'utf8' }).trim() !== os.userInfo().username) return false;
    const m = /"HIDIdleTime" = (\d+)/.exec(execFileSync('ioreg', ['-c', 'IOHIDSystem', '-r', '-d', '1'], { encoding: 'utf8' }));
    return !!m && Number(m[1]) / 1e9 < 180;
  } catch (_) { return false; }
}

const OPEN = '承認ページを開く';
async function renewAndTell(t, s) {
  try {
    const r = await renew(t);
    Object.assign(s, { end: r.end, loggedIn: true, readAt: now(), snoozeUntil: 0 });
    await dialog(r.otherAccount
      ? `${t.name} のログインを更新しましたが、前とは違うアカウントです。意図したものか確かめてください。`
      : `${t.name} のログインを更新しました。次は ${md(r.end - EARLY - WARN)} ごろにお知らせします。`, ['OK'], r.otherAccount ? 3600 : 20);
    return true;
  } catch (e) {
    s.snoozeUntil = now() + 3600;
    await dialog(`${t.name} のログインを更新できませんでした。\n${e.message}。\n\n終わりが近ければ、1 時間後にもう一度お知らせします。`, ['OK'], 600);
    return false;
  }
}

async function check(targets, state) {
  for (const t of targets) {
    const s = state[t.name] = state[t.name] || {};
    const near = () => !s.loggedIn || now() >= s.end - EARLY - WARN;
    if (now() < (s.snoozeUntil || 0)) continue;
    // ふだんは 1 日 1 回だけ読む。近づいたら（またはログアウトしていたら）、知らせる直前に読み直す。
    // 別の手段でログインし直されていれば、そこで気付いて何も出さない。
    if (s.readAt && now() - s.readAt < DAY && !(near() && present())) continue;
    const startedAt = Date.now();
    try {
      const r = await readStatus(t);
      Object.assign(s, { end: r.end, loggedIn: r.loggedIn, readAt: now() });
      log(t.name, '確認', startedAt, r.loggedIn ? `終わり ${new Date(r.end * 1000).toISOString()}` : 'ログアウト中');
    } catch (e) {
      s.snoozeUntil = now() + 3600; // 電源が入っていないなど。1 時間おいて試す
      log(t.name, '確認', startedAt, `失敗: ${e.message}`);
    }
    writeState(state);
    if (now() < (s.snoozeUntil || 0) || !near() || !present()) continue;
    const how = !s.loggedIn || now() >= s.end ? '切れています'
      : now() >= s.end - EARLY ? 'いつ切れてもおかしくない時期に入りました'
        : `早ければ ${md(s.end - EARLY)} に切れます`;
    const text = `${t.name} の Claude のログインは、${how}。\n\n「${OPEN}」を押すと、数秒でブラウザに Claude のページが開きます。そこで承認すると、約 30 日先まで使えます。`;
    const a = await dialog(text, ['あとで', OPEN], 900);
    if (a === OPEN) await renewAndTell(t, s);
    else s.snoozeUntil = now() + (a ? DAY / 2 : 7200); // 時間切れ（気付かなかった）なら早めに出し直す
    writeState(state);
  }
}

function plistPath() { return path.join(os.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`); }
async function install() {
  // Homebrew の node は実体の場所に版が入り、更新すると消える。版の入らない入り口のほうを登録する。
  const node = ['/opt/homebrew/bin/node', '/usr/local/bin/node'].find((p) => fs.existsSync(p)) || process.execPath;
  const x = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  fs.mkdirSync(path.dirname(plistPath()), { recursive: true });
  fs.writeFileSync(plistPath(), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array><string>${x(node)}</string><string>${x(__filename)}</string><string>check</string></array>
  <key>StartInterval</key><integer>900</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardErrorPath</key><string>${x(path.join(DIR, 'launchd.err'))}</string>
</dict></plist>
`);
  uninstall(true);
  // 前の登録が消えきるまで（確認の窓を出している最中など）は断られるので、間をおいて繰り返す
  for (let i = 0; ; i++) {
    const r = await run('launchctl', ['bootstrap', `gui/${process.getuid()}`, plistPath()]);
    if (r.code === 0) break;
    if (i === 20) throw new Error(`launchd に登録できません: ${r.err}`);
    await sleep(500);
  }
  console.log(`登録しました: ${plistPath()}`);
}
function uninstall(keep) {
  try { execFileSync('launchctl', ['bootout', `gui/${process.getuid()}/${LABEL}`], { stdio: 'ignore' }); } catch (_) {}
  if (!keep) { fs.rmSync(plistPath(), { force: true }); console.log('外しました'); }
}

async function main() {
  const [cmd, name] = process.argv.slice(2);
  if (cmd === 'uninstall') return uninstall();
  const { targets = [] } = readJson(CONFIG, {});
  if (!targets.length) throw new Error(`対象を読めません: ${CONFIG}`);
  if (cmd === 'install') return install();
  const state = readJson(STATE, {});
  if (cmd === 'check') return check(targets, state);
  if (cmd === 'status') {
    for (const t of targets) {
      try {
        const r = await readStatus(t);
        console.log(`${t.name}: ${r.loggedIn ? `${md(r.end - EARLY)}〜${md(r.end)} の間に切れます` : 'ログアウト中'}`);
      } catch (e) { console.log(`${t.name}: ${e.message}`); }
    }
    return undefined;
  }
  const t = targets.find((q) => q.name === name);
  if (cmd !== 'renew' || !t) throw new Error(`使い方: login-renew.cjs check | status | install | uninstall | renew <${targets.map((q) => q.name).join(' | ')}>`);
  const s = state[t.name] = state[t.name] || {};
  const ok = await renewAndTell(t, s);
  writeState(state);
  process.exitCode = ok ? 0 : 1;
  return undefined;
}

main().catch((e) => { console.error(e.message); process.exitCode = 1; });
