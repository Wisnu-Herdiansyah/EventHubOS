import { withTransaction, type Pool } from '@eventhub/db';

/**
 * Raises an alert for refunds the payment provider has been silent about (ADR-0089). The database
 * decides which are due and queues one email for the whole pass. Returns how many were raised.
 */
export async function raisePaymentAlertsOnce(pool: Pool, batchSize = 500): Promise<number> {
  return withTransaction(pool, {}, async (client) => {
    const { rows } = await client.query<{ raised: number }>(
      'SELECT eventhub.payment_alert_pass($1) AS raised',
      [batchSize],
    );
    return rows[0]!.raised;
  });
}
