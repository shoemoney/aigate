# Changelog

## Unreleased

- feat(dashboard): 🛸 Google Antigravity usage cards next to Claude and Codex. New `agy_usage` table, `POST /api/antigravity/usage`, `antigravity` in `/api/usage` and `/api/stats`, and `clients/aigate-agy-usage.sh`, which gets the numbers from `agy usage` (no Google endpoint is ever called with the login).
