import type { FastifyInstance } from 'fastify';

/** Publishes as someone who has just reviewed the saved draft against the live version. */
export async function publishReviewed(app: FastifyInstance, eventUrl: string, payload: object, headers?: Record<string, string>) {
  const { revision, publishedVersion } = (await app.inject({ method: 'GET', url: eventUrl, headers })).json();
  // An impact acknowledgement names the changed categories the reviewer saw.
  let reviewed: Record<string, unknown> = { ...payload };
  if (reviewed.acknowledgeImpact === true) {
    const { impact } = (await app.inject({ method: 'GET', url: `${eventUrl}/impact`, headers })).json();
    reviewed = { ...reviewed, acknowledgeImpact: (impact?.categories ?? []).map((c: { categoryId: string }) => c.categoryId) };
  }
  return app.inject({ method: 'POST', url: `${eventUrl}/publish`, headers, payload: { ...reviewed, reviewed: { revision, publishedVersion } } });
}
