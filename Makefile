.PHONY: test build fmt check

test:
	cargo test

build:
	cargo build

fmt:
	cargo fmt

check:
	cargo fmt --check
	cargo test
