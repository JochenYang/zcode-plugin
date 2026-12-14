#!/usr/bin/env node
// Holds the write lock of a SQLite database in a SEPARATE process, then releases it after N ms.
// node:sqlite's busy wait blocks the event loop, so a timer in the same process that waits for the
// lock can never fire: a test that proves the busy timeout works needs the lock held by another
// process (this one).
//   node tests/lock-holder.mjs <db file> <hold ms> [table]
// Prints "locked" on stdout once the write lock is held; exits 0 after the rollback.
import { DatabaseSync } from 'node:sqlite';

const [, , file, holdMs = '1000', table = 'meta'] = process.argv;
if (!file) {
  process.stderr.write('usage: node tests/lock-holder.mjs <db file> <hold ms> [table]\n');
  process.exit(2);
}
const db = new DatabaseSync(file);
db.exec('PRAGMA busy_timeout = 30000');
db.exec('BEGIN IMMEDIATE');
// One committed row inside the transaction, so the WAL holds frames while the lock is out.
try {
  db.exec(`INSERT INTO ${table} (key, value) VALUES ('lock-holder', '1') ON CONFLICT(key) DO UPDATE SET value = '1'`);
} catch {
  // a table without (key, value): the open transaction is the lock anyway
}
process.stdout.write('locked\n');
setTimeout(() => {
  db.exec('ROLLBACK');
  db.close();
  process.exit(0);
}, Number(holdMs));
