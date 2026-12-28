/**
 * @file component-versions.js
 * Compares the installed control helper with the latest release, so the page can offer the newer one.
 */

const VersionPattern = /^v?(\d+)\.(\d+)\.(\d+)$/;

function parseVersion(text) {
  const match = VersionPattern.exec(text || '');
  return match ? match.slice(1).map(Number) : null;
}

/**
 * @param {string|undefined} installed - Helpers up to 1.0.48 do not report their version, so an unknown one may be outdated
 * @param {string|null} latest - null when the latest release is not known
 * @returns {boolean}
 */
export function isUpdateAvailable(installed, latest) {
  const latestParts = parseVersion(latest);
  if (!latestParts) {
    return false;
  }
  const installedParts = parseVersion(installed);
  if (!installedParts) {
    return true;
  }
  const index = latestParts.findIndex((part, position) => part !== installedParts[position]);
  return index !== -1 && latestParts[index] > installedParts[index];
}

let latestVersions = null;

/** @returns {Promise<{ helper: string|null, driver: string|null }>} Versions of the latest releases, asked once per page */
export function fetchLatestVersions() {
  if (!latestVersions) {
    latestVersions = fetch('/api/component-releases')
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
      .catch(() => {
        latestVersions = null; // asked again next time
        return { helper: null, driver: null };
      });
  }
  return latestVersions;
}
