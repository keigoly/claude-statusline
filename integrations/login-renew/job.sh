#!/bin/bash
# login-renew.cjs が、対象の Mac（この Mac か ssh の先）へ送って使う。
#
#   start <dir> <status|login>  使い捨ての launchd の仕事として run を起こす。ssh の中ではキーチェーンが閉じていて
#                               ログインを読むことも書くこともできないが、画面にログインしている側（gui）ならできる
#   run   <dir> <status|login>  claude auth status / login を動かし、結果を <dir> のファイルに置く
#   wait  <dir> <file> <秒>     <file> ができるのを待って中身を返す。間に合わなければ 1 で終わる
#   stop  <dir>                 仕事を止め、<dir> ごと消す
#
# <dir> には承認ページの URL とアカウントの情報が入る。本人だけが読める権限で作り（呼ぶ側の mktemp -d）、必ず stop で消す。
set -u
umask 077
cmd=$1 dir=$2
# stop で丸ごと消す場所なので、呼ぶ側が作る形（/tmp/claude-login.英数字）のほかは受け付けない
[[ $dir =~ ^/tmp/claude-login\.[A-Za-z0-9]+$ ]] || exit 2
label="local.claude-login.${dir##*.}"

# launchd から動くときの PATH には、claude も、npm で入れた claude が使う node も入っていない
PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
# 長期トークンや API キーが環境にあると、ログインではなくそちらの状態を答える。設定フォルダを分けた環境でも既定の
# ログインを見る（--setting-sources が要る理由は DEVELOPMENT.md の「ログインの期限は先に知らせる」）。
clean() {
  env -u CLAUDE_CODE_OAUTH_TOKEN -u CLAUDE_CONFIG_DIR -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_BASE_URL "$@"
}
status() { clean claude --setting-sources project,local auth status 2>/dev/null; }

case "$cmd" in
  start)
    cat > "$dir/job.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$label</string>
  <key>RunAtLoad</key><true/>
  <key>ProgramArguments</key><array>
    <string>/bin/bash</string><string>$dir/job.sh</string><string>run</string><string>$dir</string><string>$3</string>
  </array>
</dict></plist>
PLIST
    launchctl bootstrap "gui/$(id -u)" "$dir/job.plist"
    ;;
  run)
    # 呼んだ側が途中で落ちて stop が来なくても、20 分で片付ける
    (sleep 1200; /bin/bash "$dir/job.sh" stop "$dir") &
    status > "$dir/before"
    if [ "$3" = login ]; then
      # claude は承認ページを開くとき、BROWSER に書いたプログラムへ URL を渡す。ここでは開かずに控えるだけにして、
      # 開くのは login-renew.cjs に任せる（承認する人のブラウザは、この Mac の画面とは限らない）。
      printf '#!/bin/sh\nprintf %%s "$1" > "$0.tmp" && mv "$0.tmp" "${0%%/*}/url"\n' > "$dir/browser"
      chmod 700 "$dir/browser"
      BROWSER="$dir/browser" clean claude --setting-sources project,local auth login --claudeai < /dev/null > "$dir/screen" 2>&1
      status > "$dir/after"
    fi
    echo ok > "$dir/done"
    wait # stop に止められるまで残る（先に終わると、上の片付けも一緒に消える）
    ;;
  wait)
    n=$(( $4 * 4 ))
    while [ "$n" -gt 0 ]; do
      [ -s "$dir/$3" ] && exec cat "$dir/$3"
      sleep 0.25; n=$((n - 1))
    done
    exit 1
    ;;
  stop)
    rm -rf "$dir" # 消すのが先。上の片付けから呼ばれたときは、次の bootout で自分も止まる
    launchctl bootout "gui/$(id -u)/$label" 2> /dev/null
    ;;
esac
