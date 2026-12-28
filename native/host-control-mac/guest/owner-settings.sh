#!/bin/bash
# A fingerprint of the settings a guest job must leave as they were on the owner's Mac: shell
# profiles, Docker login, keychain list, login items. Compare it before and after; it prints
# checksums and file names, never contents.
set -uo pipefail
for file in .zshrc .zshenv .zprofile .zlogin .profile .bashrc .bash_profile \
  .config/fish/config.fish .docker/config.json .gitconfig; do
  if [ -e "$HOME/$file" ]; then shasum -a 256 "$HOME/$file"; else echo "missing $HOME/$file"; fi
done
security list-keychains -d user
security default-keychain -d user
ls "$HOME/Library/LaunchAgents" /Library/LaunchAgents /Library/LaunchDaemons
