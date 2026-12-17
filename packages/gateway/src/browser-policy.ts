import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { validatePublicWebUrl } from "../../shared/src/web-url.js";
import { scopeSlug, type WorkerScope } from "../../shared/src/scope.js";

const reserved = new BlockList();
for (const [prefix, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) reserved.addSubnet(prefix, bits);
reserved.addSubnet("2001:db8::", 32, "ipv6");
reserved.addSubnet("2002::", 16, "ipv6");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

export async function publicBrowserUrl(value: string): Promise<URL> {
  const url = new URL(validatePublicWebUrl(value));
  const host = url.hostname;
  if (url.port || !host.includes(".") || host.endsWith(".") || isIP(host) || /[^\x21-\x7e]/.test(host)) {
    throw new Error("The browser requires a public hostname on the standard HTTP or HTTPS port.");
  }
  const addresses = await lookup(host, { all: true }).catch(() => []);
  if (!addresses.length || addresses.some(({ address, family }) => family === 4
    ? reserved.check(address)
    : !globalV6.check(address, "ipv6") || reserved.check(address, "ipv6"))) {
    throw new Error("This hostname does not resolve exclusively to public network addresses.");
  }
  return url;
}

export async function browserWorkspace(dataDir: string, scope: WorkerScope): Promise<string> {
  const base = await realpath(dataDir);
  const expected = join(base, "scopes", scopeSlug(scope), "workspace");
  if (await realpath(expected) !== expected) throw new Error("The workspace is not available.");
  return expected;
}
