import { exits, type Exit } from './exit';

export const HELP = `sbm 0.1.4 — sing-box manager

Usage:
  sbm install [--version <version>]  Use an installed sing-box or download a core
  sbm upgrade [--version <version>]  Follow stable or the installed beta series
  sbm start [--config <file>]        Start sing-box, optionally applying a configuration
  sbm exit direct                    Use direct internet access and keep private routes
  sbm exit office                    Route internet traffic through W77 using sing-box Tailscale
  sbm exit dmit|japan|la             Use the selected shared VPS exit
  sbm stop                           Stop sing-box and keep the boot/sign-in setting
  sbm status                         Show service state and exit, version, config and log paths
  sbm enable                         Enable startup at boot/sign-in without starting now
  sbm disable                        Disable startup without stopping sing-box
  sbm config route list [--priority]
  sbm config route add|remove --outbound direct (--ip <address>|--domain <name>|--domain_suffix <name>) [--priority]
  sbm config backup --file <file.zip>   Back up managed configuration and assets
  sbm config restore --file <file.zip>  Restore a configuration backup
  sbm --help
  sbm --version

start can use an existing sing-box. Run sbm install to download a missing core.
Linux uses a systemd system service. macOS uses launchd.
Windows runs sing-box in user mode and can start it at sign-in.
`;
export type Command = 'install' | 'upgrade' | 'start' | 'exit' | 'stop' | 'status' | 'enable' | 'disable' | 'help' | 'version' | 'config';
export type RouteArgs = { action: 'list' | 'add' | 'remove'; priority: boolean; field?: 'ip_cidr' | 'domain' | 'domain_suffix'; value?: string; outbound?: string };
export type Args = { command: Command; exit?: Exit; value?: string; route?: RouteArgs; configAction?: 'backup' | 'restore' };
export function parseArgs(args: string[]): Args {
  if (!args.length || args.length === 1 && ['--help', '-h', 'help'].includes(args[0])) return { command: 'help' };
  if (args.length === 1 && args[0] === '--version') return { command: 'version' };
  if (args[0] === 'config') {
    if (args.length === 2 && ['--help', '-h'].includes(args[1])) return { command: 'help' };
    if (['backup', 'restore'].includes(args[1])) {
      if (args.length !== 4 || args[2] !== '--file' || !args[3] || args[3].startsWith('--')) throw new Error('Expected --file <file.zip>. Run sbm --help.');
      return { command: 'config', configAction: args[1] as 'backup' | 'restore', value: args[3] };
    }
    const action = args[2];
    if (args[1] !== 'route' || !['list', 'add', 'remove'].includes(action)) throw new Error('Invalid config route command. Run sbm --help.');
    const route: RouteArgs = { action: action as RouteArgs['action'], priority: false };
    for (let i = 3; i < args.length; i++) {
      const option = args[i];
      if (option === '--priority') { if (route.priority) throw new Error('Duplicate --priority.'); route.priority = true; continue; }
      if (!['--ip', '--domain', '--domain_suffix', '--outbound'].includes(option) || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error(`Invalid route option: ${option}`);
      const value = args[++i];
      if (option === '--outbound') { if (route.outbound) throw new Error('Duplicate --outbound.'); route.outbound = value; }
      else { if (route.field) throw new Error('Specify exactly one match option.'); route.field = option === '--ip' ? 'ip_cidr' : option.slice(2) as RouteArgs['field']; route.value = value; }
    }
    if (action === 'list' ? !!route.field || !!route.outbound : !route.field || !route.outbound) throw new Error('Invalid route arguments. Run sbm --help.');
    if (route.outbound && route.outbound !== 'direct') throw new Error('Only the direct outbound is supported.');
    return { command: 'config', route };
  }
  const command = args[0];
  if (!['install', 'upgrade', 'start', 'exit', 'stop', 'status', 'enable', 'disable'].includes(command)) throw new Error(`Unknown command: ${command}. Run sbm --help.`);
  if (args.length === 2 && ['--help', '-h'].includes(args[1])) return { command: 'help' };
  if (command === 'exit') {
    if (args.length !== 2 || !exits.includes(args[1] as Exit)) throw new Error('Expected sbm exit direct|office|dmit|japan|la.');
    return { command, exit: args[1] as Exit };
  }
  const option = command === 'install' || command === 'upgrade' ? '--version' : command === 'start' ? '--config' : undefined;
  if (args.length !== 1 && !(option !== undefined && args.length === 3 && args[1] === option && !!args[2] && !args[2].startsWith('--'))) throw new Error(`Invalid arguments for ${command}. Run sbm --help.`);
  return { command: command as Command, value: args[2] };
}
