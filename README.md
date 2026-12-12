<p align="center">
  <a href="https://www.livive.net/">
    <img src="docs/assets/livive-banner.png" alt="Livive — interactive portfolio of games, AI/ML, vision, language, and dev tools" width="100%">
  </a>
</p>

# lodalite-sql-livive-net

> **The engine now lives at [`ldlt-sql`](https://github.com/jpeckenpaugh/ldlt-sql)
> and is published as [`ldlt-sql`](https://crates.io/crates/ldlt-sql).**
> This repository remains the frozen browser demo and harness for
> <https://lodalite-sql.livive.net/>. New engine work happens in `ldlt-sql`.

A deterministic, `no_std`, zero-dependency Rust state machine that reads real
SQLite 3 files and answers bounded, read-only queries. No SQLite library, no
allocator, and no cost-based planner — just explicit phases and reproducible JSON.

[![CI](https://github.com/jpeckenpaugh/lodalite-sql-livive-net/actions/workflows/ci.yml/badge.svg)](https://github.com/jpeckenpaugh/lodalite-sql-livive-net/actions/workflows/ci.yml)
[![Demo](https://img.shields.io/badge/demo-live-brightgreen.svg)](https://lodalite-sql.livive.net/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](#license)

**▶ [Try it in the browser](https://lodalite-sql.livive.net/)** — load a sample
database, run commands, inspect the deterministic JSON, and compare results
against a sql.js oracle.

<p align="center">
  <a href="https://lodalite-sql.livive.net/">
    <img src="docs/assets/demo.png" alt="lodalite-sql browser harness showing a wasm engine response, command builder, and sql.js oracle comparison" width="100%">
  </a>
</p>
<p align="center"><sub>Wasm browser harness · <a href="https://lodalite-sql.livive.net/">Try it live</a> · <a href="https://www.livive.net/p/lodalite-sql-livive-net/">Livive project page</a></sub></p>

## What it is

- **SQLite 3 reading from scratch.** Parses the file header, `sqlite_schema`,
  table B-trees, and records directly — with zero third-party runtime crates.
- **Deterministic by construction.** Commands move through explicit
  `parse → validate → execute` phases; the same file plus command yields the
  same JSON, with stable errors and fixed bounds.
- **`no_std`-friendly and bounded.** The core avoids `std`; the CLI and shell add
  only file I/O. Table, column, row, page, parser, and output limits are fixed.
- **Useful read-only surface.** Schema introspection, column descriptions,
  foreign-key relations, filtered and paged scans, and inner equi-joins across
  unambiguous foreign keys.
- **Self-describing.** `a=hello` returns the engine manual, `a=manual` emits a
  database-specific ABI, and `a=check` validates a plan without scanning rows.

## Quick start

```sh
# Run the test suite
cargo test --locked

# Query the bundled happy-path fixture
cargo run --quiet -- tests/fixtures/happy_v0.db "t=users,a=select"

# Inspect schema and join two tables
cargo run --quiet -- tests/fixtures/happy_v0.db "a=schema"
cargo run --quiet -- tests/fixtures/happy_v0.db "t=users+posts,n=3"

# Launch the interactive shell
make shell DB=tests/fixtures/happy_v0.db
```

Browser harness locally (prebuilt Wasm is committed):

```sh
python3 -m http.server 8000   # open http://localhost:8000
```

## Documentation

| Doc | Contents |
| --- | --- |
| [Overview & architecture](docs/OVERVIEW.md) | concept, goals, non-goals, sprint roadmap |
| [Happy path v0](docs/HAPPY_PATH.md) | fixture schema, command contract, deterministic result shape |
| [Joins & filters](docs/SPRINT_V0_JOIN_FILTER.md) | default select, inner joins, filter operators and limits |
| [Schema & FK joins](docs/SPRINT_V0_SCHEMA_JOIN.md) | introspection, paging, generic foreign-key joins, GRAIL smoke |
| [Bootstrap & DB manual](docs/SPRINT_V0_BOOTSTRAP_MANUAL.md) | `parse → validate → execute`, `a=check`, `a=manual` |
| [Self-manual & shell](docs/SPRINT_V0_SELF_MANUAL_SHELL.md) | `a=hello`, thin interactive shell, prefix shorthand |

## Project layout

```
src/        no_std engine, std CLI, and interactive shell
web/        browser harness, wasm adapter, sample DBs, committed wasm
docs/       design notes, sprint docs, banner and demo screenshot
tests/      happy-path, GRAIL parity, and fixture databases
config/     default runtime configuration
docker/     container build and compose setup
.github/    CI workflow
```

## License

MIT — see [LICENSE](LICENSE).

-----

[![Mapped by AI-Atlas](https://getaiatlas.com/api/badge/jpeckenpaugh/lodalite-sql-livive-net)](https://getaiatlas.com/projects/jpeckenpaugh/lodalite-sql-livive-net)
