import { query } from "../db/pool.js";
import { db } from "../firebase/firebaseAdmin.js";

import {
  initializeFlutterwavePayment,
  verifyFlutterwavePayment,
} from "../services/flutterwaveService.js";
import { getPremiumAmount, getPremiumPlan } from "../config/premiumPlans.js";
import { processMarketplaceSponsorshipWebhook } from "../services/marketplaceSponsorshipService.js";
import { recordPartnerCommission } from "../services/partnerCommissionService.js";

export const initializePremiumPayment = async (req, res) => {
  try {
    const {
      userId: ignoredUserId,
      email,
      name,
      billing = "monthly",
      plan = "student-premium",
      redirectUrl,
    } = req.body;

    const userId = req.user.uid;
    if (!email || !redirectUrl) {
      return res.status(400).json({
        success: false,
        error: "Missing fields",
      });
    }

    if (!["monthly", "yearly"].includes(billing)) {
      return res.status(400).json({
        success: false,
        error: "Invalid billing cycle",
      });
    }

    const selectedPlan = getPremiumPlan(plan);
    const amount = getPremiumAmount(selectedPlan.id, billing);
    const txRef = `UNIHELP_${userId}_${Date.now()}`;

    const payment = await initializeFlutterwavePayment({
      txRef,
      amount,
      redirectUrl,
      customer: {
        email: req.user.email || email,
        name: name || "UniHelp Student",
      },
      title: "UniHelp Student Premium",
      description: `${selectedPlan.name} ${billing} subscription`,
    });

    return res.status(200).json({
      success: true,
      paymentLink: payment.data?.link,
      txRef,
      amount,
      plan: selectedPlan.id,
      billing,
    });
  } catch (error) {
    console.log(error);

    return res.status(500).json({
      success: false,
      error: "Could not start payment",
    });
  }
};

export const verifyPayment =
  async (req, res) => {
    try {
      const {
        transaction_id,
        userId: ignoredUserId,
        plan,
        billing,
      } = req.body;

      const userId = req.user.uid;
      if (!transaction_id) {
        return res.status(400).json({
          success: false,
          error: "Missing fields",
        });
      }

      if (!["monthly", "yearly"].includes(billing)) {
        return res.status(400).json({
          success: false,
          error: "Invalid billing cycle",
        });
      }

      /* VERIFY WITH FLUTTERWAVE */

      const verification =
        await verifyFlutterwavePayment(
          transaction_id
        );

      const paymentData =
        verification.data;

      const authenticatedEmail = String(req.user.email || "").trim().toLowerCase();
      const paidEmail = String(paymentData.customer?.email || "").trim().toLowerCase();
      const txRef = String(paymentData.tx_ref || "").trim();
      const expectedTxPrefix = `UNIHELP_${userId}_`;

      // Verify that payment either matches the user's initialized tx_ref prefix or account email
      const isOwnerByTxRef = txRef.startsWith(expectedTxPrefix);
      const isOwnerByEmail = authenticatedEmail && paidEmail && authenticatedEmail === paidEmail;

      if (!isOwnerByTxRef && !isOwnerByEmail) {
        return res.status(403).json({
          success: false,
          error: "Payment does not belong to the authenticated account",
        });
      }

      console.log(paymentData);

      const selectedPlan = getPremiumPlan(plan);
      const expectedAmount = getPremiumAmount(selectedPlan.id, billing);
      const paidAmount = Number(paymentData.amount);

      if (
        paymentData.status !==
          "successful" ||
        paidAmount !== expectedAmount
      ) {
        return res.status(400).json({
          success: false,
          error:
            "Payment verification failed",
        });
      }

      const gateway_fee = expectedAmount * 0.014;
      const net_amount = expectedAmount - gateway_fee;

      // A transaction can be verified more than once (for example after an app
      // is reopened). Record it once so repeated verification never grants time
      // repeatedly.
      const transactionResult = await query(
        `INSERT INTO transactions (
          transaction_id, user_id, amount, type, status, 
          gateway_fee, net_amount, payment_method, customer_email, reference, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW(), NOW())
        ON CONFLICT (transaction_id) DO NOTHING
        RETURNING transaction_id`,
        [
          transaction_id.toString(),
          userId,
          expectedAmount,
          'premium_subscription',
          'successful',
          gateway_fee,
          net_amount,
          paymentData.payment_type || 'card',
          paymentData.customer.email,
          paymentData.tx_ref || ''
        ]
      );

      try {
        await recordPartnerCommission(transaction_id);
      } catch (commissionError) {
        console.error("Unable to record partner commission:", commissionError);
      }

      // Mobile profiles and every Premium feature are driven by Firestore.
      // The old SQL UPDATE targeted columns that do not exist in the SQL
      // schema, so a successful Flutterwave payment could not unlock Premium.
      const userRef = db.collection("users").doc(userId);
      let entitlement;

      if (transactionResult.rowCount) {
        entitlement = await db.runTransaction(async (transaction) => {
          const userSnapshot = await transaction.get(userRef);
          const current = userSnapshot.exists ? userSnapshot.data() || {} : {};
          const currentExpiryValue = current.subscriptionExpiresAt || current.premiumExpiresAt;
          const currentExpiry = currentExpiryValue?.toDate?.() || new Date(currentExpiryValue || 0);
          const start = Number.isFinite(currentExpiry.getTime()) && currentExpiry > new Date()
            ? currentExpiry
            : new Date();
          const expiryDate = new Date(start);

          if (billing === "monthly") expiryDate.setMonth(expiryDate.getMonth() + 1);
          else expiryDate.setFullYear(expiryDate.getFullYear() + 1);

          transaction.set(userRef, {
            premium: true,
            verified: true,
            subscriptionPlan: selectedPlan.id,
            subscriptionBilling: billing,
            subscriptionProvider: "flutterwave",
            subscriptionStatus: "active",
            subscriptionExpiresAt: expiryDate,
            premiumExpiresAt: expiryDate,
            subscriptionAutoRenewing: false,
            updatedAt: new Date(),
          }, { merge: true });

          return { expiryDate };
        });
      } else {
        const userSnapshot = await userRef.get();
        const current = userSnapshot.exists ? userSnapshot.data() || {} : {};
        const expiryDate = current.subscriptionExpiresAt?.toDate?.() || current.premiumExpiresAt?.toDate?.() || null;
        entitlement = { expiryDate };
      }

      if (!db) {
        return res.status(503).json({
          success: false,
          error: "Premium service is unavailable",
        });
      }

      const expiryDate = entitlement.expiryDate;

      return res.status(200).json({
        success: true,

        message:
          "Payment verified successfully",

        data: {
          premium: true,
          subscriptionExpiresAt: expiryDate?.toISOString() || null,
          premiumExpiresAt: expiryDate?.toISOString() || null,
          subscriptionStatus: "active",
        },
      });
    } catch (error) {
      console.log(error);

      return res.status(500).json({
        success: false,
        error:
          "Internal server error",
      });
    }
  };

export const flutterwaveWebhook = async (req, res) => {
  try {
    const configuredHash =
      process.env.FLUTTERWAVE_WEBHOOK_SECRET_HASH ||
      process.env.FLW_WEBHOOK_SECRET_HASH ||
      process.env.FLW_WEBHOOK_HASH ||
      "";
    const receivedHash = req.headers["verif-hash"];

    if (!configuredHash) {
      return res.status(500).json({ success: false, error: "Flutterwave webhook hash is not configured" });
    }

    if (receivedHash !== configuredHash) {
      return res.status(401).json({ success: false, error: "Invalid webhook signature" });
    }

    const event = String(req.body?.event || "").toLowerCase();
    if (event && !event.includes("charge.completed")) {
      return res.status(200).json({ success: true, ignored: true });
    }

    const payloadData = req.body?.data || req.body;
    const txRef = String(payloadData?.tx_ref || payloadData?.txRef || "");

    // Handle premium subscription payments
    if (txRef.startsWith("UNIHELP_")) {
      const parts = txRef.split("_");
      const userId = parts[1];
      const transactionId = payloadData?.id || payloadData?.transaction_id;

      if (userId && transactionId) {
        const verification = await verifyFlutterwavePayment(transactionId);
        const paymentData = verification.data;

        if (paymentData && paymentData.status === "successful") {
          const paidAmount = Number(paymentData.amount);
          const yearlyAmount = getPremiumAmount("student-premium", "yearly");
          const billing = paidAmount >= yearlyAmount ? "yearly" : "monthly";
          const selectedPlan = getPremiumPlan("student-premium");
          const expectedAmount = getPremiumAmount(selectedPlan.id, billing);

          const gateway_fee = paidAmount * 0.014;
          const net_amount = paidAmount - gateway_fee;

          await query(
            `INSERT INTO transactions (
              transaction_id, user_id, amount, type, status, 
              gateway_fee, net_amount, payment_method, customer_email, reference, created_at, updated_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW(), NOW())
            ON CONFLICT (transaction_id) DO NOTHING`,
            [
              transactionId.toString(),
              userId,
              paidAmount,
              'premium_subscription',
              'successful',
              gateway_fee,
              net_amount,
              paymentData.payment_type || 'card',
              paymentData.customer?.email || '',
              paymentData.tx_ref || txRef
            ]
          );

          try {
            await recordPartnerCommission(transactionId);
          } catch (commissionError) {
            console.error("Unable to record webhook partner commission:", commissionError);
          }

          if (db) {
            const userRef = db.collection("users").doc(userId);
            await db.runTransaction(async (transaction) => {
              const userSnapshot = await transaction.get(userRef);
              const current = userSnapshot.exists ? userSnapshot.data() || {} : {};
              const currentExpiryValue = current.subscriptionExpiresAt || current.premiumExpiresAt;
              const currentExpiry = currentExpiryValue?.toDate?.() || new Date(currentExpiryValue || 0);
              const start = Number.isFinite(currentExpiry.getTime()) && currentExpiry > new Date()
                ? currentExpiry
                : new Date();
              const expiryDate = new Date(start);

              if (billing === "monthly") expiryDate.setMonth(expiryDate.getMonth() + 1);
              else expiryDate.setFullYear(expiryDate.getFullYear() + 1);

              transaction.set(userRef, {
                premium: true,
                verified: true,
                subscriptionPlan: selectedPlan.id,
                subscriptionBilling: billing,
                subscriptionProvider: "flutterwave",
                subscriptionStatus: "active",
                subscriptionExpiresAt: expiryDate,
                premiumExpiresAt: expiryDate,
                subscriptionAutoRenewing: false,
                updatedAt: new Date(),
              }, { merge: true });
            });
          }

          return res.status(200).json({ success: true, processed: "premium_subscription", txRef });
        }
      }
    }

    const result = await processMarketplaceSponsorshipWebhook(req.body);
    return res.status(200).json({ success: true, result });
  } catch (error) {
    console.error("Flutterwave webhook failed:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || "Webhook processing failed",
    });
  }
};
