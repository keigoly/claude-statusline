#!/usr/bin/env python3
"""login-renew の試験。`python3 -I test.py` で動かす（20 秒ほど）。後ろに言葉を付けると、名前にそれを含むものだけ。

claude・launchctl・osascript・open・ioreg・ssh を偽物に差し替え、HOME も一時フォルダへ向けるので、
本物のログイン・画面・LaunchAgent には触れない。ssh の先とのやりとり（通り道）だけは実機で確かめる（DEVELOPMENT.md）。
"""
import concurrent.futures
import glob
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
TMP = tempfile.mkdtemp()
BIN = f'{TMP}/bin'
DAY = 86400

FAKES = {
    # 状態は $HOME/login.json。本物と同じく BROWSER へ URL を渡し、localhost で承認の結果を待つ
    'claude': r'''#!/usr/bin/env node
const fs = require('fs'), http = require('http'), { execFileSync } = require('child_process');
const H = process.env.HOME, F = H + '/login.json', a = process.argv.slice(2).join(' '), has = (f) => fs.existsSync(H + '/' + f);
const read = () => JSON.parse(fs.readFileSync(F, 'utf8'));
fs.appendFileSync(H + '/calls.log', a + ' token=' + (process.env.CLAUDE_CODE_OAUTH_TOKEN ? 'yes' : 'no') + '\n');
if (/auth status$/.test(a)) { if (has('garbage')) process.exit(1); console.log(JSON.stringify(read())); process.exit(0); }
const s = http.createServer((q, r) => {
  if (new URL(q.url, 'http://x').searchParams.get('state') !== 'GOOD') { r.statusCode = 400; r.end(); setTimeout(() => process.exit(1), 50); return; }
  const j = { ...read(), loggedIn: true, storedClaudeAiLogin: true, loginExpiresAt: new Date(Date.now() + 30 * 864e5).toISOString() };
  if (has('other')) j.email = 'b@x';
  fs.writeFileSync(F, JSON.stringify(j)); r.end('ok'); setTimeout(() => process.exit(0), 50);
});
s.listen(0, '127.0.0.1', () => {
  const p = s.address().port, back = encodeURIComponent('http://localhost:' + p + '/callback');
  const url = has('url') ? fs.readFileSync(H + '/url', 'utf8').replace('BACK', back).replace('PORT', p) : 'https://claude.com/cai/oauth/authorize?redirect_uri=' + back + '&state=GOOD';
  execFileSync(process.env.BROWSER, [url]);
});
''',
    # 仕事を裏で動かし、bootout で組ごと止める（止めた仕事の控えは空にする）。job.sh は launchd と同じ乏しい PATH で動かす。
    # check のほうは、本物の osascript や open を呼ばないように、偽物の並んだ PATH のまま
    'launchctl': r'''#!/bin/bash
J="$HOME/jobs"; mkdir -p "$J"
case "$1" in
  bootstrap)
    [ -e "$HOME/nogui" ] && exit 5
    [ -s "$HOME/busy" ] && { sed -i '' 1d "$HOME/busy"; exit 5; }
    echo start >> "$J/count"; L=$(plutil -extract Label raw "$3"); A=(); i=0
    while v=$(plutil -extract ProgramArguments.$i raw "$3" 2> /dev/null); do A+=("$v"); i=$((i + 1)); done
    python3 -I -c 'import os, subprocess, sys
n = subprocess.DEVNULL
e = os.environ | ({"PATH": "/usr/bin:/bin:/usr/sbin:/sbin"} if "job.sh" in sys.argv[3] else {})
open(sys.argv[1], "w").write(str(subprocess.Popen(sys.argv[2:], start_new_session=True, stdin=n, stdout=n, stderr=n, env=e).pid))' "$J/$L" "${A[@]}" ;;
  bootout) L=${2##*/}; [ -s "$J/$L" ] && { P=$(cat "$J/$L"); : > "$J/$L"; kill -TERM -- "-$P" 2> /dev/null; } ;;
esac
''',
    # 出した文を控え、answers の先頭の行を答える（無ければ OK）
    'osascript': r'''#!/bin/bash
printf '%s\n---\n' "${@: -1}" >> "$HOME/dialogs.log"
A=$(head -1 "$HOME/answers" 2> /dev/null); [ -e "$HOME/answers" ] && sed -i '' 1d "$HOME/answers"
[ "$A" = 時間切れ ] && echo 'button returned:, gave up:true' || echo "button returned:${A:-OK}, gave up:false"
''',
    # ブラウザと、承認する人の代わり
    'open': r'''#!/bin/bash
printf '%s\n' "$1" >> "$HOME/opened.log"
P=$(printf %s "$1" | grep -oE 'localhost%3A[0-9]+' | grep -oE '[0-9]+$'); S=GOOD; [ -e "$HOME/denied" ] && S=BAD
(sleep 0.3; curl -s "http://localhost:$P/callback?code=x&state=$S") > /dev/null 2>&1 &
''',
    'ioreg': '#!/bin/bash\necho "\\"HIDIdleTime\\" = $(cat "$HOME/idle" 2> /dev/null || echo 1000000000)"\n',
    'ssh': '#!/bin/bash\nexit 255\n',
}


class Case:
    """1 件ぶんの HOME。end は、いまのログインの終わり（遅いほう）までの秒数。"""

    def __init__(self, end=20 * DAY, **login):
        self.home = tempfile.mkdtemp(dir=TMP)
        os.makedirs(f'{self.home}/.local/bin')
        os.makedirs(f'{self.home}/.claude/login-renew')
        for name in ('claude', 'launchctl'):
            os.symlink(f'{BIN}/{name}', f'{self.home}/.local/bin/{name}')
        at = time.strftime('%Y-%m-%dT%H:%M:%S.000Z', time.gmtime(time.time() + end))
        self.put('login.json', json.dumps({'loggedIn': True, 'storedClaudeAiLogin': True, 'loginExpiresAt': at, 'email': 'a@x', 'orgId': 'o'} | login))
        self.targets({'name': 'この Mac'})

    def put(self, name, text=''):
        with open(f'{self.home}/{name}', 'w', encoding='utf-8') as f:
            f.write(text)
        return self

    def get(self, name):
        try:
            with open(f'{self.home}/{name}', encoding='utf-8') as f:
                return f.read()
        except FileNotFoundError:
            return ''

    def targets(self, *targets):
        return self.put('.claude/login-renew/config.json', json.dumps({'targets': targets}))

    @property
    def env(self):
        kept = {k: v for k, v in os.environ.items() if not k.startswith(('CLAUDE', 'ANTHROPIC'))}
        return kept | {'HOME': self.home, 'PATH': f'{BIN}:{os.environ["PATH"]}', 'CLAUDE_CODE_OAUTH_TOKEN': 'x'}

    def run(self, *args):
        p = subprocess.run(['node', f'{HERE}/login-renew.cjs', *args], env=self.env, capture_output=True, text=True, timeout=60)
        self.out = p.stdout + p.stderr
        return p.returncode

    def check(self, *answers):
        self.put('answers', ''.join(f'{a}\n' for a in answers))
        self.run('check')
        return self

    @property
    def state(self):
        return json.loads(self.get('.claude/login-renew/state.json') or '{}').get('この Mac', {})

    @property
    def snooze(self):
        return self.state.get('snoozeUntil', 0) - time.time()

    @property
    def dialogs(self):
        return self.get('dialogs.log').split('---\n')[:-1]

    @property
    def reads(self):
        return self.get('jobs/count').count('start')

    def tidy(self):
        return not any(self.get(f'jobs/{f}') for f in os.listdir(f'{self.home}/jobs') if f != 'count')


OPEN = '承認ページを開く'
TESTS = {}


def renewed(c):
    return c.state['end'] > time.time() + 29 * DAY


def test(name):
    return lambda f: TESTS.setdefault(name, f)


@test('終わりが遠い: 何も出さず、その日はもう読まない')
def _():
    c = Case().check().check()
    return not c.dialogs and c.reads == 1 and c.tidy()


@test('早いほうの終わりの 5 日前より手前: 出さない')
def _():
    return not Case(end=8 * DAY + 3600).check().dialogs


@test('5 日前から: 確認を出し、承認で更新して、次の知らせの日を伝える')
def _():
    c = Case(end=8 * DAY - 3600).check(OPEN)
    return len(c.dialogs) == 2 and '早ければ' in c.dialogs[0] and '次は' in c.dialogs[1] and renewed(c) and c.tidy() and len(c.check().dialogs) == 2


@test('3 日の幅に入った・切れた・ログアウトした: それぞれの文で出す')
def _():
    out = Case(loggedIn=False, storedClaudeAiLogin=False, loginExpiresAt=None).check(OPEN)
    return ('いつ切れてもおかしくない' in Case(end=2 * DAY).check('あとで').dialogs[0] and '切れています' in Case(end=-60).check('あとで').dialogs[0]
            and '切れています' in out.dialogs[0] and renewed(out))


@test('あとで: 12 時間おく')
def _():
    c = Case(end=DAY).check('あとで').check()
    return len(c.dialogs) == 1 and abs(c.snooze - DAY / 2) < 60 and not c.get('opened.log')


@test('気付かないまま時間切れ: 2 時間おく')
def _():
    c = Case(end=DAY).check('時間切れ')
    return len(c.dialogs) == 1 and abs(c.snooze - 7200) < 60


@test('席を外している: 出さず、読み直しもしない')
def _():
    c = Case(end=DAY).put('idle', '600000000000').check().check()
    return not c.dialogs and c.reads == 1


@test('別の手段でログインし直してある: 直前の読み直しで気付き、出さない')
def _():
    c = Case()
    c.put('.claude/login-renew/state.json', json.dumps({'この Mac': {'end': int(time.time()) + DAY, 'loggedIn': True, 'readAt': int(time.time()) - 60}}))
    return not c.check().dialogs and c.state['end'] > time.time() + 19 * DAY


@test('承認されなかった: 伝えて 1 時間おく')
def _():
    c = Case(end=DAY).put('denied').check(OPEN)
    return '承認が完了しませんでした' in c.dialogs[1] and abs(c.snooze - 3600) < 60 and c.tidy()


@test('違うアカウントで承認した: 警告する')
def _():
    return '前とは違うアカウント' in Case(end=DAY).put('other').check(OPEN).dialogs[1]


@test('claude の答えを読めない・画面側で動かせない・終わりの日が無い（古い版）: 出さずに 1 時間おく')
def _():
    cases = {'読めません': Case(end=DAY).put('garbage'), '画面側で動かせません': Case(end=DAY).put('nogui'), '2.1.318 以降': Case(loginExpiresAt=None)}
    return all(not c.check(OPEN).dialogs and abs(c.snooze - 3600) < 60 and why in c.get('.claude/login-renew/log.jsonl') for why, c in cases.items())


@test('ssh の先が落ちている: ほかの機械は続ける')
def _():
    c = Case(end=DAY).targets({'name': 'mini', 'ssh': 'x'}, {'name': 'この Mac'}).check(OPEN)
    return 'mini につながりません' in c.get('.claude/login-renew/log.jsonl') and renewed(c)


@test('想定と違う URL: 開かない')
def _():
    page = '/oauth/authorize?redirect_uri='
    bad = [f'https://evil.example{page}BACK', f'https://claude.ai@evil.example{page}BACK', f'https://claude.ai.evil.example{page}BACK', f'http://claude.ai{page}BACK',
           'https://claude.ai/logout?redirect_uri=BACK', r'https://claude.ai\@evil.example/oauth/authorize?redirect_uri=BACK', f'https://claude.ai{page}http%3A%2F%2Fevil.example%3APORT%2Fcallback', f'https://claude.ai{page}', 'file:///etc/passwd', '-a Calculator']
    cases = [Case(end=DAY).put('url', u).check(OPEN) for u in bad]
    return all(not c.get('opened.log') and '想定と違う' in c.dialogs[1] for c in cases)


@test('読み方の分かれる URL: 確かめたとおりの形で開く')
def _():
    c = Case(end=DAY).put('url', '\thttps:\\\\claude.ai\\oauth/authorize?redirect_uri=BACK&state=GOOD\n').check(OPEN)
    return c.get('opened.log').startswith('https://claude.ai/oauth/authorize?') and renewed(c)


@test('続けて更新して、終わりが前より早くなった: 更新できたと伝える')
def _():
    c = Case(end=40 * DAY)
    return c.run('renew', 'この Mac') == 0 and '更新しました' in c.dialogs[0]


@test('古い版で renew: 承認ページを開く前に断る')
def _():
    c = Case(loginExpiresAt=None)
    return c.run('renew', 'この Mac') == 1 and '2.1.318 以降' in c.dialogs[0] and not c.get('opened.log') and c.tidy()


@test('install: 前の登録が消えきっていなくても登録し、起きた check が動く。uninstall で外れる')
def _():
    c = Case(end=DAY).put('busy', '1\n1\n').put('answers', 'あとで\n')
    plist = f'{c.home}/Library/LaunchAgents/local.claude-login-renew.plist'
    ok = c.run('install') == 0 and not c.get('busy') and subprocess.run(['plutil', '-lint', '-s', plist], check=False).returncode == 0
    until = time.time() + 20
    while time.time() < until and not c.snooze > 0:
        time.sleep(0.25)
    return ok and len(c.dialogs) == 1 and c.run('uninstall') == 0 and not os.path.exists(plist) and c.tidy()


@test('renew・status・使い方・設定なし')
def _():
    c = Case()
    ok = c.run('renew', 'この Mac') == 0 and renewed(c) and c.run('status') == 0 and 'の間に切れます' in c.out and c.run('renew', '無い') == 1 and '使い方' in c.out
    c.put('.claude/login-renew/config.json')
    return ok and c.run('check') == 1 and c.run('install') == 1 and '対象を読めません' in c.out


@test('claude に長期トークンを渡さない・記録に URL とアカウントを残さない')
def _():
    c = Case(end=DAY).check(OPEN)
    kept = c.get('.claude/login-renew/log.jsonl') + json.dumps(c.state)
    return 'token=yes' not in c.get('calls.log') and 'ok 終わり' in kept and 'http' not in kept and 'a@x' not in kept


@test('呼んだ側が途中で落ちた: 対象の機械が自分で片付ける')
def _():
    c = Case()
    d = subprocess.run(['mktemp', '-d', '/tmp/claude-login.XXXXXX'], capture_output=True, text=True, check=True).stdout.strip()
    with open(f'{HERE}/job.sh', encoding='utf-8') as f, open(f'{d}/job.sh', 'w', encoding='utf-8') as g:
        g.write(f.read().replace('sleep 1200', 'sleep 3'))
    subprocess.run(['/bin/bash', f'{d}/job.sh', 'start', d, 'login'], env=c.env, check=True)
    time.sleep(2)
    waiting = os.path.exists(f'{d}/url')
    time.sleep(3)
    return waiting and not os.path.exists(d) and c.tidy() and subprocess.run(['pgrep', '-f', d], stdout=subprocess.DEVNULL).returncode == 1


def launched(login, *args, token_days=30, **env):
    """fallback.zsh の claude が本物へ渡したもの・案内を出したか・ログインの状態を聞いたか。login は claude auth status の答え。"""
    home = tempfile.mkdtemp(dir=TMP)
    os.makedirs(f'{home}/bin')
    if token_days is not None:
        with open(f'{home}/.claude_token.env', 'w', encoding='utf-8') as f:
            f.write('export CLAUDE_CODE_OAUTH_TOKEN=T1\n')
        os.utime(f'{home}/.claude_token.env', (time.time() - token_days * DAY,) * 2)
    with open(f'{home}/status', 'w', encoding='utf-8') as f:
        f.write(login)
    with open(f'{home}/bin/claude', 'w', encoding='utf-8') as f:
        f.write('#!/bin/bash\n[ "$*" = "auth status" ] && { : > "$HOME/asked"; exec cat "$HOME/status"; }\n'
                'printf "%s " "${CLAUDE_CODE_OAUTH_TOKEN:--}"; printf "[%s]" "$@"; exit 7\n')
    os.chmod(f'{home}/bin/claude', 0o755)
    p = subprocess.run(['zsh', '-f', '-c', 'source "$1"; shift; claude "$@"; print -n " $? ${CLAUDE_CODE_OAUTH_TOKEN:--}"', 'x', f'{HERE}/fallback.zsh', *args],
                       env={'HOME': home, 'PATH': f'{home}/bin:/usr/bin:/bin'} | env, capture_output=True, text=True, check=False)
    return p.stdout, '1 年トークンで起動します' in p.stderr, os.path.exists(f'{home}/asked')


def answer(end=None, logged_in=True):
    at = None if end is None else time.strftime('%Y-%m-%dT%H:%M:%S.000Z', time.gmtime(time.time() + end))
    return json.dumps({'loggedIn': logged_in, 'loginExpiresAt': at, 'storedClaudeAiLogin': logged_in}, indent=2)


@test('fallback: ログインが使える間と、状態が分からないときは、そのまま渡す')
def _():
    return all(launched(x, '--resume', 'a b') == ('- [--resume][a b] 7 -', False, True) for x in [
        answer(10 * DAY), answer(3 * DAY + 60), answer(), '', 'error'])


@test('fallback: 切れるおそれがあれば、この 1 回だけトークンを渡す')
def _():
    return all(launched(x, '--resume', 'a b') == ('T1 [--resume][a b] 7 -', True, True) for x in [
        answer(3 * DAY - 60), answer(-60), answer(logged_in=False)])


@test('fallback: 使わないとき（トークンが無い・古い、別の接続先・設定フォルダ、auth）は、聞きもしない')
def _():
    dead = answer(-60)
    plain = ('- [x] 7 -', False, False)
    return (launched(dead, 'x', token_days=349)[1] and launched(dead, 'x', token_days=351) == launched(dead, 'x', token_days=None) == plain
            and launched(dead, 'x', ANTHROPIC_BASE_URL='http://127.0.0.1:1') == launched(dead, 'x', CLAUDE_CONFIG_DIR='/x') == plain
            and launched(dead, 'x', CLAUDE_CODE_OAUTH_TOKEN='T9') == ('T9 [x] 7 T9', False, False)
            and launched(dead, 'auth', 'login') == ('- [auth][login] 7 -', False, False))


def main():
    os.makedirs(BIN)
    for name, body in FAKES.items():
        with open(f'{BIN}/{name}', 'w', encoding='utf-8') as f:
            f.write(body)
        os.chmod(f'{BIN}/{name}', 0o755)
    before = set(glob.glob('/tmp/claude-login.*'))

    def one(f):
        try:
            return f()
        except Exception as e:  # 1 件の失敗で、ほかの結果を捨てない
            return f'{type(e).__name__}: {e}'

    names = [n for n in TESTS if all(word in n for word in sys.argv[1:])]
    with concurrent.futures.ThreadPoolExecutor(8) as ex:
        results = list(ex.map(one, (TESTS[n] for n in names)))
    for name, r in zip(names, results):
        print('○' if r is True else '×', name, '' if r in (True, False) else r)
    left = set(glob.glob('/tmp/claude-login.*')) - before
    print('残った一時フォルダ', len(left))
    shutil.rmtree(TMP)
    return 0 if all(r is True for r in results) and not left else 1


if __name__ == '__main__':
    sys.exit(main())
