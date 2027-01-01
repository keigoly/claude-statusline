# claude-statusline

Claude Code の多段ステータスライン。カレントディレクトリ・Git・コンテキスト使用量・モデル・プラン枠に加え、**ChatGPT プランの Codex の使用枠**と **Antigravity（Google）の使用枠**、**LLM ゲートウェイが OpenRouter へ外注した際の経路と残額**を表示します。

Node のスクリプトだけで動き、依存パッケージはありません。描画時にネットワークへは触れません（外から取る値は、背景のプロセスが取ってキャッシュに置きます）。

**Claude Code だけで使うなら、追加の設定は要りません。** 1〜4 行目と 8 行目（PR）は、Claude Code の情報だけで出ます。
次の表示は、**Codex・Antigravity や外部の API を使っている人向けの任意の表示**です。使っていなければ、その行（や矢印）は出ません。

| 任意の表示 | 出る条件 | 設定（「インストール」の節） |
| --- | --- | --- |
| 5 行目: ChatGPT プランの Codex の枠 | Codex CLI（ChatGPT のデスクトップ版に同梱のものも可）に ChatGPT のアカウントでログインしている | 9.（任意）Codex の枠を出す |
| 6 行目: Antigravity の枠 | Antigravity CLI（`agy`）を入れてログインしている | 7.（任意）Antigravity の枠を出す |
| 7 行目: 外部サービスの残額（OpenRouter / RunPod / NovelAI） | そのサービスの API キーを設定している | 5.（任意）OpenRouter 連携を有効にする |
| 3 行目の矢印: 外注先のモデル | 外部の API へ外注する LLM ゲートウェイが、外注の記録を書いている | 5.（任意）OpenRouter 連携を有効にする |

![claude-statusline の表示例](./assets/statusline.png)

> 上の画像は実画面のキャプチャではなく、**架空の値を `statusline.cjs` に渡した実際の出力**を、端末に似せて描いたものです。
> 右に「任意」と付けた部分は、Codex・Antigravity や外部の API を使っている場合だけ出ます（上の表）。
> 4〜6 行目の先頭（Claude・OpenAI・Antigravity）と 6 行目の Gemini・Claude/GPT は、ロゴ画像を出せる端末（Ghostty・Orca）にロゴの PNG を置いたときの見た目です（下の「ロゴ画像」）。
> 条件がそろわなければ、ほかの行と同じ Nerd Font の記号と `Gemini`・`Claude/GPT` の文字になります。
> そのほかのアイコンは既定の Nerd Font モードの見た目で、種類を問わず**すべて同じオレンジ `#FF6A00`** に統一しています。
> `STATUSLINE_ICONS=emoji` を指定すると、この位置が絵文字に置き換わります。

## 表示される内容

| 行 | 内容 | 出ない条件 |
| --- | --- | --- |
| 1 | カレントディレクトリ（ホームは `~` に短縮） | 常に出る |
| 2 | リポジトリ名 │ ブランチ | Git 管理外なら**行ごと消える**。主ツリーが既定ブランチ(main)以外、または worktree が既定ブランチを保持していると**赤＋警告記号**で理由を添える |
| 3 | コンテキスト使用量バー │ モデル/effort **[→ 外注先モデル · 配信事業者]** | 矢印以降は、このセッションが直近に外注していなければ出ない（下の「外注経路」） |
| 4 | Claude のプラン種別 │ 5h 枠 │ 7d 枠 │ モデル別週間枠 | 各要素は取得できたものだけ出る。5h 枠は 5 時間枠のあるプランだけ（検証済みの Ultra には無い） |
| 5 | （任意）**ChatGPT** のプラン │ Codex の 5h 枠・7d 枠（使用率） | Codex CLI が見つからない、または一度も取れていなければ**行ごと消える**（下の「Codex の枠」） |
| 6 | （任意）**Antigravity** のプラン │ モデルのグループごとの 5h 枠・7d 枠（使用率） | `agy` が入っていない、または一度も取れていなければ**行ごと消える**（下の「Antigravity の枠」） |
| 7 | （任意）**各サービスの残額**（OpenRouter / RunPod / Anlas）。Anlas の右の括弧は、NovelAI の Opus に付く**無料枠の残り** | どれも取れていなければ行ごと消える。括弧は Opus のときだけ |
| 8 | PR 番号 | PR に紐づいていなければ出ない |

行数は固定ではありません。Git 管理外のディレクトリでは 2 行目が消えて全体が 1 行短くなります。

**4 行目のうち、プラン種別とモデル別週間枠は背景取得**です（stdin に載らないため）。5h・7d は、Claude Code が渡す値と
背景取得の値の、**あとから届いたほう**を出します（渡される値は、待機中は最後の応答のまま変わらず、開いた直後は無いこともあるため）。取得が止まると
前回の値がそのまま出続けてしまうので、**古くなった時点で値を薄く落とし、経過時間を赤で添えます**。

```
󰜦 Max │ 5h 40% │ 7d 30% │ Fable 22%                     # 正常
󰜦 Ultra │ 7d 30% │ Fable 22%                            # 正常（検証済みの Ultra は 5 時間枠が無いので 5h は出ない）
󰜦 Max │ 5h 40% │ 7d 30% │ Fable 12% │  30時間前 (token 期限切れ・claude -p で復帰)   # 取得が止まっている
󰜦 Ultra │ 7d 30% │ Fable 22% │ ログイン残り 3日         # ログインの期限が近い（切れる前に claude auth login）
```

5 行目の Codex と 6 行目の Antigravity も同じ考え方で、取得が止まると薄く落ちて経過時間が付きます（下の「Codex の枠」「Antigravity の枠」）。

プラン種別（Max ⇄ Ultra など）は既定 1 時間ごとに取り直すので、**プランを切り替えれば自動で追従します**。
名前は Anthropic が返す表示名をそのまま使うため、**プランが改称されてもコードの変更なしで追従します**
（2026-10-30 に Max 5x は Max、Max 20x は Ultra へ改称されました）。

5h は 5 時間枠のあるプランでだけ出ます。検証済みの Ultra には 5 時間枠が無いので、
4 行目はプラン種別の次が 7d になります。

**色の意味**

| 対象 | 配色 |
| --- | --- |
| コンテキスト使用量・各種枠 | 0-30% 緑 → 31-60% 黄 → 61-90% 赤 → 91%+ 紫 |
| effort | low 白 / medium 青 / high 緑 / xhigh 赤 / max 金 |
| モデル名 | 主要モデルごとに中央がふわっと光る静的グラデーション |
| **外注先モデル名** | **藤色 `#A78BFA`**。自前のモデルとは別系統の色にして「外部へ出ている」ことが一目で分かる |
| OpenRouter / RunPod 残額 | 残額の絶対値で判定（$15 超=緑 / $15 以下=黄 / $10 以下=赤 / $5 以下=紫） |
| Anlas 残高 | 月の付与分と購入分の合計。別のしきい値（2000 以上=緑 / 2000 未満=黄 / 1000 未満=赤 / 500 未満=紫）。付与分を使い切って購入分を減らしている間は黄色で「(購入分)」を添える |
| Anlas の無料枠の**残り** | ほかの枠の使用率とは向きが逆なので、使った割合に直して同じしきい値で決める（残り 70% 以上=緑 / 40〜69%=黄 / 10〜39%=赤 / 9% 以下=紫） |
| **古くなった値** | **薄く（dim）落とす。金や sheen のまま出すと「今の値」に見えて凍結に気づけない** |

## 必要環境

- Node.js 18 以降（グローバルの `fetch` と `AbortSignal.timeout` を使用）
- macOS または Windows。プラン種別・週間枠の取得は Keychain を読みますが、**失敗したら `~/.claude/.credentials.json` に退避されたトークンへフォールバックする**ため、Keychain の無い Windows でも 4 行目まで出ます（実測: Windows 11 / Node 24 / Claude Code ネイティブ版）。Windows では Claude Code が `statusLine` を Git Bash の `sh` で実行するので、Git for Windows が要ります
- Nerd Font（アイコン表示用。無い場合は `STATUSLINE_ICONS=emoji` で絵文字にフォールバック）
- （任意）Codex CLI … 5 行目の Codex の枠に使います。macOS で、ChatGPT のデスクトップ版に同梱のもの（codex-cli 0.180.0-alpha.5.1）で確かめています
- （任意）Antigravity CLI（`agy`）… 6 行目の Antigravity の枠に使います。macOS と Windows で確かめています
- （任意）Ghostty か Orca … 4〜6 行目の先頭と 6 行目のグループ名（Gemini・Claude/GPT）をロゴ画像にするときに使います（Ghostty は cmux に内蔵のものを含みます。Orca は Kitty の画像方式を有効にしたとき。Ghostty は macOS、Orca は macOS と Windows）

## インストール

### 1. 取得する

```sh
git clone https://github.com/keigoly/claude-statusline.git ~/src/claude-statusline
```

### 2. Claude Code から見える場所に置く

symlink を推奨します。clone 先で編集すれば、次の描画からそのまま反映されます。

```sh
ln -s ~/src/claude-statusline/statusline.cjs ~/.claude/statusline.cjs
```

`usage-fetch.cjs` は**移動もコピーも不要**です。`statusline.cjs` の実体があるディレクトリから自動で解決されます（`realpathSync(__filename)` の dirname を見るため、symlink 越しでも clone 先が参照されます）。

> symlink を使わずコピーする場合は、**`statusline.cjs` と `usage-fetch.cjs` の 2 つを同じディレクトリへ**置いてください。

### 3. `~/.claude/settings.json` に登録する

```json
{
  "statusLine": {
    "type": "command",
    "command": "/usr/bin/env node /Users/you/.claude/statusline.cjs",
    "padding": 0,
    "refreshInterval": 30
  }
}
```

`refreshInterval` は、操作していない間も描き直す間隔（秒）です。**付けないと、待機中のセッションは最後に描いた表示のまま
止まります**（ほかのセッションで使った分も、背景で取り直した値も、次に操作するまで出ません）。背景取得は既定 5 分ごとなので、
30 秒で足ります。書き足せば、開いているセッションにもそのまま効きます。

### 4. 動作を確認する

Claude Code を再起動しなくても、次の描画から反映されます。手元で先に見たい場合は、モックの JSON を流し込みます。

```sh
cd ~/src/claude-statusline
echo '{"model":{"display_name":"Opus 5"},"effort":{"level":"xhigh"},"workspace":{"current_dir":"/tmp/demo","repo":{"name":"demo"}},"context_window":{"used_percentage":38},"rate_limits":{"five_hour":{"used_percentage":12,"resets_at":0}},"pr":{"number":42}}' | node statusline.cjs
```

アイコンが豆腐（□）になる場合は Nerd Font が入っていません。端末のフォント設定を見直すか、`STATUSLINE_ICONS=emoji` で絵文字に切り替えてください。

### 5.（任意）OpenRouter 連携を有効にする

素の状態では 7 行目の残額と 3 行目の矢印は出ません。使う場合は `settings.json` の `env` に足します。

```json
{
  "env": {
    "STATUSLINE_EVENTS_DIR": "/path/to/your/gateway/events",
    "STATUSLINE_ENV_FILE": "/path/to/your/.env"
  }
}
```

`OPENROUTER_API_KEY` を `settings.json` へ直接書かずに済むよう、キーは `STATUSLINE_ENV_FILE` が指すファイル側に置く設計です。環境変数で直接渡しても構いません。

反映されたかは背景フェッチャを手で 1 回動かすと確認できます。

```sh
STATUSLINE_ENV_FILE=/path/to/your/.env node usage-fetch.cjs
cat ~/.claude/statusline-usage-cache.json
```

### 6.（任意）Orca など `statusLine` を使う IDE と併存させる

[Orca](https://stably.ai/) のような「実 CLI を PTY で動かすエージェント IDE」は、`statusLine` を
**表示ではなく `rate_limits` の取得口**として使うことがあります。Orca が `~/.claude/settings.json` に
入れるフックは、stdin の JSON を自分の daemon へ POST するだけで **stdout には何も書きません**。

つまりスロットの奪い合いにはならず、同じ stdin を両方へ配れば共存できます。そのためのラッパーを
`integrations/orca/statusline-orca.sh` に同梱しています。

```sh
cp integrations/orca/statusline-orca.sh ~/.claude/statusline-orca.sh
```

```json
{
  "statusLine": {
    "type": "command",
    "command": "sh \"$HOME/.claude/statusline-orca.sh\"",
    "padding": 0,
    "refreshInterval": 30
  }
}
```

ラッパーは `~/.orca/agent-hooks/claude-statusline.{cmd,sh}` があれば先にそれへ stdin を渡し、
無ければ何もせずに描画へ進みます（fail-open）。`statusline.cjs` の場所は
`~/.claude/statusline.cjs` → `~/src/claude-statusline/statusline.cjs` の順に探し、
`STATUSLINE_CJS` / `STATUSLINE_NODE_BIN` で明示もできます。

**ファイル名を変えないでください。** Orca は `statusLine` のコマンド文字列に自分のフック名
（`claude-statusline.sh` / `.cmd`）が含まれるかで「自分が入れたもの」を判定します。別名にしておけば
「ユーザー設定」と見なされ、Orca 側から上書きされません。

> Orca 側のフックは Orca の起動時にしか作られません。先にこちらの `statusLine` が入っていると
> Orca はスロットを譲って**フック自体を作らない**ので、連携を有効にしたい場合は一度
> `statusLine` を外して Orca を再起動し、フックが生成されてからラッパーに差し替えてください。

### 7.（任意）Antigravity の枠を出す

Antigravity CLI（`agy`）をインストールし、引数なしで 1 回起動してサインインします。あとは何もしなくても、
次の背景取得（既定 5 分ごと）から 6 行目が出ます。プラン名は `agy` から取れないので、出したい場合は `env` に書きます。

```json
{
  "env": {
    "STATUSLINE_AG_PLAN": "Pro"
  }
}
```

使わないグループの枠は `STATUSLINE_AG_HIDE` で隠せます（例: `"STATUSLINE_AG_HIDE": "Claude/GPT"`）。

`agy` は `~/.local/bin/agy`（Windows は `%LOCALAPPDATA%\agy\bin\agy.exe` も）、次に `PATH` の順に探します。
取れているかは、背景フェッチャを手で 1 回動かすと確認できます（`agy` の応答待ちで 5〜6 秒かかります）。

```sh
node usage-fetch.cjs
node -e 'console.log(require(require("os").homedir() + "/.claude/statusline-usage-cache.json").antigravity)'
```

`status` が `ok` なら取れています。`not_logged_in` ならサインインが切れています。
Windows では、SSH 越しに確かめると `agy` が資格情報マネージャーを読めず、ログイン済みでも `not_logged_in` になります。
Windows の画面上の端末で確かめてください。

### 8.（任意）ロゴ画像を出す

Ghostty か Orca の中で使っているなら、4〜6 行目の先頭を Claude・OpenAI・Antigravity のロゴ画像に、
6 行目のグループ名（`Gemini`・`Claude/GPT`）を Gemini・Claude・OpenAI のロゴ画像にできます（上の画像）。
ロゴの PNG を用意して置くだけで、設定は要りません。置くファイルと作り方は下の「ロゴ画像」を参照してください。

### 9.（任意）Codex の枠を出す

ChatGPT のデスクトップ版（macOS）か Codex CLI に、**ChatGPT のアカウントで**ログインしていれば、設定は要りません。
次の背景取得（既定 5 分ごと）から 5 行目が出ます。プラン名（`Plus` など）も自動で入ります。

`codex` は `~/.local/bin/codex`、`PATH`、ChatGPT のデスクトップ版に同梱のもの（`/Applications` か `~/Applications` の
`ChatGPT.app`）の順に探します。取れているかは、背景フェッチャを手で 1 回動かすと確認できます。

```sh
node usage-fetch.cjs
node -e 'console.log(require(require("os").homedir() + "/.claude/statusline-usage-cache.json").codex)'
```

`status` が `ok` なら取れています。`not_logged_in` は、ログインが切れているか、API キーでログインしています（API キーにはプランの枠がありません）。

### 10.（任意）複数の機械で同じ表示にする

Codex の枠と残額は、ログインした機械と API キーを置いた機械でしか取れません。機械の間で同期しているフォルダ
（Syncthing など）を 1 つ用意すると、取れた機械の値がほかの機械にも出ます。ログインや API キーを機械ごとに配る必要はありません。

1. 同期するフォルダを 1 つ作る（例: `~/.claude/statusline-share`。`~/.claude` そのものは同期しないでください）
2. それぞれの機械で、`env` にその場所を書く（場所は機械ごとに違っていて構いません。Windows も `/` 区切りで書けます）

```json
{
  "env": {
    "STATUSLINE_SHARE_DIR": "/Users/you/.claude/statusline-share"
  }
}
```

各機械の背景フェッチャが `usage/<機械>@<ユーザー>.json` に自分で取った値を書き、statusline は、**自分で取れないものと古いものだけ**を
いちばん新しいファイルから借ります。

- 入るのは Codex の枠と残額だけです。API キーやトークンは入りません
- どの機械でも、同じ ChatGPT のアカウントと同じ API キーを使っている前提です。違うものが混ざると、借りる機械では値が行き来します
- Claude と Antigravity の枠は分け合いません（機械ごとに違うアカウントでログインしていることがあるため）
- 取っている機械が止まると値は古くなり、薄く落ちて経過時間が付きます
- `logos/` に置いたロゴの PNG は、手元に無い機械でも使われます
- フォルダは、手元に実体があるものにしてください。ネットワークドライブや、開いたときに取りに行くクラウドのフォルダでは、読み終わるまで表示が止まります

### 11.（任意）新しい版に自動で追従する

`git clone` で入れているなら、`STATUSLINE_SELF_UPDATE` を `1` にすると、背景取得のたび（既定 5 分ごと）に `origin/main` を見て、
新しい版があれば早送り（`git merge --ff-only`）で取り込みます。何台もの機械で使っていて、1 台ずつ `git pull` したくないときに使います。

```json
{
  "env": {
    "STATUSLINE_SELF_UPDATE": "1"
  }
}
```

`main` 以外のブランチにいる、手元に変更がある、枝分かれしている、`origin` の名前が `claude-statusline` でない、のどれかなら何もしません。
新しい版は、取り込む前に一時フォルダで動かし、描画か背景取得が動かなければ見送ります（同じ版は、6 時間あけてもう一度試します）。
最後の結果は `~/.claude/statusline-self-update.json` で見られます。
コピーして置いたもの（Orca のラッパー `~/.claude/statusline-orca.sh` など）は更新されません。

**`origin` に入った変更が、確認なしでそのまま動くようになります。** 自分で管理している repo（fork を含む）を `origin` にしているときだけ有効にしてください。

### 12.（任意）ログインの更新を、承認 1 回で済ませる（macOS）

Claude Code のログインは約 30 日で切れ、使っても延びません。更新にはブラウザでの承認が必ず要るので、全部を自動にはできません。
`integrations/login-renew` は、承認のほかを引き受けます。終わりが近づくと手元の Mac に確認の窓が出て、
「承認ページを開く」を押すとブラウザに Claude のページが開きます。そこで承認すれば終わりです。
**ssh でつながる別の Mac のログインも、手元のブラウザで承認できます**（その Mac の画面を操作する必要はありません）。

対象を `~/.claude/login-renew/config.json` に書きます。`ssh` を省くと、この Mac です。

```json
{ "targets": [{ "name": "この Mac" }, { "name": "Mac mini", "ssh": "user@mac-mini" }] }
```

```sh
cd integrations/login-renew
node login-renew.cjs status             # 機械ごとの、いまのログインの終わり
node login-renew.cjs install            # 15 分ごとの確認を launchd に登録する（外すときは uninstall）
node login-renew.cjs renew "Mac mini"   # 確認を待たずに、いま更新する
```

- 窓が出るのは、早ければ切れる日の 5 日前から、本人が画面の前にいるときだけです。「あとで」を押すと 12 時間おきます
- どの Mac にも、Claude Code 2.1.318 以降が要ります（それより古いと、終わりの日が分かりません）
- 別の Mac には、パスワードを聞かれずに ssh で入れて、その Mac の画面にログインしたままになっている必要があります（ログインを保存するキーチェーンが、ssh の中では開かないため）
- 経過と結果は `~/.claude/login-renew/log.jsonl` に残ります（承認ページの URL やアカウントは書きません）

**更新し忘れたときの控え**も用意できます。`claude setup-token` で作った 1 年もつトークンを、`export CLAUDE_CODE_OAUTH_TOKEN=...` の形で
`~/.claude_token.env`（権限 600）に置き、`~/.zshrc` に次の 1 行を足すと、ログインが切れるおそれのある間だけ、新しく起こす `claude` がそのトークンで動きます（ssh の中のように、ログインを読めないときも同じです）。
ふだんから使わないのは、このトークンでは Remote Control と claude.ai のコネクタが使えないためです。

```sh
source <このリポジトリ>/integrations/login-renew/fallback.zsh
```

## 設定

すべて環境変数です。`settings.json` の `env` に書けます。**未設定でも動作し、該当機能が出ないだけです**（fail-open）。

| 変数 | 既定 | 用途 |
| --- | --- | --- |
| `STATUSLINE_ICONS` | `nerd` | `emoji` で絵文字アイコンに切替 |
| `STATUSLINE_EVENTS_DIR` | 未設定 | **外注経路の表示に必須**。ゲートウェイのイベント JSONL があるディレクトリ |
| `STATUSLINE_ROUTE_WINDOW_SEC` | `900` | 外注経路（完了済み）を表示する時間窓（秒） |
| `STATUSLINE_ROUTE_INFLIGHT_WINDOW_SEC` | `180` | 生成中（`in_flight`）を表示する時間窓（秒）。完了行が書かれずに落ちた場合の貼り付き防止 |
| `STATUSLINE_ROUTE_IGNORE_PROVIDERS` | `FakeProv` | 無視する配信事業者名（カンマ区切り）。テスト用の偽サーバを除外する |
| `STATUSLINE_ENV_FILE` | 未設定 | `OPENROUTER_API_KEY` を読む dotenv 形式ファイルのパス |
| `OPENROUTER_API_KEY` | 未設定 | **残額表示に必須**。直接指定するか `STATUSLINE_ENV_FILE` 経由 |
| `STATUSLINE_USAGE_TTL_SEC` | `300` | 背景フェッチャを再実行する間隔（秒） |
| `STATUSLINE_PROFILE_TTL_SEC` | `3600` | プラン種別（Max / Ultra など）を取り直す間隔（秒） |
| `STATUSLINE_STALE_SEC` | `1800` | この秒数だけ背景取得が成功していなければ「古い」として薄く落とす |
| `STATUSLINE_CLAUDE_BIN` | 自動検出 | トークン期限切れ時に起動する `claude` のパス。空文字で起動そのものを無効化 |
| `STATUSLINE_REFRESH_INTERVAL_SEC` | `1800` | `claude -p` を再起動するまでの最短間隔（秒） |
| `STATUSLINE_LOGIN_WARN_SEC` | `432000` | ログインが早ければ切れる時刻まで、この秒数以内になったら `ログイン残り N日` を出す（既定 5 日） |
| `RUNPOD_API_KEY` | 未設定 | RunPod 残額の表示に必要。`STATUSLINE_ENV_FILE` 経由でも可 |
| `NOVELAI_API_KEY` | 未設定 | Anlas 残高の表示に必要。`STATUSLINE_ENV_FILE` 経由でも可 |
| `STATUSLINE_CODEX_BIN` | 自動検出 | `codex` のパス。既定は `~/.local/bin/codex`、`PATH`（cmux のラッパーは飛ばす）、ChatGPT のデスクトップ版に同梱のものの順。空文字で Codex の取得を無効化 |
| `STATUSLINE_CODEX_TIMEOUT_MS` | `20000` | Codex CLI の応答を打ち切るまでの時間（ミリ秒） |
| `STATUSLINE_AG_PLAN` | 未設定 | 6 行目の先頭に出す Antigravity のプラン名（例: `Pro`）。未設定なら `AG`。`agy` からは取れないため手で書く |
| `STATUSLINE_AG_HIDE` | 未設定 | 6 行目で出さないグループ。表示名（例: `Claude/GPT`）か `agy` の元のグループ名をカンマ区切りで書く。大文字小文字は問わない。キャッシュには全グループが残る |
| `STATUSLINE_AGY_BIN` | 自動検出 | `agy` のパス。既定は `~/.local/bin/agy`（Windows は `%LOCALAPPDATA%\agy\bin\agy.exe` も）、次に `PATH`（cmux 同梱のラッパーは飛ばす）。空文字で Antigravity の取得を無効化 |
| `STATUSLINE_AGY_TIMEOUT_MS` | `30000` | `agy usage` を打ち切るまでの時間（ミリ秒） |
| `STATUSLINE_LOGOS` | `auto` | ロゴ画像。`auto` は端末が Ghostty か、Kitty の画像方式を有効にした Orca のときだけ、`on` で常に、`off` で出さない |
| `STATUSLINE_LOGO_DIR` | `~/.claude/statusline-logos` | ロゴの PNG（`claude.png` / `antigravity.png` / `gemini.png` / `openai.png`）を置くディレクトリ |
| `STATUSLINE_LOGO_RESEND_SEC` | `60` | ロゴ画像を端末へ送り直す間隔（秒） |
| `STATUSLINE_SELF_UPDATE` | 未設定 | `1` で、clone の `main` を背景取得のたびに `origin/main` まで早送りする（上の「新しい版に自動で追従する」） |
| `STATUSLINE_SHARE_DIR` | 未設定 | 機械の間で同期しているフォルダ。Codex の枠・残額・ロゴを分け合う（上の「複数の機械で同じ表示にする」） |

## OpenRouter 連携

2 つの機能があり、取得経路はまったく別です。

### 外注経路（3 行目の `→ GLM 5.2 · Novita`）

`STATUSLINE_EVENTS_DIR` 配下の `events_YYYY-MM-DD.jsonl`（JST 日付）を読みます。1 行 1 レコードの JSONL で、次の形を期待します。余分なキーは無視されます。

```json
{"timestamp":"2026-08-09T01:38:51+00:00",
 "payload":{"backend":"openrouter","model":"z-ai/glm-5.2","provider":"Novita"}}
```

ファイル**末尾 64KB だけ**を読んで後方から走査し、このセッションの外注のうち時間窓以内で最初に見つかった 1 件を表示します。実測 0.1〜0.3ms/回で、ネットワークもプロセス起動もしません。ディレクトリが無くても無害です。

#### どのセッションの外注か（`payload.claude_session_id`）

イベントログはホストに 1 本なので、そのままでは常駐ボットや cron の外注も、別のセッションの外注も、同じホストのすべてのセッションに出てしまいます。これを避けるため、ゲートウェイには呼び出し元のセッションを `payload.claude_session_id` に書いてもらいます。

Claude Code は、起動するコマンドへ環境変数 `CLAUDE_CODE_SESSION_ID` を渡します。値は statusline が stdin で受け取る `session_id` と同じなので、ゲートウェイはこれをそのまま書けば足ります。

```json
{"timestamp":"2026-08-09T01:38:51+00:00",
 "payload":{"backend":"openrouter","model":"z-ai/glm-5.2","provider":"Novita",
            "claude_session_id":"0f6e2c1a-5b7d-4e3f-9a8b-1c2d3e4f5a6b"}}
```

| `claude_session_id` | 意味 | 表示 |
| --- | --- | --- |
| 文字列 | そのセッションからの外注 | `session_id` が一致するセッションにだけ出す |
| `null`（空文字も同じ） | Claude Code の外（常駐ボット・cron など）からの外注 | どのセッションにも出さない |
| キーが無い | 呼び出し元を記録しないゲートウェイ | 従来どおり、すべてのセッションに出す |

環境変数が無いときもキーを省かず `null` を書いてください。キーが無い行は「呼び出し元を記録しない旧い書き手」とみなし、すべてのセッションに出します。

`payload.in_flight` が `true` の行は「呼び出し開始・完了前」を表し、配信事業者名の代わりに `⋯` を出します。

```
 Opus 5 → Gemini 3 Pro Image ⋯                    # 生成中
 Opus 5 → Gemini 3 Pro Image · Google AI Studio   # 完了
```

行は追記順＝時系列なので、完了行は開始行より後ろにあり自然に勝ちます。完了行が書かれないまま落ちた場合に「生成中」が居座らないよう、`in_flight` の行だけは `STATUSLINE_ROUTE_INFLIGHT_WINDOW_SEC`（既定 180 秒）という短い窓で切ります。画像生成は 1 枚 20〜60 秒なので正常系はこれで覆えます。

`model` は `z-ai/glm-5.2` → `GLM 5.2`、`deepseek/deepseek-v4-pro` → `DeepSeek V4 Pro` のように整形されます。未知の slug も機械的に整形されるため、外注先が増えても壊れません。

> **注意**: ゲートウェイの回帰テストが本番と同じログへ書き込む構成だと、テスト実行のたびに偽の経路が表示されます。`STATUSLINE_ROUTE_IGNORE_PROVIDERS` に偽サーバ名を並べてください。

### 残額（7 行目の `OR $12.3`）

背景フェッチャが `GET /api/v1/key` と `/api/v1/credits` を叩き、キャッシュへ書きます。statusline 本体はキャッシュを読むだけです。

上限が 2 系統あり、**先に枯れる方**が実際の制約になるため `min` を採ります。

| 系統 | 出典 |
| --- | --- |
| クレジット残高 = `total_credits - total_usage` | `/credits` |
| キーの期間上限残 = `limit_remaining` | `/key` |

着色は**残額の絶対値**で決めます（$15 超=緑 / $15 以下=黄 / $10 以下=赤 / $5 以下=紫）。上限に対する割合ではなく「あと何ドル使えるか」で危険度が決まるためです。クレジットを買い足せば自動的に上限側へ切り替わります。同じキーを複数環境で使い回している場合、この値は**それらの合算**になります。

取得に失敗しても前回の値を保ち、古くなったら 4 行目と同じく薄く落として経過時間を添えます（RunPod と Anlas も同じ）。

### Anlas の無料枠（7 行目の `Anlas 2400 (無料枠 残り72%)`）

NovelAI の Opus は、条件（通常サイズ・28 steps までなど）の中なら画像を Anlas なしで作れますが、**NovelAI Diffusion V5 だけは無料で作れる量に上限があります**。
括弧の中は、その枠の**残り**です。作ると減り、時間がたつと少しずつ戻ります（満タンまで 7〜9 日）。
0% のまま V5 で作ると Anlas が減ります。V4.5 以前のモデルは、この枠を使いません（[NovelAI の説明](https://docs.novelai.net/en/faq/)）。

買い足した枠（Opus Usage Boost）は含みません。Opus でなければ括弧は出ません。

## Codex の枠（5 行目）

ChatGPT のプラン（Plus など）に含まれる **Codex の使用枠**です。背景フェッチャが Codex CLI の `app-server` を
短く起動し、枠の使用率とプラン名を聞いてキャッシュへ書きます（1 回 1 秒以内）。

```
󰭹 Plus │ 5h 42% ( 1:18am) │ 7d 7% ( 12/31 5:41pm)       # 正常
󰭹 Plus │ 5h 42% │ 7d 7% │  45分前 (codex 要ログイン)      # 取得が止まっている
```

- 出しているのは Codex の枠です。ChatGPT の画面での会話の回数制限は、この応答に含まれません。
- 会話は始めないので、**枠は減りません**。ログイン情報のファイルも読みません（ログインの更新も含めて Codex CLI に任せます）。
- 枠の名前（`5h`・`7d`）は、応答に入っている枠の長さから付けます。5 時間枠の無いプランなら 7d だけが出ます。
- 値は**使用率**で、色は他の枠と同じしきい値です。リセット時刻を過ぎた枠は、次の取得を待たずに 0% として出します。
- 6 行目の `Claude/GPT`（Antigravity で GPT を使う枠）とは別勘定です。
- 取得に失敗しても前回の値を保ち、古くなったら 4 行目と同じく薄く落として経過時間を添えます。

## Antigravity の枠（6 行目）

Google の Antigravity CLI（`agy`）が入っていてログイン済みなら、背景フェッチャが `agy usage --json` を
実行して枠の使用率をキャッシュへ書きます（`agy` は 1 回 5〜6 秒かかるので、描画の中では実行しません）。

```
󱓞 Pro │ Gemini 5h 24% ( 3:55pm) · 7d 41% ( 12/17 2:32pm) │ Claude/GPT 5h 0% · 7d 6% ( 12/16 2:32pm)   # 正常
󱓞 Pro │ Gemini 5h 24% · 7d 41% │ Claude/GPT 5h 0% · 7d 6% │  45分前 (agy 要ログイン)                   # 取得が止まっている
```

上の例はロゴ画像を出さないときの見た目です。ロゴ画像を出せる端末では、先頭の `󱓞` が Antigravity のロゴ、
`Gemini` が Gemini のロゴ、`Claude/GPT` が Claude と OpenAI のロゴ 2 つになります（冒頭の画像。下の「ロゴ画像」）。

- 枠は**モデルのグループごと**にあり、グループ内のモデルが 5 時間枠と週次枠を共有します。名前は `agy` が返す
  グループ名を機械的に縮めたものです（`Gemini Models` → `Gemini`、`Claude and GPT models` → `Claude/GPT`）。
  グループが増えても、コードの変更なしで並びます。使わないグループは `STATUSLINE_AG_HIDE` で隠せます。
- Antigravity で Claude のモデルを使うと減るのは `Claude/GPT` のほうで、4 行目の Claude Code の枠とは別勘定です。
- 値は**使用率**（`1 - remaining_fraction`）。色は他の枠と同じしきい値です。まだ使っていない枠にはリセット時刻が無いので、時刻を出しません。
  リセット時刻を過ぎた枠は、次の取得を待たずに 0% として出します。
- **プラン名は `agy` の応答に含まれません。** `STATUSLINE_AG_PLAN` に書いた名前を出します（未設定なら `AG`）。行頭の印が Antigravity を示すので、4 行目の `Max` などと同じくプラン名だけです。
- ロゴ画像を出せる端末で `gemini.png` を置くと、`Gemini` の文字の代わりに Gemini のロゴを出します。`openai.png` も置くと、`Claude/GPT` は Claude と OpenAI のロゴを並べたものになります（下の「ロゴ画像」）。
- `agy` を実行するたびにログファイルが 1 つ増えるのを避けるため、macOS では `--log-file /dev/null` を付けて実行します。Windows の `agy` は NUL デバイスを受け付けないので、一時ディレクトリの `claude-statusline-agy.log` へ向けます（実行のたびに上書きされ、増えません）。
- 取得に失敗しても前回の値を保ち、古くなったら 4 行目と同じく薄く落として経過時間を添えます。ログインが切れているときだけ「agy 要ログイン」と理由を出します。

## ロゴ画像（4〜6 行目の先頭と 6 行目のグループ名）

端末が **Ghostty**（cmux に内蔵のものを含む）か **Orca**（Kitty の画像方式を有効にしたもの）で、ロゴの PNG が
置いてあれば、次の場所にロゴ画像を出します（どれも 2 マス）。置いていないファイルの場所は、従来の記号か文字のままです。
Windows は Orca の中だけで出します。

| ファイル | 出る場所 | 無いとき |
| --- | --- | --- |
| `claude.png` | 4 行目の先頭。6 行目の `Claude/GPT` の左側にも使う | 記号 `󰜦` |
| `antigravity.png` | 6 行目の先頭 | 記号 `󱓞` |
| `gemini.png` | 6 行目の `Gemini` の代わり | 文字 `Gemini` |
| `openai.png` | 5 行目の先頭。6 行目の `Claude/GPT` の右側にも使う（`claude.png` と 2 つそろったときだけ）。暗い背景で見えるよう白で作る | 記号 `󰭹`・文字 `Claude/GPT` |

1. ロゴの PNG（背景透過）を `~/.claude/statusline-logos/` に置く（Windows では `%USERPROFILE%\.claude\statusline-logos\`）
   （**ロゴは各社の商標のため、このリポジトリには入れていません**。各社の公式の素材から用意してください）
2. PNG は次の形に作る。端末はこの画像を 2 マスの枠に、縦横比を保ったまま収めて中央に描きます。
   - キャンバスは**横:縦 = 1.3:1**（例: 130×100px）。2 マスの枠より横長にしておくと、横幅がちょうど 2 マスに合います
   - ロゴは余白を切り詰めてから、**左端に寄せて縦は中央**、大きさは**キャンバスの幅の約 7 割**（例: 92px 四方の枠）に収める
     （1 マス幅の約 1.4 倍で、Nerd Font の記号と同じ大きさになります）
   - 正方形のまま置くと、2 マスの中央に大きく描かれ、ほかの行の記号より右にずれます
3. Claude Code を Ghostty か Orca の中で起動する。設定は要りません（`STATUSLINE_LOGOS=on` / `off` で強制もできます）。
   Orca は、Kitty の画像方式を有効にしたときだけ子に `ORCA_IMAGE_PROTOCOL=kitty` を渡すので、それを目印にします。
   Orca で別の機械の端末を開いている場合（Orca の環境やサーバー越し）は、ロゴの PNG を**端末が動いている機械**に置きます

ロゴの 2 マスが「記号 + 空白」の 2 マスの代わりになるので、ロゴの後ろには空白を入れません（ほかの行と文字の位置が揃います）。

仕組みは Kitty の画像方式（Unicode プレースホルダ）です。statusline 本体は画像を指す特殊な文字を出すだけで、
画像の本体は背景のプロセス（`logo-send.cjs`）が Claude Code の端末へ直接送ります（ファイルの場所だけを送るので 1 回 100 バイト台）。
送るのは、PNG を一時ディレクトリへ写したものの場所です（Orca は作業フォルダか一時フォルダの中のファイルしか読まないため）。
Claude Code は statusline の出力から画像の命令を取り除くため、この 2 段構えにしています。
Windows では、送り手が PowerShell の小さな下請け（`logo-send-win.ps1`）を使い、Claude Code のコンソールへつないで書きます。
端末が画像を捨てた場合に備えて、既定で 60 秒ごとに送り直します。

## 制約

- **モデル別週間枠とプラン種別は stdin に載りません。** Claude Code が渡す `rate_limits` は `five_hour` / `seven_day` のみです。これらは背景フェッチャが Claude Code 自身の使う**非公開エンドポイント**（`/api/oauth/usage` と `/api/oauth/profile`）から補完しています。**公式にサポートされた経路ではなく、本体の更新で壊れる可能性があります。** 壊れても fail-open で、他の表示は出続けます（値は薄く落ち、経過時間が付きます）。
- **OAuth トークンのリフレッシュは自前ではしません。** Keychain のトークンが期限切れの間は背景取得を丸ごと見送ります（1 回も叩きません）。Claude Code の対話セッションは更新したトークンを Keychain に書き戻さないため、期限切れを見つけたら `claude -p 'ok' --model haiku` を 1 回だけ起動して本体に書き戻させます（最短 30 分間隔・haiku への極小の 1 往復。`STATUSLINE_CLAUDE_BIN=''` で無効化）。ログインそのものの期限（約 30 日・使っても延びません）は `claude -p` では直せないので、早ければ切れる時刻の 5 日前から 4 行目に `ログイン残り 3日` と出し、切れたあとは「ログイン期限切れ・claude auth login で復帰」と表示します。Claude Code は終わりを 3 日の幅でしか示さないので、残りは早いほうまでを数え、幅に入ったら `ログイン残り わずか` とします。読むのは既定の保存先（`~/.claude` 側のログイン）だけです。`CLAUDE_CONFIG_DIR` で設定ディレクトリを分けていたり、`CLAUDE_CODE_OAUTH_TOKEN` で認証していたりしても、書き戻しの `claude -p` にはどちらも渡さず、ユーザー設定も読ませません（その `env` にしか無い値は届きません）。
- **再描画はアイドル約 1fps・アクティブ約 3fps が上限**です（`refreshInterval` は整数秒のみ）。滑らかなアニメーションは構造的に実現できないため、配色は静的グラデーションを採用しています。
- **truecolor 非対応の端末では色が近似表示**になります。
- **Codex の枠は、Codex CLI の `app-server` の応答に頼っています。** CLI の説明で「experimental」とされている機能なので、更新で形が変わると「応答形式の変化」と出るか、経過時間だけが付いて、値は最後に取れたまま薄く落ちます。
- **Antigravity の枠は `agy usage --json` の出力に頼っています。** 形が保証された経路ではないので、`agy` の更新で形が変わると「応答形式の変化」と出て、値は最後に取れたまま薄く落ちます。
- **ロゴ画像を自動で出すのは Ghostty（macOS）と Orca（macOS・Windows）だけです。** Kitty の画像方式（Unicode プレースホルダ）に対応した他の端末でも動く見込みですが、`STATUSLINE_LOGOS=on` で自己責任で有効にしてください。対応していない端末では豆腐（□）になります。Windows は Orca の中だけで確かめています（Windows Terminal などでは確かめていないので、自動では出しません）。
- **ロゴ画像の送り手は、Claude Code の画面出力とは別に端末へ書き込みます。** 書き込みは 1 回 100 バイト台で、既定では 60 秒に 1 回です。Claude Code の大きな描画と重なった瞬間に 1 フレームだけ表示が乱れる可能性は否定できません（気になる場合は `STATUSLINE_LOGOS=off`）。

## ライセンス

MIT License. 詳細は [LICENSE](./LICENSE) を参照してください。
