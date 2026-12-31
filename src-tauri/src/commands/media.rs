//! Media download. Fetches + decrypts a media payload to a content-addressed
//! file in the app-data cache and returns its path; the frontend renders it via
//! Tauri's asset protocol (`convertFileSrc`), bypassing the IPC bridge so large
//! media never crosses JS memory.

use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};

use base64::Engine;
use serde::Deserialize;
use tauri::{AppHandle, Manager, State};
use tokio::sync::Semaphore;
use whatsapp_rust::download::{DownloadLimits, DownloadParams};
use whatsapp_rust::media::{self, AudioOptions, DocumentOptions, ImageOptions, VideoOptions};
use whatsapp_rust::upload::UploadResponse;
use whatsapp_rust::wacore::download::MediaType;
use whatsapp_rust::waproto::whatsapp as wa;
use whatsapp_rust::{Jid, JpegThumbnail, UploadOptions};

use crate::bridge::media_dto;
use crate::dto::SendResultDto;
use crate::error::{ApiError, ApiResult};
use crate::session::{Session, SessionManager};

type Mgr<'a> = State<'a, Arc<SessionManager>>;

fn parse_jid(s: &str) -> ApiResult<Jid> {
    s.parse::<Jid>()
        .map_err(|e| ApiError::InvalidJid(format!("{s}: {e}")))
}

/// The base64-encoded download descriptor sent from the UI (mirrors `MediaDescriptorDto`).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaDescriptorIn {
    pub direct_path: String,
    pub media_key: String,
    pub file_sha256: String,
    pub file_enc_sha256: String,
    pub file_length: u64,
    pub media_type: String,
}

fn b64_decode(s: &str) -> ApiResult<Vec<u8>> {
    base64::engine::general_purpose::STANDARD
        .decode(s)
        .map_err(|e| ApiError::library(format!("bad base64: {e}")))
}

fn media_type_of(s: &str) -> MediaType {
    match s {
        "video" => MediaType::Video,
        "audio" => MediaType::Audio,
        "document" => MediaType::Document,
        "sticker" => MediaType::Sticker,
        _ => MediaType::Image,
    }
}

/// Extension of a document's display name, when it is a plain, short one.
fn name_ext(file_name: Option<&str>) -> Option<String> {
    let name = file_name?.rsplit(['/', '\\']).next()?;
    let (stem, ext) = name.rsplit_once('.')?;
    if stem.is_empty() || ext.is_empty() || ext.len() > 10 {
        return None;
    }
    ext.chars()
        .all(|c| c.is_ascii_alphanumeric())
        .then(|| ext.to_ascii_lowercase())
}

/// File extension for a cached payload. Documents keep their own extension
/// (from the display name, else the mimetype) so the OS can open the cached copy
/// with the right app instead of seeing an opaque `.bin`.
fn ext_for(mimetype: Option<&str>, media_type: &str, file_name: Option<&str>) -> String {
    if media_type == "document" {
        if let Some(ext) = name_ext(file_name) {
            return ext;
        }
    }
    let mime = mimetype.map(|m| m.split(';').next().unwrap_or(m).trim());
    let ext = match mime {
        Some("image/png") => "png",
        Some("image/webp") => "webp",
        Some("image/gif") => "gif",
        Some(m) if m.starts_with("image/") => "jpg",
        Some("video/webm") => "webm",
        Some("video/quicktime") => "mov",
        Some(m) if m.starts_with("video/") => "mp4",
        Some("audio/ogg") => "ogg",
        Some("audio/mpeg") => "mp3",
        Some(m) if m.starts_with("audio/") => "m4a",
        Some("application/pdf") => "pdf",
        Some("application/msword") => "doc",
        Some("application/vnd.openxmlformats-officedocument.wordprocessingml.document") => "docx",
        Some("application/vnd.ms-excel") => "xls",
        Some("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet") => "xlsx",
        Some("application/vnd.ms-powerpoint") => "ppt",
        Some("application/vnd.openxmlformats-officedocument.presentationml.presentation") => "pptx",
        Some("application/zip") | Some("application/x-zip-compressed") => "zip",
        Some("application/json") => "json",
        Some("text/plain") => "txt",
        Some("text/csv") => "csv",
        Some("text/html") => "html",
        _ => match media_type {
            "video" => "mp4",
            "audio" => "ogg",
            "sticker" => "webp",
            "document" => "bin",
            _ => "jpg",
        },
    };
    ext.to_string()
}

/// Max media downloads in flight at once. Scrolling a media-heavy chat mounts
/// many auto-loading bubbles; unbounded, each one holds a connection, a decrypt
/// buffer and a blocking thread at the same time.
const MAX_CONCURRENT_DOWNLOADS: usize = 3;

fn download_permits() -> &'static Semaphore {
    static PERMITS: OnceLock<Semaphore> = OnceLock::new();
    PERMITS.get_or_init(|| Semaphore::new(MAX_CONCURRENT_DOWNLOADS))
}

/// Validate the UI's descriptor and turn it into library download metadata.
/// Keys and both hashes must decode to 32 bytes. A `file_length` of 0 (unknown)
/// is fine: writer downloads only check the hashes and MAC.
fn download_params(descriptor: &MediaDescriptorIn) -> ApiResult<DownloadParams> {
    DownloadParams::encrypted(
        descriptor.direct_path.clone(),
        &b64_decode(&descriptor.media_key)?,
        &b64_decode(&descriptor.file_sha256)?,
        &b64_decode(&descriptor.file_enc_sha256)?,
        descriptor.file_length,
        media_type_of(&descriptor.media_type),
    )
    .map_err(ApiError::library)
}

/// Run `download` into the fresh file `tmp` and move it to `path` only if it
/// succeeds. `tmp` is removed on every failure.
async fn download_into<F, Fut, E>(tmp: &Path, path: &Path, download: F) -> ApiResult<()>
where
    F: FnOnce(std::fs::File) -> Fut,
    Fut: Future<Output = Result<std::fs::File, E>>,
    E: std::fmt::Display,
{
    let file = std::fs::File::create(tmp).map_err(ApiError::library)?;
    let written = match download(file).await {
        // Flush and close the handle before renaming (required on Windows).
        Ok(file) => file.sync_all().map_err(ApiError::library),
        Err(e) => Err(ApiError::library(e)),
    };
    if let Err(e) = written {
        let _ = std::fs::remove_file(tmp);
        return Err(e);
    }
    if let Err(e) = std::fs::rename(tmp, path) {
        let _ = std::fs::remove_file(tmp);
        // A concurrent download of the same item won the rename; use its file.
        if !path.exists() {
            return Err(ApiError::library(e));
        }
    }
    Ok(())
}

/// Ensure a media payload is in the content-addressed cache and return its path.
///
/// Streams download → decrypt → file with constant memory (the library's
/// `download_to_writer`), instead of buffering the whole payload —
/// a large video used to sit in RAM in full (plus its encrypted copy). Each call
/// writes its own `.part` file and renames it into place, so concurrent
/// requests for the same item can't corrupt each other, and a crash mid-write
/// never leaves a truncated file that a later cache hit would serve.
async fn ensure_cached(
    app: &AppHandle,
    session: &Session,
    descriptor: MediaDescriptorIn,
    mimetype: Option<&str>,
    file_name: Option<&str>,
) -> ApiResult<PathBuf> {
    let params = download_params(&descriptor)?;
    let file_sha256 = b64_decode(&descriptor.file_sha256)?;

    // Content-addressed filename (url-safe so it's filesystem-legal).
    let stem = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&file_sha256);
    let ext = ext_for(mimetype, &descriptor.media_type, file_name);

    let mut dir = app
        .path()
        .app_data_dir()
        .map_err(|e| ApiError::library(format!("no app data dir: {e}")))?;
    dir.push("media");
    std::fs::create_dir_all(&dir).map_err(ApiError::library)?;
    let path = dir.join(format!("{stem}.{ext}"));
    if path.exists() {
        return Ok(path);
    }

    let _permit = download_permits()
        .acquire()
        .await
        .map_err(ApiError::library)?;
    // Another request may have finished this item while we waited.
    if path.exists() {
        return Ok(path);
    }

    static PART_SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = PART_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = dir.join(format!("{stem}.{ext}.{seq}.part"));
    download_into(&tmp, &path, |file| {
        session
            .client
            .download_to_writer(&params, file, DownloadLimits::default())
    })
    .await?;
    Ok(path)
}

/// Download+decrypt a media payload into the cache and return its absolute path.
/// Idempotent: a content-addressed cache hit returns immediately.
#[tauri::command]
pub async fn download_media(
    descriptor: MediaDescriptorIn,
    mimetype: Option<String>,
    file_name: Option<String>,
    session_id: Option<String>,
    app: AppHandle,
    mgr: Mgr<'_>,
) -> ApiResult<String> {
    let (_, session) = mgr.session(session_id).await?;
    let path = ensure_cached(
        &app,
        &session,
        descriptor,
        mimetype.as_deref(),
        file_name.as_deref(),
    )
    .await?;
    Ok(path.to_string_lossy().into_owned())
}

/// Sanitize a sender-supplied display name into a single, safe filename
/// component so the copy always lands directly inside Downloads.
///
/// Strips any directory part (both separators), and everything Windows treats
/// specially: a drive prefix (`C:evil.dll` is drive-relative and would resolve
/// outside Downloads), `:` (alternate data streams), reserved characters,
/// control characters, trailing dots/spaces and reserved device names.
fn safe_file_name(name: &str) -> Option<String> {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
    let mut out: String = base
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '|' | '?' | '*' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    out = out.trim().trim_end_matches(['.', ' ']).to_string();
    if out.is_empty() || out.chars().all(|c| c == '.' || c == '_') {
        return None;
    }
    let stem = out.split('.').next().unwrap_or("").trim().to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ((stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.len() == 4
            && stem.as_bytes()[3].is_ascii_digit());
    if reserved {
        out.insert(0, '_');
    }
    // Keep names well under path-length limits (char-boundary safe).
    if out.chars().count() > 180 {
        let ext = std::path::Path::new(&out)
            .extension()
            .map(|e| format!(".{}", e.to_string_lossy()))
            .filter(|e| e.len() <= 11)
            .unwrap_or_default();
        let keep: String = out.chars().take(180 - ext.chars().count()).collect();
        out = format!("{keep}{ext}");
    }
    Some(out)
}

/// Copy a media payload into the user's OS Downloads folder, downloading and
/// decrypting it first if it isn't already in the content-addressed cache
/// (shares `download_media`'s cache, so an already-viewed item copies instantly).
/// Returns the absolute path of the saved file. If a file of the same name
/// already exists, a numeric suffix is appended so we never overwrite.
#[tauri::command]
pub async fn save_media_to_downloads(
    descriptor: MediaDescriptorIn,
    mimetype: Option<String>,
    filename: Option<String>,
    session_id: Option<String>,
    app: AppHandle,
    mgr: Mgr<'_>,
) -> ApiResult<String> {
    let (_, session) = mgr.session(session_id).await?;

    // Display-name fallback: the cache file's own name (content hash + ext).
    let ext = ext_for(mimetype.as_deref(), &descriptor.media_type, filename.as_deref());
    let file_sha256 = b64_decode(&descriptor.file_sha256)?;
    let stem = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&file_sha256);

    // Shares download_media's cache, so an already-viewed item copies instantly.
    let cached = ensure_cached(
        &app,
        &session,
        descriptor,
        mimetype.as_deref(),
        filename.as_deref(),
    )
    .await?;

    let downloads = app
        .path()
        .download_dir()
        .map_err(|e| ApiError::library(format!("no downloads dir: {e}")))?;
    std::fs::create_dir_all(&downloads).map_err(ApiError::library)?;

    // Prefer the message's display name; fall back to the content hash + ext.
    let base = filename
        .as_deref()
        .and_then(safe_file_name)
        .unwrap_or_else(|| format!("{stem}.{ext}"));

    // Don't clobber an existing file: "name.ext" -> "name (1).ext", etc.
    let mut dest = downloads.join(&base);
    if dest.exists() {
        let path = std::path::Path::new(&base);
        let file_stem = path
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| base.clone());
        let suffix = path
            .extension()
            .map(|e| format!(".{}", e.to_string_lossy()))
            .unwrap_or_default();
        for n in 1.. {
            let candidate = downloads.join(format!("{file_stem} ({n}){suffix}"));
            if !candidate.exists() {
                dest = candidate;
                break;
            }
        }
    }

    // Belt and braces: the sanitized name must resolve directly inside Downloads.
    if dest.parent() != Some(downloads.as_path()) {
        return Err(ApiError::library("refusing to save outside Downloads"));
    }
    std::fs::copy(&cached, &dest).map_err(ApiError::library)?;
    Ok(dest.to_string_lossy().into_owned())
}

/// Per-type send options from the UI. All optional; the matching builder fills
/// sensible defaults (mimetype, etc.). Mirrors the frontend `MediaSendOptions`.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaSendOptionsIn {
    pub caption: Option<String>,
    pub mimetype: Option<String>,
    /// Document display name.
    pub file_name: Option<String>,
    /// Audio/video length.
    pub duration_secs: Option<u32>,
    /// Voice-note flag.
    pub ptt: Option<bool>,
    /// base64 JPEG inline thumbnail (image/video).
    pub jpeg_thumbnail: Option<String>,
    /// Video only: loop silently inline like a GIF. The payload must still be
    /// an MP4 — WhatsApp clients can't play GIF bytes inside a video message.
    pub gif_playback: Option<bool>,
}

/// The library options for one outgoing media message.
enum MediaOptions {
    Image(ImageOptions),
    Video(VideoOptions),
    Audio(AudioOptions),
    Document(DocumentOptions),
}

/// Map the UI's options onto the library's for this media type. Anything that
/// isn't video, audio or document is sent as an image.
fn media_options(
    media_type: &str,
    opts: MediaSendOptionsIn,
    thumbnail: Option<Vec<u8>>,
) -> MediaOptions {
    // Passed through as is: the library neither validates nor limits it.
    let thumbnail = thumbnail.map(JpegThumbnail::from_vec);
    match media_type {
        "video" => {
            let mut video = VideoOptions::default();
            video.caption = opts.caption;
            video.mimetype = opts.mimetype;
            video.jpeg_thumbnail = thumbnail;
            video.duration_seconds = opts.duration_secs;
            // Animated GIFs are sent as MP4 videos with the gif-playback flag so
            // they auto-loop inline (WhatsApp behaviour).
            video.gif_playback = opts.gif_playback.filter(|g| *g);
            MediaOptions::Video(video)
        }
        "audio" => {
            let mut audio = AudioOptions::default();
            audio.mimetype = opts.mimetype;
            audio.duration_seconds = opts.duration_secs;
            audio.ptt = opts.ptt;
            MediaOptions::Audio(audio)
        }
        "document" => {
            let mut document = DocumentOptions::default();
            document.mimetype = opts.mimetype;
            document.file_name = opts.file_name;
            document.caption = opts.caption;
            document.jpeg_thumbnail = thumbnail;
            MediaOptions::Document(document)
        }
        _ => {
            let mut image = ImageOptions::default();
            image.caption = opts.caption;
            image.mimetype = opts.mimetype;
            image.jpeg_thumbnail = thumbnail;
            MediaOptions::Image(image)
        }
    }
}

fn media_message(upload: UploadResponse, options: MediaOptions) -> wa::Message {
    match options {
        MediaOptions::Image(o) => media::image_message(upload, o),
        MediaOptions::Video(o) => media::video_message(upload, o),
        MediaOptions::Audio(o) => media::audio_message(upload, o),
        MediaOptions::Document(o) => media::document_message(upload, o),
    }
}

/// Upload a local file and send it as a media message. The bytes are read from a
/// path (not marshalled over IPC) so large videos never cross JS memory; the
/// frontend writes in-memory blobs (pastes, recordings) to a temp file first.
#[tauri::command]
pub async fn send_media(
    jid: String,
    path: String,
    media_type: String,
    options: Option<MediaSendOptionsIn>,
    session_id: Option<String>,
    mgr: Mgr<'_>,
) -> ApiResult<SendResultDto> {
    let (id, session) = mgr.session(session_id).await?;
    let to = parse_jid(&jid)?;
    let opts = options.unwrap_or_default();
    // WhatsApp clients can't play GIF bytes inside a video message.
    if media_type == "video" && opts.mimetype.as_deref().is_some_and(|m| m.starts_with("image/gif")) {
        return Err(ApiError::library(
            "GIF bytes can't be sent as a video; send an MP4 with gifPlayback",
        ));
    }

    let bytes = std::fs::read(&path).map_err(ApiError::library)?;
    let thumb = match opts.jpeg_thumbnail.as_deref() {
        Some(s) => Some(b64_decode(s)?),
        None => None,
    };

    let upload = session
        .client
        .upload(bytes, media_type_of(&media_type), UploadOptions::default())
        .await
        .map_err(ApiError::library)?;

    let msg = media_message(upload, media_options(&media_type, opts, thumb));

    let result = session
        .client
        .send_message(to, msg)
        .await
        .map_err(ApiError::library)?;

    let media = media_dto(&result.message);
    Ok(SendResultDto {
        media,
        ..SendResultDto::new(id, result)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use whatsapp_rust::wacore::download::Downloadable;

    #[test]
    fn safe_file_name_stays_a_single_component() {
        assert_eq!(safe_file_name("report.pdf").as_deref(), Some("report.pdf"));
        assert_eq!(safe_file_name("../../x.dll").as_deref(), Some("x.dll"));
        assert_eq!(safe_file_name("C:\\Windows\\x.dll").as_deref(), Some("x.dll"));
        assert_eq!(safe_file_name("C:x.dll").as_deref(), Some("C_x.dll"));
        assert_eq!(safe_file_name("a.txt:stream").as_deref(), Some("a.txt_stream"));
        assert_eq!(safe_file_name("CON.txt").as_deref(), Some("_CON.txt"));
        assert_eq!(safe_file_name("com1").as_deref(), Some("_com1"));
        assert_eq!(safe_file_name("name. . ").as_deref(), Some("name"));
        assert_eq!(safe_file_name(".."), None);
        assert_eq!(safe_file_name("  "), None);
        let long = format!("{}.pdf", "a".repeat(400));
        let s = safe_file_name(&long).unwrap();
        assert_eq!(s.chars().count(), 180);
        assert!(s.ends_with(".pdf"));
    }

    #[test]
    fn documents_keep_their_extension() {
        assert_eq!(ext_for(None, "document", Some("Q3.XLSX")), "xlsx");
        assert_eq!(ext_for(Some("application/pdf"), "document", None), "pdf");
        assert_eq!(
            ext_for(
                Some("application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
                "document",
                Some("noext")
            ),
            "docx"
        );
        assert_eq!(ext_for(None, "document", Some("weird.e x e")), "bin");
        assert_eq!(ext_for(Some("image/png"), "image", Some("x.exe")), "png");
    }

    fn b64(bytes: &[u8]) -> String {
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }

    fn descriptor() -> MediaDescriptorIn {
        MediaDescriptorIn {
            direct_path: "/v/t62/x".into(),
            media_key: b64(&[1; 32]),
            file_sha256: b64(&[2; 32]),
            file_enc_sha256: b64(&[3; 32]),
            file_length: 0,
            media_type: "image".into(),
        }
    }

    #[test]
    fn download_params_accept_unknown_length_for_every_ui_media_type() {
        for name in ["image", "video", "audio", "document", "sticker"] {
            let mut d = descriptor();
            d.media_type = name.into();
            let params = download_params(&d).unwrap();
            assert_eq!(params.app_info(), media_type_of(name), "{name}");
            assert_eq!(params.media_key(), Some(&[1u8; 32][..]));
            assert_eq!(params.file_sha256(), Some(&[2u8; 32][..]));
            assert_eq!(params.file_enc_sha256(), Some(&[3u8; 32][..]));
        }
    }

    #[test]
    fn malformed_descriptors_are_errors() {
        let bad = ["not base64!".to_string(), String::new(), b64(&[0; 31]), b64(&[0; 33])];
        for value in &bad {
            let fields: [fn(&mut MediaDescriptorIn) -> &mut String; 3] = [
                |d| &mut d.media_key,
                |d| &mut d.file_sha256,
                |d| &mut d.file_enc_sha256,
            ];
            for field in fields {
                let mut d = descriptor();
                *field(&mut d) = value.clone();
                assert!(download_params(&d).is_err(), "accepted {value:?}");
            }
        }
    }

    #[test]
    fn media_types_keep_their_key_derivation() {
        assert_eq!(media_type_of("image"), MediaType::Image);
        assert_eq!(media_type_of("video"), MediaType::Video);
        assert_eq!(media_type_of("audio"), MediaType::Audio);
        assert_eq!(media_type_of("document"), MediaType::Document);
        assert_eq!(media_type_of("sticker"), MediaType::Sticker);
        assert_eq!(media_type_of("unknown"), MediaType::Image);
    }

    fn scratch_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("wa-media-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn failed_download_leaves_no_file() {
        let dir = scratch_dir("fail");
        let (tmp, path) = (dir.join("a.part"), dir.join("a.jpg"));
        let result = download_into(&tmp, &path, |mut file| async move {
            std::io::Write::write_all(&mut file, b"partial").unwrap();
            Err::<std::fs::File, _>("hash mismatch")
        })
        .await;
        assert!(result.is_err());
        assert!(!tmp.exists() && !path.exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn finished_download_is_renamed_into_place() {
        let dir = scratch_dir("ok");
        let (tmp, path) = (dir.join("a.part"), dir.join("a.jpg"));
        download_into(&tmp, &path, |mut file| async move {
            std::io::Write::write_all(&mut file, b"whole")?;
            Ok::<_, std::io::Error>(file)
        })
        .await
        .unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"whole");
        assert!(!tmp.exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    fn all_options() -> MediaSendOptionsIn {
        MediaSendOptionsIn {
            caption: Some("cap".into()),
            mimetype: Some("x/y".into()),
            file_name: Some("f.pdf".into()),
            duration_secs: Some(7),
            ptt: Some(true),
            jpeg_thumbnail: None,
            gif_playback: Some(true),
        }
    }

    // `UploadResponse` can't be constructed outside the library, so these check
    // the options handed to its message builders.
    #[test]
    fn image_and_document_options() {
        for name in ["image", "unknown"] {
            let MediaOptions::Image(o) = media_options(name, all_options(), Some(vec![1])) else {
                panic!("{name} is not an image");
            };
            assert_eq!(o.caption.as_deref(), Some("cap"));
            assert_eq!(o.mimetype.as_deref(), Some("x/y"));
            assert_eq!(o.jpeg_thumbnail.unwrap().as_slice(), [1]);
        }
        let MediaOptions::Document(o) = media_options("document", all_options(), Some(vec![1]))
        else {
            panic!("not a document");
        };
        assert_eq!(o.file_name.as_deref(), Some("f.pdf"));
        assert_eq!(o.caption.as_deref(), Some("cap"));
        assert_eq!(o.mimetype.as_deref(), Some("x/y"));
        assert_eq!(o.jpeg_thumbnail.unwrap().as_slice(), [1]);
    }

    // Built by hand with the fields the library's builders copy from an upload.
    #[test]
    fn a_sent_media_message_yields_a_complete_descriptor() {
        use whatsapp_rust::waproto::protobuf::MessageField;

        macro_rules! sent {
            ($field:ident, $proto:ident) => {{
                let mut media = wa::message::$proto::default();
                media.direct_path = Some("/v/t62/x".into());
                media.media_key = Some(vec![1; 32]);
                media.file_sha256 = Some(vec![2; 32]);
                media.file_enc_sha256 = Some(vec![3; 32]);
                media.file_length = Some(9);
                let mut msg = wa::Message::default();
                msg.$field = MessageField::some(media);
                msg
            }};
        }

        for (kind, msg) in [
            ("image", sent!(image_message, ImageMessage)),
            ("video", sent!(video_message, VideoMessage)),
            ("audio", sent!(audio_message, AudioMessage)),
            ("document", sent!(document_message, DocumentMessage)),
        ] {
            let media = media_dto(&msg).expect(kind);
            let d = media.descriptor;
            assert_eq!((media.kind.as_str(), d.media_type.as_str()), (kind, kind));
            assert_eq!(d.direct_path, "/v/t62/x");
            assert_eq!(d.media_key, b64(&[1; 32]));
            assert_eq!(d.file_sha256, b64(&[2; 32]));
            assert_eq!(d.file_enc_sha256, b64(&[3; 32]));
            assert_eq!(d.file_length, 9);
        }
    }

    #[test]
    fn video_and_voice_note_options() {
        let MediaOptions::Video(o) = media_options("video", all_options(), Some(vec![1])) else {
            panic!("not a video");
        };
        assert_eq!(o.caption.as_deref(), Some("cap"));
        assert_eq!(o.duration_seconds, Some(7));
        assert_eq!(o.gif_playback, Some(true));
        assert_eq!(o.jpeg_thumbnail.unwrap().as_slice(), [1]);

        let mut plain = all_options();
        plain.gif_playback = Some(false);
        let MediaOptions::Video(o) = media_options("video", plain, None) else {
            panic!("not a video");
        };
        assert_eq!(o.gif_playback, None);

        let MediaOptions::Audio(o) = media_options("audio", all_options(), None) else {
            panic!("not audio");
        };
        assert_eq!(o.ptt, Some(true));
        assert_eq!(o.duration_seconds, Some(7));
        assert_eq!(o.mimetype.as_deref(), Some("x/y"));
        assert!(o.waveform.is_none());
    }
}
