import * as externalCore from '../src/external-core';
import { afterEach, expect, test, spyOn } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppController, AuthorizationCancelled, type AppAction, type AppModel } from '../src/app/controller';
import { Service } from '../src/service';
import { Paths, run, withLock, type Runner } from '../src/system';
import type { Downloader } from '../src/download';
import { newerVersion, type Fetcher } from '../src/releases';

const folders: string[] = [];
afterEach(async () => { for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true }); });
async function fixture(running = false, latest = '1.1.0') {
  const root = await mkdtemp(join(tmpdir(), 'sbm-app-')); folders.push(root);
  const paths = Paths.macos(join(root, 'managed'), join(root, 'boot')); await paths.prepare();
  await writeFile(paths.core, '1.0.0'); await writeFile(paths.config, '{}');
  const folder = `sing-box-${latest}-darwin-arm64`;
  await mkdir(join(root, folder)); await writeFile(join(root, folder, 'sing-box'), latest);
  const archive = join(root, 'release.tar.gz');
  expect((await run(['/usr/bin/tar', '-czf', archive, '-C', root, folder])).code).toBe(0);
  const bytes = await readFile(archive);
  const release = { tag_name: `v${latest}`, draft: false, prerelease: false, assets: [{ name: `${folder}.tar.gz`, digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`, browser_download_url: `https://github.com/SagerNet/sing-box/releases/download/v${latest}/${folder}.tar.gz` }] };
  let active = running, rejectCandidate = false, downloads = 0;
  const calls: string[][] = [];
  const runner: Runner = async args => {
    calls.push(args);
    if (args[0] === '/bin/launchctl') {
      if (args[1] === 'print') return active ? { code: 0, stdout: 'state = running\npid = 101\n', stderr: '' } : { code: 1, stdout: '', stderr: 'Could not find service' };
      if (args[1] === 'bootout') active = false;
      if (args[1] === 'bootstrap') active = true;
      return { code: 0, stdout: '', stderr: '' };
    }
    if (args[1] === 'version') return { code: 0, stdout: `sing-box version ${await readFile(args[0], 'utf8')}\n`, stderr: '' };
    if (args[1] === 'check') return { code: rejectCandidate && args[0] !== paths.core ? 1 : 0, stdout: '', stderr: 'incompatible config' };
    return run(args);
  };
  const states: AppModel[] = [], alerts: string[] = [], authorized: AppAction[] = [];
  const downloader: Downloader = async (_url, destination, options) => {
    downloads++;
    options?.onProgress?.({ receivedBytes: 0, totalBytes: bytes.length });
    await writeFile(destination, bytes);
    options?.onProgress?.({ receivedBytes: bytes.length, totalBytes: bytes.length });
  };
  const owner = { uid: process.getuid!(), gid: process.getgid!() };
  let checks = 0;
  let fetcher: Fetcher = async () => Response.json(release);
  const controller = new AppController(new Service(paths, runner, { attempts: 4, interval: 1, stableSamples: 1 }), owner,
    async action => {
      authorized.push(action);
      await withLock(paths, async () => {}, 100);
      if (action === 'upgrade') {
        expect(downloads).toBe(1);
        expect(states.some(state => state.upgradeLabel === 'Upgrading (100%)')).toBe(true);
        expect(calls.some(args => args[1] === 'check' && args[0].includes('/extracted/'))).toBe(true);
      }
      throw new AuthorizationCancelled();
    }, model => states.push({ ...model }), message => alerts.push(message), async url => { checks++; return fetcher(url); }, downloader, join(root, 'cache'), 'arm64');
  return { root, paths, controller, states, alerts, authorized, release, get checks() { return checks; }, set fetcher(value: Fetcher) { fetcher = value; }, get downloads() { return downloads; }, set active(value: boolean) { active = value; }, set rejectCandidate(value: boolean) { rejectCandidate = value; } };
}
test('each menu opening checks in the background and shows only the available upgrade', async () => {
  const f = await fixture(); await f.controller.refresh();
  const pending = Promise.withResolvers<Response>();
  f.fetcher = () => pending.promise;
  const checking = f.controller.checkForUpdates();
  expect(f.controller.model.upgradeLabel).toBe('');
  expect(f.controller.model.canUpgrade).toBe(false);
  expect(f.controller.model.busy).toBe(false);
  expect(f.controller.model.canStart).toBe(true);
  await f.controller.refresh();
  expect(f.controller.model.canUpgrade).toBe(false);
  pending.resolve(Response.json(f.release)); await checking;
  expect(f.controller.model.upgradeLabel).toBe('Upgrade to 1.1.0');
  expect(f.controller.model.canUpgrade).toBe(true);
  f.fetcher = async () => Response.json(f.release);
  await f.controller.checkForUpdates();
  expect(f.checks).toBe(2);
  await f.controller.upgrade();
  expect(f.checks).toBe(2);
  expect(f.controller.model.upgradeLabel).toBe('');
  expect(f.controller.model.canUpgrade).toBe(false);
});
test('the menu discovers a newer beta and installs the displayed release without a second lookup', async () => {
  const f = await fixture(false, '1.15.0-beta.10');
  await writeFile(f.paths.core, '1.15.0-beta.6');
  const urls: string[] = [];
  f.fetcher = async url => {
    urls.push(url);
    return url.includes('/matching-refs/') ? Response.json(['10', '6', '9'].map(n => ({ ref: 'refs/tags/v1.15.0-beta.' + n })))
      : Response.json({ ...f.release, prerelease: true });
  };
  await f.controller.refresh(); await f.controller.checkForUpdates();
  expect(f.controller.model.upgradeLabel).toBe('Upgrade to 1.15.0-beta.10');
  expect(f.controller.model.canUpgrade).toBe(true);
  expect(f.downloads).toBe(0);
  await f.controller.upgrade();
  expect(urls).toEqual([
    'https://api.github.com/repos/SagerNet/sing-box/git/matching-refs/tags/v1.15.',
    'https://api.github.com/repos/SagerNet/sing-box/releases/tags/v1.15.0-beta.10',
  ]);
  expect(f.alerts).toEqual([]);
  expect(f.downloads).toBe(1);
  expect(await f.controller.service.version()).toBe('1.15.0-beta.10');
  await f.controller.checkForUpdates();
  expect(f.controller.model.upgradeLabel).toBe('');
  expect(f.controller.model.canUpgrade).toBe(false);
  expect(f.checks).toBe(3);
});
test('a beta offered before a CLI switch to stable cannot replace the stable core', async () => {
  const f = await fixture(true, '1.15.0-beta.7');
  await writeFile(f.paths.core, '1.15.0-beta.6');
  f.fetcher = async url => url.includes('/matching-refs/') ? Response.json([{ ref: 'refs/tags/v1.15.0-beta.7' }])
    : Response.json({ ...f.release, prerelease: true });
  await f.controller.refresh(); await f.controller.checkForUpdates();
  expect(f.controller.model.canUpgrade).toBe(true);
  await writeFile(f.paths.core, '1.15.0');
  await f.controller.upgrade();
  expect(f.downloads).toBe(0); expect(f.authorized).toEqual([]);
  expect(f.controller.model.canUpgrade).toBe(false);
  expect(await f.controller.service.version()).toBe('1.15.0');
});
test('equal/newer installed versions keep the update item hidden across status refresh; missing cores can be installed', async () => {
  using lookup = spyOn(externalCore, 'findExternalCore').mockResolvedValue(undefined);
  const f = await fixture(false, '1.0.0'); await f.controller.refresh();
  await f.controller.checkForUpdates(); await f.controller.refresh();
  expect(f.controller.model.upgradeLabel).toBe('');
  expect(f.controller.model.canUpgrade).toBe(false);
  await writeFile(f.paths.core, '2.0.0'); await f.controller.checkForUpdates();
  expect(f.controller.model.upgradeLabel).toBe('');
  expect(f.controller.model.canUpgrade).toBe(false);
  await rm(f.paths.core); await f.controller.checkForUpdates();
  expect(f.controller.model.upgradeLabel).toBe('Upgrade to 1.0.0');
  expect(f.controller.model.canUpgrade).toBe(true);
  expect(f.downloads).toBe(0); expect(f.authorized).toEqual([]);
});
test('failed or invalid release checks keep the update item hidden and retry on the next opening without alerts', async () => {
  const f = await fixture(); await f.controller.refresh();
  await f.controller.checkForUpdates();
  for (const response of [new Response('', { status: 503 }), Response.json({ ...f.release, prerelease: true }), Response.json({ ...f.release, assets: [] }), new Response('invalid JSON')]) {
    f.fetcher = async () => response;
    await f.controller.checkForUpdates(); await f.controller.refresh();
    expect(f.controller.model.upgradeLabel).toBe('');
    expect(f.controller.model.canUpgrade).toBe(false);
  }
  f.fetcher = async () => Response.json(f.release);
  await f.controller.checkForUpdates();
  expect(f.controller.model.upgradeLabel).toBe('Upgrade to 1.1.0');
  expect(f.controller.model.canUpgrade).toBe(true);
  expect(f.alerts).toEqual([]); expect(f.downloads).toBe(0);
});
test('the menu skips release checks and rejects upgrades for an adopted executable', async () => {
  const f = await fixture();
  const external = join(f.root, 'sing-box');
  await writeFile(external, '1.14.7');
  await writeFile(f.paths.coreRecord, JSON.stringify(external));
  await f.controller.refresh();
  await f.controller.checkForUpdates();
  expect(f.controller.model.version).toBe('1.14.7');
  expect(f.controller.model.upgradeLabel).toBe('');
  await f.controller.upgrade();
  expect(f.alerts.join()).toContain('externally managed');
  expect(f.checks).toBe(0);
  expect(f.downloads).toBe(0);
  expect(f.authorized).toEqual([]);
});
test('an earlier menu request cannot overwrite the newest response', async () => {
  const f = await fixture(); await f.controller.refresh();
  const responses: ((response: Response) => void)[] = [];
  const started = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  f.fetcher = () => new Promise(resolve => { started[responses.length].resolve(); responses.push(resolve); });
  const earlier = f.controller.checkForUpdates();
  await started[0].promise;
  const latest = f.controller.checkForUpdates();
  await started[1].promise;
  responses[1](Response.json(f.release)); await latest;
  responses[0](new Response('', { status: 503 })); await earlier;
  expect(f.controller.model.upgradeLabel).toBe('Upgrade to 1.1.0');
  expect(f.controller.model.canUpgrade).toBe(true);
});
test('an unrecognized installed version hides updates without breaking periodic refresh', async () => {
  const f = await fixture(); await f.controller.refresh(); await f.controller.checkForUpdates();
  await writeFile(f.paths.core, 'development');
  await f.controller.refresh();
  expect(f.controller.model.upgradeLabel).toBe('');
  expect(f.controller.model.canUpgrade).toBe(false);
});
test('opening the menu during an operation checks without replacing its progress label', async () => {
  const f = await fixture(); await f.controller.refresh();
  f.controller.model.busy = true; f.controller.model.upgradeLabel = 'Upgrading (42%)';
  await f.controller.checkForUpdates();
  expect(f.checks).toBe(1);
  expect(f.controller.model.upgradeLabel).toBe('Upgrading (42%)');
  expect(f.controller.model.busy).toBe(true);
});
test('the installed version, service state, and stale Start/Stop actions need no authorization', async () => {
  const f = await fixture(true); await f.controller.refresh();
  expect(f.controller.model.status).toBe('running'); expect(f.controller.model.version).toBe('1.0.0');
  await f.controller.changeState('start');
  f.active = false;
  await f.controller.changeState('stop');
  expect(f.authorized).toEqual([]); expect(f.controller.model.status).toBe('stopped');
});
test('a stopped core upgrade streams progress and replaces the core without authorization or starting it', async () => {
  const f = await fixture(); await f.controller.upgrade();
  expect(f.authorized).toEqual([]); expect(f.downloads).toBe(1);
  expect(await readFile(f.paths.core, 'utf8')).toBe('1.1.0');
  expect(f.controller.model.status).toBe('stopped'); expect(f.controller.model.version).toBe('1.1.0');
  expect(f.states.some(state => state.busy && state.upgradeLabel === 'Upgrading (100%)')).toBe(true);
});
test('running upgrades authorize after download and candidate validation; cancellation preserves the core', async () => {
  const f = await fixture(true); await f.controller.upgrade();
  expect(f.authorized).toEqual(['upgrade']); expect(f.alerts).toEqual([]);
  expect(await readFile(f.paths.core, 'utf8')).toBe('1.0.0'); expect(f.controller.model.status).toBe('running');
  expect(f.controller.model.busy).toBe(false);
});
test('incompatible updates fail before asking for authorization or replacing the core', async () => {
  const f = await fixture(true); f.rejectCandidate = true; await f.controller.upgrade();
  expect(f.authorized).toEqual([]); expect(f.alerts.join()).toContain('incompatible config');
  expect(await readFile(f.paths.core, 'utf8')).toBe('1.0.0'); expect(f.controller.model.busy).toBe(false);
});
test('up-to-date installs do not download or authorize', async () => {
  const f = await fixture(true, '1.0.0'); await f.controller.upgrade();
  expect(f.downloads).toBe(0); expect(f.authorized).toEqual([]); expect(f.alerts).toEqual(['sing-box is already up to date.']);
});
test('Start validates before authorization, and cancellation leaves a stopped service stopped', async () => {
  const f = await fixture(); await f.controller.changeState('start');
  expect(f.authorized).toEqual(['start']); expect(f.controller.model.status).toBe('stopped'); expect(f.alerts).toEqual([]);
});
test('version checks never downgrade a newer installed core', () => {
  expect(newerVersion('1.14.4', '1.15.0')).toBe(false);
  expect(newerVersion('1.14.4', '1.14.4')).toBe(false);
  expect(newerVersion('1.14.4', '1.14.4-beta.1')).toBe(true);
  expect(newerVersion('1.15.0', '1.14.4')).toBe(true);
  expect(newerVersion('v1.15.0-beta.10', '1.15.0-beta.9')).toBe(true);
  expect(newerVersion('1.15.0-beta.9', '1.15.0-beta.10')).toBe(false);
  expect(newerVersion('1.15.0-beta.6', '1.15.0-beta.6')).toBe(false);
  expect(newerVersion('1.15.0-beta.10', '1.15.0')).toBe(false);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test('stopping always requests authorization, even with Direct selected', async () => {
  const f = await fixture(true);
  f.controller.service.isDirectRouting = async () => true;
  await f.controller.refresh();
  expect(f.controller.model).toMatchObject({ status: 'running', switchOn: true, direct: true, canExit: true });
  await f.controller.changeState('stop');
  expect(f.authorized).toEqual(['stop']);
  expect(f.controller.model).toMatchObject({ status: 'running', switchOn: true, direct: true, canExit: true });
  expect(f.alerts).toEqual([]);
});

test('an unavailable routing controller leaves the running service switch usable', async () => {
  const f = await fixture(true);
  f.controller.service.isDirectRouting = async () => { throw Error('offline'); };
  await f.controller.refresh();
  expect(f.controller.model).toMatchObject({ status: 'running', switchOn: true, canStart: true, canExit: false });
  await f.controller.changeState('stop');
  expect(f.authorized).toEqual(['stop']);
});

test('only unprepared Direct asks for setup, and a stale exit selection never starts a stopped core', async () => {
  const f = await fixture(true);
  await f.controller.refresh();
  await f.controller.chooseExit('direct');
  expect(f.authorized).toEqual(['direct']);
  expect(f.controller.model.direct).toBe(false);
  f.active = false;
  await f.controller.chooseExit('dmit');
  await f.controller.chooseExit('direct');
  expect(f.controller.model).toMatchObject({ status: 'stopped', switchOn: false, direct: false, canExit: false });
  expect(f.authorized).toEqual(['direct']);
});

test('unprepared Office asks for Office setup instead of touching routing', async () => {
  const f = await fixture(true); await f.controller.refresh();
  f.controller.service.officeRoutingReady = async () => false;
  f.controller.service.setOfficeRouting = async () => { throw Error('unexpected routing change'); };
  await f.controller.chooseExit('office');
  expect(f.authorized).toEqual(['office']);
  expect(f.controller.model).toMatchObject({ status: 'running', direct: false, office: false, canExit: true });
  expect(f.alerts).toEqual([]);
});

test('a stale status read and overlapping actions cannot interrupt an exit selection', async () => {
  const f = await fixture(true); await f.controller.refresh();
  const stale = deferred<{ loaded: boolean; pid: number; state: string }>();
  const entered = deferred<void>(), finish = deferred<void>();
  let reads = 0, direct = false;
  f.controller.service.state = () => ++reads === 1 ? stale.promise : Promise.resolve({ loaded: true, pid: 101, state: 'running' });
  f.controller.service.isDirectRouting = async () => direct;
  f.controller.service.directRoutingReady = async () => true;
  f.controller.service.setDirectRouting = async enabled => { entered.resolve(); await finish.promise; direct = enabled; };
  const reading = f.controller.refresh();
  const changing = f.controller.chooseExit('direct'); await entered.promise;
  stale.resolve({ loaded: true, pid: 101, state: 'running' }); await reading;
  expect(f.controller.model).toMatchObject({ selecting: 'direct', canStart: false, switchOn: true });
  await f.controller.chooseExit('japan');
  await f.controller.changeState('stop');
  await f.controller.upgrade();
  expect(f.authorized).toEqual([]); expect(f.downloads).toBe(0);
  finish.resolve(); await changing;
  expect(f.controller.model).toMatchObject({ status: 'running', switchOn: true, direct: true, canStart: true });
  expect(f.controller.model.selecting).toBeUndefined();
});

test('a failed Direct selection restores observed routing and remains usable', async () => {
  const f = await fixture(true); await f.controller.refresh();
  f.controller.service.directRoutingReady = async () => true;
  f.controller.service.setDirectRouting = async () => { throw new Error('Switch failed'); };
  await f.controller.chooseExit('direct');
  expect(f.controller.model).toMatchObject({ switchOn: true, direct: false, canExit: true, canStart: true, busy: false });
  expect(f.alerts).toEqual(['Switch failed']);
});

test('rapid header changes keep the latest choice and serialize administrator requests', async () => {
  const f = await fixture(true);
  const entered = deferred<void>(), finish = deferred<void>();
  const actions: string[] = [];
  const app = new AppController(f.controller.service, f.controller.owner, async action => {
    actions.push(action);
    if (action === 'stop') { entered.resolve(); await finish.promise; f.active = false; }
    else f.active = true;
    return 0;
  }, () => {}, message => { throw new Error(message); });
  await app.refresh();
  const stop = app.changeState('stop'); await entered.promise;
  expect(app.model).toMatchObject({ switchOn: false, canExit: false });
  await app.changeState('start'); await app.changeState('stop'); await app.changeState('start');
  expect(actions).toEqual(['stop']); expect(app.model.switchOn).toBe(true);
  finish.resolve(); await stop;
  expect(actions).toEqual(['stop', 'start']);
  expect(app.model).toMatchObject({ status: 'running', switchOn: true, canExit: true, switchRevision: 4 });
});
