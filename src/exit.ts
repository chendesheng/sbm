import { setTimeout as sleep } from 'node:timers/promises';
import { VpsClient, exitNames, vpsOrigin, type ExitMode } from './app/vps';
import type { Service } from './service';

export const exits = ['direct', 'office', 'dmit', 'japan', 'la'] as const;
export type Exit = typeof exits[number];
export type LocalExit = Exclude<Exit, 'dmit' | 'japan' | 'la'>;
export const remoteModes: Record<Exclude<Exit, LocalExit>, ExitMode> = { dmit: 'off', japan: 'japan', la: 'usa_la' };
export function exitName(exit: Exit) {
  return exit === 'direct' ? 'Direct' : exit === 'office' ? 'Office' : exitNames[remoteModes[exit]];
}

// Direct is local. The panel's "off" mode still routes through DMIT.
// Confirm the shared exit before moving traffic away from the local direct route.
export async function selectExit(service: Service, exit: Exit, allowSetup = false, panel?: VpsClient): Promise<string> {
  if (!(await service.state()).pid) throw new Error('sing-box is not running. Run sbm start first.');
  if (exit === 'direct') {
    await service.setDirectRouting(true, allowSetup);
  } else if (exit === 'office') {
    await service.setOfficeRouting(true, allowSetup);
  } else {
    const client = panel || new VpsClient(fetch, await vpsOrigin(service.paths));
    const mode = remoteModes[exit];
    let status = await client.status();
    if (status.switch_in_progress && status.requested_mode !== mode) throw new Error('Another VPS exit change is in progress.');
    if (!status.switch_in_progress && status.mode !== mode) {
      try { await client.select(mode); }
      catch { throw new Error('Could not confirm the VPS exit request. Check the exit before trying again.'); }
      status = await client.status();
    }
    const deadline = Date.now() + 30_000;
    while (status.switch_in_progress && status.requested_mode === mode && Date.now() < deadline) {
      await sleep(500);
      status = await client.status();
    }
    if (status.switch_in_progress || status.mode !== mode) throw new Error(`The VPS has not confirmed ${exitNames[mode]}. Local routing was left unchanged.`);
    await service.setDirectRouting(false);
  }
  return `Exit: ${exitName(exit)}`;
}
