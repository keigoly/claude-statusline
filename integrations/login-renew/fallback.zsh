# ログインが切れるおそれのある間だけ、1 年もつトークンで claude を起こす（更新し忘れても、新しい画面が使えるように）。
# 対象の Mac の ~/.zshrc から読み込む:
#   source <このリポジトリ>/integrations/login-renew/fallback.zsh
#
# ふだんはログインのまま動かす。1 年トークンでは Remote Control と claude.ai のコネクタが使えないため。
# トークンは `claude setup-token` で作り、~/.claude_token.env に `export CLAUDE_CODE_OAUTH_TOKEN=...` と書いておく（権限 600）。
claude() {
  emulate -L zsh
  # 作ってから 350 日を過ぎたトークンは使わない（1 年で切れる。切れたトークンはログインより優先され、かえって動かなくなる）
  local -a token=(~/.claude_token.env(Nm-350))
  if [[ ${1-} != (auth|setup-token) && -n $token
      && -z ${CLAUDE_CODE_OAUTH_TOKEN-}${ANTHROPIC_API_KEY-}${ANTHROPIC_AUTH_TOKEN-}${ANTHROPIC_BASE_URL-}${CLAUDE_CONFIG_DIR-} ]]; then
    # 本体に聞く（0.1 秒ほど。通信はしない）。ログインが無いか、本体が示す終わりの幅（3 日）に入ったときだけ使う
    local login="$(command claude auth status 2> /dev/null)" match mbegin mend MATCH MBEGIN MEND
    if [[ $login =~ '"loggedIn": *false' || $login =~ '"loginExpiresAt": *"([^"]+)"' && $match[1] < $(date -u -v+3d +%FT%T) ]]; then
      print -u2 'claude: ログインが使えないか、もうすぐ切れるので、1 年トークンで起動します（Remote Control と claude.ai のコネクタは使えません）'
      # 渡すのはこの 1 回だけで、シェルには残さない
      CLAUDE_CODE_OAUTH_TOKEN=$(source $token[1]; print -r -- $CLAUDE_CODE_OAUTH_TOKEN) command claude "$@"
      return
    fi
  fi
  command claude "$@"
}
