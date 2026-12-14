// The connection's busy timeout (src/store/db.mjs): how long a statement waits for another
// connection's write lock before it gives up. A rebuild holds the write lock for seconds, so a
// short default turns a busy moment into a failed build (CONTRACTS.md §7).
//
// The lock is always held by a separate process (tests/lock-holder.mjs): node:sqlite's busy wait
// blocks the event loop, so a timer in this process could never release it.
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, setBusyTimeout } from '../../src/store/db.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOLDER = path.resolve(HERE, '..', 'lock-holder.mjs');
// `{ child, exited }`: a close listener added after the process ended never fires.
const children = [];
const dirs = [];
afterEach(async () => {
  for (const { child, exited } of children.splice(0)) {
    if (exited.value) continue;
    child.kill();
    await new Promise((resolve) => child.once('close', resolve));
  }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { force: true, recursive: true, maxRetries: 10, retryDelay: 50 });
});

function tempDatabase() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-busy-'));
  dirs.push(dir);
  const file = path.join(dir, 'graph.db');
  const db = openDatabase(file);
  // schema.sql already created `meta` (key, value): the lock holder writes into it.
  db.exec('CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, v TEXT)');
  db.close();
  return file;
}

// Resolves once another process holds the write lock (and has rolled back after `holdMs`).
function holdLock(file, holdMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOLDER, file, String(holdMs)], { stdio: ['ignore', 'pipe', 'pipe'] });
    const exited = { value: false };
    child.once('close', () => {
      exited.value = true;
    });
    children.push({ child, exited });
    let err = '';
    child.stderr.on('data', (chunk) => (err += chunk));
    child.once('error', reject);
    child.stdout.once('data', (chunk) => {
      if (/locked/.test(String(chunk))) resolve(child);
      else reject(new Error(`lock holder said: ${String(chunk)}`));
    });
    child.once('close', (code) => {
      if (code !== 0 && code !== null) reject(new Error(`lock holder exited ${code}: ${err.slice(0, 200)}`));
    });
  });
}

describe('the busy timeout', () => {
  test('a write waits for the other process while it holds the lock, and gives up with "database is locked" after it', async () => {
    const file = tempDatabase();
    // Released after 800 ms: a 3 s timeout rides it out.
    await holdLock(file, 800);
    const db = openDatabase(file);
    setBusyTimeout(db, 3000);
    const t0 = Date.now();
    db.exec("INSERT INTO t (v) VALUES ('ours')");
    const waited = Date.now() - t0;
    assert.ok(waited >= 700, `waited ${waited} ms for the lock`);
    db.close();

    // Held for 10 s with a 300 ms timeout: the write fails, after about the timeout.
    await holdLock(file, 10_000);
    const second = openDatabase(file);
    setBusyTimeout(second, 300);
    const started = Date.now();
    assert.throws(() => second.exec("INSERT INTO t (v) VALUES ('blocked')"), /database is locked/);
    const failedAfter = Date.now() - started;
    assert.ok(failedAfter >= 280 && failedAfter < 3000, `failed after ${failedAfter} ms`);
    second.close();
  });

  test('setBusyTimeout sets the pragma on the connection, and rejects anything but the documented values', () => {
    const db = openDatabase(tempDatabase());
    setBusyTimeout(db, 4500);
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout, 4500);
    assert.throws(() => setBusyTimeout(db, 0), /"ms" must be an integer >= 1/);
    assert.throws(() => setBusyTimeout(db, 1.5), /"ms" must be an integer >= 1/);
    assert.throws(() => setBusyTimeout(db, '5000'), /"ms" must be an integer >= 1/);
    db.close();
  });
});
