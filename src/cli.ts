import { selectExit } from './exit';
import { spawn } from 'node:child_process';
import { appendFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { externalUpgradeError, findExternalCore, useExternalCore } from './external-core';
import { parseArgs, HELP } from './args';
import { Paths, run, exists, selfInvocation } from './system';
import { Service, errorMessage } from './service';
import { install, withManagedInstall, activatePreparedInstall, activatePreparedAsUser } from './install';
import { releaseEndpoint } from './releases';
import { managedStorage, migrateStorage, registerStorage, requireOwner, withDataLock, type Owner } from './storage';
import { statusText } from './status';
import { manageRoute } from './routes';
import { backupConfig, restoreConfig } from './backup';
import { hostPlatform, isMacos, isPrivileged, isWindows } from './platform';
import { WindowsUserHost } from './hosts/windows';

async function elevate(argv: string[]): Promise<number> {
  const invocation = selfInvocation();
  console.log('Requesting administrator privileges...');
  const child = spawn('/usr/bin/sudo', ['--', ...invocation, ...argv], { stdio: 'inherit' });
  const exited = new Promise<number>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', code => resolve(code ?? 1));
  });
  // Keep the parent alive long enough to clean up the prepared download on Ctrl-C.
  const interrupt = () => { child.kill('SIGINT'); };
  const terminate = () => { child.kill('SIGTERM'); };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  try { return await exited; }
  finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}

async function preparePrivileged(service: Service, owner: Owner, legacy: boolean) {
  if (legacy) await migrateStorage(service, owner);
  else {
    await service.paths.prepare();
    await registerStorage(service.paths, owner);
  }
}

async function main(): Promise<number> {
  const raw = process.argv.slice(2);
  if (raw[0] === '__migrate') {
    if (process.platform !== 'darwin' || process.getuid?.() !== 0 || raw.length !== 1) throw new Error('Storage migration requires administrator privileges.');
    const storage = await managedStorage();
    await migrateStorage(new Service(storage.paths, run), storage.owner);
    console.log(`Managed files moved to ${storage.paths.base}.`);
    return 0;
  }
  if (raw[0] === '__install-prepared') {
    if (process.platform !== 'darwin' || process.getuid?.() !== 0 || raw.length !== 2) throw new Error('Prepared installation requires the privileged install handoff.');
    const storage = await managedStorage();
    const service = new Service(storage.paths, run);
    await preparePrivileged(service, storage.owner, storage.legacy);
    await withDataLock(storage.paths, storage.owner, async () => console.log(await activatePreparedInstall(service, resolve(raw[1]))));
    return 0;
  }
  if (raw[0] === '__run') {
    if (!isWindows()) throw new Error('The detached launcher is Windows-only.');
    const storage = await managedStorage();
    try { await new WindowsUserHost(storage.paths, run).start(); }
    catch (error) {
      // The Startup launcher is hidden, so record why sign-in startup failed.
      try { await appendFile(storage.paths.stderr, `sbm startup launcher: ${errorMessage(error)}\n`); }
      catch { /* The managed directory may not exist yet. */ }
      throw error;
    }
    return 0;
  }
  const args = parseArgs(raw);
  if (args.command === 'help') { console.log(HELP); return 0; }
  if (args.command === 'version') { console.log('0.1.4'); return 0; }
  if (!['arm64', 'x64'].includes(process.arch)) throw new Error(`Unsupported architecture: ${process.arch}.`);
  const installing = args.command === 'install' || args.command === 'upgrade';
  if (installing) releaseEndpoint(args.value);
  if (hostPlatform === 'linux' && args.command !== 'status' && !isPrivileged()) return elevate(raw);
  let storage = await managedStorage();
  let paths = storage.paths;
  let service = new Service(paths, run);
  if (args.command === 'status') {
    const readablePaths = storage.legacy ? new Paths(paths.systemBase) : paths;
    console.log(await statusText(new Service(readablePaths, run), storage.legacy));
    return 0;
  }
  requireOwner(storage.owner);
  if (!storage.legacy && (installing || args.command === 'start')) {
    const external = await findExternalCore(paths);
    if (!external && args.command === 'install' && await exists(paths.managedCore)) {
      const version = await service.version();
      if (!args.value || args.value.replace(/^v/, '') === version) {
        console.log(`Using installed sing-box ${version} at ${paths.managedCore}.`);
        return 0;
      }
    }
    if (external && args.command === 'upgrade') throw externalUpgradeError(external);
    if (external && (installing || !paths.externalCore)) {
      await paths.prepare();
      const message = await withDataLock(paths, storage.owner, async () => {
        const current = await findExternalCore(paths);
        if (!current) return;
        return useExternalCore(service, current, installing ? args.value : undefined);
      });
      if (message) {
        console.log(message);
        if (installing) return 0;
      }
    }
  }
  const bootLabel = isWindows() ? 'Start at sign-in' : 'Boot startup';
  if (storage.legacy && !isPrivileged()) {
    console.log('A one-time administrator authorization is needed to move sbm files into your user Library.');
    console.log('Migration restarts a running sing-box service and can disconnect remote sessions. Use local access or an independent connection.');
  }
  if (installing && !isPrivileged()) {
    // The legacy system directory is private to root. Read its actual core
    // version after migration before choosing an automatic update.
    if (storage.legacy && args.command === 'upgrade' && !args.value) return elevate(raw);
    const code = await withManagedInstall(service, args.value, async directory => {
      if (storage.legacy) return elevate(['__install-prepared', directory]);
      await paths.prepare();
      return activatePreparedAsUser(service, directory, storage.owner, () => elevate(['__install-prepared', directory]));
    });
    if (code === undefined) console.log('sing-box is already up to date.');
    return code ?? 0;
  }
  if (storage.legacy && !isPrivileged()) {
    const code = await elevate(['__migrate']);
    if (code !== 0) return code;
    storage = await managedStorage(); paths = storage.paths; service = new Service(paths, run);
  }
  if (args.command === 'start' && args.value) { args.value = resolve(args.value); raw[2] = args.value; }
  if (args.command === 'config' && args.configAction && args.value) { args.value = resolve(args.value); raw[3] = args.value; }
  if (!storage.legacy) {
    if (args.command === 'start') {
      await service.requireCore();
      if (!args.value && (await service.state()).pid) {
        await withDataLock(paths, storage.owner, async () => console.log(await service.start())); return 0;
      }
    }
    if (args.command === 'stop' && !(await service.state()).loaded) { console.log(`sing-box is not running. ${bootLabel} preserved.`); return 0; }
    if (args.command === 'disable' && !await service.bootEnabled()) { console.log(`${bootLabel} disabled. Current running state unchanged.`); return 0; }
  }
  if (args.command === 'exit' && !(await service.state()).pid) throw new Error('sing-box is not running. Run sbm start first.');
  const routingSetup = args.exit === 'direct' && !await service.directRoutingReady()
    || args.exit === 'office' && !await service.officeRoutingReady();
  if (routingSetup) console.log(!isMacos()
    ? 'One-time direct routing setup restarts sing-box. Later exit changes keep it running.'
    : 'One-time direct routing setup restarts sing-box. Later exit changes need no administrator password.');
  const protectedAction = ['start', 'stop', 'enable', 'disable'].includes(args.command) || routingSetup || args.command === 'config' && args.configAction === 'restore';
  if (protectedAction && !isPrivileged()) return elevate(raw);
  if (isMacos() && isPrivileged()) await preparePrivileged(service, storage.owner, storage.legacy);
  else if (!installing && !await exists(paths.base)) throw new Error('No saved configuration. Run sbm install and sbm start --config <file> first.');
  if (installing) await paths.prepare();
  await withDataLock(paths, storage.owner, async () => {
    switch (args.command) {
      case 'upgrade':
      case 'install': {
        if (args.command === 'upgrade') {
          const external = await findExternalCore(paths);
          if (external) throw externalUpgradeError(external);
        }
        console.log(await install(service, args.value));
        break;
      }
      case 'start': console.log(await service.start(args.value)); break;
      case 'exit': console.log(await selectExit(service, args.exit!, routingSetup)); break;
      case 'stop':
        await service.stop(); console.log(`Stopped: sing-box is no longer running. ${bootLabel} preserved.`); break;
      case 'enable': await service.enable(); console.log(`${bootLabel} enabled. Current running state unchanged.`); break;
      case 'disable': await service.disable(); console.log(`${bootLabel} disabled. Current running state unchanged.`); break;
      case 'config':
        if (args.configAction === 'backup') console.log(await backupConfig(paths, args.value!));
        else if (args.configAction === 'restore') console.log(await restoreConfig(service, args.value!));
        else console.log(await manageRoute(paths, args.route!));
        break;
    }
  });
  return 0;
}
if (import.meta.main) {
  try { process.exitCode = await main(); }
  catch (error) { console.error(`sbm: ${errorMessage(error)}`); process.exitCode = 1; }
}
