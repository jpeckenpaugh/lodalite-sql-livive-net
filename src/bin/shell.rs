use std::env;
use std::fs;
use std::io::{self, BufRead, Write};
use std::process;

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

    println!("lodalite-sql shell (db: {})", db_path);
    println!("type 'help' for engine manual, 'quit' to exit");
    println!();

    // Show engine self-intro on start.
    run_and_print(&db, "a=hello");

    let stdin = io::stdin();
    for line in stdin.lock().lines() {
        let line = match line {
            Ok(l) => l,
            Err(_) => break,
        };
        let cmd = line.trim();
        if cmd.is_empty() {
            continue;
        }
        match cmd {
            "quit" | "exit" | ".exit" | ".quit" => {
                println!("bye");
                break;
            }
            "help" | "?" => {
                run_and_print(&db, "a=hello");
                continue;
            }
            _ => {}
        }
        run_and_print(&db, cmd);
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
    print!("\nsql> ");
    let _ = io::stdout().flush();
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
