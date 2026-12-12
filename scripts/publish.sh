#!/bin/bash
# Обновляет открытую копию кода на GitHub: берёт последний коммит без рабочей истории.
# Что не публикуется — в .gitattributes. Запускать только по решению автора.
#
#   ./scripts/publish.sh "Что изменилось"
set -euo pipefail
REPO="alexey2020/memoreto"
MSG="${1:?Опишите изменения: ./scripts/publish.sh \"Что изменилось\"}"
cd "$(dirname "$0")/.."
[ -z "$(git status --porcelain)" ] || { echo "Есть незакоммиченные изменения"; exit 1; }

DIR=$(mktemp -d)
trap 'rm -rf "$DIR"' EXIT
gh repo clone "$REPO" "$DIR/repo" -- -q 2>/dev/null
find "$DIR/repo" -mindepth 1 -maxdepth 1 ! -name .git -exec rm -rf {} +
git archive HEAD | tar -x -C "$DIR/repo"

# Ничего похожего на токены и ключи наружу не уходит
if grep -rnE --exclude-dir=.git 'sk-ant-[A-Za-z0-9_-]{20,}|[0-9]{8,10}:AA[A-Za-z0-9_-]{30,}|gh[pous]_[A-Za-z0-9]{30,}|-----BEGI[N]' "$DIR/repo"; then
  echo "Похоже на секрет — публикация остановлена"; exit 1
fi

LOGIN=$(gh api user --jq .login)
MAIL="$(gh api user --jq .id)+${LOGIN}@users.noreply.github.com"
cd "$DIR/repo"
git add -A
git diff --cached --quiet && { echo "Изменений нет"; exit 0; }
git -c user.name="$LOGIN" -c user.email="$MAIL" commit -qm "$MSG"
git -c credential.helper= -c credential.helper='!gh auth git-credential' push -q origin HEAD:main
echo "Опубликовано: https://github.com/$REPO"
