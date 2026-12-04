import type { APIRequestContext } from '@playwright/test';

/** Publishes as someone who has just reviewed the saved draft against the live version. */
export async function publishReviewed(api: APIRequestContext, eventUrl: string, data: object, headers?: Record<string, string>) {
  const { revision, publishedVersion } = await (await api.get(eventUrl, { headers })).json();
  // An impact acknowledgement names the changed categories the reviewer saw.
  let reviewedData: Record<string, unknown> = { ...data };
  if (reviewedData.acknowledgeImpact === true) {
    const { impact } = await (await api.get(`${eventUrl}/impact`, { headers })).json();
    reviewedData = { ...reviewedData, acknowledgeImpact: (impact?.categories ?? []).map((c: { categoryId: string }) => c.categoryId) };
  }
  return api.post(`${eventUrl}/publish`, { headers, data: { ...reviewedData, reviewed: { revision, publishedVersion } } });
}
