#![no_std]

extern crate alloc;

use core::alloc::{GlobalAlloc, Layout};
use core::cell::UnsafeCell;
use core::ptr::null_mut;

use lodalite_sql::shell::{self, ShellSession};
use lodalite_sql::{execute_to_json, MAX_JSON_OUT};

// ---- tiny bump allocator (single-threaded wasm) ----
const HEAP_SIZE: usize = 8 * 1024 * 1024; // 8 MiB for shell metadata/strings/scratch
struct BumpAlloc {
    heap: UnsafeCell<[u8; HEAP_SIZE]>,
    pos: UnsafeCell<usize>,
}
unsafe impl Sync for BumpAlloc {}
unsafe impl GlobalAlloc for BumpAlloc {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let pos = *self.pos.get();
        let align = layout.align();
        let start = (pos + (align - 1)) & !(align - 1);
        let end = match start.checked_add(layout.size()) {
            Some(e) => e,
            None => return null_mut(),
        };
        if end > HEAP_SIZE {
            return null_mut();
        }
        *self.pos.get() = end;
        let base = (*self.heap.get()).as_mut_ptr();
        base.add(start)
    }
    unsafe fn dealloc(&self, _ptr: *mut u8, _layout: Layout) {}
}

#[global_allocator]
static ALLOC: BumpAlloc = BumpAlloc {
    heap: UnsafeCell::new([0; HEAP_SIZE]),
    pos: UnsafeCell::new(0),
};

fn heap_reset() {
    unsafe { *ALLOC.pos.get() = 0; }
}

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    loop {}
}

// ---- buffers / state ----
const DB_CAP: usize = 4 * 1024 * 1024;
const INPUT_CAP: usize = 4096;
const OUTPUT_CAP: usize = MAX_JSON_OUT;

static mut DB_BUF: [u8; DB_CAP] = [0; DB_CAP];
static mut INPUT_BUF: [u8; INPUT_CAP] = [0; INPUT_CAP];
static mut OUTPUT_BUF: [u8; OUTPUT_CAP] = [0; OUTPUT_CAP];
static mut DB_LEN: usize = 0;
static mut OUTPUT_LEN: usize = 0;
static mut LAST_ERROR: u32 = 0;

struct State {
    shell: Option<ShellSession>,
    db_loaded: bool,
}
impl State {
    const fn new() -> Self {
        Self { shell: None, db_loaded: false }
    }
}
struct Global(UnsafeCell<State>);
unsafe impl Sync for Global {}
static GLOBAL: Global = Global(UnsafeCell::new(State::new()));
fn state() -> &'static mut State { unsafe { &mut *GLOBAL.0.get() } }

fn set_output(bytes: &[u8]) -> usize {
    let n = bytes.len().min(OUTPUT_CAP);
    unsafe {
        let dst = core::ptr::addr_of_mut!(OUTPUT_BUF) as *mut u8;
        core::ptr::copy_nonoverlapping(bytes.as_ptr(), dst, n);
        OUTPUT_LEN = n;
    }
    n
}

fn set_output_str(s: &str) -> usize { set_output(s.as_bytes()) }

fn err_json(phase: &str, msg: &str, hint: &str) -> usize {
    // minimal manual JSON escape for our messages (ascii)
    use alloc::string::String;
    let mut out = String::new();
    out.push_str("{\"ok\":false,\"phase\":\"");
    out.push_str(phase);
    out.push_str("\",\"error\":\"");
    push_escaped(&mut out, msg);
    out.push_str("\",\"hint\":\"");
    push_escaped(&mut out, hint);
    out.push_str("\"}");
    set_output_str(&out)
}

fn push_escaped(out: &mut alloc::string::String, s: &str) {
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if c.is_control() => {
                use alloc::format;
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
}

// ---- exported ABI ----

#[no_mangle]
pub extern "C" fn lodalite_db_ptr() -> *mut u8 { core::ptr::addr_of_mut!(DB_BUF) as *mut u8 }
#[no_mangle]
pub extern "C" fn lodalite_db_cap() -> usize { DB_CAP }
#[no_mangle]
pub extern "C" fn lodalite_input_ptr() -> *mut u8 { core::ptr::addr_of_mut!(INPUT_BUF) as *mut u8 }
#[no_mangle]
pub extern "C" fn lodalite_input_cap() -> usize { INPUT_CAP }
#[no_mangle]
pub extern "C" fn lodalite_output_ptr() -> *const u8 { core::ptr::addr_of!(OUTPUT_BUF) as *const u8 }
#[no_mangle]
pub extern "C" fn lodalite_output_len() -> usize { unsafe { OUTPUT_LEN } }
#[no_mangle]
pub extern "C" fn lodalite_last_error() -> u32 { unsafe { LAST_ERROR } }

/// Load DB bytes already copied into the DB buffer. Builds shell metadata.
#[no_mangle]
pub extern "C" fn lodalite_load_db(len: usize) -> i32 {
    unsafe { LAST_ERROR = 0; }
    if len == 0 || len > DB_CAP {
        unsafe { LAST_ERROR = 1; }
        err_json("load", "db size is zero or exceeds wasm buffer cap", "use a smaller DB or increase DB_CAP");
        return -1;
    }
    unsafe { DB_LEN = len; }
    let db = unsafe { core::slice::from_raw_parts(core::ptr::addr_of!(DB_BUF) as *const u8, DB_LEN) };

    // Drop old session, reset heap, then rebuild shell state from this DB.
    {
        let st = state();
        st.shell = None;
        st.db_loaded = false;
    }
    heap_reset();
    let meta = shell::load_metadata(db);
    let st = state();
    st.shell = Some(ShellSession::new(meta));
    st.db_loaded = true;
    set_output_str("{\"ok\":true,\"action\":\"load_db\"}");
    0
}

/// Execute command in INPUT_BUF[0..len]. Writes JSON to output buffer.
/// Returns output length on success, negative on error (output still has JSON when possible).
#[no_mangle]
pub extern "C" fn lodalite_exec(len: usize) -> i32 {
    unsafe { LAST_ERROR = 0; }
    let st = state();
    if !st.db_loaded {
        unsafe { LAST_ERROR = 2; }
        err_json("load", "no database loaded", "call lodalite_load_db first");
        return -2;
    }
    if len > INPUT_CAP {
        unsafe { LAST_ERROR = 3; }
        err_json("parse", "command too long", "shorten the command");
        return -3;
    }
    let cmd = unsafe {
        let ptr = core::ptr::addr_of!(INPUT_BUF) as *const u8;
        core::str::from_utf8(core::slice::from_raw_parts(ptr, len)).unwrap_or("")
    };
    let db = unsafe { core::slice::from_raw_parts(core::ptr::addr_of!(DB_BUF) as *const u8, DB_LEN) };
    let out_buf = unsafe { core::slice::from_raw_parts_mut(core::ptr::addr_of_mut!(OUTPUT_BUF) as *mut u8, OUTPUT_CAP) };
    match execute_to_json(db, cmd, out_buf) {
        Ok(n) => {
            let n = n.min(OUTPUT_CAP);
            unsafe { OUTPUT_LEN = n; }
            n as i32
        }
        Err(e) => {
            let phase = e.phase();
            let msg = e.as_str();
            let hint = if phase == "parse" {
                "try: a=hello (engine manual), a=manual (db ABI), a=schema, t=<table>,a=describe"
            } else if phase == "validate" {
                "try: a=schema, t=<table>,a=describe, t=<table>,a=rels, or a=check to plan"
            } else {
                "try: a=check to validate, or a=hello for engine manual"
            };
            let n = err_json(phase, msg, hint);
            unsafe { LAST_ERROR = 4; }
            -(n as i32)
        }
    }
}

// ---- shell state machine ----

fn with_shell<F, R>(f: F) -> Option<R>
where F: FnOnce(&mut ShellSession) -> R {
    let st = state();
    let sh = st.shell.as_mut()?;
    Some(f(sh))
}

#[no_mangle]
pub extern "C" fn lodalite_shell_set_line(len: usize) -> i32 {
    if len > INPUT_CAP { return -1; }
    let line = unsafe {
        let ptr = core::ptr::addr_of!(INPUT_BUF) as *const u8;
        core::str::from_utf8(core::slice::from_raw_parts(ptr, len)).unwrap_or("")
    };
    let ok = with_shell(|sh| { sh.set_line(line); 0i32 });
    ok.unwrap_or(-2)
}

#[no_mangle]
pub extern "C" fn lodalite_shell_insert(ch: u32) -> i32 {
    let c = core::char::from_u32(ch).unwrap_or('\0');
    let ok = with_shell(|sh| { sh.insert_char(c); sh.line.len() as i32 });
    ok.unwrap_or(-2)
}

#[no_mangle]
pub extern "C" fn lodalite_shell_backspace() -> i32 {
    let ok = with_shell(|sh| { sh.backspace(); sh.line.len() as i32 });
    ok.unwrap_or(-2)
}

#[no_mangle]
pub extern "C" fn lodalite_shell_clear() -> i32 {
    let ok = with_shell(|sh| { sh.clear(); 0i32 });
    ok.unwrap_or(-2)
}

/// Complete current line (TAB). Mutates line on unique match.
/// Writes JSON to output: {"replacement":"..."|null,"candidates":[...],"line":"..."}
/// Returns number of candidates.
#[no_mangle]
pub extern "C" fn lodalite_shell_tab() -> i32 {
    let st = state();
    let sh = match st.shell.as_mut() { Some(s) => s, None => {
        err_json("shell", "shell not initialized", "load a DB first");
        return -2;
    }};
    let comp = sh.complete();
    // build JSON output
    use alloc::string::String;
    let mut out = String::new();
    out.push_str("{\"line\":\"");
    push_escaped(&mut out, &sh.line);
    out.push_str("\",\"replacement\":");
    match &comp.replacement {
        Some(r) => { out.push('"'); push_escaped(&mut out, r); out.push('"'); }
        None => out.push_str("null"),
    }
    out.push_str(",\"candidates\":[");
    for (i, c) in comp.candidates.iter().enumerate() {
        if i > 0 { out.push(','); }
        out.push('"');
        push_escaped(&mut out, c);
        out.push('"');
    }
    out.push_str("]}");
    set_output_str(&out);
    comp.candidates.len() as i32
}

/// Copy current line into output buffer and clear it. Returns line length.
#[no_mangle]
pub extern "C" fn lodalite_shell_take_line() -> i32 {
    let st = state();
    let sh = match st.shell.as_mut() { Some(s) => s, None => return -2 };
    let line = sh.take_line();
    set_output_str(&line) as i32
}

/// Copy current line into output buffer (without clearing). Returns length.
#[no_mangle]
pub extern "C" fn lodalite_shell_line() -> i32 {
    let st = state();
    let sh = match st.shell.as_mut() { Some(s) => s, None => return -2 };
    set_output_str(&sh.line) as i32
}

/// Return metadata summary as JSON (tables/actions) for UI.
#[no_mangle]
pub extern "C" fn lodalite_shell_meta() -> i32 {
    let st = state();
    let sh = match st.shell.as_mut() { Some(s) => s, None => {
        err_json("shell", "shell not initialized", "load a DB first");
        return -2;
    }};
    use alloc::string::String;
    let mut out = String::new();
    out.push_str("{\"tables\":[");
    for (i, t) in sh.meta.tables.iter().enumerate() {
        if i > 0 { out.push(','); }
        out.push('"'); push_escaped(&mut out, t); out.push('"');
    }
    out.push_str("],\"actions\":[");
    for (i, a) in sh.meta.actions.iter().enumerate() {
        if i > 0 { out.push(','); }
        out.push('"'); push_escaped(&mut out, a); out.push('"');
    }
    out.push_str("]}");
    set_output_str(&out) as i32
}
