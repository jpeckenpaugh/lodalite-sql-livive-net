.PHONY: test test-grail test-shell build fmt check shell

DB ?= tests/fixtures/happy_v0.db
GRAIL_DB ?= /Users/jarad/git/tmp1/grail-livive-net/build/grail.db

test:
	cargo test

test-grail:
	GRAIL_DB=$(GRAIL_DB) cargo test grail -- --nocapture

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

# Non-interactive shell smoke test (piped commands). Usage: make test-shell DB=tests/fixtures/happy_v0.db
test-shell:
	printf 'a=hello\na=schema\nt=users,n=2\nquit\n' | cargo run --quiet --bin shell -- $(DB)
