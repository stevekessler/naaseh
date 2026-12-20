import { lookup } from 'node:dns/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import ipaddr from 'ipaddr.js';

const maxPageBytes = 512 * 1024;
const redirectStatuses = new Set([301, 302, 303, 307, 308]);

function isPublicAddress(address: string): boolean {
  const ip = ipaddr.parse(address);
  if (ip.range() !== 'unicast') return false;
  // IPv6 global unicast addresses are currently assigned from 2000::/3.
  return !(ip instanceof ipaddr.IPv6) || (ip.parts[0]! & 0xe000) === 0x2000;
}

function canRequest(url: URL): boolean {
  return (
    (url.protocol === 'https:' || url.protocol === 'http:') &&
    !url.port &&
    !url.username &&
    !url.password
  );
}

async function requestPage(url: URL, signal: AbortSignal): Promise<IncomingMessage | undefined> {
  if (!canRequest(url)) return undefined;
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = await lookup(hostname, { all: true });
  const target = addresses[0];
  if (!target || addresses.some(({ address }) => !isPublicAddress(address))) return undefined;

  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        agent: false,
        family: target.family,
        // Use the checked address while keeping the original host for HTTP and TLS.
        lookup: (_hostname, _options, callback) => callback(null, target.address, target.family),
        signal,
        headers: { accept: 'text/html, application/xhtml+xml', 'accept-encoding': 'identity' },
      },
      resolve,
    );
    req.on('error', reject);
    req.end();
  });
}

async function readHtml(response: IncomingMessage, contentType: string): Promise<string> {
  const chunks: Buffer[] = [];
  let remaining = maxPageBytes;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    chunks.push(chunk.subarray(0, remaining));
    remaining -= chunk.length;
    if (remaining <= 0) break;
  }
  const charset = contentType.match(/charset\s*=\s*["']?([^\s;"']+)/i)?.[1] ?? 'utf-8';
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(charset);
  } catch {
    decoder = new TextDecoder();
  }
  return decoder.decode(Buffer.concat(chunks));
}

export async function fetchPublicHtml(url: URL): Promise<string | undefined> {
  const signal = AbortSignal.timeout(3500);
  for (let hop = 0; hop <= 3; hop += 1) {
    const response = await requestPage(url, signal);
    if (!response) return undefined;
    try {
      const status = response.statusCode ?? 0;
      if (redirectStatuses.has(status) && response.headers.location) {
        const next = new URL(response.headers.location, url);
        if (url.protocol === 'https:' && next.protocol !== 'https:') return undefined;
        url = next;
        continue;
      }

      const contentType = response.headers['content-type'] ?? '';
      if (
        status < 200 ||
        status >= 300 ||
        !/^(text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(contentType) ||
        (response.headers['content-encoding'] ?? 'identity') !== 'identity'
      )
        return undefined;
      return await readHtml(response, contentType);
    } finally {
      response.destroy();
    }
  }
  return undefined;
}
