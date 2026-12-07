.PHONY: test test-grail build fmt check shell

test:
	cargo test

test-grail:
	cargo test grail -- --nocapture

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
