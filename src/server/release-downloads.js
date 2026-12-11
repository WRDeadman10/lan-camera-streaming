/**
 * @file release-downloads.js
 * Resolves the download URL of an installer attached to the LATEST GitHub release of a repository, so the web UI always
 * offers the newest published build without anyone copying files into dist/ on the server.
 *
 * Only the asset URL is resolved here; the browser downloads it straight from GitHub (the server never proxies the bytes).
 * Results are cached because the unauthenticated GitHub API allows only 60 requests/hour per IP.
 */

const RepoPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DefaultSuccessTtlMs = 10 * 60 * 1000;
const DefaultFailureTtlMs = 60 * 1000;
const DefaultTimeoutMs = 5000;

export class LatestReleaseResolver {
  /**
   * @param {object} [options]
   * @param {typeof fetch} [options.fetchImpl]
   * @param {number} [options.successTtlMs] how long a resolved release is reused
   * @param {number} [options.failureTtlMs] how long a failed lookup is remembered before GitHub is asked again
   * @param {number} [options.timeoutMs] per-request timeout
   * @param {{warn: Function, debug?: Function}} [options.logger]
   * @param {() => number} [options.now]
   */
  constructor(options = {}) {
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.successTtlMs = options.successTtlMs ?? DefaultSuccessTtlMs;
    this.failureTtlMs = options.failureTtlMs ?? DefaultFailureTtlMs;
    this.timeoutMs = options.timeoutMs ?? DefaultTimeoutMs;
    this.logger = options.logger || null;
    this.now = options.now || Date.now;
    this.cache = new Map();
    this.inFlight = new Map();
  }

  /**
   * @param {string} repo "owner/name"
   * @param {RegExp} assetPattern matches the asset file name to download
   * @returns {Promise<{url: string, name: string, tag: string} | null>} null when GitHub cannot be reached or the release has no matching asset
   */
  async resolve(repo, assetPattern) {
    if (typeof repo !== 'string' || !RepoPattern.test(repo) || typeof this.fetchImpl !== 'function') {
      return null;
    }

    const key = `${repo}|${assetPattern.source}`;
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > this.now()) {
      return cached.value;
    }

    const pending = this.inFlight.get(key);
    if (pending) {
      return pending;
    }

    const lookup = this._lookup(repo, assetPattern)
      .catch((err) => {
        this._warn(`Latest release lookup for ${repo} failed: ${err.message}`);
        return null;
      })
      .then((value) => {
        if (value === null && cached && cached.value) {
          // GitHub is unreachable right now: keep serving the last release we saw instead of falling back to a stale local file.
          this.cache.set(key, { value: cached.value, expiresAt: this.now() + this.failureTtlMs });
          return cached.value;
        }
        this.cache.set(key, { value, expiresAt: this.now() + (value ? this.successTtlMs : this.failureTtlMs) });
        return value;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });

    this.inFlight.set(key, lookup);
    return lookup;
  }

  async _lookup(repo, assetPattern) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response;
    try {
      response = await this.fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'lan-camera-streaming-server',
          'X-GitHub-Api-Version': '2022-11-28'
        },
        signal: controller.signal
      });
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      throw new Error(`GitHub API answered HTTP ${response.status}`);
    }

    const release = await response.json();
    const assets = release && Array.isArray(release.assets) ? release.assets : [];
    const downloadPrefix = `https://github.com/${repo}/releases/download/`;
    for (const asset of assets) {
      if (!asset || typeof asset.name !== 'string' || typeof asset.browser_download_url !== 'string') {
        continue;
      }
      if (!assetPattern.test(asset.name) || !asset.browser_download_url.startsWith(downloadPrefix)) {
        continue;
      }
      return { url: asset.browser_download_url, name: asset.name, tag: String(release.tag_name || '') };
    }

    throw new Error(`release ${release && release.tag_name ? release.tag_name : '(unknown)'} has no asset matching ${assetPattern}`);
  }

  _warn(message) {
    if (this.logger && typeof this.logger.warn === 'function') {
      this.logger.warn(message);
    }
  }
}

/**
 * Express handler that redirects to the latest GitHub release asset, or calls next() so the local dist/embedded copy
 * can answer when GitHub is disabled, unreachable or has no matching asset.
 * @param {LatestReleaseResolver} resolver
 * @param {string} repo
 * @param {RegExp} assetPattern
 */
export function createLatestReleaseRedirect(resolver, repo, assetPattern) {
  return async (req, res, next) => {
    try {
      const asset = await resolver.resolve(repo, assetPattern);
      if (!asset) {
        next();
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      res.redirect(302, asset.url);
    } catch (err) {
      next(err);
    }
  };
}
