import { readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { atomicWrite, optionalRead, type Paths } from './system';

export const PAUSED_MODE = 'sbm-direct';
const DIRECT = 'sbm-pause-direct';
const DNS = 'sbm-pause-dns';
const INTERNAL_CIDR = '100.96.0.0/24';
type Config = Record<string, any>;
const setupError = 'Routing pause is not configured. Use Pause once to authorize its setup.';

export async function readConfig(paths: Paths): Promise<Config> {
  try { return JSON.parse(await readFile(paths.config, 'utf8')); }
  catch { throw new Error('Routing pause requires a readable JSON configuration.'); }
}
function controller(config: Config): { url: string; secret: string } {
  const api = config.experimental?.clash_api;
  // Never send the private API credential to a non-loopback host or redirect.
  if (!api || typeof api.external_controller !== 'string' || !/^(127\.0\.0\.1|\[::1\]):\d+$/.test(api.external_controller)) {
    throw new Error('Routing pause requires a loopback Clash API controller (127.0.0.1 or ::1).');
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
function pauseRouteRules(config: Config): Config[] {
  // Keep configured routes for the private internal network active in Pause
  // instead of sending that traffic through the direct override.
  const rules: Config[] = config.route?.rules || [];
  return rules.flatMap((rule: Config) => {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule) || rule.clash_mode) return [];
    const cidrs = typeof rule.ip_cidr === 'string' ? [rule.ip_cidr]
      : Array.isArray(rule.ip_cidr) ? rule.ip_cidr : [];
    const internal = cidrs.filter(intersectsInternal);
    if (!internal.length) return [];
    const copy: Config = internal.length === cidrs.length ? { ...rule }
      : { ...rule, ip_cidr: Array.isArray(rule.ip_cidr) ? internal : internal[0] };
    return [{ ...copy, clash_mode: PAUSED_MODE }];
  });
}
function routeRules(config: Config, preserveInternal = true) {
  return [
    { clash_mode: PAUSED_MODE, port: 53, action: 'hijack-dns' },
    ...(preserveInternal ? pauseRouteRules(config) : []),
    { clash_mode: PAUSED_MODE, action: 'route', outbound: DIRECT },
  ];
}
function dnsRule() { return { clash_mode: PAUSED_MODE, action: 'route', server: DNS, disable_cache: true }; }
function pauseDnsRules(config: Config): Config[] {
  // Local host records remain valid when routing changes. Sending these names
  // upstream can create an OS/browser negative cache that outlives Pause.
  const hosts = (config.dns?.servers || []).filter((server: Config) => server.type === 'hosts' && server.tag);
  return [...hosts.map((server: Config) => ({
    clash_mode: PAUSED_MODE, preferred_by: server.tag, action: 'route', server: server.tag,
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
  // Explicit DNS policies may precede the managed Pause block, for example a
  // private zone whose authoritative resolver must remain reachable in Pause.
  const offset = existing.findIndex(rule => rule.clash_mode === PAUSED_MODE);
  return offset >= 0 && rules.every((rule, index) => matches(existing[offset + index], rule)) ? offset : -1;
}
function routeRulesMatch(config: Config, rules: Config[]): boolean {
  return rules.every((rule, index) => matches(config.route?.rules?.[index], rule));
}
function preparedWith(config: Config, route: Config[], dns: Config[]): boolean {
  return routeRulesMatch(config, route)
    && dnsRulesOffset(config, dns) >= 0
    && !!config.outbounds?.some((x: Config) => matches(x, { type: 'direct', tag: DIRECT, domain_resolver: DNS }))
    && !!config.dns?.servers?.some((x: Config) => matches(x, { type: 'local', tag: DNS }));
}
export function isPrepared(config: Config): boolean {
  return preparedWith(config, routeRules(config), pauseDnsRules(config));
}
function isLegacyPrepared(config: Config): boolean {
  if (isPrepared(config)) return false;
  return [routeRules(config), routeRules(config, false)].some(route =>
    [pauseDnsRules(config), [dnsRule()]].some(dns => preparedWith(config, route, dns)));
}
export async function routingPauseReady(paths: Paths, allowLegacy = false): Promise<boolean> {
  let config: Config;
  try { config = JSON.parse(await readFile(paths.config, 'utf8')); }
  catch (error) { if (error instanceof SyntaxError) return false; throw error; }
  if (!config || !(isPrepared(config) || allowLegacy && isLegacyPrepared(config))) return false;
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
export async function prepareRoutingConfig(paths: Paths): Promise<string> {
  const config = await readConfig(paths);
  if (isPrepared(config)) { controller(config); return JSON.stringify(config, null, 2) + '\n'; }
  if (isLegacyPrepared(config)) {
    controller(config);
    const route = routeRules(config);
    if (!routeRulesMatch(config, route)) {
      config.route.rules = [...route, ...config.route.rules.slice(2)];
    }
    if (dnsRulesOffset(config, pauseDnsRules(config)) < 0) {
      const offset = dnsRulesOffset(config, [dnsRule()]);
      config.dns.rules = [...config.dns.rules.slice(0, offset), ...pauseDnsRules(config), ...config.dns.rules.slice(offset + 1)];
    }
    return JSON.stringify(config, null, 2) + '\n';
  }
  if (JSON.stringify(config).includes(`"clash_mode":"${PAUSED_MODE}"`) || config.outbounds?.some((x: Config) => x.tag === DIRECT)
      || config.dns?.servers?.some((x: Config) => x.tag === DNS)) throw new Error('Configuration uses reserved sbm pause names. Remove the conflicting entries before setup.');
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
  config.dns.rules = [...pauseDnsRules(config), ...(config.dns.rules || [])];
  config.outbounds = [...(config.outbounds || []), { type: 'direct', tag: DIRECT, domain_resolver: DNS }];
  return JSON.stringify(config, null, 2) + '\n';
}

export class RoutingMode {
  constructor(readonly paths: Paths, readonly fetcher: typeof fetch = fetch) {}
  async pendingResume() { return !!await optionalRead(join(this.paths.base, 'routing-resume.json')); }
  private async request(path: string, method = 'GET', body?: string): Promise<Response> {
    const config = await readConfig(this.paths);
    if (!isPrepared(config) && !isLegacyPrepared(config)) throw new Error(setupError);
    const api = controller(config);
    let response: Response;
    try {
      response = await this.fetcher(api.url + path, {
        method, body, redirect: 'error', signal: AbortSignal.timeout(3000),
        headers: { 'Content-Type': 'application/json', ...(api.secret ? { Authorization: `Bearer ${api.secret}` } : {}) },
      });
    } catch { throw new Error('Cannot reach the sing-box routing controller. The service has not been stopped.'); }
    if (!response.ok) throw new Error(`Routing controller returned HTTP ${response.status}.`);
    return response;
  }
  async mode(): Promise<string> {
    const data = await (await this.request('/configs')).json() as { mode?: string };
    if (!data.mode) throw new Error('Routing controller returned no mode.');
    return data.mode;
  }
  async paused(): Promise<boolean> {
    if (!await routingPauseReady(this.paths, true)) return false;
    return await this.mode() === PAUSED_MODE;
  }
  async change(paused: boolean, preserveResume = false): Promise<void> {
    const before = await this.mode();
    const statePath = join(this.paths.base, 'routing-resume.json');
    let next = PAUSED_MODE;
    if (paused) {
      // Save before changing the mode; repeated Pause must not erase the resume mode.
      if (before !== PAUSED_MODE && !(preserveResume && await optionalRead(statePath))) await atomicWrite(statePath, JSON.stringify({ mode: before }) + '\n');
    } else {
      const saved = await optionalRead(statePath);
      if (before !== PAUSED_MODE && !saved) return;
      const config = await readConfig(this.paths);
      next = before !== PAUSED_MODE ? before : saved ? JSON.parse(saved.toString()).mode : config.experimental?.clash_api?.default_mode || 'rule';
      if (typeof next !== 'string' || !next || next === PAUSED_MODE) throw new Error('Invalid saved routing resume mode.');
    }
    await this.request('/configs', 'PATCH', JSON.stringify({ mode: next }));
    if (await this.mode() !== next) throw new Error('sing-box did not apply the requested routing mode.');
    // Existing TCP/UDP sessions must reconnect through the new route too.
    try { await this.request('/connections', 'DELETE'); }
    catch { throw new Error('Routing mode changed, but existing connections could not be closed. Retry the same action to close them.'); }
    if (!paused) await rm(statePath, { force: true });
  }
}
