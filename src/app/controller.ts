import { selectExit, type Exit } from '../exit';
import type { VpsClient } from './vps';
import { externalUpgradeError, findExternalCore } from '../external-core';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Service, errorMessage } from '../service';
import { exists } from '../system';
import { requireOwner, withDataLock, type Owner } from '../storage';
import { activatePreparedAsUser, selectAsset, withPreparedInstall } from '../install';
import { fetchRelease, findUpdate, type Fetcher, type Release } from '../releases';
import { download, type Downloader } from '../download';
import { defaultCacheRoot } from '../cache';

export type AppStatus = 'running' | 'stopped' | 'waiting' | 'unknown';
export type AppModel = {
  status: AppStatus; version: string; busy: boolean; canUpgrade: boolean; upgradeLabel: string;
  switchOn: boolean; canStart: boolean; direct: boolean; office: boolean; canExit: boolean; selecting?: Exit; switchRevision: number;
};
type SwitchAction = 'start' | 'stop';
export type AppAction = 'start' | 'stop' | 'direct' | 'office' | 'upgrade';
export type Authorize = (action: AppAction, preparedDirectory: string) => Promise<number>;
export class AuthorizationCancelled extends Error {}

export class AppController {
  readonly model: AppModel = {
    status: 'unknown', version: 'Checking…', busy: false, canUpgrade: false, upgradeLabel: '',
    switchOn: false, canStart: false, direct: false, office: false, canExit: false, switchRevision: 0,
  };
  readonly abort = new AbortController();
  private stamp = -1;
  private refreshSequence = 0;
  private switching = false;
  private confirmedSwitchOn = false;
  private canManage = false;
  private checkSequence = 0;
  private checking = false;
  private update?: { from: string; version: string; release: Release };
  constructor(
    readonly service: Service,
    readonly owner: Owner,
    readonly authorize: Authorize,
    readonly render: (model: AppModel) => void,
    readonly alert: (message: string, error: boolean) => void,
    readonly fetcher: Fetcher = fetchRelease,
    readonly downloader: Downloader = download,
    readonly cacheRoot = defaultCacheRoot(),
    readonly arch = process.arch,
  ) {}

  private publish() {
    if (!this.model.busy) {
      const update = !this.checking && this.update?.from === this.model.version ? this.update : undefined;
      this.model.canUpgrade = this.canManage && !this.switching && !!update;
      this.model.upgradeLabel = update ? `Upgrade to ${update.version}` : '';
    }
    this.render(this.model);
  }
  private stage(label: string) { this.model.upgradeLabel = label; this.publish(); }
  async refresh(settling = false): Promise<void> {
    if (this.switching && !settling) return;
    const sequence = ++this.refreshSequence, revision = this.model.switchRevision;
    const current = () => sequence === this.refreshSequence && revision === this.model.switchRevision;
    try {
      const state = await this.service.state();
      const status = state.pid ? 'running' : state.loaded ? 'waiting' : 'stopped';
      // A controller error must not prevent stopping a running service.
      let local: 'direct' | 'office' | undefined;
      let localKnown = false;
      if (state.pid) {
        try { local = await this.service.localExit(); localKnown = true; } catch { /* The controller may be unreachable. */ }
      }
      const installed = await exists(this.service.paths.core);
      const stamp = installed ? (await stat(this.service.paths.core)).mtimeMs : -1;
      const version = installed ? stamp !== this.stamp ? await this.service.version() : this.model.version : 'Not installed';
      const canStart = state.loaded || installed && await exists(this.service.paths.config);
      if (!current()) return;
      this.model.status = status;
      this.confirmedSwitchOn = this.model.switchOn = state.loaded;
      this.model.direct = local === 'direct';
      this.model.office = local === 'office';
      this.model.version = version; this.stamp = stamp;
      const uid = process.getuid?.() ?? 0;
      this.canManage = uid === 0 || uid === this.owner.uid;
      this.model.canStart = canStart && this.canManage;
      this.model.canExit = localKnown && this.canManage;
    } catch {
      if (!current()) return;
      this.model.status = 'unknown'; this.model.canStart = false; this.canManage = false;
      this.model.switchOn = this.confirmedSwitchOn;
      this.model.canExit = false;
    } finally { this.publish(); }
  }

  async checkForUpdates(): Promise<void> {
    const sequence = ++this.checkSequence;
    this.checking = true; this.update = undefined; this.publish();
    try {
      if (await findExternalCore(this.service.paths)) return;
      const installed = await this.installedVersion();
      if (sequence !== this.checkSequence) return;
      const from = installed ?? 'Not installed';
      this.model.version = from;
      const release = await findUpdate(installed, this.fetcher);
      if (sequence !== this.checkSequence || this.model.version !== from) return;
      if (release) {
        const { version } = selectAsset(release, this.arch, this.service.paths.kind);
        this.update = { from, version, release };
      }
    } catch { /* A failed background check stays hidden until the next opening. */ }
    finally {
      if (sequence === this.checkSequence) { this.checking = false; this.publish(); }
    }
  }

  private async installedVersion(): Promise<string | undefined> {
    return await exists(this.service.paths.core) ? this.service.version() : undefined;
  }

  async changeState(action: SwitchAction): Promise<void> {
    ++this.model.switchRevision;
    if (this.model.busy || this.model.selecting) { this.publish(); return; }
    this.model.switchOn = action === 'start';
    this.model.canExit = false;
    if (this.switching) { this.publish(); return; }
    this.switching = true; this.publish();
    try {
      for (;;) {
        const revision = this.model.switchRevision;
        const desired = this.model.switchOn ? 'start' : 'stop';
        try { await this.applyState(desired); }
        catch (error) {
          if (revision === this.model.switchRevision && !(error instanceof AuthorizationCancelled)) this.alert(errorMessage(error), true);
        }
        if (revision !== this.model.switchRevision) continue;
        await this.refresh(true);
        if (revision === this.model.switchRevision) break;
      }
    } finally { this.switching = false; this.publish(); }
  }

  private async applyState(action: SwitchAction): Promise<void> {
    requireOwner(this.owner);
    const state = await this.service.state();
    if (action === 'start' ? state.pid : !state.loaded) return;
    if (action === 'start') { await this.service.requireCore(); await this.service.validate(); }
    await this.authorize(action, '');
  }

  async chooseExit(exit: Exit, panel?: VpsClient): Promise<void> {
    if (this.model.busy || this.switching || !this.model.canExit) return;
    ++this.refreshSequence;
    this.switching = true; this.model.selecting = exit; this.model.canStart = false; this.publish();
    try {
      requireOwner(this.owner);
      if (!(await this.service.state()).pid) return;
      if (exit === 'direct' && !await this.service.directRoutingReady()) await this.authorize('direct', '');
      else if (exit === 'office' && !await this.service.officeRoutingReady()) await this.authorize('office', '');
      else await withDataLock(this.service.paths, this.owner, () => selectExit(this.service, exit, false, panel));
    } catch (error) {
      if (!(error instanceof AuthorizationCancelled)) this.alert(errorMessage(error), true);
    } finally {
      await this.refresh(true);
      this.model.selecting = undefined; this.switching = false; this.publish();
    }
  }

  async upgrade(): Promise<void> {
    if (this.model.busy || this.switching) return;
    const offered = this.update;
    this.model.busy = true; this.stage('Checking for updates…');
    try {
      requireOwner(this.owner);
      const external = await findExternalCore(this.service.paths);
      if (external) throw externalUpgradeError(external);
      const installed = await this.installedVersion();
      if (offered && offered.from !== (installed ?? 'Not installed')) throw new Error('The installed sing-box version changed. Check for updates again.');
      const release = offered?.release ?? await findUpdate(installed, this.fetcher);
      if (!release) { this.alert('sing-box is already up to date.', false); return; }
      const selected = selectAsset(release, this.arch, this.service.paths.kind);
      await withPreparedInstall(selected.version, async directory => {
        if (this.abort.signal.aborted) throw new AuthorizationCancelled();
        // Validate the saved config before asking for privileges; activation
        // rechecks the exact archive/config and the running state under its lock.
        if (await exists(this.service.paths.config)) await this.service.validate(join(directory, 'extracted', selected.folder, 'sing-box'));
        this.stage('Applying upgrade…');
        return activatePreparedAsUser(this.service, directory, this.owner, async () => {
          this.stage('Waiting for authorization…');
          return this.authorize('upgrade', directory);
        }, this.arch);
      }, this.fetcher, this.arch, this.downloader, this.service.runner, this.cacheRoot, {
        release, upgradeFrom: installed, signal: this.abort.signal,
        onStage: label => this.stage(label),
        onProgress: progress => {
          const label = progress.totalBytes ? `${Math.min(100, Math.floor(progress.receivedBytes * 100 / progress.totalBytes))}%` : `${(progress.receivedBytes / 1024 / 1024).toFixed(1)} MB`;
          this.stage(`Upgrading (${label})`);
        },
      }, this.service.paths.kind);
    } catch (error) { if (!(error instanceof AuthorizationCancelled) && !this.abort.signal.aborted) this.alert(errorMessage(error), true); }
    finally { this.model.busy = false; this.stamp = -1; await this.refresh(); }
  }
}
