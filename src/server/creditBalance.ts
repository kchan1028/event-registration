// Use with rider_credits aliased as c and the current time as $2.
export const availableCreditCentsSql = `CASE WHEN c.expires_at <= $2 THEN 0 ELSE c.issued_cents
  - COALESCE((SELECT SUM(r.reserved_cents)
    FROM rider_credit_reservations r
    WHERE r.credit_id = c.id AND r.released_at IS NULL AND (r.redeemed_at IS NOT NULL OR r.expires_at > $2)), 0)
  + COALESCE((SELECT SUM(s.restored_cents)
    FROM rider_credit_restorations s WHERE s.credit_id = c.id), 0)
END`;
