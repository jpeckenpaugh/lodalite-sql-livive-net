.PHONY: test build fmt check test-grail

GRAIL_DB ?= /Users/jarad/git/tmp1/grail-livive-net/build/grail.db

test:
	cargo test

test-grail:
	test -f "$(GRAIL_DB)" || (echo "missing GRAIL_DB=$(GRAIL_DB)" && exit 1)
	GRAIL_DB="$(GRAIL_DB)" cargo test grail_smoke_when_available -- --nocapture

build:
	cargo build

fmt:
	cargo fmt

check:
	cargo fmt --check
	cargo test
