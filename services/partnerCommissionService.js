import { query } from "../db/pool.js";

export const PARTNER_COMMISSION_RATE = 0.15;

export const recordPartnerCommission = async (transactionId) => {
  if (!transactionId) return null;
  const result = await query(`
    INSERT INTO partner_commissions
      (partner_id, firebase_uid, transaction_id, referral_code, subscription_amount, commission_rate, commission_amount)
    SELECT attribution.partner_id, tx.user_id, tx.transaction_id,
      attribution.referral_code, tx.amount, $2, ROUND((tx.amount * $2)::numeric, 2)
    FROM transactions tx
    JOIN referral_attributions attribution ON attribution.firebase_uid = tx.user_id
    JOIN partners partner ON partner.id = attribution.partner_id
    WHERE tx.transaction_id = $1
      AND tx.type = 'premium_subscription'
      AND tx.status = 'successful'
    ON CONFLICT (transaction_id) DO NOTHING
    RETURNING id, partner_id, transaction_id, commission_amount, status
  `, [String(transactionId), PARTNER_COMMISSION_RATE]);
  return result.rows[0] || null;
};

export const reconcilePartnerCommissions = async () => {
  await query(`
    INSERT INTO partner_commissions
      (partner_id, firebase_uid, transaction_id, referral_code, subscription_amount, commission_rate, commission_amount)
    SELECT attribution.partner_id, tx.user_id, tx.transaction_id,
      attribution.referral_code, tx.amount, $1, ROUND((tx.amount * $1)::numeric, 2)
    FROM transactions tx
    JOIN referral_attributions attribution ON attribution.firebase_uid = tx.user_id
    JOIN partners partner ON partner.id = attribution.partner_id
    LEFT JOIN partner_commissions commission ON commission.transaction_id = tx.transaction_id
    WHERE tx.type = 'premium_subscription'
      AND tx.status = 'successful'
      AND commission.id IS NULL
    ON CONFLICT (transaction_id) DO NOTHING
  `, [PARTNER_COMMISSION_RATE]);
};
