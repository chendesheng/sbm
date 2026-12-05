import { constants } from 'node:fs';
import { access, lstat, readlink, stat } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { coreName } from './platform';
import { Paths, atomicWrite, exists } from './system';
import type { Service } from './service';

export function externalUpgradeError(path: string): Error {
  return new Error(`sing-box at ${path} is externally managed. Upgrade it with the tool that installed it.`);
}

// Keep the package-manager path (which may itself be a version-switching link).
export async function findExternalCore(paths: Paths, searchPath = process.env.PATH ?? ''): Promise<string | undefined> {
  const selected = paths.externalCore;
  if (selected) return selected;
  try {
    const entry = await lstat(paths.managedCore);
    if (entry.isSymbolicLink()) return resolve(dirname(paths.managedCore), await readlink(paths.managedCore));
    return; // Existing sbm-owned installs keep their download/upgrade lifecycle.
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const dirs = searchPath.split(delimiter);
  if (paths.kind === 'macos') dirs.push('/opt/homebrew/bin', '/usr/local/bin');
  if (paths.kind === 'linux') dirs.push('/usr/local/bin', '/usr/bin');
  for (const dir of new Set(dirs)) {
    if (!isAbsolute(dir)) continue;
    const file = join(dir, coreName(paths.kind));
    try {
      if (!(await stat(file)).isFile()) continue;
      await access(file, paths.kind === 'windows' ? constants.F_OK : constants.X_OK);
      return file;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes((error as NodeJS.ErrnoException).code || '')) throw error;
    }
  }
}

// Called under the instance lock, before any release metadata lookup.
export async function useExternalCore(service: Service, path: string, requested?: string): Promise<string> {
  if (!await exists(path)) throw new Error(`External sing-box is missing at ${path}. Reinstall it with the tool that installed it.`);
  const version = await service.version(path);
  if (requested && requested.replace(/^v/, '') !== version)
    throw new Error(`External sing-box at ${path} is version ${version}. Install the requested version ${requested} with its package manager.`);
  if (service.paths.externalCore !== path) {
    if (await exists(service.paths.config)) await service.validate(path);
    await atomicWrite(service.paths.coreRecord, JSON.stringify(path) + '\n');
  }
  return `Using externally managed sing-box ${version} at ${path}.`;
}
