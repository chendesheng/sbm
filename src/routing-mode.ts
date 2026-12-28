import { readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { atomicWrite, optionalRead, type Paths } from './system';
import { PANEL_HOST, PANEL_PORT, panelAddress } from './vps-panel';

export const DIRECT_MODE = 'sbm-direct';
export const OFFICE_MODE = 'sbm-office';
// These tags are stored in existing sing-box configurations. Keep them stable.
const DIRECT = 'sbm-pause-direct';
// The existing authenticated SOCKS listener into the sing-box Tailscale mesh.
const OFFICE = 'mesh-tailscale';
const DNS = 'sbm-pause-dns';
const INTERNAL_CIDR = '100.96.0.0/24';
type Config = Record<string, any>;
const setupError = 'Direct routing is not configured. Run sbm exit direct to authorize setup.';
const officeSetupError = 'Office routing is not configured. Run sbm exit office to authorize setup.';

export async function readConfig(paths: Paths): Promise<Config> {
  try { return JSON.parse(await readFile(paths.config, 'utf8')); }
  catch { throw new Error('Direct routing requires a readable JSON configuration.'); }
}
function controller(config: Config): { url: string; secret: string } {
  const api = config.experimental?.clash_api;
  // Never send the private API credential to a non-loopback host or redirect.
  if (!api || typeof api.external_controller !== 'string' || !/^(127\.0\.0\.1|\[::1\]):\d+$/.test(api.external_controller)) {
    throw new Error('Direct routing requires a loopback Clash API controller (127.0.0.1 or ::1).');
  }
  return { url: `http://${api.external_controller}`, secret: api.secret || '' };
}
function ipv4Range(cidr: unknown): [number, number] | undefined {
  if (typeof cidr !== 'string') return undefined;
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?$/.exec(cidr.trim());
  if (!match) return undefined;
  const octets = match.slice(1, 5).map(Number);
  if (octets.some(part => part > 255)) return undefined;
  const bits = match[5] === undefined ? 32 : Number(match[5]);
  if (bits > 32) return undefined;
  const value = ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
  const size = 2 ** (32 - bits);
  const start = Math.floor(value / size) * size;
  return [start, start + size - 1];
}
const INTERNAL_RANGE = ipv4Range(INTERNAL_CIDR)!;
function intersectsInternal(cidr: unknown): boolean {
  const range = ipv4Range(cidr);
  return !!range && range[0] <= INTERNAL_RANGE[1] && range[1] >= INTERNAL_RANGE[0];
}
// Opt in only when this profile explicitly keeps a private resolver ahead of the direct override.
function privatePolicies(config: Config): Config[] {
  const dns = config.dns?.rules || [];
  const offset = dns.findIndex((r: Config) => r.clash_mode === DIRECT_MODE);
  return offset < 0 ? [] : dns.slice(0, offset);
}
function usesMagicDNS(config: Config): boolean {
  return privatePolicies(config).some(rule => rule.server === 'magicdns' && rule.action === 'route'
    && Array.isArray(rule.domain) && rule.domain.length > 0);
}
function isTailHost(cidr: string): boolean {
  const range = ipv4Range(cidr);
  return !!range && range[0] === range[1] && range[0] >= 0x64400000 && range[1] <= 0x647fffff;
}
const privateRanges = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'].map(cidr => ipv4Range(cidr)!);
function isPrivateSubnet(cidr: string): boolean {
  const range = ipv4Range(cidr);
  return !!range && privateRanges.some(([start, end]) => start <= range[0] && range[1] <= end);
}
function isMeshException(rule: Config, cidrs: string[]): boolean {
  if (rule.action !== 'route' || !cidrs.length) return false;
  if (cidrs.every(isPrivateSubnet)) {
    return (rule.outbound === 'mesh-tailscale' || rule.outbound === 'direct')
      && Object.keys(rule).every(key => ['action', 'outbound', 'ip_cidr', 'default_interface_address'].includes(key));
  }
  const host = ipv4Range(cidrs[0]);
  return cidrs.length === 1 && !!host && host[0] === host[1] && rule.outbound === 'mesh-tailscale'
    && rule.network === 'tcp' && Number.isInteger(rule.port) && rule.port > 0 && rule.port <= 65535
    && Object.keys(rule).every(key => ['action', 'outbound', 'ip_cidr', 'network', 'port'].includes(key));
}
function directRouteRules(config: Config, mode = DIRECT_MODE): Config[] {
  // Keep configured routes for the private internal network active in direct mode
  // instead of sending that traffic through the direct override.
  const rules: Config[] = config.route?.rules || [];
  const policies = privatePolicies(config);
  const magic = usesMagicDNS(config);
  const lan = policies.some(r => r.server === 'private-dns' && same(r.rule_set, ['internal-lan-domains']));
  return rules.flatMap((rule: Config) => {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule) || rule.clash_mode) return [];
    const cidrs = typeof rule.ip_cidr === 'string' ? [rule.ip_cidr]
      : Array.isArray(rule.ip_cidr) ? rule.ip_cidr : [];
    if (!rule.invert && rule.type !== 'logical') {
      // Some profiles explicitly mirror LAN and mesh routes in Direct. Respect
      // those exact copies without adding new exceptions to other profiles.
      if (magic && isMeshException(rule, cidrs)) {
        const mirror = { ...rule, clash_mode: mode };
        if (rules.some(candidate => candidate?.clash_mode === mode && same(candidate, mirror))) return [mirror];
      }
      if (magic && (rule.action === 'reject' || rule.action === 'resolve' && rule.server === 'magicdns')
          && policies.some(r => r.server === 'magicdns' && Array.isArray(r.domain)
            && r.domain.length && same(r.domain, rule.domain))) return [{ ...rule, clash_mode: mode }];
      if (lan && (same(rule.rule_set, ['internal-lan-domains'])
          || rule.action === 'resolve' && rule.server === 'private-dns' && same(rule.domain_suffix, ['internal']))) {
        return [{ ...rule, clash_mode: mode }];
      }
    }
    const internal = cidrs.filter((c: string) => intersectsInternal(c)
      || !rule.invert && (magic && isTailHost(c) || lan && c === '192.168.2.0/24'));
    if (!internal.length) return [];
    const copy: Config = internal.length === cidrs.length ? { ...rule }
      : { ...rule, ip_cidr: Array.isArray(rule.ip_cidr) ? internal : internal[0] };
    return [{ ...copy, clash_mode: mode }];
  });
}
// The control panel's numeric address is public, but its listener is only
// reachable via the configured VPS outbound. Never exempt the whole server.
function panelRoute(config: Config, mode = DIRECT_MODE): Config | undefined {
  const ip = panelAddress(config);
  if (!ip) return;
  const route = config.route?.rules?.find((rule: Config) =>
    (rule.domain === PANEL_HOST || Array.isArray(rule.domain) && rule.domain.includes(PANEL_HOST))
    && (!rule.action || rule.action === 'route') && typeof rule.outbound === 'string'
    && Object.keys(rule).every(key => ['domain', 'domain_suffix', 'outbound', 'action'].includes(key)));
  if (!route || !config.outbounds?.some((out: Config) => out.tag === route.outbound && !['direct', 'block', 'dns'].includes(out.type))) return;
  return { clash_mode: mode, network: 'tcp', ip_cidr: [`${ip}/32`], port: PANEL_PORT, action: 'route', outbound: route.outbound };
}
function routeRules(config: Config, layout: 'current' | 'without-panel' | 'original' = 'current') {
  const panel = layout === 'current' ? panelRoute(config) : undefined;
  return [
    { clash_mode: DIRECT_MODE, port: 53, action: 'hijack-dns' },
    ...(layout === 'original' ? [] : directRouteRules(config)),
    ...(panel ? [panel] : []),
    { clash_mode: DIRECT_MODE, action: 'route', outbound: DIRECT },
  ];
}
const officeFallback = { clash_mode: OFFICE_MODE, action: 'route', outbound: OFFICE };
function officePrefix(config: Config): Config[] {
  const panel = panelRoute(config, OFFICE_MODE);
  return [
    { clash_mode: OFFICE_MODE, port: 53, action: 'hijack-dns' },
    ...directRouteRules(config, OFFICE_MODE),
    ...(panel ? [panel] : []),
  ];
}
function officeOutboundReady(config: Config): boolean {
  return !!config.outbounds?.some((out: Config) => out?.tag === OFFICE
    && typeof out.type === 'string' && !['direct', 'block', 'dns'].includes(out.type));
}
function dnsRule() { return { clash_mode: DIRECT_MODE, action: 'route', server: DNS, disable_cache: true }; }
function directDnsRules(config: Config): Config[] {
  // Local host records remain valid when routing changes. Sending these names
  // upstream can create an OS/browser negative cache that outlives direct mode.
  const hosts = (config.dns?.servers || []).filter((server: Config) => server.type === 'hosts' && server.tag);
  return [...hosts.map((server: Config) => ({
    clash_mode: DIRECT_MODE, preferred_by: server.tag, action: 'route', server: server.tag,
  })), dnsRule()];
}
function same(value: unknown, expected: unknown): boolean {
  if (Array.isArray(expected)) return Array.isArray(value) && value.length === expected.length
    && expected.every((item, index) => same(value[index], item));
  if (expected && typeof expected === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const keys = Object.keys(expected);
    return Object.keys(value).length === keys.length
      && keys.every(key => same((value as Config)[key], (expected as Config)[key]));
  }
  return value === expected;
}
function matches(value: Config | undefined, expected: Config): boolean {
  return !!value && same(value, expected);
}
function dnsRulesOffset(config: Config, rules: Config[]): number {
  const existing: Config[] = config.dns?.rules || [];
  // Explicit DNS policies may precede the managed direct routing block, for example a
  // private zone whose authoritative resolver must remain reachable in direct mode.
  const offset = existing.findIndex(rule => rule.clash_mode === DIRECT_MODE);
  return offset >= 0 && rules.every((rule, index) => matches(existing[offset + index], rule)) ? offset : -1;
}
function routeRulesMatch(config: Config, rules: Config[]): boolean {
  return rules.every((rule, index) => matches(config.route?.rules?.[index], rule));
}
function routeRulesMatchAt(config: Config, offset: number, rules: Config[]): boolean {
  return rules.every((rule, index) => matches(config.route?.rules?.[offset + index], rule));
}
function preparedWith(config: Config, route: Config[], dns: Config[]): boolean {
  return routeRulesMatch(config, route)
    && dnsRulesOffset(config, dns) >= 0
    && !!config.outbounds?.some((x: Config) => matches(x, { type: 'direct', tag: DIRECT, domain_resolver: DNS }))
    && !!config.dns?.servers?.some((x: Config) => matches(x, { type: 'local', tag: DNS }));
}
export function isPrepared(config: Config): boolean {
  return preparedWith(config, routeRules(config), directDnsRules(config));
}
// Older profiles sent everything to W77 immediately after the private exceptions.
// Recognize only the exact managed layout so migration never moves a custom rule.
function officeLayout(config: Config): 'current' | 'legacy' | undefined {
  if (!officeOutboundReady(config) || !Array.isArray(config.route?.rules)) return;
  const rules: Config[] = config.route.rules;
  const offset = isPrepared(config) ? routeRules(config).length : 0;
  const prefix = officePrefix(config);
  if (!routeRulesMatchAt(config, offset, prefix)
      || rules.filter(rule => rule?.clash_mode === OFFICE_MODE).length !== prefix.length + 1) return;
  if (matches(rules[rules.length - 1], officeFallback)) return 'current';
  if (matches(rules[offset + prefix.length], officeFallback)) return 'legacy';
}
export function isOfficePrepared(config: Config): boolean { return officeLayout(config) === 'current'; }
function legacyRouteBlock(config: Config): Config[] | undefined {
  return [routeRules(config), routeRules(config, 'without-panel'), routeRules(config, 'original')].find(route =>
    [directDnsRules(config), [dnsRule()]].some(dns => preparedWith(config, route, dns)));
}
export async function directRoutingReady(paths: Paths, allowLegacy = false): Promise<boolean> {
  let config: Config;
  try { config = JSON.parse(await readFile(paths.config, 'utf8')); }
  catch (error) { if (error instanceof SyntaxError) return false; throw error; }
  if (!config || !(isPrepared(config) || allowLegacy && legacyRouteBlock(config))) return false;
  controller(config);
  return true;
}
export async function officeRoutingReady(paths: Paths, allowLegacy = false): Promise<boolean> {
  let config: Config;
  try { config = JSON.parse(await readFile(paths.config, 'utf8')); }
  catch (error) { if (error instanceof SyntaxError) return false; throw error; }
  if (!config) return false;
  const layout = officeLayout(config);
  if (!layout || (layout === 'legacy' && !allowLegacy)) return false;
  controller(config);
  return true;
}
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  if (!address || typeof address === 'string') throw new Error('Cannot allocate the routing controller port.');
  return address.port;
}
function addOfficeBlock(config: Config) {
  const layout = officeLayout(config);
  if (layout === 'current') return;
  if (layout === 'legacy') {
    const rules: Config[] = config.route.rules;
    const index = rules.findIndex(rule => matches(rule, officeFallback));
    rules.splice(index, 1);
    rules.push(officeFallback);
    return;
  }
  if (JSON.stringify(config).includes(`"clash_mode":"${OFFICE_MODE}"`)
      || !officeOutboundReady(config)) {
    if (!officeOutboundReady(config)) throw new Error(`Office routing requires the configured ${OFFICE} outbound.`);
    throw new Error('Configuration uses reserved sbm routing names. Remove the conflicting entries before setup.');
  }
  const offset = isPrepared(config) ? routeRules(config).length : 0;
  config.route.rules = [...config.route.rules.slice(0, offset), ...officePrefix(config), ...config.route.rules.slice(offset), officeFallback];
}
export async function prepareRoutingConfig(paths: Paths, office = false): Promise<string> {
  const config = await readConfig(paths);
  if (isPrepared(config)) {
    controller(config);
    if (office) addOfficeBlock(config);
    return JSON.stringify(config, null, 2) + '\n';
  }
  if (office && officeLayout(config)) {
    controller(config);
    addOfficeBlock(config);
    return JSON.stringify(config, null, 2) + '\n';
  }
  const previous = legacyRouteBlock(config);
  if (previous) {
    controller(config);
    const route = routeRules(config);
    if (!routeRulesMatch(config, route)) {
      config.route.rules = [...route, ...config.route.rules.slice(previous.length)];
    }
    if (dnsRulesOffset(config, directDnsRules(config)) < 0) {
      const offset = dnsRulesOffset(config, [dnsRule()]);
      config.dns.rules = [...config.dns.rules.slice(0, offset), ...directDnsRules(config), ...config.dns.rules.slice(offset + 1)];
    }
    if (office) addOfficeBlock(config);
    return JSON.stringify(config, null, 2) + '\n';
  }
  // Older Direct blocks remain untouched: add the independent Office block at
  // the start when this profile is already using a loopback controller.
  if (office && officeOutboundReady(config) && !JSON.stringify(config).includes(`"clash_mode":"${OFFICE_MODE}"`)) {
    controller(config);
    addOfficeBlock(config);
    return JSON.stringify(config, null, 2) + '\n';
  }
  if (JSON.stringify(config).includes(`"clash_mode":"${DIRECT_MODE}"`) || config.outbounds?.some((x: Config) => x.tag === DIRECT)
      || config.dns?.servers?.some((x: Config) => x.tag === DNS) || JSON.stringify(config).includes(`"clash_mode":"${OFFICE_MODE}"`))
    throw new Error('Configuration uses reserved sbm routing names. Remove the conflicting entries before setup.');
  config.experimental ??= {};
  config.experimental.clash_api ??= {};
  const api = config.experimental.clash_api;
  if (!api.external_controller) api.external_controller = `127.0.0.1:${await freePort()}`;
  controller(config);
  api.secret ||= crypto.randomUUID();
  config.route ??= {};
  config.route.rules = [...routeRules(config), ...(config.route.rules || [])];
  config.dns ??= {};
  if (!config.dns.servers?.length) config.route.default_domain_resolver ??= DNS;
  // Preserve the implicit first-server default when adding our resolver.
  config.dns.servers = [...(config.dns.servers || []), { type: 'local', tag: DNS }];
  config.dns.rules = [...directDnsRules(config), ...(config.dns.rules || [])];
  config.outbounds = [...(config.outbounds || []), { type: 'direct', tag: DIRECT, domain_resolver: DNS }];
  if (office) addOfficeBlock(config);
  return JSON.stringify(config, null, 2) + '\n';
}

// The controller reports both the original tailnet addresses and rewritten
// private destinations. Never reset a private session when switching modes.
function internetConnection(row: Config, panelIP?: string): boolean {
  const m = row.metadata || {};
  const host = (m.host || '').toLowerCase().replace(/\.$/, '');
  if (host && (!host.includes('.') || host.endsWith('.internal') || host.endsWith('.ts.net'))) return false;
  if (row.rule?.includes('internal-lan-domains') ||
      row.chains?.some((c: string) => ['private-mesh', 'mesh-tailscale', 'office-route', 'office-lan'].includes(c))) return false;
  const ip = (m.destinationIP || '').toLowerCase().replace(/^::ffff:/, '');
  if (panelIP && (ip || host) === panelIP && Number(m.destinationPort) === PANEL_PORT && m.network === 'tcp') return false;
  if (!ip) return !!host;
  if (ip.includes(':')) return /^[23][0-9a-f]{3}:/.test(ip);
  return !!ipv4Range(ip) && !isTailHost(ip)
    && !/^(?:0|10|127|169\.254|172\.(?:1[6-9]|2[0-9]|3[01])|192\.168)\./.test(ip);
}

export class RoutingMode {
  constructor(readonly paths: Paths, readonly fetcher: typeof fetch = fetch) {}
  async pendingResume() { return !!await optionalRead(join(this.paths.base, 'routing-resume.json')); }
  private async request(path: string, method = 'GET', body?: string): Promise<Response> {
    const config = await readConfig(this.paths);
    if (!isPrepared(config) && !legacyRouteBlock(config) && !officeLayout(config)) throw new Error(setupError);
    return this.send(controller(config), path, method, body);
  }
  private async send(api: { url: string; secret: string }, path: string, method: string, body?: string): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetcher(api.url + path, {
        method, body, redirect: 'error', signal: AbortSignal.timeout(3000),
        headers: { 'Content-Type': 'application/json', ...(api.secret ? { Authorization: `Bearer ${api.secret}` } : {}) },
      });
    } catch { throw new Error('Cannot reach the sing-box routing controller. The service has not been stopped.'); }
    if (method === 'DELETE' && path.startsWith('/connections/') && response.status === 404) return response;
    if (!response.ok) throw new Error(`Routing controller returned HTTP ${response.status}.`);
    return response;
  }
  async mode(): Promise<string> {
    const data = await (await this.request('/configs')).json() as { mode?: string };
    if (!data.mode) throw new Error('Routing controller returned no mode.');
    return data.mode;
  }
  async isDirect(): Promise<boolean> {
    if (!await directRoutingReady(this.paths, true)) return false;
    return await this.mode() === DIRECT_MODE;
  }
  async isOffice(): Promise<boolean> {
    if (!await officeRoutingReady(this.paths, true)) return false;
    return await this.mode() === OFFICE_MODE;
  }
  async change(direct: boolean, preserveResume = false): Promise<void> {
    await this.changeLocal(direct ? 'direct' : undefined, preserveResume);
  }
  async changeLocal(exit: 'direct' | 'office' | undefined, preserveResume = false): Promise<void> {
    const before = await this.mode();
    const local = before === DIRECT_MODE || before === OFFICE_MODE;
    const statePath = join(this.paths.base, 'routing-resume.json');
    let next = exit === 'office' ? OFFICE_MODE : DIRECT_MODE;
    if (exit) {
      // Save before changing the mode; repeated local exit selections must preserve the original mode.
      if (!local && !(preserveResume && await optionalRead(statePath))) await atomicWrite(statePath, JSON.stringify({ mode: before }) + '\n');
    } else {
      const saved = await optionalRead(statePath);
      if (!local && !saved) return;
      const config = await readConfig(this.paths);
      next = local ? (saved ? JSON.parse(saved.toString()).mode : config.experimental?.clash_api?.default_mode || 'rule') : before;
      if (typeof next !== 'string' || !next || next === DIRECT_MODE || next === OFFICE_MODE) throw new Error('Invalid saved routing resume mode.');
    }
    await this.request('/configs', 'PATCH', JSON.stringify({ mode: next }));
    if (await this.mode() !== next) throw new Error('sing-box did not apply the requested routing mode.');
    // Preserve private sessions and any panel request in flight.
    try {
      const active = await readConfig(this.paths);
      const panelIP = panelRoute(active) ? panelAddress(active) : undefined;
      if (usesMagicDNS(active) || panelIP) {
        const api = controller(active);
        const data = await (await this.send(api, '/connections', 'GET')).json() as { connections?: Config[] };
        for (const row of data.connections || []) {
          if (!internetConnection(row, panelIP)) continue;
          if (typeof row.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(row.id)) throw new Error('Invalid connection ID');
          await this.send(api, '/connections/' + row.id, 'DELETE');
        }
      } else await this.request('/connections', 'DELETE');
    }
    catch { throw new Error('Routing mode changed, but existing connections could not be closed. Retry the same action to close them.'); }
    if (!exit) await rm(statePath, { force: true });
  }
}
