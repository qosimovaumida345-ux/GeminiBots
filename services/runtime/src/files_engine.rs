use crate::security::resolve_within_workspace;
use anyhow::{anyhow, Context, Result};
use calamine::{Data, Reader};
use lopdf::content::{Content, Operation};
use lopdf::{dictionary, Document, Object, Stream};
use quick_xml::events::Event as XmlEvent;
use quick_xml::Reader as XmlReader;
use rust_xlsxwriter::{Format, Workbook};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::{Cursor, Read, Write};
use std::path::Path;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

pub const MAX_UPLOAD_BYTES: usize = 50 * 1024 * 1024;
pub const MAX_ZIP_ENTRIES: usize = 1000;
pub const MAX_SINGLE_ENTRY_BYTES: u64 = 16 * 1024 * 1024;
pub const MAX_TOTAL_UNCOMPRESSED_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExtractedSheet {
    pub name: String,
    pub row_count: usize,
    pub col_count: usize,
    pub rows: Vec<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExtractedPdfPage {
    pub page: u32,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExtractedZipEntry {
    pub name: String,
    pub is_dir: bool,
    pub size_bytes: u64,
    pub compressed_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DocumentExtractResult {
    pub filename: String,
    pub format: String,
    pub size_bytes: usize,
    pub text: String,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub sheets: Vec<ExtractedSheet>,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub pages: Vec<ExtractedPdfPage>,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub paragraphs: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub entries: Vec<ExtractedZipEntry>,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub extracted_files: Vec<String>,
}

fn cell_to_string(cell: &Data) -> String {
    match cell {
        Data::Empty => String::new(),
        Data::String(s) => s.clone(),
        Data::Float(f) => {
            if (f.fract()).abs() < f64::EPSILON {
                format!("{}", *f as i64)
            } else {
                f.to_string()
            }
        }
        Data::Int(i) => i.to_string(),
        Data::Bool(b) => b.to_string(),
        Data::Error(e) => format!("#ERR:{e:?}"),
        Data::DateTime(dt) => dt.to_string(),
        Data::DateTimeIso(s) => s.clone(),
        Data::DurationIso(s) => s.clone(),
    }
}

pub fn extract_document_bytes(
    filename: &str,
    bytes: &[u8],
    workspace_root: Option<&Path>,
    extract_zip_to: Option<&str>,
) -> Result<DocumentExtractResult> {
    if bytes.len() > MAX_UPLOAD_BYTES {
        return Err(anyhow!(
            "File exceeds maximum supported size ({} MB)",
            MAX_UPLOAD_BYTES / (1024 * 1024)
        ));
    }

    let ext = Path::new(filename)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    match ext.as_str() {
        "xlsx" | "xls" | "ods" | "xlsb" => extract_spreadsheet(filename, &ext, bytes),
        "csv" | "tsv" => extract_csv_tsv(filename, &ext, bytes),
        "pdf" => extract_pdf(filename, bytes),
        "docx" => extract_docx(filename, bytes),
        "zip" => extract_zip(filename, bytes, workspace_root, extract_zip_to),
        _ => {
            if bytes.contains(&0) {
                return Err(anyhow!("Unsupported binary format '.{ext}'"));
            }
            let text = String::from_utf8_lossy(bytes).into_owned();
            Ok(DocumentExtractResult {
                filename: filename.to_string(),
                format: if ext.is_empty() { "text".into() } else { ext },
                size_bytes: bytes.len(),
                text,
                sheets: Vec::new(),
                pages: Vec::new(),
                paragraphs: Vec::new(),
                entries: Vec::new(),
                extracted_files: Vec::new(),
            })
        }
    }
}

fn extract_spreadsheet(filename: &str, ext: &str, bytes: &[u8]) -> Result<DocumentExtractResult> {
    let cursor = Cursor::new(bytes.to_vec());
    let mut wb = calamine::open_workbook_auto_from_rs(cursor)
        .with_context(|| format!("Failed to parse spreadsheet '{filename}'"))?;
    let sheet_names = wb.sheet_names();
    let mut sheets = Vec::new();
    let mut text_parts = Vec::new();

    for name in sheet_names {
        if let Ok(range) = wb.worksheet_range(&name) {
            let mut rows = Vec::new();
            let mut max_cols = 0usize;
            for r in range.rows().take(500) {
                let row_vec: Vec<String> = r.iter().map(cell_to_string).collect();
                max_cols = max_cols.max(row_vec.len());
                rows.push(row_vec);
            }
            let row_count = range.height();
            let mut summary = format!("## Sheet: {name} ({row_count} rows x {max_cols} cols)\n");
            for r in rows.iter().take(200) {
                summary.push_str(&r.join(" | "));
                summary.push('\n');
            }
            text_parts.push(summary);
            sheets.push(ExtractedSheet {
                name,
                row_count,
                col_count: max_cols,
                rows,
            });
        }
    }

    Ok(DocumentExtractResult {
        filename: filename.to_string(),
        format: ext.to_string(),
        size_bytes: bytes.len(),
        text: text_parts.join("\n"),
        sheets,
        pages: Vec::new(),
        paragraphs: Vec::new(),
        entries: Vec::new(),
        extracted_files: Vec::new(),
    })
}

fn parse_delimited_line(line: &str, delim: char) -> Vec<String> {
    let mut cols = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '"' {
            if in_quotes && chars.peek() == Some(&'"') {
                cur.push('"');
                chars.next();
            } else {
                in_quotes = !in_quotes;
            }
        } else if c == delim && !in_quotes {
            cols.push(cur.trim().to_string());
            cur.clear();
        } else {
            cur.push(c);
        }
    }
    cols.push(cur.trim().to_string());
    cols
}

fn extract_csv_tsv(filename: &str, ext: &str, bytes: &[u8]) -> Result<DocumentExtractResult> {
    let delim = if ext == "tsv" { '\t' } else { ',' };
    let text = String::from_utf8_lossy(bytes).into_owned();
    let mut rows = Vec::new();
    let mut max_cols = 0usize;
    for line in text.lines().take(500) {
        if line.trim().is_empty() {
            continue;
        }
        let parsed = parse_delimited_line(line, delim);
        max_cols = max_cols.max(parsed.len());
        rows.push(parsed);
    }
    let row_count = text.lines().filter(|l| !l.trim().is_empty()).count();
    Ok(DocumentExtractResult {
        filename: filename.to_string(),
        format: ext.to_string(),
        size_bytes: bytes.len(),
        text,
        sheets: vec![ExtractedSheet {
            name: "Sheet1".into(),
            row_count,
            col_count: max_cols,
            rows,
        }],
        pages: Vec::new(),
        paragraphs: Vec::new(),
        entries: Vec::new(),
        extracted_files: Vec::new(),
    })
}

fn extract_pdf(filename: &str, bytes: &[u8]) -> Result<DocumentExtractResult> {
    let doc = Document::load_mem(bytes).with_context(|| format!("Invalid PDF '{filename}'"))?;
    let page_map = doc.get_pages();
    let mut pages = Vec::new();
    let mut text_parts = Vec::new();
    for &page_num in page_map.keys() {
        let extracted = doc.extract_text(&[page_num]).unwrap_or_default();
        let cleaned = extracted.trim().to_string();
        if !cleaned.is_empty() {
            text_parts.push(format!("--- Page {page_num} ---\n{cleaned}"));
        }
        pages.push(ExtractedPdfPage {
            page: page_num,
            text: cleaned,
        });
    }
    Ok(DocumentExtractResult {
        filename: filename.to_string(),
        format: "pdf".into(),
        size_bytes: bytes.len(),
        text: text_parts.join("\n\n"),
        sheets: Vec::new(),
        pages,
        paragraphs: Vec::new(),
        entries: Vec::new(),
        extracted_files: Vec::new(),
    })
}

fn extract_docx(filename: &str, bytes: &[u8]) -> Result<DocumentExtractResult> {
    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .with_context(|| format!("Invalid DOCX archive '{filename}'"))?;
    let mut doc_xml = String::new();
    {
        let f = archive
            .by_name("word/document.xml")
            .context("DOCX missing word/document.xml")?;
        if f.size() > MAX_SINGLE_ENTRY_BYTES {
            return Err(anyhow!("DOCX XML exceeds safe size limit"));
        }
        let mut limited = f.take(MAX_SINGLE_ENTRY_BYTES + 1);
        limited.read_to_string(&mut doc_xml)?;
    }

    let mut reader = XmlReader::from_str(&doc_xml);
    reader.config_mut().trim_text(false);
    let mut buf = Vec::new();
    let mut paragraphs = Vec::new();
    let mut cur_para = String::new();
    let mut in_text = false;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(XmlEvent::Start(ref e)) => {
                let name = e.local_name();
                if name.as_ref() == b"p" {
                    cur_para.clear();
                } else if name.as_ref() == b"t" {
                    in_text = true;
                } else if name.as_ref() == b"tc" && !cur_para.is_empty() && !cur_para.ends_with('\t') {
                    cur_para.push('\t');
                }
            }
            Ok(XmlEvent::Empty(ref e)) => {
                let name = e.local_name();
                if name.as_ref() == b"tab" {
                    cur_para.push('\t');
                } else if name.as_ref() == b"br" {
                    cur_para.push('\n');
                }
            }
            Ok(XmlEvent::Text(e)) => {
                if in_text {
                    if let Ok(txt) = e.unescape() {
                        cur_para.push_str(&txt);
                    }
                }
            }
            Ok(XmlEvent::End(ref e)) => {
                let name = e.local_name();
                if name.as_ref() == b"t" {
                    in_text = false;
                } else if name.as_ref() == b"p" {
                    let trimmed = cur_para.trim().to_string();
                    if !trimmed.is_empty() {
                        paragraphs.push(trimmed);
                    }
                    cur_para.clear();
                }
            }
            Ok(XmlEvent::Eof) => break,
            Err(e) => return Err(anyhow!("DOCX XML parse error: {e}")),
            _ => {}
        }
        buf.clear();
    }

    let text = paragraphs.join("\n\n");
    Ok(DocumentExtractResult {
        filename: filename.to_string(),
        format: "docx".into(),
        size_bytes: bytes.len(),
        text,
        sheets: Vec::new(),
        pages: Vec::new(),
        paragraphs,
        entries: Vec::new(),
        extracted_files: Vec::new(),
    })
}

fn validate_safe_zip_entry_path(raw_name: &str, enclosed: Option<&Path>) -> Result<String> {
    if raw_name.contains('\0')
        || raw_name.starts_with('/')
        || raw_name.starts_with('\\')
        || raw_name.contains("..")
        || (raw_name.len() >= 2 && raw_name.as_bytes()[1] == b':')
    {
        return Err(anyhow!(
            "Security guard: blocked unsafe zip-slip entry path '{raw_name}'"
        ));
    }
    let rel = enclosed.ok_or_else(|| {
        anyhow!("Security guard: blocked unsafe zip-slip entry path '{raw_name}'")
    })?;
    let norm = rel.to_string_lossy().replace('\\', "/");
    if norm.is_empty() || norm.contains("..") {
        return Err(anyhow!(
            "Security guard: blocked unsafe zip-slip entry path '{raw_name}'"
        ));
    }
    Ok(norm)
}

fn extract_zip(
    filename: &str,
    bytes: &[u8],
    workspace_root: Option<&Path>,
    extract_zip_to: Option<&str>,
) -> Result<DocumentExtractResult> {
    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .with_context(|| format!("Invalid ZIP archive '{filename}'"))?;
    if archive.len() > MAX_ZIP_ENTRIES {
        return Err(anyhow!(
            "ZIP archive exceeds maximum entry limit ({MAX_ZIP_ENTRIES})"
        ));
    }

    let target_dir_abs = if let (Some(ws), Some(dest_rel)) = (workspace_root, extract_zip_to) {
        let dir = resolve_within_workspace(ws, dest_rel)?;
        std::fs::create_dir_all(&dir)?;
        Some(dir)
    } else {
        None
    };

    let mut entries = Vec::new();
    let mut extracted_files = Vec::new();
    let mut text_previews = Vec::new();
    let mut total_uncompressed: u64 = 0;

    for idx in 0..archive.len() {
        let entry = archive.by_index(idx)?;
        let raw_name = entry.name().to_string();
        let is_dir = entry.is_dir();
        let declared_size = entry.size();
        let compressed_size = entry.compressed_size();
        let safe_rel = validate_safe_zip_entry_path(&raw_name, entry.enclosed_name().as_deref())?;

        if declared_size > MAX_SINGLE_ENTRY_BYTES {
            return Err(anyhow!(
                "ZIP entry '{safe_rel}' exceeds single-file limit ({MAX_SINGLE_ENTRY_BYTES} bytes)"
            ));
        }
        total_uncompressed = total_uncompressed.saturating_add(declared_size);
        if total_uncompressed > MAX_TOTAL_UNCOMPRESSED_BYTES {
            return Err(anyhow!(
                "ZIP archive total uncompressed size exceeds safe limit ({MAX_TOTAL_UNCOMPRESSED_BYTES} bytes)"
            ));
        }

        let mut preview: Option<String> = None;
        if !is_dir {
            let mut limited = entry.take(MAX_SINGLE_ENTRY_BYTES + 1);
            let mut data = Vec::new();
            limited.read_to_end(&mut data)?;
            if data.len() as u64 > MAX_SINGLE_ENTRY_BYTES {
                return Err(anyhow!("ZIP entry '{safe_rel}' exceeded decompressed size cap"));
            }
            if let Some(ref dest_root) = target_dir_abs {
                let out_path = resolve_within_workspace(dest_root, &safe_rel)?;
                if let Some(parent) = out_path.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                std::fs::write(&out_path, &data)?;
                extracted_files.push(safe_rel.clone());
            }
            if !data.contains(&0) && text_previews.len() < 20 {
                let snip: String = String::from_utf8_lossy(&data).chars().take(600).collect();
                if !snip.trim().is_empty() {
                    text_previews.push(format!("=== {safe_rel} ===\n{snip}"));
                }
                preview = Some(snip);
            }
        }

        entries.push(ExtractedZipEntry {
            name: safe_rel,
            is_dir,
            size_bytes: declared_size,
            compressed_bytes: compressed_size,
            preview,
        });
    }

    let summary = if text_previews.is_empty() {
        format!("ZIP archive with {} entries", entries.len())
    } else {
        text_previews.join("\n\n")
    };

    Ok(DocumentExtractResult {
        filename: filename.to_string(),
        format: "zip".into(),
        size_bytes: bytes.len(),
        text: summary,
        sheets: Vec::new(),
        pages: Vec::new(),
        paragraphs: Vec::new(),
        entries,
        extracted_files,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SpreadsheetInputSheet {
    pub name: Option<String>,
    #[serde(default)]
    pub headers: Vec<String>,
    #[serde(default)]
    pub rows: Vec<Vec<Value>>,
}

pub fn generate_xlsx_bytes(spec: &Value) -> Result<Vec<u8>> {
    let mut wb = Workbook::new();
    let header_fmt = Format::new().set_bold();

    let sheets: Vec<SpreadsheetInputSheet> = if let Some(arr) = spec.get("sheets") {
        serde_json::from_value(arr.clone())?
    } else {
        vec![SpreadsheetInputSheet {
            name: spec.get("sheet_name").and_then(|v| v.as_str()).map(String::from),
            headers: spec
                .get("headers")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default(),
            rows: spec
                .get("rows")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default(),
        }]
    };

    for (idx, sheet_spec) in sheets.into_iter().enumerate() {
        let ws = wb.add_worksheet();
        let name = sheet_spec
            .name
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("Sheet{}", idx + 1));
        ws.set_name(&name)?;

        let mut row_cursor = 0u32;
        if !sheet_spec.headers.is_empty() {
            for (c, h) in sheet_spec.headers.iter().enumerate() {
                ws.write_string_with_format(row_cursor, c as u16, h, &header_fmt)?;
            }
            row_cursor += 1;
        }
        for row in &sheet_spec.rows {
            for (c, val) in row.iter().enumerate() {
                match val {
                    Value::Null => {}
                    Value::Bool(b) => {
                        ws.write_boolean(row_cursor, c as u16, *b)?;
                    }
                    Value::Number(n) => {
                        if let Some(f) = n.as_f64() {
                            ws.write_number(row_cursor, c as u16, f)?;
                        } else {
                            ws.write_string(row_cursor, c as u16, &n.to_string())?;
                        }
                    }
                    Value::String(s) => {
                        ws.write_string(row_cursor, c as u16, s)?;
                    }
                    other => {
                        ws.write_string(row_cursor, c as u16, &other.to_string())?;
                    }
                }
            }
            row_cursor += 1;
        }
    }

    Ok(wb.save_to_buffer()?)
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

pub fn generate_docx_bytes(title: Option<&str>, paragraphs: &[String]) -> Result<Vec<u8>> {
    let mut body_xml = String::new();
    if let Some(t) = title.map(str::trim).filter(|s| !s.is_empty()) {
        body_xml.push_str(&format!(
            "<w:p><w:r><w:rPr><w:b/><w:sz w:val=\"32\"/></w:rPr><w:t xml:space=\"preserve\">{}</w:t></w:r></w:p>",
            xml_escape(t)
        ));
    }
    for p in paragraphs {
        body_xml.push_str(&format!(
            "<w:p><w:r><w:t xml:space=\"preserve\">{}</w:t></w:r></w:p>",
            xml_escape(p)
        ));
    }
    let document_xml = format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    {body_xml}
    <w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr>
  </w:body>
</w:document>"#
    );
    let content_types = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>"#;
    let rels = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>"#;

    let mut out = Cursor::new(Vec::new());
    {
        let mut zw = ZipWriter::new(&mut out);
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        zw.start_file("[Content_Types].xml", opts)?;
        zw.write_all(content_types.as_bytes())?;
        zw.start_file("_rels/.rels", opts)?;
        zw.write_all(rels.as_bytes())?;
        zw.start_file("word/document.xml", opts)?;
        zw.write_all(document_xml.as_bytes())?;
        zw.finish()?;
    }
    Ok(out.into_inner())
}

pub fn generate_pdf_bytes(title: Option<&str>, lines: &[String]) -> Result<Vec<u8>> {
    let mut doc = Document::with_version("1.5");
    let pages_id = doc.new_object_id();
    let font_id = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "Helvetica",
        "Encoding" => "WinAnsiEncoding",
    });
    let resources_id = doc.add_object(dictionary! {
        "Font" => dictionary! {
            "F1" => font_id,
        },
    });

    let mut all_lines = Vec::new();
    if let Some(t) = title.map(str::trim).filter(|s| !s.is_empty()) {
        all_lines.push(t.to_string());
        all_lines.push(String::new());
    }
    for line in lines {
        for sub in line.lines() {
            // Simple word-wrap at ~90 chars for readable PDF page width
            if sub.len() <= 92 {
                all_lines.push(sub.to_string());
            } else {
                let mut cur = String::new();
                for word in sub.split_whitespace() {
                    if cur.len() + word.len() + 1 > 92 && !cur.is_empty() {
                        all_lines.push(cur);
                        cur = word.to_string();
                    } else {
                        if !cur.is_empty() {
                            cur.push(' ');
                        }
                        cur.push_str(word);
                    }
                }
                if !cur.is_empty() {
                    all_lines.push(cur);
                }
            }
        }
    }
    if all_lines.is_empty() {
        all_lines.push(" ".to_string());
    }

    let mut page_ids = Vec::new();
    for chunk in all_lines.chunks(46) {
        let mut ops = vec![
            Operation::new("BT", vec![]),
            Operation::new("Tf", vec!["F1".into(), 11.into()]),
            Operation::new("Td", vec![50.into(), 760.into()]),
        ];
        for (i, line) in chunk.iter().enumerate() {
            if i > 0 {
                ops.push(Operation::new("Td", vec![0.into(), (-15).into()]));
            }
            let ascii_safe: String = line
                .chars()
                .map(|c| if c.is_ascii() && !c.is_control() { c } else { '?' })
                .collect();
            ops.push(Operation::new("Tj", vec![Object::string_literal(ascii_safe)]));
        }
        ops.push(Operation::new("ET", vec![]));

        let content = Content { operations: ops };
        let content_id = doc.add_object(Stream::new(dictionary! {}, content.encode()?));
        let page_id = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "Contents" => content_id,
            "Resources" => resources_id,
            "MediaBox" => vec![0.into(), 0.into(), 595.into(), 842.into()],
        });
        page_ids.push(page_id);
    }

    let kids: Vec<Object> = page_ids.iter().map(|id| (*id).into()).collect();
    let count = kids.len() as i64;
    doc.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Kids" => kids,
            "Count" => count,
        }),
    );
    let catalog_id = doc.add_object(dictionary! {
        "Type" => "Catalog",
        "Pages" => pages_id,
    });
    doc.trailer.set("Root", catalog_id);
    doc.compress();

    let mut out = Vec::new();
    doc.save_to(&mut out)?;
    Ok(out)
}

pub fn write_generated_document(
    workspace_root: &Path,
    output_path: &str,
    kind: &str,
    spec: &Value,
) -> Result<(String, usize)> {
    let abs = resolve_within_workspace(workspace_root, output_path)?;
    if let Some(parent) = abs.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let bytes = match kind {
        "xlsx" | "generate_xlsx" => generate_xlsx_bytes(spec)?,
        "docx" | "generate_docx" => {
            let title = spec.get("title").and_then(|v| v.as_str());
            let mut paras: Vec<String> = spec
                .get("paragraphs")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default();
            if paras.is_empty() {
                if let Some(txt) = spec.get("text").and_then(|v| v.as_str()) {
                    paras = txt.lines().map(String::from).collect();
                }
            }
            generate_docx_bytes(title, &paras)?
        }
        "pdf" | "generate_pdf" => {
            let title = spec.get("title").and_then(|v| v.as_str());
            let mut lines: Vec<String> = spec
                .get("lines")
                .or_else(|| spec.get("paragraphs"))
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default();
            if lines.is_empty() {
                if let Some(txt) = spec.get("text").and_then(|v| v.as_str()) {
                    lines = txt.lines().map(String::from).collect();
                }
            }
            generate_pdf_bytes(title, &lines)?
        }
        other => return Err(anyhow!("Unsupported document generation format: {other}")),
    };
    let size = bytes.len();
    std::fs::write(&abs, &bytes)?;
    Ok((abs.to_string_lossy().to_string(), size))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::tempdir;

    #[test]
    fn generates_and_extracts_xlsx_docx_pdf_and_blocks_zip_slip() {
        let dir = tempdir().unwrap();
        let ws = dir.path();

        // 1. XLSX round-trip
        let (_, x_size) = write_generated_document(
            ws,
            "out/budget.xlsx",
            "xlsx",
            &json!({
                "sheet_name": "Costs",
                "headers": ["Item", "Amount"],
                "rows": [["Server", 120], ["Domain", 15]]
            }),
        )
        .unwrap();
        assert!(x_size > 100);
        let x_bytes = std::fs::read(ws.join("out/budget.xlsx")).unwrap();
        let x_ext = extract_document_bytes("budget.xlsx", &x_bytes, Some(ws), None).unwrap();
        assert_eq!(x_ext.format, "xlsx");
        assert_eq!(x_ext.sheets[0].name, "Costs");
        assert!(x_ext.text.contains("Server") && x_ext.text.contains("120"));

        // 2. DOCX round-trip
        write_generated_document(
            ws,
            "out/report.docx",
            "docx",
            &json!({
                "title": "Architecture Memo",
                "paragraphs": ["First verified paragraph.", "Second verified paragraph."]
            }),
        )
        .unwrap();
        let d_bytes = std::fs::read(ws.join("out/report.docx")).unwrap();
        let d_ext = extract_document_bytes("report.docx", &d_bytes, Some(ws), None).unwrap();
        assert_eq!(d_ext.format, "docx");
        assert!(d_ext.text.contains("Architecture Memo"));
        assert!(d_ext.text.contains("Second verified paragraph."));

        // 3. PDF round-trip
        write_generated_document(
            ws,
            "out/summary.pdf",
            "pdf",
            &json!({
                "title": "Gemini Bots PDF Report",
                "lines": ["Line one verified.", "Line two verified."]
            }),
        )
        .unwrap();
        let p_bytes = std::fs::read(ws.join("out/summary.pdf")).unwrap();
        let p_ext = extract_document_bytes("summary.pdf", &p_bytes, Some(ws), None).unwrap();
        assert_eq!(p_ext.format, "pdf");
        assert_eq!(p_ext.pages.len(), 1);
        assert!(p_ext.text.contains("Gemini Bots PDF Report"));

        // 4. ZIP slip protection
        let mut slip_buf = Cursor::new(Vec::new());
        {
            let mut zw = ZipWriter::new(&mut slip_buf);
            let opts = SimpleFileOptions::default();
            zw.start_file("../../escape.txt", opts).unwrap();
            zw.write_all(b"evil").unwrap();
            zw.finish().unwrap();
        }
        let slip_err = extract_document_bytes("bad.zip", &slip_buf.into_inner(), Some(ws), None).unwrap_err();
        assert!(slip_err.to_string().contains("zip-slip"));
    }
}
