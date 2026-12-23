//! Turning other files into PDFs with programs already on the computer.
//!
//! Word, Excel and PowerPoint files go to Microsoft Office through COM
//! automation (each program's ExportAsFixedFormat), or to LibreOffice in
//! headless mode when that Office program isn't installed. HEIC photos are
//! decoded by Windows Imaging Component (the HEIF extension).
//!
//! Every conversion runs off the UI thread, in a temporary folder that is
//! removed afterwards, and is stopped after `TIMEOUT`.

use std::path::{Path, PathBuf};
use std::time::Duration;

/// How long one document may take before the converter is stopped.
pub const TIMEOUT: Duration = Duration::from_secs(120);

/// The Office program a file opens in, by extension.
fn office_app(ext: &str) -> Option<App> {
    Some(match ext {
        "doc" | "docx" | "docm" | "dot" | "dotx" | "rtf" | "odt" => App::Word,
        "xls" | "xlsx" | "xlsm" | "xlsb" | "ods" | "csv" => App::Excel,
        "ppt" | "pptx" | "pptm" | "pps" | "ppsx" | "odp" => App::PowerPoint,
        _ => return None,
    })
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum App {
    Word,
    Excel,
    PowerPoint,
}

impl App {
    pub fn name(self) -> &'static str {
        match self {
            App::Word => "Word",
            App::Excel => "Excel",
            App::PowerPoint => "PowerPoint",
        }
    }
}

/// A folder in the temp directory, deleted (with everything in it) on drop.
struct TempDir(PathBuf);

impl TempDir {
    fn new() -> Result<TempDir, String> {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("folio-convert-{}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&dir).map_err(|e| format!("Could not create a temporary folder: {e}"))?;
        Ok(TempDir(dir))
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        // A converter that was just stopped may hold files open for a moment.
        for _ in 0..20 {
            if std::fs::remove_dir_all(&self.0).is_ok() || !self.0.exists() {
                return;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    }
}

/// A file name that is safe to create: the original name where possible,
/// since Excel and Word can print it in headers and footers.
fn safe_name(name: &str, ext: &str) -> String {
    let stem: String = Path::new(name)
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default()
        .chars()
        .map(|c| if c.is_control() || "<>:\"/\\|?*".contains(c) { '_' } else { c })
        .collect();
    let stem = stem.trim().trim_end_matches('.');
    let stem = if stem.is_empty() { "document" } else { stem };
    let stem: String = stem.chars().take(80).collect();
    format!("{stem}.{ext}")
}

/// Converts a Word, Excel or PowerPoint file (its name and bytes) to PDF bytes.
pub fn office(name: &str, data: &[u8]) -> Result<Vec<u8>, String> {
    let ext = Path::new(name).extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    let app = office_app(&ext).ok_or_else(|| format!("{name} is not a Word, Excel or PowerPoint file"))?;
    let tmp = TempDir::new()?;
    let input = tmp.0.join(safe_name(name, &ext));
    let output = tmp.0.join("out").join(safe_name(name, "pdf"));
    std::fs::create_dir_all(output.parent().unwrap()).map_err(|e| e.to_string())?;
    std::fs::write(&input, data).map_err(|e| format!("Could not write a temporary copy: {e}"))?;

    let status = imp::status();
    let ms = match app {
        App::Word => status.word,
        App::Excel => status.excel,
        App::PowerPoint => status.powerpoint,
    };
    if ms {
        imp::office(app, &input, &output)?;
    } else if let Some(soffice) = status.libreoffice {
        imp::libreoffice(&soffice, &input, &output, &tmp.0.join("profile"))?;
    } else {
        return Err(format!(
            "Neither Microsoft {} nor LibreOffice is installed, so this file can't be converted. Save it as PDF from the program that made it.",
            app.name()
        ));
    }
    let pdf = std::fs::read(&output).map_err(|_| format!("{} didn't produce a PDF", if ms { app.name() } else { "LibreOffice" }))?;
    if !pdf.starts_with(b"%PDF") {
        return Err("The converter produced something that isn't a PDF".into());
    }
    Ok(pdf)
}

/// Which converters are installed.
pub struct Status {
    pub word: bool,
    pub excel: bool,
    pub powerpoint: bool,
    pub libreoffice: Option<PathBuf>,
}

pub fn status() -> Status {
    imp::status()
}

/// Decodes an image (HEIC, or anything else Windows can read) to RGBA:
/// width, height and EXIF-style orientation as little-endian u32s, then the pixels.
pub fn decode_image(ext: &str, data: &[u8]) -> Result<Vec<u8>, String> {
    let ext: String = ext.chars().filter(|c| c.is_ascii_alphanumeric()).take(8).collect();
    let tmp = TempDir::new()?;
    let path = tmp.0.join(format!("image.{}", if ext.is_empty() { "bin" } else { &ext }));
    std::fs::write(&path, data).map_err(|e| format!("Could not write a temporary copy: {e}"))?;
    let (w, h, orientation, pixels) = imp::decode_image(&path)?;
    let mut out = Vec::with_capacity(12 + pixels.len());
    out.extend_from_slice(&w.to_le_bytes());
    out.extend_from_slice(&h.to_le_bytes());
    out.extend_from_slice(&orientation.to_le_bytes());
    out.extend_from_slice(&pixels);
    Ok(out)
}

#[cfg(windows)]
mod imp {
    use super::{App, Status, TIMEOUT};
    use crate::mail::{reg_string, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;
    use std::os::windows::process::CommandExt;
    use std::path::{Path, PathBuf};
    use std::process::Command;
    use std::ptr::{null, null_mut};
    use std::sync::mpsc;
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    const HKEY_CLASSES_ROOT: isize = 0x8000_0000u32 as i32 as isize;

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /* -------------------------------------------------------------- */
    /* Finding the converters                                          */
    /* -------------------------------------------------------------- */

    /// An Office program counts as installed when its automation class is
    /// registered and the program it points at exists.
    fn office_installed(prog_id: &str) -> bool {
        let Some(clsid) = reg_string(HKEY_CLASSES_ROOT, &format!(r"{prog_id}\CLSID"), None) else {
            return false;
        };
        let Some(server) = reg_string(HKEY_CLASSES_ROOT, &format!(r"CLSID\{clsid}\LocalServer32"), None) else {
            return false;
        };
        let exe = if let Some(rest) = server.strip_prefix('"') {
            rest.split('"').next().unwrap_or_default().to_string()
        } else {
            let lower = server.to_lowercase();
            match lower.find(".exe") {
                Some(i) => server[..i + 4].to_string(),
                None => return true,
            }
        };
        Path::new(&exe).is_file()
    }

    fn find_libreoffice() -> Option<PathBuf> {
        let keys = [
            (HKEY_LOCAL_MACHINE, r"SOFTWARE\LibreOffice\UNO\InstallPath"),
            (HKEY_LOCAL_MACHINE, r"SOFTWARE\WOW6432Node\LibreOffice\UNO\InstallPath"),
            (HKEY_CURRENT_USER, r"SOFTWARE\LibreOffice\UNO\InstallPath"),
        ];
        let from_registry = keys.iter().filter_map(|(root, key)| reg_string(*root, key, None)).map(|dir| Path::new(&dir).join("soffice.exe"));
        let known = ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"]
            .iter()
            .filter_map(|v| std::env::var_os(v))
            .map(|dir| Path::new(&dir).join(r"LibreOffice\program\soffice.exe"));
        from_registry.chain(known).find(|p| p.is_file())
    }

    pub fn status() -> Status {
        Status {
            word: office_installed("Word.Application"),
            excel: office_installed("Excel.Application"),
            powerpoint: office_installed("PowerPoint.Application"),
            libreoffice: find_libreoffice(),
        }
    }

    /* -------------------------------------------------------------- */
    /* Processes                                                       */
    /* -------------------------------------------------------------- */

    #[repr(C)]
    struct ProcessEntry {
        size: u32,
        usage: u32,
        pid: u32,
        heap: usize,
        module: u32,
        threads: u32,
        parent: u32,
        priority: i32,
        flags: u32,
        exe: [u16; 260],
    }

    #[repr(C)]
    #[derive(Default)]
    struct BasicLimits {
        per_process_time: i64,
        per_job_time: i64,
        flags: u32,
        min_ws: usize,
        max_ws: usize,
        active_processes: u32,
        affinity: usize,
        priority: u32,
        scheduling: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct ExtendedLimits {
        basic: BasicLimits,
        io: [u64; 6],
        process_memory: usize,
        job_memory: usize,
        peak_process_memory: usize,
        peak_job_memory: usize,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateToolhelp32Snapshot(flags: u32, pid: u32) -> *mut c_void;
        fn Process32FirstW(snapshot: *mut c_void, entry: *mut ProcessEntry) -> i32;
        fn Process32NextW(snapshot: *mut c_void, entry: *mut ProcessEntry) -> i32;
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
        fn TerminateProcess(process: *mut c_void, code: u32) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
        fn CreateJobObjectW(attrs: *mut c_void, name: *const u16) -> *mut c_void;
        fn SetInformationJobObject(job: *mut c_void, class: u32, info: *const c_void, len: u32) -> i32;
        fn AssignProcessToJobObject(job: *mut c_void, process: *mut c_void) -> i32;
        fn TerminateJobObject(job: *mut c_void, code: u32) -> i32;
    }

    const TH32CS_SNAPPROCESS: u32 = 0x2;
    const PROCESS_TERMINATE: u32 = 0x1;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x2000;
    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION: u32 = 9;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    /// Process ids of running programs with this file name.
    fn pids(exe: &str) -> Vec<u32> {
        let mut out = Vec::new();
        // SAFETY: plain Win32 calls; `entry` is sized as the API requires.
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snap.is_null() || snap as isize == -1 {
                return out;
            }
            let mut entry: ProcessEntry = std::mem::zeroed();
            entry.size = std::mem::size_of::<ProcessEntry>() as u32;
            let mut ok = Process32FirstW(snap, &mut entry);
            while ok != 0 {
                let len = entry.exe.iter().position(|&c| c == 0).unwrap_or(entry.exe.len());
                if String::from_utf16_lossy(&entry.exe[..len]).eq_ignore_ascii_case(exe) {
                    out.push(entry.pid);
                }
                ok = Process32NextW(snap, &mut entry);
            }
            CloseHandle(snap);
        }
        out
    }

    fn kill(pid: u32) {
        // SAFETY: plain Win32 calls on a handle we own.
        unsafe {
            let h = OpenProcess(PROCESS_TERMINATE, 0, pid);
            if !h.is_null() {
                TerminateProcess(h, 1);
                CloseHandle(h);
            }
        }
    }

    /// A job object that ends every process in it when it closes.
    struct Job(*mut c_void);

    impl Job {
        fn new() -> Option<Job> {
            // SAFETY: plain Win32 calls; `limits` outlives the call.
            unsafe {
                let job = CreateJobObjectW(null_mut(), null());
                if job.is_null() {
                    return None;
                }
                let mut limits = ExtendedLimits::default();
                limits.basic.flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                SetInformationJobObject(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, (&limits as *const ExtendedLimits).cast(), std::mem::size_of::<ExtendedLimits>() as u32);
                Some(Job(job))
            }
        }
        fn add(&self, child: &std::process::Child) {
            // SAFETY: the child's handle is valid while `child` lives.
            unsafe { AssignProcessToJobObject(self.0, child.as_raw_handle()) };
        }
        fn terminate(&self) {
            // SAFETY: a job handle we own.
            unsafe { TerminateJobObject(self.0, 1) };
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            // SAFETY: closing a handle we own; this also ends what's left in the job.
            unsafe { CloseHandle(self.0) };
        }
    }

    /* -------------------------------------------------------------- */
    /* LibreOffice                                                     */
    /* -------------------------------------------------------------- */

    /// A file:// URL for LibreOffice's -env:UserInstallation.
    fn file_url(path: &Path) -> String {
        let mut url = String::from("file:///");
        for b in path.to_string_lossy().replace('\\', "/").bytes() {
            if b.is_ascii_alphanumeric() || b"/:._-".contains(&b) {
                url.push(b as char);
            } else {
                url.push_str(&format!("%{b:02X}"));
            }
        }
        url
    }

    pub fn libreoffice(soffice: &Path, input: &Path, output: &Path, profile: &Path) -> Result<(), String> {
        let outdir = output.parent().unwrap();
        // Its own profile, so a LibreOffice window the user has open doesn't swallow the request.
        let mut child = Command::new(soffice)
            .args(["--headless", "--invisible", "--nologo", "--norestore", "--nolockcheck", "--nodefault", "--nofirststartwizard"])
            .arg(format!("-env:UserInstallation={}", file_url(profile)))
            .args(["--convert-to", "pdf", "--outdir"])
            .arg(outdir)
            .arg(input)
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("Could not start LibreOffice: {e}"))?;
        let job = Job::new();
        if let Some(job) = &job {
            job.add(&child);
        }
        let start = Instant::now();
        loop {
            match child.try_wait() {
                Ok(Some(_)) => break,
                Ok(None) if start.elapsed() > TIMEOUT => {
                    if let Some(job) = &job {
                        job.terminate();
                    }
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("LibreOffice took longer than {} seconds and was stopped", TIMEOUT.as_secs()));
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(200)),
                Err(e) => return Err(e.to_string()),
            }
        }
        if !output.is_file() {
            return Err("LibreOffice couldn't convert the file (is it password-protected or damaged?)".into());
        }
        Ok(())
    }

    /* -------------------------------------------------------------- */
    /* COM automation                                                  */
    /* -------------------------------------------------------------- */

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Guid(u32, u16, u16, [u8; 8]);

    const IID_NULL: Guid = Guid(0, 0, 0, [0; 8]);
    const IID_IDISPATCH: Guid = Guid(0x0002_0400, 0, 0, [0xc0, 0, 0, 0, 0, 0, 0, 0x46]);

    /// VARIANT (and PROPVARIANT): a type tag, padding, then 16 bytes of value on 64-bit.
    #[repr(C)]
    struct Variant {
        vt: u16,
        r1: u16,
        r2: u16,
        r3: u16,
        val: [usize; 2],
    }

    const VT_I2: u16 = 2;
    const VT_I4: u16 = 3;
    const VT_BSTR: u16 = 8;
    const VT_DISPATCH: u16 = 9;
    const VT_BOOL: u16 = 11;
    const VT_UI2: u16 = 18;

    #[repr(C)]
    struct DispParams {
        args: *mut Variant,
        named: *mut i32,
        n_args: u32,
        n_named: u32,
    }

    #[repr(C)]
    struct ExcepInfo {
        code: u16,
        reserved: u16,
        source: *mut u16,
        description: *mut u16,
        help_file: *mut u16,
        help_context: u32,
        reserved2: *mut c_void,
        deferred: *mut c_void,
        scode: i32,
    }

    #[link(name = "ole32")]
    unsafe extern "system" {
        fn CoInitializeEx(reserved: *mut c_void, coinit: u32) -> i32;
        fn CoUninitialize();
        fn CLSIDFromProgID(prog_id: *const u16, clsid: *mut Guid) -> i32;
        fn CoCreateInstance(clsid: *const Guid, outer: *mut c_void, ctx: u32, iid: *const Guid, out: *mut *mut c_void) -> i32;
        fn PropVariantClear(v: *mut Variant) -> i32;
    }

    #[link(name = "oleaut32")]
    unsafe extern "system" {
        fn SysAllocString(s: *const u16) -> *mut u16;
        fn SysFreeString(s: *mut u16);
        fn SysStringLen(s: *const u16) -> u32;
        fn VariantClear(v: *mut Variant) -> i32;
    }

    const COINIT_APARTMENTTHREADED: u32 = 0x2;
    const COINIT_DISABLE_OLE1DDE: u32 = 0x4;
    const CLSCTX_INPROC_SERVER: u32 = 0x1;
    const CLSCTX_LOCAL_SERVER: u32 = 0x4;
    const LOCALE_USER_DEFAULT: u32 = 0x400;
    const DISPATCH_METHOD: u16 = 1;
    const DISPATCH_PROPERTYGET: u16 = 2;
    const DISPATCH_PROPERTYPUT: u16 = 4;
    const DISPID_PROPERTYPUT: i32 = -3;

    /// COM on this thread for as long as the value lives.
    struct Apartment(bool);

    impl Apartment {
        fn enter(flags: u32) -> Apartment {
            // SAFETY: balanced by CoUninitialize in drop when it succeeded (S_OK or S_FALSE).
            Apartment(unsafe { CoInitializeEx(null_mut(), flags) } >= 0)
        }
    }

    impl Drop for Apartment {
        fn drop(&mut self) {
            if self.0 {
                // SAFETY: matches a successful CoInitializeEx on this thread.
                unsafe { CoUninitialize() };
            }
        }
    }

    /// Calls the vtable entry `index` of a COM interface pointer.
    macro_rules! vcall {
        ($obj:expr, $index:expr, fn($($t:ty),*) $(-> $r:ty)?; $($arg:expr),*) => {{
            let obj = $obj;
            let vtbl = *(obj as *const *const usize);
            let f: unsafe extern "system" fn(*mut c_void $(, $t)*) $(-> $r)? = std::mem::transmute(*vtbl.add($index));
            f(obj $(, $arg)*)
        }};
    }

    /// An owned COM interface pointer, released on drop.
    struct Com(*mut c_void);

    impl Drop for Com {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: IUnknown::Release on a pointer we own.
                unsafe { vcall!(self.0, 2, fn() -> u32;) };
            }
        }
    }

    enum Arg<'a> {
        Str(&'a str),
        Int(i32),
        Bool(bool),
    }

    impl Variant {
        fn empty() -> Variant {
            Variant { vt: 0, r1: 0, r2: 0, r3: 0, val: [0, 0] }
        }
        fn from(arg: &Arg) -> Variant {
            let mut v = Variant::empty();
            match arg {
                Arg::Str(s) => {
                    v.vt = VT_BSTR;
                    // SAFETY: SysAllocString copies the NUL-terminated string; VariantClear frees it.
                    v.val[0] = unsafe { SysAllocString(wide(s).as_ptr()) } as usize;
                }
                Arg::Int(n) => {
                    v.vt = VT_I4;
                    v.val[0] = *n as u32 as usize;
                }
                Arg::Bool(b) => {
                    v.vt = VT_BOOL;
                    v.val[0] = if *b { 0xffff } else { 0 };
                }
            }
            v
        }
        fn object(mut self) -> Result<Com, String> {
            if self.vt != VT_DISPATCH || self.val[0] == 0 {
                return Err("expected an object".into());
            }
            let p = self.val[0] as *mut c_void;
            // The pointer now belongs to the Com value.
            self.vt = 0;
            Ok(Com(p))
        }
        fn int(&self) -> Option<i32> {
            match self.vt {
                VT_I4 => Some(self.val[0] as u32 as i32),
                VT_I2 | VT_UI2 => Some(self.val[0] as u16 as i16 as i32),
                _ => None,
            }
        }
    }

    impl Drop for Variant {
        fn drop(&mut self) {
            // SAFETY: frees whatever the variant owns (strings, object references).
            unsafe { VariantClear(self) };
        }
    }

    fn bstr(p: *mut u16) -> String {
        if p.is_null() {
            return String::new();
        }
        // SAFETY: a BSTR from the server; freed right after reading.
        unsafe {
            let s = String::from_utf16_lossy(std::slice::from_raw_parts(p, SysStringLen(p) as usize));
            SysFreeString(p);
            s
        }
    }

    impl Com {
        fn create(prog_id: &str) -> Result<Com, String> {
            let mut clsid = IID_NULL;
            let mut p = null_mut();
            // SAFETY: plain COM calls with valid out pointers.
            unsafe {
                if CLSIDFromProgID(wide(prog_id).as_ptr(), &mut clsid) < 0 {
                    return Err(format!("{prog_id} is not registered"));
                }
                let hr = CoCreateInstance(&clsid, null_mut(), CLSCTX_LOCAL_SERVER, &IID_IDISPATCH, &mut p);
                if hr < 0 || p.is_null() {
                    return Err(format!("Could not start {prog_id} (error {hr:#010x})"));
                }
            }
            Ok(Com(p))
        }

        fn ids(&self, names: &[&str]) -> Result<Vec<i32>, String> {
            let wides: Vec<Vec<u16>> = names.iter().map(|n| wide(n)).collect();
            let ptrs: Vec<*const u16> = wides.iter().map(|w| w.as_ptr()).collect();
            let mut ids = vec![0i32; names.len()];
            // SAFETY: IDispatch::GetIDsOfNames with arrays of the stated length.
            let hr = unsafe { vcall!(self.0, 5, fn(*const Guid, *const *const u16, u32, u32, *mut i32) -> i32; &IID_NULL, ptrs.as_ptr(), names.len() as u32, LOCALE_USER_DEFAULT, ids.as_mut_ptr()) };
            if hr < 0 {
                return Err(format!("{} is not available (error {hr:#010x})", names.join(", ")));
            }
            Ok(ids)
        }

        fn invoke(&self, name: &str, flags: u16, id: i32, mut args: Vec<Variant>, mut named: Vec<i32>) -> Result<Variant, String> {
            let mut params = DispParams {
                args: if args.is_empty() { null_mut() } else { args.as_mut_ptr() },
                named: if named.is_empty() { null_mut() } else { named.as_mut_ptr() },
                n_args: args.len() as u32,
                n_named: named.len() as u32,
            };
            let mut result = Variant::empty();
            // SAFETY: zeroed EXCEPINFO is the documented initial state.
            let mut excep: ExcepInfo = unsafe { std::mem::zeroed() };
            let mut arg_err = 0u32;
            let result_ptr: *mut Variant = if flags == DISPATCH_PROPERTYPUT { null_mut() } else { &mut result };
            // SAFETY: IDispatch::Invoke; every pointer outlives the call.
            let hr = unsafe {
                vcall!(self.0, 6, fn(i32, *const Guid, u32, u16, *mut DispParams, *mut Variant, *mut ExcepInfo, *mut u32) -> i32;
                    id, &IID_NULL, LOCALE_USER_DEFAULT, flags, &mut params, result_ptr, &mut excep, &mut arg_err)
            };
            let source = bstr(excep.source);
            let description = bstr(excep.description);
            let _ = bstr(excep.help_file);
            drop(args);
            if hr < 0 {
                let code = if excep.scode != 0 { excep.scode } else { hr };
                return Err(if description.is_empty() {
                    format!("{name} failed (error {code:#010x}{})", if source.is_empty() { String::new() } else { format!(", {source}") })
                } else {
                    description.trim().to_string()
                });
            }
            Ok(result)
        }

        /// Calls a method (or reads a property) with named arguments.
        fn call(&self, name: &str, args: &[(&str, Arg)]) -> Result<Variant, String> {
            let mut names = vec![name];
            names.extend(args.iter().map(|(n, _)| *n));
            let ids = self.ids(&names)?;
            let vars = args.iter().map(|(_, a)| Variant::from(a)).collect();
            self.invoke(name, DISPATCH_METHOD | DISPATCH_PROPERTYGET, ids[0], vars, ids[1..].to_vec())
        }

        fn get(&self, name: &str) -> Result<Com, String> {
            let id = self.ids(&[name])?[0];
            self.invoke(name, DISPATCH_PROPERTYGET, id, Vec::new(), Vec::new())?.object()
        }

        fn put(&self, name: &str, value: Arg) -> Result<(), String> {
            let id = self.ids(&[name])?[0];
            self.invoke(name, DISPATCH_PROPERTYPUT, id, vec![Variant::from(&value)], vec![DISPID_PROPERTYPUT]).map(|_| ())
        }
    }

    /// Given to Office as the password, so a protected file fails instead of asking.
    const NO_PASSWORD: &str = "folio-no-password";

    fn exe_of(app: App) -> &'static str {
        match app {
            App::Word => "WINWORD.EXE",
            App::Excel => "EXCEL.EXE",
            App::PowerPoint => "POWERPNT.EXE",
        }
    }

    /// Converts in a thread of its own; if Office hangs (a dialog nobody can
    /// see, a huge file), the instance Folio started is ended after TIMEOUT.
    pub fn office(app: App, input: &Path, output: &Path) -> Result<(), String> {
        let started: Arc<Mutex<Vec<u32>>> = Arc::default();
        let (tx, rx) = mpsc::channel();
        {
            let started = started.clone();
            let input = input.to_string_lossy().into_owned();
            let output = output.to_string_lossy().into_owned();
            std::thread::spawn(move || {
                let _com = Apartment::enter(COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
                let _ = tx.send(automate(app, &input, &output, &started));
            });
        }
        match rx.recv_timeout(TIMEOUT) {
            Ok(result) => {
                reap(app, &started);
                result.map_err(|e| friendly(app, &e))
            }
            Err(_) => {
                for pid in started.lock().map(|p| p.clone()).unwrap_or_default() {
                    kill(pid);
                }
                // Let the worker notice that its Office instance is gone.
                let _ = rx.recv_timeout(Duration::from_secs(10));
                Err(format!("{} took longer than {} seconds and was stopped", app.name(), TIMEOUT.as_secs()))
            }
        }
    }

    /// Office sometimes stays running for a while after Quit (a hidden prompt,
    /// a slow add-in). An instance Folio started and asked to quit is ended
    /// after a grace period so it doesn't linger in the background.
    fn reap(app: App, started: &Mutex<Vec<u32>>) {
        let mine = started.lock().map(|p| p.clone()).unwrap_or_default();
        if mine.is_empty() {
            return;
        }
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let running: Vec<u32> = pids(exe_of(app)).into_iter().filter(|p| mine.contains(p)).collect();
            if running.is_empty() {
                return;
            }
            if Instant::now() > deadline {
                running.into_iter().for_each(kill);
                return;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    }

    fn friendly(app: App, error: &str) -> String {
        let lower = error.to_lowercase();
        if lower.contains("password") {
            format!("The file is password-protected. Open it in {} and save it as PDF from there.", app.name())
        } else {
            format!("{} couldn't convert the file: {error}", app.name())
        }
    }

    fn automate(app: App, input: &str, output: &str, started: &Mutex<Vec<u32>>) -> Result<(), String> {
        let exe = exe_of(app);
        let before = pids(exe);
        let prog_id = format!("{}.Application", app.name());
        let office = Com::create(&prog_id)?;
        let mine: Vec<u32> = pids(exe).into_iter().filter(|p| !before.contains(p)).collect();
        // PowerPoint runs once per user, so it may be the copy the user has open.
        let ours = !mine.is_empty();
        if let Ok(mut s) = started.lock() {
            *s = mine;
        }
        // Macros stay off in files opened for conversion.
        let _ = office.put("AutomationSecurity", Arg::Int(3));
        let result = match app {
            App::Word => word(&office, input, output),
            App::Excel => excel(&office, input, output),
            App::PowerPoint => powerpoint(&office, input, output),
        };
        let quit = match app {
            App::PowerPoint => ours && office.get("Presentations").and_then(|p| p.call("Count", &[])).ok().and_then(|c| c.int()) == Some(0),
            _ => true,
        };
        if quit {
            let _ = match app {
                App::Word => office.call("Quit", &[("SaveChanges", Arg::Int(0))]),
                _ => office.call("Quit", &[]),
            };
        } else if let Ok(mut s) = started.lock() {
            // Still in use (the user opened something meanwhile): never end it.
            s.clear();
        }
        result
    }

    fn word(word: &Com, input: &str, output: &str) -> Result<(), String> {
        let _ = word.put("Visible", Arg::Bool(false));
        let _ = word.put("DisplayAlerts", Arg::Int(0));
        let doc = word
            .get("Documents")?
            .call(
                "Open",
                &[
                    ("FileName", Arg::Str(input)),
                    ("ConfirmConversions", Arg::Bool(false)),
                    ("ReadOnly", Arg::Bool(true)),
                    ("AddToRecentFiles", Arg::Bool(false)),
                    ("PasswordDocument", Arg::Str(NO_PASSWORD)),
                    ("Visible", Arg::Bool(false)),
                    ("NoEncodingDialog", Arg::Bool(true)),
                ],
            )?
            .object()?;
        let result = doc.call(
            "ExportAsFixedFormat",
            &[
                ("OutputFileName", Arg::Str(output)),
                ("ExportFormat", Arg::Int(17)), // wdExportFormatPDF
                ("OpenAfterExport", Arg::Bool(false)),
                ("OptimizeFor", Arg::Int(0)), // wdExportOptimizeForPrint
                ("IncludeDocProps", Arg::Bool(true)),
                ("CreateBookmarks", Arg::Int(1)), // wdExportCreateHeadingBookmarks
                ("DocStructureTags", Arg::Bool(true)),
            ],
        );
        let _ = doc.call("Close", &[("SaveChanges", Arg::Int(0))]);
        result.map(|_| ())
    }

    fn excel(excel: &Com, input: &str, output: &str) -> Result<(), String> {
        let _ = excel.put("Visible", Arg::Bool(false));
        let _ = excel.put("DisplayAlerts", Arg::Bool(false));
        let _ = excel.put("AskToUpdateLinks", Arg::Bool(false));
        let book = excel
            .get("Workbooks")?
            .call(
                "Open",
                &[
                    ("Filename", Arg::Str(input)),
                    ("UpdateLinks", Arg::Int(0)),
                    ("ReadOnly", Arg::Bool(true)),
                    ("Password", Arg::Str(NO_PASSWORD)),
                    ("IgnoreReadOnlyRecommended", Arg::Bool(true)),
                    ("Notify", Arg::Bool(false)),
                    ("AddToMru", Arg::Bool(false)),
                ],
            )?
            .object()?;
        let result = book.call(
            "ExportAsFixedFormat",
            &[
                ("Type", Arg::Int(0)), // xlTypePDF
                ("Filename", Arg::Str(output)),
                ("Quality", Arg::Int(0)), // xlQualityStandard
                ("IncludeDocProperties", Arg::Bool(true)),
                ("IgnorePrintAreas", Arg::Bool(false)),
                ("OpenAfterPublish", Arg::Bool(false)),
            ],
        );
        let _ = book.call("Close", &[("SaveChanges", Arg::Bool(false))]);
        result.map(|_| ()).map_err(|e| if e.contains("0x800a03ec") { "the workbook has nothing to print".into() } else { e })
    }

    fn powerpoint(ppt: &Com, input: &str, output: &str) -> Result<(), String> {
        let _ = ppt.put("DisplayAlerts", Arg::Int(1)); // ppAlertsNone
        // "file::password::" opens a protected file with that password, or fails instead of asking.
        let name = format!("{input}::{NO_PASSWORD}::");
        let pres = ppt
            .get("Presentations")?
            .call(
                "Open",
                &[
                    ("FileName", Arg::Str(&name)),
                    ("ReadOnly", Arg::Int(-1)),  // msoTrue
                    ("Untitled", Arg::Int(0)),   // msoFalse
                    ("WithWindow", Arg::Int(0)), // no window
                ],
            )?
            .object()?;
        let result = pres
            .call(
                "ExportAsFixedFormat",
                &[
                    ("Path", Arg::Str(output)),
                    ("FixedFormatType", Arg::Int(2)), // ppFixedFormatTypePDF
                    ("Intent", Arg::Int(2)),          // ppFixedFormatIntentPrint
                    ("IncludeDocProperties", Arg::Bool(true)),
                ],
            )
            // Late-bound ExportAsFixedFormat is picky in some versions; SaveAs PDF is the same export.
            .or_else(|_| pres.call("SaveAs", &[("FileName", Arg::Str(output)), ("FileFormat", Arg::Int(32))]));
        let _ = pres.call("Close", &[]);
        result.map(|_| ())
    }

    /* -------------------------------------------------------------- */
    /* Windows Imaging Component                                       */
    /* -------------------------------------------------------------- */

    const CLSID_WIC_FACTORY: Guid = Guid(0xcaca_f262, 0x9370, 0x4615, [0xa1, 0x3b, 0x9f, 0x55, 0x39, 0xda, 0x4c, 0x0a]);
    const IID_WIC_FACTORY: Guid = Guid(0xec5e_c8a9, 0xc395, 0x4314, [0x9c, 0x77, 0x54, 0xd7, 0xa9, 0x35, 0xff, 0x70]);
    const PIXEL_RGBA32: Guid = Guid(0xf5c7_ad2d, 0x6a8d, 0x43dd, [0xa7, 0xa8, 0xa2, 0x99, 0x35, 0x26, 0x1a, 0xe9]);
    const GENERIC_READ: u32 = 0x8000_0000;
    const MAX_PIXELS: u64 = 120_000_000;

    fn check(hr: i32, what: &str) -> Result<(), String> {
        if hr < 0 {
            Err(format!("{what} failed (error {:#010X})", hr as u32))
        } else {
            Ok(())
        }
    }

    /// Width, height, EXIF orientation and RGBA pixels of the image's first frame.
    pub fn decode_image(path: &Path) -> Result<(u32, u32, u32, Vec<u8>), String> {
        let path = path.to_path_buf();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let _com = Apartment::enter(COINIT_APARTMENTTHREADED);
            let _ = tx.send(wic_decode(&path));
        });
        rx.recv_timeout(TIMEOUT).map_err(|_| "Decoding the image took too long".to_string())?
    }

    fn wic_decode(path: &Path) -> Result<(u32, u32, u32, Vec<u8>), String> {
        // SAFETY: COM calls through the documented vtable layouts of IWICImagingFactory,
        // IWICBitmapDecoder, IWICBitmapFrameDecode, IWICFormatConverter and
        // IWICMetadataQueryReader; every out pointer is valid and every object is released.
        unsafe {
            let mut p = null_mut();
            check(CoCreateInstance(&CLSID_WIC_FACTORY, null_mut(), CLSCTX_INPROC_SERVER, &IID_WIC_FACTORY, &mut p), "Starting Windows Imaging")?;
            let factory = Com(p);
            let name = wide(&path.to_string_lossy());
            let mut p = null_mut();
            let hr = vcall!(factory.0, 3, fn(*const u16, *const Guid, u32, u32, *mut *mut c_void) -> i32; name.as_ptr(), null(), GENERIC_READ, 0, &mut p);
            if hr < 0 {
                // WINCODEC_ERR_COMPONENTNOTFOUND: no decoder for the format.
                return Err(if hr as u32 == 0x8898_2F50 {
                    "No codec for this image is installed (error 0x88982F50)".into()
                } else {
                    format!("Windows couldn't read the image (error {:#010X})", hr as u32)
                });
            }
            let decoder = Com(p);
            let mut p = null_mut();
            check(vcall!(decoder.0, 13, fn(u32, *mut *mut c_void) -> i32; 0, &mut p), "Reading the image")?;
            let frame = Com(p);
            let (mut w, mut h) = (0u32, 0u32);
            check(vcall!(frame.0, 3, fn(*mut u32, *mut u32) -> i32; &mut w, &mut h), "Reading the image size")?;
            if w == 0 || h == 0 || w as u64 * h as u64 > MAX_PIXELS {
                return Err(format!("The image is too large ({w} x {h})"));
            }

            let mut orientation = 1u32;
            let mut p = null_mut();
            if vcall!(frame.0, 8, fn(*mut *mut c_void) -> i32; &mut p) >= 0 && !p.is_null() {
                let reader = Com(p);
                let mut v = Variant::empty();
                let key = wide("System.Photo.Orientation");
                if vcall!(reader.0, 5, fn(*const u16, *mut Variant) -> i32; key.as_ptr(), &mut v) >= 0 {
                    if let Some(o @ 1..=8) = v.int() {
                        orientation = o as u32;
                    }
                }
                PropVariantClear(&mut v);
                std::mem::forget(v);
            }

            let mut p = null_mut();
            check(vcall!(factory.0, 10, fn(*mut *mut c_void) -> i32; &mut p), "Converting the image")?;
            let converter = Com(p);
            check(
                vcall!(converter.0, 8, fn(*mut c_void, *const Guid, u32, *mut c_void, f64, u32) -> i32; frame.0, &PIXEL_RGBA32, 0, null_mut(), 0.0, 0),
                "Converting the image",
            )?;
            let stride = w * 4;
            let mut pixels = vec![0u8; stride as usize * h as usize];
            check(
                vcall!(converter.0, 7, fn(*const c_void, u32, u32, *mut u8) -> i32; null(), stride, pixels.len() as u32, pixels.as_mut_ptr()),
                "Decoding the image",
            )?;
            Ok((w, h, orientation, pixels))
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::{App, Status};
    use std::path::{Path, PathBuf};

    pub fn status() -> Status {
        let libreoffice = ["/usr/bin/soffice", "/usr/local/bin/soffice", "/Applications/LibreOffice.app/Contents/MacOS/soffice"]
            .iter()
            .map(PathBuf::from)
            .find(|p| p.is_file());
        Status { word: false, excel: false, powerpoint: false, libreoffice }
    }

    pub fn office(_app: App, _input: &Path, _output: &Path) -> Result<(), String> {
        Err("Microsoft Office conversion is only available on Windows".into())
    }

    pub fn libreoffice(soffice: &Path, input: &Path, output: &Path, profile: &Path) -> Result<(), String> {
        use std::time::Instant;
        let mut child = std::process::Command::new(soffice)
            .args(["--headless", "--norestore", "--nolockcheck"])
            .arg(format!("-env:UserInstallation=file://{}", profile.display()))
            .args(["--convert-to", "pdf", "--outdir"])
            .arg(output.parent().unwrap())
            .arg(input)
            .spawn()
            .map_err(|e| format!("Could not start LibreOffice: {e}"))?;
        let start = Instant::now();
        while child.try_wait().map_err(|e| e.to_string())?.is_none() {
            if start.elapsed() > super::TIMEOUT {
                let _ = child.kill();
                return Err("LibreOffice took too long and was stopped".into());
            }
            std::thread::sleep(std::time::Duration::from_millis(200));
        }
        if output.is_file() { Ok(()) } else { Err("LibreOffice couldn't convert the file".into()) }
    }

    pub fn decode_image(_path: &Path) -> Result<(u32, u32, u32, Vec<u8>), String> {
        Err("Decoding this image needs Windows".into())
    }
}
