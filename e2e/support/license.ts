import { expect, type APIRequestContext } from '@playwright/test';

type Rider = { firstName: string; lastName: string; licenseNumber?: string | null; racingAge: number | null };

/** The rider details an organizer's page showed, which a license review must send back (#678). */
export function expectedRider(rider: Rider) {
  return { firstName: rider.firstName, lastName: rider.lastName, licenseNumber: rider.licenseNumber ?? '', racingAge: rider.racingAge };
}

/** Reads the order's current rider as the organizer and returns it in the shape a license review sends. */
export async function expectedRiderOf(request: APIRequestContext, orderId: string) {
  const res = await request.get(`/api/orders/${orderId}`);
  expect(res.status(), await res.text()).toBe(200);
  return expectedRider((await res.json() as { rider: Rider }).rider);
}
