import { join } from 'node:path';
import { Paths, atomicWrite, checked, exists, type Runner } from '../system';
import type { ServiceHost, ServiceState } from './types';

const unit = 'sbm-sing-box.service';
const systemctl = '/usr/bin/systemctl';

// Linux has one system-wide instance. The unit only runs root-managed files.
function definition(paths: Paths): string {
  // systemd expands percent specifiers even inside quotes. The ':' prefix
  // disables environment substitution in the executable path.
  const core = paths.core;
  if (/[\x00-\x1f\x7f]/.test(core)) throw new Error('Unsupported control character in sing-box path.');
  const executable = core.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%');
  return `[Unit]
Description=sing-box managed by sbm
Wants=network-online.target
After=network-online.target

[Service]
Type=exec
WorkingDirectory=/var/lib/sbm
ExecStart=":${executable}" run -D /var/lib/sbm -c /var/lib/sbm/config.json
Restart=on-failure
RestartSec=3
UMask=0077
StandardOutput=append:/var/lib/sbm/logs/stdout.log
StandardError=append:/var/lib/sbm/logs/stderr.log

[Install]
WantedBy=multi-user.target
`;
}

export class SystemdHost implements ServiceHost {
  constructor(readonly paths: Paths, readonly runner: Runner) {}

  async state(): Promise<ServiceState> {
    const result = await this.runner([systemctl, 'show', unit, '--property=LoadState,ActiveState,MainPID']);
    if (/^LoadState=not-found$/m.test(result.stdout)) return { loaded: false, state: 'stopped' };
    if (result.code !== 0) throw new Error(`Cannot read systemd state: ${result.stderr || result.stdout}`);
    const state = result.stdout.match(/^ActiveState=(.+)$/m)?.[1];
    if (!state) throw new Error('Missing ActiveState in systemd response.');
    const loaded = state !== 'inactive' && state !== 'failed';
    const pid = Number(result.stdout.match(/^MainPID=(\d+)$/m)?.[1]);
    return { loaded, state, pid: loaded && pid > 0 ? pid : undefined };
  }

  private async installUnit(): Promise<void> {
    await atomicWrite(join(this.paths.bootDir, unit), definition(this.paths), 0o644);
    await checked(this.runner, [systemctl, 'daemon-reload']);
  }

  async start(): Promise<void> {
    await this.installUnit();
    await checked(this.runner, [systemctl, 'start', unit]);
  }

  async stop(): Promise<void> { await checked(this.runner, [systemctl, 'stop', unit]); }

  async bootEnabled(): Promise<boolean> {
    if (!await exists(join(this.paths.bootDir, unit))) return false;
    const result = await this.runner([systemctl, 'is-enabled', unit]);
    if (result.stdout.trim() === 'disabled') return false;
    if (result.code !== 0) throw new Error(`Cannot read systemd boot state: ${result.stderr || result.stdout}`);
    return result.stdout.trim() === 'enabled';
  }

  async enableBoot(): Promise<void> {
    await this.installUnit();
    await checked(this.runner, [systemctl, 'enable', unit]);
  }

  async disableBoot(): Promise<void> {
    if (await this.bootEnabled()) await checked(this.runner, [systemctl, 'disable', unit]);
  }
}
