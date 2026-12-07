.PHONY: test test-grail test-shell build fmt check shell shorthand grail-smoke shorthand-grail

test:
	cargo test

test-grail:
	cargo test grail -- --nocapture

test-shell:
	cargo test --lib shell
	cargo test --bin shell

build:
	cargo build

fmt:
	cargo fmt

check:
	cargo fmt --check
	cargo test

# Thin interactive shell. Usage: make shell DB=tests/fixtures/happy_v0.db
shell:
	cargo run --quiet --bin shell -- $(DB)

# Exercise prefix-shorthand resolution in CLI (engine-side).
shorthand:
	@echo "== a=se (select) =="
	cargo run --quiet -- tests/fixtures/happy_v0.db "t=users,a=se"
	@echo "== a=sc (schema) =="
	cargo run --quiet -- tests/fixtures/happy_v0.db "a=sc"
	@echo "== t=u+p (users+posts join) =="
	cargo run --quiet -- tests/fixtures/happy_v0.db "t=u+p"
	@echo "== t=u+p,f=u.na~~ad (filter prefix) =="
	cargo run --quiet -- tests/fixtures/happy_v0.db "t=u+p,f=u.na~~ad"
	@echo "== a=s (ambiguous) =="
	-cargo run --quiet -- tests/fixtures/happy_v0.db "t=users,a=s"

# Shorthand against bundled grail DB (portable)
shorthand-grail:
	@echo "== a=sc (schema) =="
	cargo run --quiet -- tests/fixtures/grail.db "a=sc"
	@echo "== t=re,a=de (repo describe) =="
	cargo run --quiet -- tests/fixtures/grail.db "t=re,a=de"
	@echo "== t=repo+commit_ev,n=2,a=ch (check FK join) =="
	cargo run --quiet -- tests/fixtures/grail.db "t=repo+commit_ev,n=2,a=ch"

# Grail-shaped CLI smoke (uses bundled fixture). Exercises supported shapes.
grail-smoke:
	@echo "== schema =="
	cargo run --quiet -- tests/fixtures/grail.db "a=schema"
	@echo "== category (small table) =="
	cargo run --quiet -- tests/fixtures/grail.db "t=category"
	@echo "== repo page n=3 =="
	cargo run --quiet -- tests/fixtures/grail.db "t=repo,n=3"
	@echo "== repo describe =="
	cargo run --quiet -- tests/fixtures/grail.db "t=repo,a=describe"
	@echo "== commit_event rels (FK to repo) =="
	cargo run --quiet -- tests/fixtures/grail.db "t=commit_event,a=rels"
	@echo "== repo+commit_event join n=2 (commits for repo) =="
	cargo run --quiet -- tests/fixtures/grail.db "t=repo+commit_event,n=2"
	@echo "== repo+anchor join n=2 (anchors for repo) =="
	cargo run --quiet -- tests/fixtures/grail.db "t=repo+anchor,n=2"
	@echo "== category+repo_category join n=3 (categories) =="
	cargo run --quiet -- tests/fixtures/grail.db "t=category+repo_category,n=3"
	@echo "== tag+repo_tag_span join n=3 (tags/spans) =="
	cargo run --quiet -- tests/fixtures/grail.db "t=tag+repo_tag_span,n=3"
	@echo "== anchor+anchor_language join n=3 (language metrics) =="
	cargo run --quiet -- tests/fixtures/grail.db "t=anchor+anchor_language,n=3"
	@echo "== edge direct select n=2 (edge join ambiguous; direct select ok) =="
	cargo run --quiet -- tests/fixtures/grail.db "t=edge,n=2"
	@echo "== expected unsupported: repo+edge (ambiguous FKs) =="
	-cargo run --quiet -- tests/fixtures/grail.db "t=repo+edge,n=1"
	@echo "== expected unsupported: anchor+anchor_metric (column cap) =="
	-cargo run --quiet -- tests/fixtures/grail.db "t=anchor+anchor_metric,n=1"
