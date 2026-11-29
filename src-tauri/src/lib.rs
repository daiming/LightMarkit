use base64::{engine::general_purpose, Engine as _};
use encoding_rs::{Encoding, BIG5, GBK, SHIFT_JIS, UTF_16BE, UTF_16LE, WINDOWS_1252};
use headless_chrome::{
    browser::default_executable, types::PrintToPdfOptions, Browser, LaunchOptions,
};
use notify::{recommended_watcher, EventKind, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use std::{env, process};
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem, Submenu},
    tray::TrayIconBuilder,
    Emitter, Manager, State,
};
use tauri_plugin_opener::OpenerExt;

#[cfg(target_os = "macos")]
unsafe extern "C" {
    fn lightmarkit_webkit_create_pdf(
        html_path: *const std::ffi::c_char,
        pdf_path: *const std::ffi::c_char,
        error_out: *mut *mut std::ffi::c_char,
    ) -> bool;
    fn lightmarkit_free_error(error: *mut std::ffi::c_char);
}

/// 应用级文件状态：当前文件、外部修改监听器、按文件保存的格式快照等。
///
/// `file_snapshots` 以规范化路径为键，记录每个已打开文件的原始字节、编码/换行格式、
/// 最近一次本应用写入的字节以及磁盘戳；条目在标签页关闭时由 `release_file` 释放，
/// 不再随"当前文件"切换而整体裁剪（否则多标签页下其它文件会丢失格式快照）。
struct FileState {
    current_file: Mutex<Option<PathBuf>>,
    watcher: Mutex<Option<notify::RecommendedWatcher>>,
    /// 当前监听目标。用 Arc 是因为监听回调闭包需要读取"最新拼写"来生成事件载荷。
    watched_path: Arc<Mutex<Option<PathBuf>>>,
    open_file_delivery: Mutex<OpenFileDeliveryState>,
    file_snapshots: Mutex<HashMap<PathBuf, MarkdownFileSnapshot>>,
    /// 最近一次导出成功（HTML/PDF）的文件路径，只允许"打开"这个文件，用后清空。
    last_exported_file: Mutex<Option<PathBuf>>,
}

impl FileState {
    /// 创建初始状态。`initial_file` 为启动参数携带的文件（可能不存在）。
    fn new(initial_file: Option<PathBuf>) -> Self {
        Self {
            current_file: Mutex::new(initial_file),
            watcher: Mutex::new(None),
            watched_path: Arc::new(Mutex::new(None)),
            open_file_delivery: Mutex::new(OpenFileDeliveryState::default()),
            file_snapshots: Mutex::new(HashMap::new()),
            last_exported_file: Mutex::new(None),
        }
    }
}

/// 磁盘上某一时刻文件的"戳"：长度加最后修改时间。
///
/// 只用于"切回标签页 / 窗口重新获得焦点时判断要不要重读"这类廉价检查
/// （一次 stat，不读文件内容），不用于保存前的冲突判定——同长度且修改时间被保留的
/// 替换会让它误判为"未变化"，冲突判定一律比较磁盘内容本身。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FileStamp {
    len: u64,
    modified_nanos: u128,
}

/// 读取文件当前的磁盘戳；文件不存在或不是普通文件时返回 `None`。
fn file_stamp(path: &Path) -> Option<FileStamp> {
    let metadata = fs::metadata(path).ok()?;
    if !metadata.is_file() {
        return None;
    }

    let modified_nanos = metadata
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or_default();

    Some(FileStamp {
        len: metadata.len(),
        modified_nanos,
    })
}

/// 已知磁盘戳与当前磁盘戳是否足以判定"磁盘可能变了"。
///
/// 任一侧缺失（从未读过、文件被删除）都按"可能变了"处理，交由调用方重读确认；
/// 只有两侧都有值且完全相等时才认为无需重读。
fn file_stamp_is_stale(known: Option<FileStamp>, current: Option<FileStamp>) -> bool {
    !matches!((known, current), (Some(known), Some(current)) if known == current)
}

#[derive(Default)]
struct OpenFileDeliveryState {
    frontend_ready: bool,
    pending: Option<PathBuf>,
}

#[derive(Clone, Copy)]
enum MarkdownEncoding {
    Utf8,
    Utf16Le,
    Utf16Be,
    Legacy(&'static Encoding),
}

#[derive(Clone, Copy)]
enum LineEnding {
    Lf,
    Crlf,
    Cr,
}

#[derive(Clone, Copy)]
struct MarkdownFileFormat {
    encoding: MarkdownEncoding,
    has_bom: bool,
    line_ending: LineEnding,
}

struct DecodedMarkdown {
    content: String,
    format: MarkdownFileFormat,
}

struct MarkdownFileSnapshot {
    original_content: String,
    original_bytes: Vec<u8>,
    format: MarkdownFileFormat,
    last_written_bytes: Option<Vec<u8>>,
    /// 最近一次读取（或本应用写入）该文件时磁盘上的戳，供 `file_needs_reload` 比对。
    stamp: Option<FileStamp>,
}

/// `file_read` 在文件不存在时返回的错误码。前端据此把标签页标记为"文件已被删除或移动"。
const FILE_NOT_FOUND_ERROR: &str = "FILE_NOT_FOUND";

/// `file_write` 在磁盘内容与调用方预期不一致时返回的错误码（见 `write_markdown_file` 的 `base`）。
const WRITE_CONFLICT_ERROR: &str = "FILE_CONFLICT";

fn same_file_path(left: &Path, right: &Path) -> bool {
    if left == right {
        return true;
    }

    match (fs::canonicalize(left), fs::canonicalize(right)) {
        (Ok(left_canonical), Ok(right_canonical)) => left_canonical == right_canonical,
        _ => {
            left.file_name() == right.file_name()
                && left.parent().map(Path::as_os_str) == right.parent().map(Path::as_os_str)
        }
    }
}

fn is_relevant_watch_event(kind: &EventKind) -> bool {
    matches!(
        kind,
        EventKind::Modify(_) | EventKind::Create(_) | EventKind::Remove(_) | EventKind::Any
    )
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct FileInfo {
    name: String,
    path: String,
    is_dir: bool,
    children: Option<Vec<FileInfo>>,
}

const MAX_IMAGE_BYTES: u64 = 20 * 1024 * 1024;
const MAX_SCAN_DEPTH: usize = 20;
const SYSTEM_MENU_ACTION_EVENT: &str = "system-menu-action";
const OPEN_FILE_REQUESTED_EVENT: &str = "open-file-requested";

fn deliver_or_queue_open_file(
    delivery: &mut OpenFileDeliveryState,
    path: PathBuf,
) -> Option<PathBuf> {
    if delivery.frontend_ready {
        Some(path)
    } else {
        delivery.pending = Some(path);
        None
    }
}

fn mark_open_file_frontend_ready(delivery: &mut OpenFileDeliveryState) -> Option<PathBuf> {
    delivery.frontend_ready = true;
    delivery.pending.take()
}

fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn open_markdown_in_main_window(app: &tauri::AppHandle, path: PathBuf) {
    if !path.is_file() || !is_markdown_file_path(&path) {
        show_main_window(app);
        return;
    }

    let Some(state) = app.try_state::<FileState>() else {
        return;
    };

    if let Ok(mut current_file) = state.current_file.lock() {
        *current_file = Some(path.clone());
    }

    let ready_path = state
        .open_file_delivery
        .lock()
        .ok()
        .and_then(|mut delivery| deliver_or_queue_open_file(&mut delivery, path));

    show_main_window(app);
    if let Some(path) = ready_path {
        let _ = app.emit_to(
            "main",
            OPEN_FILE_REQUESTED_EVENT,
            path.to_string_lossy().into_owned(),
        );
    }
}

fn dispatch_system_menu_action(app: &tauri::AppHandle, action: &str) {
    show_main_window(app);
    let _ = app.emit_to("main", SYSTEM_MENU_ACTION_EVENT, action);
}

fn handle_run_event(app: &tauri::AppHandle, event: tauri::RunEvent) {
    #[cfg(target_os = "macos")]
    if let tauri::RunEvent::Opened { urls } = event {
        let Some(path) = urls
            .into_iter()
            .filter_map(|url| url.to_file_path().ok())
            .find(|path| path.is_file() && is_markdown_file_path(path))
        else {
            return;
        };

        open_markdown_in_main_window(app, path);
    }

    #[cfg(not(target_os = "macos"))]
    let _ = (app, event);
}

fn handle_system_menu_event(app: &tauri::AppHandle, id: &str) {
    match id {
        "show" => show_main_window(app),
        "hide" => {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.hide();
            }
        }
        "quit" => {
            show_main_window(app);
            if let Some(window) = app.get_webview_window("main") {
                // 交给前端的 close-requested 处理器保存未落盘的内容后再销毁窗口。
                let _ = window.close();
            } else {
                app.exit(0);
            }
        }
        "open-file" | "open-folder" | "save-file" | "export-html" | "export-pdf"
        | "toggle-view" | "settings" => dispatch_system_menu_action(app, id),
        "tray-open-file" => dispatch_system_menu_action(app, "open-file"),
        "tray-open-folder" => dispatch_system_menu_action(app, "open-folder"),
        "tray-save-file" => dispatch_system_menu_action(app, "save-file"),
        "tray-export-html" => dispatch_system_menu_action(app, "export-html"),
        "tray-export-pdf" => dispatch_system_menu_action(app, "export-pdf"),
        "tray-settings" => dispatch_system_menu_action(app, "settings"),
        "tray-show" => show_main_window(app),
        "tray-hide" => {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.hide();
            }
        }
        "tray-quit" => {
            show_main_window(app);
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.close();
            } else {
                app.exit(0);
            }
        }
        _ => {}
    }
}
const MAX_SCANNED_MARKDOWN_FILES: usize = 5000;
const PDF_PAPER_WIDTH_INCHES: f64 = 8.27;
const PDF_PAPER_HEIGHT_INCHES: f64 = 11.69;
const PDF_MARGIN_INCHES: f64 = 0.4;
const PDF_VIEWPORT_WIDTH: u32 = 717;
const PDF_VIEWPORT_HEIGHT: u32 = 1046;

fn is_markdown_file_path(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| {
            extension.eq_ignore_ascii_case("md") || extension.eq_ignore_ascii_case("markdown")
        })
        .unwrap_or(false)
}

fn has_extension(path: &Path, allowed_extensions: &[&str]) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| {
            allowed_extensions
                .iter()
                .any(|allowed| extension.eq_ignore_ascii_case(allowed))
        })
        .unwrap_or(false)
}

fn ensure_markdown_file_path(path: &Path) -> Result<(), String> {
    if is_markdown_file_path(path) {
        Ok(())
    } else {
        Err("Only Markdown files are supported".to_string())
    }
}

fn ensure_export_file_path(path: &Path, allowed_extensions: &[&str]) -> Result<(), String> {
    if has_extension(path, allowed_extensions) {
        Ok(())
    } else {
        Err(format!(
            "Export path must end with .{}",
            allowed_extensions.join(" or .")
        ))
    }
}

fn strip_unicode_bom(content: String) -> String {
    content
        .strip_prefix('\u{feff}')
        .unwrap_or(&content)
        .to_string()
}

fn decode_with_encoding(bytes: &[u8], encoding: &'static Encoding) -> Result<String, ()> {
    let (decoded, _, had_errors) = encoding.decode(bytes);

    if had_errors {
        Err(())
    } else {
        Ok(decoded.into_owned())
    }
}

fn detect_line_ending(content: &str) -> LineEnding {
    let bytes = content.as_bytes();
    let mut crlf_count = 0;
    let mut lf_count = 0;
    let mut cr_count = 0;
    let mut index = 0;

    while index < bytes.len() {
        match bytes[index] {
            b'\r' if bytes.get(index + 1) == Some(&b'\n') => {
                crlf_count += 1;
                index += 2;
            }
            b'\r' => {
                cr_count += 1;
                index += 1;
            }
            b'\n' => {
                lf_count += 1;
                index += 1;
            }
            _ => index += 1,
        }
    }

    if crlf_count >= lf_count && crlf_count >= cr_count && crlf_count > 0 {
        LineEnding::Crlf
    } else if cr_count > lf_count && cr_count > 0 {
        LineEnding::Cr
    } else {
        LineEnding::Lf
    }
}

fn normalize_line_endings(content: &str) -> String {
    content.replace("\r\n", "\n").replace('\r', "\n")
}

fn decode_markdown_document(bytes: &[u8]) -> Result<DecodedMarkdown, String> {
    let (decoded, encoding, has_bom) = if bytes.starts_with(&[0xef, 0xbb, 0xbf]) {
        (
            String::from_utf8(bytes[3..].to_vec())
                .map(strip_unicode_bom)
                .map_err(|error| format!("Failed to decode UTF-8 file: {}", error))?,
            MarkdownEncoding::Utf8,
            true,
        )
    } else if bytes.starts_with(&[0xff, 0xfe]) {
        (
            decode_with_encoding(&bytes[2..], UTF_16LE)
                .map(strip_unicode_bom)
                .map_err(|_| "Failed to decode UTF-16 LE file".to_string())?,
            MarkdownEncoding::Utf16Le,
            true,
        )
    } else if bytes.starts_with(&[0xfe, 0xff]) {
        (
            decode_with_encoding(&bytes[2..], UTF_16BE)
                .map(strip_unicode_bom)
                .map_err(|_| "Failed to decode UTF-16 BE file".to_string())?,
            MarkdownEncoding::Utf16Be,
            true,
        )
    } else if let Ok(content) = std::str::from_utf8(bytes) {
        (
            strip_unicode_bom(content.to_string()),
            MarkdownEncoding::Utf8,
            false,
        )
    } else {
        let mut legacy_result = None;

        for encoding in [GBK, BIG5, SHIFT_JIS, WINDOWS_1252] {
            if let Ok(content) = decode_with_encoding(bytes, encoding) {
                legacy_result = Some((
                    strip_unicode_bom(content),
                    MarkdownEncoding::Legacy(encoding),
                    false,
                ));
                break;
            }
        }

        legacy_result.unwrap_or_else(|| {
            let (content, _, _) = GBK.decode(bytes);
            (
                strip_unicode_bom(content.into_owned()),
                MarkdownEncoding::Legacy(GBK),
                false,
            )
        })
    };

    let line_ending = detect_line_ending(&decoded);
    Ok(DecodedMarkdown {
        content: normalize_line_endings(&decoded),
        format: MarkdownFileFormat {
            encoding,
            has_bom,
            line_ending,
        },
    })
}

fn apply_line_ending(content: &str, line_ending: LineEnding) -> String {
    let normalized = normalize_line_endings(content);

    match line_ending {
        LineEnding::Lf => normalized,
        LineEnding::Crlf => normalized.replace('\n', "\r\n"),
        LineEnding::Cr => normalized.replace('\n', "\r"),
    }
}

/// 按 `format` 把编辑器内容编码为文件字节，并返回"是否整体回退成了 UTF-8"。
///
/// 旧编码（GBK 等）遇到字符集之外的字符（例如 emoji）时无法在不丢字的前提下映射，
/// 只能整篇回退为 UTF-8。调用方必须据此更新快照里的编码标记，否则下一次保存会再按
/// 旧编码写回，文件就会随内容在两种编码之间来回翻转。
fn encode_markdown_content_checked(
    content: &str,
    format: MarkdownFileFormat,
) -> (Vec<u8>, bool) {
    let formatted = apply_line_ending(content, format.line_ending);
    let mut used_utf8_fallback = false;
    let mut encoded = match format.encoding {
        MarkdownEncoding::Utf8 => formatted.into_bytes(),
        MarkdownEncoding::Utf16Le => formatted
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect(),
        MarkdownEncoding::Utf16Be => formatted
            .encode_utf16()
            .flat_map(u16::to_be_bytes)
            .collect(),
        MarkdownEncoding::Legacy(encoding) => {
            let (bytes, _, had_errors) = encoding.encode(&formatted);
            if had_errors {
                used_utf8_fallback = true;
                formatted.into_bytes()
            } else {
                bytes.into_owned()
            }
        }
    };

    if format.has_bom {
        let bom: &[u8] = match format.encoding {
            MarkdownEncoding::Utf8 => &[0xef, 0xbb, 0xbf],
            MarkdownEncoding::Utf16Le => &[0xff, 0xfe],
            MarkdownEncoding::Utf16Be => &[0xfe, 0xff],
            MarkdownEncoding::Legacy(_) => &[],
        };
        let mut with_bom = Vec::with_capacity(bom.len() + encoded.len());
        with_bom.extend_from_slice(bom);
        with_bom.append(&mut encoded);
        encoded = with_bom;
    }

    (encoded, used_utf8_fallback)
}

/// 只返回字节的简化版本（供既有单元测试使用）。
#[cfg(test)]
fn encode_markdown_content(content: &str, format: MarkdownFileFormat) -> Vec<u8> {
    encode_markdown_content_checked(content, format).0
}

/// `bytes_for_snapshot` 的带标记版本：第二个返回值表示是否整体回退成了 UTF-8。
fn bytes_for_snapshot_checked(
    content: &str,
    snapshot: &MarkdownFileSnapshot,
) -> (Vec<u8>, bool) {
    if content == snapshot.original_content {
        (snapshot.original_bytes.clone(), false)
    } else {
        encode_markdown_content_checked(content, snapshot.format)
    }
}

/// 只返回字节的简化版本（供既有单元测试使用）。
#[cfg(test)]
fn bytes_for_snapshot(content: &str, snapshot: &MarkdownFileSnapshot) -> Vec<u8> {
    bytes_for_snapshot_checked(content, snapshot).0
}

fn file_snapshot_key(path: &Path) -> PathBuf {
    fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

fn escape_html_text(value: &str) -> String {
    value
        .chars()
        .flat_map(|character| match character {
            '&' => "&amp;".chars().collect::<Vec<_>>(),
            '<' => "&lt;".chars().collect::<Vec<_>>(),
            '>' => "&gt;".chars().collect::<Vec<_>>(),
            '"' => "&quot;".chars().collect::<Vec<_>>(),
            '\'' => "&#39;".chars().collect::<Vec<_>>(),
            _ => vec![character],
        })
        .collect()
}

fn markdown_file_arg_from_args<I, S>(args: I) -> Option<PathBuf>
where
    I: IntoIterator<Item = S>,
    S: Into<OsString>,
{
    args.into_iter().skip(1).find_map(|arg| {
        let arg = arg.into();

        if arg.to_string_lossy().starts_with('-') {
            return None;
        }

        let path = PathBuf::from(arg);
        if !is_markdown_file_path(&path) {
            return None;
        }

        Some(path)
    })
}

fn markdown_file_arg_from_launch<I, S>(args: I, cwd: &Path) -> Option<PathBuf>
where
    I: IntoIterator<Item = S>,
    S: Into<OsString>,
{
    markdown_file_arg_from_args(args).map(|path| {
        if path.is_absolute() {
            path
        } else {
            cwd.join(path)
        }
    })
}

fn initial_file_from_args() -> Option<PathBuf> {
    markdown_file_arg_from_args(env::args_os()).filter(|path| path.is_file())
}

/// 读取 Markdown 文件并（在磁盘内容不是本应用刚写入的内容时）更新其格式快照。
///
/// 磁盘戳在"读盘之前"取得：若文件在读盘期间又被改写，之后的新鲜度检查会发现戳不一致
/// 而触发重读——宁可多读一次，也不会漏掉变更。
fn read_markdown_file(state: &FileState, path: &Path) -> Result<String, String> {
    if !path.is_file() {
        return Err(FILE_NOT_FOUND_ERROR.to_string());
    }

    let stamp = file_stamp(path);
    let bytes = fs::read(path).map_err(|e| format!("Failed to read file: {}", e))?;
    let decoded = decode_markdown_document(&bytes)?;
    let key = file_snapshot_key(path);
    let mut snapshots = state
        .file_snapshots
        .lock()
        .map_err(|_| "Failed to lock Markdown file snapshots".to_string())?;
    let is_own_write = snapshots
        .get(&key)
        .and_then(|snapshot| snapshot.last_written_bytes.as_deref())
        == Some(bytes.as_slice());

    if !is_own_write {
        snapshots.insert(
            key,
            MarkdownFileSnapshot {
                original_content: decoded.content.clone(),
                original_bytes: bytes,
                format: decoded.format,
                last_written_bytes: None,
                stamp,
            },
        );
    } else if let Some(snapshot) = snapshots.get_mut(&key) {
        snapshot.stamp = stamp;
    }

    Ok(decoded.content)
}

/// 判断某个已打开文件的磁盘内容是否在"上次读取 / 本应用写入"之后可能变过。
///
/// 只做一次 `stat`，不读文件内容，用于切回标签页、窗口重新获得焦点时的廉价检查：
/// 戳没变就完全不必重读（保持切换流畅），戳变了才由前端真正读取并比较内容。
fn markdown_file_needs_reload(state: &FileState, path: &Path) -> Result<bool, String> {
    let key = file_snapshot_key(path);
    let known = state
        .file_snapshots
        .lock()
        .map_err(|_| "Failed to lock Markdown file snapshots".to_string())?
        .get(&key)
        .and_then(|snapshot| snapshot.stamp);

    Ok(file_stamp_is_stale(known, file_stamp(path)))
}

/// 释放某个文档占用的格式快照（标签页关闭时由前端调用）。
fn release_markdown_file(state: &FileState, path: &Path) -> Result<(), String> {
    let key = file_snapshot_key(path);
    state
        .file_snapshots
        .lock()
        .map_err(|_| "Failed to lock Markdown file snapshots".to_string())?
        .remove(&key);

    Ok(())
}

#[tauri::command]
async fn file_read(path: String, state: State<'_, FileState>) -> Result<String, String> {
    let path = PathBuf::from(path);
    ensure_markdown_file_path(&path)?;

    read_markdown_file(&state, &path)
}

#[tauri::command]
async fn file_needs_reload(
    path: String,
    state: State<'_, FileState>,
) -> Result<bool, String> {
    let path = PathBuf::from(path);
    ensure_markdown_file_path(&path)?;

    markdown_file_needs_reload(&state, &path)
}

#[tauri::command]
async fn release_file(path: String, state: State<'_, FileState>) -> Result<(), String> {
    release_markdown_file(&state, Path::new(&path))
}

/// 保存前的版本校验：确认磁盘内容仍是调用方以为的那一版（`base`）。
///
/// 这是防止"静默覆盖其它程序修改"的最后一道防线：任何原因漏掉的外部变更
/// （监听器未对准、事件丢失、标签页有未保存修改时主动放弃刷新等）都会在这里被拦下。
/// 基准必须由前端按标签页提供，不能取自 Rust 快照——快照会被每一次读盘刷新，
/// 包括那些结果被前端丢弃的读取。`base` 为 `None` 表示不校验（另存为、重建已删除的文件）。
fn check_write_precondition(disk_bytes: Option<&[u8]>, base: Option<&str>) -> Result<(), String> {
    let Some(base) = base else {
        return Ok(());
    };

    let Some(bytes) = disk_bytes else {
        return Err(FILE_NOT_FOUND_ERROR.to_string());
    };

    let disk_content = decode_markdown_document(bytes)
        .map_err(|error| format!("Failed to decode file before saving: {}", error))?
        .content;

    if disk_content != normalize_line_endings(base) {
        return Err(WRITE_CONFLICT_ERROR.to_string());
    }

    Ok(())
}

/// 决定本次保存使用的文件格式（编码 / BOM / 换行）。
///
/// 优先用快照里记录的原格式；没有快照时按磁盘上现有文件的字节探测，避免把一个
/// GBK / UTF-16 / CRLF 文件静默改写成 UTF-8 + LF；磁盘上也没有该文件（新建）时
/// 使用 UTF-8、无 BOM、LF。
fn resolve_write_format(
    snapshot_format: Option<MarkdownFileFormat>,
    disk_bytes: Option<&[u8]>,
) -> MarkdownFileFormat {
    snapshot_format
        .or_else(|| {
            disk_bytes
                .and_then(|bytes| decode_markdown_document(bytes).ok())
                .map(|decoded| decoded.format)
        })
        .unwrap_or(MarkdownFileFormat {
            encoding: MarkdownEncoding::Utf8,
            has_bom: false,
            line_ending: LineEnding::Lf,
        })
}

/// 当前时间的纳秒时间戳，用于生成不可预测的临时文件名。
fn unique_timestamp_nanos() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or_default()
}

/// 以"同目录唯一临时文件 + 改名"的方式原子替换 `path` 的内容。
///
/// 约束与原因：
/// - 临时文件名不可预测，并以独占方式创建（`create_new`）。旧实现固定写 `<path>.tmp`
///   且"存在则截断"：会覆盖别人恰好放在那里的同名文件、会顺着预先放置的链接把内容
///   写到别处，两次并发保存还会写进同一个临时文件、落盘出两份内容混杂的字节。
/// - 改名前先把数据刷到磁盘（`sync_all`）：避免断电或崩溃时目录项已切换而数据未落盘，
///   目标文件变成空文件或半截文件。
/// - 任一步失败都会清理本次创建的临时文件并返回错误，目标文件保持原样。
fn write_file_atomically(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .filter(|directory| !directory.as_os_str().is_empty())
        .ok_or_else(|| "Failed to resolve parent directory for saving".to_string())?;
    let file_name = path
        .file_name()
        .ok_or_else(|| "Unsupported file name for saving".to_string())?;

    // 同目录内撞名（纳秒时间戳相同）的概率极低；万一撞上就换后缀重试
    for attempt in 0..8u32 {
        // 文件名以 OsString 逐段拼接，非 UTF-8 文件名也不会被替换成 U+FFFD
        let mut temp_file_name = OsString::from(".");
        temp_file_name.push(file_name);
        temp_file_name.push(format!(
            ".{}-{}{}.tmp",
            process::id(),
            unique_timestamp_nanos(),
            attempt
        ));
        let temp_path = parent.join(temp_file_name);

        let write_result = match OpenOptions::new().write(true).create_new(true).open(&temp_path) {
            Ok(mut temp_file) => {
                let result = temp_file
                    .write_all(bytes)
                    .and_then(|()| temp_file.sync_all());
                // Windows 上仍被本进程持有句柄的文件无法被改名，写完后必须先关闭
                drop(temp_file);
                result
            }
            Err(error) if error.kind() == ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(format!("Failed to write temp file: {}", error)),
        };

        if let Err(error) = write_result {
            let _ = fs::remove_file(&temp_path);
            return Err(format!("Failed to write temp file: {}", error));
        }

        // Unix：沿用原文件的权限位，避免私有文件（如 0600）在保存后变成默认权限
        #[cfg(unix)]
        if let Ok(permissions) = fs::metadata(path).map(|metadata| metadata.permissions()) {
            let _ = fs::set_permissions(&temp_path, permissions);
        }

        return match fs::rename(&temp_path, path) {
            Ok(()) => Ok(()),
            Err(error) => {
                let _ = fs::remove_file(&temp_path);
                Err(format!("Failed to rename temp file: {}", error))
            }
        };
    }

    Err("Failed to create a unique temp file for saving".to_string())
}

/// 把编辑器内容保存到 `path`（见 [`write_markdown_file`] 之上的各辅助函数说明）。
///
/// `base` 是调用方认为"磁盘上现在这一版"的内容：为 `Some` 时先做版本校验，磁盘内容
/// 与之不一致返回 [`WRITE_CONFLICT_ERROR`]、文件不存在返回 [`FILE_NOT_FOUND_ERROR`]，
/// 两种情况都不会写盘。
fn write_markdown_file(
    state: &FileState,
    path: &Path,
    content: &str,
    base: Option<&str>,
) -> Result<(), String> {
    // 先看磁盘现状：读到的字节同时用于版本校验与（无快照时的）格式探测，只读一次盘。
    let disk_bytes = match fs::read(path) {
        Ok(bytes) => Some(bytes),
        // "不存在"是合法状态（新建文件，或用户明确选择重建被删除的文件），交由下方校验判断
        Err(error) if error.kind() == ErrorKind::NotFound => None,
        Err(error) => return Err(format!("Failed to read file before saving: {}", error)),
    };

    check_write_precondition(disk_bytes.as_deref(), base)?;

    let key = file_snapshot_key(path);
    let bytes = {
        let snapshots = state
            .file_snapshots
            .lock()
            .map_err(|_| "Failed to lock Markdown file snapshots".to_string())?;

        snapshots.get(&key).map(|snapshot| {
            let (bytes, used_utf8_fallback) = bytes_for_snapshot_checked(content, snapshot);
            (bytes, used_utf8_fallback, snapshot.format)
        })
    };

    let (bytes, used_utf8_fallback, format) = match bytes {
        Some(encoded) => encoded,
        // 没有快照：沿用磁盘上现有文件的格式，避免把 GBK / UTF-16 / CRLF 文件静默改写
        None => {
            let format = resolve_write_format(None, disk_bytes.as_deref());
            let (bytes, used_utf8_fallback) = encode_markdown_content_checked(content, format);
            (bytes, used_utf8_fallback, format)
        }
    };

    write_file_atomically(path, &bytes)?;

    // 落盘成功后再登记快照。键必须重新计算：新建文件此前不存在，规范化会失败并退回原始
    // 路径，与文件存在之后的规范化结果不一致，只有创建之后取键才能与后续读写命中同一条目。
    let key = file_snapshot_key(path);
    let stamp = file_stamp(path);
    let mut snapshots = state
        .file_snapshots
        .lock()
        .map_err(|_| "Failed to lock Markdown file snapshots".to_string())?;

    if let Some(snapshot) = snapshots.get_mut(&key) {
        // 旧编码整体回退成 UTF-8 后同步格式标记，避免下次保存又按旧编码写回；
        // "内容改回原样即恢复原始字节"的基准也要跟着换成这次落盘的 UTF-8 字节，
        // 否则把 emoji 删掉之后会把最初的 GBK 字节原样写回，编码再次翻转。
        if used_utf8_fallback {
            snapshot.original_content = normalize_line_endings(content);
            snapshot.original_bytes = bytes.clone();
            snapshot.format.encoding = MarkdownEncoding::Utf8;
        }
        snapshot.last_written_bytes = Some(bytes);
        snapshot.stamp = stamp;
    } else {
        snapshots.insert(
            key,
            MarkdownFileSnapshot {
                original_content: normalize_line_endings(content),
                original_bytes: bytes,
                format: if used_utf8_fallback {
                    MarkdownFileFormat {
                        encoding: MarkdownEncoding::Utf8,
                        ..format
                    }
                } else {
                    format
                },
                last_written_bytes: None,
                stamp,
            },
        );
    }

    Ok(())
}

#[tauri::command]
async fn file_write(
    path: String,
    content: String,
    base: Option<String>,
    state: State<'_, FileState>,
) -> Result<(), String> {
    let path = PathBuf::from(path);
    ensure_markdown_file_path(&path)?;

    write_markdown_file(&state, &path, &content, base.as_deref())
}

fn image_mime_type(path: &Path) -> Option<&'static str> {
    match path
        .extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| extension.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => Some("image/png"),
        Some("jpg") | Some("jpeg") => Some("image/jpeg"),
        Some("gif") => Some("image/gif"),
        Some("webp") => Some("image/webp"),
        Some("svg") => Some("image/svg+xml"),
        Some("bmp") => Some("image/bmp"),
        Some("ico") => Some("image/x-icon"),
        Some("avif") => Some("image/avif"),
        _ => None,
    }
}

/// 路径是否以两个路径分隔符开头，即指向另一台主机（UNC）或设备命名空间。
///
/// 仅 Windows 有意义：`\\host\share\a.png`、`//host/share/a.png`、`\\?\…` 都会让系统去
/// 访问别的机器；macOS / Linux 上这类字符串只是带斜杠的本地文件名。
fn is_remote_machine_path(path: &Path) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;

        let mut units = path.as_os_str().encode_wide();
        let is_separator = |unit: u16| unit == b'\\' as u16 || unit == b'/' as u16;
        matches!((units.next(), units.next()), (Some(first), Some(second)) if is_separator(first) && is_separator(second))
    }

    #[cfg(not(windows))]
    {
        let _ = path;
        false
    }
}

/// 取 UNC 路径的 `\\server\share` 前缀（统一为反斜杠并转小写）；不是 UNC 时返回 `None`。
fn unc_share_prefix(path: &Path) -> Option<String> {
    if !is_remote_machine_path(path) {
        return None;
    }

    let text = path.to_string_lossy().replace('/', "\\");
    let mut remainder = text.trim_start_matches('\\').splitn(2, '\\');
    let server = remainder.next()?;
    // 第二段可能还带着 share 之后的子路径，只取到下一个分隔符为止
    let share = remainder.next()?.split('\\').next().unwrap_or_default();
    if server.is_empty() || share.is_empty() {
        return None;
    }

    Some(format!("\\\\{}\\{}", server, share).to_lowercase())
}

/// 图片路径是否指向"当前文档所在共享之外"的远程主机。
///
/// 图片路径完全由文档内容决定。放行 `\\host\share\a.png` 这类路径意味着：仅打开一个
/// 文档，本机就会向任意主机发起 SMB 连接并自动做 NTLM 认证。唯一的例外是文档本身就
/// 放在网络共享上、引用同一共享里的图片——这种用法需要保留。
fn is_foreign_remote_image_path(state: &FileState, image_path: &Path) -> bool {
    if !is_remote_machine_path(image_path) {
        return false;
    }

    let image_share = unc_share_prefix(image_path);
    let document_share = state
        .watched_path
        .lock()
        .ok()
        .and_then(|watched| watched.as_ref().and_then(|path| unc_share_prefix(path)));

    image_share.is_none() || image_share != document_share
}

/// 读取图片并编码为 data URL（`read_image_as_data_url` 命令的实现）。
fn read_image_file(state: &FileState, image_path: &Path) -> Result<String, String> {
    if is_foreign_remote_image_path(state, image_path) {
        return Err("Remote image paths are not supported".to_string());
    }

    let mime_type =
        image_mime_type(image_path).ok_or_else(|| "Unsupported image format".to_string())?;
    let metadata = fs::metadata(image_path).map_err(|e| format!("Failed to read image: {}", e))?;

    if !metadata.is_file() {
        return Err("Image path is not a file".to_string());
    }

    if metadata.len() > MAX_IMAGE_BYTES {
        return Err("Image is too large to embed".to_string());
    }

    let image_data = fs::read(image_path).map_err(|e| format!("Failed to read image: {}", e))?;
    let encoded_data = general_purpose::STANDARD.encode(image_data);

    Ok(format!("data:{};base64,{}", mime_type, encoded_data))
}

#[tauri::command]
async fn read_image_as_data_url(
    path: String,
    state: State<'_, FileState>,
) -> Result<String, String> {
    read_image_file(&state, Path::new(&path))
}

#[tauri::command]
async fn get_current_file(state: State<'_, FileState>) -> Result<Option<String>, String> {
    let current = state.current_file.lock().unwrap();
    Ok(current.as_ref().map(|p| p.to_string_lossy().to_string()))
}

/// 更新"当前文件"（最近一次经打开流程载入的文件，用于启动恢复）。
///
/// 只更新这一个字段。此前这里会顺带把格式快照裁剪到只剩当前文件，导致多标签页下
/// 其它文档在保存时丢失编码 / 换行信息；快照现在随标签页关闭由 `release_file` 释放。
fn set_current_file_path(state: &FileState, path: Option<PathBuf>) -> Result<(), String> {
    let mut current = state
        .current_file
        .lock()
        .map_err(|_| "Failed to lock current file state".to_string())?;
    *current = path;
    Ok(())
}

#[tauri::command]
async fn set_current_file(path: Option<String>, state: State<'_, FileState>) -> Result<(), String> {
    set_current_file_path(&state, path.map(PathBuf::from))
}

#[tauri::command]
async fn mark_frontend_ready(
    app: tauri::AppHandle,
    state: State<'_, FileState>,
) -> Result<(), String> {
    let pending_path = {
        let mut delivery = state
            .open_file_delivery
            .lock()
            .map_err(|_| "Failed to lock open file delivery state".to_string())?;
        mark_open_file_frontend_ready(&mut delivery)
    };

    if let Some(path) = pending_path {
        show_main_window(&app);
        app.emit_to(
            "main",
            OPEN_FILE_REQUESTED_EVENT,
            path.to_string_lossy().into_owned(),
        )
        .map_err(|error| format!("Failed to deliver pending open file request: {}", error))?;
    }

    Ok(())
}

/// 让外部修改监听器对准 `path`（`None` 表示当前没有文件，停止监听）。
///
/// 监听的是文件所在目录（非递归）：直接监听文件本身时，文件被"写临时文件再改名"替换
/// （多数编辑器的保存方式）后监听会失效。回调只对落在监听目标上的相关事件发
/// `file-changed`，载荷使用监听目标的"当前拼写"——前端按字符串相等匹配事件，
/// 同一文件换了大小写或分隔符写法时也必须跟得上。
///
/// `force` 为真时即使目标未变也重建监听器，用于监听可能已经失效的场景
/// （例如所在目录被删除后重建：系统会取消原监听且不会自动恢复）。
fn watch_file(
    state: &FileState,
    app: &tauri::AppHandle,
    path: Option<&Path>,
    force: bool,
) -> Result<(), String> {
    let Some(path) = path.filter(|path| !path.as_os_str().is_empty()) else {
        // 先停掉旧监听器再清空目标：监听回调会读取目标，顺序反过来可能互相等锁
        let previous = state
            .watcher
            .lock()
            .map_err(|_| "Failed to lock watcher state".to_string())
            .ok()
            .and_then(|mut watcher| watcher.take());
        drop(previous);

        *state
            .watched_path
            .lock()
            .map_err(|_| "Failed to lock watched path state".to_string())? = None;
        return Ok(());
    };

    {
        let mut watched_path = state
            .watched_path
            .lock()
            .map_err(|_| "Failed to lock watched path state".to_string())?;
        if !force
            && watched_path
                .as_ref()
                .is_some_and(|existing| same_file_path(existing, path))
        {
            // 同一文件换了拼写：保留现有监听器，只更新拼写以供事件载荷使用
            *watched_path = Some(path.to_path_buf());
            return Ok(());
        }
    }

    let parent = path
        .parent()
        .filter(|directory| !directory.as_os_str().is_empty())
        .ok_or_else(|| "Failed to resolve parent directory for watched file".to_string())?
        .to_path_buf();

    if !parent.is_dir() {
        return Err("Parent directory of watched file does not exist".to_string());
    }

    let app_handle = app.clone();
    let watched_path = Arc::clone(&state.watched_path);
    let mut watcher = recommended_watcher(move |result: notify::Result<notify::Event>| {
        let event = match result {
            Ok(event) => event,
            Err(error) => {
                eprintln!("File watcher error: {}", error);
                return;
            }
        };

        if !is_relevant_watch_event(&event.kind) {
            return;
        }

        // 每次事件都读取最新拼写，而不是用创建监听器时的那一份
        let watched_file = watched_path
            .lock()
            .ok()
            .and_then(|watched| watched.as_ref().cloned());

        let Some(watched_file) = watched_file else {
            return;
        };

        if event
            .paths
            .iter()
            .any(|event_path| same_file_path(event_path, &watched_file))
        {
            let _ = app_handle.emit("file-changed", watched_file.to_string_lossy().to_string());
        }
    })
    .map_err(|error| format!("Failed to create file watcher: {}", error))?;

    watcher
        .watch(&parent, RecursiveMode::NonRecursive)
        .map_err(|error| format!("Failed to watch file directory: {}", error))?;

    {
        // 旧监听器在这里被替换并销毁；此刻不持有 watched_path 的锁，回调不会被迫等待
        let mut watcher_guard = state
            .watcher
            .lock()
            .map_err(|_| "Failed to lock watcher state".to_string())?;
        *watcher_guard = Some(watcher);
    }
    *state
        .watched_path
        .lock()
        .map_err(|_| "Failed to lock watched path state".to_string())? =
        Some(path.to_path_buf());

    Ok(())
}

#[tauri::command]
async fn watch_current_file(
    app: tauri::AppHandle,
    path: Option<String>,
    force: Option<bool>,
    state: State<'_, FileState>,
) -> Result<(), String> {
    watch_file(
        &state,
        &app,
        path.as_deref().map(Path::new),
        force.unwrap_or(false),
    )
}

/// 将 Windows 上 `fs::canonicalize` 产生的 verbatim 路径前缀还原为普通路径形式。
///
/// 背景：canonicalize 在 Windows 返回 `\\?\D:\...`（本地盘）或 `\\?\UNC\server\...`（网络盘），
/// 而文件/文件夹对话框返回的是普通形式。两种形式混用会导致前端按路径字符串匹配
/// 已有 Tab、高亮当前文件时把同一文件当成两个不同路径（例如先打开文件再打开其所在
/// 文件夹后，点击树中文件会新建重复 Tab，而不是切回已有文档的预览）。
/// 因此目录扫描结果序列化时统一去掉 verbatim 前缀，保持与对话框一致的路径形式。
fn strip_verbatim_prefix(path: &Path) -> String {
    let text = path.to_string_lossy();

    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = text.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        text.to_string()
    }
}

/// 递归扫描目录中的 Markdown 文件与包含 Markdown 的子目录（模块级以便单元测试）。
///
/// 说明：内部用 canonicalize 的结果做去重与目录读取（防止符号链接循环），但返回给
/// 前端的路径会经 `strip_verbatim_prefix` 还原为普通形式，见该函数的文档说明。
fn scan_directory(
    dir_path: &Path,
    depth: usize,
    visited: &mut HashSet<PathBuf>,
    markdown_file_count: &mut usize,
) -> Result<Vec<FileInfo>, String> {
    if depth > MAX_SCAN_DEPTH {
        return Ok(Vec::new());
    }

    let canonical_dir =
        fs::canonicalize(dir_path).map_err(|e| format!("Failed to resolve directory: {}", e))?;

    if !visited.insert(canonical_dir.clone()) {
        return Ok(Vec::new());
    }

    let mut files = Vec::new();

    let entries =
        fs::read_dir(&canonical_dir).map_err(|e| format!("Failed to read directory: {}", e))?;

    for entry in entries {
        let entry = entry.map_err(|e| format!("Failed to read entry: {}", e))?;
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        let metadata =
            fs::symlink_metadata(&path).map_err(|e| format!("Failed to read entry: {}", e))?;

        if name.starts_with('.') || name == "node_modules" || name == "target" {
            continue;
        }

        if metadata.file_type().is_symlink() {
            continue;
        }

        if metadata.is_dir() {
            let children = scan_directory(&path, depth + 1, visited, markdown_file_count)?;
            if !children.is_empty() {
                files.push(FileInfo {
                    name,
                    path: strip_verbatim_prefix(&path),
                    is_dir: true,
                    children: Some(children),
                });
            }
        } else if metadata.is_file() && is_markdown_file_path(&path) {
            if *markdown_file_count >= MAX_SCANNED_MARKDOWN_FILES {
                return Err(format!(
                    "Folder scan exceeded {} Markdown files",
                    MAX_SCANNED_MARKDOWN_FILES
                ));
            }

            *markdown_file_count += 1;
            files.push(FileInfo {
                name,
                path: strip_verbatim_prefix(&path),
                is_dir: false,
                children: None,
            });
        }
    }

    files.sort_by(|a, b| match (a.is_dir, b.is_dir) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => a.name.cmp(&b.name),
    });

    Ok(files)
}

/// 拖放路径的分类结果（前端据此决定打开文件、加入侧栏还是提示不支持）
#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum PathKind {
    File,
    Dir,
    Missing,
}

/// 分类一个拖放路径：文件 / 文件夹 / 不存在。
/// 前端无法用纯 JS 判断（WebView 拿到的只是字符串），交给 Rust 端 stat。
#[tauri::command]
fn classify_path(path: String) -> PathKind {
    let path = Path::new(&path);
    if path.is_dir() {
        PathKind::Dir
    } else if path.is_file() {
        PathKind::File
    } else {
        PathKind::Missing
    }
}

#[tauri::command]
async fn scan_folder(folder_path: String) -> Result<Vec<FileInfo>, String> {
    let path = PathBuf::from(&folder_path);
    if !path.is_dir() {
        return Err("Path is not a directory".to_string());
    }

    let mut visited = HashSet::new();
    let mut markdown_file_count = 0;

    scan_directory(&path, 0, &mut visited, &mut markdown_file_count)
}

const EXPORT_DOCUMENT_STYLE: &str = r#"
body {
    max-width: 800px;
    margin: 0 auto;
    padding: 2rem;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif;
    font-size: 16px;
    line-height: 1.6;
    color: #222222;
    background-color: #ffffff;
    print-color-adjust: exact;
    -webkit-print-color-adjust: exact;
}
* {
    print-color-adjust: exact;
    -webkit-print-color-adjust: exact;
}
h1, h2, h3, h4, h5, h6 {
    margin-top: 1.5em;
    margin-bottom: 0.5em;
    font-weight: 600;
    line-height: 1.25;
    color: #222222;
    page-break-after: avoid;
}
h1 {
    font-size: 2em;
    color: #1a73e8;
    border-bottom: 1px solid #e5e5e5;
    padding-bottom: 0.3em;
}
h2 {
    font-size: 1.5em;
    color: #026aa2;
    border-bottom: 1px solid #e5e5e5;
    padding-bottom: 0.3em;
}
h3 { font-size: 1.25em; color: #7f56d9; }
h4 { font-size: 1em; color: #b54708; }
h5 { font-size: 0.875em; color: #067647; }
h6 { font-size: 0.85em; color: #5f6368; }
p { margin-top: 0; margin-bottom: 1em; }
strong { font-weight: 600; color: #111111; }
em { font-style: italic; color: inherit; }
a { color: #111111; text-decoration: none; }
a:hover { color: #000000; text-decoration: underline; }
code {
    padding: 0.2em 0.4em;
    margin: 0;
    font-size: 100%;
    color: #c4320a;
    background-color: #fdf3f2;
    border-radius: 3px;
    overflow-wrap: anywhere;
    word-break: break-word;
    font-family: ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace;
}
pre {
    padding: 1em;
    max-width: 100%;
    overflow-x: hidden;
    overflow-y: auto;
    font-size: 100%;
    line-height: 1.5;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    word-break: break-word;
    background-color: #f7f7f7;
    border-radius: 6px;
    border: 1px solid #dddddd;
    page-break-inside: avoid;
}
pre code {
    padding: 0;
    margin: 0;
    color: #24292f;
    white-space: inherit;
    background-color: transparent;
    border-radius: 0;
}
/*
 * highlight.js token 配色（导出镜像）。
 * 色值必须与 src/components/Preview.css 中 scoped 于 .preview-container pre code
 * 的 token 规则保持一致，调整任一侧时需同步另一侧，否则导出与预览会产生色差。
 */
pre code .hljs-keyword, pre code .hljs-selector-tag { color: #7f56d9; font-weight: 600; }
pre code .hljs-string, pre code .hljs-regexp, pre code .hljs-quote { color: #067647; }
pre code .hljs-number, pre code .hljs-literal, pre code .hljs-symbol { color: #175cd3; }
pre code .hljs-comment, pre code .hljs-meta, pre code .hljs-doctag { color: #667085; font-style: italic; }
pre code .hljs-type, pre code .hljs-built_in, pre code .hljs-name,
pre code .hljs-title.class_, pre code .hljs-title.class { color: #b54708; }
pre code .hljs-title, pre code .hljs-title.function_, pre code .hljs-title.function,
pre code .hljs-attr, pre code .hljs-attribute, pre code .hljs-property,
pre code .hljs-selector-attr, pre code .hljs-selector-class, pre code .hljs-selector-id { color: #026aa2; }
pre code .hljs-operator, pre code .hljs-variable.language_ { color: #c4320a; }
pre code .hljs-section { color: #1a73e8; font-weight: 600; }
pre code .hljs-addition { color: #067647; background-color: #e6f4ea; }
pre code .hljs-deletion { color: #c4320a; background-color: #fef1f0; }
ul, ol {
    margin-top: 0;
    margin-bottom: 1em;
    padding-left: 2em;
}
li { margin-bottom: 0.25em; }
li::marker { color: #222222; font-weight: 600; }
li > p { margin-bottom: 0.5em; }
.task-list-item {
    list-style-type: none;
    margin-left: -1.5em;
}
.task-list-item-checkbox {
    margin-right: 0.5em;
    margin-left: 0.25em;
    accent-color: #222222;
    vertical-align: middle;
}
blockquote {
    margin: 0 0 1em 0;
    padding: 0 1em;
    color: #555555;
    border-left: 4px solid #7f56d9;
    background-color: #f8f9fe;
    page-break-inside: avoid;
}
blockquote > :first-child { margin-top: 0; }
blockquote > :last-child { margin-bottom: 0; }
mark {
    padding: 0 2px;
    color: inherit;
    background-color: #fff3c4;
}
/* front matter 属性块：与预览一致，折叠的摘要 + 紧凑表格 */
details.front-matter {
    margin: 0 0 1.5em;
    overflow: hidden;
    border: 1px solid #e0e4ec;
    border-radius: 6px;
    background-color: #f8f9fc;
    page-break-inside: avoid;
}
.front-matter-summary {
    padding: 7px 14px;
    color: #5f6b7c;
    font-size: 13px;
    font-weight: 500;
}
.front-matter-table {
    width: 100%;
    margin: 0;
    border-collapse: collapse;
}
.front-matter-table th, .front-matter-table td {
    padding: 5px 14px;
    border-top: 1px solid #e8ecf3;
    font-size: 13px;
    text-align: left;
    vertical-align: top;
}
.front-matter-table th {
    width: 1%;
    color: #5f6b7c;
    font-weight: 500;
    white-space: nowrap;
}
.front-matter-table td {
    color: #333333;
    overflow-wrap: anywhere;
}
.front-matter-raw {
    margin: 0;
    padding: 8px 14px;
    border-top: 1px solid #e8ecf3;
    overflow-x: auto;
}
.front-matter-raw code {
    padding: 0;
    border: 0;
    background: none;
    font-size: 12.5px;
}
/* 提示块（> [!NOTE] 等）：与预览一致的彩色左边线 + 浅底 */
.callout {
    margin: 0 0 1em;
    padding: 10px 14px 8px;
    border-left: 4px solid #7f56d9;
    border-radius: 4px;
    background-color: #f8f9fe;
    page-break-inside: avoid;
}
.callout .callout-title {
    margin: 0 0 4px;
    font-weight: 600;
}
.callout > :last-child { margin-bottom: 0; }
.callout-note { border-left-color: #2f6feb; background-color: #f0f5ff; }
.callout-note .callout-title { color: #1c5bd9; }
.callout-tip { border-left-color: #149a64; background-color: #ecfaf3; }
.callout-tip .callout-title { color: #0e7a4d; }
.callout-important { border-left-color: #7f56d9; background-color: #f8f5fe; }
.callout-important .callout-title { color: #6a3fc0; }
.callout-warning { border-left-color: #d9860a; background-color: #fff8ec; }
.callout-warning .callout-title { color: #9a5d00; }
.callout-caution { border-left-color: #d93843; background-color: #fef1f2; }
.callout-caution .callout-title { color: #b3232e; }
hr {
    height: 1px;
    padding: 0;
    margin: 1.5em 0;
    background-color: #e5e5e5;
    border: 0;
}
table {
    border-spacing: 0;
    border-collapse: collapse;
    margin-bottom: 1em;
    width: 100%;
    overflow: auto;
    page-break-inside: auto;
}
/* 渲染器给每个表格包了 .table-wrapper：打印纸张没有滚动条，容器仅作溢出兜底；
   单元格按词折行（不逐字断开），宽表保持可读且不裁切内容 */
.table-wrapper {
    width: 100%;
    overflow-x: auto;
}
.table-wrapper table {
    margin-bottom: 0;
}
.table-wrapper th, .table-wrapper td {
    word-break: normal;
    overflow-wrap: normal;
}
table th, table td {
    padding: 6px 13px;
    border: 1px solid #dddddd;
}
table th {
    font-weight: 600;
    color: #174ea6;
    background-color: #e8f0fe;
}
table thead {
    display: table-row-group;
}
table tr {
    background-color: #ffffff;
    border-top: 1px solid #dddddd;
    page-break-inside: avoid;
    page-break-after: auto;
}
table tr:nth-child(2n) { background-color: #fafafa; }
s, del {
    text-decoration: line-through;
    color: #666666;
}
img {
    max-width: 100%;
    max-height: 900px;
    object-fit: scale-down;
    box-sizing: border-box;
    background-color: #ffffff;
    border: 1px solid #dddddd;
    border-radius: 6px;
    page-break-inside: avoid;
}
.mermaid {
    background-color: #ffffff;
    padding: 16px;
    margin: 16px 0;
    border: 1px solid #dddddd;
    border-radius: 8px;
    text-align: center;
    overflow-x: auto;
    max-height: 900px;
    page-break-inside: avoid;
}
.mermaid svg {
    max-width: 100%;
    max-height: 868px;
    height: auto;
    background-color: #ffffff !important;
    print-color-adjust: exact;
    -webkit-print-color-adjust: exact;
}
@media print {
    body {
        max-width: none;
        padding: 0;
    }
}
"#;

fn percent_encode_file_url_path(path: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut encoded = String::new();

    for byte in path.as_bytes() {
        match *byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' | b'/' | b':' => {
                encoded.push(*byte as char)
            }
            byte => {
                encoded.push('%');
                encoded.push(HEX[(byte >> 4) as usize] as char);
                encoded.push(HEX[(byte & 0x0f) as usize] as char);
            }
        }
    }

    encoded
}

fn path_to_file_url(path: &Path) -> String {
    let normalized = path.to_string_lossy().replace('\\', "/");

    if let Some(unc_path) = normalized.strip_prefix("//") {
        let mut parts = unc_path.splitn(2, '/');
        let host = parts.next().unwrap_or_default();
        let path = parts.next().unwrap_or_default();

        return format!("file://{}/{}", host, percent_encode_file_url_path(path));
    }

    let encoded = percent_encode_file_url_path(&normalized);
    if normalized.starts_with('/') {
        format!("file://{}", encoded)
    } else {
        format!("file:///{}", encoded)
    }
}

fn temporary_export_html_path() -> PathBuf {
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);

    env::temp_dir().join(format!(
        "lightmarkit-pdf-{}-{}.html",
        process::id(),
        timestamp
    ))
}

#[cfg(target_os = "macos")]
fn temporary_native_pdf_path(output_path: &Path) -> PathBuf {
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let mut temp_path = output_path.to_path_buf();
    temp_path.set_extension(format!(
        "lightmarkit-{}-{}.tmp.pdf",
        process::id(),
        timestamp
    ));
    temp_path
}

#[cfg(target_os = "macos")]
fn export_pdf_with_macos_webkit(html_path: &Path, pdf_path: &Path) -> Result<(), String> {
    use std::ffi::CString;

    let html_path = CString::new(html_path.to_string_lossy().as_bytes())
        .map_err(|_| "Invalid temporary HTML path".to_string())?;
    let pdf_path = CString::new(pdf_path.to_string_lossy().as_bytes())
        .map_err(|_| "Invalid temporary PDF path".to_string())?;
    let mut error = std::ptr::null_mut();

    // SAFETY: Both C strings remain alive for the duration of the synchronous FFI call.
    // The Objective-C bridge owns all WebKit objects on the main queue and reports the
    // result through `error_out` before returning.
    let success =
        unsafe { lightmarkit_webkit_create_pdf(html_path.as_ptr(), pdf_path.as_ptr(), &mut error) };

    if success {
        return Ok(());
    }

    let message = if error.is_null() {
        "Safari WebKit PDF export failed".to_string()
    } else {
        // SAFETY: The bridge returns a NUL-terminated allocation and exposes the
        // matching free function for transferring ownership back to Objective-C.
        let message = unsafe { std::ffi::CStr::from_ptr(error) }
            .to_string_lossy()
            .into_owned();
        unsafe { lightmarkit_free_error(error) };
        message
    };

    Err(format!("Safari PDF 导出失败: {}", message))
}

/// 记录最近一次导出成功的文件，`open_exported_file` 只允许打开它。
fn remember_exported_file(state: &FileState, path: &Path) {
    if let Ok(mut last_exported) = state.last_exported_file.lock() {
        *last_exported = Some(path.to_path_buf());
    }
}

#[tauri::command]
async fn export_html(
    file_path: String,
    html_content: String,
    title: String,
    state: State<'_, FileState>,
) -> Result<(), String> {
    let output_path = PathBuf::from(&file_path);
    ensure_export_file_path(&output_path, &["html", "htm"])?;
    let escaped_title = escape_html_text(&title);
    let full_html = format!(
        r#"<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>{}</title>
    <style>{}</style>
</head>
<body>
    {}
</body>
</html>"#,
        escaped_title, EXPORT_DOCUMENT_STYLE, html_content
    );

    write_file_atomically(&output_path, full_html.as_bytes())
        .map_err(|error| format!("Failed to save HTML file: {}", error))?;
    remember_exported_file(&state, &output_path);

    Ok(())
}

/// "打开导出文件"的权限校验：只放行本次会话中刚导出成功的 HTML / PDF。
///
/// 这个功能调用的是 opener 插件的 `open_path` 方法，它直接交给系统"打开"，不经过
/// capabilities 里为 opener 配置的目录白名单（白名单只在插件自己的命令里检查）。
/// 正常使用中调用方只有导出完成对话框；但万一页面里被执行了脚本，没有校验的话这个
/// 命令就等于"用默认程序打开任意文件"。因此把可打开范围绑定到最近一次导出的路径。
fn ensure_openable_export(path: &Path, last_exported: Option<&Path>) -> Result<(), String> {
    ensure_export_file_path(path, &["html", "htm", "pdf"])?;

    if !last_exported.is_some_and(|exported| same_file_path(exported, path)) {
        return Err("Only a file exported in this session can be opened".to_string());
    }

    if !path.is_file() {
        return Err("The exported file no longer exists".to_string());
    }

    Ok(())
}

#[tauri::command]
fn open_exported_file(
    app: tauri::AppHandle,
    file_path: String,
    state: State<'_, FileState>,
) -> Result<(), String> {
    let path = PathBuf::from(&file_path);
    let last_exported = state
        .last_exported_file
        .lock()
        .map_err(|_| "Failed to lock exported file state".to_string())?
        .clone();

    ensure_openable_export(&path, last_exported.as_deref())?;

    // 用后清空：打开一次之后这个路径就不再享有特权
    if let Ok(mut last_exported) = state.last_exported_file.lock() {
        *last_exported = None;
    }

    app.opener()
        .open_path(file_path, None::<&str>)
        .map_err(|error| format!("Failed to open exported file: {}", error))
}

#[tauri::command]
async fn export_pdf(
    file_path: String,
    html_content: String,
    title: String,
    state: State<'_, FileState>,
) -> Result<(), String> {
    let output_path = PathBuf::from(&file_path);
    ensure_export_file_path(&output_path, &["pdf"])?;
    let escaped_title = escape_html_text(&title);
    let full_html = format!(
        r#"<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>{}</title>
    <style>{}</style>
</head>
<body>
    {}
</body>
</html>"#,
        escaped_title, EXPORT_DOCUMENT_STYLE, html_content
    );

    let temp_html_path = temporary_export_html_path();
    fs::write(&temp_html_path, full_html)
        .map_err(|e| format!("Failed to write temporary HTML file: {}", e))?;
    let temp_html_url = path_to_file_url(&temp_html_path);

    #[cfg(target_os = "macos")]
    if default_executable().is_err() {
        let temp_pdf_path = temporary_native_pdf_path(&output_path);
        let native_html_path = temp_html_path.clone();
        let native_pdf_path = temp_pdf_path.clone();
        let native_task = tauri::async_runtime::spawn_blocking(move || {
            export_pdf_with_macos_webkit(&native_html_path, &native_pdf_path)
        })
        .await;
        let _ = fs::remove_file(&temp_html_path);
        let result = native_task
            .map_err(|error| format!("Failed to wait for Safari PDF export: {}", error))?;

        if let Err(error) = result {
            let _ = fs::remove_file(&temp_pdf_path);
            return Err(error);
        }

        fs::rename(&temp_pdf_path, &output_path).map_err(|error| {
            let _ = fs::remove_file(&temp_pdf_path);
            format!("Failed to save native PDF file: {}", error)
        })?;
        remember_exported_file(&state, &output_path);
        return Ok(());
    }

    let pdf_result = (|| -> Result<Vec<u8>, String> {
        let browser = Browser::new(LaunchOptions {
            headless: true,
            path: default_executable().ok(),
            window_size: Some((PDF_VIEWPORT_WIDTH, PDF_VIEWPORT_HEIGHT)),
            // headless_chrome 的默认值是 true（会附带 --ignore-certificate-errors）。
            // 导出页面里的远程图片走 HTTPS 时不应放弃证书校验，否则网络中间人
            // 可以替换导出内容中的图片。
            ignore_certificate_errors: false,
            ..Default::default()
        })
        .map_err(|e| format!("Failed to launch browser: {}", e))?;

        let tab = browser
            .new_tab()
            .map_err(|e| format!("Failed to create new tab: {}", e))?;

        tab.navigate_to(&temp_html_url)
            .map_err(|e| format!("Failed to navigate: {}", e))?;

        tab.wait_until_navigated()
            .map_err(|e| format!("Failed to wait for navigation: {}", e))?;

        tab.evaluate(
            r#"
            new Promise((resolve) => {
                const images = Array.from(document.images);

                if (images.length === 0) {
                    resolve(true);
                    return;
                }

                let pending = images.length;
                const done = () => {
                    pending -= 1;
                    if (pending <= 0) {
                        resolve(true);
                    }
                };

                images.forEach((image) => {
                    if (image.complete) {
                        done();
                    } else {
                        image.addEventListener('load', done, { once: true });
                        image.addEventListener('error', done, { once: true });
                    }
                });

                setTimeout(() => resolve(false), 5000);
            })
            "#,
            true,
        )
        .map_err(|e| format!("Failed to wait for images: {}", e))?;

        tab.evaluate(
            r#"
            new Promise((resolve) => {
                const mermaidEls = document.querySelectorAll('.mermaid');
                if (mermaidEls.length === 0) {
                    resolve();
                    return;
                }

                let checks = 0;
                const interval = setInterval(() => {
                    checks++;
                    const allDone = Array.from(mermaidEls).every(el => el.querySelector('svg'));
                    if (allDone || checks > 30) {
                        clearInterval(interval);
                        resolve();
                    }
                }, 200);
            })
            "#,
            true,
        )
        .map_err(|e| format!("Failed to wait for mermaid: {}", e))?;

        tab.evaluate(
            r#"
            new Promise((resolve) => {
                const PAGE_HEIGHT = 1046;
                const PAGE_GUTTER = 10;
                const PRINT_LAYOUT_SAFETY_GUTTER = 48;
                const PAGE_TOP_GRACE_RATIO = 0.1;
                const PAGE_BREAK_MIN_POSITION_RATIO = 0.25;
                const MIN_SCALE_TO_FIT_REMAINING = 0.7;

                document.body.style.maxWidth = 'none';
                document.body.style.padding = '0';

                function getAbsoluteTop(el) {
                    let top = 0;
                    let current = el;
                    while (current) {
                        top += current.offsetTop;
                        current = current.offsetParent;
                    }
                    return top;
                }

                function parsePixelValue(value) {
                    const parsed = parseFloat(value);
                    return Number.isFinite(parsed) ? parsed : 0;
                }

                function getVerticalMargins(el) {
                    const style = window.getComputedStyle(el);
                    return parsePixelValue(style.marginTop) + parsePixelValue(style.marginBottom);
                }

                function getBoxHeight(el) {
                    return el.getBoundingClientRect().height || el.offsetHeight;
                }

                function getBlockHeight(el) {
                    return getBoxHeight(el) + getVerticalMargins(el);
                }

                function resizeSvgToHeight(svg, maxHeight) {
                    const svgRect = svg.getBoundingClientRect();
                    const svgH = svgRect.height || parseFloat(svg.getAttribute('height')) || 0;
                    const svgW = svgRect.width || parseFloat(svg.getAttribute('width')) || 0;

                    if (!svgH || svgH <= maxHeight) {
                        return 1;
                    }

                    const scale = maxHeight / svgH;
                    const targetWidth = svgW * scale;

                    svg.setAttribute('height', String(maxHeight));
                    svg.style.height = maxHeight + 'px';
                    svg.style.maxWidth = '100%';

                    if (targetWidth > 0) {
                        svg.setAttribute('width', String(targetWidth));
                        svg.style.width = targetWidth + 'px';
                    }

                    return scale;
                }

                function scaleElementToBlockHeight(el, targetBlockHeight) {
                    const margins = getVerticalMargins(el);
                    const currentBoxHeight = getBoxHeight(el);
                    const targetBoxHeight = Math.max(1, targetBlockHeight - margins);

                    if (!currentBoxHeight || currentBoxHeight <= targetBoxHeight) {
                        return 1;
                    }

                    el.style.maxHeight = targetBoxHeight + 'px';

                    if (el.tagName === 'IMG') {
                        el.style.objectFit = 'scale-down';
                        el.style.height = 'auto';
                        return targetBoxHeight / currentBoxHeight;
                    }

                    const svg = el.querySelector('svg');
                    if (!svg) {
                        return 1;
                    }

                    const svgHeight = svg.getBoundingClientRect().height || parseFloat(svg.getAttribute('height')) || currentBoxHeight;
                    const frameHeight = Math.max(0, currentBoxHeight - svgHeight);
                    const maxSvgHeight = Math.max(1, targetBoxHeight - frameHeight);
                    const svgScale = resizeSvgToHeight(svg, maxSvgHeight);

                    el.style.overflow = 'hidden';

                    return Math.min(targetBoxHeight / currentBoxHeight, svgScale);
                }

                const elements = Array.from(document.querySelectorAll('img, .mermaid, pre, blockquote'));

                for (const el of elements) {
                    const top = getAbsoluteTop(el);
                    const height = getBlockHeight(el);
                    const posInPage = top % PAGE_HEIGHT;
                    const remaining = PAGE_HEIGHT - posInPage;
                    const availableHeight = remaining - PRINT_LAYOUT_SAFETY_GUTTER;

                    if (height <= availableHeight) continue;

                    const isScalable = el.tagName === 'IMG' || el.classList.contains('mermaid');
                    const isNearPageTop = posInPage <= PAGE_HEIGHT * PAGE_TOP_GRACE_RATIO;

                    if (isScalable) {
                        const requiredScale = availableHeight / height;

                        if (!isNearPageTop && requiredScale >= MIN_SCALE_TO_FIT_REMAINING) {
                            scaleElementToBlockHeight(el, availableHeight);
                            continue;
                        }

                        const fullPageHeight = PAGE_HEIGHT - PAGE_GUTTER;
                        if (height > fullPageHeight) {
                            scaleElementToBlockHeight(el, fullPageHeight);
                        }
                    }

                    if (!isNearPageTop && posInPage > PAGE_HEIGHT * PAGE_BREAK_MIN_POSITION_RATIO) {
                        el.style.breakBefore = 'page';
                        el.style.pageBreakBefore = 'always';
                    }
                }

                resolve(true);
            })
            "#,
            true,
        )
        .map_err(|e| format!("Failed to apply pagination: {}", e))?;

        tab.print_to_pdf(Some(PrintToPdfOptions {
            print_background: Some(true),
            paper_width: Some(PDF_PAPER_WIDTH_INCHES),
            paper_height: Some(PDF_PAPER_HEIGHT_INCHES),
            margin_top: Some(PDF_MARGIN_INCHES),
            margin_bottom: Some(PDF_MARGIN_INCHES),
            margin_left: Some(PDF_MARGIN_INCHES),
            margin_right: Some(PDF_MARGIN_INCHES),
            ..Default::default()
        }))
        .map_err(|e| format!("Failed to generate PDF: {}", e))
    })();

    let _ = fs::remove_file(&temp_html_path);
    let pdf_data = pdf_result?;

    write_file_atomically(&output_path, &pdf_data)
        .map_err(|error| format!("Failed to save PDF file: {}", error))?;
    remember_exported_file(&state, &output_path);

    Ok(())
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn build_macos_menu(app: &tauri::App<tauri::Wry>) -> tauri::Result<Menu<tauri::Wry>> {
    let about = PredefinedMenuItem::about(app, Some("关于 LightMarkit"), None)?;
    let app_separator_one = PredefinedMenuItem::separator(app)?;
    let settings = MenuItem::with_id(app, "settings", "设置…", true, Some("CmdOrCtrl+,"))?;
    let app_separator_two = PredefinedMenuItem::separator(app)?;
    let hide = PredefinedMenuItem::hide(app, Some("隐藏 LightMarkit"))?;
    let hide_others = PredefinedMenuItem::hide_others(app, Some("隐藏其他"))?;
    let show_all = PredefinedMenuItem::show_all(app, Some("全部显示"))?;
    let app_separator_three = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "退出 LightMarkit", true, Some("CmdOrCtrl+Q"))?;
    let application_menu = Submenu::with_items(
        app,
        "LightMarkit",
        true,
        &[
            &about,
            &app_separator_one,
            &settings,
            &app_separator_two,
            &hide,
            &hide_others,
            &show_all,
            &app_separator_three,
            &quit,
        ],
    )?;

    let open_file = MenuItem::with_id(app, "open-file", "打开文件…", true, Some("CmdOrCtrl+O"))?;
    let open_folder = MenuItem::with_id(
        app,
        "open-folder",
        "打开文件夹…",
        true,
        Some("CmdOrCtrl+Shift+O"),
    )?;
    let save_file = MenuItem::with_id(app, "save-file", "保存", true, Some("CmdOrCtrl+S"))?;
    let file_menu =
        Submenu::with_items(app, "文件", true, &[&open_file, &open_folder, &save_file])?;

    let undo = PredefinedMenuItem::undo(app, Some("撤销"))?;
    let redo = PredefinedMenuItem::redo(app, Some("重做"))?;
    let edit_separator_one = PredefinedMenuItem::separator(app)?;
    let cut = PredefinedMenuItem::cut(app, Some("剪切"))?;
    let copy = PredefinedMenuItem::copy(app, Some("复制"))?;
    let paste = PredefinedMenuItem::paste(app, Some("粘贴"))?;
    let edit_separator_two = PredefinedMenuItem::separator(app)?;
    let select_all = PredefinedMenuItem::select_all(app, Some("全选"))?;
    let edit_menu = Submenu::with_items(
        app,
        "编辑",
        true,
        &[
            &undo,
            &redo,
            &edit_separator_one,
            &cut,
            &copy,
            &paste,
            &edit_separator_two,
            &select_all,
        ],
    )?;

    let export_html = MenuItem::with_id(app, "export-html", "导出 HTML…", true, None::<&str>)?;
    let export_pdf = MenuItem::with_id(app, "export-pdf", "导出 PDF…", true, None::<&str>)?;
    let export_menu = Submenu::with_items(app, "导出", true, &[&export_html, &export_pdf])?;

    let toggle_view = MenuItem::with_id(
        app,
        "toggle-view",
        "切换编辑/预览",
        true,
        Some("CmdOrCtrl+E"),
    )?;
    // 侧栏显隐 / 全屏 / 专注模式：动作都由前端处理（见 system-menu-action 事件）。
    // 文件树显隐不给默认快捷键——Ctrl+B 在编辑器内是"加粗"，避免全局加速器抢占。
    let toggle_file_sidebar = MenuItem::with_id(
        app,
        "toggle-file-sidebar",
        "显示/隐藏 文件树",
        true,
        None::<&str>,
    )?;
    let toggle_outline =
        MenuItem::with_id(app, "toggle-outline", "显示/隐藏 大纲", true, None::<&str>)?;
    let toggle_focus =
        MenuItem::with_id(app, "toggle-focus-mode", "专注模式", true, Some("F8"))?;
    let toggle_fullscreen =
        MenuItem::with_id(app, "toggle-fullscreen", "全屏", true, Some("F11"))?;
    let view_separator = PredefinedMenuItem::separator(app)?;
    let view_menu = Submenu::with_items(
        app,
        "视图",
        true,
        &[
            &toggle_view,
            &view_separator,
            &toggle_file_sidebar,
            &toggle_outline,
            &view_separator,
            &toggle_focus,
            &toggle_fullscreen,
        ],
    )?;

    let minimize = PredefinedMenuItem::minimize(app, Some("最小化"))?;
    let fullscreen = PredefinedMenuItem::fullscreen(app, Some("进入全屏幕"))?;
    let window_separator = PredefinedMenuItem::separator(app)?;
    let bring_all = PredefinedMenuItem::bring_all_to_front(app, Some("前置全部窗口"))?;
    let window_menu = Submenu::with_items(
        app,
        "窗口",
        true,
        &[&minimize, &fullscreen, &window_separator, &bring_all],
    )?;

    Menu::with_items(
        app,
        &[
            &application_menu,
            &file_menu,
            &edit_menu,
            &export_menu,
            &view_menu,
            &window_menu,
        ],
    )
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let initial_file = initial_file_from_args();

    let app = tauri::Builder::default()
        // This plugin must be registered first. Subsequent launches forward their
        // file argument to this process instead of creating another application.
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            let cwd = Path::new(&cwd);
            if let Some(path) = markdown_file_arg_from_launch(args, cwd) {
                open_markdown_in_main_window(app, path);
            } else {
                show_main_window(app);
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(FileState::new(initial_file))
        .invoke_handler(tauri::generate_handler![
            file_read,
            file_write,
            file_needs_reload,
            release_file,
            read_image_as_data_url,
            get_current_file,
            set_current_file,
            mark_frontend_ready,
            watch_current_file,
            scan_folder,
            classify_path,
            open_exported_file,
            export_html,
            export_pdf
        ])
        .setup(|app| {
            #[cfg(target_os = "macos")]
            {
                app.set_menu(build_macos_menu(app)?)?;
            }

            app.on_menu_event(|app, event| {
                handle_system_menu_event(app, event.id.as_ref());
            });

            let open_file =
                MenuItem::with_id(app, "tray-open-file", "打开文件…", true, None::<&str>)?;
            let open_folder =
                MenuItem::with_id(app, "tray-open-folder", "打开文件夹…", true, None::<&str>)?;
            let save_file = MenuItem::with_id(app, "tray-save-file", "保存", true, None::<&str>)?;
            let first_separator = PredefinedMenuItem::separator(app)?;
            let export_html =
                MenuItem::with_id(app, "tray-export-html", "导出 HTML…", true, None::<&str>)?;
            let export_pdf =
                MenuItem::with_id(app, "tray-export-pdf", "导出 PDF…", true, None::<&str>)?;
            let settings = MenuItem::with_id(app, "tray-settings", "设置", true, None::<&str>)?;
            let second_separator = PredefinedMenuItem::separator(app)?;
            let show = MenuItem::with_id(app, "tray-show", "显示窗口", true, None::<&str>)?;
            let hide = MenuItem::with_id(app, "tray-hide", "隐藏窗口", true, None::<&str>)?;
            let third_separator = PredefinedMenuItem::separator(app)?;
            let quit = MenuItem::with_id(app, "tray-quit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[
                    &open_file,
                    &open_folder,
                    &save_file,
                    &first_separator,
                    &export_html,
                    &export_pdf,
                    &settings,
                    &second_separator,
                    &show,
                    &hide,
                    &third_separator,
                    &quit,
                ],
            )?;

            let _tray = TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("LightMarkit")
                .menu(&menu)
                .show_menu_on_left_click(true)
                .build(app)?;

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(handle_run_event);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_dropped_paths() {
        let dir = std::env::temp_dir().join("lm-classify-dir-test");
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("note.md");
        std::fs::write(&file, "# t").unwrap();

        assert_eq!(classify_path(dir.to_string_lossy().into_owned()), PathKind::Dir);
        assert_eq!(classify_path(file.to_string_lossy().into_owned()), PathKind::File);
        assert_eq!(
            classify_path(dir.join("missing.md").to_string_lossy().into_owned()),
            PathKind::Missing
        );

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn detects_markdown_file_from_launch_arguments() {
        let path = markdown_file_arg_from_args(["LightMarkit.exe", "C:\\notes\\draft.md"]).unwrap();

        assert_eq!(path, PathBuf::from("C:\\notes\\draft.md"));
    }

    #[test]
    fn detects_markdown_extension_case_insensitively() {
        let path =
            markdown_file_arg_from_args(["LightMarkit.exe", "D:\\notes\\Draft.MARKDOWN"]).unwrap();

        assert_eq!(path, PathBuf::from("D:\\notes\\Draft.MARKDOWN"));
    }

    #[test]
    fn ignores_non_markdown_launch_arguments() {
        let path = markdown_file_arg_from_args([
            "LightMarkit.exe",
            "--flag",
            "C:\\notes\\image.png",
            "C:\\notes\\draft.md",
        ])
        .unwrap();

        assert_eq!(path, PathBuf::from("C:\\notes\\draft.md"));
    }

    #[test]
    fn resolves_relative_file_from_second_instance_working_directory() {
        let path = markdown_file_arg_from_launch(
            ["LightMarkit", "notes/draft.md"],
            Path::new("/Users/test/Documents"),
        )
        .unwrap();

        assert_eq!(
            path,
            PathBuf::from("/Users/test/Documents").join("notes/draft.md")
        );
    }

    #[test]
    fn queues_finder_open_request_until_frontend_is_ready() {
        let mut delivery = OpenFileDeliveryState::default();
        let path = PathBuf::from("/Users/test/Documents/draft.md");

        assert_eq!(
            deliver_or_queue_open_file(&mut delivery, path.clone()),
            None
        );
        assert_eq!(mark_open_file_frontend_ready(&mut delivery), Some(path));
        assert!(delivery.frontend_ready);
        assert!(delivery.pending.is_none());
    }

    #[test]
    fn delivers_finder_open_request_immediately_after_frontend_is_ready() {
        let mut delivery = OpenFileDeliveryState::default();
        assert_eq!(mark_open_file_frontend_ready(&mut delivery), None);

        let path = PathBuf::from("/Users/test/Documents/draft.md");
        assert_eq!(
            deliver_or_queue_open_file(&mut delivery, path.clone()),
            Some(path)
        );
        assert!(delivery.pending.is_none());
    }

    #[test]
    fn decodes_utf8_bom_markdown_bytes() {
        let content =
            decode_markdown_document(&[0xef, 0xbb, 0xbf, b'#', b' ', b'N', b'o', b't', b'e'])
                .unwrap()
                .content;

        assert_eq!(content, "# Note");
    }

    #[test]
    fn decodes_gbk_markdown_bytes() {
        let content = decode_markdown_document(&[0x23, 0x20, 0xb1, 0xea, 0xcc, 0xe2])
            .unwrap()
            .content;

        assert_eq!(content, "# 标题");
    }

    #[test]
    fn preserves_bom_and_crlf_when_saving_changes() {
        let original = b"\xef\xbb\xbf# Title\r\n\r\nBody\r\n".to_vec();
        let decoded = decode_markdown_document(&original).unwrap();
        let changed = encode_markdown_content("# Title\n\nChanged body\n", decoded.format);

        assert!(changed.starts_with(&[0xef, 0xbb, 0xbf]));
        assert_eq!(
            std::str::from_utf8(&changed[3..]).unwrap(),
            "# Title\r\n\r\nChanged body\r\n"
        );
    }

    #[test]
    fn restores_original_bytes_when_edit_is_fully_reverted() {
        let original = b"\xef\xbb\xbf# Title\r\n\r\nBody\r\n".to_vec();
        let decoded = decode_markdown_document(&original).unwrap();
        let snapshot = MarkdownFileSnapshot {
            original_content: decoded.content.clone(),
            original_bytes: original.clone(),
            format: decoded.format,
            last_written_bytes: None,
            stamp: None,
        };

        assert_eq!(bytes_for_snapshot(&decoded.content, &snapshot), original);
    }

    #[test]
    fn restores_original_legacy_encoding_bytes_after_reverted_edit() {
        let original = vec![0x23, 0x20, 0xb1, 0xea, 0xcc, 0xe2];
        let decoded = decode_markdown_document(&original).unwrap();
        let snapshot = MarkdownFileSnapshot {
            original_content: decoded.content.clone(),
            original_bytes: original.clone(),
            format: decoded.format,
            last_written_bytes: None,
            stamp: None,
        };

        assert_eq!(bytes_for_snapshot(&decoded.content, &snapshot), original);
    }

    #[test]
    fn converts_windows_path_to_file_url() {
        let url = path_to_file_url(Path::new(
            "C:\\Users\\Lenovo\\AppData\\Local\\Temp\\light markit export.html",
        ));

        assert_eq!(
            url,
            "file:///C:/Users/Lenovo/AppData/Local/Temp/light%20markit%20export.html"
        );
    }

    #[test]
    fn strips_windows_verbatim_prefix_from_paths() {
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"\\?\D:\docs\整体结构设计\架构.md")),
            r"D:\docs\整体结构设计\架构.md"
        );
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"\\?\UNC\server\share\docs\a.md")),
            r"\\server\share\docs\a.md"
        );
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"D:\docs\a.md")),
            r"D:\docs\a.md"
        );
        assert_eq!(
            strip_verbatim_prefix(Path::new("/tmp/docs/a.md")),
            "/tmp/docs/a.md"
        );
    }

    #[test]
    fn scan_directory_returns_dialog_style_plain_paths() {
        let dir =
            std::env::temp_dir().join(format!("lightmarkit-scan-test-{}", std::process::id()));
        fs::create_dir_all(&dir).expect("创建临时目录失败");
        fs::write(dir.join("笔记.md"), "# 笔记").expect("写入临时 Markdown 失败");

        let mut visited = HashSet::new();
        let mut markdown_file_count = 0;
        let files =
            scan_directory(&dir, 0, &mut visited, &mut markdown_file_count).expect("扫描临时目录失败");

        let entry = files
            .iter()
            .find(|item| item.name == "笔记.md")
            .expect("扫描结果应包含刚写入的 Markdown 文件");

        // Windows 上 canonicalize 会产生 `\\?\` 前缀；返回前端的路径必须还原为
        // 普通形式，与文件/文件夹对话框的路径一致，否则前端按字符串匹配同一文件会失败
        assert!(
            !entry.path.starts_with("\\\\?\\"),
            "路径不应保留 verbatim 前缀：{}",
            entry.path
        );
        let expected_dir = strip_verbatim_prefix(&fs::canonicalize(&dir).unwrap());
        assert_eq!(Path::new(&entry.path), Path::new(&expected_dir).join("笔记.md"));

        fs::remove_dir_all(&dir).ok();
    }

    /// 创建本测试专用的空临时目录。名称含进程号与纳秒时间戳，避免并行测试互相干扰。
    fn temp_test_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "lightmarkit-{}-{}-{}",
            name,
            std::process::id(),
            unique_timestamp_nanos()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("创建临时目录失败");
        dir
    }

    /// 目录直接子项的文件名（排序后），用于断言没有残留的临时文件。
    fn entry_names(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir)
            .expect("读取临时目录失败")
            .map(|entry| {
                entry
                    .expect("读取目录项失败")
                    .file_name()
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        names.sort();
        names
    }

    #[test]
    fn atomic_write_replaces_content_without_leaving_temp_files() {
        let dir = temp_test_dir("atomic-ok");
        let file = dir.join("note.md");
        fs::write(&file, "old").unwrap();

        write_file_atomically(&file, b"new content").expect("原子写入应成功");

        assert_eq!(fs::read(&file).unwrap(), b"new content");
        assert_eq!(entry_names(&dir), vec!["note.md".to_string()]);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn atomic_write_leaves_a_preexisting_tmp_file_alone() {
        // 旧实现固定写 <文件名>.tmp 且"存在则截断"，会静默吞掉别人恰好放在那里的同名文件
        let dir = temp_test_dir("atomic-keep-tmp");
        let file = dir.join("note.md");
        let bystander = dir.join("note.md.tmp");
        fs::write(&file, "old").unwrap();
        fs::write(&bystander, "someone else's file").unwrap();

        write_file_atomically(&file, b"new").expect("原子写入应成功");

        assert_eq!(fs::read(&file).unwrap(), b"new");
        assert_eq!(fs::read(&bystander).unwrap(), b"someone else's file");
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn atomic_write_reports_failure_and_cleans_up() {
        let dir = temp_test_dir("atomic-fail");
        // 目标位置是一个目录：改名必然失败（各平台一致，且不依赖文件系统对只读属性的处理）
        let target = dir.join("note.md");
        fs::create_dir(&target).unwrap();

        let error = write_file_atomically(&target, b"content").expect_err("覆盖目录应失败");

        assert!(!error.is_empty());
        assert!(target.is_dir(), "失败后目标应保持原样");
        assert_eq!(
            entry_names(&dir),
            vec!["note.md".to_string()],
            "失败后不应残留临时文件"
        );

        // 目标所在目录不存在：返回错误而不是 panic
        let missing = dir.join("missing").join("note.md");
        assert!(write_file_atomically(&missing, b"content").is_err());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn write_precondition_rejects_stale_base() {
        assert_eq!(check_write_precondition(None, None), Ok(()));
        // 磁盘是 CRLF、基准是归一化后的 LF：属于同一内容
        assert_eq!(check_write_precondition(Some(b"a\r\nb\r\n"), Some("a\nb\n")), Ok(()));
        // 磁盘已被其它程序改写：必须拒绝，返回冲突错误码
        assert_eq!(
            check_write_precondition(Some(b"other"), Some("mine")),
            Err(WRITE_CONFLICT_ERROR.to_string())
        );
        // 带基准但文件已不存在：不得静默重建
        assert_eq!(
            check_write_precondition(None, Some("mine")),
            Err(FILE_NOT_FOUND_ERROR.to_string())
        );
    }

    #[test]
    fn saving_rejects_overwrite_of_external_change() {
        let dir = temp_test_dir("save-conflict");
        let file = dir.join("note.md");
        let state = FileState::new(None);
        fs::write(&file, "v1\n").unwrap();
        assert_eq!(read_markdown_file(&state, &file).unwrap(), "v1\n");

        // 其它程序改写了文件；此时标签页有未保存修改，这次读取的结果会被前端丢弃
        fs::write(&file, "v2\n").unwrap();
        assert_eq!(read_markdown_file(&state, &file).unwrap(), "v2\n");

        // 自动保存带着"标签页以为的磁盘版本"前来写盘：必须被拒绝，磁盘保持 v2
        let error = write_markdown_file(&state, &file, "v1 edited\n", Some("v1\n"))
            .expect_err("磁盘已变时应拒绝保存");
        assert_eq!(error, WRITE_CONFLICT_ERROR);
        assert_eq!(fs::read_to_string(&file).unwrap(), "v2\n");

        // 磁盘与基准一致时正常保存
        write_markdown_file(&state, &file, "v2 edited\n", Some("v2\n")).expect("基准一致时应保存成功");
        assert_eq!(fs::read_to_string(&file).unwrap(), "v2 edited\n");
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn saving_does_not_resurrect_a_deleted_file_unless_asked() {
        let dir = temp_test_dir("save-missing");
        let file = dir.join("note.md");
        let state = FileState::new(None);
        fs::write(&file, "v1\n").unwrap();
        read_markdown_file(&state, &file).unwrap();
        fs::remove_file(&file).unwrap();

        let error = write_markdown_file(&state, &file, "edited\n", Some("v1\n"))
            .expect_err("文件已删除时应拒绝保存");
        assert_eq!(error, FILE_NOT_FOUND_ERROR);
        assert!(!file.exists(), "拒绝保存时不得重建文件");

        // 不带基准（用户明确选择"在原位置重新创建"）时允许重建
        write_markdown_file(&state, &file, "edited\n", None).expect("明确重建时应成功");
        assert_eq!(fs::read_to_string(&file).unwrap(), "edited\n");
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn saving_keeps_disk_format_when_snapshot_is_missing() {
        // 没有快照时按磁盘上现有文件的格式写，而不是把 GBK + CRLF 静默转成 UTF-8 + LF
        let dir = temp_test_dir("save-format");
        let file = dir.join("note.md");
        let state = FileState::new(None);
        let (original, _, _) = GBK.encode("# 标题\r\n正文\r\n");
        fs::write(&file, original.as_ref()).unwrap();

        write_markdown_file(&state, &file, "# 标题\n新内容\n", None).expect("保存应成功");

        let (expected, _, had_errors) = GBK.encode("# 标题\r\n新内容\r\n");
        assert!(!had_errors);
        assert_eq!(fs::read(&file).unwrap(), expected.as_ref());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn snapshot_survives_switching_to_another_file() {
        let dir = temp_test_dir("snapshot-keep");
        let file_a = dir.join("a.md");
        let file_b = dir.join("b.md");
        let state = FileState::new(None);
        fs::write(&file_a, b"\xef\xbb\xbf# A\r\n").unwrap();
        fs::write(&file_b, "# B\n").unwrap();

        assert_eq!(read_markdown_file(&state, &file_a).unwrap(), "# A\n");
        // 打开第二个文件：旧实现会在这里把 a.md 的快照裁掉
        set_current_file_path(&state, Some(file_b.clone())).unwrap();
        assert_eq!(read_markdown_file(&state, &file_b).unwrap(), "# B\n");

        write_markdown_file(&state, &file_a, "# A edited\n", Some("# A\n")).unwrap();
        assert_eq!(
            fs::read(&file_a).unwrap(),
            b"\xef\xbb\xbf# A edited\r\n",
            "切回 a.md 保存时应保留 BOM 与 CRLF"
        );

        // 标签页关闭时才释放快照；释放后该文件被视作"需要重新读取"
        release_markdown_file(&state, &file_a).unwrap();
        assert!(markdown_file_needs_reload(&state, &file_a).unwrap());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn legacy_encoding_fallback_settles_on_utf8() {
        let dir = temp_test_dir("save-legacy");
        let file = dir.join("note.md");
        let state = FileState::new(None);
        let (original, _, _) = GBK.encode("# 标题\r\n");
        fs::write(&file, original.as_ref()).unwrap();
        assert_eq!(read_markdown_file(&state, &file).unwrap(), "# 标题\n");

        // 输入一个 GBK 无法表示的字符：整篇回退为 UTF-8（换行格式保留）
        write_markdown_file(&state, &file, "# 标题 😀\n", Some("# 标题\n")).unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "# 标题 😀\r\n");

        // 删掉该字符后再次保存：必须仍是 UTF-8，而不是又变回 GBK
        write_markdown_file(&state, &file, "# 标题\n", Some("# 标题 😀\n")).unwrap();
        assert_eq!(fs::read(&file).unwrap(), "# 标题\r\n".as_bytes());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn needs_reload_tracks_disk_changes() {
        let dir = temp_test_dir("stamp");
        let file = dir.join("note.md");
        let state = FileState::new(None);
        fs::write(&file, "same length").unwrap();
        read_markdown_file(&state, &file).unwrap();
        assert!(!markdown_file_needs_reload(&state, &file).unwrap(), "刚读完不应需要重读");

        // 长度变化：磁盘戳必然不同
        fs::write(&file, "changed content").unwrap();
        assert!(markdown_file_needs_reload(&state, &file).unwrap(), "磁盘变化后应需要重读");

        // 重新读取后恢复一致；本应用自己保存之后同样保持一致
        read_markdown_file(&state, &file).unwrap();
        assert!(!markdown_file_needs_reload(&state, &file).unwrap());
        write_markdown_file(&state, &file, "saved by app\n", Some("changed content")).unwrap();
        assert!(
            !markdown_file_needs_reload(&state, &file).unwrap(),
            "自己保存后不应被当成外部修改"
        );

        // 文件被删除：按"可能变了"处理，交由前端重读并提示
        fs::remove_file(&file).unwrap();
        assert!(markdown_file_needs_reload(&state, &file).unwrap());

        let stamp = FileStamp {
            len: 1,
            modified_nanos: 1,
        };
        assert!(file_stamp_is_stale(None, None));
        assert!(file_stamp_is_stale(Some(stamp), None));
        assert!(!file_stamp_is_stale(Some(stamp), Some(stamp)));
        fs::remove_dir_all(&dir).ok();
    }

    #[cfg(windows)]
    #[test]
    fn remote_image_paths_are_rejected_unless_on_the_document_share() {
        let state = FileState::new(None);

        assert!(!is_remote_machine_path(Path::new(r"C:\images\a.png")));
        assert!(!is_remote_machine_path(Path::new("/usr/share/a.png")));
        assert_eq!(
            unc_share_prefix(Path::new(r"\\Server\Share\sub\a.png")).as_deref(),
            Some(r"\\server\share")
        );
        assert!(unc_share_prefix(Path::new(r"C:\a.png")).is_none());

        let local = temp_test_dir("image-local");
        let image = local.join("a.png");
        fs::write(&image, b"\x89PNG").unwrap();
        assert_eq!(
            read_image_file(&state, &image).unwrap(),
            "data:image/png;base64,iVBORw=="
        );

        for path in [
            r"\\attacker\share\a.png",
            r"//attacker/share/a.png",
            r"\\?\C:\a.png",
            r"\\.\C:\a.png",
        ] {
            let error = read_image_file(&state, Path::new(path)).expect_err("远程 / 设备路径应被拒绝");
            assert_eq!(error, "Remote image paths are not supported", "{}", path);
        }

        // 例外：文档本身放在网络共享上，引用同一共享里的图片
        *state.watched_path.lock().unwrap() = Some(PathBuf::from(r"\\Server\Share\doc.md"));
        let error = read_image_file(&state, Path::new(r"\\server\share\a.png")).unwrap_err();
        assert_ne!(
            error, "Remote image paths are not supported",
            "同一共享上的图片不应被当作远程路径拒绝"
        );
        assert_eq!(
            read_image_file(&state, Path::new(r"\\other\share\a.png")).unwrap_err(),
            "Remote image paths are not supported"
        );
        fs::remove_dir_all(&local).ok();
    }

    #[test]
    fn only_the_last_exported_file_can_be_opened() {
        let dir = temp_test_dir("export-open");
        let exported = dir.join("notes.html");
        let other = dir.join("other.html");

        assert!(ensure_openable_export(&exported, None).is_err(), "没有导出记录时不得打开");
        assert!(
            ensure_openable_export(&exported, Some(&other)).is_err(),
            "只能打开最近导出的那个文件"
        );
        fs::write(&exported, "<html></html>").unwrap();
        assert!(ensure_openable_export(&exported, Some(&exported)).is_ok());

        let executable = dir.join("tool.exe");
        fs::write(&executable, "MZ").unwrap();
        assert!(
            ensure_openable_export(&executable, Some(&executable)).is_err(),
            "非导出格式不得打开"
        );
        fs::remove_dir_all(&dir).ok();
    }
}
