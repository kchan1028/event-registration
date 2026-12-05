/** The rider details an organizer's page showed, which a license review must send back (#678). */
export function expectedRider(rider: { firstName: string; lastName: string; licenseNumber?: string | null; racingAge: number | null }) {
  return { firstName: rider.firstName, lastName: rider.lastName, licenseNumber: rider.licenseNumber ?? '', racingAge: rider.racingAge };
}
