import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { sessionAuthorizerContext } from '../shared/authorizer-context.js';
import { errorResponse, json, problem } from '../shared/http.js';
import { requireMutationSecurity } from '../shared/security.js';
import { extractTitles } from './extract-titles.js';
import { fetchPublicHtml } from './public-html.js';

export async function resolveLinkTitleRequest(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const correlationId = event.requestContext.requestId;
  const session = sessionAuthorizerContext(event);
  if (!session?.userId)
    return problem(401, 'unauthorized', 'Authentication required.', correlationId);

  try {
    requireMutationSecurity(
      event.headers.origin,
      session.csrfToken ?? '',
      event.headers['x-csrf-token'],
    );
    if (!event.body || event.body.length > 8192)
      return problem(400, 'invalid_request', 'Enter a valid link.', correlationId);
    const body: unknown = JSON.parse(event.body);
    if (!body || typeof body !== 'object' || !('url' in body) || typeof body.url !== 'string')
      return problem(400, 'invalid_request', 'Enter a valid link.', correlationId);
    const url = URL.parse(body.url);
    if (!url) return problem(400, 'invalid_request', 'Enter a valid link.', correlationId);

    // Strip browser-only fragment directives before matching anchor IDs.
    const hash = url.hash.slice(1).split(':~:')[0];
    let fragment = hash;
    try {
      if (hash) fragment = decodeURIComponent(hash);
    } catch {
      // Match the original fragment if it contains malformed escaping.
    }
    url.hash = '';
    try {
      const html = await fetchPublicHtml(url);
      return json(200, html ? extractTitles(html, fragment) : {});
    } catch {
      // Network failures are expected. Never log submitted URLs.
      return json(200, {});
    }
  } catch (error) {
    return errorResponse(error, { correlationId, operation: 'link_titles.resolve' });
  }
}
