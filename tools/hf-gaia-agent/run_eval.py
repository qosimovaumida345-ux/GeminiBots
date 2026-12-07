"""Local CLI runner and incremental submission tool for the HF Unit 4 GAIA benchmark."""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path
from typing import Any

import requests

from gemini_bots_agent import (
    DEFAULT_SCORING_API_URL,
    GeminiBotsGaiaAgent,
    PROVIDER_CATALOG,
)

DEFAULT_USERNAME = "qosimovaumida345"
DEFAULT_AGENT_CODE_URL = "https://huggingface.co/spaces/qosimovaumida345/gemini-bots-gaia-agent/tree/main"
DEFAULT_SAVE_PATH = "gaia_results.json"

VALID_PROVIDERS = ["auto", *PROVIDER_CATALOG.keys(), "custom"]


def is_error_answer(answer: Any) -> bool:
    if not isinstance(answer, str):
        return True
    cleaned = answer.strip()
    if not cleaned:
        return True
    return cleaned.startswith("AGENT ERROR:") or cleaned.startswith("AttachmentUnavailableError:")


def load_saved_results(save_path: str | Path) -> list[dict[str, Any]]:
    """Load saved per-question evaluation records from disk if present."""
    path = Path(save_path)
    if not path.exists():
        return []
    raw = json.loads(path.read_text(encoding="utf-8"))
    if isinstance(raw, dict) and isinstance(raw.get("results"), list):
        return list(raw["results"])
    if isinstance(raw, list):
        return list(raw)
    raise ValueError(f"Unsupported saved results format in {path}")


def save_results_incremental(
    save_path: str | Path,
    results: list[dict[str, Any]],
    metadata: dict[str, Any] | None = None,
) -> Path:
    """Persist evaluation progress safely, retrying Windows file locks before direct fallback."""
    path = Path(save_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    payload_text = json.dumps(
        {
            "metadata": metadata or {},
            "results": results,
        },
        indent=2,
        ensure_ascii=False,
    )
    tmp_path = path.with_name(path.name + ".tmp")
    tmp_path.write_text(payload_text, encoding="utf-8")

    replaced = False
    for attempt in range(5):
        try:
            os.replace(tmp_path, path)
            replaced = True
            break
        except OSError:
            if attempt < 4:
                time.sleep(0.08 * (attempt + 1))

    if not replaced:
        path.write_text(payload_text, encoding="utf-8")
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
    return path


def build_submission_payload(
    username: str,
    agent_code: str,
    results: list[dict[str, Any]],
) -> dict[str, Any]:
    """Construct exact POST /submit payload expected by agents-course-unit4-scoring."""
    clean_user = (username or "").strip()
    if not clean_user:
        raise ValueError("username must not be empty")
    clean_code = (agent_code or "").strip()
    if len(clean_code) < 10:
        raise ValueError("agent_code URL must be at least 10 characters")

    answers = []
    for item in results:
        task_id = str(item.get("task_id") or "").strip()
        if not task_id or "submitted_answer" not in item:
            continue
        answers.append(
            {
                "task_id": task_id,
                "submitted_answer": str(item["submitted_answer"]),
            }
        )
    if not answers:
        raise ValueError("No valid task answers available to submit")

    return {
        "username": clean_user,
        "agent_code": clean_code,
        "answers": answers,
    }


def preflight_llm_check(agent: Any) -> str:
    """Run a fast 1-token ping before looping over 20 questions so bad keys fail fast."""
    provider = getattr(getattr(getattr(agent, "llm", None), "config", None), "provider", "unknown")
    model = (getattr(getattr(getattr(agent, "llm", None), "config", None), "models", None) or ["unknown"])[0]
    try:
        reply = agent.llm.complete_simple(
            "Reply with OK.",
            "Ping",
            temperature=0.1,
            max_tokens=8,
        )
        return str(reply or "").strip()
    except Exception as exc:
        raise RuntimeError(
            f"Preflight auth/model check failed for provider='{provider}' (model='{model}'): {exc}. "
            "Verify your API key before running the 20-question evaluation."
        ) from exc


def validate_submission_quality(results: list[dict[str, Any]], force_submit: bool = False) -> None:
    """Refuse to submit broken error answers (>= 50% AGENT ERROR) unless explicitly forced."""
    if force_submit or not results:
        return
    error_count = sum(1 for item in results if is_error_answer(item.get("submitted_answer")))
    if error_count * 2 >= len(results):
        raise RuntimeError(
            f"Submission blocked: {error_count}/{len(results)} answers are AGENT ERRORs. "
            "Fix your API key and re-run with --resume, or pass --force-submit to override."
        )


def fetch_questions(api_url: str) -> list[dict[str, Any]]:
    resp = requests.get(f"{api_url.rstrip('/')}/questions", timeout=20)
    resp.raise_for_status()
    data = resp.json()
    if not isinstance(data, list) or not data:
        raise ValueError("Scoring API returned empty or invalid /questions list")
    return data


def fetch_random_question(api_url: str) -> dict[str, Any]:
    resp = requests.get(f"{api_url.rstrip('/')}/random-question", timeout=20)
    resp.raise_for_status()
    data = resp.json()
    if not isinstance(data, dict) or not data.get("task_id"):
        raise ValueError(f"Unexpected /random-question response: {data!r}")
    return data


def submit_payload(api_url: str, payload: dict[str, Any]) -> dict[str, Any]:
    resp = requests.post(f"{api_url.rstrip('/')}/submit", json=payload, timeout=60)
    resp.raise_for_status()
    return dict(resp.json())


def run_evaluation(
    agent: Any,
    api_url: str,
    save_path: str | Path,
    resume: bool = False,
    questions: list[dict[str, Any]] | None = None,
    retry_errors: bool = False,
) -> list[dict[str, Any]]:
    """Run agent sequentially across evaluation questions with resume + incremental disk persistence."""
    question_items = questions if questions is not None else fetch_questions(api_url)
    effective_resume = bool(resume or retry_errors)
    prior_by_id: dict[str, dict[str, Any]] = {}
    if effective_resume:
        saved_rows = load_saved_results(save_path)
        skipped_errors = 0
        for row in saved_rows:
            tid = str(row.get("task_id") or "").strip()
            if not tid:
                continue
            if is_error_answer(row.get("submitted_answer")):
                skipped_errors += 1
            else:
                prior_by_id[tid] = row
        if saved_rows:
            print(
                f"Resume loaded {len(prior_by_id)} completed answers from {save_path}"
                + (f" ({skipped_errors} error rows queued for retry)" if skipped_errors else "")
                + "."
            )

    ordered_results: list[dict[str, Any]] = []
    total = len(question_items)
    any_reused = False
    any_executed = False

    for idx, item in enumerate(question_items, start=1):
        task_id = str(item.get("task_id") or "").strip()
        question_text = str(item.get("question") or "")
        file_name = str(item.get("file_name") or "")
        if not task_id:
            continue

        if effective_resume and task_id in prior_by_id:
            cached = prior_by_id[task_id]
            ordered_results.append(cached)
            any_reused = True
            print(f"[{idx}/{total}] REUSED {task_id} => {cached['submitted_answer']}")
            continue

        started = time.monotonic()
        print(f"[{idx}/{total}] RUNNING {task_id}" + (f" (file={file_name})" if file_name else "") + "...")
        try:
            answer = str(agent(question_text, task_id=task_id, file_name=file_name))
        except Exception as exc:
            answer = f"AGENT ERROR: {exc}"
        elapsed = round(time.monotonic() - started, 2)

        row = {
            "task_id": task_id,
            "file_name": file_name,
            "question": question_text,
            "submitted_answer": answer,
            "elapsed_sec": elapsed,
        }
        ordered_results.append(row)
        any_executed = True
        print(f"[{idx}/{total}] DONE ({elapsed}s) {task_id} => {answer}")

        seen_ids = {str(r.get("task_id") or "").strip() for r in ordered_results}
        trailing_reused = [
            prior_by_id[str(rem.get("task_id") or "").strip()]
            for rem in question_items[idx:]
            if str(rem.get("task_id") or "").strip() in prior_by_id
            and str(rem.get("task_id") or "").strip() not in seen_ids
        ]
        save_results_incremental(
            save_path,
            ordered_results + trailing_reused,
            metadata={"api_url": api_url, "total_questions": total},
        )

    if ordered_results and (any_reused or any_executed):
        save_results_incremental(
            save_path,
            ordered_results,
            metadata={"api_url": api_url, "total_questions": total},
        )

    return ordered_results


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Run Gemini Bots GAIA Agent locally against the Hugging Face Unit 4 Scoring API."
    )
    mode_group = parser.add_mutually_exclusive_group()
    mode_group.add_argument("--random", action="store_true", help="Run 1 random question (no submit).")
    mode_group.add_argument("--dry-run", action="store_true", help="Run all 20 questions and save JSON (no submit).")
    mode_group.add_argument("--submit", action="store_true", help="Run all 20 questions (or --from-file) and POST /submit.")

    parser.add_argument("--from-file", default="", help="Submit pre-saved results JSON without running the LLM.")
    parser.add_argument("--resume", action="store_true", help="Reuse completed non-error answers from --save file.")
    parser.add_argument(
        "--retry-errors",
        action="store_true",
        help="Re-run only rows that failed (AGENT ERROR / missing attachment) from --save file (implies --resume).",
    )
    parser.add_argument("--save", default=DEFAULT_SAVE_PATH, help=f"Results JSON path (default: {DEFAULT_SAVE_PATH}).")

    parser.add_argument("--provider", choices=VALID_PROVIDERS, default="auto", help="LLM provider preset.")
    parser.add_argument("--api-key", default="", help="Optional API key override (never saved to disk).")
    parser.add_argument("--model", default="", help="Optional primary model override.")
    parser.add_argument("--max-steps", type=int, default=10, help="Max tool iterations per question (default: 10).")

    parser.add_argument("--username", default=DEFAULT_USERNAME, help=f"HF username (default: {DEFAULT_USERNAME}).")
    parser.add_argument("--agent-code", default=DEFAULT_AGENT_CODE_URL, help="Public agent code tree URL.")
    parser.add_argument("--api-url", default=DEFAULT_SCORING_API_URL, help="Scoring API base URL.")
    parser.add_argument("--skip-preflight", action="store_true", help="Skip 1-call LLM key preflight ping.")
    parser.add_argument(
        "--force-submit",
        action="store_true",
        help="Allow POST /submit even when at least half of answers are AGENT ERRORs.",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)

    if not args.random and not args.dry_run and not args.submit:
        parser.print_help()
        return 1

    if args.from_file and not args.submit:
        print("Error: --from-file can only be used together with --submit.", file=sys.stderr)
        return 2

    if args.submit and args.from_file:
        results = load_saved_results(args.from_file)
        print(f"Loaded {len(results)} answers from {args.from_file}.")
        try:
            validate_submission_quality(results, force_submit=args.force_submit)
        except RuntimeError as exc:
            print(f"[SUBMIT BLOCKED] {exc}", file=sys.stderr)
            return 2
        payload = build_submission_payload(args.username, args.agent_code, results)
        score_resp = submit_payload(args.api_url, payload)
        print("\n=== SUBMISSION RESULT ===")
        print(json.dumps(score_resp, indent=2, ensure_ascii=False))
        return 0

    agent = GeminiBotsGaiaAgent(
        provider_choice=args.provider,
        api_key_override=args.api_key,
        model_override=args.model,
        scoring_api_url=args.api_url,
        max_steps=args.max_steps,
    )
    print(f"Initialized GeminiBotsGaiaAgent | provider={agent.llm.config.provider} | model={agent.llm.config.models[0]}")

    if args.random:
        item = fetch_random_question(args.api_url)
        tid = str(item["task_id"])
        q = str(item.get("question") or "")
        fname = str(item.get("file_name") or "")
        print(f"Task ID: {tid}\nAttachment: {fname or '(none)'}\nQuestion: {q}\n")
        ans = agent(q, task_id=tid, file_name=fname)
        print(f"Answer: {ans}")
        return 0

    if not args.skip_preflight:
        try:
            ping = preflight_llm_check(agent)
            print(f"Preflight check OK ({agent.llm.config.provider}): {ping or 'ready'}")
        except RuntimeError as exc:
            print(f"[PREFLIGHT FAILED] {exc}", file=sys.stderr)
            return 2

    results = run_evaluation(
        agent=agent,
        api_url=args.api_url,
        save_path=args.save,
        resume=bool(args.resume or args.retry_errors),
        retry_errors=bool(args.retry_errors),
    )
    print(f"\nSaved {len(results)} results to {args.save}.")

    if args.submit:
        try:
            validate_submission_quality(results, force_submit=args.force_submit)
        except RuntimeError as exc:
            print(f"[SUBMIT BLOCKED] {exc}", file=sys.stderr)
            return 2
        payload = build_submission_payload(args.username, args.agent_code, results)
        score_resp = submit_payload(args.api_url, payload)
        print("\n=== SUBMISSION RESULT ===")
        print(json.dumps(score_resp, indent=2, ensure_ascii=False))

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
