"""Gemini Bots Unit 4 GAIA Agent harness with multi-provider failover and loop guards."""

from __future__ import annotations

import json
import os
import re
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Mapping

import requests

from gaia_formatter import GAIA_SYSTEM_PROMPT, extract_gaia_final_answer
from gaia_tools import (
    TOOL_DEFINITIONS,
    AttachmentUnavailableError,
    download_task_file,
    execute_tool,
)

DEFAULT_SCORING_API_URL = "https://agents-course-unit4-scoring.hf.space"

ENV_PRIORITY_ORDER: list[tuple[str, str]] = [
    ("NVIDIA_NIM_API_KEY", "nvidia_nim"),
    ("GEMINI_API_KEY", "gemini"),
    ("OPENROUTER_API_KEY", "openrouter"),
    ("OPENAI_API_KEY", "openai"),
    ("ANTHROPIC_API_KEY", "anthropic"),
    ("LLM_API_KEY", "custom"),
    ("HF_TOKEN", "hf_router"),
]

PROVIDER_CATALOG: dict[str, dict[str, Any]] = {
    "nvidia_nim": {
        "base_url": "https://integrate.api.nvidia.com/v1/chat/completions",
        "models": [
            "nvidia/nemotron-3.5-super-vl-120b-a12b",
            "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
            "z-ai/glm-5.3-flash",
            "moonshotai/kimi-k3.1-pro",
        ],
        "vision_model": "nvidia/nemotron-3.5-super-vl-120b-a12b",
        "audio_model": "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
    },
    "gemini": {
        "base_url": "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
        "models": [
            "gemini-3.8-flash",
            "gemini-3.7-flash",
            "gemini-3.5-flash",
            "gemini-3.5-flash-lite",
            "gemini-flash-latest",
        ],
        "vision_model": "gemini-3.8-flash",
    },
    "openrouter": {
        "base_url": "https://openrouter.ai/api/v1/chat/completions",
        "models": [
            "google/gemini-4-neon",
            "deepseek/deepseek-v4.1-flash-1017",
            "qwen/qwen4-max",
            "google/gemini-4-hydrogen",
        ],
        "vision_model": "google/gemini-4-hydrogen",
    },
    "openai": {
        "base_url": "https://api.openai.com/v1/chat/completions",
        "models": ["gpt-4o", "gpt-4o-mini"],
        "vision_model": "gpt-4o",
    },
    "anthropic": {
        "base_url": "https://api.anthropic.com/v1/messages",
        "models": ["claude-sonnet-4-20250514", "claude-3-5-sonnet-latest"],
        "vision_model": "claude-sonnet-4-20250514",
    },
    "hf_router": {
        "base_url": "https://router.huggingface.co/v1/chat/completions",
        "models": ["Qwen/Qwen2.5-72B-Instruct", "meta-llama/Llama-3.3-70B-Instruct"],
        "vision_model": "Qwen/Qwen2.5-VL-72B-Instruct",
    },
}

_TEXTUAL_TOOL_CALL_RE = re.compile(
    r"<tool_call>\s*(\{.*?\})\s*</tool_call>",
    re.IGNORECASE | re.DOTALL,
)


@dataclass
class ProviderConfig:
    provider: str
    api_key: str
    base_url: str
    models: list[str]
    vision_model: str


def detect_provider_from_key(api_key: str) -> str | None:
    """Infer LLM provider from well-known API key prefixes."""
    k = (api_key or "").strip()
    if not k:
        return None
    if k.startswith("AIza"):
        return "gemini"
    if k.startswith("nvapi-"):
        return "nvidia_nim"
    if k.startswith("sk-or-"):
        return "openrouter"
    if k.startswith("sk-ant-"):
        return "anthropic"
    if k.startswith("hf_"):
        return "hf_router"
    if k.startswith("sk-"):
        return "openai"
    return None


def inspect_configured_secrets(env: Mapping[str, str] | None = None) -> dict[str, bool]:
    """Return boolean availability of provider secrets (never returns secret values)."""
    src = env if env is not None else os.environ
    return {var_name: bool((src.get(var_name) or "").strip()) for var_name, _ in ENV_PRIORITY_ORDER}


def resolve_provider_config(
    provider_choice: str = "auto",
    api_key_override: str = "",
    model_override: str = "",
    env: Mapping[str, str] | None = None,
) -> ProviderConfig:
    """Resolve provider endpoint, API key, and ordered fallback model list."""
    src = env if env is not None else os.environ
    choice = (provider_choice or "auto").strip().lower()
    key_override = (api_key_override or "").strip()
    mdl_override = (model_override or "").strip()

    chosen_provider = choice
    chosen_key = key_override

    if chosen_provider == "auto":
        if chosen_key:
            inferred = detect_provider_from_key(chosen_key)
            if inferred:
                chosen_provider = inferred
            elif (src.get("LLM_API_BASE") or "").strip():
                chosen_provider = "custom"
            else:
                chosen_provider = "openai"
        else:
            for env_var, prov_name in ENV_PRIORITY_ORDER:
                candidate = (src.get(env_var) or "").strip()
                if not candidate:
                    continue
                if prov_name == "custom" and not (src.get("LLM_API_BASE") or "").strip():
                    continue
                chosen_provider = prov_name
                chosen_key = candidate
                break

    if chosen_provider == "auto":
        raise RuntimeError(
            "No LLM API key configured. Add GEMINI_API_KEY, NVIDIA_NIM_API_KEY, OPENROUTER_API_KEY, "
            "OPENAI_API_KEY, or ANTHROPIC_API_KEY in Space Settings -> Secrets (or paste a key in the UI)."
        )

    if not chosen_key:
        env_var_map = {prov: var for var, prov in ENV_PRIORITY_ORDER}
        expected_var = env_var_map.get(chosen_provider, "LLM_API_KEY")
        chosen_key = (src.get(expected_var) or "").strip()
        if not chosen_key:
            raise RuntimeError(
                f"Provider '{chosen_provider}' selected, but no key was supplied and env var "
                f"'{expected_var}' is empty."
            )

    if chosen_provider == "custom":
        base_url = (src.get("LLM_API_BASE") or "").strip()
        if not base_url:
            raise RuntimeError("Custom provider requires LLM_API_BASE environment variable.")
        if not base_url.rstrip("/").endswith("/chat/completions"):
            base_url = base_url.rstrip("/") + "/chat/completions"
        default_model = (src.get("LLM_MODEL") or "gpt-4o").strip()
        models = [mdl_override] if mdl_override else [default_model]
        vision_model = models[0]
        return ProviderConfig(
            provider="custom",
            api_key=chosen_key,
            base_url=base_url,
            models=models,
            vision_model=vision_model,
        )

    spec = PROVIDER_CATALOG.get(chosen_provider)
    if spec is None:
        raise RuntimeError(f"Unsupported provider '{chosen_provider}'.")

    models = list(spec["models"])
    if mdl_override:
        models = [mdl_override] + [m for m in models if m != mdl_override]
    vision_model = mdl_override or str(spec["vision_model"])

    return ProviderConfig(
        provider=chosen_provider,
        api_key=chosen_key,
        base_url=str(spec["base_url"]),
        models=models,
        vision_model=vision_model,
    )


class LLMClient:
    """Unified multi-provider chat + tool calling + vision/audio client."""

    def __init__(
        self,
        config: ProviderConfig,
        post_fn: Callable[..., Any] | None = None,
        sleep_fn: Callable[[float], None] | None = None,
    ) -> None:
        self.config = config
        self._post_fn = post_fn or requests.post
        self._sleep_fn = sleep_fn or time.sleep

    def supports_native_audio(self) -> bool:
        return self.config.provider in {"gemini", "nvidia_nim"}

    def _openai_headers(self) -> dict[str, str]:
        headers = {
            "Authorization": f"Bearer {self.config.api_key}",
            "Content-Type": "application/json",
        }
        if self.config.provider == "openrouter":
            headers["HTTP-Referer"] = "https://huggingface.co/spaces/qosimovaumida345/gemini-bots-gaia-agent"
            headers["X-Title"] = "Gemini Bots GAIA Agent"
        return headers

    def _anthropic_headers(self) -> dict[str, str]:
        return {
            "x-api-key": self.config.api_key,
            "anthropic-version": "2023-06-01",
            "Content-Type": "application/json",
        }

    def _call_with_retry(self, url: str, headers: dict[str, str], payload: dict[str, Any]) -> dict[str, Any]:
        last_error = "Unknown upstream error"
        for attempt in range(3):
            try:
                resp = self._post_fn(url, headers=headers, json=payload, timeout=65)
                if resp.status_code in {429, 502, 503, 504}:
                    last_error = f"HTTP {resp.status_code}: {resp.text[:300]}"
                    if attempt < 2:
                        self._sleep_fn(1.5 * (2**attempt))
                        continue
                    raise RuntimeError(last_error)
                if resp.status_code == 402 and self.config.provider == "hf_router":
                    raise RuntimeError(
                        "Hugging Face Inference Router returned HTTP 402 (requires pre-paid HF credits). "
                        "Configure NVIDIA_NIM_API_KEY, GEMINI_API_KEY, or OPENROUTER_API_KEY "
                        "in Space Secrets or the API Key Override field."
                    )
                if resp.status_code >= 400:
                    raise RuntimeError(f"HTTP {resp.status_code}: {resp.text[:400]}")
                return dict(resp.json())
            except requests.RequestException as exc:
                last_error = f"Network error: {exc}"
                if attempt < 1:
                    self._sleep_fn(1.5)
                    continue
                raise RuntimeError(last_error) from exc
        raise RuntimeError(last_error)

    def _chat_openai_compat(
        self,
        model: str,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None,
        temperature: float,
        max_tokens: int,
        disable_thinking: bool = False,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "model": model,
            "messages": messages,
            "temperature": temperature,
            "max_tokens": max_tokens,
        }
        if self.config.provider == "nvidia_nim":
            payload["temperature"] = min(0.85, max(0.05, float(temperature)))
            payload["top_p"] = 0.95
            if disable_thinking:
                payload["chat_template_kwargs"] = {
                    "enable_thinking": False,
                    "clear_thinking": True,
                }
        if tools:
            payload["tools"] = tools
            payload["tool_choice"] = "auto"
        data = self._call_with_retry(self.config.base_url, self._openai_headers(), payload)
        choices = data.get("choices") or []
        if not choices:
            raise RuntimeError(f"Empty choices returned by {model}")
        msg = choices[0].get("message") or {}
        content = msg.get("content") or ""
        if isinstance(content, list):
            content = "\n".join(str(part.get("text", "")) for part in content if isinstance(part, dict))
        raw_tcs = msg.get("tool_calls") or []
        if not str(content).strip() and not raw_tcs:
            if not disable_thinking:
                return self._chat_openai_compat(
                    model=model,
                    messages=messages,
                    tools=tools,
                    temperature=temperature,
                    max_tokens=max_tokens,
                    disable_thinking=True,
                )
            reasoning_text = str(msg.get("reasoning_content") or "").strip()
            if reasoning_text:
                lines = [ln.strip() for ln in reasoning_text.splitlines() if ln.strip()]
                content = lines[-1] if lines else reasoning_text
        tool_calls = []
        for tc in raw_tcs:
            fn = tc.get("function") or {}
            arg_raw = fn.get("arguments") or "{}"
            try:
                parsed_args = json.loads(arg_raw) if isinstance(arg_raw, str) else dict(arg_raw)
            except Exception:
                parsed_args = {}
            tool_calls.append(
                {
                    "id": tc.get("id") or f"call_{len(tool_calls) + 1}",
                    "name": fn.get("name", ""),
                    "arguments": parsed_args,
                    "raw_arguments": arg_raw if isinstance(arg_raw, str) else json.dumps(parsed_args),
                }
            )
        return {"content": str(content), "tool_calls": tool_calls}

    def _chat_anthropic(
        self,
        model: str,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None,
        temperature: float,
        max_tokens: int,
    ) -> dict[str, Any]:
        system_parts: list[str] = []
        anth_msgs: list[dict[str, Any]] = []
        for m in messages:
            role = m.get("role")
            if role == "system":
                system_parts.append(str(m.get("content", "")))
            elif role == "assistant":
                blocks: list[dict[str, Any]] = []
                if m.get("content"):
                    blocks.append({"type": "text", "text": str(m["content"])})
                for tc in m.get("tool_calls") or []:
                    fn = tc.get("function") or {}
                    try:
                        arg_obj = json.loads(fn.get("arguments") or "{}")
                    except Exception:
                        arg_obj = {}
                    blocks.append(
                        {
                            "type": "tool_use",
                            "id": tc.get("id") or "toolu_1",
                            "name": fn.get("name", ""),
                            "input": arg_obj,
                        }
                    )
                anth_msgs.append({"role": "assistant", "content": blocks or [{"type": "text", "text": ""}]})
            elif role == "tool":
                anth_msgs.append(
                    {
                        "role": "user",
                        "content": [
                            {
                                "type": "tool_result",
                                "tool_use_id": m.get("tool_call_id") or "toolu_1",
                                "content": str(m.get("content", "")),
                            }
                        ],
                    }
                )
            else:
                anth_msgs.append({"role": "user", "content": m.get("content", "")})

        payload: dict[str, Any] = {
            "model": model,
            "system": "\n\n".join(system_parts),
            "messages": anth_msgs,
            "max_tokens": max_tokens,
            "temperature": temperature,
        }
        if tools:
            payload["tools"] = [
                {
                    "name": t["function"]["name"],
                    "description": t["function"].get("description", ""),
                    "input_schema": t["function"].get("parameters", {"type": "object", "properties": {}}),
                }
                for t in tools
            ]
        data = self._call_with_retry(self.config.base_url, self._anthropic_headers(), payload)
        text_out: list[str] = []
        tool_calls: list[dict[str, Any]] = []
        for block in data.get("content") or []:
            if not isinstance(block, dict):
                continue
            if block.get("type") == "text":
                text_out.append(str(block.get("text", "")))
            elif block.get("type") == "tool_use":
                inp = block.get("input") or {}
                tool_calls.append(
                    {
                        "id": block.get("id") or f"toolu_{len(tool_calls) + 1}",
                        "name": block.get("name", ""),
                        "arguments": inp,
                        "raw_arguments": json.dumps(inp),
                    }
                )
        return {"content": "\n".join(text_out), "tool_calls": tool_calls}

    def chat(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
        temperature: float = 0.2,
        max_tokens: int = 4096,
        disable_thinking: bool = False,
    ) -> dict[str, Any]:
        errors: list[str] = []
        for model in self.config.models:
            try:
                if self.config.provider == "anthropic":
                    return self._chat_anthropic(model, messages, tools, temperature, max_tokens)
                return self._chat_openai_compat(
                    model,
                    messages,
                    tools,
                    temperature,
                    max_tokens,
                    disable_thinking=disable_thinking,
                )
            except Exception as exc:
                err_txt = str(exc)
                errors.append(f"{model}: {err_txt}")
                if "HTTP 402" in err_txt or "HTTP 401" in err_txt or "HTTP 403" in err_txt:
                    raise RuntimeError(err_txt) from exc
                continue
        raise RuntimeError("All configured models failed: " + " | ".join(errors))

    def complete_simple(
        self,
        system_prompt: str,
        user_prompt: str,
        temperature: float = 0.0,
        max_tokens: int = 256,
    ) -> str:
        res = self.chat(
            messages=[
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
            tools=None,
            temperature=temperature,
            max_tokens=max(int(max_tokens or 256), 256),
            disable_thinking=True,
        )
        return str(res.get("content") or "").strip()

    def _gemini_native_multimodal(self, b64_data: str, mime_type: str, prompt: str) -> str:
        candidates_order: list[str] = []
        for candidate in [self.config.vision_model or "gemini-3.8-flash", "gemini-3.5-flash-lite"]:
            if candidate and candidate not in candidates_order:
                candidates_order.append(candidate)

        payload = {
            "contents": [
                {
                    "parts": [
                        {"text": prompt},
                        {"inline_data": {"mime_type": mime_type, "data": b64_data}},
                    ]
                }
            ],
            "generationConfig": {"temperature": 0.1, "maxOutputTokens": 1024},
        }
        last_exc: Exception | None = None
        for model in candidates_order:
            url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={self.config.api_key}"
            try:
                data = self._call_with_retry(url, {"Content-Type": "application/json"}, payload)
                candidates = data.get("candidates") or []
                parts = ((candidates[0].get("content") or {}).get("parts") or []) if candidates else []
                return "\n".join(str(p.get("text", "")) for p in parts if isinstance(p, dict)).strip()
            except Exception as exc:
                last_exc = exc
                continue
        if last_exc is not None:
            raise last_exc
        return ""

    def audio_analyze(self, b64_data: str, mime_type: str, prompt: str) -> str:
        if self.config.provider == "gemini":
            return self._gemini_native_multimodal(b64_data=b64_data, mime_type=mime_type, prompt=prompt)
        if self.config.provider == "nvidia_nim":
            lower_mime = (mime_type or "").lower()
            if "wav" in lower_mime:
                audio_fmt = "wav"
            elif "ogg" in lower_mime:
                audio_fmt = "ogg"
            elif "flac" in lower_mime:
                audio_fmt = "flac"
            elif "m4a" in lower_mime or "mp4" in lower_mime:
                audio_fmt = "m4a"
            else:
                audio_fmt = "mp3"
            audio_model = str(
                PROVIDER_CATALOG["nvidia_nim"].get(
                    "audio_model", "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning"
                )
            )
            messages = [
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": prompt},
                        {"type": "input_audio", "input_audio": {"data": b64_data, "format": audio_fmt}},
                    ],
                }
            ]
            res = self._chat_openai_compat(
                model=audio_model,
                messages=messages,
                tools=None,
                temperature=0.1,
                max_tokens=2048,
                disable_thinking=False,
            )
            return str(res.get("content") or "").strip()
        raise RuntimeError("Native audio endpoint requires Gemini or NVIDIA NIM.")

    def vision_analyze(self, b64_data: str, mime_type: str, prompt: str) -> str:
        if self.config.provider == "gemini":
            return self._gemini_native_multimodal(b64_data=b64_data, mime_type=mime_type, prompt=prompt)
        if self.config.provider == "anthropic":
            payload = {
                "model": self.config.vision_model,
                "max_tokens": 2048,
                "messages": [
                    {
                        "role": "user",
                        "content": [
                            {
                                "type": "image",
                                "source": {"type": "base64", "media_type": mime_type, "data": b64_data},
                            },
                            {"type": "text", "text": prompt},
                        ],
                    }
                ],
            }
            data = self._call_with_retry(self.config.base_url, self._anthropic_headers(), payload)
            return "\n".join(str(b.get("text", "")) for b in (data.get("content") or []) if b.get("type") == "text")

        messages = [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": prompt},
                    {"type": "image_url", "image_url": {"url": f"data:{mime_type};base64,{b64_data}"}},
                ],
            }
        ]
        res = self._chat_openai_compat(
            model=self.config.vision_model,
            messages=messages,
            tools=None,
            temperature=0.1,
            max_tokens=2048,
        )
        return str(res.get("content") or "").strip()


def _parse_textual_tool_calls(content: str) -> list[dict[str, Any]]:
    """Extract fallback <tool_call>{name, arguments}</tool_call> blocks when models emit text."""
    calls: list[dict[str, Any]] = []
    for idx, match in enumerate(_TEXTUAL_TOOL_CALL_RE.finditer(content or ""), start=1):
        try:
            obj = json.loads(match.group(1))
        except Exception:
            continue
        if not isinstance(obj, dict) or not obj.get("name"):
            continue
        args = obj.get("arguments") or obj.get("args") or {}
        if isinstance(args, str):
            try:
                args = json.loads(args)
            except Exception:
                args = {}
        if not isinstance(args, dict):
            args = {}
        calls.append(
            {
                "id": f"txt_call_{idx}",
                "name": str(obj["name"]),
                "arguments": args,
                "raw_arguments": json.dumps(args),
            }
        )
    return calls


class GeminiBotsGaiaAgent:
    """Autonomous Gemini Bots ReAct + Code-Interpreter agent for GAIA Level 1 tasks."""

    def __init__(
        self,
        provider_choice: str = "auto",
        api_key_override: str = "",
        model_override: str = "",
        scoring_api_url: str = DEFAULT_SCORING_API_URL,
        max_steps: int = 10,
        llm_client: LLMClient | None = None,
    ) -> None:
        if llm_client is not None:
            self.llm = llm_client
        else:
            cfg = resolve_provider_config(
                provider_choice=provider_choice,
                api_key_override=api_key_override,
                model_override=model_override,
            )
            self.llm = LLMClient(cfg)
        self.scoring_api_url = scoring_api_url.rstrip("/")
        self.max_steps = max(1, min(int(max_steps or 10), 16))

    def _build_user_prompt(self, question: str, attached_path: str | None) -> str:
        if not attached_path:
            return question.strip()
        fname = Path(attached_path).name
        ext = Path(attached_path).suffix.lower()
        hint = "read_file"
        if ext in {".mp3", ".wav", ".m4a", ".ogg", ".flac", ".aac"}:
            hint = "transcribe_audio"
        elif ext in {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"}:
            hint = "analyze_image"
        elif ext in {".py"}:
            hint = "read_file or run_python"
        return (
            f"{question.strip()}\n\n"
            f"[Attached task file available in workspace: '{fname}'. "
            f"Inspect it first using `{hint}` with file_path='{fname}'.]"
        )

    def __call__(
        self,
        question: str,
        task_id: str | None = None,
        file_name: str | None = None,
    ) -> str:
        with tempfile.TemporaryDirectory(prefix="gb_gaia_") as tmp_dir:
            attached_path: str | None = None
            if task_id and (file_name or "").strip():
                try:
                    attached_path = download_task_file(
                        api_url=self.scoring_api_url,
                        task_id=task_id,
                        file_name=str(file_name).strip(),
                        work_dir=tmp_dir,
                    )
                except AttachmentUnavailableError as exc:
                    return f"AGENT ERROR: Missing attachment file ({exc})"
                except Exception as exc:
                    attached_path = None
                    question = f"{question}\n\n[Note: file download warning: {exc}]"

            messages: list[dict[str, Any]] = [
                {"role": "system", "content": GAIA_SYSTEM_PROMPT},
                {"role": "user", "content": self._build_user_prompt(question, attached_path)},
            ]

            recent_signatures: list[str] = []
            consecutive_tool_errors = 0
            consecutive_breaker_hits = 0
            force_final_next = False
            raw_final = ""

            for step in range(self.max_steps):
                force_final = (step == self.max_steps - 1) or force_final_next
                if force_final and step > 0:
                    messages.append(
                        {
                            "role": "user",
                            "content": (
                                "Final turn reached (no tools available). Output ONLY the bare exact-match answer "
                                "now (e.g. a single surname, number, or short phrase). NEVER write 'Let me...' "
                                "or multi-sentence explanations."
                            ),
                        }
                    )
                resp = self.llm.chat(
                    messages=messages,
                    tools=None if force_final else TOOL_DEFINITIONS,
                    temperature=0.1,
                    max_tokens=4096,
                )
                content = str(resp.get("content") or "").strip()
                tool_calls = list(resp.get("tool_calls") or [])
                if not tool_calls and not force_final:
                    tool_calls = _parse_textual_tool_calls(content)
                    if tool_calls:
                        content = _TEXTUAL_TOOL_CALL_RE.sub("", content).strip()

                if not tool_calls or force_final:
                    raw_final = content
                    break

                messages.append(
                    {
                        "role": "assistant",
                        "content": content or None,
                        "tool_calls": [
                            {
                                "id": tc["id"],
                                "type": "function",
                                "function": {
                                    "name": tc["name"],
                                    "arguments": tc.get("raw_arguments") or json.dumps(tc.get("arguments") or {}),
                                },
                            }
                            for tc in tool_calls
                        ],
                    }
                )

                for tc in tool_calls:
                    t_name = str(tc["name"])
                    t_args = dict(tc.get("arguments") or {})
                    sig = f"{t_name}:{json.dumps(t_args, sort_keys=True)}"
                    recent_signatures.append(sig)

                    is_consec_dup = len(recent_signatures) >= 2 and recent_signatures[-1] == recent_signatures[-2]
                    is_alternating_loop = (
                        len(recent_signatures) >= 4
                        and recent_signatures[-1] == recent_signatures[-3]
                        and recent_signatures[-2] == recent_signatures[-4]
                    )
                    is_repeat_excess = recent_signatures.count(sig) >= 3

                    if is_consec_dup:
                        consecutive_breaker_hits += 1
                        tool_out = (
                            f"Loop circuit-breaker: repeated identical call '{t_name}' twice consecutively. "
                            "Do NOT call this exact query again — pivot to a different tool or emit your exact final answer now."
                        )
                    elif is_alternating_loop:
                        consecutive_breaker_hits += 1
                        tool_out = (
                            f"Loop circuit-breaker: detected repeating alternating loop (A->B->A->B) on '{t_name}'. "
                            "Stop alternating between the same queries — change strategy, inspect a new source, or emit your exact final answer now."
                        )
                    elif is_repeat_excess:
                        consecutive_breaker_hits += 1
                        tool_out = (
                            f"Loop circuit-breaker: '{t_name}' was already called {recent_signatures.count(sig)} times "
                            "with identical arguments. Pivot to a new tool/query or emit your final answer now."
                        )
                    else:
                        consecutive_breaker_hits = 0
                        tool_out = execute_tool(
                            name=t_name,
                            args=t_args,
                            work_dir=tmp_dir,
                            llm_client=self.llm,
                        )
                        if tool_out.startswith(("Error:", f"Tool '{t_name}' failed:")):
                            consecutive_tool_errors += 1
                            if consecutive_tool_errors >= 3:
                                tool_out += (
                                    f"\n[Warning: {consecutive_tool_errors} consecutive tool errors. "
                                    "Fix arguments, switch tools, or provide your best verified answer.]"
                                )
                        else:
                            consecutive_tool_errors = 0

                    if consecutive_breaker_hits >= 3 or consecutive_tool_errors >= 4:
                        force_final_next = True

                    messages.append(
                        {
                            "role": "tool",
                            "tool_call_id": tc["id"],
                            "content": tool_out,
                        }
                    )

            return extract_gaia_final_answer(question=question, raw_answer=raw_final, llm_client=self.llm)
