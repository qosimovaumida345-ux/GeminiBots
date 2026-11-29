# Agent Harness Tekshiruv Matritsasi — Gemini Bots v0.2.0

Ushbu hujjat **Gemini Bots** agentli dasturlash studiyasining barcha harness imkoniyatlarini sanoat standartlari (Claude Code, Gemini CLI, Codex CLI, OpenHands, Cline, Roo Code) bilan solishtirib, har bir qism uchun real dalil va test natijasini qayd etadi.

## Qobiliyatlar Matritsasi

| Imkoniyat | Holat (v0.2.0) | Qayerda amalga oshirilgan | Tasdiqlovchi tekshiruv |
|---|---|---|---|
| **Haqiqiy SSE token va reasoning oqimi** | Ishlaydi | `services/runtime/src/providers.rs` (`chat_completion_stream`), `engine.rs` (`token_delta`, `reasoning_delta`) | `cargo test --test harness_e2e` (OpenAI SSE mock server orqali tekshirildi) |
| **Ko'p qadamli suhbat xotirasi + biriktirilgan fayllar** | Ishlaydi | `engine.rs` (`messages` + `compaction_checkpoints` + `attachments`) | `harness_e2e` Turn 2 Turn 1 ni ko'rishi tasdiqlandi |
| **Fayl tizimi & Git vositalari** (`folder_tree`, `glob_files`, `grep_text`, `read_file_range`, `edit_file_block`, `apply_patch`, `revert_patch`, `git_inspect`) | Ishlaydi | `services/runtime/src/tools.rs`, `engine.rs` | `cargo test` (`revert_preserves_subsequent_user_edits`, `harness_e2e`, `tests/e2e`) |
| **Jarrohlik blok tahrirlash (`edit_file_block`)** | Ishlaydi | `tools.rs` (`prepare_block_edit`) | `harness_e2e` (kodning faqat kerakli qismini o'zgartirib diff tayyorladi) |
| **Tasdiqdan keyin loop'ni davom ettirish (Resume Loop)** | Ishlaydi | `engine.rs` (`approval_waiters` oneshot), `server.rs` (`notify_approval_waiter`) | `harness_e2e` (`AskEveryTime` da to'xtadi, tasdiqdan keyin test bajarib yakunladi) |
| **Deterministik Pre-Tool Safety Hook** (`rm -rf`, hardcoded secret yozish bloklanadi) | Ishlaydi | `tools.rs` (`check_pre_tool_hooks`) | `harness_e2e` (`rm -rf /` va `nvapi-...` bloklanishi test qilindi) |
| **Terminal & Job Objects Process-Tree Cancel** | Ishlaydi | `tools.rs` (`attach_to_kill_on_close_job`) | `cargo test` (`terminal_cancel_kills_process_tree`) |
| **Avtomatik 75% Kontekst Ixchamlash + O'lchagich** | Ishlaydi | `context.rs` + `engine.rs` | `cargo test` (`compact_3x_overflow_recovers_initial_requirement_and_test_error`) |
| **Loyiha Xotirasi (`memory_read`/`memory_save`) & Jonli Reja (`update_plan`)** | Ishlaydi | `db.rs` (`project_memory`, `run_plans`), `engine.rs`, `LivePlanAndSubagents.tsx` | `harness_e2e` (`plan_updated` va `memory_save` hodisalari tasdiqlandi) |
| **Parallel Subagent Delegatsiyasi (3 worker, fayl lock)** | Ishlaydi | `orchestrator.rs` (`TaskScheduler`), `engine.rs` (`delegate_subagents`), `LivePlanAndSubagents.tsx` | `cargo test` + `harness_e2e` (`subagent_completed`) |
| **Skills (`SKILL.md` 3-tier), MCP (`stdio` + Streamable HTTP), Plaginlar** | Ishlaydi | `extensions.rs`, `engine.rs` (`load_skill`, `mcp_call`) | `cargo test` + `tests/e2e` (`mcp-stdio-fixture` & `mcp-http-fixture`) |
| **3-bosqichli Web Qidiruv (robots.txt/403 hurmat qiluvchi)** | Ishlaydi | `search.rs`, `engine.rs` (`web_search`) | `cargo test` (`citation_verifier_distinguishes_snippet_and_unsupported_claims`) |
| **Ajratilgan Brauzer UI Testlash (alohida `BrowserContext`)** | Ishlaydi | `browser.rs`, `browser-worker/index.mjs`, `engine.rs` (`browser_run`) | `tests/e2e` (`checkout-bug-demo` + 2 context cookie izolyatsiyasi) |
| **Odatiy Qorong'i (Dark) rejim + Gemini Rainbow Animatsiyalari** | Ishlaydi | `index.html`, `studio.css`, `ActivityVisualizer.tsx`, `ThinkingDrawer.tsx` | `tests/e2e` + `browser` subagent vizual auditi |
