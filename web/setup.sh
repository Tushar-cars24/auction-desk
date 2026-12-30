#!/bin/bash
# One-time setup for creating stage appointments from the Auction Desk dashboard (macOS).
# It downloads the helper and the stage harness into ~/.auction-desk and keeps the helper running from login.
# Run it again to update. To remove: python3 ~/.auction-desk/app/appointment_helper.py --uninstall
set -euo pipefail

main() {
  local app_repo="https://github.com/Tushar-cars24/auction-desk.git"
  local harness_repo="CSPL-CARS24/c2b-inspection-service.git"
  local harness_branch="codex/auction-desk-stage-runner"
  local home="$HOME/.auction-desk"
  stop() { printf '\nSetup stopped: %s\n' "$1" >&2; exit 1; }

  [ "$(uname)" = "Darwin" ] || stop "this setup works on macOS only."
  xcode-select -p >/dev/null 2>&1 || stop "git is missing. Run: xcode-select --install"
  python3 -c 'import sys; sys.exit(sys.version_info < (3, 11))' 2>/dev/null \
    || stop "Python 3.11 or later is needed. Install it from https://www.python.org/downloads/ and run this again."

  # Download or update one checkout. These folders belong to this setup; local changes stop the update.
  fetch() {
    if [ -d "$2/.git" ]; then git -C "$2" pull -q --ff-only; else git clone -q --single-branch -b "$3" "$1" "$2"; fi
  }
  # Use the login this Mac already has. Git's own prompt would ask for a token, so never show it.
  export GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND="${GIT_SSH_COMMAND:-ssh} -o BatchMode=yes"
  mkdir -p "$home"
  echo "Downloading the appointment helper..."
  fetch "$app_repo" "$home/app" main || stop "could not download the helper."
  echo "Downloading the stage harness..."
  fetch "https://github.com/$harness_repo" "$home/harness" "$harness_branch" 2>/dev/null \
    || fetch "git@github.com:$harness_repo" "$home/harness" "$harness_branch" 2>/dev/null \
    || stop "this Mac has no GitHub login that can open the private CSPL-CARS24/c2b-inspection-service repository.
To sign in through your browser, install the GitHub CLI from https://cli.github.com, then run:
  gh auth login --git-protocol https --web
Then run this setup again. If you are signed in already, ask for access to the repository."
  # Nothing is sent by a dry run. It only shows whether this login may push appointment requests.
  git -C "$home/harness" push -q --dry-run origin HEAD:refs/heads/c2b-stage-requests/setup-check 2>/dev/null \
    || stop "your GitHub login can read CSPL-CARS24/c2b-inspection-service but cannot push to it."

  local email
  email="$(git -C "$home/harness" config user.email || true)"
  if ! [[ "$email" =~ ^[A-Za-z0-9._%+-]+@cars24\.com$ ]]; then
    read -r -p "Your CARS24 email (recorded on the appointments you create): " email </dev/tty || true
    [[ "$email" =~ ^[A-Za-z0-9._%+-]+@cars24\.com$ ]] || stop "a @cars24.com email is needed."
    git -C "$home/harness" config user.email "$email"
  fi

  C2B_STAGE_HARNESS_DIR="$home/harness" C2B_STAGE_EMAIL="$email" python3 "$home/app/appointment_helper.py" --install
  echo "Done. Open https://tushar-cars24.github.io/auction-desk/ in Chrome and choose Create new appointment."
}

# Everything runs from main, so a download that is cut short does nothing.
main
