.PHONY: test test-grail build fmt check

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
