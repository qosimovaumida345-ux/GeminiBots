"""Offline unit tests for the Gemini Bots Hugging Face GAIA Agent Space."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

PACKAGE_DIR = Path(__file__).resolve().parents[1]
if str(PACKAGE_DIR) not in sys.path:
    sys.path.insert(0, str(PACKAGE_DIR))

from gaia_formatter import clean_gaia_answer, extract_gaia_final_answer  # noqa: E402
import gaia_tools  # noqa: E402
import run_eval  # noqa: E402
from gemini_bots_agent import (  # noqa: E402
    PROVIDER_CATALOG,
    GeminiBotsGaiaAgent,
    LLMClient,
    detect_provider_from_key,
    inspect_configured_secrets,
    resolve_provider_config,
)


class GaiaFormatterTests(unittest.TestCase):
    def test_clean_gaia_answer_strips_think_prefixes_quotes_and_trailing_period(self) -> None:
        raw = "<think>step 1 check\nstep 2 done</think>\n\n**FINAL ANSWER:** \"Paris.\""
        self.assertEqual(clean_gaia_answer(raw), "Paris")
        self.assertEqual(clean_gaia_answer("javobi : 70"), "70")
        self.assertEqual(clean_gaia_answer("Javob: 70."), "70")
        self.assertEqual(clean_gaia_answer("Natija: 70"), "70")

    def test_clean_gaia_answer_preserves_us_abbreviation_and_numbers(self) -> None:
        self.assertEqual(clean_gaia_answer("Answer: U.S."), "U.S.")
        self.assertEqual(clean_gaia_answer("`42`."), "42")
        self.assertEqual(clean_gaia_answer("```text\napple, banana, cherry\n```"), "apple, banana, cherry")

    def test_extract_gaia_final_answer_invokes_llm_for_verbose_draft(self) -> None:
        mock_llm = MagicMock()
        mock_llm.complete_simple.return_value = "17"
        verbose = (
            "Based on the calculations in the attached spreadsheet, we first sum all weekday sales "
            "and divide by the constant factor. Therefore, the total is 17 items."
        )
        out = extract_gaia_final_answer("How many items?", verbose, llm_client=mock_llm)
        self.assertEqual(out, "17")
        mock_llm.complete_simple.assert_called_once()


class GaiaToolsTests(unittest.TestCase):
    def test_path_traversal_blocked(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(ValueError):
                gaia_tools.resolve_in_work_dir("../secret.txt", tmp)
            with self.assertRaises(ValueError):
                gaia_tools.sanitize_attachment_filename("../evil.xlsx")
            with self.assertRaises(ValueError):
                gaia_tools.sanitize_attachment_filename("sub/evil.xlsx")

    def test_ssrf_guard_blocks_loopback_and_private_ips(self) -> None:
        for bad_url in [
            "http://127.0.0.1:8080/admin",
            "http://localhost:3000",
            "http://169.254.169.254/latest/meta-data/",
            "http://10.0.0.1/internal",
            "file:///etc/passwd",
        ]:
            with self.assertRaises(ValueError):
                gaia_tools.fetch_webpage(bad_url)

    def test_youtube_id_extraction(self) -> None:
        self.assertEqual(
            gaia_tools.extract_youtube_video_id("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10"),
            "dQw4w9WgXcQ",
        )
        self.assertEqual(
            gaia_tools.extract_youtube_video_id("https://youtu.be/dQw4w9WgXcQ"),
            "dQw4w9WgXcQ",
        )
        self.assertEqual(
            gaia_tools.extract_youtube_video_id("https://www.youtube.com/shorts/dQw4w9WgXcQ"),
            "dQw4w9WgXcQ",
        )
        self.assertIsNone(gaia_tools.extract_youtube_video_id("https://example.com/watch"))

    def test_run_python_executes_and_cleans_temp_script(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out = gaia_tools.run_python("print(sum(range(1, 11)))", work_dir=tmp)
            self.assertIn("exit_code: 0", out)
            self.assertIn("55", out)
            self.assertEqual(list(Path(tmp).glob(".gaia_exec_*.py")), [])

    def test_read_file_csv_json_and_optional_xlsx(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            csv_path = Path(tmp) / "menu.csv"
            csv_path.write_text("item,price\nApple,2\nOrange,3\n", encoding="utf-8")
            csv_out = gaia_tools.read_file("menu.csv", work_dir=tmp)
            self.assertIn("Apple | 2", csv_out)

            try:
                import openpyxl  # type: ignore
            except ImportError:
                openpyxl = None

            if openpyxl is not None:
                wb = openpyxl.Workbook()
                ws = wb.active
                ws.title = "Sales"
                ws.append(["Category", "Amount"])
                ws.append(["Food", 12.5])
                ws.append(["Drink", 7.5])
                xlsx_path = Path(tmp) / "sales.xlsx"
                wb.save(xlsx_path)
                wb.close()
                xlsx_out = gaia_tools.read_file("sales.xlsx", work_dir=tmp)
                self.assertIn("Workbook sheets: Sales", xlsx_out)
                self.assertIn("Amount=20.0", xlsx_out)


class ProviderAndAgentLoopTests(unittest.TestCase):
    def test_detect_provider_from_key_prefixes(self) -> None:
        self.assertEqual(detect_provider_from_key("AIzaTest123"), "gemini")
        self.assertEqual(detect_provider_from_key("nvapi-abc"), "nvidia_nim")
        self.assertEqual(detect_provider_from_key("sk-or-v1-abc"), "openrouter")
        self.assertEqual(detect_provider_from_key("sk-ant-abc"), "anthropic")
        self.assertEqual(detect_provider_from_key("hf_xyz"), "hf_router")
        self.assertEqual(detect_provider_from_key("sk-proj-abc"), "openai")

    def test_resolve_provider_priority_and_secret_summary_never_leaks_values(self) -> None:
        fake_env = {
            "HF_TOKEN": "hf_secret_token",
            "NVIDIA_NIM_API_KEY": "nvapi-secret",
            "GEMINI_API_KEY": "AIzaSecretGemini",
        }
        cfg = resolve_provider_config(provider_choice="auto", env=fake_env)
        self.assertEqual(cfg.provider, "nvidia_nim")
        self.assertEqual(cfg.api_key, "nvapi-secret")
        self.assertEqual(cfg.models[0], "nvidia/nemotron-3.5-super-vl-120b-a12b")

        client = LLMClient(cfg)
        self.assertTrue(client.supports_native_audio())

        # Verify native NVIDIA NIM audio_analyze sends input_audio payload
        fake_http_resp = MagicMock()
        fake_http_resp.status_code = 200
        fake_http_resp.json.return_value = {"choices": [{"message": {"content": "hello world"}}]}
        mock_post = MagicMock(return_value=fake_http_resp)
        nim_client = LLMClient(cfg, post_fn=mock_post)
        audio_out = nim_client.audio_analyze("AAAA", "audio/mpeg", "Transcribe")
        self.assertEqual(audio_out, "hello world")
        sent_payload = mock_post.call_args.kwargs["json"]
        self.assertEqual(sent_payload["model"], "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning")
        self.assertEqual(sent_payload["messages"][0]["content"][1]["type"], "input_audio")
        self.assertEqual(sent_payload["messages"][0]["content"][1]["input_audio"]["format"], "mp3")

        # Ensure deprecated or non-existent models are absent
        all_catalog_models = {m for spec in PROVIDER_CATALOG.values() for m in spec["models"]}
        for forbidden in [
            "gemini-2.5-flash",
            "gemini-2.5-pro",
            "gemini-2.0-flash",
            "deepseek-ai/deepseek-v3.2",
            "meta/llama-3.3-70b-instruct",
        ]:
            self.assertNotIn(forbidden, all_catalog_models)

        flags = inspect_configured_secrets(fake_env)
        self.assertTrue(flags["GEMINI_API_KEY"])
        self.assertTrue(flags["NVIDIA_NIM_API_KEY"])
        self.assertFalse(flags["OPENROUTER_API_KEY"])
        self.assertNotIn("AIzaSecretGemini", repr(flags))
        self.assertNotIn("nvapi-secret", repr(flags))

    def test_agent_loop_with_attachment_download_python_tool_and_circuit_breaker(self) -> None:
        class _FakeResp:
            def __init__(self, payload: bytes) -> None:
                self._payload = payload

            def raise_for_status(self) -> None:
                return None

            def iter_content(self, chunk_size: int = 65536):
                yield self._payload

        fake_llm = MagicMock(spec=LLMClient)
        # Step 0: call read_file
        # Step 1: call read_file identically (2nd consecutive identical -> triggers loop breaker)
        # Step 2: call run_python using the downloaded CSV
        # Step 3: emit final formatted answer
        fake_llm.chat.side_effect = [
            {
                "content": "",
                "tool_calls": [
                    {
                        "id": "c1",
                        "name": "read_file",
                        "arguments": {"file_path": "numbers.csv"},
                        "raw_arguments": '{"file_path": "numbers.csv"}',
                    }
                ],
            },
            {
                "content": '<tool_call>{"name": "read_file", "arguments": {"file_path": "numbers.csv"}}</tool_call>',
                "tool_calls": [],
            },
            {
                "content": "",
                "tool_calls": [
                    {
                        "id": "c3",
                        "name": "run_python",
                        "arguments": {
                            "code": "import csv\nwith open('numbers.csv') as f:\n rows=list(csv.reader(f))[1:]\n print(sum(int(r[0]) for r in rows))"
                        },
                        "raw_arguments": json.dumps(
                            {
                                "code": "import csv\nwith open('numbers.csv') as f:\n rows=list(csv.reader(f))[1:]\n print(sum(int(r[0]) for r in rows))"
                            }
                        ),
                    }
                ],
            },
            {"content": "FINAL ANSWER: 60.", "tool_calls": []},
        ]

        agent = GeminiBotsGaiaAgent(
            scoring_api_url="https://mock.scoring.local",
            max_steps=8,
            llm_client=fake_llm,
        )

        with patch("gaia_tools.requests.get", return_value=_FakeResp(b"val\n10\n20\n30\n")) as mock_get:
            ans = agent(
                "Sum the numbers in the attached CSV.",
                task_id="task-csv-1",
                file_name="numbers.csv",
            )

        self.assertEqual(ans, "60")
        mock_get.assert_called_once()
        # Verify circuit breaker fired on the second identical read_file turn
        recorded_messages = fake_llm.chat.call_args_list[-1].kwargs["messages"]
        tool_contents = [str(m.get("content", "")) for m in recorded_messages if m.get("role") == "tool"]
        self.assertTrue(
            any("Loop circuit-breaker" in msg for msg in tool_contents),
            f"Expected Loop circuit-breaker in {tool_contents!r}",
        )

    def test_transcribe_audio_missing_whisper_returns_actionable_message(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            audio_file = Path(tmp) / "clip.mp3"
            audio_file.write_bytes(b"ID3")
            with patch("gaia_tools._get_whisper_model", side_effect=ImportError("No module named faster_whisper")):
                msg = gaia_tools.transcribe_audio("clip.mp3", work_dir=tmp, llm_client=None)
            self.assertIn("GEMINI_API_KEY", msg)
            self.assertIn("faster-whisper", msg)


class RunEvalRunnerTests(unittest.TestCase):
    def test_incremental_save_resume_skips_completed_and_retries_errors(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            save_file = Path(tmp) / "gaia_results.json"
            run_eval.save_results_incremental(
                save_file,
                [
                    {"task_id": "t1", "question": "Q1", "submitted_answer": "42"},
                    {"task_id": "t2", "question": "Q2", "submitted_answer": "AGENT ERROR: timeout"},
                ],
            )
            questions = [
                {"task_id": "t1", "question": "Q1", "file_name": ""},
                {"task_id": "t2", "question": "Q2", "file_name": ""},
                {"task_id": "t3", "question": "Q3", "file_name": "data.csv"},
            ]
            called_ids: list[str] = []

            def fake_agent(q: str, task_id: str | None = None, file_name: str | None = None) -> str:
                called_ids.append(task_id or "")
                return "Paris" if task_id == "t2" else "100"

            results = run_eval.run_evaluation(
                agent=fake_agent,
                api_url="https://mock.scoring.local",
                save_path=save_file,
                resume=True,
                questions=questions,
            )
            self.assertEqual(called_ids, ["t2", "t3"])
            self.assertEqual([r["submitted_answer"] for r in results], ["42", "Paris", "100"])

            reloaded = run_eval.load_saved_results(save_file)
            self.assertEqual(len(reloaded), 3)

            payload = run_eval.build_submission_payload(
                username="qosimovaumida345",
                agent_code="https://huggingface.co/spaces/qosimovaumida345/gemini-bots-gaia-agent/tree/main",
                results=reloaded,
            )
            self.assertEqual(payload["username"], "qosimovaumida345")
            self.assertIn("/spaces/qosimovaumida345/gemini-bots-gaia-agent/tree/main", payload["agent_code"])
            self.assertEqual(
                payload["answers"],
                [
                    {"task_id": "t1", "submitted_answer": "42"},
                    {"task_id": "t2", "submitted_answer": "Paris"},
                    {"task_id": "t3", "submitted_answer": "100"},
                ],
            )

    def test_save_results_incremental_handles_windows_permission_error_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            save_file = Path(tmp) / "gaia_results.json"
            with patch("run_eval.os.replace", side_effect=PermissionError(13, "Access is denied")), patch(
                "run_eval.time.sleep"
            ):
                out_path = run_eval.save_results_incremental(
                    save_file,
                    [{"task_id": "t1", "submitted_answer": "ok"}],
                )
            self.assertEqual(out_path, save_file)
            self.assertTrue(save_file.exists())
            self.assertFalse(save_file.with_name(save_file.name + ".tmp").exists())
            loaded = run_eval.load_saved_results(save_file)
            self.assertEqual(loaded, [{"task_id": "t1", "submitted_answer": "ok"}])

    def test_validate_submission_quality_blocks_excessive_errors(self) -> None:
        bad_results = [
            {"task_id": "t1", "submitted_answer": "AGENT ERROR: HTTP 403"},
            {"task_id": "t2", "submitted_answer": "AGENT ERROR: HTTP 403"},
            {"task_id": "t3", "submitted_answer": "42"},
        ]
        with self.assertRaises(RuntimeError):
            run_eval.validate_submission_quality(bad_results, force_submit=False)
        # Explicit override allows submission
        run_eval.validate_submission_quality(bad_results, force_submit=True)
        # Mostly valid results (< 50% errors) pass without override
        mostly_ok = [
            {"task_id": "t1", "submitted_answer": "AGENT ERROR: timeout"},
            {"task_id": "t2", "submitted_answer": "Paris"},
            {"task_id": "t3", "submitted_answer": "42"},
        ]
        run_eval.validate_submission_quality(mostly_ok, force_submit=False)

    def test_preflight_llm_check_fails_fast_on_403(self) -> None:
        mock_agent = MagicMock()
        mock_agent.llm.config.provider = "nvidia_nim"
        mock_agent.llm.config.models = ["stepfun-ai/step-5-preview"]
        mock_agent.llm.complete_simple.side_effect = RuntimeError('HTTP 403: {"title":"Forbidden"}')
        with self.assertRaises(RuntimeError) as ctx:
            run_eval.preflight_llm_check(mock_agent)
        self.assertIn("HTTP 403", str(ctx.exception))
        self.assertIn("nvidia_nim", str(ctx.exception))

    def test_build_arg_parser_accepts_standard_flags(self) -> None:
        parser = run_eval.build_arg_parser()
        parsed = parser.parse_args(["--dry-run", "--provider", "nvidia_nim", "--resume", "--retry-errors"])
        self.assertTrue(parsed.dry_run)
        self.assertEqual(parsed.provider, "nvidia_nim")
        self.assertTrue(parsed.resume)
        self.assertTrue(parsed.retry_errors)

    def test_run_evaluation_preserves_trailing_reused_rows_and_recognizes_error_prefixes(self) -> None:
        self.assertTrue(run_eval.is_error_answer("AGENT ERROR: missing"))
        self.assertTrue(run_eval.is_error_answer("AttachmentUnavailableError: 404"))
        self.assertTrue(run_eval.is_error_answer("   "))
        self.assertFalse(run_eval.is_error_answer("42"))

        with tempfile.TemporaryDirectory() as tmp:
            save_file = Path(tmp) / "gaia_results.json"
            run_eval.save_results_incremental(
                save_file,
                [
                    {"task_id": "t1", "question": "Q1", "submitted_answer": "ans1"},
                    {"task_id": "t2", "question": "Q2", "submitted_answer": "AGENT ERROR: 404"},
                    {"task_id": "t3", "question": "Q3", "submitted_answer": "ans3"},
                    {"task_id": "t4", "question": "Q4", "submitted_answer": "ans4"},
                ],
            )
            questions = [
                {"task_id": "t1", "question": "Q1", "file_name": ""},
                {"task_id": "t2", "question": "Q2", "file_name": ""},
                {"task_id": "t3", "question": "Q3", "file_name": ""},
                {"task_id": "t4", "question": "Q4", "file_name": ""},
            ]
            called_ids: list[str] = []

            def fake_agent(q: str, task_id: str | None = None, file_name: str | None = None) -> str:
                called_ids.append(task_id or "")
                return "ans2-fixed"

            results = run_eval.run_evaluation(
                agent=fake_agent,
                api_url="https://mock.scoring.local",
                save_path=save_file,
                resume=True,
                questions=questions,
            )
            self.assertEqual(called_ids, ["t2"])
            self.assertEqual([r["task_id"] for r in results], ["t1", "t2", "t3", "t4"])
            reloaded = run_eval.load_saved_results(save_file)
            self.assertEqual(
                [(r["task_id"], r["submitted_answer"]) for r in reloaded],
                [("t1", "ans1"), ("t2", "ans2-fixed"), ("t3", "ans3"), ("t4", "ans4")],
            )


class Track3ReliabilityAndToolTests(unittest.TestCase):
    def test_html_to_clean_text_preserves_links_and_strips_boilerplate(self) -> None:
        html = """
        <html><body>
          <nav><a href="/home">Nav Home</a></nav>
          <header>Site Banner</header>
          <aside>Sidebar Ad</aside>
          <main>
            <p>Read <a href="1.E:_Exercises">1.E: Exercises</a> and <a href="https://nasa.gov/report.pdf">NASA PDF</a>.</p>
            <p>Ignore <a href="#top">Back to top</a> and <a href="javascript:void(0)">JS Link</a>.</p>
            <table><tr><th>Item</th><th>Qty</th></tr><tr><td>Apples</td><td>5</td></tr></table>
          </main>
          <footer>Copyright</footer>
        </body></html>
        """
        cleaned = gaia_tools._html_to_clean_text(html, base_url="https://chem.libretexts.org/Books/index.html")
        self.assertIn("1.E: Exercises (https://chem.libretexts.org/Books/1.E:_Exercises)", cleaned)
        self.assertIn("NASA PDF (https://nasa.gov/report.pdf)", cleaned)
        self.assertNotIn("Nav Home", cleaned)
        self.assertNotIn("Site Banner", cleaned)
        self.assertNotIn("Sidebar Ad", cleaned)
        self.assertNotIn("Copyright", cleaned)
        self.assertNotIn("#top", cleaned)
        self.assertNotIn("javascript:", cleaned)
        self.assertIn("| Apples | 5 |", cleaned)

    def test_fetch_webpage_403_retry_pdf_and_search_term_windowing(self) -> None:
        resp_403 = MagicMock(status_code=403, is_redirect=False, headers={})
        resp_html = MagicMock(
            status_code=200,
            is_redirect=False,
            headers={"Content-Type": "text/html; charset=utf-8"},
            content=(
                b"<html><body>"
                + b"<p>Intro paragraph line.</p>" * 20
                + b"<p>Target Section: Answer is 777.</p>"
                + b"<p>Trailing line.</p>" * 20
                + b"</body></html>"
            ),
        )
        resp_html.iter_content.return_value = []

        with patch("gaia_tools.assert_safe_public_url", side_effect=lambda u: u), patch(
            "gaia_tools.requests.get", side_effect=[resp_403, resp_html]
        ) as mock_get:
            out = gaia_tools.fetch_webpage(
                "https://stats.example.org/data",
                max_chars=400,
                search_term="Target Section",
            )
        self.assertEqual(mock_get.call_count, 2)
        first_ua = mock_get.call_args_list[0].kwargs["headers"]["User-Agent"]
        retry_ua = mock_get.call_args_list[1].kwargs["headers"]["User-Agent"]
        self.assertEqual(first_ua, gaia_tools.USER_AGENT)
        self.assertIn("Mozilla/5.0", retry_ua)
        self.assertIn("Answer is 777", out)

        # Remote PDF detection via %PDF- magic header and pypdf extraction
        fake_pdf_resp = MagicMock(
            status_code=200,
            is_redirect=False,
            headers={"Content-Type": "application/octet-stream"},
            content=b"%PDF-1.4\n%fake",
        )
        fake_pdf_resp.iter_content.return_value = []
        fake_page = MagicMock()
        fake_page.extract_text.return_value = "NASA Mission Summary: 1979 launch."
        fake_reader = MagicMock(pages=[fake_page])

        with patch("gaia_tools.assert_safe_public_url", side_effect=lambda u: u), patch(
            "gaia_tools.requests.get", return_value=fake_pdf_resp
        ), patch("pypdf.PdfReader", return_value=fake_reader):
            pdf_out = gaia_tools.fetch_webpage("https://science.example.org/doc", search_term="Mission Summary")
        self.assertIn("--- Page 1 ---", pdf_out)
        self.assertIn("1979 launch", pdf_out)

    def test_web_search_filters_seo_spam_and_relaxes_quoted_query(self) -> None:
        calls: list[str] = []

        class FakeDDGS:
            def text(self, query: str, max_results: int = 8):
                calls.append(query)
                if '"' in query or " OR " in query:
                    return [
                        {"title": "Spam Ad", "href": "https://www.lespac.com/item", "body": "spam"},
                        {"title": "Job Post", "href": "https://www.linkedin.com/jobs/view/123", "body": "jobs"},
                        {"title": "Pin", "href": "https://www.pinterest.com/pin/1", "body": "pin"},
                    ]
                return [
                    {"title": "Official Bio", "href": "https://example.org/bio", "body": "Real fact 1"},
                    {"title": "Discography", "href": "https://music.example.org/albums", "body": "Real fact 2"},
                ]

        with patch("gaia_tools._get_ddgs_class", return_value=FakeDDGS):
            out = gaia_tools.web_search('"Mercedes Sosa" ("studio albums" OR "discography")', max_results=5)
        self.assertEqual(len(calls), 2)
        self.assertNotIn('"', calls[1])
        self.assertNotIn(" OR ", calls[1])
        self.assertNotIn("lespac.com", out)
        self.assertNotIn("linkedin.com/jobs", out)
        self.assertNotIn("pinterest.com", out)
        self.assertIn("https://example.org/bio", out)
        self.assertIn("https://music.example.org/albums", out)

    def test_wikipedia_lang_namespace_revision_date_and_search_term(self) -> None:
        with self.assertRaises(ValueError):
            gaia_tools.wikipedia_search("test", lang="en.evil.com")

        search_resp = MagicMock()
        search_resp.json.return_value = {"query": {"search": [{"title": "NPB", "snippet": "Roster"}]}}
        with patch("gaia_tools.requests.get", return_value=search_resp) as mock_get:
            s_out = gaia_tools.wikipedia_search("選手", limit=3, lang="ja", namespace=4)
        self.assertIn("NPB", s_out)
        called_url = mock_get.call_args.args[0]
        called_params = mock_get.call_args.kwargs["params"]
        self.assertEqual(called_url, "https://ja.wikipedia.org/w/api.php")
        self.assertEqual(called_params["srnamespace"], "4")

        rev_resp = MagicMock()
        rev_resp.json.return_value = {
            "query": {"pages": {"100": {"revisions": [{"revid": 987654321, "timestamp": "2023-07-10T08:00:00Z"}]}}}
        }
        parse_resp = MagicMock()
        parse_resp.json.return_value = {
            "parse": {
                "title": "1928 Summer Olympics",
                "text": {
                    "*": (
                        "<p>Lead info</p>" * 30
                        + "<h2>Participating National Olympic Committees</h2>"
                        + "<table><tr><th>NOC</th><th>Athletes</th></tr><tr><td>Argentina</td><td>81</td></tr></table>"
                    )
                },
            }
        }
        with patch("gaia_tools.requests.get", side_effect=[rev_resp, parse_resp]) as mock_get_page:
            page_out = gaia_tools.wikipedia_page(
                "1928 Summer Olympics",
                lang="en",
                revision_date="2023-07-15",
                search_term="Participating National Olympic Committees",
                max_chars=500,
            )
        self.assertEqual(mock_get_page.call_count, 2)
        rev_params = mock_get_page.call_args_list[0].kwargs["params"]
        parse_params = mock_get_page.call_args_list[1].kwargs["params"]
        self.assertEqual(rev_params["rvstart"], "2023-07-15T23:59:59Z")
        self.assertEqual(parse_params["oldid"], "987654321")
        self.assertIn("oldid=987654321", page_out)
        self.assertIn("| Argentina | 81 |", page_out)

    def test_download_task_file_gaia_files_dir_and_missing_404_fail_closed(self) -> None:
        with tempfile.TemporaryDirectory() as files_dir, tempfile.TemporaryDirectory() as work_dir:
            (Path(files_dir) / "sample.txt").write_text("local attachment data", encoding="utf-8")
            with patch("gaia_tools.requests.get") as mock_get:
                local_path = gaia_tools.download_task_file(
                    api_url="https://mock.scoring.local",
                    task_id="task-local-1",
                    file_name="sample.txt",
                    work_dir=work_dir,
                    files_dir=files_dir,
                )
            mock_get.assert_not_called()
            self.assertIsNotNone(local_path)
            self.assertEqual(Path(local_path).read_text(encoding="utf-8"), "local attachment data")

            resp_404 = MagicMock(status_code=404, text="No file path associated with task_id")
            with patch("gaia_tools.requests.get", return_value=resp_404):
                with self.assertRaises(gaia_tools.AttachmentUnavailableError):
                    gaia_tools.download_task_file(
                        api_url="https://mock.scoring.local",
                        task_id="task-404",
                        file_name="missing.mp3",
                        work_dir=work_dir,
                        files_dir="",
                    )

        fake_llm = MagicMock(spec=LLMClient)
        agent = GeminiBotsGaiaAgent(scoring_api_url="https://mock.scoring.local", llm_client=fake_llm)
        resp_404 = MagicMock(status_code=404, text="Not found")
        with patch("gaia_tools.requests.get", return_value=resp_404), patch.dict(
            "os.environ", {"GAIA_FILES_DIR": ""}, clear=False
        ):
            out = agent("What is in the file?", task_id="task-missing-1", file_name="missing.mp3")
        self.assertTrue(out.startswith("AGENT ERROR: Missing attachment file"))
        fake_llm.chat.assert_not_called()

    def test_agent_alternating_loop_circuit_breaker(self) -> None:
        fake_llm = MagicMock(spec=LLMClient)
        call_a = {"id": "a1", "name": "web_search", "arguments": {"query": "alpha"}, "raw_arguments": '{"query": "alpha"}'}
        call_b = {"id": "b1", "name": "web_search", "arguments": {"query": "beta"}, "raw_arguments": '{"query": "beta"}'}
        call_a2 = {"id": "a2", "name": "web_search", "arguments": {"query": "alpha"}, "raw_arguments": '{"query": "alpha"}'}
        call_b2 = {"id": "b2", "name": "web_search", "arguments": {"query": "beta"}, "raw_arguments": '{"query": "beta"}'}
        fake_llm.chat.side_effect = [
            {"content": "", "tool_calls": [call_a]},
            {"content": "", "tool_calls": [call_b]},
            {"content": "", "tool_calls": [call_a2]},
            {"content": "", "tool_calls": [call_b2]},
            {"content": "42", "tool_calls": []},
        ]
        agent = GeminiBotsGaiaAgent(scoring_api_url="https://mock.scoring.local", max_steps=6, llm_client=fake_llm)
        with patch("gaia_tools.web_search", return_value="Mock result") as mock_ws:
            ans = agent("Find answer")
        self.assertEqual(ans, "42")
        self.assertEqual(mock_ws.call_count, 3)
        recorded_messages = fake_llm.chat.call_args_list[-1].kwargs["messages"]
        tool_msgs = [str(m.get("content", "")) for m in recorded_messages if m.get("role") == "tool"]
        self.assertTrue(any("alternating loop (A->B->A->B)" in msg for msg in tool_msgs))

    def test_analyze_youtube_video_schema_and_mocked_frame_grid_assembly(self) -> None:
        import numpy as np  # type: ignore

        tool_names = [t["function"]["name"] for t in gaia_tools.TOOL_DEFINITIONS]
        self.assertIn("analyze_youtube_video", tool_names)
        self.assertEqual(len(tool_names), 11)

        with tempfile.TemporaryDirectory() as tmp:
            no_vis = gaia_tools.analyze_youtube_video("L1vXCYZAYYM", "Count birds", work_dir=tmp, llm_client=None)
            self.assertIn("No vision-capable LLM client", no_vis)

            fake_llm = MagicMock()
            fake_llm.vision_analyze.return_value = "3 birds visible"

            class FakeYDL:
                def __init__(self, opts):
                    self.opts = opts

                def __enter__(self):
                    return self

                def __exit__(self, exc_type, exc, tb):
                    return False

                def download(self, urls):
                    target = Path(self.opts["outtmpl"].replace("%(id)s", "L1vXCYZAYYM").replace("%(ext)s", "mp4"))
                    target.write_bytes(b"fake-mp4")

            import cv2  # type: ignore

            fake_cap = MagicMock()
            fake_cap.isOpened.return_value = True
            fake_cap.get.side_effect = lambda prop: 10.0 if prop == cv2.CAP_PROP_FPS else 100.0
            fake_cap.read.return_value = (True, np.zeros((120, 160, 3), dtype=np.uint8))

            with patch("yt_dlp.YoutubeDL", FakeYDL), patch("cv2.VideoCapture", return_value=fake_cap):
                res = gaia_tools.analyze_youtube_video(
                    "https://www.youtube.com/watch?v=L1vXCYZAYYM",
                    "How many birds?",
                    work_dir=tmp,
                    llm_client=fake_llm,
                    max_frames=4,
                )
            self.assertIn("3 birds visible", res)
            self.assertIn("4 frames", res)
            fake_llm.vision_analyze.assert_called_once()
            self.assertEqual(fake_llm.vision_analyze.call_args.kwargs["mime_type"], "image/png")
            fake_cap.release.assert_called_once()
            self.assertEqual(list(Path(tmp).glob(".yt_*")), [])

    def test_transcribe_audio_preserves_native_audio_error_when_whisper_missing(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            audio_file = Path(tmp) / "clip.mp3"
            audio_file.write_bytes(b"ID3")
            fake_llm = MagicMock()
            fake_llm.supports_native_audio.return_value = True
            fake_llm.audio_analyze.side_effect = RuntimeError("HTTP 503 audio overloaded")
            with patch("gaia_tools._get_whisper_model", side_effect=ImportError("No module named faster_whisper")):
                msg = gaia_tools.transcribe_audio("clip.mp3", work_dir=tmp, llm_client=fake_llm)
            self.assertIn("faster-whisper", msg)
            self.assertIn("HTTP 503 audio overloaded", msg)

    def test_webpage_pagination_size_limit_tiktok_contextual_filter_and_tool_dispatch(self) -> None:
        long_text = "A" * 120 + "MIDDLE_MARKER" + "B" * 120
        page_1 = gaia_tools._extract_focused_view(long_text, max_chars=130, offset=100)
        self.assertIn("Offset 100/", page_1)
        self.assertIn("MIDDLE_MARKER", page_1)
        self.assertIn("offset=", page_1)

        # Oversized (>15 MB) streamed webpage rejected cleanly
        huge_resp = MagicMock(status_code=200, is_redirect=False, headers={"Content-Type": "text/html"})
        huge_resp.iter_content.return_value = [b"x" * (8 * 1024 * 1024), b"y" * (8 * 1024 * 1024)]
        with patch("gaia_tools.assert_safe_public_url", side_effect=lambda u: u), patch(
            "gaia_tools.requests.get", return_value=huge_resp
        ):
            with self.assertRaises(ValueError):
                gaia_tools.fetch_webpage("https://huge.example.org/file")

        # TikTok filtered by default, allowed when query explicitly asks about tiktok
        self.assertTrue(gaia_tools._is_spam_search_url("https://www.tiktok.com/@foo/video/1", "famous violinist"))
        self.assertFalse(gaia_tools._is_spam_search_url("https://www.tiktok.com/@foo/video/1", "tiktok dance trend"))

        # execute_tool dispatches new parameters cleanly
        with tempfile.TemporaryDirectory() as tmp:
            with patch("gaia_tools.wikipedia_page", return_value="wiki-ok") as mock_wp:
                res = gaia_tools.execute_tool(
                    "wikipedia_page",
                    {"title": "NPB", "lang": "ja", "revision_date": "2022-05-01", "search_term": "Roster"},
                    work_dir=tmp,
                )
            self.assertEqual(res, "wiki-ok")
            mock_wp.assert_called_once_with(
                "NPB", lang="ja", revision_date="2022-05-01", search_term="Roster", max_chars=16000, offset=0
            )

        # Consecutive tool errors force clean final answer turn instead of infinite error burning
        fake_llm = MagicMock(spec=LLMClient)
        err_calls = [
            {
                "content": "",
                "tool_calls": [
                    {
                        "id": f"e{i}",
                        "name": "read_file",
                        "arguments": {"file_path": f"missing_{i}.txt"},
                        "raw_arguments": json.dumps({"file_path": f"missing_{i}.txt"}),
                    }
                ],
            }
            for i in range(4)
        ] + [{"content": "fallback answer", "tool_calls": []}]
        fake_llm.chat.side_effect = err_calls
        agent = GeminiBotsGaiaAgent(scoring_api_url="https://mock.scoring.local", max_steps=8, llm_client=fake_llm)
        ans = agent("Check files")
        self.assertEqual(ans, "fallback answer")
        self.assertEqual(fake_llm.chat.call_count, 5)
        self.assertIsNone(fake_llm.chat.call_args_list[-1].kwargs["tools"])

    def test_search_term_preserves_full_50_row_table_and_contiguous_offset_pagination(self) -> None:
        # Regression: 50-row section after TOC hit must fit within max_chars=16000 instead of truncating at 18 lines
        table_rows = ["<h2>Participating National Olympic Committees</h2>", "| NOC | Athletes |"] + [
            f"| Country_{i} | {i * 3} |" for i in range(1, 51)
        ]
        doc = "\n".join(
            ["Intro paragraph"] * 20
            + ["TOC: Participating National Olympic Committees"]
            + ["Filler line"] * 40
            + table_rows
            + ["Tail footer"] * 10
        )
        view = gaia_tools._extract_focused_view(
            doc, max_chars=16000, search_term="Participating National Olympic Committees"
        )
        self.assertIn("Country_1", view)
        self.assertIn("Country_25", view)
        self.assertIn("Country_50", view)

        # Regression: offset pagination must never skip characters between pages
        alphabet_doc = "".join(chr(65 + (i % 26)) for i in range(260))
        p1 = gaia_tools._extract_focused_view(alphabet_doc, max_chars=130, offset=50)
        import re as _re

        m1 = _re.search(r"offset=(\d+)", p1)
        self.assertIsNotNone(m1)
        next_off = int(m1.group(1))
        p2 = gaia_tools._extract_focused_view(alphabet_doc, max_chars=130, offset=next_off)
        b1 = p1.split("\n", 1)[1].split("\n\n[More available:")[0]
        b2 = p2.split("\n", 1)[1].split("\n\n[More available:")[0]
        self.assertEqual(alphabet_doc[50 : 50 + len(b1) + len(b2)], b1 + b2)

    def test_html_adjacent_links_image_alt_and_wiki_validation_and_yt_seq_fallback(self) -> None:
        html = (
            '<p><a href="/a">One</a><a href="/b">Two</a></p>'
            '<p>(<a href="/in">Inside</a>) <a href="/doc.pdf"><img alt="PDF Icon"/></a>.</p>'
        )
        cleaned = gaia_tools._html_to_clean_text(html, base_url="https://example.org/dir/")
        self.assertIn("One (https://example.org/a) Two (https://example.org/b)", cleaned)
        self.assertIn("(Inside (https://example.org/in)) PDF Icon (https://example.org/doc.pdf).", cleaned)

        for bad_lang in ["--", "-en", "en-", "en.evil.com"]:
            with self.assertRaises(ValueError):
                gaia_tools._validate_wiki_lang(bad_lang)
        self.assertEqual(gaia_tools._validate_wiki_lang("zh-classical"), "zh-classical")

        for bad_date in ["2023-02-31", "2023-00-01", "2023-13"]:
            with self.assertRaises(ValueError):
                gaia_tools._normalize_revision_timestamp(bad_date)

        # MediaWiki "missing": "" must report no revision found
        missing_resp = MagicMock()
        missing_resp.json.return_value = {"query": {"pages": {"-1": {"ns": 0, "title": "Nope", "missing": ""}}}}
        with patch("gaia_tools.requests.get", return_value=missing_resp):
            miss_out = gaia_tools.wikipedia_page("Nope", revision_date="2023-07-01")
        self.assertIn("No Wikipedia revision found", miss_out)

        # YouTube sequential fallback when CAP_PROP_FRAME_COUNT == 0
        import cv2  # type: ignore
        import numpy as np  # type: ignore

        with tempfile.TemporaryDirectory() as tmp:
            fake_llm = MagicMock()
            fake_llm.vision_analyze.return_value = "sequential-frame-ok"

            class FakeYDLSeq:
                def __init__(self, opts):
                    self.opts = opts

                def __enter__(self):
                    return self

                def __exit__(self, *args):
                    return False

                def download(self, urls):
                    target = Path(self.opts["outtmpl"].replace("%(id)s", "L1vXCYZAYYM").replace("%(ext)s", "mp4"))
                    target.write_bytes(b"fake-webm")

            fake_cap = MagicMock()
            fake_cap.isOpened.return_value = True
            fake_cap.get.side_effect = lambda prop: 10.0 if prop == cv2.CAP_PROP_FPS else 0.0
            fake_cap.read.side_effect = [(True, np.zeros((60, 80, 3), dtype=np.uint8))] * 25 + [(False, None)]
            with patch("yt_dlp.YoutubeDL", FakeYDLSeq), patch("cv2.VideoCapture", return_value=fake_cap):
                seq_out = gaia_tools.analyze_youtube_video(
                    "L1vXCYZAYYM", "Count objects", work_dir=tmp, llm_client=fake_llm, max_frames=4
                )
            self.assertIn("sequential-frame-ok", seq_out)
            self.assertEqual(list(Path(tmp).glob(".yt_*")), [])

    def test_openai_compat_retries_disable_thinking_when_reasoning_exhausts_content(self) -> None:
        from gemini_bots_agent import LLMClient, ProviderConfig

        cfg = ProviderConfig(
            provider="nvidia_nim",
            api_key="test-key-nim",
            base_url="https://integrate.api.nvidia.com/v1/chat/completions",
            models=["nvidia/nemotron-3.5-super-vl-120b-a12b"],
            vision_model="nvidia/nemotron-3.5-super-vl-120b-a12b",
        )
        client = LLMClient(cfg)
        seen_payloads: list[dict] = []

        def fake_retry(url, headers, payload):
            seen_payloads.append(payload)
            if len(seen_payloads) == 1:
                return {
                    "choices": [
                        {
                            "message": {
                                "content": "",
                                "reasoning_content": "Given uncertainty, let...",
                            }
                        }
                    ]
                }
            return {"choices": [{"message": {"content": "broccoli, celery, lettuce"}}]}

        client._call_with_retry = fake_retry  # type: ignore[method-assign]
        res = client._chat_openai_compat(
            model=cfg.models[0],
            messages=[{"role": "user", "content": "Vegetables only"}],
            tools=None,
            temperature=0.1,
            max_tokens=4096,
            disable_thinking=False,
        )
        self.assertEqual(len(seen_payloads), 2)
        self.assertNotIn("chat_template_kwargs", seen_payloads[0])
        self.assertEqual(
            seen_payloads[1].get("chat_template_kwargs"),
            {"enable_thinking": False, "clear_thinking": True},
        )
        self.assertEqual(res["content"], "broccoli, celery, lettuce")


if __name__ == "__main__":
    unittest.main()
