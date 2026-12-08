[![Livive](docs/assets/livive-banner.png)](https://www.livive.net/)

# lodalite-sql-livive-net

Deterministic, `no_std`, zero-dependency Rust state machine for read-only queries against SQLite 3 database files.

## Quickstart

```bash
# Run the test suite
cargo test --locked

# Query a SQLite fixture
cargo run --quiet -- tests/fixtures/happy_v0.db "t=users,a=select"

# Launch the interactive shell
cargo run --quiet --bin shell -- tests/fixtures/happy_v0.db
```

## Command Contract

- `a=hello` / `a=help` — engine self-manual
- `a=schema` — list ordinary tables
- `t=<table>,a=describe` — column definitions
- `t=<table>,a=rels` — explicit foreign key relationships
- `t=<table>[,a=select][,f=<table>.<col><op><val>][,n=<limit>][,o=<offset>]` — bounded table scan & filter
- `t=<left>+<right>` — inner equi-join on unambiguous FK
- `a=check` / `a=manual` — validate plan without scanning / emit DB-specific ABI

## Documentation

- [Overview & Architecture](docs/OVERVIEW.md)
- [Happy-Path v0](docs/HAPPY_PATH.md)
- [Joins & Filters (v0.1)](docs/SPRINT_V0_JOIN_FILTER.md)
- [Schema & Generic FK Joins (v0.2)](docs/SPRINT_V0_SCHEMA_JOIN.md)
- [Bootstrap & DB Manual (v0.3)](docs/SPRINT_V0_BOOTSTRAP_MANUAL.md)
- [Self-Manual & Shell (v0.4)](docs/SPRINT_V0_SELF_MANUAL_SHELL.md)

-----

[![Mapped by AI-Atlas](https://getaiatlas.com/api/badge/jpeckenpaugh/lodalite-sql-livive-net)](https://getaiatlas.com/projects/jpeckenpaugh/lodalite-sql-livive-net)
