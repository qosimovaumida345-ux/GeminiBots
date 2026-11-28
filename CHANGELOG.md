# Changelog

## [0.1.0] - 2026-11-29
### Qo'shildi
- Tauri 2 + React 19 Windows x64 Desktop Studio (Gemini uslubidagi sokin dizayn, o'zbekcha O'/G' va kirill shriftlari bilan).
- Mustaqil Rust mahalliy agent runtime (`gemini-bots-runtime`) — SQLite WAL + pre-migration backup, Windows DPAPI kalit himoyasi, Windows Job Objects bilan jarayon daraxtini bekor qilish.
- OpenRouter, NVIDIA NIM, OpenAI-compatible presetlar, Anthropic Messages, Google Gemini Native, Azure OpenAI hamda "Add your own" adapterlari.
- `Plan only` va `Ask every time` / `Auto approve` / `Full access` ruxsat matritsasi, kanonik parametr hash'iga bog'langan tasdiq kartasi.
- Task DAG koordinatori (3 tagacha parallel worker), Task Scheduler, Model Router (429 `Retry-After` va vaqt budjeti bilan), Context Meter va 75% Checkpoint Compacting.
- Skills (`SKILL.md`), MCP (`stdio` va Streamable HTTP), Deklarativ Plaginlar, 3 bosqichli Web Qidiruv va ajratilgan `BrowserContext` UI testlash.
- Render Cloud Service (`services/cloud`), PostgreSQL migratsiyalar, PKCE, Stripe test-mode billing + webhook + credit reservation, hamda Sandbox Runner (`services/sandbox`).
- NSIS Windows x64 installer, `SHA256SUMS.txt` va GitHub Actions CI/Release workflowlari.

### Ma'lum cheklovlar
- Windows Authenticode kod imzolash kaliti ulanmaguncha installer `.exe` imzosiz (`unsigned`) holatda chiqadi.
- Render Background Worker bepul tarifda mavjud emas; desktop yopiq paytdagi bulut jadvallari Starter+ Worker tarifini talab qiladi.
