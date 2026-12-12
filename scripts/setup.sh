#!/bin/bash
# Подключает бота к развёрнутому сервису: сохраняет секреты в Cloudflare,
# ставит вебхук, команды и кнопку меню.
#
#   ./scripts/setup.sh https://memoreto.me
#
# Токен бота и ключ Claude вводятся скрыто и никуда, кроме Telegram, Anthropic и Cloudflare, не уходят.
set -euo pipefail

APP_URL="${1:?Укажите адрес сервиса: ./scripts/setup.sh https://memoreto.me}"
APP_URL="${APP_URL%/}"
cd "$(dirname "$0")/.."

read -rsp "Токен бота от @BotFather: " BOT_TOKEN
echo
API="https://api.telegram.org/bot${BOT_TOKEN}"

BOT_USERNAME=$(curl -fsS "$API/getMe" | python3 -c 'import json,sys; print(json.load(sys.stdin)["result"]["username"])')
echo "Бот: @${BOT_USERNAME}"

read -rsp "Ключ Claude API (sk-ant-…; Enter — пропустить, тогда без добавления фразами): " ANTHROPIC_API_KEY
echo

WEBHOOK_SECRET=$(openssl rand -hex 24)

put() { printf '%s' "$2" | npx wrangler secret put "$1" >/dev/null && echo "  секрет $1 сохранён"; }
put BOT_TOKEN "$BOT_TOKEN"
put WEBHOOK_SECRET "$WEBHOOK_SECRET"
put BOT_USERNAME "$BOT_USERNAME"
put APP_URL "$APP_URL"
if [ -n "$ANTHROPIC_API_KEY" ]; then put ANTHROPIC_API_KEY "$ANTHROPIC_API_KEY"; fi

curl -fsS "$API/setWebhook" \
  --data-urlencode "url=${APP_URL}/bot/webhook" \
  --data-urlencode "secret_token=${WEBHOOK_SECRET}" \
  --data-urlencode 'allowed_updates=["message","callback_query"]' >/dev/null
echo "  вебхук установлен"

curl -fsS "$API/setChatMenuButton" \
  --data-urlencode "menu_button={\"type\":\"web_app\",\"text\":\"Открыть приложение\",\"web_app\":{\"url\":\"${APP_URL}/app/\"}}" >/dev/null
echo "  кнопка меню настроена"

curl -fsS "$API/setMyCommands" \
  --data-urlencode 'commands=[{"command":"measure","description":"Внести замер"},{"command":"app","description":"Открыть приложение"},{"command":"tz","description":"Часовой пояс"},{"command":"help","description":"Что я умею"}]' >/dev/null
echo "  команды настроены"

curl -fsS "$API/setMyDescription" \
  --data-urlencode 'description=Напоминаю о делах и не даю о них забыть. Напишите, например: «таблетки каждый день в 9 и 21» — или откройте календарь.' >/dev/null
echo "  описание задано"

echo
echo "Готово. Откройте https://t.me/${BOT_USERNAME} и нажмите «Запустить»."
