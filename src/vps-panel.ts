import { isIP } from 'node:net';

export const PANEL_HOST = 'vps.internal';
export const PANEL_PORT = 8787;
export type PanelConfig = { dns?: { servers?: { type?: string; predefined?: Record<string, unknown> }[] } };

// The menu client and the direct-mode exception must select the same endpoint.
export function panelAddress(config: PanelConfig): string | undefined {
  for (const server of config.dns?.servers || []) {
    if (server.type !== 'hosts') continue;
    const addresses = server.predefined?.[PANEL_HOST];
    const ip = Array.isArray(addresses) ? addresses.find((value: unknown) => typeof value === 'string' && isIP(value) === 4) : undefined;
    if (ip) return ip;
  }
}
