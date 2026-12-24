use std::ffi::OsString;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_window_state::StateFlags;

mod convert;

/// What a start of Folio asks for: "open", or the action of one of Explorer's
/// right-click entries, and the files it's for.
type Launch = (&'static str, Vec<String>);

/// Reads a command line. Double-clicking a PDF or "Open with Folio" starts the
/// app with the file's path as an argument; the right-click entries that
/// windows/explorer.nsh registers put an option in front of it.
fn launch_of<I: IntoIterator<Item = String>>(args: I) -> Option<Launch> {
    let args: Vec<String> = args.into_iter().skip(1).collect();
    let action = args.iter().find_map(|a| match a.as_str() {
        "--convert" => Some("convert"),
        "--combine" => Some("combine"),
        "--reduce" => Some("reduce"),
        _ => None,
    });
    let files: Vec<String> = args
        .into_iter()
        .filter(|a| !a.starts_with('-') && (action.is_some() || a.to_lowercase().ends_with(".pdf")) && Path::new(a).is_file())
        .collect();
    (!files.is_empty()).then_some((action.unwrap_or("open"), files))
}

/// Starts the window hasn't dealt with yet. Explorer starts Folio once per
/// selected file, and most of those arrive before the first window has loaded.
#[derive(Default)]
struct Launches(Mutex<Vec<Launch>>);

impl Launches {
    fn add(&self, launch: Option<Launch>) {
        self.0.lock().unwrap().extend(launch);
    }
}

/// Hands over what Folio was started with since the last call.
#[tauri::command]
fn take_launches(launches: State<'_, Launches>) -> Vec<Launch> {
    std::mem::take(&mut launches.0.lock().unwrap())
}

/// Reads a file the user chose; returned as raw bytes rather than JSON.
#[tauri::command]
fn read_file(path: String) -> Result<Response, String> {
    std::fs::read(&path)
        .map(Response::new)
        .map_err(|e| format!("Could not read {path}: {e}"))
}

/// Writes raw bytes to the path in the `x-path` header (hex-encoded UTF-8).
/// The data goes to a temporary file first and is then moved into place, so a
/// failed save never leaves a half-written PDF behind.
#[tauri::command]
fn write_file(request: Request<'_>) -> Result<(), String> {
    let InvokeBody::Raw(data) = request.body() else {
        return Err("expected file contents".into());
    };
    let hex = request
        .headers()
        .get("x-path")
        .ok_or("missing path")?
        .to_str()
        .map_err(|e| e.to_string())?;
    let path = PathBuf::from(decode_hex(hex)?);
    let mut tmp: OsString = path.clone().into_os_string();
    tmp.push(".folio-tmp");
    let tmp = PathBuf::from(tmp);
    std::fs::write(&tmp, data).map_err(|e| format!("Could not write {}: {e}", path.display()))?;
    std::fs::rename(&tmp, &path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("Could not save {} (is it open in another program?): {e}", path.display())
    })
}

/// Writes raw bytes to a new file at the path in the `x-path` header (hex),
/// making its folder if needed. Returns false, and writes nothing, if the name
/// is taken: batch results never replace a file.
#[tauri::command]
async fn write_new_file(request: Request<'_>) -> Result<bool, String> {
    let InvokeBody::Raw(data) = request.body() else {
        return Err("expected file contents".into());
    };
    create_new(Path::new(&decode_hex(header(&request, "x-path")?)?), data)
}

fn create_new(path: &Path, data: &[u8]) -> Result<bool, String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    }
    let mut file = match std::fs::File::create_new(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => return Ok(false),
        Err(e) => return Err(format!("{}: {e}", path.display())),
    };
    file.write_all(data).map_err(|e| {
        drop(file);
        let _ = std::fs::remove_file(path);
        format!("{}: {e}", path.display())
    })?;
    Ok(true)
}

/// The files among `paths`, and the files in the folders among them, as
/// `(path, folder below the listed one, size)`. With `subfolders`, folders
/// inside those are read too; links to other folders aren't followed.
#[tauri::command]
async fn list_files(paths: Vec<String>, subfolders: bool) -> Vec<(String, String, u64)> {
    let mut out = Vec::new();
    for p in paths {
        let path = PathBuf::from(&p);
        match std::fs::metadata(&path) {
            Ok(m) if m.is_dir() => walk(&path, "", subfolders, &mut out),
            Ok(m) => out.push((p, String::new(), m.len())),
            Err(_) => {}
        }
    }
    out
}

fn walk(folder: &Path, dir: &str, subfolders: bool, out: &mut Vec<(String, String, u64)>) {
    let Ok(entries) = std::fs::read_dir(folder) else { return };
    for entry in entries.flatten() {
        let (Ok(kind), Ok(name)) = (entry.file_type(), entry.file_name().into_string()) else { continue };
        if kind.is_file() {
            let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
            out.push((entry.path().to_string_lossy().into_owned(), dir.to_string(), size));
        } else if kind.is_dir() && subfolders {
            let below = if dir.is_empty() { name } else { format!("{dir}/{name}") };
            walk(&entry.path(), &below, true, out);
        }
    }
}

/// Which of these files still exist (recent files skip the ones that don't).
#[tauri::command]
fn paths_exist(paths: Vec<String>) -> Vec<bool> {
    paths.iter().map(|p| Path::new(p).is_file()).collect()
}

/// A file of Folio's own (autosaves, the recent files list) inside the app
/// data folder. Names are relative paths of plain segments like
/// `recovery/abc.json`, so nothing outside that folder can be reached.
fn data_path(app: &AppHandle, name: &str) -> Result<PathBuf, String> {
    let plain = |seg: &str| {
        !seg.is_empty() && seg != "." && seg != ".." && seg.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
    };
    if !name.split('/').all(plain) {
        return Err(format!("bad name {name}"));
    }
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(dir.join(name))
}

#[tauri::command]
fn data_read(app: AppHandle, name: String) -> Result<Response, String> {
    let path = data_path(&app, &name)?;
    std::fs::read(&path).map(Response::new).map_err(|e| format!("{name}: {e}"))
}

/// Writes raw bytes to the app data file named in the `x-name` header.
#[tauri::command]
fn data_write(app: AppHandle, request: Request<'_>) -> Result<(), String> {
    let InvokeBody::Raw(data) = request.body() else {
        return Err("expected file contents".into());
    };
    let name = request
        .headers()
        .get("x-name")
        .ok_or("missing name")?
        .to_str()
        .map_err(|e| e.to_string())?;
    let path = data_path(&app, name)?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let mut tmp: OsString = path.clone().into_os_string();
    tmp.push(".tmp");
    let tmp = PathBuf::from(tmp);
    std::fs::write(&tmp, data).map_err(|e| format!("{name}: {e}"))?;
    std::fs::rename(&tmp, &path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("{name}: {e}")
    })
}

#[tauri::command]
fn data_remove(app: AppHandle, name: String) -> Result<(), String> {
    match std::fs::remove_file(data_path(&app, &name)?) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(format!("{name}: {e}")),
        _ => Ok(()),
    }
}

/// File names in an app data folder; empty if it doesn't exist yet.
#[tauri::command]
fn data_list(app: AppHandle, dir: String) -> Result<Vec<String>, String> {
    let Ok(entries) = std::fs::read_dir(data_path(&app, &dir)?) else {
        return Ok(Vec::new());
    };
    Ok(entries
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| !n.ends_with(".tmp"))
        .collect())
}

/// Full path of a file in the app data folder (email attachments are written there first).
#[tauri::command]
fn data_file_path(app: AppHandle, name: String) -> Result<String, String> {
    Ok(data_path(&app, &name)?.to_string_lossy().into_owned())
}

/// The mail program that handles mailto links, and whether Folio can hand it
/// a message with an attachment (Simple MAPI, e.g. classic Outlook or
/// Thunderbird). Returned as `[name, attachments]`.
#[tauri::command]
fn mail_client() -> (String, bool) {
    mail::client()
}

/// Opens a new message in the mail program with the file attached, for the
/// user to review and send. Recipients are `[name, address]` pairs. Resolves
/// to "opened" or "cancelled"; fails when the mail program can't take it.
#[tauri::command]
async fn compose_mail(
    to: Vec<(String, String)>,
    cc: Vec<(String, String)>,
    subject: String,
    body: String,
    attachment: Option<(String, String)>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || mail::compose(&to, &cc, &subject, &body, attachment.as_ref()))
        .await
        .map_err(|e| e.to_string())?
}

/// Which converters for Word, Excel and PowerPoint files are installed.
#[tauri::command]
async fn office_status() -> serde_json::Value {
    let s = tauri::async_runtime::spawn_blocking(convert::status).await;
    match s {
        Ok(s) => serde_json::json!({ "word": s.word, "excel": s.excel, "powerpoint": s.powerpoint, "libreoffice": s.libreoffice.is_some() }),
        Err(_) => serde_json::json!({ "word": false, "excel": false, "powerpoint": false, "libreoffice": false }),
    }
}

/// A header's value, for commands that take raw bytes as their body.
fn header<'a>(request: &'a Request<'_>, name: &str) -> Result<&'a str, String> {
    request
        .headers()
        .get(name)
        .ok_or_else(|| format!("missing {name}"))?
        .to_str()
        .map_err(|e| e.to_string())
}

/// Converts a Word, Excel or PowerPoint file (raw bytes; its name hex-encoded
/// in `x-name`) to PDF with Microsoft Office or LibreOffice. Returns the PDF.
#[tauri::command]
async fn office_convert(request: Request<'_>) -> Result<Response, String> {
    let InvokeBody::Raw(data) = request.body() else {
        return Err("expected file contents".into());
    };
    let name = decode_hex(header(&request, "x-name")?)?;
    let data = data.clone();
    tauri::async_runtime::spawn_blocking(move || convert::office(&name, &data))
        .await
        .map_err(|e| e.to_string())?
        .map(Response::new)
}

/// Decodes an image the web view can't (HEIC) with Windows Imaging Component.
/// Body: the file; `x-ext`: its extension. Returns width, height and
/// orientation (u32 each) followed by RGBA pixels.
#[tauri::command]
async fn decode_image(request: Request<'_>) -> Result<Response, String> {
    let InvokeBody::Raw(data) = request.body() else {
        return Err("expected file contents".into());
    };
    let ext = header(&request, "x-ext")?.to_string();
    let data = data.clone();
    tauri::async_runtime::spawn_blocking(move || convert::decode_image(&ext, &data))
        .await
        .map_err(|e| e.to_string())?
        .map(Response::new)
}

#[cfg(windows)]
mod mail {
    use std::ffi::c_void;
    use std::ptr::{null, null_mut};

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    #[link(name = "advapi32")]
    unsafe extern "system" {
        fn RegGetValueW(key: isize, sub_key: *const u16, value: *const u16, flags: u32, kind: *mut u32, data: *mut c_void, len: *mut u32) -> i32;
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn LoadLibraryW(name: *const u16) -> *mut c_void;
        fn GetProcAddress(module: *mut c_void, name: *const u8) -> *mut c_void;
    }

    pub(crate) const HKEY_CURRENT_USER: isize = 0x8000_0001u32 as i32 as isize;
    pub(crate) const HKEY_LOCAL_MACHINE: isize = 0x8000_0002u32 as i32 as isize;
    const RRF_RT_REG_SZ: u32 = 0x2;

    pub(crate) fn reg_string(root: isize, key: &str, value: Option<&str>) -> Option<String> {
        let key = wide(key);
        let value = value.map(wide);
        let value_ptr = value.as_ref().map_or(null(), |v| v.as_ptr());
        let mut buf = vec![0u16; 512];
        let mut len = (buf.len() * 2) as u32;
        // SAFETY: the buffers outlive the call and `len` is the buffer size in bytes.
        let status = unsafe { RegGetValueW(root, key.as_ptr(), value_ptr, RRF_RT_REG_SZ, null_mut(), buf.as_mut_ptr().cast(), &mut len) };
        if status != 0 {
            return None;
        }
        let chars = (len as usize / 2).saturating_sub(1);
        let s = String::from_utf16_lossy(&buf[..chars.min(buf.len())]);
        (!s.is_empty()).then_some(s)
    }

    /// The default Simple MAPI client and whether it is also the program
    /// that handles mailto links (so the message opens where the user reads mail).
    pub fn client() -> (String, bool) {
        let mapi = reg_string(HKEY_CURRENT_USER, r"Software\Clients\Mail", None)
            .or_else(|| reg_string(HKEY_LOCAL_MACHINE, r"SOFTWARE\Clients\Mail", None))
            .unwrap_or_default();
        let prog = reg_string(
            HKEY_CURRENT_USER,
            r"Software\Microsoft\Windows\Shell\Associations\UrlAssociations\mailto\UserChoice",
            Some("ProgId"),
        )
        .unwrap_or_default()
        .to_lowercase();
        let same = !mapi.is_empty()
            && mapi
                .to_lowercase()
                .split_whitespace()
                .filter(|w| w.len() >= 4 && *w != "microsoft" && *w != "mozilla")
                .any(|w| prog.contains(w));
        (if same { mapi } else { String::new() }, same)
    }

    #[repr(C)]
    struct MapiRecipDescW {
        reserved: u32,
        recip_class: u32,
        name: *const u16,
        address: *const u16,
        eid_size: u32,
        entry_id: *mut c_void,
    }

    #[repr(C)]
    struct MapiFileDescW {
        reserved: u32,
        flags: u32,
        position: u32,
        path_name: *const u16,
        file_name: *const u16,
        file_type: *mut c_void,
    }

    #[repr(C)]
    struct MapiMessageW {
        reserved: u32,
        subject: *const u16,
        note_text: *const u16,
        message_type: *const u16,
        date_received: *const u16,
        conversation_id: *const u16,
        flags: u32,
        originator: *mut MapiRecipDescW,
        recip_count: u32,
        recips: *mut MapiRecipDescW,
        file_count: u32,
        files: *mut MapiFileDescW,
    }

    type SendMailW = unsafe extern "system" fn(usize, usize, *mut MapiMessageW, u32, u32) -> u32;

    const MAPI_TO: u32 = 1;
    const MAPI_CC: u32 = 2;
    const MAPI_LOGON_UI: u32 = 0x1;
    const MAPI_DIALOG: u32 = 0x8;
    const MAPI_DIALOG_MODELESS: u32 = 0x4 | MAPI_DIALOG;
    const MAPI_USER_ABORT: u32 = 1;

    pub fn compose(
        to: &[(String, String)],
        cc: &[(String, String)],
        subject: &str,
        body: &str,
        attachment: Option<&(String, String)>,
    ) -> Result<String, String> {
        // SAFETY: plain Win32 calls with NUL-terminated strings.
        let send: SendMailW = unsafe {
            let module = LoadLibraryW(wide("mapi32.dll").as_ptr());
            if module.is_null() {
                return Err("no MAPI".into());
            }
            let f = GetProcAddress(module, b"MAPISendMailW\0".as_ptr());
            if f.is_null() {
                return Err("no MAPISendMailW".into());
            }
            std::mem::transmute::<*mut c_void, SendMailW>(f)
        };
        // Keep every string alive until the call returns.
        let people: Vec<(u32, Vec<u16>, Vec<u16>)> = to
            .iter()
            .map(|r| (MAPI_TO, r))
            .chain(cc.iter().map(|r| (MAPI_CC, r)))
            .map(|(class, (name, addr))| (class, wide(if name.is_empty() { addr } else { name }), wide(&format!("SMTP:{addr}"))))
            .collect();
        let mut recips: Vec<MapiRecipDescW> = people
            .iter()
            .map(|(class, name, addr)| MapiRecipDescW {
                reserved: 0,
                recip_class: *class,
                name: name.as_ptr(),
                address: addr.as_ptr(),
                eid_size: 0,
                entry_id: null_mut(),
            })
            .collect();
        let file = attachment.map(|(path, name)| (wide(path), wide(name)));
        let mut files: Vec<MapiFileDescW> = file
            .iter()
            .map(|(path, name)| MapiFileDescW {
                reserved: 0,
                flags: 0,
                position: u32::MAX,
                path_name: path.as_ptr(),
                file_name: name.as_ptr(),
                file_type: null_mut(),
            })
            .collect();
        let subject = wide(subject);
        // MAPI wants CRLF line breaks.
        let body = wide(&body.replace("\r\n", "\n").replace('\n', "\r\n"));
        let mut msg = MapiMessageW {
            reserved: 0,
            subject: subject.as_ptr(),
            note_text: body.as_ptr(),
            message_type: null(),
            date_received: null(),
            conversation_id: null(),
            flags: 0,
            originator: null_mut(),
            recip_count: recips.len() as u32,
            recips: if recips.is_empty() { null_mut() } else { recips.as_mut_ptr() },
            file_count: files.len() as u32,
            files: if files.is_empty() { null_mut() } else { files.as_mut_ptr() },
        };
        // SAFETY: `msg` and everything it points to live until the call returns.
        let code = unsafe { send(0, 0, &mut msg, MAPI_LOGON_UI | MAPI_DIALOG_MODELESS, 0) };
        match code {
            0 => Ok("opened".into()),
            MAPI_USER_ABORT => Ok("cancelled".into()),
            n => Err(format!("MAPI error {n}")),
        }
    }
}

#[cfg(not(windows))]
mod mail {
    pub fn client() -> (String, bool) {
        (String::new(), false)
    }

    pub fn compose(
        _to: &[(String, String)],
        _cc: &[(String, String)],
        _subject: &str,
        _body: &str,
        _attachment: Option<&(String, String)>,
    ) -> Result<String, String> {
        Err("not supported".into())
    }
}

fn decode_hex(hex: &str) -> Result<String, String> {
    if hex.len() % 2 != 0 {
        return Err("bad path".into());
    }
    let bytes = (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16))
        .collect::<Result<Vec<u8>, _>>()
        .map_err(|_| "bad path".to_string())?;
    String::from_utf8(bytes).map_err(|_| "bad path".into())
}

/// Holds back other starts of Folio until this one can take their files. The
/// single-instance plugin has a moment, between claiming the name and being
/// reachable, in which another start would open a window of its own; Explorer
/// starting Folio for several files at once hits it.
#[cfg(windows)]
mod turn {
    use std::ffi::c_void;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateMutexW(attributes: *const c_void, owner: i32, name: *const u16) -> *mut c_void;
        fn WaitForSingleObject(handle: *mut c_void, ms: u32) -> u32;
        fn ReleaseMutex(handle: *mut c_void) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }

    pub struct Turn(*mut c_void);

    /// Waits for earlier starts, but not forever: a stuck one mustn't block Folio.
    pub fn take(identifier: &str) -> Turn {
        let name: Vec<u16> = format!("{identifier}-starting").encode_utf16().chain(std::iter::once(0)).collect();
        // SAFETY: `name` is NUL-terminated and outlives the call; a null handle is only passed on to calls that reject it.
        unsafe {
            let handle = CreateMutexW(std::ptr::null(), 0, name.as_ptr());
            WaitForSingleObject(handle, 15_000);
            Turn(handle)
        }
    }

    impl Drop for Turn {
        fn drop(&mut self) {
            // SAFETY: the handle came from CreateMutexW; Windows releases it too if the process ends first.
            unsafe {
                ReleaseMutex(self.0);
                CloseHandle(self.0);
            }
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let context = tauri::generate_context!();
    #[cfg(windows)]
    let turn = turn::take(&context.config().identifier);
    let launches = Launches::default();
    launches.add(launch_of(std::env::args()));

    let app = tauri::Builder::default()
        .manage(launches)
        // A second launch (e.g. double-clicking another PDF) hands its files to
        // the window that is already open instead of starting a new instance.
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
            app.state::<Launches>().add(launch_of(argv));
            let _ = app.emit("launch", ());
        }))
        // Reopens the window where it was left: size, position and maximized state.
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_state_flags(StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED | StateFlags::FULLSCREEN)
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        // Signing services whose APIs don't allow calls from a web page (CORS).
        .plugin(tauri_plugin_http::init())
        // Signed updates from GitHub Releases (plugins.updater in tauri.conf.json).
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            take_launches,
            read_file,
            write_file,
            write_new_file,
            list_files,
            paths_exist,
            data_read,
            data_write,
            data_remove,
            data_list,
            data_file_path,
            mail_client,
            compose_mail,
            office_status,
            office_convert,
            decode_image
        ])
        .build(context)
        .expect("error while starting Folio");
    // The single-instance plugin is up now (a second instance has already ended).
    #[cfg(windows)]
    drop(turn);
    app.run(|_, _| {});
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        std::iter::once("folio.exe").chain(list.iter().copied()).map(String::from).collect()
    }

    #[test]
    fn reads_command_lines() {
        let dir = std::env::temp_dir().join(format!("folio-launch-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = |name: &str| {
            let p = dir.join(name);
            std::fs::write(&p, "x").unwrap();
            p.to_string_lossy().into_owned()
        };
        let (pdf, doc) = (file("A report.PDF"), file("letter.docx"));
        assert_eq!(launch_of(args(&[])), None);
        assert_eq!(launch_of(args(&[&pdf])), Some(("open", vec![pdf.clone()])));
        // Only PDFs open by path, and only files that exist.
        assert_eq!(launch_of(args(&[&doc])), None);
        assert_eq!(launch_of(args(&["--convert", &doc])), Some(("convert", vec![doc.clone()])));
        assert_eq!(launch_of(args(&["--combine", &pdf])), Some(("combine", vec![pdf.clone()])));
        assert_eq!(launch_of(args(&["--reduce", "Z:\\gone.pdf"])), None);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn never_writes_over_a_file() {
        let dir = std::env::temp_dir().join(format!("folio-new-{}", std::process::id()));
        let path = dir.join("sub").join("a.pdf");
        assert_eq!(create_new(&path, b"first"), Ok(true));
        assert_eq!(create_new(&path, b"second"), Ok(false));
        assert_eq!(std::fs::read(&path).unwrap(), b"first");

        let mut found = Vec::new();
        walk(&dir, "", false, &mut found);
        assert!(found.is_empty());
        walk(&dir, "", true, &mut found);
        assert_eq!(found, vec![(path.to_string_lossy().into_owned(), "sub".to_string(), 5)]);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
