FROM rust:1.83-slim AS builder

WORKDIR /app
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN cargo build --release --locked --bin lodalite-sql

FROM debian:bookworm-slim

COPY --from=builder /app/target/release/lodalite-sql /usr/local/bin/lodalite-sql
ENTRYPOINT ["lodalite-sql"]
