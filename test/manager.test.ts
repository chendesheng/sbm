import * as externalCore from '../src/external-core';
import { describe, test, expect, afterEach, spyOn } from 'bun:test';
import { mkdtemp, mkdir, open, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { Paths, type Runner, type Result, run, exists, withLock } from '../src/system';
import { Service, plist } from '../src/service';
import { launchdLogArguments } from '../src/hosts/launchd-logs';
import { HELP, parseArgs } from '../src/args';
import { install, selectAsset, withPreparedInstall, activatePreparedInstall, activatePreparedAsUser } from '../src/install';
import { findUpdate, releaseEndpoint, type Fetcher } from '../src/releases';
import type { Downloader } from '../src/download';

const directories: string[] = [];
afterEach(async () => { for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true }); });
const ok = (stdout = ''): Result => ({ code: 0, stdout, stderr: '' });
const fail = (stderr: string): Result => ({ code: 1, stdout: '', stderr });

async function fixture() {
  const base = await mkdtemp(join(tmpdir(), 'sbm-test-')); directories.push(base);
  const paths = Paths.macos(join(base, 'app & data'), join(base, 'boot'));
  await paths.prepare();
  const calls: string[][] = [];
  let loaded = false, pid = 0, launches = 0, rejectLaunches = 0;
  let rejectCheck = false;
  const runner: Runner = async (args) => {
    calls.push(args);
    if (args[0] === '/bin/launchctl') {
      if (args[1] === 'print') return loaded ? ok(`state = running\npid = ${pid}\n`) : fail('Could not find service');
      if (args[1] === 'bootout') { loaded = false; return ok(); }
      if (args[1] === 'bootstrap') {
        launches++;
        if (rejectLaunches > 0) { rejectLaunches--; return fail('simulated launch failure'); }
        loaded = true; pid = 100 + launches; return ok();
      }
      return ok();
    }
    if (args[0] === '/usr/bin/tar') return run(args);
    if (args[1] === 'version') return ok(`sing-box version ${(await readFile(args[0], 'utf8')).trim()}\n`);
    if (args[1] === 'check') return rejectCheck ? fail('invalid config') : ok();
    throw new Error(`Unexpected command: ${args}`);
  };
  const service = new Service(paths, runner, { attempts: 4, interval: 1, stableSamples: 1 });
  await writeFile(paths.core, '1.0.0', { mode: 0o755 });
  await writeFile(paths.config, '{"old":true}', { mode: 0o600 });
  return { base, paths, service, calls, get launches() { return launches; }, set rejectLaunches(n: number) { rejectLaunches = n; }, set rejectCheck(b: boolean) { rejectCheck = b; } };
}
async function releaseFixture(f: Awaited<ReturnType<typeof fixture>>, version = '1.1.0') {
  const folder = `sing-box-${version}-darwin-arm64`;
  const archiveRoot = join(f.base, 'archive');
  await mkdir(join(archiveRoot, folder), { recursive: true });
  await writeFile(join(archiveRoot, folder, 'sing-box'), version);
  const archive = join(f.base, 'fixture.tar.gz');
  const result = await run(['/usr/bin/tar', '-czf', archive, '-C', archiveRoot, folder]);
  expect(result.code).toBe(0);
  const bytes = await readFile(archive);
  const metadata = { tag_name: `v${version}`, draft: false, prerelease: false, assets: [{
    name: `${folder}.tar.gz`, digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
    browser_download_url: `https://github.com/SagerNet/sing-box/releases/download/v${version}/${folder}.tar.gz`,
  }] };
  const fetcher: Fetcher = async () => Response.json(metadata);
  const downloader: Downloader = async (_url, destination) => { await writeFile(destination, bytes); };
  return { metadata, fetcher, downloader, bytes };
}
describe('arguments', () => {
  test('upgrade retains its operation and accepts the same version option', () => {
    expect(parseArgs(['upgrade', '--version', '1.14.4'])).toEqual({ command: 'upgrade', value: '1.14.4' });
  });
  test('exit accepts exactly five choices and rejects the removed commands', () => {
    for (const exit of ['direct', 'office', 'dmit', 'japan', 'la'] as const) expect(parseArgs(['exit', exit])).toEqual({ command: 'exit', exit });
    for (const args of [['exit'], ['exit', 'off'], ['exit', 'direct', 'extra'], ['pause'], ['pause', '--help'], ['proxy'], ['proxy', 'on'], ['proxy', 'off']])
      expect(() => parseArgs(args)).toThrow();
    expect(HELP).toContain('sbm exit direct');
    expect(HELP.indexOf('sbm exit office')).toBeGreaterThan(HELP.indexOf('sbm exit direct'));
    expect(HELP.indexOf('sbm exit office')).toBeLessThan(HELP.indexOf('sbm exit dmit|japan|la'));
    expect(HELP).toContain('sbm exit dmit|japan|la');
    expect(HELP).not.toContain('pause');
    expect(HELP).not.toContain('sbm proxy');
  });
  test('accepts stop and rejects removed and malformed commands', () => {
    expect(parseArgs(['stop'])).toEqual({ command: 'stop', value: undefined });
    for (const args of [['logs'], ['stop', '--config', 'a'], ['start', '--config'], ['pause', '--config', 'a'], ['install', '--config', 'a']]) expect(() => parseArgs(args)).toThrow();
    expect(parseArgs(['start'])).toEqual({ command: 'start', value: undefined });
  });
});
describe('service', () => {
  test('start never installs a missing core', async () => {
    const f = await fixture(); await rm(f.paths.core);
    await expect(f.service.start()).rejects.toThrow('sbm install'); expect(f.calls).toEqual([]);
  });
  test('requires the first configuration', async () => {
    const f = await fixture(); await rm(f.paths.config);
    await expect(f.service.start()).rejects.toThrow('--config'); expect(f.launches).toBe(0);
  });
  test('exit selections cannot start a stopped service, even with setup authorization', async () => {
    const f = await fixture();
    await expect(f.service.setDirectRouting(false)).rejects.toThrow('sbm start');
    await expect(f.service.setDirectRouting(true, true)).rejects.toThrow('sbm start');
    expect(f.launches).toBe(0);
  });
  test('repeated start and lifecycle stop do not duplicate launches; boot setting survives', async () => {
    const f = await fixture();
    await f.service.enable(); expect((await f.service.state()).loaded).toBe(false);
    await f.service.start(); expect(await f.service.start()).toContain('already running'); expect(f.launches).toBe(1);
    await f.service.stop(); await f.service.stop(); expect(await exists(f.paths.bootPlist)).toBe(true);
    await f.service.start(); await f.service.disable(); expect((await f.service.state()).pid).toBeDefined();
    expect(await exists(f.paths.bootPlist)).toBe(false);
  });
  test('invalid new configuration leaves running service and saved config untouched', async () => {
    const f = await fixture(); await f.service.start();
    const input = join(f.base, 'input.json'); await writeFile(input, '{}'); f.rejectCheck = true;
    await expect(f.service.start(input)).rejects.toThrow('invalid config');
    expect(f.launches).toBe(1); expect((await f.service.state()).pid).toBeDefined();
    expect(await readFile(f.paths.config, 'utf8')).toBe('{"old":true}');
  });
  test('different configuration is copied with protected permissions; source remains untouched', async () => {
    const f = await fixture(); await f.service.start();
    const input = join(f.base, 'input.json'); await writeFile(input, '{"new":true}');
    await f.service.start(input);
    expect(f.launches).toBe(2); expect(await readFile(f.paths.config, 'utf8')).toBe('{"new":true}');
    expect(await readFile(input, 'utf8')).toBe('{"new":true}');
    expect(await readFile(`${f.paths.config}.previous`, 'utf8')).toBe('{"old":true}');
    expect((await stat(f.paths.config)).mode & 0o777).toBe(0o600);
  });
  test('failed replacement restores config and previous running state', async () => {
    const f = await fixture(); await f.service.start(); f.rejectLaunches = 1;
    const input = join(f.base, 'input.json'); await writeFile(input, '{}');
    await expect(f.service.start(input)).rejects.toThrow('restored');
    expect(await readFile(f.paths.config, 'utf8')).toBe('{"old":true}'); expect((await f.service.state()).pid).toBeDefined();
  });
  test('does not hide launchctl permission errors as stopped', async () => {
    const f = await fixture(); const service = new Service(f.paths, async () => fail('Operation not permitted'));
    await expect(service.state()).rejects.toThrow('Cannot read');
  });
  test('startup timeout reports an unhealthy service', async () => {
    const f = await fixture();
    const runner: Runner = async args => args[1] === 'print' ? ok('state = waiting\n') : f.service.runner(args);
    const service = new Service(f.paths, runner, { attempts: 2, interval: 1, stableSamples: 1 });
    await expect(service.launch()).rejects.toThrow('did not remain running');
  });
  test('reports an explicitly configured core log path', async () => {
    const f = await fixture();
    await writeFile(f.paths.config, '{"log":{"output":"logs/core.log"}}');
    expect(await f.service.configuredLogPath()).toBe(join(f.paths.base, 'logs/core.log'));
  });
  test('plist quotes paths and includes rotation on service start and at boot', async () => {
    const f = await fixture(); const xml = plist(f.paths);
    expect(xml).toContain('app &amp; data'); expect(xml).toContain('<string>run</string>'); expect(xml).toContain('exec &quot;$@&quot;');
    await mkdir(f.paths.bootDir);
    await writeFile(f.paths.bootPlist, 'previous launch definition');
    await f.service.start();
    expect(await readFile(f.paths.plist, 'utf8')).toBe(xml);
    expect(await readFile(f.paths.bootPlist, 'utf8')).toBe(xml);
  });
  test.skipIf(process.platform !== 'darwin')('rotation preserves the append descriptor, keeps two private archives and leaves small logs in place', async () => {
    const { paths } = await fixture();
    const [shell, flag, , , rotate] = launchdLogArguments(paths.stdout, paths.stderr, []);
    const writer = await open(paths.stderr, 'a');
    const inode = (await writer.stat()).ino;
    try {
      await writeFile(paths.stdout, 'small log');
      const block = Buffer.alloc(20 * 1024 * 1024);
      for (const value of ['first', 'second', 'third']) {
        block.write(value.padEnd(8));
        await writer.writeFile(block);
        const result = await run([shell, flag, rotate, 'sbm-log-rotation', paths.stdout, paths.stderr]);
        expect(result.code).toBe(0);
        expect((await stat(paths.stderr)).size).toBe(0);
        expect((await stat(paths.stderr)).ino).toBe(inode);
      }
      await writer.writeFile('still appending');
      expect(await readFile(paths.stderr, 'utf8')).toBe('still appending');
      expect(await readFile(paths.stdout, 'utf8')).toBe('small log');
      expect(await exists(`${paths.stdout}.1.gz`)).toBe(false);
      expect(gunzipSync(await readFile(`${paths.stderr}.1.gz`)).subarray(0, 5).toString()).toBe('third');
      expect(gunzipSync(await readFile(`${paths.stderr}.2.gz`)).subarray(0, 6).toString()).toBe('second');
      expect((await stat(`${paths.stderr}.1.gz`)).mode & 0o777).toBe(0o600);
    } finally { await writer.close(); }
  });
});
describe('installation', () => {
  test('automatic upgrades follow published betas of the installed series and never fall back to an older stable', async () => {
    const f = await fixture(), release = await releaseFixture(f, '1.15.0-beta.10');
    await writeFile(f.paths.core, '1.15.0-beta.6');
    const tags = ['1.14.11', '1.16.0-beta.1', '1.15.1-alpha.3', '1.15.0-rc.1', '1.15.0-beta.5',
      '1.15.0-beta.9', '1.15.0-beta.12', '1.15.0-beta.10', '1.15.0-beta.11'];
    const requests: string[] = [];
    const fetcher: Fetcher = async url => {
      if (url.endsWith('/git/matching-refs/tags/v1.15.')) return Response.json(tags.map(t => ({ ref: 'refs/tags/v' + t })));
      requests.push(url);
      if (url.endsWith('beta.12')) return new Response('', { status: 404 });
      if (url.endsWith('beta.11')) return Response.json({ ...release.metadata, tag_name: 'v1.15.0-beta.11', draft: true, prerelease: true });
      return Response.json({ ...release.metadata, prerelease: true });
    };
    await install(f.service, undefined, fetcher, 'arm64', release.downloader, join(f.base, 'cache'));
    expect(requests).toEqual(['12', '11', '10'].map(n => releaseEndpoint('1.15.0-beta.' + n)));
    expect(await f.service.version()).toBe('1.15.0-beta.10');
    const current: Fetcher = async url => {
      expect(url).toEndWith('/git/matching-refs/tags/v1.15.');
      return Response.json([{ ref: 'refs/tags/v1.15.0-beta.10' }, { ref: 'refs/tags/v1.14.11' }]);
    };
    expect(await install(f.service, undefined, current, 'arm64', async () => { throw Error('unexpected download'); })).toContain('up to date');
    expect(f.launches).toBe(0);
  });
  test('stable wins over betas of the same version and stable installations keep checking latest', async () => {
    const requests: string[] = [];
    const fetcher: Fetcher = async url => {
      requests.push(url);
      if (url.endsWith('/tags/v1.15.')) return Response.json(['1.15.0-beta.10', '1.15.0'].map(t => ({ ref: 'refs/tags/v' + t })));
      return Response.json({ tag_name: 'v1.15.0', draft: false, prerelease: false, assets: [] });
    };
    expect((await findUpdate('1.15.0-beta.6', fetcher))?.tag_name).toBe('v1.15.0');
    expect(requests[1]).toBe(releaseEndpoint('1.15.0'));
    expect(await findUpdate('1.15.1', fetcher)).toBeUndefined();
    expect(requests[2]).toBe(releaseEndpoint());
  });
  test('an explicit --version skips channel discovery even on a beta installation', async () => {
    const f = await fixture(), release = await releaseFixture(f, '1.15.0-beta.5');
    await writeFile(f.paths.core, '1.15.0-beta.6');
    await install(f.service, '1.15.0-beta.5', async url => {
      expect(url).toBe(releaseEndpoint('1.15.0-beta.5'));
      return Response.json({ ...release.metadata, prerelease: true });
    }, 'arm64', release.downloader, join(f.base, 'cache'));
    expect(await f.service.version()).toBe('1.15.0-beta.5');
  });
  test('a changed installed version invalidates an automatic upgrade during preparation', async () => {
    const f = await fixture(), release = await releaseFixture(f);
    const downloader: Downloader = async (url, destination) => {
      await release.downloader(url, destination);
      await writeFile(f.paths.core, '1.2.0');
    };
    await expect(install(f.service, undefined, release.fetcher, 'arm64', downloader, join(f.base, 'cache'))).rejects.toThrow('version changed');
    expect(await f.service.version()).toBe('1.2.0');
    expect(f.launches).toBe(0);
  });
  test('a stopped user-owned core updates without authorization', async () => {
    const f = await fixture(); const release = await releaseFixture(f);
    let authorizations = 0;
    const code = await withPreparedInstall(undefined, directory => activatePreparedAsUser(f.service, directory, { uid: process.getuid!(), gid: process.getgid!() }, async () => { authorizations++; return 1; }, 'arm64'), release.fetcher, 'arm64', release.downloader, f.service.runner, join(f.base, 'cache'), {}, 'macos');
    expect(code).toBe(0); expect(authorizations).toBe(0);
    expect(await f.service.version()).toBe('1.1.0');
    expect((await f.service.state()).loaded).toBe(false);
  });
  test('a running update authorizes after releasing the lock; cancellation changes nothing', async () => {
    const f = await fixture(); const release = await releaseFixture(f);
    await f.service.start();
    let authorizations = 0;
    const code = await withPreparedInstall(undefined, directory => activatePreparedAsUser(f.service, directory, { uid: process.getuid!(), gid: process.getgid!() }, async () => {
      authorizations++;
      await withLock(f.paths, async () => {}, 100);
      return 1;
    }, 'arm64'), release.fetcher, 'arm64', release.downloader, f.service.runner, join(f.base, 'cache'), {}, 'macos');
    expect(code).toBe(1); expect(authorizations).toBe(1);
    expect(await f.service.version()).toBe('1.0.0'); expect(f.launches).toBe(1);
  });
  test('same-version install while running does not ask for authorization', async () => {
    const f = await fixture(); const release = await releaseFixture(f, '1.0.0');
    await f.service.start();
    let authorizations = 0;
    await withPreparedInstall(undefined, directory => activatePreparedAsUser(f.service, directory, { uid: process.getuid!(), gid: process.getgid!() }, async () => { authorizations++; return 1; }, 'arm64'), release.fetcher, 'arm64', release.downloader, f.service.runner, join(f.base, 'cache'), {}, 'macos');
    expect(authorizations).toBe(0); expect(f.launches).toBe(1);
  });
  test('reuses the verified cache after a cancelled administrator request', async () => {
    const f = await fixture(); const release = await releaseFixture(f); let downloads = 0;
    const downloader: Downloader = async (url, destination) => { downloads++; await release.downloader(url, destination); };
    const prepare = (code: number) => withPreparedInstall(undefined, async () => code, release.fetcher, 'arm64', downloader, f.service.runner, join(f.base, 'cache'), {}, 'macos');
    expect(await prepare(1)).toBe(1);
    expect(await prepare(0)).toBe(0);
    expect(downloads).toBe(1);
  });
  test('corrupt cached archives are downloaded again and repaired', async () => {
    const f = await fixture(); const release = await releaseFixture(f); let downloads = 0;
    const cache = join(f.base, 'cache');
    const downloader: Downloader = async (url, destination) => { downloads++; await release.downloader(url, destination); };
    const prepare = () => withPreparedInstall(undefined, async () => {}, release.fetcher, 'arm64', downloader, f.service.runner, cache, {}, 'macos');
    await prepare();
    const cached = join(cache, 'sing-box-1.1.0-darwin-arm64', `${release.metadata.assets[0].digest.slice(7)}.tar.gz`);
    await writeFile(cached, 'corrupt');
    await prepare();
    expect(downloads).toBe(2); expect(await readFile(cached)).toEqual(release.bytes);
  });
  test('a different release downloads its own archive', async () => {
    const f = await fixture(); const first = await releaseFixture(f); const second = await releaseFixture(f, '1.2.0');
    let downloads = 0;
    for (const release of [first, second]) {
      const downloader: Downloader = async (url, destination) => { downloads++; await release.downloader(url, destination); };
      await withPreparedInstall(undefined, async () => {}, release.fetcher, 'arm64', downloader, f.service.runner, join(f.base, 'cache'), {}, 'macos');
    }
    expect(downloads).toBe(2);
  });
  test('downloads and verifies before privileged handoff; cancellation cleans up', async () => {
    const f = await fixture(); const release = await releaseFixture(f);
    const events: string[] = []; let directory = '';
    const downloader: Downloader = async (url, destination) => {
      events.push('download'); await release.downloader(url, destination);
    };
    const code = await withPreparedInstall(undefined, async stage => {
      directory = stage; events.push('sudo');
      expect(await exists(join(stage, 'release.json'))).toBe(true);
      expect(f.calls.some(args => args[1] === 'version' && args[0].startsWith(stage))).toBe(true);
      expect(await readFile(f.paths.core, 'utf8')).toBe('1.0.0');
      return 1; // sudo cancelled, so activation never runs
    }, release.fetcher, 'arm64', downloader, f.service.runner, join(f.base, 'cache'), {}, 'macos');
    expect(code).toBe(1); expect(events).toEqual(['download', 'sudo']);
    expect(await exists(directory)).toBe(false);
    expect(await f.service.version()).toBe('1.0.0'); expect(f.launches).toBe(0);
  });
  test('failed verification never requests elevation', async () => {
    const f = await fixture(); const release = await releaseFixture(f); let elevated = false;
    const corrupt: Downloader = async (_url, destination) => { await writeFile(destination, 'corrupt'); };
    await expect(withPreparedInstall(undefined, async () => { elevated = true; }, release.fetcher, 'arm64', corrupt, f.service.runner, join(f.base, 'cache'), {}, 'macos')).rejects.toThrow('SHA-256 mismatch');
    expect(elevated).toBe(false); expect(await f.service.version()).toBe('1.0.0');
  });
  test('activation rechecks the downloaded bytes before changing the core', async () => {
    const f = await fixture(); const release = await releaseFixture(f);
    await expect(withPreparedInstall(undefined, async directory => {
      await writeFile(join(directory, 'release.tar.gz'), 'changed after verification');
      return activatePreparedInstall(f.service, directory, 'arm64');
    }, release.fetcher, 'arm64', release.downloader, f.service.runner, join(f.base, 'cache'), {}, 'macos')).rejects.toThrow('SHA-256 mismatch');
    expect(await f.service.version()).toBe('1.0.0'); expect(f.launches).toBe(0);
  });
  test('selects architecture and refuses unverified releases', () => {
    expect(releaseEndpoint()).toEndWith('/latest'); expect(releaseEndpoint('1.14.4')).toEndWith('/tags/v1.14.4');
    expect(() => releaseEndpoint('../../a')).toThrow();
    expect(() => selectAsset({ tag_name: 'v1.0.0', draft: false, prerelease: false, assets: [] }, 'ia32')).toThrow('architecture');
  });
  test('fresh install succeeds without a saved configuration or starting a service', async () => {
    using lookup = spyOn(externalCore, 'findExternalCore').mockResolvedValue(undefined);
    const f = await fixture(); await rm(f.paths.core); await rm(f.paths.config); const release = await releaseFixture(f);
    await install(f.service, undefined, release.fetcher, 'arm64', release.downloader, join(f.base, 'cache'));
    expect(await f.service.version()).toBe('1.1.0'); expect(f.launches).toBe(0);
  });
  test('upgrading a stopped service stays stopped and repeat install is a no-op', async () => {
    const f = await fixture(); const release = await releaseFixture(f);
    await install(f.service, undefined, release.fetcher, 'arm64', release.downloader, join(f.base, 'cache'));
    expect(await f.service.version()).toBe('1.1.0'); expect(f.launches).toBe(0);
    expect(await install(f.service, undefined, release.fetcher, 'arm64', release.downloader, join(f.base, 'cache'))).toContain('already installed');
  });
  test('running upgrade validates first and restarts', async () => {
    const f = await fixture(); await f.service.start(); const release = await releaseFixture(f);
    await install(f.service, '1.1.0', release.fetcher, 'arm64', release.downloader, join(f.base, 'cache'));
    expect(await f.service.version()).toBe('1.1.0'); expect(f.launches).toBe(2);
  });
  test('failed upgrade startup rolls the binary and running state back', async () => {
    const f = await fixture(); await f.service.start(); f.rejectLaunches = 1; const release = await releaseFixture(f);
    await expect(install(f.service, undefined, release.fetcher, 'arm64', release.downloader, join(f.base, 'cache'))).rejects.toThrow('restored');
    expect(await f.service.version()).toBe('1.0.0'); expect((await f.service.state()).pid).toBeDefined();
  });
  test('incompatible upgrade leaves running binary untouched', async () => {
    const f = await fixture(); await f.service.start(); f.rejectCheck = true; const release = await releaseFixture(f);
    await expect(install(f.service, undefined, release.fetcher, 'arm64', release.downloader, join(f.base, 'cache'))).rejects.toThrow('invalid config');
    expect(await f.service.version()).toBe('1.0.0'); expect(f.launches).toBe(1);
  });
  test('checksum mismatch and HTTP failures preserve the installation', async () => {
    const f = await fixture(); const release = await releaseFixture(f);
    const corrupt: Downloader = async (_url, destination) => { await writeFile(destination, 'truncated download'); };
    await expect(install(f.service, undefined, release.fetcher, 'arm64', corrupt, join(f.base, 'cache'))).rejects.toThrow('SHA-256 mismatch');
    const missing: Fetcher = async () => new Response('rate limited', { status: 429 });
    await expect(install(f.service, undefined, missing, 'arm64')).rejects.toThrow('HTTP 429');
    expect(await f.service.version()).toBe('1.0.0');
  });
  test('missing published digest is rejected', async () => {
    const f = await fixture(); const release = await releaseFixture(f); release.metadata.assets[0].digest = '';
    await expect(install(f.service, undefined, release.fetcher, 'arm64', release.downloader, join(f.base, 'cache'))).rejects.toThrow('no published');
  });
  test('interrupted download leaves the installed core intact', async () => {
    const f = await fixture(); const release = await releaseFixture(f);
    const interrupted: Downloader = async () => { throw new Error('Download interrupted.'); };
    await expect(install(f.service, undefined, release.fetcher, 'arm64', interrupted, join(f.base, 'cache'))).rejects.toThrow('Download interrupted');
    expect(await f.service.version()).toBe('1.0.0');
  });
});
test('concurrent mutations are serialized and locks are released after failure', async () => {
  const f = await fixture(); const events: string[] = [];
  let acquired = () => {};
  const ready = new Promise<void>(resolve => { acquired = resolve; });
  const first = withLock(f.paths, async () => { events.push('first'); acquired(); await Bun.sleep(50); events.push('first done'); });
  // mkdir acquisition order is unspecified: queue the competitor only after
  // the first operation owns the lock, rather than assuming Promise FIFO.
  await ready;
  await Promise.all([
    first,
    withLock(f.paths, async () => { events.push('second'); }),
  ]);
  expect(events).toEqual(['first', 'first done', 'second']);
  await expect(withLock(f.paths, async () => { throw new Error('failure'); })).rejects.toThrow('failure');
  expect(await exists(join(f.paths.base, '.lock'))).toBe(false);
});
