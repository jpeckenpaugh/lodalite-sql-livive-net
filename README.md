# lodalite-sql-livive-net

Deterministic, `no_std` Rust state machine for read-only queries against SQLite 3 database files.

`lodalite-sql` is planned as a brute-force, zero-dependency engine with fixed bounds and a constrained SQL/type subset. The goal is a reproducible CLI query tool for SQLite files without third-party crates or nondeterministic behavior.

## Concept

SQLite is widely used, but embedding or inspecting `.sqlite`/`.db` files usually means pulling in a full database engine. This project explores a smaller alternative: a read-only query engine that treats SQLite file reading and query execution as an explicit, deterministic state machine.

The design favors clarity, portability, and bounded behavior over completeness.

## Goals

- **Read-only:** query existing SQLite 3 database files; no writes, schema changes, or transactions.
- **Deterministic:** explicit state transitions, stable error behavior, and reproducible results.
- **`no_std` core:** the core engine is intended to compile without `std` (a thin `std` CLI can wrap it for file I/O/args).
- **Zero dependencies:** no third-party runtime crates.
- **Brute-force execution:** table scans instead of index/planner complexity.
- **Fixed bounds:** compile-time or explicit limits for page size, tables, columns, row/payload size, and parser/executor capacity.

## Non-goals (initially)

- Writing databases (`INSERT`, `UPDATE`, `DELETE`, `CREATE`, `VACUUM`, etc.)
- WAL/journal recovery or concurrent database access
- Index use/creation or a cost-based query planner
- Full SQL coverage (joins, subqueries, CTEs, window functions, virtual tables)
- Extension modules (JSON1, FTS, RTree, user-defined functions)
- Unbounded memory use

## Happy-path v0 (first build)

The first milestone is intentionally tiny and concrete. See [`docs/HAPPY_PATH.md`](docs/HAPPY_PATH.md).

- Build a clean SQLite 3 fixture with `sqlite3`: **2 tables, 3 columns each, 15 rows total**.
- Support one-table-at-a-time read-all queries through a tiny state-machine contract:
  - `t=users,a=select`
  - `t=posts,a=select`
- (`t` = table, `a` = action; `select` = select all rows.)
- Return a deterministic JSON object describing the result (table, action, columns, rows, row count).

This proves the core path (header -> `sqlite_schema` -> table B-tree scan -> record decode -> JSON result) before adding SQL parsing.

## v0 sprint: default action, join, filters

Small, bounded additions on top of v0 (same fixture, same zero-dependency/no_std core):

- **Default action:** `a=select` is the default. `t=users` behaves the same as `t=users,a=select`.
- **Simple join:** `t=users+posts` (or `t=users+posts,a=select`) runs one deterministic inner equi-join.
  - Join key (fixture natural key): `users.id = posts.user_id`.
  - Execution: brute-force nested-loop scan (left rows in B-tree order, then matching right rows in B-tree order).
  - Result columns are prefixed to avoid ambiguity: `users.id, users.name, users.role, posts.id, posts.user_id, posts.title`.
  - `table` in the JSON result is the full spec (`users+posts`).
- **Filters:** `f=<table>.<column><op><value>` (applied to the possibly joined result rows).
  - `~` exact string match (case-sensitive, TEXT only)
  - `~~` fuzzy string match (ASCII case-insensitive substring, TEXT only)
  - `==` exact value (`NULL==NULL` true; numeric int/real compare; TEXT exact; incompatible => false)
  - `<>` not equal (NULL-aware inverse of `==`)
  - `<` / `>` numeric or TEXT ordering (NULL/incompatible => no match)
  - Unknown filter table/column is an explicit error.

See [`docs/SPRINT_V0_JOIN_FILTER.md`](docs/SPRINT_V0_JOIN_FILTER.md) for the operator table, exact commands, and expected JSON.

## Intended MVP scope (after v0)

- Input: clean, checkpointed SQLite 3 files (no active WAL/hot journal required for MVP).
- Encoding: UTF-8 databases.
- Storage classes: `NULL`, `INTEGER`, `REAL`, `TEXT`, `BLOB`.
- Access path: scan table B-trees in rowid/B-tree order.
- SQL subset (target):
  - `SELECT <expr-list | *> FROM <table> [WHERE <expr>] [LIMIT <n> [OFFSET <n>]];`
  - simple expressions (column refs, literals, comparisons, `IS NULL`, `AND`/`OR`/`NOT`, basic arithmetic)
- Schema bootstrap: read `sqlite_schema` to discover tables and root pages.

## Planned architecture

The core is intended to be layered, with bounds checked at each boundary:

1. **Pager / file reader** — validates the SQLite header and reads database pages from a caller-provided source.
2. **B-tree cursor** — read-only traversal of table B-tree interior/leaf pages (brute-force scan).
3. **Record decoder** — decodes varints, serial types, and row payloads into SQLite storage-class values.
4. **Schema catalog** — loads table metadata from `sqlite_schema` into a fixed-capacity catalog.
5. **Command / SQL front end** — starts with a tiny `t=...,a=...` contract; can grow into a constrained SQL subset.
6. **VM / executor** — a step-driven state machine (`Init -> OpenScan -> NextRow -> DecodeRow -> EmitRow -> Done/Error`) that evaluates scans deterministically.
7. **CLI** — a thin `std` binary for opening a file, running a query, and printing deterministic JSON.

## Determinism and safety

- No third-party dependencies and no nondeterministic execution model in the core.
- Unsupported file states/features fail with explicit errors (e.g., WAL/hot-journal/unsupported encoding).
- Corrupt or out-of-bounds structures are intended to be rejected by bounds checks, not trusted.
- The SQLite database file format is treated as the external contract; the implementation should follow the published SQLite file-format specification.

## Status

- **v0 happy path:** implemented (fixture DB + `t=<table>,a=select` + deterministic JSON + tests).
- **v0.1:** implemented (`a=select` default, `t=users+posts` bounded join, `f=<table>.<column><op><value>` filters with `~ ~~ == <> < >`).
- **Next:** schema introspection / relationships / bounded-limit queries for real-world DBs (e.g. GRAIL), plus golden eval harness.

See [`docs/HAPPY_PATH.md`](docs/HAPPY_PATH.md) and [`docs/SPRINT_V0_JOIN_FILTER.md`](docs/SPRINT_V0_JOIN_FILTER.md).

## Reference

- SQLite Database File Format: https://www.sqlite.org/fileformat2.html
- SQLite Long-Term Support / compatibility policy: https://www.sqlite.org/lts.html
