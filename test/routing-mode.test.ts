import { VpsClient } from '../src/app/vps';
import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Paths } from '../src/system';
import { DIRECT_MODE, OFFICE_MODE, RoutingMode, prepareRoutingConfig, directRoutingReady, officeRoutingReady, isPrepared, isOfficePrepared } from '../src/routing-mode';
import { Service } from '../src/service';
import { statusText } from '../src/status';
import { AppController } from '../src/app/controller';

const folders: string[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) server.stop(true);
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});
async function fixture() {
  const base = await mkdtemp(join(tmpdir(), 'sbm-routing-')); folders.push(base);
  const paths = Paths.macos(base, join(base, 'boot')); await paths.prepare();
  let mode = 'Global', closes = 0, failPatch = false, ignorePatch = false, failClose = false;
  const requests: string[] = [];
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    expect(request.headers.get('Authorization')).toBe('Bearer test-secret');
    requests.push(request.method + ' ' + new URL(request.url).pathname);
    if (request.method === 'PATCH') {
      if (failPatch) return new Response('', { status: 503 });
      const body = await request.json() as { mode: string };
      if (!ignorePatch) mode = body.mode;
    }
    if (request.method === 'DELETE') {
      if (failClose) return new Response('', { status: 503 });
      closes++;
    }
    return Response.json({ mode });
  } }); servers.push(server);
  const original = {
    experimental: { clash_api: { external_controller: `127.0.0.1:${server.port}`, secret: 'test-secret' } },
    route: { rules: [{ action: 'reject' }] },
    dns: { servers: [{ type: 'udp', tag: 'original', server: '127.0.0.1' }], rules: [{ action: 'reject' }] },
    outbounds: [{ type: 'direct', tag: 'direct' }],
  };
  await writeFile(paths.config, JSON.stringify(original));
  const prepared = await prepareRoutingConfig(paths);
  await writeFile(paths.config, prepared);
  return { paths, original, prepared, requests, routing: new RoutingMode(paths), get mode() { return mode; }, get closes() { return closes; },
    set failPatch(value: boolean) { failPatch = value; }, set ignorePatch(value: boolean) { ignorePatch = value; }, set failClose(value: boolean) { failClose = value; } };
}
async function withOfficeRouting(f: Awaited<ReturnType<typeof fixture>>) {
  const config = JSON.parse(await readFile(f.paths.config, 'utf8'));
  config.outbounds.push({ type: 'socks', tag: 'mesh-tailscale', server: '127.0.0.1', server_port: 32856 });
  await writeFile(f.paths.config, JSON.stringify(config));
  const prepared = await prepareRoutingConfig(f.paths, true);
  await writeFile(f.paths.config, prepared);
  return JSON.parse(prepared);
}
test('setup puts direct traffic and DNS ahead of existing rules and preserves normal defaults', async () => {
  const f = await fixture(); const config = JSON.parse(f.prepared);
  expect(config.route.rules.slice(2)).toEqual(f.original.route.rules);
  expect(config.dns.rules.slice(1)).toEqual(f.original.dns.rules);
  expect(config.dns.servers[0]).toEqual(f.original.dns.servers[0]);
  expect(config.route.rules[0]).toEqual({ clash_mode: DIRECT_MODE, port: 53, action: 'hijack-dns' });
  expect(config.route.rules[1]).toEqual({ clash_mode: DIRECT_MODE, action: 'route', outbound: 'sbm-pause-direct' });
  expect(config.outbounds[1].domain_resolver).toBe(config.dns.rules[0].server);
  expect(await directRoutingReady(f.paths)).toBe(true);
  expect(await prepareRoutingConfig(f.paths)).toBe(f.prepared);
});
test('Direct closes old connections and a VPS exit restores the previous mode after repeated switches', async () => {
  const f = await fixture(); await f.routing.change(true); await f.routing.change(true);
  expect(f.mode).toBe(DIRECT_MODE); expect(await f.routing.isDirect()).toBe(true);
  expect(f.closes).toBe(2);
  await f.routing.change(false);
  expect(f.mode).toBe('Global'); expect(f.closes).toBe(3);
  expect(await f.routing.isDirect()).toBe(false);
  await f.routing.change(false); expect(f.closes).toBe(3);
});
test('Office setup keeps Direct first, falls back after the normal rules, and is idempotent', async () => {
  const f = await fixture();
  const config = JSON.parse(f.prepared);
  config.outbounds.push({ type: 'socks', tag: 'mesh-tailscale', server: '127.0.0.1', server_port: 32856 });
  await writeFile(f.paths.config, JSON.stringify(config));
  expect(isOfficePrepared(config)).toBe(false);
  expect(await officeRoutingReady(f.paths)).toBe(false);
  const prepared = JSON.parse(await prepareRoutingConfig(f.paths, true));
  expect(isOfficePrepared(prepared)).toBe(true);
  let directLength = 0;
  while (config.route.rules[directLength]?.clash_mode === DIRECT_MODE) directLength++;
  expect(prepared.route.rules.slice(0, directLength)).toEqual(config.route.rules.slice(0, directLength));
  const block = prepared.route.rules.slice(directLength);
  let officeLength = 0;
  while (block[officeLength]?.clash_mode === OFFICE_MODE) officeLength++;
  expect(block[0]).toEqual({ clash_mode: OFFICE_MODE, port: 53, action: 'hijack-dns' });
  expect(block.at(-1)).toEqual({ clash_mode: OFFICE_MODE, action: 'route', outbound: 'mesh-tailscale' });
  expect(block.slice(officeLength, -1)).toEqual(config.route.rules.slice(directLength));
  await writeFile(f.paths.config, JSON.stringify(prepared));
  expect(await officeRoutingReady(f.paths)).toBe(true);
  expect(await directRoutingReady(f.paths)).toBe(true);
  expect(await prepareRoutingConfig(f.paths, true)).toBe(JSON.stringify(prepared, null, 2) + '\n');
  expect(await prepareRoutingConfig(f.paths)).toBe(JSON.stringify(prepared, null, 2) + '\n');
});
test('Office migrates the old catch-all behind LAN, China, special and managed routes', async () => {
  const f = await fixture();
  const config = JSON.parse(f.prepared);
  config.outbounds.push({ type: 'socks', tag: 'mesh-tailscale', server: '127.0.0.1', server_port: 32856 });
  const dns = { clash_mode: OFFICE_MODE, port: 53, action: 'hijack-dns' };
  const fallback = { clash_mode: OFFICE_MODE, action: 'route', outbound: 'mesh-tailscale' };
  const normal = [
    { ip_cidr: ['192.168.8.0/24'], action: 'route', outbound: 'mesh-tailscale' },
    { rule_set: ['sbm-direct-priority'], outbound: 'direct' },
    { action: 'sniff' },
    { ip_is_private: true, outbound: 'direct' },
    { rule_set: ['geosite-cn'], outbound: 'direct' },
    { action: 'resolve', strategy: 'ipv4_only' },
    { rule_set: ['geoip-cn'], outbound: 'direct' },
  ];
  const direct = config.route.rules.slice(0, 2);
  config.route = { final: 'proxy', rules: [...direct, dns, fallback, ...normal] };
  await writeFile(f.paths.config, JSON.stringify(config));
  await f.routing.changeLocal('office');
  expect(await f.routing.isOffice()).toBe(true);
  expect(await officeRoutingReady(f.paths)).toBe(false);
  const updated = JSON.parse(await prepareRoutingConfig(f.paths, true));
  expect(updated.route).toEqual({ final: 'proxy', rules: [...direct, dns, ...normal, fallback] });
  expect(isPrepared(updated)).toBe(true);
  expect(isOfficePrepared(updated)).toBe(true);
  await writeFile(f.paths.config, JSON.stringify(updated));
  expect(JSON.parse(await prepareRoutingConfig(f.paths, true))).toEqual(updated);
  await f.routing.change(false);
  expect(f.mode).toBe('Global');
  config.route.rules.push({ ...fallback, port: 80 });
  await writeFile(f.paths.config, JSON.stringify(config));
  await expect(prepareRoutingConfig(f.paths, true)).rejects.toThrow('reserved');
});
test('Office preparation mirrors configured internal routes and private DNS policies', async () => {
  const f = await fixture();
  const config = JSON.parse(f.prepared);
  config.outbounds.push({ type: 'socks', tag: 'mesh-tailscale', server: '127.0.0.1', server_port: 32856 });
  config.dns.rules.unshift({ action: 'route', server: 'magicdns', domain: ['dell', 'dell.example.ts.net'] });
  config.route.rules.push(
    { action: 'resolve', server: 'magicdns', domain: ['dell', 'dell.example.ts.net'], strategy: 'ipv4_only' },
    { action: 'reject', domain: ['dell', 'dell.example.ts.net'] },
    { ip_cidr: ['100.96.0.0/24'], action: 'route', outbound: 'private-mesh' },
    { ip_cidr: ['100.96.0.4/32'], network: ['tcp'], port: [22], action: 'route', outbound: 'direct' },
  );
  await writeFile(f.paths.config, JSON.stringify(config));
  const prepared = JSON.parse(await prepareRoutingConfig(f.paths, true));
  const office = prepared.route.rules.filter((rule: any) => rule.clash_mode === OFFICE_MODE);
  expect(office).toContainEqual({ ...config.route.rules.at(-4), clash_mode: OFFICE_MODE });
  expect(office).toContainEqual({ ...config.route.rules.at(-3), clash_mode: OFFICE_MODE });
  expect(office).toContainEqual({ ...config.route.rules.at(-2), clash_mode: OFFICE_MODE });
  expect(office).toContainEqual({ ...config.route.rules.at(-1), clash_mode: OFFICE_MODE });
  await writeFile(f.paths.config, JSON.stringify(prepared));
  expect(await officeRoutingReady(f.paths)).toBe(true);
});
test('Office can be added without rewriting an older noncanonical Direct block', async () => {
  const f = await fixture();
  const config = JSON.parse(f.prepared);
  config.outbounds.push({ type: 'socks', tag: 'mesh-tailscale', server: '127.0.0.1', server_port: 32856 });
  config.route.rules.splice(1, 0, { ip_cidr: ['100.96.0.1/32'], action: 'route', outbound: 'private-mesh' });
  await writeFile(f.paths.config, JSON.stringify(config));
  expect(isPrepared(config)).toBe(false);
  const prepared = JSON.parse(await prepareRoutingConfig(f.paths, true));
  expect(isPrepared(prepared)).toBe(false);
  expect(isOfficePrepared(prepared)).toBe(true);
  expect(prepared.route.rules.slice(-config.route.rules.length - 1, -1)).toEqual(config.route.rules);
  await writeFile(f.paths.config, JSON.stringify(prepared));
  expect(await officeRoutingReady(f.paths)).toBe(true);
});
test('Office setup requires the mesh-tailscale outbound', async () => {
  const f = await fixture();
  await writeFile(f.paths.config, JSON.stringify(f.original));
  await expect(prepareRoutingConfig(f.paths, true)).rejects.toThrow('mesh-tailscale outbound');
});
test('Office shares the original resume mode with Direct and restores it after switching between them', async () => {
  const f = await fixture(); await withOfficeRouting(f);
  await f.routing.changeLocal('office');
  expect(f.mode).toBe(OFFICE_MODE); expect(await f.routing.isOffice()).toBe(true); expect(await f.routing.isDirect()).toBe(false);
  expect(await f.routing.pendingResume()).toBe(true);
  await f.routing.change(true);
  expect(f.mode).toBe(DIRECT_MODE); expect(await f.routing.isOffice()).toBe(false); expect(await f.routing.isDirect()).toBe(true);
  await f.routing.changeLocal('office');
  expect(f.mode).toBe(OFFICE_MODE);
  await f.routing.change(false);
  expect(f.mode).toBe('Global'); expect(await f.routing.isOffice()).toBe(false); expect(await f.routing.pendingResume()).toBe(false);
  expect(f.closes).toBe(4);
});
test('status and the menu report Office without reading the VPS', async () => {
  const f = await fixture(); await withOfficeRouting(f); await f.routing.changeLocal('office');
  await writeFile(f.paths.core, 'core');
  const calls: string[][] = [], alerts: string[] = [], authorized: string[] = [];
  const service = new Service(f.paths, async args => {
    calls.push(args);
    return { code: 0, stderr: '', stdout: args[1] === 'version' ? 'sing-box version 1.14.4' : 'state = running\npid = 101\n' };
  });
  const app = new AppController(service, { uid: process.getuid!(), gid: process.getgid!() }, async action => { authorized.push(action); return 0; }, () => {}, message => alerts.push(message));
  await app.refresh();
  expect(app.model).toMatchObject({ status: 'running', direct: false, office: true, canExit: true });
  expect(await statusText(service)).toContain('State: running (PID 101)\nExit: Office');
  let panelReads = 0;
  const client = new VpsClient(async () => { panelReads++; return Response.json({ mode: 'off', requested_mode: 'off', switch_in_progress: false }); });
  await app.chooseExit('direct', client);
  expect(panelReads).toBe(0);
  expect(app.model).toMatchObject({ direct: true, office: false });
  await app.chooseExit('office', client);
  expect(panelReads).toBe(0);
  expect(app.model).toMatchObject({ direct: false, office: true });
  expect(authorized).toEqual([]); expect(alerts).toEqual([]);
  expect(calls.filter(x => x[0] === '/bin/launchctl').every(x => x[1] === 'print')).toBe(true);
});
test('failed or ignored mode changes are reported without closing connections', async () => {
  const f = await fixture(); f.failPatch = true;
  await expect(f.routing.change(true)).rejects.toThrow('HTTP 503');
  expect(f.mode).toBe('Global'); expect(f.closes).toBe(0);
  f.failPatch = false; f.ignorePatch = true;
  await expect(f.routing.change(true)).rejects.toThrow('did not apply'); expect(f.closes).toBe(0);
});
test('connection cleanup failures report the changed state and can be retried', async () => {
  const f = await fixture(); f.failClose = true;
  await expect(f.routing.change(true)).rejects.toThrow('Routing mode changed');
  expect(await f.routing.isDirect()).toBe(true);
  f.failClose = false; await f.routing.change(true); await f.routing.change(false);
  expect(f.mode).toBe('Global');
});
test('refuses remote controllers before sending credentials', async () => {
  const f = await fixture(); const config = JSON.parse(f.prepared);
  config.experimental.clash_api.external_controller = '192.0.2.1:9090';
  await writeFile(f.paths.config, JSON.stringify(config));
  await expect(f.routing.mode()).rejects.toThrow('loopback'); expect(f.requests).toEqual([]);
});
function addMeshRoutes(config: any) {
  const domain = ['device.example.ts.net'];
  config.dns.rules.unshift({ action: 'route', server: 'magicdns', domain });
  const ip_cidr = ['192.168.8.0/24', '192.168.12.0/24'];
  const rules = [
    { action: 'resolve', server: 'magicdns', domain },
    { action: 'route', ip_cidr, default_interface_address: [ip_cidr[0]], outbound: 'direct' },
    { action: 'route', ip_cidr, outbound: 'mesh-tailscale' },
    { action: 'route', ip_cidr: ['192.0.2.10/32'], network: 'tcp', port: 7777, outbound: 'mesh-tailscale' },
    { action: 'route', ip_cidr: ['100.96.0.0/24'], outbound: 'private-mesh' },
  ];
  config.route.rules.splice(1, 0, ...rules.map(rule => ({ ...rule, clash_mode: DIRECT_MODE })));
  config.route.rules.push(...rules);
}

test.each(['standard', 'mesh'])('menu switches %s profile without authorization or launchctl mutations', async profile => {
  const f = await fixture(); await writeFile(f.paths.core, 'core');
  const config = JSON.parse(f.prepared);
  if (profile === 'mesh') addMeshRoutes(config);
  await writeFile(f.paths.config, JSON.stringify(config));
  const calls: string[][] = [], alerts: string[] = [], authorized: string[] = [];
  const service = new Service(f.paths, async args => {
    calls.push(args);
    return { code: 0, stderr: '', stdout: args[1] === 'version' ? 'sing-box version 1.14.4' : 'state = running\npid = 101\n' };
  });
  const app = new AppController(service, { uid: process.getuid!(), gid: process.getgid!() }, async action => { authorized.push(action); return 0; }, () => {}, message => alerts.push(message));
  await app.refresh(); expect(app.model.status).toBe('running');
  let panelReads = 0;
  const client = new VpsClient(async (_url, options) => {
    expect(options.method).toBe('GET'); panelReads++;
    return Response.json({ mode: 'off', requested_mode: 'off', switch_in_progress: false });
  });
  await app.chooseExit('direct', client);
  expect(panelReads).toBe(0);
  expect(app.model).toMatchObject({ status: 'running', switchOn: true, direct: true, canExit: true });
  expect(await statusText(service)).toContain('State: running (PID 101)\nExit: Direct');
  await app.changeState('start');
  expect(await service.start()).toContain('already running');
  expect(f.mode).toBe(DIRECT_MODE);
  await app.chooseExit('dmit', client); expect(panelReads).toBe(1);
  expect(app.model).toMatchObject({ status: 'running', switchOn: true, direct: false, canExit: true });
  expect(await statusText(service)).toContain('State: running (PID 101)\nExit: configured routing');
  expect(f.mode).toBe('Global');
  expect(authorized).toEqual([]); expect(alerts).toEqual([]);
  expect(calls.filter(x => x[0] === '/bin/launchctl').every(x => x[1] === 'print')).toBe(true);
  expect(JSON.parse(await readFile(f.paths.config, 'utf8'))).toEqual(config);
});

test('Direct accepts only existing, matching, narrowly scoped mesh exceptions', async () => {
  const f = await fixture();
  const config = JSON.parse(f.prepared);
  addMeshRoutes(config);
  await writeFile(f.paths.config, JSON.stringify(config));
  expect(await directRoutingReady(f.paths)).toBe(true);
  expect(JSON.parse(await prepareRoutingConfig(f.paths))).toEqual(config);

  for (const change of [
    (rules: any[]) => { rules[4].port++; },
    (rules: any[]) => { rules[3].ip_cidr = rules[3].ip_cidr.slice(1); },
    (rules: any[]) => { rules[4].ip_cidr = rules.at(-2).ip_cidr = ['192.0.2.0/24']; },
    (rules: any[]) => { delete rules[4].port; delete rules.at(-2).port; },
    (rules: any[]) => { rules.splice(5, 1); },
  ]) {
    const invalid = structuredClone(config);
    change(invalid.route.rules);
    await writeFile(f.paths.config, JSON.stringify(invalid));
    expect(await directRoutingReady(f.paths)).toBe(false);
    await expect(prepareRoutingConfig(f.paths)).rejects.toThrow('reserved');
  }

  config.route.rules.splice(2, 3);
  await writeFile(f.paths.config, JSON.stringify(config));
  expect(JSON.parse(await prepareRoutingConfig(f.paths))).toEqual(config);
});

test('a failed Resume cleanup can be retried after the mode already changed', async () => {
  const f = await fixture(); await f.routing.change(true); f.failClose = true;
  await expect(f.routing.change(false)).rejects.toThrow('Routing mode changed');
  expect(f.mode).toBe('Global'); expect(await f.routing.pendingResume()).toBe(true);
  f.failClose = false; await f.routing.change(false);
  expect(await f.routing.pendingResume()).toBe(false);
});
test('lifecycle reapplication preserves the original resume mode after a core restart', async () => {
  const f = await fixture(); await f.routing.change(true);
  const config = JSON.parse(f.prepared);
  await fetch(`http://${config.experimental.clash_api.external_controller}/configs`, {
    method: 'PATCH', headers: { Authorization: 'Bearer test-secret', 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'rule' }),
  });
  await f.routing.change(true, true); await f.routing.change(false);
  expect(f.mode).toBe('Global');
});
test('setup recognizes reordered JSON keys but rejects a changed resolver', async () => {
  const f = await fixture(); const config = JSON.parse(f.prepared);
  config.route.rules[0] = { action: 'hijack-dns', port: 53, clash_mode: DIRECT_MODE };
  await writeFile(f.paths.config, JSON.stringify(config)); expect(await directRoutingReady(f.paths)).toBe(true);
  config.dns.servers[1].detour = 'proxy';
  await writeFile(f.paths.config, JSON.stringify(config)); expect(await directRoutingReady(f.paths)).toBe(false);
  await expect(prepareRoutingConfig(f.paths)).rejects.toThrow('reserved');
});

test('existing direct route-set tags do not collide with the direct mode name', async () => {
  const f = await fixture();
  await writeFile(f.paths.config, JSON.stringify({ ...f.original, route: { rules: [{ rule_set: 'sbm-direct-priority', outbound: 'direct' }] } }));
  const config = JSON.parse(await prepareRoutingConfig(f.paths));
  expect(config.route.rules[2].rule_set).toBe('sbm-direct-priority');
});

test('preserves every configured hosts resolver in direct mode without changing normal DNS policy', async () => {
  const f = await fixture();
  const config = JSON.parse(f.prepared);
  const hosts = [
    { type: 'hosts', tag: 'static', predefined: { 'panel.internal': ['192.0.2.10'] } },
    { type: 'hosts', tag: 'files', path: ['/etc/hosts'] },
  ];
  config.dns.servers.push(...hosts);
  await writeFile(f.paths.config, JSON.stringify(config));
  expect(await directRoutingReady(f.paths)).toBe(false);
  const upgraded = JSON.parse(await prepareRoutingConfig(f.paths));
  expect(upgraded.dns.rules.slice(0, 2)).toEqual(hosts.map(server => ({
    clash_mode: DIRECT_MODE, preferred_by: server.tag, action: 'route', server: server.tag,
  })));
  expect(upgraded.dns.rules.slice(2)).toEqual(config.dns.rules);
  expect(upgraded.dns.servers).toEqual(config.dns.servers);
  expect(upgraded.route).toEqual(config.route);
  expect(upgraded.experimental).toEqual(config.experimental);
  await writeFile(f.paths.config, JSON.stringify(upgraded, null, 2) + '\n');
  expect(await directRoutingReady(f.paths)).toBe(true);
  expect(JSON.parse(await prepareRoutingConfig(f.paths))).toEqual(upgraded);
});

test('old configurations remain readable and resumable before the DNS setup upgrade', async () => {
  const f = await fixture();
  const config = JSON.parse(f.prepared);
  config.dns.servers.push({ type: 'hosts', tag: 'static', predefined: { 'panel.internal': ['192.0.2.10'] } });
  await writeFile(f.paths.config, JSON.stringify(config));
  await writeFile(f.paths.core, 'core');
  await f.routing.change(true);
  expect(await f.routing.isDirect()).toBe(true);
  expect(await directRoutingReady(f.paths)).toBe(false);
  const service = new Service(f.paths, async args => {
    expect(args).toEqual(['/bin/launchctl', 'print', f.paths.target]);
    return { code: 0, stderr: '', stdout: 'state = running\npid = 101\n' };
  });
  await service.setDirectRouting(false);
  expect(f.mode).toBe('Global');
  expect(await f.routing.pendingResume()).toBe(false);
});

test('Direct mode keeps configured 100.96.0.* routes ahead of the direct override', async () => {
  const f = await fixture();
  const internal = [
    {
      default_interface_address: ['192.168.8.0/24'], ip_cidr: ['100.96.0.4/32'], network: ['tcp'],
      port: [3389], action: 'route', outbound: 'direct', override_address: '192.168.8.77',
    },
    { ip_cidr: ['100.96.0.0/24'], action: 'route', outbound: 'private-mesh' },
    { ip_cidr: ['192.0.2.0/24'], action: 'route', outbound: 'other' },
  ];
  const config = { ...f.original, route: { ...f.original.route, rules: [...internal, ...f.original.route.rules] } };
  await writeFile(f.paths.config, JSON.stringify(config));
  const prepared = JSON.parse(await prepareRoutingConfig(f.paths));
  expect(prepared.route.rules.slice(0, 4)).toEqual([
    { clash_mode: DIRECT_MODE, port: 53, action: 'hijack-dns' },
    { clash_mode: DIRECT_MODE, ...internal[0] },
    { clash_mode: DIRECT_MODE, ...internal[1] },
    { clash_mode: DIRECT_MODE, action: 'route', outbound: 'sbm-pause-direct' },
  ]);
  expect(prepared.route.rules.slice(4)).toEqual(config.route.rules);
  await writeFile(f.paths.config, JSON.stringify(prepared));
  expect(await directRoutingReady(f.paths)).toBe(true);
  expect(JSON.parse(await prepareRoutingConfig(f.paths))).toEqual(prepared);
});

test('old direct routing setup remains readable, resumable, and upgrades with internal routes preserved', async () => {
  const f = await fixture();
  const config = JSON.parse(f.prepared);
  config.route.rules[1] = { clash_mode: DIRECT_MODE, action: 'route', outbound: 'sbm-pause-direct' };
  config.route.rules.push({ ip_cidr: ['100.96.0.0/24'], action: 'route', outbound: 'private-mesh' });
  await writeFile(f.paths.config, JSON.stringify(config));
  expect(await directRoutingReady(f.paths)).toBe(false);
  expect(await directRoutingReady(f.paths, true)).toBe(true);
  await f.routing.change(true);
  expect(await f.routing.isDirect()).toBe(true);
  await f.routing.change(false);
  const upgraded = JSON.parse(await prepareRoutingConfig(f.paths));
  expect(upgraded.route.rules.slice(0, 3)).toEqual([
    { clash_mode: DIRECT_MODE, port: 53, action: 'hijack-dns' },
    { clash_mode: DIRECT_MODE, ip_cidr: ['100.96.0.0/24'], action: 'route', outbound: 'private-mesh' },
    { clash_mode: DIRECT_MODE, action: 'route', outbound: 'sbm-pause-direct' },
  ]);
  expect(upgraded.route.rules.slice(3)).toEqual(config.route.rules.slice(2));
  await writeFile(f.paths.config, JSON.stringify(upgraded));
  expect(await directRoutingReady(f.paths)).toBe(true);
});

test('Direct keeps the configured numeric VPS panel on its private outbound and upgrades an existing private block once', async () => {
  const f = await fixture();
  const config = JSON.parse(f.prepared);
  config.outbounds.push({ type: 'selector', tag: 'panel-route', outbounds: ['remote'] });
  config.dns.servers.push({ type: 'hosts', tag: 'static', predefined: { 'vps.internal': ['192.0.2.42'] } });
  config.dns.rules.unshift({ clash_mode: DIRECT_MODE, preferred_by: 'static', action: 'route', server: 'static' });
  const internal = { ip_cidr: ['100.96.0.0/24'], action: 'route', outbound: 'private-mesh' };
  config.route.rules.push(internal, { domain: ['vps.internal', 'vpn.internal'], domain_suffix: ['example.com'], outbound: 'panel-route' });
  config.route.rules.splice(1, 0, { ...internal, clash_mode: DIRECT_MODE });
  await writeFile(f.paths.config, JSON.stringify(config));
  expect(await directRoutingReady(f.paths)).toBe(false);
  expect(await directRoutingReady(f.paths, true)).toBe(true);
  await f.routing.change(true);
  expect(await f.routing.isDirect()).toBe(true);
  const updated = JSON.parse(await prepareRoutingConfig(f.paths));
  const exception = { clash_mode: DIRECT_MODE, network: 'tcp', ip_cidr: ['192.0.2.42/32'], port: 8787, action: 'route', outbound: 'panel-route' };
  config.route.rules.splice(2, 0, exception);
  expect(updated).toEqual(config);
  await writeFile(f.paths.config, JSON.stringify(updated));
  expect(await directRoutingReady(f.paths)).toBe(true);
  expect(JSON.parse(await prepareRoutingConfig(f.paths))).toEqual(updated);

  const guard = new RoutingMode(f.paths, (async (url: string, init: RequestInit) => {
    if (url.endsWith('/connections') && init.method === 'GET') return Response.json({ connections: [
      { id: 'panel', metadata: { network: 'tcp', destinationIP: '192.0.2.42', destinationPort: '8787' } },
      { id: 'other-port', metadata: { network: 'tcp', destinationIP: '192.0.2.42', destinationPort: '443' } },
      { id: 'other-ip', metadata: { network: 'tcp', destinationIP: '192.0.2.43', destinationPort: '8787' } },
    ] });
    return fetch(url, init);
  }) as typeof fetch);
  await guard.change(false);
  expect(f.requests.filter(r => r.startsWith('DELETE /connections/'))).toEqual([
    'DELETE /connections/other-port', 'DELETE /connections/other-ip']);
});

test('a hosts entry alone or a restricted domain route cannot create a general panel exception', async () => {
  const f = await fixture();
  const config = JSON.parse(JSON.stringify(f.original));
  config.dns.servers.push({ type: 'hosts', tag: 'static', predefined: { 'vps.internal': ['192.0.2.42'] } });
  config.outbounds.push({ type: 'vless', tag: 'remote' });
  config.route.rules.unshift({ domain: ['vps.internal'], port: 443, outbound: 'remote' });
  await writeFile(f.paths.config, JSON.stringify(config));
  const updated = JSON.parse(await prepareRoutingConfig(f.paths));
  expect(updated.route.rules.some((rule: any) => rule.port === 8787)).toBe(false);
});

test('explicit DNS policies before the direct routing block survive setup and mode switches', async () => {
  const f = await fixture();
  const config = JSON.parse(f.prepared);
  const policy = { domain_suffix: ['devices.test'], action: 'route', server: 'original' };
  config.dns.rules.unshift(policy);
  await writeFile(f.paths.config, JSON.stringify(config));
  expect(await directRoutingReady(f.paths)).toBe(true);
  expect(JSON.parse(await prepareRoutingConfig(f.paths))).toEqual(config);
  await f.routing.change(true); await f.routing.change(false);
  expect(f.mode).toBe('Global');
  expect(JSON.parse(await readFile(f.paths.config, 'utf8'))).toEqual(config);

  config.dns.servers.push({ type: 'hosts', tag: 'static', predefined: { 'panel.test': ['192.0.2.10'] } });
  await writeFile(f.paths.config, JSON.stringify(config));
  const upgraded = JSON.parse(await prepareRoutingConfig(f.paths));
  expect(upgraded.dns.rules[0]).toEqual(policy);
  expect(upgraded.dns.rules[1].preferred_by).toBe('static');
  expect(upgraded.dns.rules.slice(2)).toEqual(config.dns.rules.slice(1));
});

test('a DNS exception cannot hide a damaged managed direct routing block', async () => {
  const f = await fixture();
  const config = JSON.parse(f.prepared);
  config.dns.rules.unshift({ domain_suffix: ['devices.test'], server: 'original' });
  config.dns.rules[1].server = 'original';
  await writeFile(f.paths.config, JSON.stringify(config));
  expect(await directRoutingReady(f.paths)).toBe(false);
  await expect(prepareRoutingConfig(f.paths)).rejects.toThrow('reserved');
});

test('Direct mirrors scoped private policies and only resets public connections', async () => {
  const f = await fixture();
  const domain = ['dell', 'dell.example.ts.net'];
  const policies = [
    { action: 'route', server: 'magicdns', domain },
    { rule_set: ['internal-lan-domains'], server: 'private-dns' },
  ];
  const privateRules = [
    { action: 'resolve', server: 'magicdns', domain, strategy: 'ipv4_only' },
    { action: 'route', ip_cidr: ['100.64.1.1/32'], outbound: 'mesh-tailscale' },
    { action: 'reject', ip_cidr: ['100.64.1.1/32'] },
    { action: 'reject', domain },
    { action: 'resolve', server: 'private-dns', domain_suffix: ['internal'] },
    { action: 'route', ip_cidr: ['100.96.0.0/24'], outbound: 'private-mesh' },
    { action: 'route', ip_cidr: ['192.168.2.0/24'], outbound: 'proxy' },
    { action: 'resolve', rule_set: ['internal-lan-domains'], server: 'private-dns' },
    { action: 'route', rule_set: ['internal-lan-domains'], outbound: 'proxy' },
  ];
  const normal = [...privateRules, { action: 'route', ip_cidr: ['100.64.1.0/24'], outbound: 'other' },
    { action: 'route', rule_set: ['internet'], outbound: 'other' }];
  const c = JSON.parse(f.prepared);
  c.dns.rules.unshift(...policies);
  c.route.rules.push(...normal);
  c.route.rules.splice(1, 0, ...privateRules.map(rule => ({ ...rule, clash_mode: DIRECT_MODE })));
  await writeFile(f.paths.config, JSON.stringify(c));
  expect(await directRoutingReady(f.paths)).toBe(true);
  expect(JSON.parse(await prepareRoutingConfig(f.paths))).toEqual(c);
  const connections = ['100.64.1.1', '100.96.0.14', '192.168.8.77', '172.16.4.1', 'fd00::2',
    '127.0.0.1', '10.0.0.1', '203.0.113.5', '2001:db8::1'].map((destinationIP, id) =>
      ({ id: String(id), metadata: { destinationIP } }));
  const guard = new RoutingMode(f.paths, (async (url: string, init: RequestInit) => {
    if (url.endsWith('/connections') && init.method === 'GET') return Response.json({ connections: [
      ...connections, { id: 'p', metadata: { host: 'air.vps.internal' } },
      { id: 't', metadata: { host: 'dell.example.ts.net.' } },
      { id: 's', metadata: { host: 'pro' } },
      { id: 'r', metadata: { host: 'lan.example' }, rule: 'rule_set=internal-lan-domains' },
    ] });
    return fetch(url, init);
  }) as typeof fetch);
  await guard.change(true); await guard.change(false);
  expect(f.requests.filter(r => r.startsWith('DELETE'))).toEqual([
    'DELETE /connections/7', 'DELETE /connections/8', 'DELETE /connections/7', 'DELETE /connections/8']);
  c.route.rules.splice(2, 1);
  await writeFile(f.paths.config, JSON.stringify(c));
  expect(await directRoutingReady(f.paths)).toBe(false);
  await expect(prepareRoutingConfig(f.paths)).rejects.toThrow('reserved');
});
