import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { EventEmitter } from 'node:events';
import type { ClientRequest, IncomingMessage, RequestOptions } from 'node:http';
import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { extractTitles } from '../../src/link-titles/extract-titles.js';
import { resolveLinkTitleRequest } from '../../src/link-titles/handler.js';
import { fetchPublicHtml } from '../../src/link-titles/public-html.js';

const network = vi.hoisted(() => ({
  lookup: vi.fn(),
  request: vi.fn(),
}));
vi.mock('node:dns/promises', () => ({ lookup: network.lookup }));
vi.mock('node:https', () => ({ request: network.request }));

beforeEach(() => {
  vi.resetAllMocks();
});

describe('extract titles from HTML', () => {
  it('decodes metadata and finds the heading surrounding a specific anchor', () => {
    const html =
      '<title>Setup &amp; Support</title><h2><span id="install"></span>Install <b>Na’aseh</b></h2>';
    expect(extractTitles(html, 'install')).toEqual({
      pageTitle: 'Setup & Support',
      anchorTitle: 'Install Na’aseh',
    });
  });

  it('uses the social title and the heading after a legacy named anchor', () => {
    const html =
      '<meta property="og:title" content="Reference"><a name="intro"></a>\n<h1>Introduction</h1>';
    expect(extractTitles(html, 'intro')).toEqual({
      pageTitle: 'Reference',
      anchorTitle: 'Introduction',
    });
  });

  it('leaves an unmatched anchor for the client to turn into a label', () => {
    expect(extractTitles('<title>Reference</title><h1 id="other">Other</h1>', 'intro')).toEqual({
      pageTitle: 'Reference',
      anchorTitle: undefined,
    });
  });
});

function serve(statusCode: number, headers: Record<string, string>, body = '') {
  network.request.mockImplementationOnce(
    (_url: URL, _options: RequestOptions, callback: (response: IncomingMessage) => void) => {
      const request = new EventEmitter() as ClientRequest;
      request.end = (() => {
        callback(
          Object.assign(Readable.from([Buffer.from(body)]), {
            statusCode,
            headers,
          }) as IncomingMessage,
        );
        return request;
      }) as ClientRequest['end'];
      return request;
    },
  );
}

describe('public page retrieval', () => {
  it('connects using the validated DNS answer and reads HTML', async () => {
    network.lookup.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]);
    serve(200, { 'content-type': 'text/html' }, '<title>Example</title>');
    const url = new URL('https://example.com/');
    await expect(fetchPublicHtml(url)).resolves.toBe('<title>Example</title>');
    const [destination, options] = network.request.mock.calls[0]!;
    expect(destination).toBe(url);
    const callback = vi.fn();
    options.lookup('example.com', {}, callback);
    expect(callback).toHaveBeenCalledWith(null, '93.184.216.34', 4);
  });

  it('rejects a hostname that resolves to a mix of public and private addresses', async () => {
    network.lookup.mockResolvedValueOnce([
      { address: '93.184.216.34', family: 4 },
      { address: 'fd00::1', family: 6 },
    ]);
    await expect(fetchPublicHtml(new URL('https://example.com/'))).resolves.toBeUndefined();
    expect(network.request).not.toHaveBeenCalled();
  });

  it('checks the destination again after a redirect', async () => {
    network.lookup
      .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
      .mockResolvedValueOnce([{ address: '10.0.0.1', family: 4 }]);
    serve(302, { location: 'https://intranet.example.com/' });
    await expect(fetchPublicHtml(new URL('https://example.com/'))).resolves.toBeUndefined();
    expect(network.lookup).toHaveBeenLastCalledWith('intranet.example.com', { all: true });
    expect(network.request).toHaveBeenCalledTimes(1);
  });
});

it('checks the session and CSRF before resolving submitted URLs', async () => {
  const event = {
    body: JSON.stringify({ url: 'https://example.com/' }),
    headers: { origin: 'http://localhost:4173' },
    requestContext: { requestId: 'request-id' },
  };
  await expect(resolveLinkTitleRequest(event as APIGatewayProxyEventV2)).resolves.toMatchObject({
    statusCode: 401,
  });
  const signedIn = {
    ...event,
    requestContext: {
      ...event.requestContext,
      authorizer: { lambda: { userId: 'user', csrfToken: 'expected' } },
    },
  };
  await expect(
    resolveLinkTitleRequest(signedIn as unknown as APIGatewayProxyEventV2),
  ).resolves.toMatchObject({
    statusCode: 403,
  });
  expect(network.lookup).not.toHaveBeenCalled();
});
