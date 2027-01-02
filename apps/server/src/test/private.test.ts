/** Private tabs and the online timeline, as rules rather than over a socket. */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import {
  openInMemoryForTests,
  createUser,
  getTabRow,
  grantTab,
  insertTab,
  isPrivateTab,
  lastClosedTab,
  markTabClosed,
  setTabPrivate,
} from '../db.js';
import { canCloseTab, canControlTab, canKnowTab, canRenameTab, canViewTab, effectivePermission } from '../auth/permissions.js';
import { onlineSpans } from '../activity.js';

const make = (name: string, role: 'admin' | 'user' | 'viewer') => createUser(name, 'password123', role) as never as { id: string; role: typeof role };
let admin: ReturnType<typeof make>, owner: ReturnType<typeof make>, other: ReturnType<typeof make>, viewer: ReturnType<typeof make>;
const TAB = 'tab_PRIVATE';
const row = (id: string, createdBy: string, isPrivate: boolean) =>
  insertTab({ id, browserId: 'b', targetId: null, label: null, url: `https://${id}.example/`, title: '', createdBy, private: isPrivate });

before(() => {
  openInMemoryForTests();
  [admin, owner, other, viewer] = [make('a', 'admin'), make('o', 'user'), make('x', 'user'), make('v', 'viewer')];
  row(TAB, owner.id, true);
});

test('private: only the owner can see or use it, whatever was granted', () => {
  grantTab(TAB, other.id, 'control');
  assert.equal(effectivePermission(owner, TAB), 'admin');
  for (const who of [admin, other, viewer]) {
    assert.equal(effectivePermission(who, TAB), null);
    assert.equal(canViewTab(who, TAB), false);
    assert.equal(canControlTab(who, TAB), false);
    assert.equal(canRenameTab(who, TAB, owner.id), false);
  }
});

test('private: an admin knows it exists and may close it, nobody else', () => {
  assert.ok(canKnowTab(admin, TAB) && canCloseTab(admin, TAB, owner.id));
  assert.ok(canKnowTab(owner, TAB) && canCloseTab(owner, TAB, owner.id));
  assert.equal(canKnowTab(other, TAB) || canCloseTab(other, TAB, owner.id), false);
});

test('private: turning it on forgets who was let in before', () => {
  row('tab_ONOFF', owner.id, false);
  grantTab('tab_ONOFF', other.id, 'control');
  assert.equal(effectivePermission(other, 'tab_ONOFF'), 'control');
  setTabPrivate('tab_ONOFF', owner.id, true);
  assert.equal(isPrivateTab('tab_ONOFF'), true);
  setTabPrivate('tab_ONOFF', owner.id, false);
  assert.equal(effectivePermission(other, 'tab_ONOFF'), 'view');
});

test('private: "reopen closed tab" never opens somebody else’s', () => {
  row('tab_PUBLIC', other.id, false);
  markTabClosed('tab_PUBLIC');
  row('tab_SECRET', owner.id, true);
  markTabClosed('tab_SECRET');
  // Same millisecond is possible; the private one is what must never win for others.
  assert.equal(lastClosedTab(other.id)?.id, 'tab_PUBLIC');
  assert.equal(lastClosedTab(admin.id)?.id, 'tab_PUBLIC');
});

test('a closed tab keeps its address only while it is the one to reopen', () => {
  const close = (id: string, createdBy: string, isPrivate: boolean) => {
    row(id, createdBy, isPrivate);
    markTabClosed(id);
  };
  const address = (id: string) => getTabRow(id)!.url;
  close('tab_ONE', owner.id, false);
  close('tab_MINE', owner.id, true);
  close('tab_THEIRS', other.id, true);
  assert.ok(address('tab_ONE') && address('tab_MINE') && address('tab_THEIRS'), 'each is still somebody’s to reopen');

  close('tab_TWO', other.id, false);
  assert.equal(address('tab_ONE'), '', 'anyone can reopen the newest ordinary tab, so the one before it is forgotten');
  close('tab_MINE2', owner.id, true);
  assert.equal(address('tab_MINE'), '');
  assert.ok(address('tab_THEIRS'), 'somebody else’s private tab is not affected');
  assert.ok(address('tab_TWO'));
});

test('timeline: overlapping windows are one stretch, and a restart ends it', () => {
  const e = (at: number, action: string, user_id: string | null = 'u') => ({ at, action, user_id });
  assert.deepEqual(
    onlineSpans([e(10, 'user.connect'), e(20, 'user.connect'), e(30, 'user.disconnect'), e(40, 'user.disconnect')], 0, 100),
    [{ userId: 'u', from: 10, to: 40 }],
  );
  // The server died: no disconnect was written. Online until the last thing it logged.
  assert.deepEqual(
    onlineSpans([e(10, 'user.connect'), e(25, 'tab.create'), e(60, 'server.start', null), e(70, 'user.connect')], 0, 100),
    [{ userId: 'u', from: 10, to: 25 }, { userId: 'u', from: 70, to: 100 }],
  );
  // Here since before the window opened.
  assert.deepEqual(onlineSpans([e(10, 'user.connect'), e(60, 'user.disconnect')], 50, 100), [{ userId: 'u', from: 50, to: 60 }]);
  assert.deepEqual(onlineSpans([e(10, 'user.connect'), e(20, 'user.disconnect')], 50, 100), []);
});
