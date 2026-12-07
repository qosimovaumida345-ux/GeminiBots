"""Gradio application for the Gemini Bots Hugging Face Unit 4 GAIA Space."""

import os
from typing import Iterator

import gradio as gr
import pandas as pd
import requests

from gemini_bots_agent import (
    DEFAULT_SCORING_API_URL,
    GeminiBotsGaiaAgent,
    inspect_configured_secrets,
)

DEFAULT_API_URL = os.getenv("GAIA_SCORING_API_URL", DEFAULT_SCORING_API_URL).rstrip("/")

PROVIDER_CHOICES = [
    "auto",
    "gemini",
    "nvidia_nim",
    "openrouter",
    "openai",
    "anthropic",
    "hf_router",
    "custom",
]


def format_secret_status_markdown() -> str:
    """Summarize configured secret names safely (never prints secret values)."""
    flags = inspect_configured_secrets()
    active = [name for name, ok in flags.items() if ok]
    if active:
        badges = ", ".join(f"`{name}`" for name in active)
        return (
            f"**Configured Space Secrets:** {badges}  \n"
            "*(Note: Free Hugging Face accounts need pre-paid credits for `HF_TOKEN` Router HTTP 402; "
            "`NVIDIA_NIM_API_KEY`, `GEMINI_API_KEY`, or `OPENROUTER_API_KEY` are prioritized automatically in `auto` mode.)*"
        )
    return (
        "**Configured Space Secrets:** None detected in environment yet.  \n"
        "Add `NVIDIA_NIM_API_KEY` (recommended primary fleet), `GEMINI_API_KEY` (`gemini-3.8-flash` text + vision + audio), or `OPENROUTER_API_KEY` "
        "in **Space Settings → Variables and secrets**, or paste a key temporarily in **API Key Override** below."
    )


def _fetch_questions(api_url: str) -> list[dict]:
    resp = requests.get(f"{api_url}/questions", timeout=20)
    resp.raise_for_status()
    data = resp.json()
    if not isinstance(data, list) or not data:
        raise ValueError("Scoring API returned an empty or invalid questions list.")
    return data


def _build_agent(provider_choice: str, api_key_override: str, model_override: str, api_url: str) -> GeminiBotsGaiaAgent:
    return GeminiBotsGaiaAgent(
        provider_choice=provider_choice,
        api_key_override=api_key_override,
        model_override=model_override,
        scoring_api_url=api_url,
        max_steps=10,
    )


def test_random_question(
    provider_choice: str,
    api_key_override: str,
    model_override: str,
) -> tuple[str, pd.DataFrame]:
    """Fetch 1 random GAIA question and run the agent without submitting."""
    try:
        agent = _build_agent(provider_choice, api_key_override, model_override, DEFAULT_API_URL)
    except Exception as exc:
        return f"Configuration error: {exc}", pd.DataFrame()

    try:
        resp = requests.get(f"{DEFAULT_API_URL}/random-question", timeout=20)
        resp.raise_for_status()
        item = resp.json()
    except Exception as exc:
        return f"Failed to fetch /random-question: {exc}", pd.DataFrame()

    task_id = str(item.get("task_id") or "")
    question_text = str(item.get("question") or "")
    file_name = str(item.get("file_name") or "")
    if not task_id or not question_text:
        return f"Unexpected question payload: {item}", pd.DataFrame()

    try:
        answer = agent(question_text, task_id=task_id, file_name=file_name)
    except Exception as exc:
        answer = f"AGENT ERROR: {exc}"

    status = (
        f"Single-Question Smoke Test Complete (Not Submitted)\n"
        f"Provider: {agent.llm.config.provider} | Primary Model: {agent.llm.config.models[0]}\n"
        f"Task ID: {task_id} | Attachment: {file_name or '(none)'}\n"
        f"Answer: {answer}"
    )
    df = pd.DataFrame(
        [
            {
                "Task ID": task_id,
                "Attachment": file_name or "-",
                "Question": question_text,
                "Submitted Answer": answer,
            }
        ]
    )
    return status, df


def run_and_submit_all(
    provider_choice: str,
    api_key_override: str,
    model_override: str,
    profile: gr.OAuthProfile | None = None,
) -> Iterator[tuple[str, pd.DataFrame]]:
    """Fetch all 20 Unit 4 GAIA questions, run GeminiBotsGaiaAgent, stream progress, and POST /submit."""
    if profile is None:
        yield "Please sign in with the 'Sign in with Hugging Face' button above before submitting.", pd.DataFrame()
        return

    username = profile.username.strip()
    space_id = (os.getenv("SPACE_ID") or "").strip()
    agent_code = (
        f"https://huggingface.co/spaces/{space_id}/tree/main"
        if space_id
        else f"https://huggingface.co/spaces/{username}/gemini-bots-gaia-agent/tree/main"
    )

    try:
        agent = _build_agent(provider_choice, api_key_override, model_override, DEFAULT_API_URL)
    except Exception as exc:
        yield f"Error initializing Gemini Bots GAIA Agent: {exc}", pd.DataFrame()
        return

    yield (
        f"Authenticated as @{username} | Provider: {agent.llm.config.provider} ({agent.llm.config.models[0]})\n"
        f"Fetching evaluation questions from {DEFAULT_API_URL}/questions ...",
        pd.DataFrame(),
    )

    try:
        questions_data = _fetch_questions(DEFAULT_API_URL)
    except Exception as exc:
        yield f"Error fetching questions: {exc}", pd.DataFrame()
        return

    results_log: list[dict[str, str]] = []
    answers_payload: list[dict[str, str]] = []
    total = len(questions_data)

    for idx, item in enumerate(questions_data, start=1):
        task_id = str(item.get("task_id") or "")
        question_text = item.get("question")
        file_name = str(item.get("file_name") or "")
        if not task_id or question_text is None:
            continue

        yield (
            f"Running Question {idx}/{total} (task {task_id})"
            + (f" [file: {file_name}]" if file_name else "")
            + f" using {agent.llm.config.provider}...",
            pd.DataFrame(results_log),
        )

        try:
            submitted_answer = agent(str(question_text), task_id=task_id, file_name=file_name)
        except Exception as exc:
            submitted_answer = f"AGENT ERROR: {exc}"

        answers_payload.append({"task_id": task_id, "submitted_answer": submitted_answer})
        results_log.append(
            {
                "Task ID": task_id,
                "Attachment": file_name or "-",
                "Question": str(question_text),
                "Submitted Answer": submitted_answer,
            }
        )
        yield (
            f"Completed {idx}/{total}. Latest answer ({task_id}): {submitted_answer}",
            pd.DataFrame(results_log),
        )

    if not answers_payload:
        yield "Agent did not produce any answers to submit.", pd.DataFrame(results_log)
        return

    submission_data = {
        "username": username,
        "agent_code": agent_code,
        "answers": answers_payload,
    }
    yield (
        f"Finished all {len(answers_payload)} questions. Submitting to {DEFAULT_API_URL}/submit ...",
        pd.DataFrame(results_log),
    )

    try:
        resp = requests.post(f"{DEFAULT_API_URL}/submit", json=submission_data, timeout=60)
        resp.raise_for_status()
        result_data = resp.json()
        score_val = result_data.get("score", "N/A")
        final_status = (
            f"Submission Successful!\n"
            f"User: {result_data.get('username', username)}\n"
            f"Overall Score: {score_val}% "
            f"({result_data.get('correct_count', '?')}/{result_data.get('total_attempted', '?')} correct)\n"
            f"Message: {result_data.get('message', 'Submitted to leaderboard.')}\n"
            f"Code URL: {agent_code}"
        )
        yield final_status, pd.DataFrame(results_log)
    except requests.HTTPError as exc:
        detail = exc.response.text[:500] if exc.response is not None else str(exc)
        yield f"Submission Failed (HTTP {exc.response.status_code if exc.response else '?'}): {detail}", pd.DataFrame(results_log)
    except Exception as exc:
        yield f"Submission Failed: {exc}", pd.DataFrame(results_log)


with gr.Blocks(title="Gemini Bots — Unit 4 GAIA Agent") as demo:
    gr.Markdown("# 🤖 Gemini Bots — Hugging Face Unit 4 GAIA Agent")
    gr.Markdown(
        """
        Autonomous ReAct + Code-Interpreter + Multimodal harness targeting **≥ 30%** Exact Match on the Hugging Face AI Agents Course GAIA Level 1 benchmark.

        1. Configure at least one LLM key in **Space Settings → Variables and secrets** (or enter it in **API Key Override** below for this session only).
        2. Click **Sign in with Hugging Face**.
        3. Optional: Click **Test 1 Random Question (No Submit)** to verify your key before running the full 20-question evaluation.
        4. Click **Run Evaluation & Submit All Answers** and claim your certificate at [agents-course/Unit4-Final-Certificate](https://huggingface.co/spaces/agents-course/Unit4-Final-Certificate).
        """
    )

    secret_status = gr.Markdown(format_secret_status_markdown())

    gr.LoginButton()

    with gr.Row():
        provider_dropdown = gr.Dropdown(
            choices=PROVIDER_CHOICES,
            value="auto",
            label="Provider",
        )
        api_key_box = gr.Textbox(
            label="API Key Override (optional, in-memory only)",
            type="password",
            placeholder="nvapi-... (NVIDIA NIM) / AIza... (Gemini 3.8) / sk-or-... / sk-...",
        )
        model_box = gr.Textbox(
            label="Model Override (optional)",
            placeholder="Leave empty for recommended failover chain",
        )

    with gr.Row():
        run_button = gr.Button("Run Evaluation & Submit All Answers", variant="primary")
        smoke_button = gr.Button("Test 1 Random Question (No Submit)", variant="secondary")

    status_output = gr.Textbox(label="Run Status / Submission Result", lines=6, interactive=False)
    results_table = gr.DataFrame(label="Questions and Agent Answers", wrap=True)

    run_button.click(
        fn=run_and_submit_all,
        inputs=[provider_dropdown, api_key_box, model_box],
        outputs=[status_output, results_table],
    )
    smoke_button.click(
        fn=test_random_question,
        inputs=[provider_dropdown, api_key_box, model_box],
        outputs=[status_output, results_table],
    )


if __name__ == "__main__":
    demo.queue(default_concurrency_limit=2).launch(debug=False, share=False)
