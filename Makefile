.PHONY: test test-grail test-shell build fmt check shell shorthand

test:
	cargo test

test-grail:
	cargo test grail -- --nocapture

test-shell:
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

# Shorthand against grail DB
shorthand-grail:
	@echo "== a=sc (schema) =="
	cargo run --quiet -- /Users/jarad/git/tmp1/grail-livive-net/build/grail.db "a=sc"
	@echo "== t=re,a=de (repo describe) =="
	cargo run --quiet -- /Users/jarad/git/tmp1/grail-livive-net/build/grail.db "t=re,a=de"
	@echo "== t=repo+commit_ev,n=2,a=ch (check FK join) =="
	cargo run --quiet -- /Users/jarad/git/tmp1/grail-livive-net/build/grail.db "t=repo+commit_ev,n=2,a=ch"
