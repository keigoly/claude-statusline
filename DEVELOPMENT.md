# 開発ノート

使い方は [README.md](./README.md) を参照。ここには**なぜその実装になっているか**を残す。

## 構成

| ファイル | 役割 |
| --- | --- |
| `statusline.cjs` | 本体。Claude Code が各描画で **stdin に JSON** を渡して実行し、**標準出力がそのままステータス行**になる。git を 1 回叩く以外は I/O をローカルファイルに限る |
| `usage-fetch.cjs` | 背景フェッチャ。ネットワークへ出るのはこのプロセスだけ。結果をキャッシュへ atomic に書く |
| `logo-send.cjs` | ロゴ画像の送り手（2026-12-11）。本体が detached で起動し、Claude Code の端末へ画像の命令を書く。ネットワークには出ない |
| `logo-send-win.ps1` | 送り手の Windows 用の下請け（2026-12-12）。Claude Code 本体のコンソールへ `AttachConsole` でつなぎ、受け取った命令を書く |
| `integrations/` | 無くても本体は動く部品。`orca/` は Orca との併存、`login-renew/` はログインの更新（2026-12-27・別に `DEVELOPMENT.md` がある） |

キャッシュは `~/.claude/statusline-usage-cache.json`。

## 設計の前提: 描画はブロックしてはいけない

statusline はアクティブ時に毎秒数回実行される。1 回の描画で数百 ms かかると入力が引っかかるため、
**本体は同期 I/O をローカルファイル読みに限り、ネットワークには一切触れない**。

外部から取る必要のある値は、すべて次の形にそろえてある。

1. 本体はキャッシュを**読むだけ**
2. キャッシュが TTL 超過なら、本体が**detached でフェッチャを spawn**（`.unref()` / `stdio:'ignore'`）
3. フェッチャが書き終えた**次の描画**から新しい値が出る

多重起動はロックファイル（90 秒）で防ぐ。取得に失敗しても既存キャッシュは壊さない。

本体が書くのは、このロックと、小さな控え 2 つ（ロゴを送った時刻 = 一時ディレクトリ、5h / 7d が届いた時刻 = `~/.claude/statusline-live/`）だけ。

## 調査で分かった Claude Code 側の仕様

いずれも実バイナリと実機の描画で確認したもの。**公式に保証された挙動ではない**。

### stdin にはモデル別週間枠もプラン種別も載らない

statusline へ渡る `rate_limits` は `five_hour` と `seven_day` の 2 つだけ。本体が HTTP レスポンス
ヘッダーの `anthropic-ratelimit-unified-*` から組み立てているため、出力キーは最大 4 種にしかならず、
モデル別の週間枠は構造上載らない。プラン種別も同様に含まれない。

→ 背景フェッチャが Claude Code 自身の使う usage エンドポイントを叩いて補完する。認証は Keychain の
OAuth トークンを読むだけで、リフレッシュは本体に任せる。**非公開の経路なので本体更新で壊れうる**が、
壊れても fail-open で他の表示は出続ける。

> 当初ここに「期限切れなら次回描画で再取得される」と書いていたが、**これは誤り**だった。
> 本体がリフレッシュするまでフェッチャ側は失敗し続ける。実際に 30 時間止まった（後述）。
> さらに「本体が直すのを待てばよい」も誤りで、**対話セッションは Keychain に書き戻さない**
> （後述「本体は Keychain に書き戻さない」）。

### プラン種別は OAuth トークンからは取れない

Keychain の `claudeAiOauth.rateLimitTier` と `~/.claude.json` の `organizationRateLimitTier` は、
どちらも**ログイン時に焼き付く値**で、そのあとのプラン変更には追従しない。2026-09-05 に
Max 5x → Max 20x（当時の名前。今の Max → Ultra）へ変更したあと、次の順で確かめた。

| 操作 | Keychain / `~/.claude.json` の値 |
| --- | --- |
| トークンのリフレッシュ（`claude -p` を 1 回走らせると Keychain が書き換わる） | `default_claude_max_5x` のまま |
| `claude auth logout && claude auth login`（再ログイン） | `default_claude_max_20x` に更新される |

つまりリフレッシュでは直らず、**再ログインするまで古い値が残り続ける**。プランを変えたあと
何日もログインし直さないのが普通なので、この 2 つは表示の根拠にできない。

現況を返すのは `GET /api/oauth/profile` の `organization.rate_limit_tier` だけで、リフレッシュ前の
時点で既に `default_claude_max_20x` を返していた。よって**プラン種別は profile から取る**。
`subscription_status` / `has_extra_usage_enabled` / `seat_tier` も同じ応答に入っている。

`readPlanTier()` の 2 番目の候補（`~/.claude.json` の正規表現抽出）は残してあるが、上の理由で
初回描画の穴埋め専用であり、金（確定色）では出さない。

プラン変更は稀なので `PROFILE_TTL_SEC`（既定 1 時間）に 1 回しか叩かない。usage の成功に相乗りする
形で呼ぶので、トークンの状態判定は 1 か所で済む。

### プラン名は Anthropic の表示名を使う (2026-11-06)

2026-10-30 に Anthropic がプランを改称した。値段は変わっていない。

| 旧名 | 今の名前 | 月額 | 枠 |
| --- | --- | --- | --- |
| Max 5x | **Max** | $100 | Pro の 5 倍（5 時間枠と週の枠） |
| Max 20x | **Ultra** | $200 | 週は Pro の 10 倍。**検証済みのアカウントには 5 時間枠が無い**（未検証の間は一時的な枠がある）。Fable には別の週の枠がある |

改称のあとで profile を叩くと、**識別子は変わらず、名前だけが増えていた**。

| 項目 | 値 |
| --- | --- |
| `organization.rate_limit_tier` | `default_claude_max_20x`（改称前と同じ） |
| `organization.plan_display_name` | `Ultra`（新しい項目） |
| `organization.plan_display_label` | `Ultra plan`（新しい項目） |
| `~/.claude.json` の `oauthAccount.planDisplayName` | `Ultra` |

それまで表示名は `labelTier()` が `max_20x` から `Max 20x` を作っていたので、改称に気づかないまま古い名前を
出し続けた。そこで名前は先方が返すものを使う。

- フェッチャが `plan_display_name` をキャッシュの **`planName`**（新しい項目）へ写す。`tier` は他のツールが
  識別子として読む前提なので、名前で上書きせず識別子のまま残す
- statusline は `planName` → `labelTier(tier)`（`max_20x` → `Ultra`、`max_5x` → `Max`）の順に使う。
  キャッシュ未生成の初回描画は `~/.claude.json` の `planDisplayName` → tier の順（薄く出す）
- `planName` の値の意味: 文字列 = 表示名 / `null` = profile は取れたが表示名が無かった /
  **キー無し = この版のフェッチャがまだ profile を取れていない**。キー無しのときは `PROFILE_TTL_SEC` を待たずに
  1 回だけ取り直す（更新した直後から新しい名前が出るように）
- 表示名はそのまま端末へ出すので、写すときに制御文字を落とす

**5 時間枠の無いプランでは 5h が出ない。** 検証済みの Ultra では usage の `limits[]` に `kind:"session"` が無く、
キャッシュの `session` は `null` になる。Claude Code も API が 5 時間枠を報告している間だけ stdin に `five_hour` を
載せるので、4 行目はプラン種別の次が 7d になる。キャッシュを読む側で `session` を必須にしていると、
検証済みの Ultra では常に欠測になる。

### 再描画には上限がある

アイドル時は約 1fps（`refreshInterval` は整数秒のみで小数不可）、アクティブ時も約 3fps
（300ms デバウンス）。Claude Code はスクリプトの出力を 1 枚のスナップショットとして行に貼る方式で、
描画ループへは触れられない。**滑らかなアニメーションは構造的に不可能**。

→ 動かすと必ず「1 秒ずつ」カクつくため、モデル名の装飾は**静的グラデーション**を採用している。

### 待機中のセッションは描き直されない (2026-12-27)

`refreshInterval` の無い `statusLine` は、応答や操作があったときにしか実行されない。隔離した環境で待機中の Claude Code を
40 秒見ると、描画は起動時の 1 回だけだった（本体 2.1.358）。背景フェッチャも描画から起動するので、キャッシュの更新も一緒に止まる。
何台もの機械でセッションを開いたままにすると、それぞれが最後に操作した時の表示で固まり、機械ごとに違う値が並ぶ。

`refreshInterval` を付けると、待機中もその間隔で描き直す。5 秒にして、本体 2.1.346（Windows）・2.1.356・2.1.358（macOS）の
どれでも 5 秒おきに実行された。設定を書き足すと、開いているセッションにも再起動なしで効いた（2.1.358）。
README は 30 秒を勧める。値の取得は 5 分ごと、ロゴの送り直しは 60 秒ごとなので、これより短くしても見えるものは増えない。
1 回の描画は 0.06〜0.18 秒（機械の混み具合で変わる）なので、8 セッションを開いたままでも 1 コアの 5% を超えない。

### effort の一部は statusline から区別できない

最上位の effort 指定は、stdin にも環境変数にも通常の最高値と同じ値でしか現れない。

## Anthropic 側の取得スケジュール (2026-09-05)

### 起きたこと

2026-09-04 00:29 に Keychain の access token が期限切れになり、そこから **30 時間**、
`Max 5x`（実際は 20x。名前はいずれも改称前のもの）と `Fable 16%`（実際は 37%）が貼り付いた。見た目は完全に正常だった。

### なぜ止まり続けたか

3 つが噛み合っていた。

1. **期限切れでも叩きに行っていた。** リフレッシュは本体の仕事なので、こちらは失敗するしかない
2. **`/api/oauth/usage` の 429 は認証より前に返る。** 期限切れトークンでも 401 ではなく
   429（`retry-after` ≒ 3549）が返る。5 分ごとに叩き続けると窓が延び続け、
   **トークンが直っても復帰できない**状態に入る
3. **失敗しても「新鮮なキャッシュ」に見えていた。** bail 経路が OpenRouter / RunPod / Anlas の
   残額だけを書き戻すため、キャッシュファイルの mtime は 5 分ごとに更新される。statusline 側は
   mtime しか見ていないので TTL 判定は通り、また 5 分後にフェッチャを起動する — の無限ループ

### どう直したか

キャッシュに `anthropic` ブロック（`lastSuccessAt` / `lastAttemptAt` / `status` /
`cooldownUntil` / `failures`）を持たせ、Anthropic 側だけ独立にスケジュールする。

| 状態 | 挙動 |
| --- | --- |
| `cooldownUntil` が未来 | ネットワークへ出ない |
| `expiresAt` を過ぎている | **1 回も叩かない**。代わりに `claude -p` を 1 回起動して本体に書き戻させ、同じ実行内で Keychain を読み直す（下記）。cooldown は置かない |
| 429 | `cooldownUntil = now + max(retry-after, 60)` |
| 401 / 403 | `cooldownUntil = now + 300` |
| その他・通信断 | 指数バックオフ `60 * 2^(n-1)`、上限 1800 |
| 200 | `failures` を 0 に戻し `lastSuccessAt` を更新 |

期限切れ判定はローカルのファイル読みだけなので、cooldown を置く必要がない。書き戻しが済んでいれば
その実行でそのまま 200 を取りに行ける。

### 本体は Keychain に書き戻さない (2026-09-05 追記)

上の表を入れた直後、また止まった。12:24 に access token が失効し、13:07 と 13:08 に対話セッションが
2 本起動して正常に動いていたのに、Keychain の項目は 04:34 に書かれたまま（`mdat`）だった。
profile を叩くと 401「OAuth access token has expired」。つまり**対話セッションはリフレッシュした
トークンをメモリに持つだけで、Keychain には書き戻さない**。前日の 30 時間も同じ構図だった。

何が書き戻すかを本体 2.1.261 で確かめた結果:

| 操作 | Keychain |
| --- | --- |
| 対話セッションの起動・API 呼び出し | 書かない |
| `claude auth status` | 書かない（Keychain を読んで表示するだけ） |
| `claude --bare ...` | Keychain を**読みもしない**（トリガに使えない） |
| `claude -p 'ok' --model haiku` | **起動直後・最初の API 呼び出しより前に書く**（debug log: `Keychain payload ... using argv`） |
| `claude auth login` | 書く（項目を作り直す） |

→ フェッチャは期限切れを見たら `claude -p` を 1 回起動し（`maybeTriggerRefresh()`）、同じ実行内で
Keychain を読み直して取得へ進む。cwd は一時ディレクトリ（プロジェクトの CLAUDE.md / hook を拾わせない）、
haiku、`--no-session-persistence --disable-slash-commands --tools '' --setting-sources project,local`。
env からは `CLAUDE_CONFIG_DIR` と `CLAUDE_CODE_OAUTH_TOKEN` を外す（下の「書き戻しは既定の保存先へ向ける」）。
実測 7 秒（ユーザー設定を読ませなくなってからは 3〜4 秒）。
バイナリは `CLAUDE_CODE_EXECPATH`（statusline を spawn した本体そのもの）→ `~/.local/bin/claude` → PATH。

| 条件 | 挙動 |
| --- | --- |
| 前回の起動から `REFRESH_INTERVAL_SEC`（既定 1800）未満 | 起動しない（本体側の不調で 5 分ごとに走らせない） |
| `refreshTokenExpiresAt` も過ぎている | 起動しない。本体でも直せず再ログインが要る。statusline は「ログイン期限切れ・claude auth login で復帰」と出す（下の「ログインの期限は先に知らせる」） |
| `STATUSLINE_CLAUDE_BIN=''` | 機能ごと無効 |
| 起動後も期限切れ | `refresh.result = still_expired` を残して `token_expired` のまま |

記録は `anthropic.refresh = { at, result, ms }` と `anthropic.loginExpiresAt`（ログインの期限・epoch 秒）。result は `refreshed` / `still_expired` /
`refresh_token_expired` / `no_binary` / `timeout` / `exit_N` / `error` / `disabled`。

**自前でリフレッシュはしない。** 本体は refresh token をローテートし、`~/.claude/.oauth_refresh.lock` と
compare-and-swap（保存時に Keychain の refresh token が自分の POST した値と一致する時だけ書き、
違えば相手の値を採用する）で並走セッションを整合させている。ここが別の refresh token を書き込むと
本体側の照合が崩れ、ログアウトさせうる。`claude -p` なら本体自身の手順に乗る。

### 書き戻しは既定の保存先へ向ける (2026-12-01)

また止まった。02:23 に access token が失効し、refresh token は生きているのに、4 行目は
「token 期限切れ・claude -p で復帰」のままになった。`anthropic.refresh` には `timeout`（46 秒）が残っていた。

その機械では、設定ディレクトリを `CLAUDE_CONFIG_DIR` で別の場所へ分け、ユーザー設定（`settings.json`）の
`env` にも同じ値を入れていた。対話セッションは env の `CLAUDE_CODE_OAUTH_TOKEN` で認証していて、
分けた先にはログインが無い。本体は設定ディレクトリごとに別の Keychain 項目
（`Claude Code-credentials-<ハッシュ>`）を使うが、フェッチャが読むのは既定の `Claude Code-credentials`。
statusline は本体から spawn されるので、書き戻し用の `claude -p` は本体の env をそのまま引き継ぎ、
**フェッチャが読まない保存先**を見に行っていた。

同じ引数の `claude -p` を一時ディレクトリから起動して確かめた結果（本体 2.1.332）:

| 子プロセスの条件 | 結果 | 既定の Keychain 項目 |
| --- | --- | --- |
| 引き継いだ env のまま（`CLAUDE_CONFIG_DIR` あり） | `Not logged in`（exit 1） | 期限切れのまま |
| env から `CLAUDE_CONFIG_DIR` を外す | `Not logged in`（exit 1）。ユーザー設定の `env` が起動後に入れ直す | 期限切れのまま |
| env から外し、`--setting-sources project,local` を付ける | 応答（exit 0・3.7 秒） | **書き戻された**（期限が 8 時間先へ） |
| さらに無効な `CLAUDE_CODE_OAUTH_TOKEN` を渡す | `401 Invalid bearer token`（exit 1）。Keychain のログインより env が優先される | 変わらない |

上の 2 行は hook を無効にして測った（`--settings '{"disableAllHooks":true}'`・3 秒で返る）。
フェッチャの記録が `exit_1` ではなく `timeout` だった理由は切り分けていない。

→ `refreshEnv()` が子の env から `CLAUDE_CONFIG_DIR` と `CLAUDE_CODE_OAUTH_TOKEN` を外し、引数に
`--setting-sources project,local` を足す。cwd は一時ディレクトリなので、結果としてどの設定ファイルも読まず、
ユーザー設定の hook も走らない。代わりに、**ユーザー設定の `env` にしか書いていない値（プロキシなど）は
書き戻しの `claude -p` に届かない**。プロセスの env（シェルや launchd が渡したもの）は今までどおり引き継ぐ。

フェッチャ自身が読む場所は変えていない。既定の保存先（`~/.claude` 側のログイン）があることが前提のまま。

### ログインの期限は先に知らせる (2026-12-10)

また止まった。ただし今度は書き戻しの不具合ではない。書き戻しは前日の 12:19 にも通っていて（Keychain の
項目の更新時刻）、取得も 14:32 まで成功していた。そのあと 18:26 に **ログインそのものの期限**（資格情報の `refreshTokenExpiresAt`）が来た。4 行目は
「token 期限切れ・要再ログイン」と出ていたが、自動で戻るはずの「token 期限切れ」と同じ言葉で始まるので、
書き戻しがまた壊れたように読めた。

確かめたこと（本体 2.1.340）:

| 確かめたこと | 結果 |
| --- | --- |
| ログインの期限は使うと延びるか | 延びない。失効の 6 時間前に書き戻された資格情報でも `refreshTokenExpiresAt` はログイン時の値のまま（ログインから約 30 日。同じ日に 2 回ログインした実測では 27.4 日後と 29.5 日後で、きっかり 30 日ではない） |
| 期限を過ぎたあとの `claude auth status` | `loggedIn: true` のまま。`loginExpiresAt` が過去の時刻になっているだけで、見た目では切れたと分からない |
| 長期トークン（`claude setup-token`）で代わりに取れるか | 取れない。`/api/oauth/profile` は 403 `oauth_scope_insufficient`（`user:profile` か `user:office` が要る）。`/api/oauth/usage` は認証より前の 429（`retry-after: 3600`） |

つまり期限が来たら、ブラウザで承認する再ログイン（`claude auth login`）しか無い。コードで戻せない以上、
できるのは**切れる前に知らせる**ことと、**切れたあとに何をすればよいかを言う**ことの 2 つ。

- フェッチャは資格情報を読むたびに、期限を `anthropic.loginExpiresAt`（epoch 秒・新しい項目）へ写す。
  成功・期限切れ・429 などどの経路でも書く。資格情報に期限が無ければ `null`、クールダウン中は前回の値のまま
- statusline は残りが `LOGIN_WARN_SEC`（既定 5 日）以内になったら `ログイン残り 3日` を出す
  （1 日を切ったら赤）。`loginExpiresAt` の無いキャッシュでは何も出さない
- 残りは、早ければ切れる時刻までを数える（2026-12-27）。本体は終わりを 3 日の幅で示し（`claude auth status --text` の
  `Sign-in ends: between 2026-11-20 and 2026-11-23`）、早いほうより前にログインし直すよう
  [案内している](https://code.claude.com/docs/en/authentication#check-when-a-stored-login-ends)。
  `loginExpiresAt` は遅いほうなので、そのまま数えると最大 3 日長く見える。幅に入ったら「わずか」
- 切れたあとの理由は「ログイン期限切れ・claude auth login で復帰」。書き戻しで戻る「token 期限切れ・
  claude -p で復帰」と言葉を分ける

再ログインのうち、承認のほかを引き受けるのが `integrations/login-renew`（2026-12-27）。作りと確かめたことは
[その DEVELOPMENT.md](./integrations/login-renew/DEVELOPMENT.md) に置く。

`CLAUDE_CONFIG_DIR` や `CLAUDE_CODE_OAUTH_TOKEN` を立てた環境で再ログインするときは、書き戻しと同じ理由で
既定の保存先へ向ける。

```sh
env -u CLAUDE_CODE_OAUTH_TOKEN -u CLAUDE_CONFIG_DIR claude --setting-sources project,local auth login
```

| 条件 | `auth status` の `configDirectory` | `auth login` の書き込み先 |
| --- | --- | --- |
| env から外すだけ（ユーザー設定の `env` に `CLAUDE_CONFIG_DIR` がある） | 分けた先 | **分けた先の項目**（`Claude Code-credentials-<ハッシュ>`）。既定の項目は切れたまま |
| 外して、`--setting-sources project,local` を `auth` の前に置く | 既定（`~/.claude`） | 既定の項目 |

上の行は実際に踏んだ（ログインは成功と出るのに 4 行目が戻らない）。しかも `auth status` の `loginExpiresAt` は
どちらの条件でも既定の項目の値を返すので、読む先と書く先が食い違う。`--setting-sources` は `auth` の後ろに
置くと unknown option になる。

### 古さを表示に出す (`STALE_SEC`)

最後の成功から `STALE_SEC`（既定 1800 秒）を過ぎたら、**プラン種別とモデル別週間枠を薄く落とし**、
経過時間を赤で添える。貼り付く種類の失敗（token 期限切れ・認証エラー・レート制限）だけ理由も出す。
一時的な通信断は経過時間だけでよい。

```
󰜦 Max │ 5h 40% │ 7d 30% │ Fable 12% │  30時間前 (token 期限切れ・claude -p で復帰) │ OR $12.3
```

薄く落とすのは「金のプラン種別」と「Fable の sheen」を消すためだ。光ったまま色が付いていると、
どうしても今の値に見える。**主ツリーの運用違反表示と同じ話で、正しい表示と、異常が伝わる表示は別物。**

5h / 7d は、stdin から採ったときはそのまま出し、キャッシュから採ったとき（次の節）だけ同じように薄く落とす。

キャッシュ未生成の初回描画だけは `~/.claude.json` 由来の暫定プラン種別が出る。あれも追従しない値なので
金では出さず薄く落とす。初回の取得が済めば金に変わる。

### 5h / 7d は stdin とキャッシュの、あとから届いたほう (2026-12-27)

それまで 5h / 7d は stdin の `rate_limits` だけを見ていた。`rate_limits` はそのセッションに最後に届いた値のままなので、
開いた直後のセッションでは `7d` が欠けることがあり、待機中のセッションには、ほかで使った分が出なかった。
同じ値は背景フェッチャのキャッシュ（`session` / `weekly_all`）にもあるので、`pickWindow()` で、あとから届いたほうを採る。

| 値 | 届いた時刻 |
| --- | --- |
| キャッシュ | 使用量を聞く直前の時刻（`anthropic.lastSuccessAt`）。取得の始めの時刻だと、Antigravity などを待つ間に届いた stdin に、あとから取れた値が負ける |
| stdin | 前の描画から値が変わった時刻。`liveSeenAt()` が `~/.claude/statusline-live/<session_id>-<本体の pid>` に控える（中身 = 値、更新時刻 = 届いた時刻） |

本体は値に時刻を付けない。`cost.total_api_duration_ms` は応答のたびに増えるので（サブエージェントの応答でも増える。2.1.358 で実測）、
控えに一緒に入れ、使用率が変わらない応答でも届いたと分かるようにした。書くのは値が変わったときだけで、7 日たった控えは
フェッチャの `sweepSeen()` が消す。控えの無いセッションは、いま届いたとみなす。開いたままのセッションの古い値が出ても、
次の取得（既定 5 分）で入れ替わる。

控えの名前に本体の pid（`CLAUDE_PID`）を入れるのは、同じ会話を 2 つの画面で開いたときのため。片方だけに応答が届くと、2 つの値が
交互に来て、どちらもいつまでも「いま届いた」になる。一時ディレクトリに置かないのは、`/tmp` を共用する Linux では、先に作った
ユーザーしか書けないため。

届いた時刻より先に見るものが 2 つある。

- **片方だけリセット時刻を過ぎていれば、過ぎていないほうを採る。** 過ぎたほうは前の枠の値。控えの無いセッションの stdin に
  前の枠が残っていると、次の取得まで `7d 0%` と出てしまう
- **取得のほうが新しく、キャッシュの枠が `null` で、stdin の枠もリセット時刻を過ぎていれば、出さない。** 5 時間枠の無いプランへ変えると、
  待機中の stdin に前の枠が残り、`5h 0%` と出続ける。過ぎる前の値は残す。`null` は、枠が無いときのほか、応答のその項目を
  読めなかったときにも入るので、`null` だけで消すと、有効な値まで消える

次の 2 つは、実際のセッションで外れたので使わない。

- **同じ枠なら大きいほうを採る**（同じ値を画面の下に出す Orca の決め方）。枠の途中で使用率が 9 ポイント下がった例があり、
  待機中のセッションが前の大きい値を出し続ける
- **会話の記録（`transcript_path`）の更新時刻と比べる。** 発言ではない行があとから書き足されるので、最後の応答が 2 日前の
  セッションでも新しく見える。サブエージェントの実行中は逆に、親の記録が書かれないので、動いているのに古く見える

`CLAUDE_CONFIG_DIR` を変えたセッションでは、キャッシュを使わない。フェッチャは既定のログインで取るので、別のアカウントの
セッションに混ざると他人の枠が出る。リセット時刻を過ぎた枠は、5・6 行目と同じく 0% として時刻を出さない。

既定のログインを使わないセッションのうち、見分けられるのはこれだけ。`CLAUDE_CODE_OAUTH_TOKEN` は本体が statusline へ渡さず、
API キーやゲートウェイで動くセッションも区別していない。そこでは 5h / 7d にも、プラン種別やモデル別週間枠と同じく既定のログインの値が出る。

## 配色

| 対象 | 色 |
| --- | --- |
| アイコン | オレンジ `#FF6A00`（truecolor）で統一。4〜6 行目の先頭がロゴ画像のときは画像の色 |
| モデル名 | 主要モデルごとに `sheen(base, shine)` で中央がふわっと光る左右対称の静的グラデ。それ以外は teal 単色 |
| effort | low=白 / medium=青 / high=緑 / xhigh=赤 / max=金 |
| 使用率バー・％ | 0-30%=緑 / 31-60%=黄 / 61-90%=赤 / 91%+=紫（`barColor()`） |
| プラン種別 | 金。Antigravity の `Pro` も金 |
| Antigravity のグループ名 | teal。枠と枠の区切り ` · ` は gray |
| 外注先モデル名 | 藤色 `#A78BFA`。**自前モデルの sheen とは意図的に別系統**にして「外部へ出ている」ことを一目で分かるようにしている |
| OpenRouter / RunPod 残額 | `balanceColor()`。**使用率ではなく残額の絶対値**（$15 / $10 / $5）。上限 $50 の 30% 残と $5 の 30% 残では意味が違うため |
| Anlas 残高 | `anlasColor()`。USD ではないので `balanceColor()` とは別のしきい値（500 / 1000 / 2000）。値は月の付与分 `fixedTrainingStepsLeft` と購入分 `purchasedTrainingSteps` の合計。付与分だけを出していた頃は、付与分を使い切ると購入分が残っていても「Anlas 0」と出た（2026-10-03） |
| Anlas の無料枠 | `barColor(100 - 残り)`。枠なので、残額のしきい値ではなくほかの枠と同じ使用率のしきい値にそろえる |
| 古くなった値 | dim。金や sheen を残すと「今の値」に見えて凍結に気づけない（`STALE_SEC`） |

## 外注経路の読み取り (`readRoute()`)

- ファイル**末尾 64KB だけ**を `openSync` + `readSync` で読む。ログが肥大しても読み込み量は一定
- 先頭行は途中で切れているため捨てる
- `JSON.parse` の前に `indexOf('"openrouter"')` で粗フィルタ。実測 0.110ms/回
- 後方から走査し、**このセッションの外注で最初に見つかった 1 件**が窓外なら何も出さずに打ち切る（さらに古い行は見ない）
- ファイル名は JST 日付。日跨ぎ直後に取りこぼさないよう前日ファイルも見る（`[0, -1]` の 2 日分）。
  `jstDateStr()` は UTC から固定オフセットで計算するため、**マシンの TZ 設定に依存しない**

### セッションで絞る (2026-11-25)

**起きたこと。** 常駐ボットが十数分おきに OpenRouter へ外注しているホストで、外注していないセッションに
`Opus → DeepSeek V4 Flash · DeepInfra` が出続けた。別の端末から同じセッションを見ても同じで、端末や IDE の
問題ではなかった。そのホストのイベントログを集計すると、2 か月分の外注のほぼ全件が常駐ジョブで、
対話セッションからの外注は 1 件だけだった。同じ作りなので、別のセッションの外注も混ざる。

**原因。** イベントログはホストに 1 本で、`readRoute()` は「ホストで直近に外注されたもの」を出していた。
どのセッションの外注かを見分ける項目が、イベントに無かった。

**直し方。** 書き手に呼び出し元のセッションを `payload.claude_session_id` へ書いてもらい、`isOwnRoute()` で
stdin の `session_id` と突き合わせる。Claude Code は起動するコマンドへ `CLAUDE_CODE_SESSION_ID` を渡し、
値は stdin の `session_id` と同じなので（worktree のマーカーと同じ前提）、書き手はそれを写すだけでよい。

| `claude_session_id` | 意味 | 扱い |
| --- | --- | --- |
| 文字列 | そのセッションからの外注 | 一致したときだけ採る |
| `null` / 空文字 | Claude Code の外（常駐ボット・cron）からの外注 | 採らない |
| キー無し | 呼び出し元を記録しない書き手 | 従来どおり採る |

- **キー無しを従来どおりにしたのは後方互換のため。** 公開版の利用者のゲートウェイはこのキーを書かない。
  キー無しを捨てると、その人たちの矢印が全部消える。ここは `planName` の「キー無し = まだ書いていない」と同じ考え方
- そのため、**書き手が `null` を書き始めるまで症状は直らない。** 書き手は環境変数が無いときもキーを省かず `null` を書く
- 他のセッションの行は読み飛ばして遡るので、自分の外注の後ろに常駐ジョブや別セッションの外注が続いても、自分の外注を出せる
- 遡る量は増える。自分の行が当日分に無いと前日分も読むため、常駐ジョブが多いホストの実ログ（1 日 約 2.8MB）で
  最悪 0.13ms → 0.3ms/回になった。描画を遅らせる「数百 ms」の桁からは十分遠いので、読み取りの最適化はしていない
- stdin に `session_id` が無い（古い本体・手で流したテスト入力）ときは、キー無しの行だけを出す

## 残額の算出

上限が 2 系統あり、**先に枯れる方**が実際の制約になるため `min` を採る。採用した側の総額を `base` として
一緒に保存し、`100 - remaining / base * 100` を使用率とみなして着色する。どちらが採用されたかは
`source` に残る。

Anthropic 側と OpenRouter 側は**独立に取得**する。片方が落ちても、もう片方が取れていれば
キャッシュへ載せる。これにより片方の障害でもう片方の表示が消えることはない。

取れなかったときは前回の値を残すので、古くなったら（`STALE_SEC`）色を捨てて薄く落とし、行の最後に経過時間を添える
（2026-12-27）。それまでは何日前の残額でも今の値と同じ見た目だった。

### Anlas の無料枠 (2027-01-02)

Opus の無料生成のうち、V5 にだけ上限がある。残りは、Anlas と同じ `GET /user/subscription` の応答の `usage` に入っているので、
通信は増えない。キャッシュには `novelai.freePercent` として足した（既存の項目は変えない）。

| 応答の項目 | 意味（API 仕様 `usagelimit.Status`） | 扱い |
| --- | --- | --- |
| `percent` | 0〜100（おまけが付くと 100 超）。**残り** | `freePercent` へ写す |
| `isNegative` | true のあいだは使えない | `freePercent` を 0 にする |
| `purchasedPercent` | 買い足した枠（0〜400）。通常の枠が尽きてから使われる | 無料ではないので出さない |
| `timeUntilNextPercent` | 次の 1% が戻るまでの秒数 | 使わない |

- **向きは「残り」。** `timeUntilNextPercent` の説明（戻ると 1% 増える）と、実物（V5 で作っている間に下がり、そのあいだ Anlas は減らない）で確かめた。
  ほかの行の % は使用率なので、数字だけを並べると逆に読める。表示に「残り」を付けるのはこのため
- 載せるのは Opus（`tier` が 3）のときだけ。ほかのプランには無料枠が無く、「残り 0%」と出すと使い切ったように見える
- `freePercent` の無いキャッシュ（前の版・前の版の機械から借りた値）では括弧を出さない。表示は前の版と同じ

## 機械の間の共有 (`STATUSLINE_SHARE_DIR`・2026-12-27)

Codex の枠と残額は、どの機械で見ても同じ値なのに、取れるのは Codex CLI にログインした機械と API キーを置いた機械だけで、
機械ごとに出る行が違っていた。ログインや鍵を全部の機械に配る代わりに、取れた機械の値を同期フォルダ越しに渡す。

```
<共有>/usage/<機械>@<ユーザー>.json   {"codex":{…},"openrouter":{…},"runpod":{…},"novelai":{…}}   ← キャッシュと同じ形
<共有>/logos/*.png                    手元の STATUSLINE_LOGO_DIR に無いロゴだけ、ここから使う
```

- 書くのは `usage-fetch.cjs` の `writeShare()`。キャッシュを書くどの経路（成功・期限切れ・429・クールダウン中）でも書く
- 読むのは `statusline.cjs` の `withShared()`。**自分の値が新しければ読まない。** 無いか古い項目だけ、取得時刻のいちばん新しいものを借りる。
  いつも新しいほうを採ると、機械ごとに違う API キーを使っているときに 2 つの値の間で揺れる。自分で取れない機械が
  違うアカウントやキーの値を借りる場合の揺れは防げないので、同じものを使っている前提とする
- **借りるのは、形の合う値だけ**（`SHARE_KEYS`）。取得時刻が数でない値と、5 分より先の時刻の値は、いちばん古いものとして扱う。
  版の違う機械や壊れたファイルのせいで、ほかの行まで消えたり、まともな値が押しのけられたりしないため。
  Codex CLI を外した機械の値（`not_installed`）と、枠が 1 つも無い値も借りない。借りた側の行まで消える
- **共有フォルダは、手元に実体のある場所に限る。** 描画はファイルをその場で読むので、ネットワークドライブや、開いたときに
  取りに行くクラウドのフォルダだと、読み終わるまで描画が止まる
- **借りた値を自分のキャッシュに書かない。** 書くと次の取得でそのまま共有へ戻り、又貸しになる
- 1 つのファイルに書くのは 1 つの機械の 1 ユーザーだけなので、同期の衝突が起きない。名前は `encodeURIComponent` で符号化する
  （記号や日本語を `_` に置き換えると、違う機械やユーザーが同じファイル名になる）。名前が変わった機械の前のファイルは残るが、古い値は使われない
- **Claude と Antigravity の枠は入れない。** 機械ごとに違うアカウントでログインしていることがあり、他人の枠を出しかねない
- 共有フォルダが無ければ作らずに何もしない。パスを書き間違えたときに、同期されない場所へ書き続けないため
- ほかの機械から来た文字列（プラン名）は、制御文字を落としてから端末へ出す

## 自分の更新 (`STATUSLINE_SELF_UPDATE`・2026-12-27)

表示を直しても、ほかの機械は手で `git pull` するまで古い版のまま残る。止まっていた機械は、反映の作業からも漏れる。
`usage-fetch.cjs` の `selfUpdate()` は、値の取得が済んだあとに `origin/main` を見て、ただ早送りできるときだけ取り込む。

- **既定は無効。** 有効にすると `origin` に入ったものが確認なしで動くので、使う人が選ぶ
- `main` にいて、追跡しているファイルに変更が無いときだけ動く。作業中のツリーや、ほかのブランチの worktree には触らない。
  取得と試し運転には数秒かかるので、取り込む直前にもう一度確かめる
- 取り込みには `--no-overwrite-ignore` を付ける。付けないと git は、無視対象のファイル（`CLAUDE.local.md` など）を、
  上流が追跡し始めた同名のファイルで黙って上書きする
- **取り込む前に、新しい版の写しを動かしてみる**（`tryOut()`）。起動で落ちる版が入ると、どの機械でも表示が消え、直した版を取りに行く
  フェッチャも動かないので、自分では戻れない。一時フォルダに書き出し、一時の HOME で動かすので、本物の index・キャッシュ・ログインに触れず、通信もしない
- 動かすのは、**キャッシュの無い HOME と、この機械のキャッシュの写しを置いた HOME** の 2 回。値は機械ごとに違い（Codex の無い機械では
  `codex` が `null`）、作った機械では動いて、ほかの機械でだけ落ちる版がありうる。写しだけにすると、キャッシュが無いと取得を
  始めない版が通る（どちらも再現済み）
- **試して動かなかった版は、6 時間は試さない**（`SELF_RETRY_SEC`）。終わらないフェッチャの入った版を取得のたびに試すと、止める手段の無い
  プロセスが 5 分に 1 つずつ増える（再現済み）。二度と試さないことにすると、機械が重かっただけのときも、その版に進めなくなる。
  その版の記録（`rejected`）は、通信の失敗など、ほかの理由で終わった回にも書き継ぐ
- `.git` が同じフォルダに無いか、`origin` の名前が `claude-statusline` でなければ動かない。ファイルだけを dotfiles の repo などに
  置いている人の repo を動かさないため。名前は `git remote get-url` で見る（URL が複数あると、`git config` は取得に使わないほうを返す）
- git の環境変数のうち、repo の場所を指すもの（`git rev-parse --local-env-vars`）を外してから使う。git のフックの中などで始まった
  セッションには `GIT_DIR` が残っていて、そのままだと別の repo の `main` を動かした（再現済み）
- 結果は `~/.claude/statusline-self-update.json` に残す。失敗しても次の取得のときにまた試す。表示がそろわない機械は、まずこれを見る
- git がファイルを置き換えている最中に描くと、その回だけ空になる。5 本で描き続けながら 1064 回置き換えて、空になったのは 12 回。
  次の描画で戻り、手で `git pull` しても同じなので、対策はしていない

**これから出す版は、次の 3 つを守る。** 動いている古い版は、これだけを見て取り込むかを決める。守らない版は、自動では広がらない
（ほかのファイルの名前や数は変えてよい）。

1. リポジトリの直下に `statusline.cjs` がある
2. stdin の `model.display_name` をそのまま描いて、終了コード 0 で終わる（描画は例外を握りつぶして、フォルダ名だけの行を出す。何か出たことだけでは、動いたと分からない）
3. キャッシュが無いか古ければ、描画がフェッチャを起動し、`~/.claude/statusline-usage-cache.json` が書き直される

`selfUpdate()` 自体の故障は、試し運転では見つからない。壊れた版が入ると、表示は動いたまま、そこから先の版へ進まなくなる。
ここを変えたときは、下の試験で「変えた版から、その次の版へ進めること」まで見てから出す。

## Codex の枠 (5 行目・2026-12-25)

ChatGPT プランの枠を、Claude の行と Antigravity の行の間に足した。**この日より前の日付の節にある「5 行目」
（Antigravity）と「6 行目」（残額）は、今の 6 行目と 7 行目のこと。**

### どこから取るか

Codex CLI の `app-server`（標準入出力の 1 行 1 JSON）に、次の 3 つを送る。2 つ目の応答を受け取ったら終わらせる。

```
→ {"id":1,"method":"initialize","params":{"clientInfo":{"name":"claude-statusline","version":"1.0"}}}
→ {"method":"initialized"}
→ {"id":2,"method":"account/rateLimits/read"}
← {"id":2,"result":{"rateLimits":{"limitId":"codex","planType":"plus",
     "primary":{"usedPercent":0,"windowDurationMins":300,"resetsAt":1798223555},
     "secondary":{"usedPercent":0,"windowDurationMins":10080,"resetsAt":1798810355}, …}, …}}
```

応答の形は `codex app-server generate-json-schema --out <dir>` で確かめられる（`v2/GetAccountRateLimitsResponse.json`）。
codex-cli 0.180.0-alpha.5.1（ChatGPT のデスクトップ版に同梱）で確認したこと:

- 応答まで 0.4〜0.6 秒。会話（thread）を始めないので枠は減らず、MCP サーバーなどの子プロセスも起動しなかった
- **`~/.codex/auth.json` を自分で読んで API を叩く方法は採らない。** トークンの更新は CLI の仕事で、こちらが
  割り込むとデスクトップ版をログアウトさせうる（Claude 側で自前のリフレッシュをしないのと同じ理由）
- どちらの枠が 5 時間かは `primary` / `secondary` では決めず、`windowDurationMins` で見分ける
- `rateLimitsByLimitId` に別の枠が並ぶことがあるが、使うのは Codex 本体の `rateLimits` だけ
- `--log-dir` を渡さないと、ログが `~/.codex` の SQLite に混ざる。一時ディレクトリの `claude-statusline-codex` へ
  向ける。4 回続けて実行しても約 49KB のままだった
- 未ログインでは `account/rateLimits/read` がエラーを返す（`not_logged_in`）。ブラウザは開かない
- cmux は `codex` のラッパーを `~/.cmuxterm/cmux-cli-shims/` に置いて `PATH` の先頭に足す。`agy` と違って
  `cmux.app` の外にあるので、両方の場所を飛ばす

Windows では `PATH` と `~/.local/bin` の `codex.exe` だけを探す。Windows での取得は確かめていない。

### キャッシュの形（`codex`・足しただけ）

```json
"codex": {"plan":"plus","windows":[{"minutes":300,"used":0,"resetsAt":1798223555},{"minutes":10080,"used":0,"resetsAt":1798810355}],
          "lastSuccessAt":1798206477,"lastAttemptAt":1798206477,"status":"ok"}
```

`status` の種類と、失敗したときに前回の値を残す考え方は `antigravity` と同じ（下の節）。

## Antigravity の枠 (6 行目・2026-12-11)

### どこから取るか

`agy usage --json`（Antigravity CLI 1.5.28 で確認）。応答の形は次のとおりで、フェッチャは
`groups[].name` と `buckets[].window` / `remaining_fraction` / `reset_time` だけを使う。

```json
{"status":"SUCCESS","command":{"name":"usage","data":{"description":"…","groups":[
  {"name":"Gemini Models","buckets":[
    {"id":"gemini-weekly","window":"weekly","remaining_fraction":0.59,"reset_time":"2026-12-18T06:03:04Z"},
    {"id":"gemini-5h","window":"5h","remaining_fraction":0.76,"reset_time":"2026-12-11T11:03:00Z"}]},
  {"name":"Claude and GPT models","buckets":[ … ]}]}}}
```

- 1 回 5〜6 秒かかる。描画の中では実行できないので、Anthropic・残額と同じく背景フェッチャで取る。
  他の取得と `Promise.all` で並べるので、フェッチャ全体の所要は `agy` の 5〜6 秒に揃う
- まだ使っていない枠には `reset_time` が無い。表示ではリセット時刻を省く
- グループ内のモデル（Gemini 系 / Claude・GPT 系）は 5 時間枠と週次枠を共有し、トークンの費用に比例して減る。
  Antigravity の Claude の枠は Claude Code（4 行目）の枠とは別勘定
- **プラン名（Pro など）は応答に無い。** ローカルのファイルにもログにも無く、取れるのは非公開 API だけだったので、
  `STATUSLINE_AG_PLAN` で手で名乗る形にした
- 使わないグループは `STATUSLINE_AG_HIDE`（表示名か元の名前・カンマ区切り）で表示から外す（2026-12-12）。
  外すのは表示だけで、背景フェッチャはキャッシュに全グループを書き続ける（キャッシュはほかのツールも読むため）
- `agy` は実行のたびに `~/.gemini/antigravity-cli/log` へログファイルを 1 つ作る。5 分ごとに増えないよう、
  `--log-file /dev/null` を付ける（付けると増えないことを実行の前後で数えて確認した）
- 未ログインでは stderr に `Please sign in to view account usage…` を出して exit 1。ブラウザは開かない
- cmux は `cmux.app/Contents/Resources/bin/agy` というラッパーを `PATH` に置く。これは飛ばして本物を探す

### Windows で分かったこと (2026-12-11・Windows 11 / Node 24.12)

- **`--log-file` に NUL デバイスを渡すと起動前に失敗する。** Node の `os.devNull` は Windows では `\\.\nul` で、
  `agy` はログの親ディレクトリを作ろうとして `mkdir \\.\nul: The system cannot find the path specified` で終わる
  （exit 1・stderr にサインインの文言が無いので、フェッチャは `error` と判定していた）。Windows だけ
  `%TEMP%\claude-statusline-agy.log` へ向ける。2 回続けて実行しても大きさは約 9KB のままで、追記ではなく上書きされる
- **インストール先は `%LOCALAPPDATA%\agy\bin\agy.exe`。** インストーラは `PATH` にも足すが、インストールより前から
  動いている Claude Code の子には届かないので、`PATH` より先にこの場所を直接見る
- **SSH 越しでは、ログイン済みでも `not_logged_in` になる。** `agy` のログに `OS credential manager unavailable
  (A specified logon session does not exist…)` と `Using file-based token storage because SSH session detected` が出る。
  SSH のログオンでは資格情報マネージャーを読めないため。Windows の 5 行目は、画面上の端末で動く Claude Code から確かめる

### キャッシュの形（`antigravity`・足しただけ）

```json
"antigravity": {"groups":[{"name":"Gemini Models","buckets":[{"window":"5h","used":24.4,"resetsAt":1796984961}, …]}, …],
                "lastSuccessAt":1796966956,"lastAttemptAt":1796966956,"status":"ok"}
```

`status` は `ok` / `not_installed` / `not_logged_in` / `timeout` / `error` / `schema`。失敗しても `groups` と
`lastSuccessAt` は前回のまま残す（Anthropic 側と同じ）。`agy` が無く前回値も無いときだけ `null`。
本体は `lastSuccessAt` から `STALE_SEC` 以上経っていれば薄く落とし、`not_logged_in` と `schema` のときだけ理由を添える
（時間が経てば直る `timeout` / `error` には付けない）。

## ロゴ画像 (4〜6 行目の先頭・2026-12-11)

### 仕組み

Kitty の画像方式の **Unicode プレースホルダ**を使う。

1. 画像を端末へ送る: `ESC _G a=T,U=1,f=100,t=f,i=<番号>,c=2,r=1,q=2;<PNG のパスの base64> ESC \`
   （`t=f` はファイルの場所を渡す方式。端末が自分でファイルを読むので 1 回 100 バイト台）
2. 本体は、行の先頭に `U+10EEEE` + 結合文字（行 0・列 0 / 列 1）の 2 文字を、前景色 = 画像の番号で出す。
   端末はその 2 マスに画像を描く

### 調べて分かったこと（Claude Code 2.1.345 / cmux 0.65.2 内蔵の Ghostty 1.3.2）

- **本体の stdout に 1. の命令を混ぜても届かない。** Claude Code が取り除く（画像は出ず、行の幅も変わらなかった）
- **プレースホルダ文字は取り除かれずに端末まで届く**（`cmux read-screen` で `U+10EEEE U+0305 U+0305 …` を確認）
- **`/dev/tty` は開けない。** Claude Code はステータスラインを制御端末なしで起動する（`ENXIO`）
- 親をたどると、Claude Code 本体が端末（`/dev/ttysNNN`）を持っている。そこへ 1. を直接書くと、
  プレースホルダの位置にロゴが描かれた（スクリーンショットで確認）
- statusline の親（`sh`）を起点に親をたどると、送り手が `ps` を叩く頃には `sh` が終わっていてたどれないことがある。
  Claude Code が子へ渡す env の `CLAUDE_PID` を起点にする
- `q=2` を付けないと端末が返事を返し、それが Claude Code の入力に混ざる

### 位置と大きさを揃える (2026-12-11)

最初は 64px の正方形のロゴを送り、`ロゴ + 空白 + 文字` と描いていた。実機（Retina・1 マス ≒ 17×35px）で測ると、
ほかの行の記号（幅 24px・マスの左端から）に比べて、次のようにずれていた。

- ロゴの後ろの文字が 1 マス右へずれる。ロゴの 2 マスが「記号 1 マス + 空白 1 マス」と同じ幅なのに、さらに空白を足していたため
- ロゴが右に寄って大きい。端末は画像を 2 マスの枠に縦横比を保って収め、**中央に描く**。正方形の画像は 34px 四方で中央に出た
  （Claude は余白の無い画像で 32px、記号は 24px）

直し方は 2 つ。ロゴの後ろの空白をやめる（絵文字は 2 マスなので、そのときだけ空白を足す）。PNG を 2 マスの枠より
横長（横:縦 = 1.3:1）に作り、ロゴを左寄せ・幅の約 7 割に置く。横長にしておけば、端末は横幅を 2 マスちょうどに合わせて
縦を中央に置くので、横の位置はフォントによらず決まる（1 マスの縦横比が 0.42〜0.62 の範囲なら、枠の縦横比は 1.3 より小さい）。

### なぜ送り手を分けたか

親をたどるには `ps` を起動する（1 回 10〜50ms）。描画の中では起動せず、本体はマーカー
（`<tmpdir>/claude-statusline-logos/<session_id>`）の mtime だけを見て、送り直しの時期なら `logo-send.cjs` を
detached で起動する。送り手は見つけた端末と pid をマーカーへ書き、持ち主が生きている間は 2 回目から `ps` を省く。

端末が画像を捨てる条件（画面の全消去・リセットなど）をすべては確かめていない。確かめられなかったので、
**既定 60 秒ごとに送り直す**（消えても最長 60 秒で戻る）。

### 5 行目の Gemini のロゴ (2026-12-12)

5 行目は、行頭の印（Antigravity のロゴか記号）が何の行かを示すので、プラン名だけを出す（`AG Pro` → `Pro`。
4 行目の `Max` と同じ形）。グループ名 `Gemini` は、`gemini.png`（画像の番号 `0x5C0003`）があればロゴに置き換える。
`Claude/GPT` は Claude のロゴ（4 行目と同じ `0x5C0001`）と OpenAI のロゴ（`openai.png`・`0x5C0004`）を並べる。
並べたロゴが 1 つでも出せないときは名前のまま（片方だけロゴだと何のグループか分かりにくい）。
置き換えるのは表示名と `LOGOS` のキーの並びの対応表（`AG_GROUP_LOGO`）にあるものだけで、無いグループは名前のまま。
ロゴは行頭と同じく 2 マスで、後ろの空白は画像の右の余白が兼ねる。古い値で薄く落とすときも、ロゴは色のまま
（画像は薄くできない）で、数字だけを薄くする。送り手は `LOGOS` を全部送るので、送る側の変更は無い。

### 出す条件

`TERM_PROGRAM=ghostty` のときと、`TERM_PROGRAM=Orca` で `ORCA_IMAGE_PROTOCOL=kitty` のとき（下の「Orca でのロゴ」）。
対応していない端末ではプレースホルダが豆腐になるので、確かめていない端末へは自動では広げない。
tmux の中では `TERM_PROGRAM=tmux` になるので出ない（tmux は素通しの設定が要るため）。
Windows では、Orca の条件に加えて `CLAUDE_PID` があるときだけ出す（下の「Windows でのロゴ」）。
ロゴの PNG はリポジトリに入れない（各社の商標）。無ければ記号に戻る。

### Orca でのロゴ (2026-12-12)

Orca（1.4.277 / 1.4.304）の端末は xterm.js で、画像のアドオンが Kitty の画像方式と Unicode プレースホルダ
（`U=1`・`U+10EEEE`）に対応している。アプリの中身（`addon-image-*.js` と本体）を読んで分かったこと:

- **`t=f` で読むファイルに制限がある。** そのペインの作業フォルダか一時フォルダ（`os.tmpdir()`・`/tmp`・
  `/private/tmp`）の中にあり、シンボリックリンクでもハードリンクでもない普通のファイルだけを読む。
  `~/.claude/statusline-logos` は外れる。送り手は PNG を `<tmpdir>/claude-statusline-logos/img/` へ写し
  （元と大きさか更新時刻が違うときだけ作り直す）、その場所を送る。Ghostty にも同じ写しを送る
- ファイルを読むのは、**端末が動いている機械**の Orca。画面が別の機械にあっても（別の機械の端末を手元の
  Orca で見るなど、Orca の環境越し）、写しと端末は同じ機械にあるので届く
- 画像は Ghostty と同じく、2 マスの枠に縦横比を保って収め、中央に描く。PNG の形（1.3:1・左寄せ）はそのまま使える
- `ORCA_IMAGE_PROTOCOL=kitty` は、Orca が画像の方式を有効にしてエージェントを起動したときに子へ渡す。
  Orca のエージェントとして起動した Claude Code には付くが、普通のターミナルのペインには付かなかった。
  付いていないペインで手で起動した Claude Code では、記号のまま（`STATUSLINE_LOGOS=on` で強制できる）

### Windows でのロゴ (2026-12-12)

最初は Windows では出さないことにしていた（12-12 午前）。送り手は `ps` と `/dev/tty*` で Claude Code の端末を
探すが、Windows にはどちらも無く、プレースホルダだけが届いて 2 マスが空白になったため。実機（Windows 11・
Orca 1.4.304）で次の 3 つを確かめて、Orca の中では出すようにした。

1. **Kitty の命令は ConPTY を素通しする。** Orca の Windows の端末は、同梱の ConPTY（OpenConsole 1.23）を通る。
   ペインの中から `t=f` の命令とプレースホルダを書くと、ロゴが描かれた（目で確認）。問い合わせ（`a=q`）にも
   Orca が `OK` を返した
2. **別のプロセスから Claude Code のコンソールへ書ける。** Windows には端末のファイルが無いので、
   `FreeConsole` → `AttachConsole(<pid>)` → `CreateFile("CONOUT$")` → `WriteFile` でつなぐ。Node だけでは
   この API を呼べないので、Windows に必ずある PowerShell 5.1 の `Add-Type` で呼ぶ（`logo-send-win.ps1`）。
   detached の送り手から下請けを起動して書き、問い合わせに `OK` が返ることで、命令が Orca まで届くのを確かめた。
   1 回 0.4 秒前後（PowerShell の起動と `Add-Type` の分）。送り手は detached なので描画は待たない
3. **Claude Code は statusline に `CLAUDE_PID` を渡す。** statusline は Git Bash の `sh` から起動されるので、
   親（`process.ppid`）は `sh` で、送り手が動くころには終わっている。つなぐ先は `CLAUDE_PID`（Claude Code 本体）。
   `CLAUDE_PID` が無いと書く先が分からないので、そのときは出さない

Windows では端末を探さないので、マーカーの `tty` は `null` になる。写し（`%TEMP%\claude-statusline-logos\img\`）は
macOS と同じく一時フォルダにあり、Orca の制限（作業フォルダか一時フォルダ）に収まる。Windows Terminal などの
ほかの端末は確かめていないので、自動では出さない。

## README の画像 (`assets/statusline.png`)

実画面のキャプチャは個人のパス・プラン・残額が写るので使わない。2026-12-11 から、**架空の値を本物の
`statusline.cjs` に渡した出力**を HTML に写し、ヘッドレスの Chrome で撮っている（それまでは画像生成 AI で
描いた図で、文字や色が実際の出力と食い違うことがあった）。

1. 一時的な HOME に、架空の値のキャッシュ（`Max` / 5h 12% / 7d 31% / `Fable 2%`、Antigravity は
   Gemini 5h 24%・7d 41%、Codex は `Plus`・5h 8%・7d 15%、残額は `OR $32.5` / `RP $12.3` / `Anlas 2400 (無料枠 残り72%)`）と、`~/src/my-project`（ブランチ `main`）
   の git リポジトリを作る。外注の矢印用に `GLM 5.2 · Novita` の event を 1 行置く
2. 時刻の表示が毎回同じになるよう、`Date` を固定する小さなスクリプトを `node -r` で先に読み込んで描く。
   `STATUSLINE_LOGOS=off`（ロゴは 5 で HTML 側に入れる）・`STATUSLINE_USAGE_TTL_SEC` を大きくして背景取得を起こさない
3. 出力の SGR（`38;5;n`・`38;2;r;g;b`・`2`・`4`）を span の色に写し、JetBrainsMono Nerd Font で描いた HTML を
   `--force-device-scale-factor=2` で撮る
4. 端末の枠の右に注記の列を並べる（2026-12-12）。3 行目の矢印・5〜7 行目に「← 任意 …ときだけ」を置き、
   Codex・Antigravity や外部の API を使う人向けの表示だと分かるようにする。枠と注記を横並び（flex）にし、注記の各行の高さを
   端末の行と同じ 30px にそろえる。広めの窓（1400×352）で撮って、右の余白を切り詰める
5. ロゴを入れる（2026-12-12）。画像は実際の画面と同じ見た目にするため、4〜6 行目の先頭の記号（と後ろの空白）と
   6 行目の `Gemini`・`Claude/GPT`（と後ろの空白）を、ロゴの PNG に置き換える。PNG は HTML に data URI で埋め込み、
   幅 `2ch`（2 マス）・高さは縦横比のまま・`vertical-align: middle` にする（端末が 130×100 の PNG を 2 マスに収めるのと同じ）。
   ロゴの PNG そのものは従来どおりリポジトリに入れない（撮った画像の中にだけ写る）

## 主ツリーの運用違反表示 (2 行目)

「主ツリーは常に既定ブランチ (main)」「linked worktree は既定ブランチを掴まない」という運用の**違反だけ**を
赤＋警告記号で出す。正常時の見た目は従来どおり (緑のブランチ名)。

- `主ツリー≠main` … 主ツリー (`.git` が実ディレクトリのツリー) が既定ブランチ以外にいる。cmux の全ワークスペース・
  仕事用アカウント・launchd が同じ状態を見ている
- `worktree が main を保持` … linked worktree (`.git` が `gitdir:` を書いたファイル) が既定ブランチにいる。
  主ツリーは既定ブランチへ戻れなくなっている

2026-09-02、主ツリーが 10 日間 feat ブランチのままだったが、ブランチ名を正しく出していただけでは異常が正常に
見えて誰も気づかなかった。**正しい表示と、異常が伝わる表示は別物。**

判定は **git を叩かず fs だけ**で行う (`treeRole()`)。描画は毎秒数回走るので git 起動を増やさない
(実測: 変更前後で差なし)。既定ブランチは `refs/remotes/origin/HEAD` → `main` → `master` の順
(packed-refs も見る)。判定できなければ従来表示 (fail-open)。

同時に `C.red` を定義した。以前から `NAI 停止`（現 `Anlas 契約切れ`）が `C.red` を参照していたが未定義で、
`undefined` の文字列がそのまま出ていた。

## 変更手順

1. **見える化**: 変更前にモック描画で現状を把握する。色は `sed 's/\x1b\[[0-9;]*m//g'` で除去すると構造だけ確認できる
2. **最小改修**: 該当の定義・関数のみ変更する。関係ない箇所は触らない
3. **整合性確認**: 実端末で表示を確認する。異常系（キャッシュ不在・ディレクトリ不在・旧形式キャッシュ）も必ず通す

## テスト

```sh
# 基本
echo '{"model":{"display_name":"Opus 5"},"effort":{"level":"xhigh"},"workspace":{"current_dir":"/tmp/demo","repo":{"name":"demo"}},"context_window":{"used_percentage":75},"rate_limits":{"five_hour":{"used_percentage":40,"resets_at":0}},"pr":{"number":42}}' | node statusline.cjs

# プラン種別・週間枠・残額まで出す（要 Keychain ログイン + OPENROUTER_API_KEY）
node usage-fetch.cjs && cat ~/.claude/statusline-usage-cache.json

# 外注経路の矢印（session_id を s2 に変えると消える。claude_session_id を消すとどちらでも出る）
D=$(mktemp -d)
python3 -c "import json,datetime;ts=datetime.datetime.now(datetime.timezone.utc).isoformat();\
print(json.dumps({'timestamp':ts,'payload':{'backend':'openrouter','model':'z-ai/glm-5.2','provider':'Novita','claude_session_id':'s1'}}))" \
  > "$D/events_$(date +%F).jsonl"
echo '{"session_id":"s1","model":{"display_name":"Opus 5"},"workspace":{"current_dir":"/tmp/demo"},"context_window":{"used_percentage":38}}' \
  | STATUSLINE_EVENTS_DIR="$D" node statusline.cjs
```

必ず通すパターン: ①外注なし ②窓内に外注あり ③別モデルへの外注 ④窓外（矢印が消える）
⑤除外対象の事業者のみ（矢印が出ない）⑥イベントディレクトリ不在 ⑦`openrouter` を含まない旧キャッシュ。
セッションの絞り込みは、変更前の `statusline.cjs` と同じ入力で並べて差分を見る。
⑧自分のセッションの外注（出る）⑨別セッションの外注だけ（出ない）⑩`null` の外注だけ（出ない）
⑪自分の外注の後ろに `null` と別セッションの外注が続く（自分の外注が出る）⑫自分は窓外で `null` が窓内（出ない）
⑬自分の生成中（`⋯`）と別セッションの生成中（出ない）⑭空文字（出ない）⑮stdin に `session_id` が無い
（キー無しの行だけ出る）⑯キー無しの行は ②〜⑤ とも変更前と同じ表示になる。

古さ表示は、キャッシュを退避してから `anthropic.lastSuccessAt` を巻き戻して確認する。

```sh
C=~/.claude/statusline-usage-cache.json; cp "$C" /tmp/cache.bak
IN='{"workspace":{"current_dir":"/tmp"},"rate_limits":{"five_hour":{"used_percentage":59,"resets_at":0}}}'
back() { python3 -c "
import json,os,sys,time
p=os.path.expanduser('~/.claude/statusline-usage-cache.json'); j=json.load(open(p))
now=int(time.time())
j['anthropic']={'lastSuccessAt':now-int(sys.argv[1]),'lastAttemptAt':now,'status':sys.argv[2],'cooldownUntil':None,'failures':0}
json.dump(j,open(p,'w'))" "$1" "$2"; echo "$IN" | node statusline.cjs | sed 's/\x1b\[[0-9;]*m//g' | sed -n 4p; }
back 108000 token_expired   # 30時間前 (token 期限切れ・claude -p で復帰)
back 2700   http_429        # 45分前 (レート制限)
back 10800  network         # 3時間前（理由は出さない）
back 1740   ok              # しきい値直下 → 何も出ない
cp /tmp/cache.bak "$C"
```

必ず通すパターン: ①正常 ②期限切れ（1 回も叩かない）③トークン無し ④クールダウン中
⑤429 の `retry-after` 尊重 ⑥連続失敗の指数バックオフと上限 ⑦復旧で `failures` が 0 に戻る
⑧`anthropic` キーを持たない旧キャッシュ ⑨キャッシュ不在。

`claude -p` の起動経路は、本物のトークンに触れないよう**テスト用の Keychain 項目**と偽の `claude` で通す。
`STATUSLINE_KEYCHAIN_SERVICE` はこのためだけの上書きで、README には載せていない。

```sh
C=~/.claude/statusline-usage-cache.json; cp "$C" /tmp/cache.bak
SVC="Claude Code-credentials-sltest"; now=$(( $(date +%s) * 1000 ))
item() { j=$(printf '{"claudeAiOauth":{"accessToken":"x","refreshToken":"x","expiresAt":%s,"refreshTokenExpiresAt":%s}}' "$1" "$2")
  security add-generic-password -U -a "$USER" -s "$SVC" -X "$(printf '%s' "$j" | xxd -p | tr -d '\n')"; }
FAKE=$(mktemp); printf '#!/bin/bash\n[ -n "$FAKE_SLEEP" ] && exec sleep "$FAKE_SLEEP"\necho "$@ | config_dir=${CLAUDE_CONFIG_DIR-unset} env_token=${CLAUDE_CODE_OAUTH_TOKEN+set}" >> /tmp/fake-claude.log\nexit ${FAKE_EXIT:-0}\n' > "$FAKE"; chmod +x "$FAKE"
run() { env STATUSLINE_KEYCHAIN_SERVICE="$SVC" STATUSLINE_CLAUDE_BIN="$FAKE" STATUSLINE_REFRESH_INTERVAL_SEC=1 "$@" node usage-fetch.cjs; sleep 1
  python3 -c "import json,os;j=json.load(open(os.path.expanduser('$C')));print(j['anthropic']['status'],j['anthropic'].get('refresh'))"; }
item $((now-3600000)) $((now+86400000)); run                    # token_expired {'result': 'still_expired'}（偽 claude は呼ばれる）
run STATUSLINE_REFRESH_INTERVAL_SEC=1800                         # 間隔内 → 偽 claude は呼ばれず、記録もそのまま
run FAKE_EXIT=3                                                  # exit_3
run FAKE_SLEEP=30 STATUSLINE_REFRESH_TIMEOUT_MS=2000             # timeout
run STATUSLINE_CLAUDE_BIN=/nonexistent/claude                    # no_binary
run STATUSLINE_CLAUDE_BIN=                                       # disabled
run CLAUDE_CONFIG_DIR=/tmp/other CLAUDE_CODE_OAUTH_TOKEN=x; tail -1 /tmp/fake-claude.log
#   → 引数の末尾が --setting-sources project,local、config_dir=unset、env_token= が空（子に渡っていない）
item $((now-3600000)) $((now-1000)); run                        # refresh_token_expired（呼ばれない）→ 4 行目に「ログイン期限切れ・claude auth login で復帰」
security delete-generic-password -a "$USER" -s "$SVC"; cp /tmp/cache.bak "$C"
```

「起動後に本当に復帰する」経路は、偽 `claude` の中で本物の項目をテスト項目へコピーすると通る
（`security find-generic-password -s "Claude Code-credentials" -w` → hex → `add-generic-password -U`）。
同じ実行内で `status: ok` になり `refresh.result = refreshed` が残る。

ログインの期限の予告は、キャッシュの `anthropic.loginExpiresAt` を書き換えて確認する（上の `back` と同じく、
先にキャッシュを退避する）。引数は遅いほうの終わりまでの秒数で、表示は 3 日（259200 秒）引いた残りになる。

```sh
left() { python3 -c "
import json,os,sys,time
p=os.path.expanduser('~/.claude/statusline-usage-cache.json'); j=json.load(open(p))
now=int(time.time())
j['anthropic']={'lastSuccessAt':now,'lastAttemptAt':now,'status':'ok','cooldownUntil':None,'failures':0,'loginExpiresAt':now+int(sys.argv[1])}
json.dump(j,open(p,'w'))" "$1"; echo "$IN" | node statusline.cjs | sed 's/\x1b\[[0-9;]*m//g' | sed -n 4p; }
left 777600   # 早ければ 6 日後 → 何も出ない
left 648000   # ログイン残り 4日（黄）
left 331200   # ログイン残り 20時間（赤）
left 72000    # ログイン残り わずか（赤）
cp /tmp/cache.bak "$C"
```

必ず通すパターン: ㉒残りがしきい値より長い（出ない）㉓しきい値以内（黄）㉔1 日未満・3 日の幅の中（赤）
㉕期限切れ（予告は消え、古さの理由が「ログイン期限切れ」になる）㉖`loginExpiresAt` の無いキャッシュ・`null`
（変更前と同じ表示）㉗フェッチャが成功・期限切れ・429・応答形式の変化のどの経路でも `loginExpiresAt` を書く。

必ず通すパターン: ⑩期限切れ→起動→書き戻し後に同じ実行で取得 ⑪間隔内は再起動しない
⑫refresh token 切れは起動しない ⑬無効化 ⑭タイムアウト・異常終了・バイナリ不在で落ちない
㉑`CLAUDE_CONFIG_DIR` と `CLAUDE_CODE_OAUTH_TOKEN` を立てて起動しても偽 `claude` には渡らず、
引数に `--setting-sources project,local` が付く。

プラン名（`planName`）は、profile の応答を変えて通す。ネットワークへ出さずに済むよう、`fetch` を差し替える
preload を `node --require` で読ませ、HOME を一時ディレクトリへ向けて偽のトークンを置く
（Keychain は `STATUSLINE_KEYCHAIN_SERVICE` を存在しない名前にして外す）。実キャッシュにも触れない。

```sh
F=/tmp/fake-fetch.cjs
cat > "$F" <<'EOF'
globalThis.fetch = async (url) => {
  const p = new URL(String(url)).pathname;
  const ok = (b) => new Response(JSON.stringify(b), { status: 200 });
  if (p === '/api/oauth/usage') return ok({ limits: [{ kind: 'weekly_all', percent: 17, resets_at: null, is_active: true }] });
  if (p === '/api/oauth/profile') return ok({ organization: { rate_limit_tier: 'default_claude_max_20x', plan_display_name: 'Ultra' } });
  return new Response('', { status: 404 });
};
EOF
H=$(mktemp -d); mkdir -p "$H/.claude"
printf '{"claudeAiOauth":{"accessToken":"x","expiresAt":%s}}' $(( ($(date +%s) + 3600) * 1000 )) > "$H/.claude/.credentials.json"
env -u STATUSLINE_ENV_FILE HOME="$H" STATUSLINE_KEYCHAIN_SERVICE=none STATUSLINE_CLAUDE_BIN= node --require "$F" usage-fetch.cjs
python3 -c "import json,sys;j=json.load(open(sys.argv[1]));print(j['tier'], j.get('planName'))" "$H/.claude/statusline-usage-cache.json"
# → default_claude_max_20x Ultra
echo '{"workspace":{"current_dir":"/tmp"},"rate_limits":{"seven_day":{"used_percentage":17,"resets_at":0}}}' \
  | env -u STATUSLINE_EVENTS_DIR HOME="$H" node statusline.cjs | sed 's/\x1b\[[0-9;]*m//g' | tail -1
# → 󰜦 Ultra │ 7d 17%
rm -rf "$H" "$F"
```

必ず通すパターン: ⑮表示名あり（`planName` の名前が出る）⑯表示名なし（`planName: null` → tier から
`Ultra` / `Max`）⑰`planName` を持たない旧キャッシュ（TTL 内でも 1 回だけ profile を取り直し、次の実行では叩かない）
⑱profile の失敗（キー無しのまま・`tier` は前回値・次の実行で取り直す）⑲制御文字が落ちる
⑳キャッシュ無し（`~/.claude.json` の `planDisplayName` を薄く出す）。どの場合も `tier` は識別子のまま変わらないこと。

5h / 7d の選び方は、一時的な HOME で通す（控えの時刻は `touch` で変える）。

```sh
H=$(mktemp -d); mkdir -p $H/.claude; now=$(date +%s); at=$((now+86400))
echo "{\"planName\":\"Ultra\",\"weekly_all\":{\"percent\":24,\"resets_at\":$at},\"anthropic\":{\"lastSuccessAt\":$((now-60)),\"status\":\"ok\"}}" > $H/.claude/statusline-usage-cache.json
r() { echo "{\"session_id\":\"t\",\"cost\":{\"total_api_duration_ms\":$2},\"rate_limits\":{\"seven_day\":{\"used_percentage\":$1,\"resets_at\":$at}}}" \
  | env HOME=$H node statusline.cjs | sed 's/\x1b\[[0-9;]*m//g' | tail -1; }
r 34 1                                                          # 34%（いま届いた）
touch -t 202601010000 $H/.claude/statusline-live/*; r 34 1      # 24%（届いたのは取得より前）
r 34 2                                                          # 34%（使用率は同じでも、新しい応答が届いた）
```

必ず通すパターン: ㉘`rate_limits` 無し（キャッシュ）㉙控えが取得より古い（キャッシュ。値が下がっていても）㉚控えが取得より新しい
（stdin。値が下がっていても）㉛控えは古いが API の時間が増えた（stdin）㉜控えが無い・壊れている・書けない・`session_id` が無い（stdin）
㉝キャッシュが古い（薄く落ち、経過時間が付く。プラン種別が取れていなくても）㉞`CLAUDE_CONFIG_DIR` あり（変更前と同じ表示）
㉟リセット時刻を過ぎた枠（0%・時刻なし）・`session` が `null`（5h は出ない）・壊れた値（落ちない）
㊱片方だけリセット時刻を過ぎている（過ぎていないほう。控えが無くても）㊲控えが取得より古く、`session` / `weekly_all` が `null`
（stdin の枠がリセット時刻の前なら残り、過ぎていれば消える）㊳同じ `session_id` を 2 つの `CLAUDE_PID` で交互に描く（取得のあとは、どちらもキャッシュの値）
㊴取得が長引く（`STATUSLINE_AGY_BIN` に 4 秒待つスクリプトを置き、その間に stdin を届ける。取得のあとは、取れた値）
㊵キャッシュが無いうちに描いたあとで、最初の取得が届く（取れた値）。

主ツリーの運用違反表示は、一時リポジトリで次を通す (色は `sed 's/\x1b\[[0-9;]*m//g'` で除去して構造を見る):

```sh
D=$(mktemp -d); git init -q -b main "$D" && git -C "$D" commit -q --allow-empty -m init
git -C "$D" branch feat/x && git -C "$D" worktree add -q "$D-feat" feat/x
r() { printf '{"workspace":{"current_dir":"%s","repo":{"name":"t"}}}' "$1" | node statusline.cjs | sed -n 2p; }
r "$D"                                   # ① 主ツリー main → 緑
git -C "$D" switch -q feat/x 2>/dev/null || { git -C "$D" branch feat/y; git -C "$D" switch -q feat/y; }
r "$D"                                   # ② 主ツリー feat → 赤「主ツリー≠main」
r "$D-feat"                              # ③ worktree feat → 緑
git -C "$D" worktree add -q "$D-main" main
r "$D-main"                              # ④ worktree が main → 赤「worktree が main を保持」
r "$D/sub" 2>/dev/null; r /tmp           # ⑤ サブディレクトリでも判定 / git 外は行ごと消える
```

### Antigravity の取得（一時的な HOME で本物のキャッシュに触れない）

```sh
H=$(mktemp -d); mkdir -p $H/.claude; S=$(mktemp -d)
f() { env -u STATUSLINE_ENV_FILE HOME=$H STATUSLINE_KEYCHAIN_SERVICE=none STATUSLINE_CLAUDE_BIN= "$@" node usage-fetch.cjs
      node -e 'console.log(JSON.stringify(require(process.argv[1]).antigravity))' $H/.claude/statusline-usage-cache.json; }
printf '#!/bin/sh\nHOME=%s exec %s/.local/bin/agy "$@"\n' "$HOME" "$HOME" > $S/agy-real; chmod +x $S/agy-real
f STATUSLINE_AGY_BIN=$S/agy-real                       # ① status ok・グループ 2 つ
f STATUSLINE_AGY_BIN=$HOME/.local/bin/agy              # ② 一時 HOME は未ログイン → not_logged_in・groups は①のまま
printf '#!/bin/sh\nsleep 5\n' > $S/slow; chmod +x $S/slow
f STATUSLINE_AGY_BIN=$S/slow STATUSLINE_AGY_TIMEOUT_MS=1000   # ③ timeout・groups は①のまま
f STATUSLINE_AGY_BIN=/nonexistent                      # ④ not_installed・groups は①のまま
rm $H/.claude/statusline-usage-cache.json; f STATUSLINE_AGY_BIN=   # ⑤ 前回値なしの not_installed → null
```

### Codex の取得（同じく一時的な HOME で）

`H` と `S` は上と同じ。`CODEX_HOME` で本物のログインを読ませる。

```sh
g() { env -u STATUSLINE_ENV_FILE HOME=$H STATUSLINE_KEYCHAIN_SERVICE=none STATUSLINE_CLAUDE_BIN= STATUSLINE_AGY_BIN= "$@" node usage-fetch.cjs
      node -e 'console.log(JSON.stringify(require(process.argv[1]).codex))' $H/.claude/statusline-usage-cache.json; }
g CODEX_HOME=$HOME/.codex                              # ① status ok・plan と windows 2 つ
mkdir -p $S/empty; g CODEX_HOME=$S/empty               # ② not_logged_in・windows は①のまま
g STATUSLINE_CODEX_BIN=$S/slow STATUSLINE_CODEX_TIMEOUT_MS=1000   # ③ timeout
g STATUSLINE_CODEX_BIN=/nonexistent                    # ④ not_installed
printf '#!/bin/sh\nexit 2\n' > $S/die; chmod +x $S/die; g STATUSLINE_CODEX_BIN=$S/die   # ⑤ error（応答の前に終わる）
rm $H/.claude/statusline-usage-cache.json; g STATUSLINE_CODEX_BIN=   # ⑥ 前回値なしの not_installed → null
```

### Anlas の無料枠（一時的な HOME と、差し替えた `fetch` で）

```sh
H=$(mktemp -d); mkdir -p $H/.claude
cat > $H/fake.cjs <<'EOF'
globalThis.fetch = async (u) => String(u).endsWith('/user/subscription')
  ? new Response(process.env.NAI, { status: 200 }) : new Response('', { status: 404 });
EOF
n() { env -u STATUSLINE_ENV_FILE -u STATUSLINE_SHARE_DIR -u STATUSLINE_SELF_UPDATE HOME=$H NOVELAI_API_KEY=x STATUSLINE_KEYCHAIN_SERVICE=none STATUSLINE_CLAUDE_BIN= \
        STATUSLINE_AGY_BIN= STATUSLINE_CODEX_BIN= NAI="{\"tier\":$1,\"active\":true,\"trainingStepsLeft\":{\"fixedTrainingStepsLeft\":2000,\"purchasedTrainingSteps\":400}$2}" \
        node --require $H/fake.cjs usage-fetch.cjs
      echo '{}' | env -u STATUSLINE_SHARE_DIR HOME=$H node statusline.cjs | sed 's/\x1b\[[0-9;]*m//g' | tail -1; }
n 3 ',"usage":{"percent":72,"isNegative":false}'   # ① Anlas 2400 (無料枠 残り72%)
n 3 ',"usage":{"percent":3,"isNegative":true}'     # ② 残り0%
n 2 ',"usage":{"percent":0,"isNegative":false}'    # ③ Opus でない → 括弧なし
n 3 ''                                             # ④ usage の無い応答 → 括弧なし
```

ほかに通すパターン: 100% を超える値、付与分が 0 で「(購入分)」と並ぶとき、契約切れ（括弧なし）、取得の失敗（前回の値が残る）、
45 分前の値（括弧ごと薄く落ちる）、しきい値の境（残り 70・69・40・39・10・9%）、数でない `freePercent`（括弧なし・落ちない）、
`freePercent` の無いキャッシュ（前の版と 1 バイトも違わない）。

### 機械の間の共有（一時的な HOME と共有フォルダで）

```sh
H=$(mktemp -d); mkdir -p $H/.claude $H/share/usage; now=$(date +%s)
echo '{"openrouter":null}' > $H/.claude/statusline-usage-cache.json      # 新しいキャッシュ（取得は起動しない）
put() { echo "{\"codex\":{\"plan\":\"plus\",\"windows\":[{\"minutes\":300,\"used\":7,\"resetsAt\":null}],\"lastSuccessAt\":$2,\"status\":\"ok\"},
  \"runpod\":{\"balance\":12.3,\"fetchedAt\":$2}}" > $H/share/usage/$1.json; }
r() { echo '{}' | env HOME=$H STATUSLINE_SHARE_DIR=$H/share node statusline.cjs | sed 's/\x1b\[[0-9;]*m//g'; }
put a $((now-60)); r          # ① 5 行目と 7 行目が出る
put a $((now-10800)); r       # ② 両方とも薄く落ちて「3時間前」
put b $((now-60)); r          # ③ b のほうを使う
echo '{broken' > $H/share/usage/c.json; r; rm -rf $H/share; r   # ④ 壊れたファイルは飛ばす ⑤ フォルダが無ければ行が消える
```

書く側は、`STATUSLINE_KEYCHAIN_SERVICE=none` などで本物に触れない形（「プラン名」の試験と同じ）で
`STATUSLINE_SHARE_DIR` を付けて動かす。必ず通すパターン: 取得成功・トークン無し・429・クールダウン中（どれも書く）、
フォルダが無い・書けない（落ちずにキャッシュだけ書く）、未設定（何も書かない）、借りた値が自分のファイルに入らない、
記号や日本語の名前（違う機械が同じファイル名にならない）。読む側は、共有ファイルの項目を 1 つずつ別の型
（`null`・文字列・空の配列・`{"toString":0}` など）に変えて、自分の行が 1 行も減らず、`NaN` や `[object Object]` が出ないことを見る。
取得時刻が新しいものと 30 分より古いものの両方で通す（古いときだけ通る処理がある）。

### 自分の更新（一時の origin と clone で）

```sh
S=$(mktemp -d); O=$S/claude-statusline; mkdir -p $S/h/.claude; git init -q -b main $O; cp *.cjs $O/
c() { git -C $O add -A; git -C $O -c user.name=t -c user.email=t@example.com commit -qm "$1"; }
c 1; git clone -q $O $S/c; echo '// 2' >> $O/statusline.cjs; c 2
u() { env HOME=$S/h STATUSLINE_KEYCHAIN_SERVICE=none STATUSLINE_CLAUDE_BIN= STATUSLINE_AGY_BIN= STATUSLINE_CODEX_BIN= "$@" node $S/c/usage-fetch.cjs
      git -C $S/c log --oneline -1; }
u                                   # ① 未設定 → 1 のまま
echo '//' >> $S/c/logo-send.cjs; u STATUSLINE_SELF_UPDATE=1; git -C $S/c checkout -q .   # ② 手元に変更 → 1 のまま
u STATUSLINE_SELF_UPDATE=1          # ③ 2 になる
cp $O/usage-fetch.cjs $S/keep; echo 'throw 1' > $O/usage-fetch.cjs; c 3; u STATUSLINE_SELF_UPDATE=1   # ④ フェッチャが起動で落ちる版 → 2 のまま（10 秒待つ）
cat $S/h/.claude/statusline-self-update.json; echo; cp $S/keep $O/usage-fetch.cjs; c 4; u STATUSLINE_SELF_UPDATE=1   # ⑤ 理由が残る ⑥ 直した版 → 4
```

ほかに通すパターン: ほかのブランチ・detached・枝分かれ・通信できない・構文が壊れた版・何も描かない版・`render()` の中で例外になる版・
自己更新が有効なときだけ落ちる版・`codex` や `session` が `null` のキャッシュでだけ落ちる版・キャッシュが無いと取得を始めない版（どれも動かない）、取得の間に別のブランチへ移る・編集を始める（動かない）、
管理外のファイルがある・ファイル名が変わった版（動く）、上流が無視対象のファイルを追跡し始めた（動かず、手元の中身も残る）、
`GIT_DIR` が別の repo を指す（clone だけが動く）、別の repo の中や直下にファイルだけを置いた場合（その repo は動かない）、
`origin` の URL が 2 つある（最初のものの名前で決まる）、
終わらないフェッチャの版を続けて 3 回（残るプロセスは 1 つ。終わったら止める）、
動かない版のあとに、通信できない回や手元を編集した回をはさむ（6 時間は、その版を試し直さない）。
終わったあと、`git status` が変わらず、一時フォルダが残っていないことも見る。

### 5〜7 行目とロゴ

キャッシュを手で作り、`codex` と `antigravity` を変えて描く。`lastSuccessAt` を 45 分前にすると薄く落ちて経過時間が付き、
`status` を `not_installed` にするか項目を消すと、その行が消える（旧形式のキャッシュ）。

```sh
# ロゴのプレースホルダ（先頭が 10eeee 305 305 10eeee 305 30d なら出ている）
echo '{"session_id":"t1","rate_limits":{"seven_day":{"used_percentage":30}}}' |
  TERM_PROGRAM=ghostty STATUSLINE_LOGO_DIR=/path/to/logos node statusline.cjs | sed -n 2p |
  node -e 'const s=require("fs").readFileSync(0,"utf8").replace(/\x1b\[[0-9;]*m/g,"");console.log([...s].slice(0,6).map(c=>c.codePointAt(0).toString(16)).join(" "))'
TERM_PROGRAM=Apple_Terminal …   # → 記号に戻る。STATUSLINE_LOGOS=off でも同じ
```

画像が実際に描かれるかは、Ghostty の中で `claude --settings <statusLine をこの worktree に向けた JSON>` を起動して目で見る。
ウィンドウが別の Space にあると cmux の画面取得は空になるので、見えている状態で確かめる。

写しの作り方は、送り手に偽の端末（普通のファイル）を渡すと確かめられる。マーカーに生きている pid と
そのファイルを書いておくと、送り手は `ps` を使わずにそこへ書く。

```sh
S=$(mktemp -d); mkdir $S/m; touch $S/tty
echo "{\"pid\":$$,\"tty\":\"$S/tty\",\"sentAt\":0}" > $S/m/sess
node logo-send.cjs 1 $S/m/sess "6029313:$HOME/.claude/statusline-logos/claude.png"
ls -la $S/m/img/    # 元と同じ大きさ・更新時刻の claude.png
# $S/tty の命令の base64 を戻すと $S/m/img/claude.png になっている
```

Windows の送り手は、Orca のペインで次を動かすと確かめられる（自分の pid を `CLAUDE_PID` の代わりに渡す）。
画面の 2 行の先頭にロゴが出て、`logo-send exit=0` とマーカーの中身（`"tty":null`）が表示されれば通っている。

```js
// node win-logo-test.js（Orca の Windows のペインで）
const { spawn } = require('child_process'), path = require('path'), os = require('os'), fs = require('fs');
const repo = 'C:\\path\\to\\claude-statusline';
const cell = (c) => '\u{10EEEE}\u0305' + (c ? '\u030D' : '\u0305');
const ph = (id) => `\x1b[38;2;${(id >> 16) & 255};${(id >> 8) & 255};${id & 255}m${cell(0)}${cell(1)}\x1b[0m`;
console.log(ph(0x5C0001) + 'Claude'); console.log(ph(0x5C0002) + 'Antigravity');
const marker = path.join(os.tmpdir(), 'claude-statusline-logos', 'win-test');
fs.mkdirSync(path.dirname(marker), { recursive: true });
const src = path.join(os.homedir(), '.claude', 'statusline-logos');
spawn(process.execPath, [path.join(repo, 'logo-send.cjs'), String(process.pid), marker,
  `${0x5C0001}:${path.join(src, 'claude.png')}`, `${0x5C0002}:${path.join(src, 'antigravity.png')}`],
{ detached: true, stdio: 'ignore', windowsHide: true })
  .on('exit', (code) => { console.log('logo-send exit=' + code, fs.readFileSync(marker, 'utf8')); setTimeout(() => {}, 60000); });
```

## Orca との併存 (2026-09-22)

### 何が起きていたか

Orca (Stably AI・Electron・実 CLI を PTY で動かす) は `~/.claude/settings.json` の `statusLine` を
**表示ではなく `rate_limits` の取得口**として使う。Orca 1.4.205 のフック
(`~/.orca/agent-hooks/claude-statusline.{sh,cmd}`) を読むと、やっていることは次の 4 つだけだった。

1. stdin を全部読む。空なら即終了
2. payload に `"rate_limits"` が含まれなければ即終了
3. `$ORCA_AGENT_HOOK_ENDPOINT` を読んで daemon の port / token を得る
4. `curl` で `http://127.0.0.1:$ORCA_AGENT_HOOK_PORT/statusline/claude` へ POST（pane 単位で 15 秒スロットリング）

**stdout には 1 バイトも書かない。** したがってスロットの奪い合いではなく、同じ stdin を両方へ
配れば両立する。これが `integrations/orca/statusline-orca.sh` の全てである。

### Orca 側の上書き判定

Orca は `statusLine.command` の文字列に自分のフック名 (`claude-statusline.sh` / `.cmd`) が
含まれるかで `managed` / `user` / `empty` を判定し、**`user` なら一切触らない**。ラッパーを
`statusline-orca.sh` という別名にしてあるのはこのためで、名前を `claude-statusline.sh` に
寄せると Orca が自分のものと誤認して上書きしうる。

逆に、こちらの `statusLine` が先に入っていると Orca は**フックスクリプト自体を作らない**。
Orca 連携を有効にしたい環境では、一度 `statusLine` を外して Orca を**プロセスごと**再起動する
（ウィンドウを閉じ直すだけでは再インストールが走らない。Orca は常駐する）。フックと
`claude-statusline.installed` が生成されたのを確認してからラッパーへ戻す。

### Windows での実測 (2026-09-22・Windows 11 / Node 24.12 / Claude Code ネイティブ版)

- **4 行目まで出る。** `readOAuth()` は Keychain (`security`) に失敗したら
  `~/.claude/.credentials.json` を読むため、Keychain の無い Windows でもプラン種別・5h・週間枠が揃う
  （`tierSource:"profile"` で `default_claude_max_20x` を取得できた）。README の「macOS 必須」は実態より厳しかった
- **`statusLine` は Git Bash の `sh` で実行される。** Orca が `$OSTYPE` を見る sh スクリプトを
  生成していることが傍証で、実際に `sh -c "<command>"` 経由で期待どおり描画された。
  `HOME=/c/Users/<user>`・`OSTYPE=cygwin`・`uname=MINGW64_NT`
- OpenRouter 連携は `STATUSLINE_EVENTS_DIR` を置いていない環境では当然出ない（仕様どおり）

## 関連

- stdin スキーマ: https://code.claude.com/docs/en/statusline
