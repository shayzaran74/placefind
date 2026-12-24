import dns from 'dns';
import http from 'http';
import https from 'https';
import net from 'net';
import { AxiosRequestConfig } from 'axios';
import { config } from '../config';

/**
 * SSRF guard for every fetch whose URL came from an operator or a scraped page.
 *
 * Checking the hostname once is not enough: a public name can resolve to
 * 10.x, and a public page can redirect to the cloud metadata address. So the
 * check sits on the socket's own DNS lookup and on every redirect hop.
 */
const blocked = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as Array<[string, number]>) {
  blocked.addSubnet(address, prefix, 'ipv4');
}
for (const [address, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as Array<[string, number]>) {
  blocked.addSubnet(address, prefix, 'ipv6');
}

export class ForbiddenHostError extends Error {
  constructor(host: string) {
    super(`"${host}" is not a public web address`);
    this.name = 'ForbiddenHostError';
  }
}

export function isPrivateIp(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) return blocked.check(ip, 'ipv4');
  // BlockList matches IPv4-mapped IPv6 addresses against the IPv4 rules.
  if (family === 6) return blocked.check(ip, 'ipv6');
  return false;
}

/** Synchronous check on the name alone; DNS answers are checked at connect. */
export function isForbiddenHostname(hostname: string): boolean {
  if (config.allowPrivateHosts) return false;
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (net.isIP(host)) return isPrivateIp(host);
  // Single-label names ("mongo", "redis") only resolve inside the network.
  return !host.includes('.') || /\.(localhost|local|internal|lan|home|arpa)$/.test(host);
}

const guardedLookup = (hostname: string, options: any, callback: any): void => {
  dns.lookup(hostname, options, (error: any, address: any, family: any) => {
    if (error) return callback(error);
    const answers: string[] = Array.isArray(address) ? address.map((a) => a.address) : [address];
    if (!config.allowPrivateHosts && answers.some(isPrivateIp)) {
      return callback(new ForbiddenHostError(hostname));
    }
    callback(null, address, family);
  });
};

const httpAgent = new http.Agent({ lookup: guardedLookup } as any);
const httpsAgent = new https.Agent({ lookup: guardedLookup } as any);

/** Spread into any axios call that fetches an untrusted URL. */
export const guardedRequest: AxiosRequestConfig = {
  httpAgent,
  httpsAgent,
  proxy: false,
  maxRedirects: 5,
  beforeRedirect: (options: any) => {
    const host = String(options.hostname || '');
    if (isForbiddenHostname(host)) throw new ForbiddenHostError(host);
  },
};

/** Rejects non-http(s) URLs and hosts that are, or resolve to, private space. */
export async function assertPublicUrl(raw: string): Promise<void> {
  const url = new URL(raw);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ForbiddenHostError(raw);
  if (isForbiddenHostname(url.hostname)) throw new ForbiddenHostError(url.hostname);
  if (config.allowPrivateHosts || net.isIP(url.hostname.replace(/^\[|\]$/g, ''))) return;

  const answers = await dns.promises.lookup(url.hostname, { all: true });
  if (answers.some((answer) => isPrivateIp(answer.address))) throw new ForbiddenHostError(url.hostname);
}

const verdicts = new Map<string, { ok: Promise<boolean>; at: number }>();

/** Cached form of assertPublicUrl for a browser page's many subrequests. */
export function isPublicUrlCached(raw: string): Promise<boolean> {
  let host: string;
  try {
    host = new URL(raw).host;
  } catch {
    return Promise.resolve(false);
  }
  const cached = verdicts.get(host);
  if (cached && Date.now() - cached.at < 60_000) return cached.ok;
  if (verdicts.size > 2000) verdicts.clear();

  const ok = assertPublicUrl(raw).then(
    () => true,
    // An unresolvable host is the browser's problem to report, not a threat.
    (error) => !(error instanceof ForbiddenHostError)
  );
  verdicts.set(host, { ok, at: Date.now() });
  return ok;
}
