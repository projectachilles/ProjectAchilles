import { BlockList, isIP } from 'net';
import type { LookupFunction } from 'net';
import { lookup as dnsLookup } from 'dns';

/**
 * Which addresses the Elasticsearch client may connect to. Private and
 * loopback addresses are allowed: an Elasticsearch on the same host, Docker
 * network or LAN is a documented setup. Link-local and unspecified addresses
 * and the cloud metadata services are never an Elasticsearch, and answer with
 * the server's own cloud credentials, so they are refused.
 *
 * The rule is applied in the connection's own DNS lookup, so the address that
 * was checked is the address connected to: a name that resolves differently
 * the next time (DNS rebinding) is checked again.
 *
 * Kept byte-identical in backend/ and backend-serverless/.
 */
const refused = new BlockList();
refused.addSubnet('0.0.0.0', 8, 'ipv4');
refused.addSubnet('169.254.0.0', 16, 'ipv4');
refused.addAddress('100.100.100.200', 'ipv4'); // Alibaba Cloud metadata
refused.addAddress('::', 'ipv6');
refused.addSubnet('fe80::', 10, 'ipv6');
refused.addAddress('fd00:ec2::254', 'ipv6'); // AWS metadata over IPv6

export class RefusedAddressError extends Error {
  code = 'ERR_ES_ADDRESS_REFUSED';
  constructor() {
    super('The Elasticsearch address is a link-local or cloud metadata address, which is not allowed');
  }
}

/** True for an address the client must not connect to; IPv4-mapped IPv6 counts as its IPv4 address. */
export function isRefusedAddress(address: string): boolean {
  const ip = address.split('%')[0];
  const family = isIP(ip);
  if (family === 0) return false;
  return refused.check(ip, family === 6 ? 'ipv6' : 'ipv4');
}

/** Throws when the node URL names a refused address itself: a connection to an IP address does no lookup. */
export function assertNodeAddressAllowed(node: string): void {
  let host: string;
  try {
    host = new URL(node).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return; // not a URL: the client itself refuses it
  }
  if (isRefusedAddress(host)) throw new RefusedAddressError();
}

/** dns.lookup for the client's sockets: fails when any address of the name is refused. */
export const guardedLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) {
      callback(err, '', 0);
      return;
    }
    if (addresses.some((a) => isRefusedAddress(a.address))) {
      callback(new RefusedAddressError(), '', 0);
      return;
    }
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  });
};
