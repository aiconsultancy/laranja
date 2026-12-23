#!/bin/bash
set -euo pipefail
{
  read -r LARANJA_CLIENT_ID
  read -r LARANJA_CLIENT_SECRET
} < "$CREDENTIALS_DIRECTORY/publisher"
export LARANJA_CLIENT_ID LARANJA_CLIENT_SECRET
export LARANJA_ORIGIN="$1"
/opt/laranja/bin/laranja previews --json |
  jq -e --arg head "$2" 'any(.previews[]; .head==$head and .expires>now*1000)' >/dev/null
