# DeepDive 1.7.6 release-candidate verification

Tested locally on Windows on 2026-12-30. Results are scoped to the tested build, not a claim of general-purpose model parity with Skydive.

## Automated gates

- Desktop: 261 passed; cloud: 138 passed; web: 9 passed; worker: 6 passed; sandbox: 4 passed.
- Runtime: 371 unit tests and 15 integration tests passed (12 unit tests and 3 pointer tests initially ignored, 2 filtered); the three native pointer tests subsequently passed in a separate run. Tauri: 17 passed.
- Android: 12 JVM tests passed and debug APK built. The first restricted-environment runs failed; the normal build succeeded.
- Selected local E2E: 19 passed, 42 skipped, 0 failed. The prior four failures were fixed; the skipped cases are not counted as passing.
- Real local speech fixtures: four recorded clips decoded locally and accepted by the revised voice gate. Local Uzbek STT fixture benchmark passed; warm p50 across clips was 73–191 ms and observed per-clip p95 was 93–201 ms. The two expected addressed-command wake matches passed with Uzbek enabled. No audio or transcript is included here. This is not live microphone or word-error-rate validation.
- Provider 429/503 and cancellation tests use controlled loopback/mock failures; they are not proof of uninterrupted upstream service.

## Native Windows checks

- Paint drawing and clipboard capture, Blender GUI orbit/pan/Add hotkey (after a failed initial run and readiness fix), Chrome click/type, Notepad, and calculator passed their scratch/native checks. These are not evidence of independent model-driven completion of arbitrary tasks.
- Separate DeepDive shortcut, per-window AppID and icon, runtime lifecycle and closing passed; two distinct colored bot cursor overlays delivered separate tagged clicks in a scratch window. Physical pointer input remains serialized with focus/ownership protection.
- Example observed local command latency for Chrome launch/restore: 15.26 s before, 0.84 s after. This isolated sample excludes model inference and does not establish a general speedup ratio.
- Local Windows NSIS installer built. Roblox Studio editor launch remains blocked: its updater obtained a newer version but that version directory did not contain the editor executable. The editor check correctly reported unverified, not PASS.

## Remaining validation

Live microphones in noisy rooms, production/free provider end-to-end responses and actual upstream rate limits, and live Telegram/Roblox account switching are not fully verified. A green CI status does not replace these checks. No real account was logged out or messaging performed for validation; no live paid provider call was made.
