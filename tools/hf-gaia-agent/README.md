---
title: Gemini Bots GAIA Agent
emoji: 🤖
colorFrom: indigo
colorTo: blue
sdk: static
app_file: index.html
pinned: false
---

# Gemini Bots — Unit 4 GAIA Benchmark Agent

Autonomous multimodal ReAct + Code-Interpreter agent harness built for the **Hugging Face AI Agents Course (Unit 4 Final Project)**, targeting **≥ 30%** Exact Match on GAIA Level 1 questions.

## Architecture & Capabilities
- **Multi-Provider Failover & Prefix Auto-Detection (`gemini_bots_agent.py`)**: Google Gemini (`GEMINI_API_KEY` — text + vision + native audio), NVIDIA NIM (`NVIDIA_NIM_API_KEY`), OpenRouter (`OPENROUTER_API_KEY`), OpenAI (`OPENAI_API_KEY`), Anthropic (`ANTHROPIC_API_KEY`), Custom OpenAI-compatible endpoints (`LLM_API_BASE` + `LLM_API_KEY`), and Hugging Face Inference Router (`HF_TOKEN`).
- **11 Multimodal & Research Tools (`gaia_tools.py`)**:
  - `web_search` (DuckDuckGo + SEO-spam filtering & unquoted query relaxation) & `fetch_webpage` (SSRF-guarded HTML/link/table & remote PDF extraction, 403 browser UA retry, `search_term`/offset pagination)
  - `wikipedia_search` (`lang` + `namespace`) & `wikipedia_page` (`lang`, historical `revision_date` / `oldid` snapshots, markdown tables, `search_term`/offset windowing)
  - `arxiv_search`, `youtube_transcript`, & `analyze_youtube_video` (`yt-dlp` + OpenCV frame contact-sheet vision inspection)
  - `read_file` (`.xlsx`, `.csv`, `.pdf`, `.docx`, `.pptx`, `.zip`, code/text with path-traversal protection)
  - `run_python` (isolated task subprocess interpreter)
  - `transcribe_audio` (Gemini/NVIDIA native audio + `faster-whisper` CPU fallback)
  - `analyze_image` (vision model image analysis via `Pillow` auto-resizing)
- **Reliability & Exact Match (`gaia_formatter.py`)**: Consecutive and alternating (`A->B->A->B`) loop circuit-breakers, `AttachmentUnavailableError` fail-closed handling, trailing-`REUSED`-safe incremental resume (`--resume` / `--retry-errors`), isolated per-task temp workspaces, exponential retry, and deterministic two-stage GAIA **Exact Match** normalization (zero `"FINAL ANSWER"` prefixes or conversational filler).

## Running Evaluation & Submitting

### Option A: Local Runner (100% Free — Recommended for Free HF Accounts)
Hugging Face requires PRO for `cpu-basic` Gradio containers, whereas `agents-course-unit4-scoring.hf.space` accepts standard leaderboard submissions directly while linking this public repository URL (`agent_code`):

```bash
pip install -r requirements.txt
export NVIDIA_NIM_API_KEY="your-key"   # or PowerShell: $env:NVIDIA_NIM_API_KEY="your-key"
python run_eval.py --random --provider nvidia_nim
python run_eval.py --submit --resume --provider nvidia_nim
```

Gemini 3.8 (`gemini-3.8-flash`) is also supported via `--provider gemini` with `GEMINI_API_KEY`.

### Option B: Hosted Gradio Space Mode (`app.py`, Optional on HF PRO)
Update this `README.md` frontmatter to `sdk: gradio`, `sdk_version: 5.25.2`, `app_file: app.py`, `hf_oauth: true`, configure your provider secret under **Settings → Variables and secrets**, and launch from the Gradio UI.
