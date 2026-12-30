// Older Chromium builds expose setAccessLevel on session but not local.
// Ordinary preferences can still load. Saving credentials requires protection.
export async function restrictStorageAccess(area) {
  try {
    if (typeof area?.setAccessLevel !== 'function') return false;
    const pending = area.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    if (typeof pending?.then !== 'function') return false;
    await pending;
    return true;
  } catch {
    return false;
  }
}
