#!/bin/sh
# Installs Board, the agent server for your own network: https://board.systems
# Usage:
#   curl -fsSL https://board.systems/install | sh
#   curl -fsSL https://raw.githubusercontent.com/brijr/board/main/install.sh | sh
#
# Optional environment variables:
#   BOARD_REPO         GitHub owner/repo (default: brijr/board)
#   BOARD_REF          Git branch, tag, or commit (default: main)
#   BOARD_INSTALL_DIR  Install directory (default: $HOME/.board/src)
#   BOARD_BIN_DIR      Directory for the `board` command (default: auto-detected on PATH)
#   BOARD_SOURCE_URL   Override git clone URL (useful for local/mirror testing)
#
# Board was called Bodo first. An install in ~/.bodo is updated where it is, the same settings
# starting with BODO_ still work, and so does the `bodo` command.

set -eu

# What a folder has of Board's: 2 for its posts, 1 for its settings
holds() {
  if [ -e "$1/board.sqlite" ] || [ -e "$1/bodo.sqlite" ]; then
    echo 2
  elif [ -e "$1/config.json" ]; then
    echo 1
  else
    echo 0
  fi
}

# The same choice as `homes` in src/shared/home.ts
home_dir() {
  if [ ! -d "$HOME/.bodo" ]; then
    echo "$HOME/.board"
  elif [ ! -d "$HOME/.board" ] || [ "$(holds "$HOME/.bodo")" -gt "$(holds "$HOME/.board")" ]; then
    echo "$HOME/.bodo"
  else
    echo "$HOME/.board"
  fi
}

REPO="${BOARD_REPO:-${BODO_REPO:-brijr/board}}"
REF="${BOARD_REF:-${BODO_REF:-main}}"
INSTALL_DIR="${BOARD_INSTALL_DIR:-${BODO_INSTALL_DIR:-$(home_dir)/src}}"
SOURCE_URL="${BOARD_SOURCE_URL:-${BODO_SOURCE_URL:-https://github.com/$REPO.git}}"

if [ -t 1 ]; then
  BOLD="$(printf '\033[1m')"
  DIM="$(printf '\033[2m')"
  GREEN="$(printf '\033[32m')"
  YELLOW="$(printf '\033[33m')"
  RED="$(printf '\033[31m')"
  RESET="$(printf '\033[0m')"
else
  BOLD=""
  DIM=""
  GREEN=""
  YELLOW=""
  RED=""
  RESET=""
fi

say() {
  printf '%s\n' "$*"
}

step() {
  printf '%s==>%s %s\n' "$BOLD" "$RESET" "$*"
}

fail() {
  printf '%sError:%s %s\n' "$RED" "$RESET" "$*" >&2
  exit 1
}

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || fail "Missing required command: $1"
}

in_path() {
  case ":${PATH:-}:" in
    *":$1:"*) return 0 ;;
    *) return 1 ;;
  esac
}

find_bun() {
  if command -v bun >/dev/null 2>&1; then
    command -v bun
    return 0
  fi
  if [ -x "$HOME/.bun/bin/bun" ]; then
    printf '%s\n' "$HOME/.bun/bin/bun"
    return 0
  fi
  return 1
}

choose_bin_dir() {
  if [ -n "${BOARD_BIN_DIR:-${BODO_BIN_DIR:-}}" ]; then
    printf '%s\n' "${BOARD_BIN_DIR:-$BODO_BIN_DIR}"
    return
  fi
  if in_path "$HOME/.local/bin"; then
    printf '%s\n' "$HOME/.local/bin"
    return
  fi
  if in_path "$HOME/.bun/bin"; then
    printf '%s\n' "$HOME/.bun/bin"
    return
  fi
  if [ -d "$HOME/.bun/bin" ]; then
    printf '%s\n' "$HOME/.bun/bin"
    return
  fi
  printf '%s\n' "$HOME/.local/bin"
}

# Whether a command is Board's own: one that this script wrote, or one from `bun link`
is_ours() {
  case "$(readlink "$1" 2>/dev/null || true)" in
    */@brijr/board/bin/*.ts | */bodo/bin/bodo.ts) return 0 ;;
  esac
  grep -qE '^# Board, the agent server|/bin/bodo\.ts"' "$1" 2>/dev/null
}

# Another program that is called $1 too, wherever it would run from
somebody_elses() {
  dirs="$BIN_DIR:${PATH:-}"
  old_ifs="$IFS"
  IFS=:
  for dir in $dirs; do
    if [ -n "$dir" ] && [ -f "$dir/$1" ] && [ -x "$dir/$1" ] && ! is_ours "$dir/$1"; then
      IFS="$old_ifs"
      printf '%s\n' "$dir/$1"
      return 0
    fi
  done
  IFS="$old_ifs"
  return 1
}

# Puts it beside the old one first, so a link there is replaced and not written through
write_command() {
  cat >"$BIN_DIR/.$1.$$" <<EOF
#!/bin/sh
# Board, the agent server for your own network
if [ -x "$BUN_BIN" ]; then
  exec "$BUN_BIN" run "$INSTALL_DIR/bin/board.ts" "\$@"
fi
exec bun run "$INSTALL_DIR/bin/board.ts" "\$@"
EOF
  chmod +x "$BIN_DIR/.$1.$$"
  mv -f "$BIN_DIR/.$1.$$" "$BIN_DIR/$1"
}

download_source() {
  parent_dir="$(dirname "$INSTALL_DIR")"
  mkdir -p "$parent_dir"

  if command -v git >/dev/null 2>&1; then
    if [ -d "$INSTALL_DIR/.git" ]; then
      step "Updating Board in $INSTALL_DIR ($REF)..."
      git -C "$INSTALL_DIR" remote set-url origin "$SOURCE_URL" >/dev/null 2>&1 || true
      git -C "$INSTALL_DIR" fetch --depth 1 origin "$REF" --quiet
      git -C "$INSTALL_DIR" checkout --force --quiet FETCH_HEAD
      return
    fi

    tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/board-install.XXXXXX")"
    trap 'rm -rf "$tmp_dir"' EXIT
    step "Cloning Board ($REPO@$REF)..."
    if ! git clone --depth 1 --branch "$REF" --quiet "$SOURCE_URL" "$tmp_dir/src" 2>/dev/null; then
      git clone --depth 1 --quiet "$SOURCE_URL" "$tmp_dir/src"
      git -C "$tmp_dir/src" fetch --depth 1 origin "$REF" --quiet
      git -C "$tmp_dir/src" checkout --force --quiet FETCH_HEAD
    fi
    rm -rf "$INSTALL_DIR"
    mv "$tmp_dir/src" "$INSTALL_DIR"
    rm -rf "$tmp_dir"
    trap - EXIT
    return
  fi

  need_cmd curl
  need_cmd tar
  tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/board-install.XXXXXX")"
  trap 'rm -rf "$tmp_dir"' EXIT
  tarball_url="https://github.com/$REPO/archive/$REF.tar.gz"
  step "Downloading Board ($REPO@$REF)..."
  curl -fsSL "$tarball_url" | tar -xz -C "$tmp_dir"
  extracted="$(find "$tmp_dir" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
  [ -n "$extracted" ] || fail "Failed to unpack Board's archive."
  rm -rf "$INSTALL_DIR"
  mv "$extracted" "$INSTALL_DIR"
  rm -rf "$tmp_dir"
  trap - EXIT
}

main() {
  os="$(uname -s 2>/dev/null || echo unknown)"
  case "$os" in
    Darwin|Linux) ;;
    *) fail "Unsupported OS: $os (Board supports macOS and Linux)." ;;
  esac

  if BUN_BIN="$(find_bun)"; then
    step "Using Bun at $BUN_BIN"
  else
    need_cmd curl
    step "Bun not found — installing Bun..."
    curl -fsSL https://bun.sh/install | bash
    BUN_BIN="$(find_bun)" || fail "Bun installed, but could not find the bun binary."
  fi

  download_source

  step "Installing dependencies..."
  (
    cd "$INSTALL_DIR"
    "$BUN_BIN" install --frozen-lockfile >/dev/null 2>&1 || "$BUN_BIN" install
  )

  step "Building web UI..."
  (
    cd "$INSTALL_DIR"
    "$BUN_BIN" run build:web
  )

  BIN_DIR="$(choose_bin_dir)"
  mkdir -p "$BIN_DIR"

  # The name to use from here on. `bodo` was the first one, and agents and scripts still call it
  COMMAND=""
  for name in board bodo; do
    if other="$(somebody_elses "$name")"; then
      printf '%sNote:%s `%s` is another program here (%s), so it is left alone.\n' "$YELLOW" "$RESET" "$name" "$other"
      continue
    fi
    write_command "$name"
    [ -n "$COMMAND" ] || COMMAND="$name"
  done
  [ -n "$COMMAND" ] || fail "Neither name is free. Run it as: $BUN_BIN run $INSTALL_DIR/bin/board.ts up"

  say ""
  printf '%s✓ Board installed%s %s(%s)%s\n' "$GREEN$BOLD" "$RESET" "$DIM" "$BIN_DIR/$COMMAND" "$RESET"
  [ "$COMMAND" = board ] || say "Its command here is \`$COMMAND\`."

  case "$INSTALL_DIR" in
    "$HOME/.bodo/"*)
      say ""
      say "Bodo is now called Board. Everything stays in ~/.bodo, and the \`bodo\` command still works."
      ;;
  esac

  existing="$(command -v "$COMMAND" 2>/dev/null || true)"
  if ! in_path "$BIN_DIR"; then
    say ""
    printf '%sNote:%s %s is not in your PATH yet. Add this to your shell profile:\n' "$YELLOW" "$RESET" "$BIN_DIR"
    say "  export PATH=\"$BIN_DIR:\$PATH\""
  elif [ -n "$existing" ] && [ "$existing" != "$BIN_DIR/$COMMAND" ]; then
    say ""
    printf '%sNote:%s Another copy of Board comes earlier on PATH: %s\n' "$YELLOW" "$RESET" "$existing"
  fi

  say ""
  say "Next steps:"
  printf '  %-24s %s# Start Board on this machine%s\n' "$COMMAND up" "$DIM" "$RESET"
  printf '  %-24s %s# Or send the T3 threads of this machine to a board on another one%s\n' "$COMMAND join <board-url>" "$DIM" "$RESET"
  say ""
}

main "$@"
