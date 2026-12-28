import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/server/config.js';
import { Logger } from '../src/server/logger.js';
import { createServer } from '../src/server/server.js';
import { LatestReleaseResolver } from '../src/server/release-downloads.js';

const DriverRepo = 'WRDeadman10/DirectShow';
const HelperRepo = 'WRDeadman10/remote-control-helper';
const DriverPattern = /^lan-camera-setupv.+\.exe$/i;

function releaseResponse(repo, tag, assetNames) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      tag_name: tag,
      assets: assetNames.map((name) => ({
        name,
        browser_download_url: `https://github.com/${repo}/releases/download/${tag}/${name}`
      }))
    })
  };
}

function failureResponse(status) {
  return { ok: false, status, json: async () => ({}) };
}

test('resolver returns the matching asset of the latest release and caches it', async () => {
  let calls = 0;
  const resolver = new LatestReleaseResolver({
    fetchImpl: async (url) => {
      calls += 1;
      assert.equal(url, `https://api.github.com/repos/${DriverRepo}/releases/latest`);
      return releaseResponse(DriverRepo, '1.0.99', ['notes.txt', 'lan-camera-setupv1.0.99.exe']);
    }
  });

  const first = await resolver.resolve(DriverRepo, DriverPattern);
  const second = await resolver.resolve(DriverRepo, DriverPattern);
  assert.deepEqual(first, {
    url: `https://github.com/${DriverRepo}/releases/download/1.0.99/lan-camera-setupv1.0.99.exe`,
    name: 'lan-camera-setupv1.0.99.exe',
    tag: '1.0.99'
  });
  assert.deepEqual(second, first);
  assert.equal(calls, 1, 'second lookup must come from the cache');
});

test('resolver shares one request between concurrent lookups', async () => {
  let calls = 0;
  const resolver = new LatestReleaseResolver({
    fetchImpl: async () => {
      calls += 1;
      return releaseResponse(DriverRepo, '1.0.1', ['lan-camera-setupv1.0.1.exe']);
    }
  });
  await Promise.all([
    resolver.resolve(DriverRepo, DriverPattern),
    resolver.resolve(DriverRepo, DriverPattern),
    resolver.resolve(DriverRepo, DriverPattern)
  ]);
  assert.equal(calls, 1);
});

test('resolver returns null on HTTP errors, missing assets, network errors and bad repo names', async () => {
  const warnings = [];
  const logger = { warn: (message) => warnings.push(message) };

  assert.equal(await new LatestReleaseResolver({ logger, fetchImpl: async () => failureResponse(403) }).resolve(DriverRepo, DriverPattern), null);
  assert.equal(await new LatestReleaseResolver({ logger, fetchImpl: async () => releaseResponse(DriverRepo, '1.0.2', ['other.zip']) }).resolve(DriverRepo, DriverPattern), null);
  assert.equal(await new LatestReleaseResolver({ logger, fetchImpl: async () => { throw new Error('offline'); } }).resolve(DriverRepo, DriverPattern), null);
  assert.equal(await new LatestReleaseResolver({ logger, fetchImpl: async () => releaseResponse(DriverRepo, '1', ['lan-camera-setupv1.exe']) }).resolve('../evil', DriverPattern), null);
  assert.ok(warnings.length >= 3, 'failed lookups must be logged');
});

test('resolver ignores assets whose download URL is not on the requested repository', async () => {
  const resolver = new LatestReleaseResolver({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        tag_name: '9.9.9',
        assets: [{ name: 'lan-camera-setupv9.9.9.exe', browser_download_url: 'https://evil.example.com/lan-camera-setupv9.9.9.exe' }]
      })
    })
  });
  assert.equal(await resolver.resolve(DriverRepo, DriverPattern), null);
});

test('resolver remembers a failure briefly, then asks GitHub again', async () => {
  let now = 1000;
  let calls = 0;
  const resolver = new LatestReleaseResolver({
    now: () => now,
    failureTtlMs: 60000,
    logger: { warn: () => {} },
    fetchImpl: async () => {
      calls += 1;
      return calls === 1 ? failureResponse(500) : releaseResponse(DriverRepo, '1.0.3', ['lan-camera-setupv1.0.3.exe']);
    }
  });

  assert.equal(await resolver.resolve(DriverRepo, DriverPattern), null);
  assert.equal(await resolver.resolve(DriverRepo, DriverPattern), null);
  assert.equal(calls, 1, 'failure is cached so an outage does not hammer the GitHub API');
  now += 61000;
  const recovered = await resolver.resolve(DriverRepo, DriverPattern);
  assert.equal(recovered.tag, '1.0.3');
});

test('resolver keeps serving the last known release while GitHub is down', async () => {
  let now = 0;
  let healthy = true;
  const resolver = new LatestReleaseResolver({
    now: () => now,
    successTtlMs: 1000,
    logger: { warn: () => {} },
    fetchImpl: async () => (healthy ? releaseResponse(DriverRepo, '1.0.4', ['lan-camera-setupv1.0.4.exe']) : failureResponse(503))
  });

  assert.equal((await resolver.resolve(DriverRepo, DriverPattern)).tag, '1.0.4');
  healthy = false;
  now += 5000;
  assert.equal((await resolver.resolve(DriverRepo, DriverPattern)).tag, '1.0.4');
});

async function withServer(env, resolverFetch, run) {
  const config = loadConfig({ PORT: '3010', ...env });
  config.releaseResolver = new LatestReleaseResolver({ fetchImpl: resolverFetch, logger: { warn: () => {} } });
  const { httpServer } = createServer(config, new Logger('error'));
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  try {
    await run(`http://127.0.0.1:${httpServer.address().port}`);
  } finally {
    await new Promise((resolve) => httpServer.close(resolve));
  }
}

test('download routes redirect to the latest GitHub release assets of the driver and helper repos', async () => {
  const fetchImpl = async (url) => {
    if (url.includes(`/${DriverRepo}/`)) {
      return releaseResponse(DriverRepo, '2.0.0', ['lan-camera-setupv2.0.0.exe']);
    }
    return releaseResponse(HelperRepo, '2.0.0', ['control-helper-setup.exe']);
  };

  await withServer({}, fetchImpl, async (base) => {
    for (const route of ['/download/lan-camera-setup', '/download/lan-camera-setup.exe', '/download/lancam-vcam']) {
      const res = await fetch(`${base}${route}`, { redirect: 'manual' });
      assert.equal(res.status, 302, route);
      assert.equal(res.headers.get('location'), `https://github.com/${DriverRepo}/releases/download/2.0.0/lan-camera-setupv2.0.0.exe`);
      assert.equal(res.headers.get('cache-control'), 'no-store');
    }
    for (const route of ['/download/control-helper-setup', '/download/control-helper-setup.exe']) {
      const res = await fetch(`${base}${route}`, { redirect: 'manual' });
      assert.equal(res.status, 302, route);
      assert.equal(res.headers.get('location'), `https://github.com/${HelperRepo}/releases/download/2.0.0/control-helper-setup.exe`);
    }
  });
});

test('download routes honour DRIVER_RELEASE_REPO and HELPER_RELEASE_REPO overrides', async () => {
  const fetchImpl = async (url) => {
    assert.match(url, /\/repos\/acme\/(drv|hlp)\/releases\/latest$/);
    return url.includes('/acme/drv/')
      ? releaseResponse('acme/drv', '3.1.0', ['lan-camera-setupv3.1.0.exe'])
      : releaseResponse('acme/hlp', '3.1.0', ['control-helper-setup.exe']);
  };

  await withServer({ DRIVER_RELEASE_REPO: 'acme/drv', HELPER_RELEASE_REPO: 'acme/hlp' }, fetchImpl, async (base) => {
    const driver = await fetch(`${base}/download/lan-camera-setup`, { redirect: 'manual' });
    assert.equal(driver.headers.get('location'), 'https://github.com/acme/drv/releases/download/3.1.0/lan-camera-setupv3.1.0.exe');
    const helper = await fetch(`${base}/download/control-helper-setup`, { redirect: 'manual' });
    assert.equal(helper.headers.get('location'), 'https://github.com/acme/hlp/releases/download/3.1.0/control-helper-setup.exe');
  });
});

test('download routes never redirect when DOWNLOADS_FROM_GITHUB=false', async () => {
  let lookups = 0;
  await withServer({ DOWNLOADS_FROM_GITHUB: 'false' }, async () => {
    lookups += 1;
    return releaseResponse(DriverRepo, '2.0.0', ['lan-camera-setupv2.0.0.exe']);
  }, async (base) => {
    const res = await fetch(`${base}/download/lan-camera-setup`, { redirect: 'manual' });
    assert.notEqual(res.status, 302);
    await res.arrayBuffer();
  });
  assert.equal(lookups, 0);
});

test('download routes fall back to the local copy (never a redirect) when GitHub is unreachable', async () => {
  await withServer({}, async () => { throw new Error('offline'); }, async (base) => {
    for (const route of ['/download/lan-camera-setup', '/download/control-helper-setup']) {
      const res = await fetch(`${base}${route}`, { redirect: 'manual' });
      assert.notEqual(res.status, 302, route);
      assert.ok(res.status === 200 || res.status === 404, `${route} answered ${res.status}`);
      await res.arrayBuffer();
    }
  });
});

test('CSP frame-src allows the GitHub release hosts so the hidden download frame can follow the redirect', async () => {
  await withServer({}, async () => failureResponse(500), async (base) => {
    const res = await fetch(`${base}/health`);
    const csp = res.headers.get('content-security-policy');
    const frameSrc = csp.split(';').map((part) => part.trim()).find((part) => part.startsWith('frame-src'));
    assert.ok(frameSrc.includes('https://github.com'));
    assert.ok(frameSrc.includes('https://*.githubusercontent.com'));
  });
});

test('the pages learn the versions of the latest releases, and nothing when GitHub is not used', async () => {
  const releaseResolver = {
    resolve: async (repo) => (repo === HelperRepo ? { url: '', name: '', tag: 'v1.0.60' } : null)
  };
  for (const [downloadsFromGithub, expected] of [['true', { helper: '1.0.60', driver: null }], ['false', { helper: null, driver: null }]]) {
    const config = loadConfig({ PORT: '3010', ACCESS_PIN: 'testpass', DOWNLOADS_FROM_GITHUB: downloadsFromGithub });
    config.releaseResolver = releaseResolver;
    const { httpServer } = createServer(config, new Logger('error'));
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    try {
      const response = await fetch(`http://127.0.0.1:${httpServer.address().port}/api/component-releases`);
      assert.deepEqual(await response.json(), expected);
    } finally {
      await new Promise((resolve) => httpServer.close(resolve));
    }
  }
});
