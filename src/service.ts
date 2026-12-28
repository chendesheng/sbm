import { setTimeout as sleep } from 'node:timers/promises';
import { readFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Paths, type Runner, checked, exists, atomicWrite, optionalRead, restoreFile } from './system';
import { RoutingMode, directRoutingReady, officeRoutingReady, prepareRoutingConfig } from './routing-mode';
import { createServiceHost, type ServiceHost } from './hosts';

export type { ServiceState } from './hosts/types';
export { plist } from './hosts/launchd';

export async function coreVersion(runner: Runner, core: string): Promise<string> {
  const output = await checked(runner, [core, 'version']);
  const version = output.match(/sing-box version (\S+)/)?.[1];
  if (!version) throw new Error('Could not determine sing-box version.');
  return version;
}

export class Service {
  readonly host: ServiceHost;
  constructor(readonly paths: Paths, readonly runner: Runner, readonly timing = { attempts: 50, interval: 200, stableSamples: 5 }) {
    this.host = createServiceHost(paths, runner);
  }

  async state() { return this.host.state(); }

  async requireCore() {
    if (!await exists(this.paths.core)) throw new Error('sing-box is not installed. Run sbm install first.');
  }

  async validate(core = this.paths.core, config = this.paths.config) {
    if (!await exists(config)) throw new Error('No saved configuration. Run sbm start --config <file>.');
    await checked(this.runner, [core, 'check', '-D', this.paths.base, '-c', config]);
  }

  async version(core = this.paths.core): Promise<string> {
    return coreVersion(this.runner, core);
  }

  async configuredLogPath(): Promise<string | undefined> {
    const bytes = await optionalRead(this.paths.config);
    if (!bytes) return;
    // The core may also accept commented JSON. Status remains available in that case.
    try {
      const config = JSON.parse(bytes.toString()) as { log?: { output?: string } };
      if (config.log?.output) return resolve(this.paths.base, config.log.output);
    } catch { /* Service stdout/stderr locations are still reported. */ }
  }

  async directRoutingReady() { return directRoutingReady(this.paths); }
  async isDirectRouting() { return new RoutingMode(this.paths).isDirect(); }
  async officeRoutingReady() { return officeRoutingReady(this.paths); }
  async isOfficeRouting() { return new RoutingMode(this.paths).isOffice(); }

  async localExit(): Promise<'direct' | 'office' | undefined> {
    if (await this.isDirectRouting()) return 'direct';
    if (await this.isOfficeRouting()) return 'office';
  }

  async useDirectRouting(preserveResume = false) {
    await new RoutingMode(this.paths).change(true, preserveResume);
  }
  async useOfficeRouting(preserveResume = false) {
    await new RoutingMode(this.paths).changeLocal('office', preserveResume);
  }
  async useLocalRouting(exit: 'direct' | 'office', preserveResume = false) {
    if (exit === 'direct') await this.useDirectRouting(preserveResume);
    else await this.useOfficeRouting(preserveResume);
  }

  async setDirectRouting(direct: boolean, allowSetup = false): Promise<void> {
    if (!(await this.state()).pid) throw new Error('sing-box is not running. Run sbm start first.');
    if (direct) {
      // A setup restart can reset the controller mode. Keep the original
      // return mode if the old profile was already routing directly.
      const wasDirect = allowSetup && await this.isDirectRouting();
      if (allowSetup) await this.prepareDirectRouting();
      await this.useDirectRouting(wasDirect);
      return;
    }
    if (await directRoutingReady(this.paths, true) || await this.officeRoutingReady())
      await new RoutingMode(this.paths).change(false);
  }

  async setOfficeRouting(office: boolean, allowSetup = false): Promise<void> {
    if (!(await this.state()).pid) throw new Error('sing-box is not running. Run sbm start first.');
    if (office) {
      if (!allowSetup && !await this.officeRoutingReady())
        throw new Error('Office routing is not configured. Run sbm exit office to authorize setup.');
      const wasOffice = allowSetup && await this.isOfficeRouting();
      if (allowSetup) await this.prepareOfficeRouting();
      await this.useOfficeRouting(wasOffice);
      return;
    }
    if (await this.officeRoutingReady()) await new RoutingMode(this.paths).change(false);
  }

  private async prepareDirectRouting() {
    if (await this.directRoutingReady()) return;
    const candidate = `${this.paths.config}.${crypto.randomUUID()}.direct-setup`;
    try {
      await atomicWrite(candidate, await prepareRoutingConfig(this.paths));
      await this.start(candidate);
    } finally { await rm(candidate, { force: true }); }
  }

  private async prepareOfficeRouting() {
    if (await this.officeRoutingReady()) return;
    const candidate = `${this.paths.config}.${crypto.randomUUID()}.office-setup`;
    try {
      await atomicWrite(candidate, await prepareRoutingConfig(this.paths, true));
      await this.start(candidate);
    } finally { await rm(candidate, { force: true }); }
  }

  // Lifecycle operations still need to stop the core before replacing files.
  async stop() {
    if (!(await this.state()).loaded) return;
    await this.host.stop();
    for (let n = 0; n < this.timing.attempts; n++) {
      if (!(await this.state()).loaded) return;
      await sleep(this.timing.interval);
    }
    throw new Error('Timed out waiting for sing-box to stop.');
  }

  async launch() {
    await this.host.start();
    let lastPid: number | undefined;
    let stable = 0;
    for (let n = 0; n < this.timing.attempts; n++) {
      const current = await this.state();
      stable = current.pid && current.pid === lastPid ? stable + 1 : 0;
      lastPid = current.pid;
      if (stable >= this.timing.stableSamples) return;
      await sleep(this.timing.interval);
    }
    throw new Error(`sing-box did not remain running. See ${this.paths.stderr}`);
  }

  async start(source?: string): Promise<string> {
    await this.requireCore();
    const before = await this.state();
    if (!source && before.pid) return 'sing-box is already running.';
    const wasDirect = !!before.pid && await this.isDirectRouting();
    const wasOffice = !!before.pid && !wasDirect && await this.isOfficeRouting();
    const old = await optionalRead(this.paths.config);
    const candidate = `${this.paths.config}.${crypto.randomUUID()}.candidate`;
    try {
      if (source) {
        // Check the exact bytes that will be saved, in the service working directory.
        await atomicWrite(candidate, await readFile(source));
        await this.validate(this.paths.core, candidate);
      } else await this.validate();
      if (old && source) await atomicWrite(`${this.paths.config}.previous`, old);
      if (before.loaded) await this.stop();
      try {
        if (source) await atomicWrite(this.paths.config, await readFile(candidate));
        await this.launch();
      } catch (error) {
        try {
          await this.stop();
          await restoreFile(this.paths.config, old);
          if (before.loaded && old) {
            await this.launch();
            if (wasDirect) await this.useDirectRouting(true);
            else if (wasOffice) await this.useOfficeRouting(true);
          }
        } catch (rollback) {
          throw new Error(`${errorMessage(error)} Rollback failed: ${errorMessage(rollback)}`);
        }
        throw new Error(`${errorMessage(error)} Previous configuration and running state restored.`);
      }
      return 'sing-box started.';
    } finally { await rm(candidate, { force: true }); }
  }

  async enable() {
    await this.requireCore();
    await this.validate();
    await this.host.enableBoot();
  }

  async disable() { await this.host.disableBoot(); }

  async bootEnabled(): Promise<boolean> { return this.host.bootEnabled(); }
}

export function errorMessage(error: unknown) { return error instanceof Error ? error.message : String(error); }
