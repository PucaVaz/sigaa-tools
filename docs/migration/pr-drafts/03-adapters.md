# Read cached deadlines without changing SQLite

Head: migration/03-adapters
Base: migration/02-foundation
Reference: 56cfa261502cb13b8125259b0aa30e4ce47b2c1e
Status: local proposal only; no remote PR or merge authorized.

## Changes
Read-only explicit-path repository and real temp SQLite tests.

## Reviewer instructions
Review parameter binding, row ordering, nulls and read-only behavior. No HTTP or auth adapter.

## Verification
See ../review-packet.md and ../tdd-ledger.md for actual commands/results.
