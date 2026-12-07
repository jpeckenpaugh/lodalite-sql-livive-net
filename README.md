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

## v0.2 sprint: schema introspection, paging, generic FK join

Bounded, deterministic additions (zero deps, `no_std`-friendly core, brute force):

- **Schema introspection** (deterministic JSON):
  - `a=schema` — list ordinary tables (`name,type,rootpage,ncols,sql_present`).
  - `t=<table>,a=describe` — column defs (`cid,name,type,notnull,pk,rowid_alias`, best-effort from CREATE TABLE SQL).
  - `t=<table>,a=rels` — explicit FK relationships (`from_table,from_col,to_table,to_col,source='fk'`), including incoming refs.
- **Bounded select/paging**: `n=<limit>`, `o=<offset>` on select (and supported on metadata commands). Default select limit is bounded (`MAX_ROWS`).
- **Generic FK join**: `t=<left>+<right>` auto-resolves an unambiguous explicit FK relationship from schema; returns explicit error if ambiguous/none. Existing `users+posts` still works.
- **Bigger bounded caps** for real DBs (tables/cols/sql/cell payload/output) while keeping fixed limits.

## v0.3 sprint: bootstrap sanity-check + DB manual (ABI)

- **Validation pipeline** (explicit phases): `parse` -> `validate` (resolve against DB schema/capabilities) -> `execute` (scan/emit). Errors include a `phase`.
- **`a=check` / `a=plan` / `a=validate`**: validate an input operation against the opened DB without scanning data rows; returns a resolved plan (tables, join key/resolution, filter, limit/offset, support).
- **`a=manual` / `a=abi`**: emit a deterministic DB-specific instruction manual (machine-readable JSON) derived from schema + engine capabilities (supported ops, filter ops, bounds, tables/columns, FKs).

## v0.4 sprint: engine self-manual + thin shell

- **Engine self-manual** (`a=hello` / `a=help`, also bare `help`/`hello`/`?`/empty command): the engine introduces itself and explains how to use it (identity, command form, actions, filter ops, phases, bounds, examples). Manual comes from internal engine contract/constants.
- **Bootstrap-friendly errors**: invalid commands return `phase` + `hint` pointing to `a=hello` / `a=manual` / `a=schema`.
- **DB manual vs engine manual**: `a=hello` = engine manual; `a=manual` = DB-specific schema/capability ABI for the opened DB.
- **Thin interactive shell** (std, no deps): `make shell DB=tests/fixtures/happy_v0.db` (or `cargo run --quiet --bin shell -- <db>`). Shows self-intro on start, accepts commands, `help`/`quit`.
- **Engine-side prefix shorthand** (docker-style): exact match first, then unique prefix within field namespace. Works for `a=`, table names/join sides (`t=u+p`), and filter table/column segments. Ambiguous prefix => deterministic "input coercion ambiguity" error with candidates; no match => clear error. Canonical resolved names are used in results/plans.

See [`docs/SPRINT_V0_BOOTSTRAP_MANUAL.md`](docs/SPRINT_V0_BOOTSTRAP_MANUAL.md) and [`docs/SPRINT_V0_SELF_MANUAL_SHELL.md`](docs/SPRINT_V0_SELF_MANUAL_SHELL.md).

## v0.1 sprint: default action, join, filters

- **Default action:** `a=select` is the default (`t=users` == `t=users,a=select`).
- **Simple join:** `t=users+posts` inner equi-join on `users.id = posts.user_id` (brute-force nested loop, deterministic left-then-right order, prefixed columns).
- **Filters:** `f=<table>.<column><op><value>` on (possibly joined) rows.
  - `~` exact string match (case-sensitive, TEXT only)
  - `~~` fuzzy string match (ASCII case-insensitive substring, TEXT only)
  - `==` exact value (`NULL==NULL` true; numeric int/real compare; TEXT exact; incompatible => false)
  - `<>` not equal (NULL-aware inverse of `==`)
  - `<` / `>` numeric or TEXT ordering (NULL/incompatible => no match)
  - Unknown filter table/column is an explicit error.

See [`docs/SPRINT_V0_JOIN_FILTER.md`](docs/SPRINT_V0_JOIN_FILTER.md) for operator table and examples.

## Intended MVP scope (after v0)

- Input: clean, checkpointed SQLite 3 files (no active WAL/hot journal required for MVP).
- Encoding: UTF-8 databases.
- Storage classes: `NULL`, `INTEGER`, `REAL`, `TEXT`, `BLOB`.
- Access path: scan table B-trees in rowid/B-tree order.
- SQL subset (target):
  - `SELECT <expr-list | *> FROM <table> [WHERE <expr>] [LIMIT <n> [OFFSET <n>]];`
  - simple expressions (column refs, literals, comparisons, `IS NULL`, `AND`/`OR`/`NOT`, basic arithmetic)
- Schema bootstrap: read `sqlite_schema` to discover tables and root pages.

## Current command contract (implemented)

- `a=schema` — list ordinary tables (`name,type,rootpage,ncols,sql_present`).
- `t=<table>,a=describe` — column defs (`cid,name,type,notnull,pk,rowid_alias`).
- `t=<table>,a=rels` — explicit FK relationships (`from_table,from_col,to_table,to_col,source`).
- `t=<table>[,a=select][,n=<limit>][,o=<offset>][,f=<table>.<col><op><value>]` — bounded select.
- `t=<left>+<right>[,a=select][,n=<limit>][,o=<offset>]` — generic inner join on an unambiguous explicit FK (brute force).

Filter operators: `~` exact (case-sensitive), `~~` fuzzy contains (ASCII case-insensitive), `==`, `<>`, `<`, `>`. Default action is `select`.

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
- **v0.2 (in progress):** schema introspection (`a=schema`, `t=<table>,a=describe`, `t=<table>,a=rels`), bounded paging (`n=`, `o=`), and best-effort generic explicit-FK joins (e.g. `t=repo+commit_event,n=2`). Validated against GRAIL (`build/grail.db`).
- **Next:** wider join/result capacity, streaming/larger limits, and golden eval harness.

See [`docs/HAPPY_PATH.md`](docs/HAPPY_PATH.md), [`docs/SPRINT_V0_JOIN_FILTER.md`](docs/SPRINT_V0_JOIN_FILTER.md), and [`docs/SPRINT_V0_SCHEMA_JOIN.md`](docs/SPRINT_V0_SCHEMA_JOIN.md).

## Testing

```sh
cd /Users/jarad/git/lodolite-livive-net/lodalite-sql-livive-net
make test        # full suite (includes GRAIL smoke when available)
make test-grail  # GRAIL DB smoke test only (repeatable)
make test-shell  # non-interactive shell smoke test (piped commands)
```

`make test-grail` uses `GRAIL_DB=/Users/jarad/git/tmp1/grail-livive-net/build/grail.db` by default; override with `GRAIL_DB=/path/to/db make test-grail`.

## Reference

- SQLite Database File Format: https://www.sqlite.org/fileformat2.html
- SQLite Long-Term Support / compatibility policy: https://www.sqlite.org/lts.html
