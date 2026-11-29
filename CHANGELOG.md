# Changelog

## [0.8.0] - 2026-11-30
### Zero-Key Cloud Proxy, Render Free PostgreSQL, Quota/UZS Plans, Multi-Bot UX & 2-Turn Minimap
- **Zero Embedded LLM/Voice Keys (`release.yml`, `build-sidecar.mjs`, `build.rs`, `providers.rs`, `voice.rs`)**: Removed `GEMINI_BOTS_STUDIO_NIM_KEY` and `GEMINI_BOTS_STUDIO_OPENROUTER_KEY` from the desktop sidecar and installer build pipeline. Desktop authentication keeps built-in Google OAuth PKCE while routing Studio inference, vision, and OpenRouter TTS/STT securely through the Render Cloud server (`GEMINI_BOTS_CLOUD_URL`) with JWT authentication and refresh recovery.
- **Render Cloud Proxy, Free PostgreSQL & UZS Tiers (`render.yaml`, `services/cloud`)**: Updated `render.yaml` to free-tier web + PostgreSQL (`gemini-bots-api` + `gemini-bots-db`), added `002_quota_proxy.sql` (`daily_token_usage`, `activation_codes`, `pending_plan_grants`), verified Google `id_token`/`access_token` login (`POST /v1/auth/google`), SSE chat proxy (`POST /v1/ai/chat/completions`), voice TTS/STT proxies, **Unlimited Admin Quota** (`ADMIN_EMAILS`), and UZS tier caps: **Basic** (`Tekin`, `5M tokens/day`), **Pro** (`20k UZS/mo`, `25M/day`), **Max** (`100k UZS/mo`, `125M/day`, 5x Pro), and **Ultra** (`200k UZS/mo`, `500M/day`, 20x Pro).
- **Settings Quota %, Redeem Codes & In-App Admin Plan Manager (`SettingsView.tsx`, `server.rs`)**: Added real-time daily token usage & `%` progress bar, UZS upgrade cards, single-use activation code redemption (`POST /v1/billing/redeem`), and an Admin-only Console in Settings for direct Gmail plan assignment and 1-time activation code generation.
- **New Chat Instant Sync & State Isolation (`server.rs`, `engine.rs`, `App.tsx`)**: Persisted initial user prompts and chat titles synchronously in `POST /api/runs`, prevented SSE/attachment leaks across chat switches, and fixed Pet conversation deep-link payload parsing.
- **Multi-Bot `@Ping`, Joined Banner, Styled Markdown Reports & Word-Wrap (`engine.rs`, `markdown.ts`, `LivePlanAndSubagents.tsx`, `studio.css`)**: Highlighted `@Bot` pings in blue (`#60a5fa`), added `<Bot> joined the conversation` banners with delegated questions visible, rendered inter-bot reports through styled Markdown/tables with caller avatars, and fixed horizontal overflow/wrapping across code blocks, diffs, tables, and flexbox/grid cards.
- **2-Turn Animated Right-Edge Minimap & Clean Composer/Hero (`ChatMinimapRail.tsx`, `App.tsx`, `voiceRecorder.ts`, `providers.rs`)**: Removed bottom scroll arrows in favor of a vertically centered right-edge minimap grouped every 2 prompts with proportional bars and dock-hover snippet previews; removed footer `Select Bot`, `Skills (N)`, `Auto-Speak`, and non-Studio `Rename`/`Customize` buttons; removed all browser Web Speech API fallbacks so voice uses OpenRouter exclusively; renamed `Gemini 4 Ultra` to `Gemini 4 Kripton (Leaked)`.

## [0.7.0] - 2026-11-29
### Brand Cleanliness, Reasoning Execution Fix, On-Demand Skills, Animated Bots & Hybrid Computer Overlay
- **Clean Studio Branding (`ModelsStudioView.tsx`, `providers.rs`, `db.rs`, `voice.rs`, `server.rs`)**: Removed all upstream model/vendor references (`Kimi`, `Mistral Large`, `Nemotron`, `MiniMax`, `NVIDIA NIM`, `integrate.api.nvidia.com`) from Gemini 4 Studio UI descriptions, provider metadata, STT responses, and error messages.
- **Zero-Stall Execution & Mode Continuity (`engine.rs`, `providers.rs`, `App.tsx`)**: Honored `modelPrefs`, raised default output budgets (`16384`–`32768`) and `max_steps` (`24`–`28`), preserved `reasoning_content` across multi-turn tool loops, added post-loop tool-free synthesis and empty-budget continuation recovery, preserved `workspaceRoot` on `New Chat`, and reset stuck `PlanOnly`/mode toggles across chats.
- **Lazy On-Demand Skill Loading (`extensions.rs`, `engine.rs`, `App.tsx`)**: Replaced eager full-catalog skill dumping with compact metadata, explicit `@skill-name` / keyword resolution, on-demand `search_skills` + `load_skill` tools, and live loaded-skill Context Meter tracking.
- **22 Bot Shapes, 15 Animated Finishes & Multi-Bot Collaboration (`GeminiBot3D.tsx`, `BotStudioView.tsx`, `LivePlanAndSubagents.tsx`, `orchestrator.rs`, `engine.rs`, `server.rs`, `App.tsx`)**: Expanded silhouettes and animated iridescent finishes (including Rainbow, Aurora, Cyber Neon, Sunset, Nebula, Prism), added inline Bot Rename (`PATCH /api/bots/:id`), real DB bot resolution + parallel `JoinSet` `delegate_subagents` waves, and persistent `Team Bot Reports` panels.
- **Workspace Bar & Composer Ergonomics (`App.tsx`, `studio.css`)**: Moved `[Select Project]` and `[Code / Files]` into a persistent global workspace bar outside `.chat-stage`, moved the Gemini 4 Model Selector into `.composer-footer` (opening upward), removed `STARTER_PROMPTS`, and prevented duplicate empty `"New Chat"` creation (`POST /api/conversations` + `message_count`).
- **Web Search Citations & Zero Read Approvals (`search.rs`, `approvals.rs`, `engine.rs`, `App.tsx`)**: Fixed `http://` link filtering, parallelized verification fetches, exempted read/search/inspect tools under `AskEveryTime`, and added persistent `Searched Sites & Results` citation panels.
- **Hybrid Real-Desktop Computer Use + Click-Through Blue-to-Rainbow Overlay (`computer_use.rs`, `apps/desktop/src-tauri/src/lib.rs`, `ComputerOverlay.tsx`)**: Added click-through fullscreen `"computer-overlay"` window with Blue edge glow (reasoning plan `gemini-4-neon`) -> Rainbow edge glow (action execution `gemini-4-argon` + screenshot vision `gemini-4-hydrogen`) + live visible animated desktop Bot Cursor, UIA + child-HWND targeting (`RichEditD2DPT` / `Edit`), `SetThreadDesktop` restore guard, and mandatory OS text readback verification.
- **New Slash Commands (`App.tsx`, `engine.rs`)**: Added `/boost`, `/teamwork`, `/swarm`, and `/browser` alongside `/plan`, `/goal`, `/execute`, `/full`, `/auto`, `/ask`, and `/computer`.

## [0.6.2] - 2026-11-29
### Live Policy Switching, Slash & Mention Palette, Installed Badges, Scroll Fix & Clean Desktop Pet
- **Non-Overlapping Chat Scroll Controls (`App.tsx`, `studio.css`)**: Anchored `Scroll to top` and `Scroll to bottom` buttons inside `.messages-viewport-wrap` with dedicated right gutter spacing so they sit cleanly above `.composer-shell` without colliding with the composer border.
- **Transparent Draggable Desktop Pet & Markdown Rendering (`PetCompanion.tsx`, `lib.rs`, `studio.css`)**: Disabled Windows DWM rectangular window shadow on `"pet"` (`.shadow(false)`), removed glow halo filters on transparent backgrounds, wired explicit `getCurrentWindow().startDragging()` across the character and bubble header so the companion drags anywhere smoothly, and rendered speech bubbles through `renderSafeMarkdown` instead of plain unparsed `**` text.
- **Real-Time Live Access & Mode Switching Mid-Run (`engine.rs`, `server.rs`, `runtime.ts`, `App.tsx`)**: Added `PATCH /api/runs/:id/policy` and live `live_policies` state in `RunManager`; switching between `Execute` / `Plan Only` or `Ask Every Time` / `Auto Approve` / `Full Access` updates the running loop immediately and unblocks waiting approval gates on upgrade.
- **Slash Commands (`/plan`, `/goal`, `/execute`, `/full`, `/auto`, `/ask`, `/computer`) & `@` Mentions (`App.tsx`, `engine.rs`)**: Added keyboard-navigable composer autocomplete for slash modes, installed skills, and bots plus `goal_mode` prompt support.
- **Installed Status Badges & Chat Skills Popover (`App.tsx`, `SecondaryViews.tsx`, `ModelsStudioView.tsx`)**: Added explicit `Installed` badges on Starter Skills, 1-Click Connector Presets, Plugins, and built-in Models (`Installed · Ready`), plus a live `Skills (N)` popover inside the chat composer footer.

## [0.6.1] - 2026-11-29
### Embedded Production Keys in Local & CI Installers + Clean 1-Click Google Auth UI
- **Compile-Time Secret Tracking (`services/runtime/build.rs`, `tools/build-sidecar.mjs`)**: Added `cargo:rerun-if-env-changed` tracking for `GEMINI_BOTS_GOOGLE_CLIENT_ID`, `GEMINI_BOTS_GOOGLE_CLIENT_SECRET`, `GEMINI_BOTS_STUDIO_NIM_KEY`, and `GEMINI_BOTS_STUDIO_OPENROUTER_KEY` plus gitignored `.env.build.local` support so local NSIS installer builds always bake all built-in credentials identically to GitHub Actions releases.
- **Removed Custom OAuth Client Inputs (`GoogleAuthModal.tsx`, `google_auth.rs`)**: Removed the `"Developer build: configure OAuth client"` Client ID/Secret form so end-users see only the clean 1-click **Sign in with Google** flow backed by built-in OAuth credentials.

## [0.6.0] - 2026-11-29
### Flagship NIM Routing, Free Public APIs Catalog (1,151), OpenRouter Voice, Isolated Bot Computer & Floating Desktop Pet
- **Verified NVIDIA NIM Flagship Coding Routes & Unlimited Wait**: Routed `Gemini 4 Ultra` (`moonshotai/kimi-k3.1-pro`), `Gemini 4 Carbon` (`mistralai/mistral-large-4-1t-a52b`), `Gemini 4 Neon` (`nvidia/nemotron-3-ultra-550b-a55b`), `Gemini 4 Argon` (`minimaxai/minimax-m3.1-flash`), and `Gemini 4 Hydrogen` (`nvidia/nemotron-3.5-super-vl-120b-a12b`) directly to live NIM endpoints with total request timeouts removed while preserving instant `Stop` cancellation.
- **Keyless Free Public Service APIs Catalog (`1,151` Endpoints Across `49` Categories)**: Embedded `public-apis` HTTPS catalog (`free_api_search`, `free_api_request`), upgraded `web_search` (DuckDuckGo + Wikipedia + GitHub + crates.io), removed domain locks on public HTTPS `browser_run`, and unlocked project-optional `terminal_exec` scratch execution. Added a live `Free APIs (1151)` explorer with **Test GET** runner in `Skills, Connectors & Free APIs`.
- **OpenRouter Free Voice Mode (Push-to-Talk STT + Free Speech TTS)**: Added 16kHz WAV microphone capture + `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free` transcription and `heygen/heygen-voice-1-turbo` / `fish-audio/s2.1-pro` reply playback & Auto-Speak controls.
- **Isolated Bot Computer (`GeminiBotsDesktop` + Virtual Browser) & Watch/Hide Viewer**: Added non-intrusive virtual mouse/keyboard automation on an isolated Windows `CreateDesktopW` session or background Playwright viewport without hijacking the operator's physical cursor, with live interactive **Bot Computer** viewing and **Hide** mode.
- **Codex Starter Skills, Connector Presets, In-App Restart & Chat Archive/Delete**: Added 1-click `SKILL.md` creation/removal, MCP connector presets, in-app `Restart App`, and persistent chat Archive/Unarchive (`Active | Archived` filter) & Delete confirmation modal.
- **Floating Desktop Pet Companion & System Tray**: Added a transparent frameless always-on-top `"pet"` companion window (`?window=pet`) that shows completion replies above the animated character and reopens Studio on click.
- **100% English Localization**: Translated remaining Google OAuth HTML callback pages and runtime/cloud error strings into English.

## [0.5.0] - 2026-11-29
### Complete English Studio Redesign, Fluid 2D Bot & Pure Gemini 4 Engine
- **100% Clean English UI & Monochrome Antigravity Dark Aesthetic**: Removed all rainbow gradient headings, spinning rainbow composer borders, purple neon buttons, and mixed Uzbek chrome across the entire desktop app and runtime event stream.
- **Upgraded Fluid 2D SVG Vector Companion (`GeminiBot3D`, `svg-2d`)**: Replaced blurred WebGL shaders with a tactile layered 2D SVG companion featuring glass face visor, studio catchlight sheen, critically-damped click squish-and-bounce spring physics, smooth pointer head-tilt/eye-gaze, natural double-blinks, and mood animations across 12 shapes and 7 finishes.
- **Single Flagship Default Bot & Zero BYOK Clutter**: Initial launch now starts cleanly with 1 flagship bot (`Gemini`); users can create custom bots on demand via `Bot Studio`. Removed BYOK / external API key clutter from `Models`, showcasing purely the **Gemini 4** family (`Gemini 4 Ultra`, `Gemini 4 Carbon`, `Gemini 4 Neon`, `Gemini 4 Argon`, `Gemini 4 Hydrogen`) routed to live-verified coding upstreams with full tool calling and streaming.
- **Responsive Split IDE Code Panel Fix**: Resolved narrow-viewport (`862x746`) stacked layout clipping so the chat composer and send control always remain accessible.

## [0.4.0] - 2026-11-29
### Qo'shildi va Qayta Loyihalandi
- **Ichki O'rnatilgan Bir-Bosishli Google Akkaunt (Zero-Setup OAuth 2.0 PKCE)**: Google Desktop OAuth ilovaning compile-time qismiga kiritildi; endi foydalanuvchidan Client ID yoki Secret so'ralmaydi — "Google bilan kirish" bir bosishda ishlaydi.
- **Doimiy Gemini Obsidian Dark Rejimi**: Yorug' (Light) tema to'liq olib tashlandi; butun ilova, SQLite bazasi va UI komponentlar doimo chuqur `#141414` / `#191919` Obsidian Dark uslubida ochiladi.
- **Jonli IDE Split Kod Paneli (`WorkspaceCodePanel`) va To'liq Qatorli Tahrirlash**: `edit_file_lines`, `delete_file` (jami 19 ta agent tool) hamda `file_opened` / `file_changed` / `file_deleted` SSE oqimi qo'shildi; agent yozgan yoki o'zgartirgan fayllar chat yonidagi sintaksis-yoritilgan kod va diff oynasida avtomatik ochiladi, qatorlarni belgilab AI ga yuborish va bevosita tahrirlash mumkin.
- **Qayta Yig'ilgan Modellar Studiyasi (`ModelsStudioView`)**: Master-Detail provayder kartalari, qidiruv/filtrlar, har bir model uchun Temperature va Max Output Tokens sozlash hamda yuqori panel tezkor model almashtirgichi.

## [0.3.0] - 2026-11-29
### Qo'shildi va Qayta Yig'ildi
- **Real Vaqtdagi 3D WebGL2 Botlar (`GeminiBot3D`) va Bot Studiyasi**: 12 ta 3D SDF shakl (`orb`, `squircle`, `pebble`, `capsule`, `gem`, `crystal`, `dome`, `cloud`, `clover`, `star`, `teardrop`, `shield`), 7 ta material (`Gemini Rainbow`, `Obsidian Prizma`, `Kobalt Shisha`, `Binafsha Nebula`, `Zumrad Kristall`, `Koral Quyosh`, `Pearl Keramika`), tabiiy ko'z pirpirashi, kursor kuzatish, 7 ta jonli kayfiyat (`idle`, `listening`, `thinking`, `working`, `happy`, `waiting`, `error`), interaktiv 360° aylantirish sahnasi va WebGL2 bo'lmagan GPUlar uchun 2D Canvas 3D-soyali zaxira rejimi.
- **Yangi Bot Yaratish va Doimiy 3D Sozlash**: Chap paneldagi jonli 3D botlar ro'yxati (`Botlarim`), yangi maxsus bot yaratish (`POST /api/bots`) va har bir botning 3D tashqi ko'rinishini SQLite bazasida saqlash.
- **Obsidian Dark Studio UI Qayta Yig'imi**: `#141414` yon panel + `#191919` asosiy studio palitrasi, yangilangan `Gemini Bots Logo.png` va Windows ikonalari (`icon.ico` + PNG to'plam), `.composer-textarea` ichidagi ortiqcha ko'k fokus ramkasini olib tashlash va tezkor Light/Dark almashtirish.
- **Serversiz Desktop Google OAuth 2.0 (RFC 8252 PKCE Loopback)**: Tashqi serversiz bevosita `127.0.0.1` loopback portida ishlaydigan Google bilan kirish, `GoogleAuthModal`, Client ID/Secret hamda tokenlarni Windows DPAPI bilan shifrlash.

## [0.2.0] - 2026-11-29
### Qo'shildi va Mukammallashtirildi
- **Odatiy Dark Mode va Gemini Rainbow Animatsiyalari**: Ilova birinchi ochilishdan chuqur Obsidian Dark (`#0D0F14`) rejimida ishlaydi; Houdini `@property` orqali Gemini Rainbow composer ramkasi, `ThinkingDrawer`, `ActivityVisualizer`, `LivePlanAndSubagents` va reduced-motion moslashuvi qo'shildi.
- **To'liq 17-Vositadan Iborat Agent Harness**: `edit_file_block`, `glob_files`, `revert_patch`, `git_inspect`, `web_search`, `browser_run`, `load_skill`, `mcp_call`, `delegate_subagents`, `update_plan`, `memory_read`/`memory_save` toollari modelga ochildi.
- **Jonli SSE Token & Reasoning Oqimi + Tasdiqdan Keyin Davom Etish**: OpenAI-compat, Anthropic va Gemini Native uchun real SSE streaming; `Ask every time` tasdiqidan so'ng aynan shu agent loop avtomatik davom etadi.
- **Deterministik Xavfsizlik Hooklari & Multi-Turn Xotira**: Halokatli buyruqlar (`rm -rf /`, `del /s /q`) va kodga maxfiy kalit yozish avtomatik bloklanadi; suhbat tarixi va 75% avtomatik compacting ishga tushirildi.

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
