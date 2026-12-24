# Changelog

## Unreleased

- feat(clients): 🧠 T3's Tina now runs on NemoChonk Nano 95B Uncensored with low thinking (`tina:Nano` on m5studio), with a 128K context instead of 64K and room for 32K of output. Qwen4 stays loaded as `tina:Tina`.
- chore(clients): 🖥️ `t3-sync` also covers m5studio (192.168.1.6), the new M5 Ultra Mac Studio.
- feat(clients): 🔁 `clients/t3-sync/t3-sync` gives every T3 Code box the same Tina, Antigravity and Kimi providers, and leaves the rest of each box's settings alone. New launchers: `t3-tina.sh` with a per-session prompt slimmer (29K tokens down to 2.3K; boxes that have the shared Tina persona file use it) and `t3-antigravity/agy`, which fetches a missing login from the vault.
- feat(proxy): 🏠 `tina:<model-id>` on `/v1/chat/completions` reaches the LAN model server (oMLX on wick). Override the address with `AIGATE_OAI_UPSTREAM_TINA`.
- feat(dashboard): 🛸 Google Antigravity usage cards next to Claude and Codex. New `agy_usage` table, `POST /api/antigravity/usage`, `antigravity` in `/api/usage` and `/api/stats`, and `clients/aigate-agy-usage.sh`, which gets the numbers from `agy usage` (no Google endpoint is ever called with the login).
