export type Asset = { name: string; browser_download_url: string; digest?: string | null };
export type Release = { tag_name: string; draft: boolean; prerelease: boolean; assets: Asset[] };

export type Fetcher = (url: string) => Promise<Response>;
export const fetchRelease: Fetcher = async (url) => {
  const headers: Record<string, string> = { 'User-Agent': 'sbm/0.1.4', Accept: 'application/vnd.github+json' };
  // CI uses a token to stay clear of the unauthenticated API rate limit.
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  return fetch(url, { headers, signal: AbortSignal.timeout(120_000) });
};
const repository = 'https://api.github.com/repos/SagerNet/sing-box';
export function releaseEndpoint(version?: string) {
  if (version && !/^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error('Invalid version; expected e.g. 1.14.4.');
  return `${repository}/releases/${version ? `tags/v${version.replace(/^v/, '')}` : 'latest'}`;
}
async function readJSON<T>(response: Response): Promise<T> {
  if (!response.ok) throw new Error(`Release lookup failed: HTTP ${response.status}.`);
  return await response.json() as T;
}
export async function getRelease(requested: string | undefined, fetcher: Fetcher): Promise<Release> {
  const release = await readJSON<Release>(await fetcher(releaseEndpoint(requested)));
  if (!requested && (release.prerelease || release.tag_name.includes('-'))) throw new Error('Latest stable release unexpectedly resolves to a prerelease.');
  return release;
}

function versionParts(version: string) {
  const match = version.match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  if (!match) throw new Error('Cannot compare sing-box versions.');
  const beta = match[4]?.match(/^beta\.(\d+)$/);
  return {
    line: `${match[1]}.${match[2]}`,
    numbers: [Number(match[1]), Number(match[2]), Number(match[3])],
    stable: !match[4], beta: beta ? Number(beta[1]) : undefined,
  };
}

export function newerVersion(candidate: string, installed: string): boolean {
  const a = versionParts(candidate), b = versionParts(installed);
  for (let i = 0; i < 3; i++) if (a.numbers[i] !== b.numbers[i]) return a.numbers[i] > b.numbers[i];
  if (a.stable) return !b.stable;
  return a.beta !== undefined && b.beta !== undefined && a.beta > b.beta;
}

export async function findUpdate(installed: string | undefined, fetcher = fetchRelease): Promise<Release | undefined> {
  const current = installed ? versionParts(installed) : undefined;
  if (!installed || current?.beta === undefined) {
    const release = await getRelease(undefined, fetcher);
    return !installed || newerVersion(release.tag_name, installed) ? release : undefined;
  }

  // A full release includes hundreds of assets. Look up just this beta series'
  // tags, then request the published release for the highest eligible version.
  const prefix = `v${current.line}.`;
  const refs = await readJSON<{ ref: string }[]>(await fetcher(`${repository}/git/matching-refs/tags/${prefix}`));
  const tags = refs.map(row => row.ref.replace(/^refs\/tags\//, ''))
    .filter(tag => tag.startsWith(prefix) && /^v\d+\.\d+\.\d+(?:-beta\.\d+)?$/.test(tag) && newerVersion(tag, installed))
    .sort((a, b) => a === b ? 0 : newerVersion(a, b) ? -1 : 1);
  for (const tag of tags) {
    const result = await fetcher(releaseEndpoint(tag));
    if (result.status === 404) continue; // Tags can appear before publication.
    const release = await readJSON<Release>(result);
    if (release.tag_name !== tag) throw new Error('Release version does not match the requested version.');
    if (release.draft || release.prerelease !== tag.includes('-beta.')) continue;
    return release;
  }
}
