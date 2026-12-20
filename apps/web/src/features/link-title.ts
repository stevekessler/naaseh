const maxLabelLength = 300;

function readableSegment(segment: string): string {
  try {
    segment = decodeURIComponent(segment);
  } catch {
    // The URL may contain a literal percent sign.
  }
  return segment.replace(/[-_\s]+/gu, ' ').trim();
}

export async function resolveLinkTitle(link: string, csrfToken?: string): Promise<string> {
  const url = new URL(link);
  const pathName = url.pathname.split('/').filter(Boolean).pop() ?? '';
  const fallback = readableSegment(pathName) || url.hostname || link;
  const fragment = url.hash.slice(1).split(':~:')[0] ?? '';
  let pageTitle: string | undefined;
  let anchorTitle: string | undefined;
  if (
    csrfToken &&
    navigator.onLine &&
    (url.protocol === 'https:' || url.protocol === 'http:') &&
    !url.username &&
    !url.password
  ) {
    try {
      const response = await fetch('/api/v1/link-titles', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken },
        body: JSON.stringify({ url: link }),
        signal: AbortSignal.timeout(4500),
      });
      if (response.ok) {
        const titles = await response.json();
        if (typeof titles?.pageTitle === 'string') pageTitle = titles.pageTitle.trim();
        if (typeof titles?.anchorTitle === 'string') anchorTitle = titles.anchorTitle.trim();
      }
    } catch {
      // The URL is sufficient when the page is unavailable.
    }
  }

  const title = pageTitle || fallback;
  const section = fragment && (anchorTitle || readableSegment(fragment));
  if (!section || section === title) return title.slice(0, maxLabelLength).trimEnd();
  const suffix = ` — ${section.slice(0, 120).trimEnd()}`;
  return title.slice(0, maxLabelLength - suffix.length).trimEnd() + suffix;
}
