use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::io::{self, BufRead, IsTerminal, Read, Write};
use std::process::{self, Command};

fn main() {
    let mut args = env::args();
    let _prog = args.next();
    let db_path = match args.next() {
        Some(v) => v,
        None => {
            eprintln!("usage: shell <db-path>");
            eprintln!("example: cargo run --quiet --bin shell -- tests/fixtures/happy_v0.db");
            process::exit(2);
        }
    };
    if args.next().is_some() {
        eprintln!("too many arguments");
        process::exit(2);
    }

    let db = match fs::read(&db_path) {
        Ok(b) => b,
        Err(e) => {
            eprintln!("error: failed to read db '{}': {}", db_path, e);
            process::exit(1);
        }
    };

    let meta = load_metadata(&db);

    println!("lodalite-sql shell (db: {})", db_path);
    println!("type 'help' for engine manual, 'quit' to exit, TAB for completion");
    println!();

    // Show engine self-intro on start.
    run_and_print(&db, "a=hello");
    if !is_tty() {
        // plain mode printed prompt inside loop
    }

    if is_tty() {
        repl_raw(&db, &meta);
    } else {
        repl_plain(&db, &meta);
    }
}

#[derive(Clone, Debug)]
struct Meta {
    actions: Vec<String>,
    operators: Vec<String>, // ordered for completion preference
    tables: Vec<String>,
    columns: BTreeMap<String, Vec<String>>, // table -> columns
}

fn load_metadata(db: &[u8]) -> Meta {
    let mut meta = Meta {
        actions: vec![
            "hello".into(), "help".into(), "select".into(), "schema".into(),
            "describe".into(), "rels".into(), "manual".into(), "abi".into(),
            "check".into(), "plan".into(), "validate".into(),
        ],
        operators: vec!["~~".into(), "<>".into(), "==".into(), "~".into(), "<".into(), ">".into()],
        tables: Vec::new(),
        columns: BTreeMap::new(),
    };

    // Prefer engine hello for actions/operators, but keep defaults.
    if let Some(json) = run_json(db, "a=hello") {
        let acts = extract_action_names(&json);
        if !acts.is_empty() { meta.actions = acts; }
        let ops = extract_operators(&json);
        if !ops.is_empty() { meta.operators = ops; }
    }

    // Tables from schema (DB-derived).
    if let Some(json) = run_json(db, "a=schema") {
        meta.tables = extract_schema_table_names(&json);
    }

    // Columns per table (DB-derived).
    for t in meta.tables.clone() {
        let cmd = format!("t={},a=describe", t);
        if let Some(json) = run_json(db, &cmd) {
            let cols = extract_describe_column_names(&json);
            if !cols.is_empty() {
                meta.columns.insert(t, cols);
            }
        }
    }

    meta
}

fn run_json(db: &[u8], command: &str) -> Option<String> {
    let mut out = vec![0u8; lodalite_sql::MAX_JSON_OUT];
    match lodalite_sql::execute_to_json(db, command, &mut out) {
        Ok(n) => Some(String::from_utf8_lossy(&out[..n]).to_string()),
        Err(_) => None,
    }
}

fn run_and_print(db: &[u8], command: &str) {
    let mut out = vec![0u8; lodalite_sql::MAX_JSON_OUT];
    match lodalite_sql::execute_to_json(db, command, &mut out) {
        Ok(n) => {
            let s = std::str::from_utf8(&out[..n]).unwrap_or("{\"ok\":false}");
            println!("{}", s);
        }
        Err(e) => {
            let phase = e.phase();
            let msg = escape_json_string(&e.to_string());
            let hint = if phase == "parse" {
                "try: a=hello (engine manual), a=manual (db ABI), a=schema, t=<table>,a=describe"
            } else if phase == "validate" {
                "try: a=schema, t=<table>,a=describe, t=<table>,a=rels, or a=check to plan"
            } else {
                "try: a=check to validate, or a=hello for engine manual"
            };
            println!(
                "{{\"ok\":false,\"phase\":\"{}\",\"error\":\"{}\",\"hint\":\"{}\"}}",
                phase,
                msg,
                escape_json_string(hint)
            );
        }
    }
}

fn escape_json_string(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if c.is_control() => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out
}

fn is_tty() -> bool {
    io::stdin().is_terminal() && io::stdout().is_terminal()
}

fn repl_plain(db: &[u8], _meta: &Meta) {
    let stdin = io::stdin();
    let mut stdout = io::stdout();
    loop {
        print!("sql> ");
        let _ = stdout.flush();
        let mut line = String::new();
        if stdin.lock().read_line(&mut line).is_err() { break; }
        if line.is_empty() { println!(); break; }
        let cmd = line.trim().to_string();
        if cmd.is_empty() { continue; }
        match cmd.as_str() {
            "quit" | "exit" | ".exit" | ".quit" => { println!("bye"); break; }
            "help" | "?" => { run_and_print(db, "a=hello"); continue; }
            _ => {}
        }
        run_and_print(db, &cmd);
    }
}

// -------- completion logic (pure/testable) --------

#[derive(Clone, Debug, PartialEq, Eq)]
struct Completion {
    candidates: Vec<String>,
    replacement: Option<String>, // full-line replacement if unique
}

fn complete_line(line: &str, meta: &Meta) -> Completion {
    // Determine current token context.
    // We complete the last comma-separated segment.
    let last_comma = line.rfind(',').map(|i| i + 1).unwrap_or(0);
    let prefix = &line[..last_comma];
    let seg = &line[last_comma..];

    // segment forms: "t=...", "a=...", "f=...", "n=...", "o=...", or bare command
    if let Some(val) = seg.strip_prefix("t=") {
        // table or join: val may contain '+'
        if let Some(plus) = val.rfind('+') {
            let left = &val[..=plus]; // includes '+'
            let right = &val[plus + 1..];
            let cands = prefix_matches(right, &meta.tables);
            return completion_from(prefix, "t=", left, &cands, seg);
        } else {
            let cands = prefix_matches(val, &meta.tables);
            return completion_from(prefix, "t=", "", &cands, seg);
        }
    }
    if let Some(val) = seg.strip_prefix("a=") {
        let cands = prefix_matches(val, &meta.actions);
        return completion_from(prefix, "a=", "", &cands, seg);
    }
    if let Some(val) = seg.strip_prefix("f=") {
        return complete_filter(prefix, val, seg, meta);
    }
    if seg.starts_with("n=") || seg.starts_with("o=") {
        return Completion { candidates: vec![], replacement: None };
    }

    // bare token at start (no '=' in seg) -> suggest actions/keywords/field starts
    if last_comma == 0 && !seg.contains('=') {
        let mut options: Vec<String> = Vec::new();
        for kw in ["hello", "help", "schema", "manual", "quit", "exit"] {
            if kw.starts_with(seg) { options.push(kw.to_string()); }
        }
        for field in ["a=", "t=", "f=", "n=", "o="] {
            if field.starts_with(seg) { options.push(field.to_string()); }
        }
        // also action names as a=...
        for a in &meta.actions {
            let cand = format!("a={}", a);
            if cand.starts_with(seg) && !options.contains(&cand) { options.push(cand); }
        }
        let replacement = unique_replacement("", "", "", &options, seg);
        return Completion { candidates: options, replacement };
    }

    // unknown segment; suggest field keys
    let mut options: Vec<String> = Vec::new();
    for field in ["a=", "t=", "f=", "n=", "o="] {
        if field.starts_with(seg) { options.push(field.to_string()); }
    }
    let replacement = unique_replacement(prefix, "", "", &options, seg);
    Completion { candidates: options, replacement }
}

fn complete_filter(prefix: &str, val: &str, _seg: &str, meta: &Meta) -> Completion {
    // val is like "users.name~~ad" or "users.na" or "users." or "use"
    // find table.column boundary
    if let Some(dot) = val.find('.') {
        let table = &val[..dot];
        let rest = &val[dot + 1..]; // column[op value...]
        // split rest into column ident and operator+value
        let col_end = rest.chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '_').count();
        let col_part = &rest[..col_end];
        let after_col = &rest[col_end..];
        if after_col.is_empty() {
            // completing column name
            let cols = meta.columns.get(table).cloned().unwrap_or_default();
            let cands = prefix_matches(col_part, &cols);
            let replacement = unique_replacement(prefix, "f=", &format!("{}.", table), &cands, &format!("f={}.{}", table, col_part));
            return Completion { candidates: cands, replacement };
        } else {
            // operator completion
            let ops = ["~~", "<>", "==", "~", "<", ">"];
            let mut cands: Vec<String> = Vec::new();
            for op in ops {
                if op.starts_with(after_col) {
                    cands.push(op.to_string());
                }
            }
            // replacement includes the operator
            let replacement = if cands.len() == 1 {
                Some(format!("{}f={}.{}{}" , prefix, table, col_part, cands[0]))
            } else {
                None
            };
            return Completion { candidates: cands, replacement };
        }
    } else {
        // completing table name before '.'
        let cands = prefix_matches(val, &meta.tables);
        // unique replacement should add '.'
        let cands_dot: Vec<String> = cands.iter().map(|t| format!("{}.", t)).collect();
        let replacement = if cands_dot.len() == 1 {
            Some(format!("{}f={}", prefix, cands_dot[0]))
        } else if cands.len() == 1 {
            // also allow unique prefix expansion of table name itself
            Some(format!("{}f={}.", prefix, cands[0]))
        } else {
            None
        };
        let _ = cands_dot; // candidates shown are table names
        return Completion { candidates: cands, replacement };
    }
}

fn prefix_matches(prefix: &str, options: &[String]) -> Vec<String> {
    options.iter().filter(|o| o.starts_with(prefix)).cloned().collect()
}

fn completion_from(prefix: &str, field: &str, mid: &str, cands: &[String], _seg: &str) -> Completion {
    let replacement = unique_replacement(prefix, field, mid, cands, "");
    Completion { candidates: cands.to_vec(), replacement }
}

fn unique_replacement(prefix: &str, field: &str, mid: &str, cands: &[String], _seg: &str) -> Option<String> {
    if cands.len() == 1 {
        Some(format!("{}{}{}{}", prefix, field, mid, cands[0]))
    } else {
        None
    }
}

// -------- raw terminal mode (unix, no deps) --------

struct RawMode {
    original: String,
}

impl RawMode {
    fn enter() -> Option<Self> {
        let original = stty_get()?;
        let variants: &[&[&str]] = &[
            &["-echo", "-icanon", "min", "1", "time", "0"],
            &["cbreak", "-echo", "min", "1", "time", "0"],
            &["cbreak", "-echo"],
            &["raw", "-echo"],
            // macOS device flag
            &["-f", "/dev/tty", "-echo", "-icanon", "min", "1", "time", "0"],
            &["-f", "/dev/tty", "cbreak", "-echo"],
            // linux device flag
            &["-F", "/dev/tty", "-echo", "-icanon", "min", "1", "time", "0"],
        ];
        for args in variants {
            let ok = Command::new("stty")
                .args(*args)
                .status()
                .ok()
                .map(|s| s.success())
                .unwrap_or(false);
            if ok {
                return Some(RawMode { original });
            }
        }
        None
    }
}

impl Drop for RawMode {
    fn drop(&mut self) {
        let _ = Command::new("stty").arg(&self.original).status();
    }
}

fn stty_get() -> Option<String> {
    let variants: &[&[&str]] = &[&["-g"], &["-f", "/dev/tty", "-g"], &["-F", "/dev/tty", "-g"]];
    for args in variants {
        if let Ok(out) = Command::new("stty").args(*args).output() {
            if out.status.success() {
                let v = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !v.is_empty() { return Some(v); }
            }
        }
    }
    None
}

fn repl_raw(db: &[u8], meta: &Meta) {
    let _raw = match RawMode::enter() {
        Some(r) => r,
        None => {
            eprintln!("(tab completion unavailable: could not enable raw tty mode; using plain mode)");
            repl_plain(db, meta);
            return;
        }
    };

    let mut stdin = io::stdin();
    let mut stdout = io::stdout();
    let mut line = String::new();
    let prompt = "sql> ";

    print_prompt(&mut stdout, prompt, &line);

    let mut buf = [0u8; 1];
    loop {
        let n = match stdin.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(_) => break,
        };
        if n == 0 { break; }
        let b = buf[0];
        match b {
            b'\t' => {
                let comp = complete_line(&line, meta);
                if let Some(rep) = comp.replacement {
                    line = rep;
                    redraw(&mut stdout, prompt, &line);
                } else if comp.candidates.len() > 1 {
                    // show options
                    print!("\r\n");
                    print_candidates(&mut stdout, &comp.candidates);
                    redraw(&mut stdout, prompt, &line);
                } else {
                    // no match / no-op
                }
            }
            b'\r' | b'\n' => {
                print!("\r\n");
                let cmd = line.trim().to_string();
                line.clear();
                if cmd.is_empty() {
                    print_prompt(&mut stdout, prompt, &line);
                    continue;
                }
                match cmd.as_str() {
                    "quit" | "exit" | ".exit" | ".quit" => {
                        println!("bye\r");
                        break;
                    }
                    "help" | "?" => {
                        run_and_print_raw(db, "a=hello");
                        print_prompt(&mut stdout, prompt, &line);
                        continue;
                    }
                    _ => {}
                }
                run_and_print_raw(db, &cmd);
                print_prompt(&mut stdout, prompt, &line);
            }
            0x7f | 0x08 => {
                if !line.is_empty() {
                    line.pop();
                    redraw(&mut stdout, prompt, &line);
                }
            }
            0x03 => { // Ctrl-C
                print!("^C\r\n");
                line.clear();
                print_prompt(&mut stdout, prompt, &line);
            }
            0x04 => { // Ctrl-D
                if line.is_empty() {
                    print!("bye\r\n");
                    break;
                }
            }
            c if c >= 0x20 && c < 0x7f => {
                line.push(c as char);
                // echo char
                let _ = stdout.write_all(&[c]);
                let _ = stdout.flush();
            }
            _ => {}
        }
    }
}

fn print_prompt(stdout: &mut io::Stdout, prompt: &str, line: &str) {
    print!("{}{}", prompt, line);
    let _ = stdout.flush();
}

fn redraw(stdout: &mut io::Stdout, prompt: &str, line: &str) {
    // carriage return + clear line + redraw
    print!("\r\x1b[2K{}{}", prompt, line);
    let _ = stdout.flush();
}

fn print_candidates(stdout: &mut io::Stdout, cands: &[String]) {
    let mut line = String::new();
    for (i, c) in cands.iter().enumerate() {
        if i > 0 { line.push_str("  "); }
        line.push_str(c);
    }
    print!("{}\r\n", line);
    let _ = stdout.flush();
}

fn run_and_print_raw(db: &[u8], command: &str) {
    // In raw mode we need \r\n line endings.
    let mut out = vec![0u8; lodalite_sql::MAX_JSON_OUT];
    match lodalite_sql::execute_to_json(db, command, &mut out) {
        Ok(n) => {
            let s = std::str::from_utf8(&out[..n]).unwrap_or("{\"ok\":false}");
            print!("{}\r\n", s);
        }
        Err(e) => {
            let phase = e.phase();
            let msg = escape_json_string(&e.to_string());
            let hint = if phase == "parse" {
                "try: a=hello (engine manual), a=manual (db ABI), a=schema, t=<table>,a=describe"
            } else if phase == "validate" {
                "try: a=schema, t=<table>,a=describe, t=<table>,a=rels, or a=check to plan"
            } else {
                "try: a=check to validate, or a=hello for engine manual"
            };
            print!(
                "{{\"ok\":false,\"phase\":\"{}\",\"error\":\"{}\",\"hint\":\"{}\"}}\r\n",
                phase,
                msg,
                escape_json_string(hint)
            );
        }
    }
    let _ = io::stdout().flush();
}

// -------- minimal JSON scraping (deterministic engine output) --------

fn extract_schema_table_names(json: &str) -> Vec<String> {
    // rows look like: ["users","table",2,3,true]
    let mut out = Vec::new();
    let bytes = json.as_bytes();
    // find "rows":[
    let needle = b"\"rows\":[";
    let mut i = if let Some(pos) = find_bytes(bytes, needle) {
        pos + needle.len()
    } else {
        return out;
    };
    while i < bytes.len() {
        if bytes[i] == b'[' {
            // start of row: ["name",...
            if let Some(name) = parse_first_string_in_array(bytes, i) {
                // skip internal? engine already filters, but be safe
                if !name.starts_with("sqlite_") {
                    out.push(name);
                }
                // skip to end of this row
                i = skip_array(bytes, i);
                continue;
            }
        }
        if bytes[i] == b']' { break; }
        i += 1;
    }
    out
}

fn extract_describe_column_names(json: &str) -> Vec<String> {
    // rows look like: [0,"id","INTEGER",false,true,true]
    let mut out = Vec::new();
    let bytes = json.as_bytes();
    let needle = b"\"rows\":[";
    let mut i = match find_bytes(bytes, needle) { Some(p) => p + needle.len(), None => return out };
    while i < bytes.len() {
        if bytes[i] == b'[' {
            // parse row, get second element (index 1) which is name
            if let Some(name) = parse_nth_string_in_array(bytes, i, 1) {
                out.push(name);
            }
            i = skip_array(bytes, i);
            continue;
        }
        if bytes[i] == b']' { break; }
        i += 1;
    }
    out
}

fn extract_action_names(json: &str) -> Vec<String> {
    // hello json has actions:[{"action":"hello/help",...}, ...] or manual has actions:["select",...]
    let mut out = Vec::new();
    let bytes = json.as_bytes();
    // look for "actions":[
    let needle = b"\"actions\":[";
    let mut i = match find_bytes(bytes, needle) { Some(p) => p + needle.len(), None => return out };
    while i < bytes.len() {
        if bytes[i] == b']' { break; }
        if bytes[i] == b'"' {
            if let Some((s, next)) = parse_json_string(bytes, i) {
                // could be "select" style
                // split aliases like "hello/help"
                for part in s.split('/') {
                    let p = part.trim().to_string();
                    if !p.is_empty() && !out.contains(&p) { out.push(p); }
                }
                i = next;
                continue;
            }
        }
        if bytes[i] == b'{' {
            // object form: {"action":"hello/help",...}
            if let Some(pos) = find_bytes_from(bytes, b"\"action\":\"", i) {
                // make sure it's within this object (simple heuristic)
                let start = pos + b"\"action\":\"".len();
                if let Some((s, _)) = parse_json_string(bytes, pos + 10) { // "action":
                    // parse_json_string expects quote at i
                    let _ = start;
                    let _ = s;
                }
            }
            // simpler: scan for "action":"..." inside object
            let end = skip_object(bytes, i);
            let obj = &json[i..end.min(json.len())];
            if let Some(val) = extract_first_string_field(obj, "action") {
                for part in val.split('/') {
                    let p = part.trim().to_string();
                    if !p.is_empty() && !out.contains(&p) { out.push(p); }
                }
            }
            i = end;
            continue;
        }
        i += 1;
    }
    out
}

fn extract_operators(json: &str) -> Vec<String> {
    let mut out = Vec::new();
    let bytes = json.as_bytes();
    let needle = b"\"filter_ops\":[";
    let mut i = match find_bytes(bytes, needle) { Some(p) => p + needle.len(), None => return out };
    while i < bytes.len() {
        if bytes[i] == b']' { break; }
        if bytes[i] == b'{' {
            let end = skip_object(bytes, i);
            let obj = &json[i..end.min(json.len())];
            if let Some(val) = extract_first_string_field(obj, "op") {
                if !out.contains(&val) { out.push(val); }
            }
            i = end;
            continue;
        }
        i += 1;
    }
    out
}

fn extract_first_string_field(obj: &str, field: &str) -> Option<String> {
    let needle = format!("\"{}\":\"", field);
    let pos = obj.find(&needle)?;
    let start = pos + needle.len();
    let rest = &obj[start..];
    // read until unescaped quote
    let mut out = String::new();
    let mut chars = rest.chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' => {
                if let Some(n) = chars.next() { out.push(n); } else { break; }
            }
            '"' => return Some(out),
            _ => out.push(c),
        }
    }
    None
}

fn find_bytes(hay: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || hay.len() < needle.len() { return None; }
    for i in 0..=hay.len()-needle.len() {
        if &hay[i..i+needle.len()] == needle { return Some(i); }
    }
    None
}

fn find_bytes_from(hay: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if from >= hay.len() || needle.is_empty() || hay.len() < needle.len() { return None; }
    for i in from..=hay.len()-needle.len() {
        if &hay[i..i+needle.len()] == needle { return Some(i); }
    }
    None
}

fn parse_json_string(bytes: &[u8], i: usize) -> Option<(String, usize)> {
    if *bytes.get(i)? != b'"' { return None; }
    let mut j = i + 1;
    let mut out = String::new();
    while j < bytes.len() {
        match bytes[j] {
            b'\\' => {
                j += 1;
                if j >= bytes.len() { break; }
                out.push(bytes[j] as char);
                j += 1;
            }
            b'"' => return Some((out, j + 1)),
            c => { out.push(c as char); j += 1; }
        }
    }
    None
}

fn parse_first_string_in_array(bytes: &[u8], i: usize) -> Option<String> {
    parse_nth_string_in_array(bytes, i, 0)
}

fn parse_nth_string_in_array(bytes: &[u8], i: usize, nth: usize) -> Option<String> {
    if *bytes.get(i)? != b'[' { return None; }
    let mut j = i + 1;
    let mut str_idx = 0usize;
    while j < bytes.len() {
        match bytes[j] {
            b']' => return None,
            b'"' => {
                let (s, next) = parse_json_string(bytes, j)?;
                if str_idx == nth { return Some(s); }
                str_idx += 1;
                j = next;
            }
            b'[' => { j = skip_array(bytes, j); }
            b'{' => { j = skip_object(bytes, j); }
            _ => { j += 1; }
        }
    }
    None
}

fn skip_array(bytes: &[u8], i: usize) -> usize {
    if i >= bytes.len() || bytes[i] != b'[' { return i + 1; }
    let mut depth = 0i32;
    let mut j = i;
    while j < bytes.len() {
        match bytes[j] {
            b'"' => { if let Some((_, next)) = parse_json_string(bytes, j) { j = next; continue; } else { return bytes.len(); } }
            b'[' => { depth += 1; j += 1; }
            b']' => { depth -= 1; j += 1; if depth == 0 { return j; } }
            _ => { j += 1; }
        }
    }
    j
}

fn skip_object(bytes: &[u8], i: usize) -> usize {
    if i >= bytes.len() || bytes[i] != b'{' { return i + 1; }
    let mut depth = 0i32;
    let mut j = i;
    while j < bytes.len() {
        match bytes[j] {
            b'"' => { if let Some((_, next)) = parse_json_string(bytes, j) { j = next; continue; } else { return bytes.len(); } }
            b'{' => { depth += 1; j += 1; }
            b'}' => { depth -= 1; j += 1; if depth == 0 { return j; } }
            _ => { j += 1; }
        }
    }
    j
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_meta() -> Meta {
        let mut columns = BTreeMap::new();
        columns.insert("users".to_string(), vec!["id".into(), "name".into(), "role".into()]);
        columns.insert("posts".to_string(), vec!["id".into(), "user_id".into(), "title".into()]);
        Meta {
            actions: vec!["select".into(),"schema".into(),"describe".into(),"rels".into(),"manual".into(),"check".into(),"hello".into()],
            operators: vec!["~~".into(),"<>".into(),"==".into(),"~".into(),"<".into(),">".into()],
            tables: vec!["posts".into(), "users".into()],
            columns,
        }
    }

    #[test]
    fn completes_action() {
        let m = sample_meta();
        let c = complete_line("a=sel", &m);
        assert_eq!(c.replacement, Some("a=select".to_string()));
    }

    #[test]
    fn completes_table() {
        let m = sample_meta();
        let c = complete_line("t=us", &m);
        assert_eq!(c.replacement, Some("t=users".to_string()));
    }

    #[test]
    fn completes_join_table() {
        let m = sample_meta();
        let c = complete_line("t=users+po", &m);
        assert_eq!(c.replacement, Some("t=users+posts".to_string()));
    }

    #[test]
    fn completes_filter_column() {
        let m = sample_meta();
        let c = complete_line("t=users,f=users.na", &m);
        assert_eq!(c.replacement, Some("t=users,f=users.name".to_string()));
    }

    #[test]
    fn completes_operator() {
        let m = sample_meta();
        let c = complete_line("t=users,f=users.name~", &m);
        // "~" is prefix of "~~" and also exact "~"; ambiguous
        assert!(c.candidates.contains(&"~".to_string()));
        assert!(c.candidates.contains(&"~~".to_string()));
    }

    #[test]
    fn unique_prefix_table() {
        let m = sample_meta();
        let c = complete_line("t=p", &m);
        assert_eq!(c.replacement, Some("t=posts".to_string()));
    }
}
