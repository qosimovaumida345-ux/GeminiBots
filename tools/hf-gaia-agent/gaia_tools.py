"""Multimodal toolset for the Gemini Bots Unit 4 GAIA Agent."""

from __future__ import annotations

import base64
import calendar
import csv
import io
import ipaddress
import json
import mimetypes
import os
import re
import shutil
import socket
import subprocess
import sys
import threading
import urllib.parse
import uuid
import xml.etree.ElementTree as ET
import zipfile
from datetime import datetime
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, unquote, urlparse

import requests
from bs4 import BeautifulSoup

USER_AGENT = "GeminiBotsGaiaAgent/1.0 (https://huggingface.co/spaces/qosimovaumida345/gemini-bots-gaia-agent)"
BROWSER_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)
DEFAULT_MAX_CHARS = 12000
MAX_WEBPAGE_BYTES = 15 * 1024 * 1024

_AUDIO_EXTENSIONS = {".mp3", ".wav", ".m4a", ".ogg", ".flac", ".aac", ".webm"}
_IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tiff"}

_WHISPER_LOCK = threading.Lock()
_WHISPER_MODEL: Any = None


class AttachmentUnavailableError(RuntimeError):
    """Raised when a task attachment is missing locally and HTTP /files/{task_id} returns 404."""


def _truncate(text: str, max_chars: int = DEFAULT_MAX_CHARS) -> str:
    limit = max(1, int(max_chars or DEFAULT_MAX_CHARS))
    if len(text) <= limit:
        return text
    head = limit // 2
    marker_probe = f"\n\n... [{len(text) - head} chars truncated; use search_term or offset={head}] ...\n\n"
    reserve = len(marker_probe) + 8
    if head + reserve >= limit:
        head = max(1, limit - 40)
        omitted = max(0, len(text) - head)
        short_marker = f"\n\n... [{omitted} chars truncated] ...\n\n"
        if len(short_marker) >= limit:
            return text[:limit]
        return f"{text[: max(0, limit - len(short_marker))]}{short_marker}"
    tail = max(0, limit - head - reserve)
    omitted = max(0, len(text) - head - tail)
    marker = f"\n\n... [{omitted} chars truncated; use search_term or offset={head}] ...\n\n"
    tail = max(0, limit - head - len(marker))
    tail_part = text[-tail:] if tail > 0 else ""
    return f"{text[:head]}{marker}{tail_part}"


def _extract_focused_view(
    text: str,
    max_chars: int = 16000,
    search_term: str = "",
    offset: int = 0,
) -> str:
    """Return focused search-term context windows, paginated slice, or smart head+tail."""
    if not text:
        return ""
    limit = max(1, int(max_chars or 16000))
    off = max(0, int(offset or 0))
    term = (search_term or "").strip()

    if term:
        lines = text.splitlines()
        line_starts: list[int] = []
        cursor = 0
        for ln in lines:
            line_starts.append(cursor)
            cursor += len(ln) + 1

        term_low = term.lower()
        hit_indices = [i for i, ln in enumerate(lines) if term_low in ln.lower()]
        if not hit_indices:
            words = [w for w in re.findall(r"\w+", term_low) if len(w) >= 2]
            if words:
                hit_indices = [
                    i
                    for i in range(len(lines))
                    if all(w in "\n".join(lines[i : i + 3]).lower() for w in words)
                ]
        if not hit_indices:
            note = f"[search_term '{term}' not found in {len(text)} chars; showing general view]\n\n"
            if len(note) >= limit:
                return _truncate(text, limit)
            return note + _extract_focused_view(text, max_chars=limit - len(note), search_term="", offset=off)

        # Group nearby hits into clusters, then expand each cluster to fill available budget cleanly.
        clusters: list[list[int]] = []
        for idx in hit_indices:
            if clusters and idx <= clusters[-1][1] + 10:
                clusters[-1][1] = idx
            else:
                clusters.append([idx, idx])

        header = f"[Focused matches for '{term}' ({len(hit_indices)} hit(s), total {len(text)} chars)]\n"
        if limit <= len(header) + 40:
            header = ""
        used = len(header)
        blocks: list[str] = []
        last_line_emitted = -1
        section_clipped_at_char: int | None = None
        footer_reserve = 56 if limit > 240 else 0

        for k, (first_hit, last_hit) in enumerate(clusters):
            if used >= limit - 40:
                break
            start = max(last_line_emitted + 1, first_hit - 4)
            if start > last_hit:
                continue
            next_before = max(0, clusters[k + 1][0] - 4) if k + 1 < len(clusters) else len(lines)
            min_end = min(len(lines), max(last_hit + 1, start + 1))

            sep = "\n...\n" if blocks else ""
            rem_clusters = len(clusters) - k
            avail_total = limit - used - len(sep) - (footer_reserve if k == len(clusters) - 1 else 0)
            if avail_total <= 40:
                break
            cluster_budget = avail_total if rem_clusters == 1 else max(300, avail_total // rem_clusters)
            cluster_budget = min(cluster_budget, avail_total)

            # Expand forward from start up to next_before while fitting within cluster_budget.
            cur_end = start
            cur_chars = 0
            hard_end = max(min_end, next_before)
            for li in range(start, hard_end):
                add_len = len(lines[li]) + (1 if li > start else 0)
                if cur_end >= min_end and cur_chars + add_len > cluster_budget:
                    break
                cur_chars += add_len
                cur_end = li + 1
                if cur_chars >= cluster_budget and cur_end >= min_end:
                    break

            snippet = "\n".join(lines[start:cur_end])
            if len(snippet) > avail_total:
                pos = snippet.lower().find(term_low)
                if pos > avail_total // 2:
                    c_start = max(0, pos - avail_total // 3)
                    snippet = snippet[c_start : c_start + avail_total]
                    snippet_end_char = min(len(text), line_starts[start] + c_start + len(snippet))
                else:
                    snippet = snippet[:avail_total]
                    snippet_end_char = min(len(text), line_starts[start] + len(snippet))
                if snippet_end_char < len(text):
                    section_clipped_at_char = snippet_end_char
            elif cur_end < len(lines) and cur_end < hard_end and rem_clusters == 1:
                section_clipped_at_char = min(len(text), line_starts[cur_end])

            if snippet:
                blocks.append(snippet)
                used += len(sep) + len(snippet)
                last_line_emitted = cur_end - 1

        out = header + "\n...\n".join(blocks)
        if section_clipped_at_char is not None and section_clipped_at_char < len(text):
            cont_note = f"\n\n[Section continues: pass offset={section_clipped_at_char}]"
            if len(out) + len(cont_note) <= limit:
                out += cont_note
        return out

    if off > 0:
        if off >= len(text):
            return f"[Offset {off} is past end of document ({len(text)} chars). Use a smaller offset.]"
        header = f"[Offset {off}/{len(text)} chars]\n"
        if limit <= len(header) + 20:
            return text[off : off + limit]
        avail = limit - len(header)
        if off + avail >= len(text):
            return header + text[off:]
        max_footer_len = len(f"\n\n[More available: pass offset={len(text)}]")
        if avail > max_footer_len + 20:
            body_len = avail - max_footer_len
            chunk = text[off : off + body_len]
            next_off = off + len(chunk)
            if next_off < len(text):
                return header + chunk + f"\n\n[More available: pass offset={next_off}]"
            return header + chunk
        return header + text[off : off + avail]

    return _truncate(text, limit)


def resolve_in_work_dir(file_path: str, work_dir: str) -> Path:
    """Resolve a file path strictly inside the isolated task work directory."""
    raw = (file_path or "").strip()
    if not raw:
        raise ValueError("File path is empty.")
    root = Path(work_dir).resolve()
    candidate = Path(raw)
    if not candidate.is_absolute():
        candidate = root / candidate
    resolved = candidate.resolve()
    if resolved != root and root not in resolved.parents:
        raise ValueError(f"Access denied: path '{file_path}' escapes task workspace.")
    return resolved


def sanitize_attachment_filename(file_name: str) -> str:
    """Validate single-segment attachment filename returned by scoring API."""
    clean = (file_name or "").strip()
    if not clean or "/" in clean or "\\" in clean or ".." in clean:
        raise ValueError(f"Unsafe attachment file_name: {file_name!r}")
    if Path(clean).name != clean:
        raise ValueError(f"Unsafe attachment path segment: {file_name!r}")
    return clean


def download_task_file(
    api_url: str,
    task_id: str,
    file_name: str,
    work_dir: str,
    timeout_sec: int = 30,
    files_dir: str | None = None,
) -> str | None:
    """Resolve attachment from GAIA_FILES_DIR or GET /files/{task_id} into work_dir/<file_name>."""
    if not task_id or not (file_name or "").strip():
        return None
    safe_name = sanitize_attachment_filename(file_name)
    root = Path(work_dir).resolve()
    root.mkdir(parents=True, exist_ok=True)
    dest = resolve_in_work_dir(safe_name, str(root))
    max_bytes = 50 * 1024 * 1024

    local_dir_raw = (files_dir if files_dir is not None else os.getenv("GAIA_FILES_DIR", "")).strip()
    if local_dir_raw:
        local_root = Path(local_dir_raw).resolve()
        if local_root.is_dir():
            candidates: list[Path] = [resolve_in_work_dir(safe_name, str(local_root))]
            try:
                safe_tid = sanitize_attachment_filename(task_id)
                candidates.append(resolve_in_work_dir(f"{safe_tid}/{safe_name}", str(local_root)))
                candidates.append(resolve_in_work_dir(f"{safe_tid}_{safe_name}", str(local_root)))
            except ValueError:
                pass
            for candidate in candidates:
                if candidate.is_file():
                    if candidate.stat().st_size > max_bytes:
                        raise ValueError("Attachment exceeds 50 MB safety limit.")
                    shutil.copy2(candidate, dest)
                    return str(dest)

    url = f"{api_url.rstrip('/')}/files/{urllib.parse.quote(task_id, safe='')}"
    resp = requests.get(
        url,
        headers={"User-Agent": USER_AGENT},
        timeout=timeout_sec,
        stream=True,
    )
    try:
        if getattr(resp, "status_code", None) == 404:
            detail = ""
            try:
                detail = str(getattr(resp, "text", "") or "").strip()[:240]
            except Exception:
                detail = ""
            raise AttachmentUnavailableError(
                f"Attachment '{safe_name}' for task '{task_id}' returned HTTP 404 from {url}"
                + (f" ({detail})" if detail else "")
            )
        try:
            resp.raise_for_status()
        except requests.HTTPError as exc:
            if getattr(getattr(exc, "response", None), "status_code", None) == 404:
                raise AttachmentUnavailableError(
                    f"Attachment '{safe_name}' for task '{task_id}' returned HTTP 404 from {url}"
                ) from exc
            raise

        total = 0
        with dest.open("wb") as fh:
            for chunk in resp.iter_content(chunk_size=65536):
                if not chunk:
                    continue
                total += len(chunk)
                if total > max_bytes:
                    raise ValueError("Attachment exceeds 50 MB safety limit.")
                fh.write(chunk)
        return str(dest)
    finally:
        close_fn = getattr(resp, "close", None)
        if callable(close_fn):
            close_fn()


def _is_forbidden_ip(ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    return bool(
        ip_obj.is_private
        or ip_obj.is_loopback
        or ip_obj.is_link_local
        or ip_obj.is_multicast
        or ip_obj.is_reserved
        or ip_obj.is_unspecified
    )


def assert_safe_public_url(url: str) -> str:
    """Validate http/https URL and block private, loopback, and metadata IPs (SSRF guard)."""
    raw = (url or "").strip()
    parsed = urlparse(raw)
    if parsed.scheme.lower() not in {"http", "https"}:
        raise ValueError(f"Blocked URL scheme '{parsed.scheme}'. Only http and https are allowed.")
    host = (parsed.hostname or "").strip().lower()
    if not host:
        raise ValueError("URL must include a hostname.")
    if host in {"localhost", "ip6-localhost"} or host.endswith(".local") or host.endswith(".internal"):
        raise ValueError(f"Blocked private/local hostname: {host}")

    try:
        literal = ipaddress.ip_address(host)
    except ValueError:
        literal = None

    if literal is not None:
        if _is_forbidden_ip(literal):
            raise ValueError(f"Blocked non-public IP address: {host}")
        return raw

    try:
        infos = socket.getaddrinfo(host, parsed.port or (443 if parsed.scheme == "https" else 80))
    except socket.gaierror as exc:
        raise ValueError(f"DNS lookup failed for {host}: {exc}") from exc

    for info in infos:
        addr_str = str(info[4][0]).split("%")[0]
        ip_obj = ipaddress.ip_address(addr_str)
        if _is_forbidden_ip(ip_obj):
            raise ValueError(f"Blocked resolved non-public IP {addr_str} for host {host}")
    return raw


def _html_to_clean_text(
    html: str,
    base_url: str = "",
    preserve_links: bool | str = True,
) -> str:
    soup = BeautifulSoup(html, "html.parser")
    for tag in soup(["script", "style", "noscript", "svg", "nav", "header", "footer", "aside"]):
        tag.decompose()
    for edit_span in soup.select(".mw-editsection"):
        edit_span.decompose()

    if preserve_links:
        external_only = preserve_links == "external"
        for a in list(soup.find_all("a", href=True)):
            if a.parent is None:
                continue
            raw_href = str(a.get("href") or "").strip()
            if not raw_href:
                continue
            low_href = re.sub(r"\s+", "", raw_href.lower())
            if low_href.startswith(("#", "javascript:", "mailto:", "tel:", "data:")):
                continue
            if "action=edit" in low_href and "/w/index.php" in low_href:
                continue
            link_text = re.sub(r"\s+", " ", a.get_text(" ", strip=True)).strip()
            if not link_text:
                img_child = a.find("img", alt=True)
                fallback_lbl = (
                    str(a.get("aria-label") or "").strip()
                    or str(a.get("title") or "").strip()
                    or (str(img_child.get("alt") or "").strip() if img_child else "")
                )
                link_text = re.sub(r"\s+", " ", fallback_lbl).strip()
            if not link_text:
                continue
            resolved = urllib.parse.urljoin(base_url, raw_href) if base_url else raw_href
            if external_only:
                if not resolved.lower().startswith(("http://", "https://")):
                    continue
                parsed_res = urlparse(resolved)
                if (parsed_res.hostname or "").lower().endswith("wikipedia.org") and parsed_res.path.startswith("/wiki/"):
                    continue
            if resolved == link_text or resolved in link_text or len(resolved) > 400:
                rendered = link_text
            else:
                rendered = f"{link_text} ({resolved})"
            prev_sib = a.previous_sibling
            if prev_sib is not None:
                prev_txt = str(prev_sib) if isinstance(prev_sib, str) else prev_sib.get_text()
                if prev_txt and not prev_txt[-1].isspace() and prev_txt[-1] not in "([{\"'/-":
                    rendered = " " + rendered
            a.replace_with(soup.new_string(rendered))

    if hasattr(soup, "smooth"):
        soup.smooth()

    # Format HTML tables cleanly before extracting text so tabular GAIA data stays aligned.
    for table in reversed(soup.find_all("table")):
        if table.parent is None:
            continue
        rows_md: list[str] = []
        for tr in table.find_all("tr"):
            cells = [
                re.sub(r"\s+", " ", c.get_text(" ", strip=True)).replace("|", "/")
                for c in tr.find_all(["th", "td"])
            ]
            if any(cells):
                rows_md.append("| " + " | ".join(cells) + " |")
        if rows_md:
            replacement = soup.new_string("\n" + "\n".join(rows_md) + "\n")
            table.replace_with(replacement)

    raw_text = soup.get_text(separator="\n")
    lines = [re.sub(r"\s+", " ", line).strip() for line in raw_text.splitlines()]
    compact = "\n".join(line for line in lines if line)
    if len(compact) > 200000:
        compact = compact[:200000]
    return compact


def _header_lookup(headers: Any, key: str) -> str:
    if not headers:
        return ""
    target = key.lower()
    for k, v in dict(headers).items():
        if str(k).lower() == target:
            return str(v or "")
    return ""


def _read_response_bytes(resp: Any, max_bytes: int = MAX_WEBPAGE_BYTES) -> bytes:
    cl_raw = _header_lookup(getattr(resp, "headers", None), "Content-Length").strip()
    if cl_raw.isdigit() and int(cl_raw) > max_bytes:
        raise ValueError(f"Remote response exceeds {max_bytes // (1024 * 1024)} MB safety limit.")
    chunks: list[bytes] = []
    total = 0
    iter_fn = getattr(resp, "iter_content", None)
    if callable(iter_fn):
        for chunk in iter_fn(chunk_size=65536):
            if not isinstance(chunk, (bytes, bytearray)) or not chunk:
                continue
            total += len(chunk)
            if total > max_bytes:
                raise ValueError(f"Remote response exceeds {max_bytes // (1024 * 1024)} MB safety limit.")
            chunks.append(bytes(chunk))
    if chunks:
        return b"".join(chunks)
    content = getattr(resp, "content", None)
    if isinstance(content, (bytes, bytearray)):
        if len(content) > max_bytes:
            raise ValueError(f"Remote response exceeds {max_bytes // (1024 * 1024)} MB safety limit.")
        return bytes(content)
    text = getattr(resp, "text", None)
    if isinstance(text, str):
        raw = text.encode("utf-8", errors="replace")
        if len(raw) > max_bytes:
            raise ValueError(f"Remote response exceeds {max_bytes // (1024 * 1024)} MB safety limit.")
        return raw
    return b""


def _decode_response_text(resp: Any, raw_bytes: bytes, content_type: str) -> str:
    if not raw_bytes:
        txt = getattr(resp, "text", None)
        return txt if isinstance(txt, str) else ""
    charset_match = re.search(r"charset=([^\s;\"']+)", content_type, re.IGNORECASE)
    if charset_match:
        enc = charset_match.group(1).strip()
        try:
            return raw_bytes.decode(enc, errors="replace")
        except LookupError:
            pass
    resp_enc = getattr(resp, "encoding", None)
    if isinstance(resp_enc, str) and resp_enc.lower() not in {"iso-8859-1", "latin-1"}:
        try:
            return raw_bytes.decode(resp_enc, errors="replace")
        except LookupError:
            pass
    try:
        return raw_bytes.decode("utf-8")
    except UnicodeDecodeError:
        apparent = getattr(resp, "apparent_encoding", None)
        if isinstance(apparent, str) and apparent:
            try:
                return raw_bytes.decode(apparent, errors="replace")
            except LookupError:
                pass
        return raw_bytes.decode("utf-8", errors="replace")


def fetch_webpage(
    url: str,
    max_chars: int = 16000,
    search_term: str = "",
    offset: int = 0,
) -> str:
    """Safely fetch a public webpage or PDF, extract visible text/links/tables, and return focused view."""
    current_url = assert_safe_public_url(url)
    default_headers = {
        "User-Agent": USER_AGENT,
        "Accept": "text/html,application/xhtml+xml,text/plain,application/pdf,*/*",
    }
    browser_headers = {
        "User-Agent": BROWSER_USER_AGENT,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,application/pdf,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
    }
    use_browser_ua = False

    for _hop in range(6):
        headers = browser_headers if use_browser_ua else default_headers
        resp = requests.get(
            current_url,
            headers=headers,
            timeout=25,
            allow_redirects=False,
            stream=True,
        )
        try:
            status = getattr(resp, "status_code", 200)
            if status in {403, 406} and not use_browser_ua:
                close_fn = getattr(resp, "close", None)
                if callable(close_fn):
                    close_fn()
                use_browser_ua = True
                resp = requests.get(
                    current_url,
                    headers=browser_headers,
                    timeout=25,
                    allow_redirects=False,
                    stream=True,
                )
                status = getattr(resp, "status_code", 200)

            if getattr(resp, "is_redirect", False) or status in {301, 302, 303, 307, 308}:
                location = _header_lookup(getattr(resp, "headers", None), "Location").strip()
                if not location:
                    break
                next_url = urllib.parse.urljoin(current_url, location)
                current_url = assert_safe_public_url(next_url)
                continue

            resp.raise_for_status()
            resp_headers = getattr(resp, "headers", None) or {}
            ctype = _header_lookup(resp_headers, "Content-Type").lower()
            raw_bytes = _read_response_bytes(resp, MAX_WEBPAGE_BYTES)

            is_pdf = (
                "application/pdf" in ctype
                or raw_bytes.lstrip().startswith(b"%PDF-")
                or (current_url.lower().split("?")[0].endswith(".pdf") and b"%PDF-" in raw_bytes[:1024])
            )
            if is_pdf:
                from pypdf import PdfReader  # type: ignore

                reader = PdfReader(io.BytesIO(raw_bytes))
                pages = []
                for idx, page in enumerate(reader.pages, start=1):
                    try:
                        p_txt = (page.extract_text() or "").strip()
                    except Exception as exc:
                        p_txt = f"[Page text extraction error: {exc}]"
                    pages.append(f"--- Page {idx} ---\n{p_txt}")
                pdf_header = f"URL: {current_url}\nPDF ({len(reader.pages)} pages):"
                limit_val = int(max_chars or 16000)
                if limit_val > len(pdf_header) + 40:
                    focused = _extract_focused_view(
                        "\n\n".join(pages),
                        max_chars=limit_val - len(pdf_header) - 2,
                        search_term=search_term,
                        offset=offset,
                    )
                    return f"{pdf_header}\n\n{focused}"
                return _extract_focused_view(
                    f"{pdf_header}\n\n" + "\n\n".join(pages),
                    max_chars=limit_val,
                    search_term=search_term,
                    offset=offset,
                )

            text_body = _decode_response_text(resp, raw_bytes, ctype)
            if "json" in ctype or "text/plain" in ctype or "csv" in ctype or "xml" in ctype:
                return _extract_focused_view(
                    text_body.strip(),
                    max_chars=max_chars,
                    search_term=search_term,
                    offset=offset,
                )

            cleaned = _html_to_clean_text(text_body, base_url=current_url, preserve_links=True)
            html_header = f"URL: {current_url}"
            limit_val = int(max_chars or 16000)
            if limit_val > len(html_header) + 40:
                focused = _extract_focused_view(
                    cleaned,
                    max_chars=limit_val - len(html_header) - 2,
                    search_term=search_term,
                    offset=offset,
                )
                return f"{html_header}\n\n{focused}"
            return _extract_focused_view(
                f"{html_header}\n\n{cleaned}",
                max_chars=limit_val,
                search_term=search_term,
                offset=offset,
            )
        finally:
            close_fn = getattr(resp, "close", None)
            if callable(close_fn):
                close_fn()

    raise ValueError("Too many redirects while fetching URL.")


def _decode_ddg_url(href: str) -> str:
    if "uddg=" in href:
        qs = parse_qs(urlparse(href).query)
        vals = qs.get("uddg")
        if vals:
            return unquote(vals[0])
    if href.startswith("//"):
        return "https:" + href
    return href


def _is_spam_search_url(href: str, query: str = "") -> bool:
    low_url = (href or "").strip().lower()
    low_q = (query or "").strip().lower()
    if not low_url:
        return True
    parsed = urlparse(low_url)
    host = (parsed.hostname or "").lower()
    path = (parsed.path or "").lower()

    if (host == "duckduckgo.com" or host.endswith(".duckduckgo.com")) and path.startswith("/y.js"):
        return True
    if host == "lespac.com" or host.endswith(".lespac.com"):
        return "lespac" not in low_q
    if (host == "linkedin.com" or host.endswith(".linkedin.com")) and (path.startswith("/jobs") or "/jobs/" in path):
        return not ("linkedin" in low_q and "jobs" in low_q)
    if host == "pinterest" or host.startswith("pinterest.") or ".pinterest." in host:
        return "pinterest" not in low_q
    if host == "tiktok.com" or host.endswith(".tiktok.com"):
        return "tiktok" not in low_q
    return False


def _simplify_search_query(query: str) -> str:
    cleaned = query.replace('"', " ")
    cleaned = re.sub(r"(?:^|\s)'+|'+(?:\s|$)", " ", cleaned)
    cleaned = re.sub(r"\b(?:OR|AND)\b", " ", cleaned)
    cleaned = re.sub(r"[()]+", " ", cleaned)
    return re.sub(r"\s+", " ", cleaned).strip()


def _get_ddgs_class() -> Any:
    try:
        from ddgs import DDGS as _DDGS  # type: ignore

        return _DDGS
    except ImportError:
        try:
            from duckduckgo_search import DDGS as _DDGS  # type: ignore

            return _DDGS
        except ImportError:
            return None


def _run_ddg_raw(query: str, fetch_limit: int) -> list[dict[str, str]]:
    ddgs_cls = _get_ddgs_class()
    if ddgs_cls is not None:
        try:
            results = list(ddgs_cls().text(query, max_results=fetch_limit))
            if results:
                out: list[dict[str, str]] = []
                for item in results:
                    out.append(
                        {
                            "title": str(item.get("title") or "").strip(),
                            "href": str(item.get("href") or item.get("url") or "").strip(),
                            "body": str(item.get("body") or item.get("snippet") or "").strip(),
                        }
                    )
                return out
        except Exception:
            pass

    resp = requests.post(
        "https://html.duckduckgo.com/html/",
        data={"q": query},
        headers={"User-Agent": BROWSER_USER_AGENT},
        timeout=15,
    )
    resp.raise_for_status()
    soup = BeautifulSoup(resp.text, "html.parser")
    items: list[dict[str, str]] = []
    for block in soup.select(".result"):
        if "result--ad" in (block.get("class") or []):
            continue
        a = block.select_one("a.result__a")
        snip = block.select_one(".result__snippet")
        if not a:
            continue
        items.append(
            {
                "title": a.get_text(" ", strip=True),
                "href": _decode_ddg_url(str(a.get("href") or "")),
                "body": snip.get_text(" ", strip=True) if snip else "",
            }
        )
        if len(items) >= fetch_limit:
            break
    return items


def web_search(query: str, max_results: int = 6) -> str:
    """Search the public web via DuckDuckGo with SEO-spam filtering and unquoted query relaxation."""
    q = (query or "").strip()
    if not q:
        return "Error: search query is empty."
    limit = max(1, min(int(max_results or 6), 10))
    fetch_limit = min(max(limit * 2, 8), 15)

    def _filter_clean(raw_items: list[dict[str, str]], active_q: str) -> list[dict[str, str]]:
        return [item for item in raw_items if not _is_spam_search_url(item.get("href", ""), active_q)]

    clean = _filter_clean(_run_ddg_raw(q, fetch_limit), q)
    relaxed_used = ""

    if len(clean) < 2:
        relaxed = _simplify_search_query(q)
        if relaxed and relaxed != q:
            relaxed_clean = _filter_clean(_run_ddg_raw(relaxed, fetch_limit), relaxed)
            seen_urls = {item["href"].rstrip("/") for item in clean if item.get("href")}
            for item in relaxed_clean:
                norm_href = item.get("href", "").rstrip("/")
                if norm_href and norm_href not in seen_urls:
                    seen_urls.add(norm_href)
                    clean.append(item)
            if relaxed_clean:
                relaxed_used = relaxed

    clean = clean[:limit]
    if not clean:
        return f"No web results found for query: {q}"

    formatted = [
        f"[{idx}] {item['title']}\nURL: {item['href']}\nSnippet: {item['body']}"
        for idx, item in enumerate(clean, start=1)
    ]
    prefix = (
        f"[Note: initial query yielded <2 clean results; also searched relaxed query: {relaxed_used}]\n\n"
        if relaxed_used
        else ""
    )
    return prefix + "\n\n".join(formatted)


def _validate_wiki_lang(lang: str) -> str:
    clean = (lang or "en").strip().lower()
    if len(clean) > 12 or not re.fullmatch(r"[a-z]{2,12}(?:-[a-z]{2,12})?", clean):
        raise ValueError(f"Invalid Wikipedia language code: {lang!r}")
    return clean


def _normalize_revision_timestamp(revision_date: str) -> str:
    raw = (revision_date or "").strip()
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", raw):
        datetime.strptime(raw, "%Y-%m-%d")
        return f"{raw}T23:59:59Z"
    if re.fullmatch(r"\d{4}-\d{2}", raw):
        yr, mo = map(int, raw.split("-"))
        if yr < 1 or not (1 <= mo <= 12):
            raise ValueError(f"Invalid revision_date '{revision_date}'.")
        last_day = calendar.monthrange(yr, mo)[1]
        return f"{yr:04d}-{mo:02d}-{last_day:02d}T23:59:59Z"
    if re.fullmatch(r"\d{4}", raw):
        yr = int(raw)
        if yr < 1:
            raise ValueError(f"Invalid revision_date '{revision_date}'.")
        return f"{raw}-12-31T23:59:59Z"
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z?", raw):
        ts = raw[:-1] if raw.endswith("Z") else raw
        datetime.strptime(ts, "%Y-%m-%dT%H:%M:%S")
        return f"{ts}Z"
    raise ValueError(f"Invalid revision_date '{revision_date}'. Use YYYY-MM-DD, YYYY-MM, YYYY, or ISO UTC timestamp.")


def wikipedia_search(query: str, limit: int = 5, lang: str = "en", namespace: int = 0) -> str:
    """Search Wikipedia article titles and snippets in the specified language and namespace."""
    q = (query or "").strip()
    if not q:
        return "Error: Wikipedia query is empty."
    clean_lang = _validate_wiki_lang(lang)
    ns = max(0, int(namespace if namespace is not None else 0))
    resp = requests.get(
        f"https://{clean_lang}.wikipedia.org/w/api.php",
        params={
            "action": "query",
            "list": "search",
            "srsearch": q,
            "srlimit": max(1, min(int(limit or 5), 10)),
            "srnamespace": str(ns),
            "format": "json",
            "utf8": "1",
        },
        headers={"User-Agent": USER_AGENT},
        timeout=15,
    )
    resp.raise_for_status()
    hits = resp.json().get("query", {}).get("search", [])
    if not hits:
        return f"No Wikipedia articles found for '{q}' (lang={clean_lang}, namespace={ns})."
    lines = []
    for idx, hit in enumerate(hits, start=1):
        title = hit.get("title", "")
        snippet = BeautifulSoup(hit.get("snippet", ""), "html.parser").get_text(" ", strip=True)
        lines.append(f"[{idx}] {title} — {snippet}")
    return "\n".join(lines)


def wikipedia_page(
    title: str,
    lang: str = "en",
    revision_date: str = "",
    search_term: str = "",
    max_chars: int = 16000,
    offset: int = 0,
) -> str:
    """Read a Wikipedia article's content (optionally historical revision_date, language, and focused search_term)."""
    page_title = (title or "").strip()
    if not page_title:
        return "Error: Wikipedia page title is empty."
    clean_lang = _validate_wiki_lang(lang)
    api_url = f"https://{clean_lang}.wikipedia.org/w/api.php"

    rev_date = (revision_date or "").strip()
    oldid: int | None = None
    rev_timestamp = ""

    if rev_date:
        rvstart = _normalize_revision_timestamp(rev_date)
        rev_resp = requests.get(
            api_url,
            params={
                "action": "query",
                "prop": "revisions",
                "titles": page_title,
                "redirects": "1",
                "rvprop": "ids|timestamp",
                "rvstart": rvstart,
                "rvdir": "older",
                "rvlimit": "1",
                "format": "json",
                "utf8": "1",
            },
            headers={"User-Agent": USER_AGENT},
            timeout=20,
        )
        rev_resp.raise_for_status()
        rev_data = rev_resp.json()
        pages_map = (rev_data.get("query") or {}).get("pages") or {}
        found_rev: dict[str, Any] | None = None
        for p_obj in pages_map.values():
            if isinstance(p_obj, dict) and "missing" not in p_obj and p_obj.get("revisions"):
                found_rev = p_obj["revisions"][0]
                break
        if not found_rev or "revid" not in found_rev:
            return f"No Wikipedia revision found for '{page_title}' (lang={clean_lang}) on or before {rev_date}."
        oldid = int(found_rev["revid"])
        rev_timestamp = str(found_rev.get("timestamp") or "")

    parse_params: dict[str, str] = {
        "action": "parse",
        "prop": "text",
        "format": "json",
        "utf8": "1",
    }
    if oldid is not None:
        parse_params["oldid"] = str(oldid)
    else:
        parse_params["page"] = page_title
        parse_params["redirects"] = "1"

    resp = requests.get(
        api_url,
        params=parse_params,
        headers={"User-Agent": USER_AGENT},
        timeout=20,
    )
    resp.raise_for_status()
    data = resp.json()
    if "error" in data:
        return f"Wikipedia error for '{page_title}' (lang={clean_lang}): {data['error'].get('info', data['error'])}"
    parse_obj = data.get("parse", {})
    canonical = parse_obj.get("title", page_title)
    html_body = parse_obj.get("text", {}).get("*", "")
    wiki_base = f"https://{clean_lang}.wikipedia.org/wiki/{urllib.parse.quote(str(canonical).replace(' ', '_'))}"
    cleaned = _html_to_clean_text(html_body, base_url=wiki_base, preserve_links="external")
    rev_note = f" [oldid={oldid}, timestamp={rev_timestamp}]" if oldid is not None else ""
    header = f"# Wikipedia ({clean_lang}): {canonical}{rev_note}"
    limit_val = int(max_chars or 16000)
    if limit_val > len(header) + 40:
        focused = _extract_focused_view(
            cleaned,
            max_chars=limit_val - len(header) - 2,
            search_term=search_term,
            offset=offset,
        )
        return f"{header}\n\n{focused}"
    return _extract_focused_view(
        f"{header}\n\n{cleaned}",
        max_chars=limit_val,
        search_term=search_term,
        offset=offset,
    )


def arxiv_search(query: str, max_results: int = 5) -> str:
    """Search arXiv preprints via the official Atom API."""
    q = (query or "").strip()
    if not q:
        return "Error: arXiv query is empty."
    resp = requests.get(
        "https://export.arxiv.org/api/query",
        params={
            "search_query": f"all:{q}",
            "start": 0,
            "max_results": max(1, min(int(max_results or 5), 10)),
        },
        headers={"User-Agent": USER_AGENT},
        timeout=20,
    )
    resp.raise_for_status()
    ns = {"atom": "http://www.w3.org/2005/Atom"}
    root = ET.fromstring(resp.text)
    entries = root.findall("atom:entry", ns)
    if not entries:
        return f"No arXiv papers found for '{q}'."
    out: list[str] = []
    for idx, entry in enumerate(entries, start=1):
        title = re.sub(r"\s+", " ", (entry.findtext("atom:title", "", ns) or "")).strip()
        summary = re.sub(r"\s+", " ", (entry.findtext("atom:summary", "", ns) or "")).strip()
        published = (entry.findtext("atom:published", "", ns) or "")[:10]
        paper_id = (entry.findtext("atom:id", "", ns) or "").strip()
        authors = [a.findtext("atom:name", "", ns) or "" for a in entry.findall("atom:author", ns)]
        out.append(
            f"[{idx}] {title} ({published})\nAuthors: {', '.join(a for a in authors if a)}\nURL: {paper_id}\nAbstract: {summary}"
        )
    return _truncate("\n\n".join(out), 10000)


def extract_youtube_video_id(url_or_id: str) -> str | None:
    """Extract an 11-character YouTube video ID from a URL or bare ID."""
    raw = (url_or_id or "").strip()
    if not raw:
        return None
    if re.fullmatch(r"[A-Za-z0-9_-]{11}", raw):
        return raw
    parsed = urlparse(raw)
    host = (parsed.hostname or "").lower()
    if "youtu.be" in host:
        seg = parsed.path.strip("/").split("/")[0]
        return seg if re.fullmatch(r"[A-Za-z0-9_-]{11}", seg) else None
    if "youtube.com" in host or "youtube-nocookie.com" in host:
        qs = parse_qs(parsed.query)
        if "v" in qs and re.fullmatch(r"[A-Za-z0-9_-]{11}", qs["v"][0]):
            return qs["v"][0]
        parts = [p for p in parsed.path.split("/") if p]
        for marker in ("shorts", "embed", "live", "v"):
            if marker in parts:
                idx = parts.index(marker)
                if idx + 1 < len(parts) and re.fullmatch(r"[A-Za-z0-9_-]{11}", parts[idx + 1]):
                    return parts[idx + 1]
    return None


def youtube_transcript(url_or_id: str, max_chars: int = 12000) -> str:
    """Fetch video metadata and transcript captions for a YouTube video."""
    vid = extract_youtube_video_id(url_or_id)
    if not vid:
        return f"Could not extract a valid YouTube video ID from '{url_or_id}'."

    meta_header = f"YouTube Video ID: {vid}"
    try:
        oembed = requests.get(
            "https://www.youtube.com/oembed",
            params={"url": f"https://www.youtube.com/watch?v={vid}", "format": "json"},
            headers={"User-Agent": USER_AGENT},
            timeout=10,
        )
        if oembed.ok:
            info = oembed.json()
            meta_header = (
                f"Title: {info.get('title', 'Unknown')}\n"
                f"Channel: {info.get('author_name', 'Unknown')}\n"
                f"Video ID: {vid}"
            )
    except Exception:
        pass

    try:
        from youtube_transcript_api import YouTubeTranscriptApi  # type: ignore

        snippets = None
        if hasattr(YouTubeTranscriptApi, "get_transcript"):
            snippets = YouTubeTranscriptApi.get_transcript(vid, languages=["en", "en-US", "en-GB"])
        else:
            api = YouTubeTranscriptApi()
            snippets = api.fetch(vid, languages=["en", "en-US", "en-GB"])
        lines: list[str] = []
        for s in snippets:
            start = float(s["start"] if isinstance(s, dict) else getattr(s, "start", 0.0))
            txt = str(s["text"] if isinstance(s, dict) else getattr(s, "text", "")).strip()
            mins = int(start // 60)
            secs = int(start % 60)
            if txt:
                lines.append(f"[{mins:02d}:{secs:02d}] {txt}")
        if lines:
            return _truncate(meta_header + "\n\nTranscript:\n" + "\n".join(lines), max_chars)
    except Exception as exc:
        return f"{meta_header}\n\nTranscript unavailable: {exc}"

    return f"{meta_header}\n\nTranscript unavailable."


def analyze_youtube_video(
    url_or_id: str,
    prompt: str,
    work_dir: str,
    llm_client: Any = None,
    max_frames: int = 12,
) -> str:
    """Download a YouTube video temporarily, extract timestamped frames, and analyze with vision AI."""
    vid = extract_youtube_video_id(url_or_id)
    if not vid:
        return f"Could not extract a valid YouTube video ID from '{url_or_id}'."
    if llm_client is None or not hasattr(llm_client, "vision_analyze"):
        return "Error: No vision-capable LLM client configured to analyze YouTube video frames."

    try:
        import cv2  # type: ignore
        import yt_dlp  # type: ignore
        from PIL import Image, ImageDraw  # type: ignore
    except ImportError as exc:
        return (
            "Error: Visual YouTube video inspection requires 'yt-dlp', 'opencv-python-headless', "
            f"and 'Pillow' ({exc})."
        )

    n_frames = max(1, min(int(max_frames or 12), 16))
    root = Path(work_dir).resolve()
    root.mkdir(parents=True, exist_ok=True)
    vid_dir = root / f".yt_{vid}_{uuid.uuid4().hex[:8]}"
    vid_dir.mkdir(parents=True, exist_ok=True)

    try:
        watch_url = f"https://www.youtube.com/watch?v={vid}"
        ydl_opts: dict[str, Any] = {
            "format": (
                "bestvideo[height<=480][vcodec^=avc1][ext=mp4]/"
                "bestvideo[height<=480][ext=mp4]/"
                "worstvideo[ext=mp4]/"
                "bestvideo[height<=480]/"
                "worstvideo/"
                "worst[vcodec!=none]/"
                "best"
            ),
            "outtmpl": str(vid_dir / "%(id)s.%(ext)s"),
            "max_filesize": 50 * 1024 * 1024,
            "socket_timeout": 20,
            "noplaylist": True,
            "quiet": True,
            "no_warnings": True,
        }
        try:
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                ydl.download([watch_url])
        except Exception as exc:
            return f"Error: Failed to download YouTube video '{vid}': {exc}"

        skip_suffixes = {".part", ".ytdl", ".png", ".jpg", ".jpeg", ".webp", ".json", ".vtt", ".srt"}
        video_files = [
            p
            for p in vid_dir.iterdir()
            if p.is_file() and p.suffix.lower() not in skip_suffixes
        ]
        if not video_files:
            return f"Error: yt_dlp downloaded no playable video file for '{vid}' (may exceed 50 MB limit)."
        video_path = max(video_files, key=lambda p: p.stat().st_size)
        if video_path.stat().st_size > 80 * 1024 * 1024:
            return f"Error: Downloaded YouTube video '{vid}' exceeds 80 MB decoding cap."

        sampled: list[tuple[float, Any]] = []
        duration_sec = 0.0
        cap = cv2.VideoCapture(str(video_path))
        try:
            if not cap.isOpened():
                return f"Error: OpenCV could not open downloaded YouTube video '{vid}'."
            fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0)
            if fps <= 0.0 or fps > 240.0:
                fps = 25.0
            total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)

            if total_frames > 0:
                duration_sec = total_frames / fps
                if n_frames == 1:
                    fracs = [0.5]
                else:
                    fracs = [
                        0.5 + 0.42 * (0.65 * u + 0.35 * (u**3))
                        for u in (-1.0 + 2.0 * i / (n_frames - 1) for i in range(n_frames))
                    ]
                indices = sorted(
                    {
                        min(total_frames - 1, max(0, int(round(f * (total_frames - 1)))))
                        for f in fracs
                    }
                )
                for frame_idx in indices:
                    cap.set(cv2.CAP_PROP_POS_FRAMES, frame_idx)
                    ok, frame = cap.read()
                    if not ok or frame is None:
                        continue
                    rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
                    pil_thumb = Image.fromarray(rgb)
                    pil_thumb.thumbnail((480, 270))
                    sampled.append((frame_idx / fps, pil_thumb))

            if not sampled:
                if total_frames > 0:
                    cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
                raw_frames: list[tuple[float, Any]] = []
                frame_idx = 0
                while len(raw_frames) < 120 and frame_idx < 12000:
                    ok, frame = cap.read()
                    if not ok or frame is None:
                        break
                    if frame_idx % 10 == 0:
                        rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
                        pil_thumb = Image.fromarray(rgb)
                        pil_thumb.thumbnail((480, 270))
                        raw_frames.append((frame_idx / fps, pil_thumb))
                    frame_idx += 1
                if duration_sec <= 0.0:
                    duration_sec = frame_idx / fps
                if raw_frames:
                    if len(raw_frames) <= n_frames:
                        sampled = raw_frames
                    else:
                        pick = sorted({int(round(i * (len(raw_frames) - 1) / max(1, n_frames - 1))) for i in range(n_frames)})
                        sampled = [raw_frames[i] for i in pick]
        finally:
            cap.release()

        if not sampled:
            return f"Error: No video frames could be decoded from YouTube video '{vid}'."

        tile_w, tile_h = 480, 270
        cols = 1 if len(sampled) == 1 else (2 if len(sampled) <= 4 else (3 if len(sampled) <= 6 else 4))
        rows = (len(sampled) + cols - 1) // cols
        sheet = Image.new("RGB", (cols * tile_w, rows * tile_h), color=(14, 17, 23))
        draw = ImageDraw.Draw(sheet)

        for idx, (ts_sec, pil_img) in enumerate(sampled):
            r = idx // cols
            c = idx % cols
            x0, y0 = c * tile_w, r * tile_h
            tile_img = pil_img.copy()
            tile_img.thumbnail((tile_w, tile_h))
            ox = x0 + (tile_w - tile_img.width) // 2
            oy = y0 + (tile_h - tile_img.height) // 2
            sheet.paste(tile_img, (ox, oy))
            mins = int(ts_sec // 60)
            secs = int(ts_sec % 60)
            label = f"#{idx + 1} {mins:02d}:{secs:02d}"
            draw.rectangle([x0 + 6, y0 + 6, x0 + 104, y0 + 28], fill=(9, 10, 15))
            draw.text((x0 + 12, y0 + 11), label, fill=(0, 240, 255))

        grid_path = vid_dir / f"{vid}_contact_sheet.png"
        sheet.save(grid_path, format="PNG")
        b64_data = base64.b64encode(grid_path.read_bytes()).decode("ascii")

        user_q = (prompt or "").strip() or (
            "Describe all key visual scenes, on-screen text, counts, and actions across these timestamped frames."
        )
        full_prompt = (
            f"Contact sheet of {len(sampled)} chronological timestamped frames from YouTube video '{vid}' "
            f"(approx duration {int(duration_sec)}s). Carefully inspect EVERY frame tile (#1..#{len(sampled)}) "
            f"to answer accurately:\n{user_q}"
        )
        analysis = llm_client.vision_analyze(b64_data=b64_data, mime_type="image/png", prompt=full_prompt)
        return _truncate(
            f"YouTube '{vid}' visual frame analysis ({len(sampled)} frames, ~{int(duration_sec)}s):\n{analysis}",
            DEFAULT_MAX_CHARS,
        )
    finally:
        shutil.rmtree(vid_dir, ignore_errors=True)


def _read_xlsx(path: Path, max_chars: int) -> str:
    import openpyxl  # type: ignore

    wb = openpyxl.load_workbook(path, data_only=True, read_only=True)
    sections: list[str] = [f"Workbook sheets: {', '.join(wb.sheetnames)}"]
    try:
        for name in wb.sheetnames:
            ws = wb[name]
            rows_out: list[str] = [f"\n--- Sheet: {name} ---"]
            col_sums: dict[int, float] = {}
            headers: dict[int, str] = {}
            row_count = 0
            for r_idx, row in enumerate(ws.iter_rows(values_only=True), start=1):
                if not any(v is not None and str(v).strip() != "" for v in row):
                    continue
                row_count += 1
                if r_idx == 1:
                    for c_idx, val in enumerate(row):
                        headers[c_idx] = str(val) if val is not None else f"col_{c_idx + 1}"
                for c_idx, val in enumerate(row):
                    if isinstance(val, (int, float)) and not isinstance(val, bool) and r_idx > 1:
                        col_sums[c_idx] = col_sums.get(c_idx, 0.0) + float(val)
                if row_count <= 200:
                    formatted_cells = ["" if v is None else str(v) for v in row]
                    rows_out.append(f"Row {r_idx}: " + " | ".join(formatted_cells))
            rows_out.append(f"Total non-empty rows: {row_count}")
            if col_sums:
                sums_desc = ", ".join(
                    f"{headers.get(c_idx, f'col_{c_idx + 1}')}={round(total, 6)}"
                    for c_idx, total in sorted(col_sums.items())
                )
                rows_out.append(f"Numeric column sums: {sums_desc}")
            sections.append("\n".join(rows_out))
    finally:
        wb.close()
    return _truncate("\n".join(sections), max_chars)


def read_file(file_path: str, work_dir: str, max_chars: int = DEFAULT_MAX_CHARS) -> str:
    """Read documents, spreadsheets, archives, code, or metadata safely from work_dir."""
    path = resolve_in_work_dir(file_path, work_dir)
    if not path.exists():
        return f"Error: File not found: {path.name}"
    if not path.is_file():
        return f"Error: '{path.name}' is not a regular file."

    ext = path.suffix.lower()
    if ext in _AUDIO_EXTENSIONS:
        return (
            f"'{path.name}' is an audio file ({path.stat().st_size} bytes). "
            f"Call transcribe_audio with file_path='{path.name}'."
        )
    if ext in _IMAGE_EXTENSIONS:
        return (
            f"'{path.name}' is an image file ({path.stat().st_size} bytes). "
            f"Call analyze_image with file_path='{path.name}'."
        )
    if ext in {".xlsx", ".xlsm"}:
        return _read_xlsx(path, max_chars)
    if ext == ".csv":
        with path.open("r", encoding="utf-8", errors="replace", newline="") as fh:
            rows = list(csv.reader(fh))
        lines = [f"CSV file '{path.name}' ({len(rows)} rows):"]
        for idx, row in enumerate(rows[:250], start=1):
            lines.append(f"Row {idx}: " + " | ".join(row))
        return _truncate("\n".join(lines), max_chars)
    if ext == ".pdf":
        from pypdf import PdfReader  # type: ignore

        reader = PdfReader(str(path))
        pages = []
        for idx, page in enumerate(reader.pages, start=1):
            pages.append(f"--- Page {idx} ---\n{(page.extract_text() or '').strip()}")
        return _truncate(f"PDF '{path.name}' ({len(reader.pages)} pages):\n\n" + "\n\n".join(pages), max_chars)
    if ext == ".docx":
        import docx  # type: ignore

        document = docx.Document(str(path))
        parts = [p.text for p in document.paragraphs if p.text.strip()]
        for t_idx, table in enumerate(document.tables, start=1):
            parts.append(f"\n--- Table {t_idx} ---")
            for row in table.rows:
                parts.append(" | ".join(c.text.strip() for c in row.cells))
        return _truncate("\n".join(parts), max_chars)
    if ext == ".pptx":
        from pptx import Presentation  # type: ignore

        prs = Presentation(str(path))
        parts = []
        for s_idx, slide in enumerate(prs.slides, start=1):
            parts.append(f"--- Slide {s_idx} ---")
            for shape in slide.shapes:
                if hasattr(shape, "text") and shape.text.strip():
                    parts.append(shape.text.strip())
                if getattr(shape, "has_table", False):
                    for row in shape.table.rows:
                        parts.append(" | ".join(c.text.strip() for c in row.cells))
        return _truncate("\n".join(parts), max_chars)
    if ext == ".zip":
        with zipfile.ZipFile(path, "r") as zf:
            infos = [f"{info.filename} ({info.file_size} bytes)" for info in zf.infolist()]
        return _truncate(f"ZIP archive '{path.name}' entries:\n" + "\n".join(infos), max_chars)

    raw_bytes = path.read_bytes()
    text = raw_bytes.decode("utf-8", errors="replace")
    return _truncate(f"File '{path.name}' ({len(raw_bytes)} bytes):\n\n{text}", max_chars)


def run_python(code: str, work_dir: str, timeout_sec: int = 20) -> str:
    """Execute Python code in the isolated task workspace directory."""
    src = (code or "").strip()
    if not src:
        return "Error: Python code is empty."
    root = Path(work_dir).resolve()
    root.mkdir(parents=True, exist_ok=True)
    script_path = root / f".gaia_exec_{uuid.uuid4().hex[:10]}.py"
    timeout = max(2, min(int(timeout_sec or 20), 60))
    try:
        script_path.write_text(src, encoding="utf-8")
        proc = subprocess.run(
            [sys.executable, str(script_path)],
            cwd=str(root),
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        out = proc.stdout.strip()
        err = proc.stderr.strip()
        report = [f"exit_code: {proc.returncode}"]
        if out:
            report.append(f"stdout:\n{out}")
        if err:
            report.append(f"stderr:\n{err}")
        if not out and not err:
            report.append("(no output printed; use print(...) to inspect values)")
        return _truncate("\n\n".join(report), DEFAULT_MAX_CHARS)
    except subprocess.TimeoutExpired:
        return f"Error: Python execution timed out after {timeout}s."
    finally:
        try:
            script_path.unlink(missing_ok=True)
        except OSError:
            pass


def _get_whisper_model() -> Any:
    global _WHISPER_MODEL
    if _WHISPER_MODEL is not None:
        return _WHISPER_MODEL
    with _WHISPER_LOCK:
        if _WHISPER_MODEL is None:
            from faster_whisper import WhisperModel  # type: ignore

            _WHISPER_MODEL = WhisperModel("base", device="cpu", compute_type="int8")
    return _WHISPER_MODEL


def transcribe_audio(file_path: str, work_dir: str, llm_client: Any = None) -> str:
    """Transcribe an audio file using native multimodal audio (if available) or local CPU Whisper."""
    path = resolve_in_work_dir(file_path, work_dir)
    if not path.exists():
        return f"Error: Audio file not found: {path.name}"
    mime_type, _ = mimetypes.guess_type(str(path))
    mime_type = mime_type or "audio/mpeg"
    audio_bytes = path.read_bytes()

    native_audio_err = ""
    if llm_client is not None and hasattr(llm_client, "supports_native_audio") and llm_client.supports_native_audio():
        try:
            b64 = base64.b64encode(audio_bytes).decode("ascii")
            transcript = llm_client.audio_analyze(
                b64_data=b64,
                mime_type=mime_type,
                prompt=(
                    "Transcribe all spoken words verbatim in this audio accurately (including numbers, "
                    "page numbers, names, and spellings), and briefly note any crucial non-speech sounds."
                ),
            )
            if transcript and transcript.strip():
                return _truncate(f"Audio transcript (Native multimodal):\n{transcript.strip()}", DEFAULT_MAX_CHARS)
            native_audio_err = "Native audio endpoint returned an empty transcript."
        except Exception as exc:
            native_audio_err = str(exc)

    try:
        model = _get_whisper_model()
    except ImportError:
        err_suffix = f" Native audio error: {native_audio_err}" if native_audio_err else ""
        return (
            "Error: Local audio transcription requires 'faster-whisper', or configure GEMINI_API_KEY "
            f"(--provider gemini) for native audio processing without installing Whisper locally.{err_suffix}"
        )
    try:
        segments, info = model.transcribe(str(path), beam_size=5)
        lines = [f"[{seg.start:.1f}s -> {seg.end:.1f}s] {seg.text.strip()}" for seg in segments if seg.text.strip()]
        header = f"Detected language: {getattr(info, 'language', 'unknown')}"
        body = "\n".join(lines) if lines else "(no speech recognized)"
        return _truncate(f"Audio transcript ({header}):\n{body}", DEFAULT_MAX_CHARS)
    except Exception as exc:
        err_suffix = f" Native audio error: {native_audio_err}" if native_audio_err else ""
        return f"Error: Local Whisper transcription failed: {exc}.{err_suffix}"


def analyze_image(file_path: str, prompt: str, work_dir: str, llm_client: Any = None) -> str:
    """Analyze an image in work_dir using the configured multimodal vision model."""
    path = resolve_in_work_dir(file_path, work_dir)
    if not path.exists():
        return f"Error: Image file not found: {path.name}"
    if llm_client is None or not hasattr(llm_client, "vision_analyze"):
        return "Error: No vision-capable LLM client configured to analyze this image."

    from PIL import Image  # type: ignore

    with Image.open(path) as img:
        orig_w, orig_h = img.size
        work_img = img
        if max(orig_w, orig_h) > 1600:
            work_img = img.copy()
            work_img.thumbnail((1600, 1600))
        buf = io.BytesIO()
        ext = path.suffix.lower()
        if ext in {".jpg", ".jpeg"}:
            if work_img.mode not in {"RGB", "L"}:
                work_img = work_img.convert("RGB")
            work_img.save(buf, format="JPEG", quality=92)
            mime_type = "image/jpeg"
        else:
            work_img.save(buf, format="PNG")
            mime_type = "image/png"
    b64_data = base64.b64encode(buf.getvalue()).decode("ascii")
    user_q = (prompt or "").strip() or "Describe all text, numbers, symbols, positions, and visual details accurately."
    result = llm_client.vision_analyze(b64_data=b64_data, mime_type=mime_type, prompt=user_q)
    return _truncate(f"Image '{path.name}' ({orig_w}x{orig_h}) analysis:\n{result}", DEFAULT_MAX_CHARS)


TOOL_DEFINITIONS: list[dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": "web_search",
            "description": "Search the public web for up-to-date facts, URLs, and references using DuckDuckGo.",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "Focused search query"},
                    "max_results": {"type": "integer", "description": "Max results (1-10)", "default": 6},
                },
                "required": ["query"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "wikipedia_search",
            "description": "Search Wikipedia article titles and summaries across languages and namespaces.",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "Search query"},
                    "limit": {"type": "integer", "description": "Number of results (1-10)", "default": 5},
                    "lang": {"type": "string", "description": "Wikipedia language edition (e.g. 'en', 'ja', 'fr')", "default": "en"},
                    "namespace": {"type": "integer", "description": "MediaWiki namespace (0=articles, 4=project/Wikipedia)", "default": 0},
                },
                "required": ["query"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "wikipedia_page",
            "description": "Fetch Wikipedia article content and markdown tables, optionally by language, historical revision_date (YYYY-MM-DD), or focused search_term/offset.",
            "parameters": {
                "type": "object",
                "properties": {
                    "title": {"type": "string", "description": "Exact Wikipedia page title"},
                    "lang": {"type": "string", "description": "Wikipedia language edition (e.g. 'en', 'ja')", "default": "en"},
                    "revision_date": {"type": "string", "description": "Optional historical snapshot date (YYYY-MM-DD) for point-in-time Wikipedia state"},
                    "search_term": {"type": "string", "description": "Optional heading or keyword to extract focused matching windows (recommended for huge articles)"},
                    "max_chars": {"type": "integer", "description": "Max characters to return", "default": 16000},
                    "offset": {"type": "integer", "description": "Character offset for pagination when search_term is omitted", "default": 0},
                },
                "required": ["title"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "fetch_webpage",
            "description": "Download and read visible text, inline links, tables, or remote PDFs from a public http/https URL. Supports search_term and offset pagination.",
            "parameters": {
                "type": "object",
                "properties": {
                    "url": {"type": "string", "description": "Public URL starting with http:// or https://"},
                    "search_term": {"type": "string", "description": "Optional keyword/heading to jump straight to relevant context"},
                    "offset": {"type": "integer", "description": "Character offset for paging through long pages", "default": 0},
                    "max_chars": {"type": "integer", "description": "Max characters to return", "default": 16000},
                },
                "required": ["url"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "arxiv_search",
            "description": "Search scientific preprints on arXiv by keyword, title, or author.",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "arXiv search terms"},
                    "max_results": {"type": "integer", "description": "Max papers (1-10)", "default": 5},
                },
                "required": ["query"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "youtube_transcript",
            "description": "Fetch title, channel, and timestamped English captions from a YouTube URL or 11-char video ID.",
            "parameters": {
                "type": "object",
                "properties": {
                    "url_or_id": {"type": "string", "description": "YouTube URL or video ID"},
                },
                "required": ["url_or_id"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "analyze_youtube_video",
            "description": "Temporarily download a YouTube video, sample timestamped frames into a visual contact sheet, and inspect them with vision AI (use when captions are unavailable or the question asks about visual content).",
            "parameters": {
                "type": "object",
                "properties": {
                    "url_or_id": {"type": "string", "description": "YouTube URL or 11-char video ID"},
                    "prompt": {"type": "string", "description": "Specific visual question to answer from the video frames"},
                    "max_frames": {"type": "integer", "description": "Max frames to sample (1-16)", "default": 12},
                },
                "required": ["url_or_id", "prompt"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "read_file",
            "description": "Read a task file (.xlsx, .csv, .pdf, .docx, .pptx, .zip, .py, .txt, .json, .xml) in the task workspace.",
            "parameters": {
                "type": "object",
                "properties": {
                    "file_path": {"type": "string", "description": "Filename inside the task workspace"},
                },
                "required": ["file_path"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "run_python",
            "description": "Run Python code in the task workspace to calculate, parse spreadsheets/JSON, or execute scripts cleanly. Always print() results.",
            "parameters": {
                "type": "object",
                "properties": {
                    "code": {"type": "string", "description": "Complete Python script to execute"},
                },
                "required": ["code"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "transcribe_audio",
            "description": "Transcribe an attached audio file (.mp3, .wav, .m4a, .ogg, .flac) inside the task workspace.",
            "parameters": {
                "type": "object",
                "properties": {
                    "file_path": {"type": "string", "description": "Audio filename inside the task workspace"},
                },
                "required": ["file_path"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "analyze_image",
            "description": "Inspect an attached image file (.png, .jpg, .webp, etc.) with vision AI.",
            "parameters": {
                "type": "object",
                "properties": {
                    "file_path": {"type": "string", "description": "Image filename inside the task workspace"},
                    "prompt": {"type": "string", "description": "Specific visual question to answer"},
                },
                "required": ["file_path"],
            },
        },
    },
]


def execute_tool(name: str, args: dict[str, Any], work_dir: str, llm_client: Any = None) -> str:
    """Dispatch a single tool invocation and return bounded text output."""
    try:
        if name == "web_search":
            return web_search(str(args.get("query", "")), int(args.get("max_results", 6) or 6))
        if name == "wikipedia_search":
            return wikipedia_search(
                str(args.get("query", "")),
                limit=int(args.get("limit", 5) or 5),
                lang=str(args.get("lang", "en") or "en"),
                namespace=int(args.get("namespace", 0) or 0),
            )
        if name == "wikipedia_page":
            return wikipedia_page(
                str(args.get("title", "")),
                lang=str(args.get("lang", "en") or "en"),
                revision_date=str(args.get("revision_date", "") or ""),
                search_term=str(args.get("search_term", "") or ""),
                max_chars=int(args.get("max_chars", 16000) or 16000),
                offset=int(args.get("offset", 0) or 0),
            )
        if name == "fetch_webpage":
            return fetch_webpage(
                str(args.get("url", "")),
                max_chars=int(args.get("max_chars", 16000) or 16000),
                search_term=str(args.get("search_term", "") or ""),
                offset=int(args.get("offset", 0) or 0),
            )
        if name == "arxiv_search":
            return arxiv_search(str(args.get("query", "")), int(args.get("max_results", 5) or 5))
        if name == "youtube_transcript":
            return youtube_transcript(str(args.get("url_or_id", "")))
        if name == "analyze_youtube_video":
            return analyze_youtube_video(
                str(args.get("url_or_id", "")),
                str(args.get("prompt", "")),
                work_dir=work_dir,
                llm_client=llm_client,
                max_frames=int(args.get("max_frames", 8) or 8),
            )
        if name == "read_file":
            return read_file(str(args.get("file_path", "")), work_dir=work_dir)
        if name == "run_python":
            return run_python(str(args.get("code", "")), work_dir=work_dir)
        if name == "transcribe_audio":
            return transcribe_audio(str(args.get("file_path", "")), work_dir=work_dir, llm_client=llm_client)
        if name == "analyze_image":
            return analyze_image(
                str(args.get("file_path", "")),
                str(args.get("prompt", "")),
                work_dir=work_dir,
                llm_client=llm_client,
            )
        return f"Error: Unknown tool '{name}'."
    except Exception as exc:
        return f"Tool '{name}' failed: {exc}"
