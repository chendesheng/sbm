import { exits, exitName, remoteModes } from '../exit';
import { Worker, isMainThread, workerData, parentPort } from 'node:worker_threads';
import { setTimeout as sleep } from 'node:timers/promises';
import { managedStorage } from '../storage';
import { Service, errorMessage } from '../service';
import { run } from '../system';
import { AppController, AuthorizationCancelled, type AppAction, type AppModel } from './controller';
import { nativeRun, nativeRender, nativeRenderVps, nativeAction, nativeAuthorize, nativeAuthorizationResult, nativeAlert, nativeClosing, nativeMainThread } from './native';
import { VpsClient, VpsController, vpsOrigin, exitNames, type VpsModel } from './vps';

function render(model: AppModel, vps: VpsModel) {
  const status = model.status === 'running' ? 1 : model.status === 'stopped' ? 2 : 0;
  nativeRender(status, model.version, model.busy, model.switchOn, model.canStart,
    model.canUpgrade, model.upgradeLabel, model.switchRevision);
  renderVps(model, vps);
}

function renderVps(local: AppModel, vps: VpsModel) {
  const canExit = local.canExit && !local.busy && !local.selecting;
  const mode = local.direct ? 'direct' : local.office ? 'office' : vps.mode;
  const label = local.selecting ? `Switching to ${exitName(local.selecting)}…`
    : local.direct ? 'Direct' : local.office ? 'Office' : !local.canExit ? 'Unavailable' : vps.exitLabel;
  nativeRenderVps(mode, label, canExit, canExit && vps.exitAvailable,
    vps.wpsEnabled, vps.wpsLabel, vps.wpsAvailable, vps.wpsRevision);
}

async function engine(demo: boolean, check = false) {
  if (demo) {
    let running = true, direct = false, office = false, busy = false, switchRevision = 0;
    const vps: VpsModel = { mode: 'off', exitLabel: 'DMIT direct', exitAvailable: true, wpsEnabled: false, wpsLabel: 'Off', wpsAvailable: true, wpsRevision: 0 };
    const show = (label = 'Upgrade to 1.15.0') => render({
      status: running ? 'running' : 'stopped', version: 'Preview', busy, canStart: true, switchOn: running,
      direct, office, canExit: running, switchRevision, canUpgrade: label.startsWith('Upgrade to '), upgradeLabel: label,
    }, vps);
    show();
    while (!nativeClosing()) {
      const action = nativeAction();
      if (action >= 9 && action <= 13) {
        const exit = exits[action - 9];
        direct = exit === 'direct';
        office = exit === 'office';
        if (exit !== 'direct' && exit !== 'office') { vps.mode = remoteModes[exit]; vps.exitLabel = exitNames[vps.mode]; }
        show();
      }
      if (action === 14 || action === 15) { ++vps.wpsRevision; vps.wpsEnabled = action === 14; vps.wpsLabel = vps.wpsEnabled ? 'On' : 'Off'; show(); }
      if (action === 1 || action === 2) { ++switchRevision; running = action === 1; show(); }
      if (action === 4) { show(''); await sleep(750); show(); }
      if (action === 3) {
        busy = true;
        for (let percent = 0; percent <= 100 && !nativeClosing(); percent += 5) { show(`Upgrading (${percent}%)`); await sleep(250); }
        busy = false; show();
      }
      await sleep(50);
    }
    return;
  }
  const storage = await managedStorage();
  if (storage.legacy) throw new Error('Migrate sbm with the CLI before using the menu bar app.');
  let pending: { resolve: (code: number) => void; reject: (error: Error) => void } | undefined;
  const authorize = (action: AppAction, directory: string): Promise<number> => {
    if (pending) throw new Error('Another authorization is pending.');
    return new Promise<number>((resolve, reject) => {
      pending = { resolve, reject };
      nativeAuthorize(action === 'start' ? 1 : action === 'stop' ? 2 : action === 'direct' ? 9 : action === 'office' ? 10 : 3, directory);
    });
  };
  const client = new VpsClient(fetch, await vpsOrigin(storage.paths));
  let local: AppModel | undefined;
  const vps = new VpsController(client, model => { if (local) renderVps(local, model); }, message => nativeAlert(message, true));
  // The private panel depends on the running core, regardless of internet routing.
  let coreRunning = false;
  const controller = new AppController(new Service(storage.paths, run), storage.owner, authorize, model => {
    local = model; render(model, vps.model);
    const running = model.status === 'running';
    if (running && !coreRunning && !check) void vps.refresh();
    coreRunning = running;
  }, (message, error) => nativeAlert(message, error));
  const refreshVps = () => { if (coreRunning) void vps.refresh(); };
  await controller.refresh();
  if (check) { controller.alert('Native alert callback check.', false); return; }
  while (!nativeClosing()) {
    nativeAuthorizationResult((code, message) => {
      const request = pending;
      if (!request) return;
      pending = undefined;
      if (code === 1) request.resolve(0);
      else request.reject(code === 2 ? new AuthorizationCancelled() : new Error(message || 'Administrator authorization failed.'));
    });
    const action = nativeAction();
    if (action === 1 || action === 2) void controller.changeState(action === 1 ? 'start' : 'stop');
    if (action === 3) void controller.upgrade();
    if (action === 4) {
      void controller.checkForUpdates();
      void controller.refresh().then(refreshVps);
    }
    if (coreRunning && action >= 9 && action <= 13) {
      const exit = exits[action - 9];
      void controller.chooseExit(exit, client).then(() => {
        if (coreRunning && exit !== 'direct' && exit !== 'office') void vps.refreshExit(true);
      });
    }
    if (action === 14 || action === 15) void vps.setWps(action === 14, coreRunning);
    await sleep(50);
  }
  controller.abort.abort();
  pending?.reject(new AuthorizationCancelled());
}

if (isMainThread) {
  const check = process.argv.includes('--worker-check');
  const uiCheck = process.argv.includes('--ui-check');
  const worker = new Worker(new URL(import.meta.url), { workerData: { demo: process.argv.includes('--demo') || uiCheck, check } });
  if (check) {
    worker.on('message', (value: string) => console.log(value));
    worker.on('error', (error: Error) => { console.error(error.message); process.exitCode = 1; });
  } else {
    worker.on('error', (error: Error) => nativeAlert(error.message, true));
    process.exitCode = nativeRun(uiCheck);
    await worker.terminate();
  }
} else {
  const data = workerData as { demo: boolean; check: boolean };
  if (data.check) {
    if (nativeMainThread()) throw new Error('App engine is not running on a worker thread.');
    await engine(false, true);
    parentPort!.postMessage('PASS: ScriptC worker thread calls the native C bridge.');
  } else {
    try { await engine(data.demo); }
    catch (error) { nativeAlert(errorMessage(error), true); }
  }
}
