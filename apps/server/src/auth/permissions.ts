/**
 * Server-authoritative authorization. Every WebSocket message and REST route
 * asks these functions; the frontend hiding a button is never the control.
 */
import { ROLE_RANK, permits, type Role, type TabPermission } from '@orbit/protocol';
import { config } from '../config.js';
import { getTabGrant, isPrivateTab, privateTabOwner, tabOwner } from '../db.js';

export type Capability =
  | 'tab.create'
  | 'tab.close'
  | 'tab.rename'
  | 'tab.navigate'
  | 'browser.restart'
  | 'user.manage'
  | 'presence.viewAll'
  | 'input.send';

const ROLE_CAPS: Record<Role, Capability[]> = {
  admin: [
    'tab.create',
    'tab.close',
    'tab.rename',
    'tab.navigate',
    'browser.restart',
    'user.manage',
    'presence.viewAll',
    'input.send',
  ],
  user: ['tab.create', 'tab.close', 'tab.rename', 'tab.navigate', 'presence.viewAll', 'input.send'],
  viewer: ['presence.viewAll'],
};

export const roleCan = (role: Role, cap: Capability): boolean => ROLE_CAPS[role].includes(cap);

/**
 * Effective permission of a user on a tab, or null when they may not see it:
 *   private tab           -> nothing, unless it is theirs. Not even for an admin.
 *   admin role            -> admin on everything
 *   explicit grant        -> that grant
 *   owner of the tab      -> admin on it (so they can hand control out)
 *   someone else's tab    -> view  (TAB_OWNERSHIP, the default)
 *   otherwise             -> DEFAULT_TAB_PERMISSION for `user`, view for `viewer`
 * A viewer is then capped at 'view' whatever the grant says, so "viewer cannot
 * send input" holds even if someone grants them control by mistake.
 */
export function effectivePermission(
  user: { id: string; role: Role },
  tabId: string,
): TabPermission | null {
  if (isPrivateTab(tabId)) {
    if (privateTabOwner(tabId) !== user.id) return null;
    return user.role === 'viewer' ? 'view' : 'admin';
  }
  if (user.role === 'admin') return 'admin';
  const grant = getTabGrant(tabId, user.id);
  if (user.role === 'viewer') return 'view';
  if (grant) return grant;
  if (config.tabOwnership) {
    const owner = tabOwner(tabId);
    // 'admin' rather than 'control': the owner is who grants access to others,
    // and that is a tab-admin capability.
    if (owner) return owner === user.id ? 'admin' : 'view';
  }
  return config.defaultTabPermission;
}

export function canControlTab(user: { id: string; role: Role }, tabId: string): boolean {
  return roleCan(user.role, 'input.send') && permits(effectivePermission(user, tabId), 'control');
}

export function canViewTab(user: { id: string; role: Role }, tabId: string): boolean {
  return permits(effectivePermission(user, tabId), 'view');
}

/**
 * May this user be told the tab exists? An admin may, even when it is private:
 * they have to be able to account for every tab, and to close one.
 */
export function canKnowTab(user: { id: string; role: Role }, tabId: string): boolean {
  return user.role === 'admin' || canViewTab(user, tabId);
}

/** Only tab admins (or role admins) may close/rename a tab someone else owns. */
export function canAdminTab(user: { id: string; role: Role }, tabId: string): boolean {
  return permits(effectivePermission(user, tabId), 'admin');
}

/**
 * May this user close the tab?
 *
 * Ownership restricts a tab that *has* an owner. A tab nobody claimed - one an
 * extension opened for itself, or a redirect that arrived with no attribution -
 * stays everybody's, so the person looking at it can close it. Without this the
 * rule read "only the owner may close it" and quietly meant "only a role admin
 * may close it", which is how an extension's tab became impossible to get rid of.
 */
export function canCloseTab(user: { id: string; role: Role }, tabId: string, ownerId: string | null): boolean {
  if (user.role === 'admin' || canAdminTab(user, tabId)) return true;
  if (isPrivateTab(tabId) || (config.tabOwnership && ownerId)) return false;
  return roleCan(user.role, 'tab.close');
}

/** Same shape for the label: the owner's to organise, anyone's if unowned. */
export function canRenameTab(user: { id: string; role: Role }, tabId: string, ownerId: string | null): boolean {
  if (canAdminTab(user, tabId)) return true;
  if (isPrivateTab(tabId) || (config.tabOwnership && ownerId)) return false;
  return canControlTab(user, tabId) && roleCan(user.role, 'tab.rename');
}

export const outranks = (a: Role, b: Role) => ROLE_RANK[a] > ROLE_RANK[b];
