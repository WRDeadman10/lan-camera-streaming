/**
 * @file super-admin-session.js
 * Keeps the super admin's session token for this tab. A room opened from the admin page gets a copy of it, so the server
 * recognises the super admin there.
 */

const TokenKey = 'lancam_super_admin_token';

export function getSuperAdminToken() {
  try {
    return sessionStorage.getItem(TokenKey) || '';
  } catch (err) {
    return '';
  }
}

export function setSuperAdminToken(token) {
  try {
    if (token) {
      sessionStorage.setItem(TokenKey, token);
    } else {
      sessionStorage.removeItem(TokenKey);
    }
  } catch (err) {
    // Storage unavailable (private mode): the session then ends with a reload.
  }
}
