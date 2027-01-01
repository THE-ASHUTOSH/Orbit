/** Opening a database made by an older version, and what survives a restart. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'orbit-migrate-'));
const file = path.join(dir, 'app.db');
Object.assign(process.env, { LOG_LEVEL: 'error', DATA_DIR: dir, DATABASE_URL: `file:${file}`, SESSION_SECRET: 'x'.repeat(32) });
const { openDatabase, closeDatabase, getTabRow, insertTab, isPrivateTab, privateTabOwner } = await import('../db.js');

test('an older database gains private tabs, and they stay private over a restart', (t) => {
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE tabs (id TEXT PRIMARY KEY, browser_id TEXT NOT NULL, target_id TEXT, label TEXT,
    url TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, closed_at INTEGER, created_by TEXT);
    INSERT INTO tabs (id, browser_id, url, created_at) VALUES ('tab_OLD', 'b', 'https://old.example/', 1)`);
  old.close();

  openDatabase();
  assert.equal(getTabRow('tab_OLD')?.url, 'https://old.example/');
  assert.equal(isPrivateTab('tab_OLD'), false);
  insertTab({ id: 'tab_NEW', browserId: 'b', targetId: null, label: null, url: '', title: '', createdBy: 'user_1', private: true });
  closeDatabase();

  openDatabase();
  assert.equal(privateTabOwner('tab_NEW'), 'user_1');
  closeDatabase();
});
