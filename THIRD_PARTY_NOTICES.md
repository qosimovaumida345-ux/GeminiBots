# Third-Party Notices

Gemini Minis (formerly Gemini Bots) includes or adapts small, license-compatible portions of the following open-source projects. All upstream branding, logos, installers, update endpoints, telemetry, and unrelated components were intentionally excluded.

---

## 1. Opensky

- **Repository:** https://github.com/saadkamal/opensky
- **Pinned Commit:** `4a9ef71015c045ef5daf0ff4c9d138876aac53f6`
- **Adapted Files / Concepts:** Overlay coordinate marking, pointer label styling, and pointer feedback mechanics adapted for Tauri/React in:
  - `apps/desktop/src/styles/openskyOverlay.css`
  - `apps/desktop/src/lib/opensky.ts`
  - `apps/desktop/src/components/DeepDiveOverlay.tsx`
- **License:** MIT License

```text
MIT License

Copyright (c) 2026 Saad Kamal and Opensky contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## 2. BUADive

- **Repository:** https://github.com/AliSharjeell/BUADive
- **Pinned Commit:** `ab3cfb13c1d7047aae45dfdf93927556253fbe54`
- **Adapted Concepts / Reference Architecture:** Clean-room adaptation for Gemini Minis DeepDive (Rust Win32 + Tauri/React):
  - Compact core system prompt + lazy app-specific addenda (`lazy_app_addendum` in `services/runtime/src/deepdive.rs`) — zero prompt bloat on normal turns, Paint watertight stroke guidance, Blender GUI-only guidance, Excalidraw/Canvas/Docs/Game guidance.
  - Non-coalescing stroke drawing (`MOUSEEVENTF_MOVE_NOCOALESCE`), Catmull-Rom / linear polyline subdivision, parametric shapes (`circle`, `ellipse`, `arc`, `rect`, `line`, `polygon`, `star`), and paced canvas drawing (`services/runtime/src/computer_use.rs`).
  - Relative middle-button viewport drag + RAII modifier/button release guards for Blender 3D navigation (`send_drag_extended`).
  - Native Windows `CF_DIB` clipboard screenshot capture (`capture_window_or_rect_to_clipboard`) for cross-app pasting.
  - Safety-gated sequential `steps` batching inside `plan_and_run_loop`.
- **License:** MIT License

```text
MIT License

Copyright (c) 2026 Ali Sharjeel

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
