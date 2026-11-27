import axios from 'axios';
import crypto from 'crypto';

// ✅ Fonction helper EXTERNE
const generateSignature = (data) => {
  const secret = process.env.PAYTECH_API_SECRET || 'test-secret';
  const message = JSON.stringify(data);
  return crypto
    .createHmac('sha256', secret)
    .update(message)
    .digest('hex');
};

const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

// Comparaison en temps constant pour éviter les attaques par mesure de temps
const safeEqual = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a.toLowerCase());
  const bufB = Buffer.from(b.toLowerCase());
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
};

export const isMockTransaction = (transactionId) =>
  !transactionId || transactionId.startsWith('MOCK-') || transactionId.startsWith('FALLBACK-');

/**
 * Vérifie qu'une notification (IPN) vient bien de PayTech.
 * PayTech envoie soit `hmac_compute` = HMAC-SHA256("item_price|ref_command|API_KEY", API_SECRET),
 * soit `api_key_sha256` / `api_secret_sha256` = SHA256 des clés du marchand.
 * Sans clés configurées, aucune notification n'est acceptée.
 */
export const verifyWebhookSignature = (body = {}) => {
  const apiKey = process.env.PAYTECH_API_KEY;
  const apiSecret = process.env.PAYTECH_API_SECRET;

  if (!apiKey || !apiSecret) {
    return { valid: false, reason: 'PayTech non configuré (PAYTECH_API_KEY / PAYTECH_API_SECRET manquants)' };
  }

  if (body.hmac_compute) {
    const price = body.final_item_price ?? body.item_price;
    const message = `${price}|${body.ref_command}|${apiKey}`;
    const expected = crypto.createHmac('sha256', apiSecret).update(message).digest('hex');
    return safeEqual(String(body.hmac_compute), expected)
      ? { valid: true }
      : { valid: false, reason: 'HMAC invalide' };
  }

  if (body.api_key_sha256 && body.api_secret_sha256) {
    const ok = safeEqual(String(body.api_key_sha256), sha256(apiKey)) &&
               safeEqual(String(body.api_secret_sha256), sha256(apiSecret));
    return ok ? { valid: true } : { valid: false, reason: 'Clés SHA256 invalides' };
  }

  return { valid: false, reason: 'Signature absente' };
};

export const paytechService = {
  // Créer une demande de paiement
  createPaymentRequest: async (order) => {
    try {
      console.log('⏳ createPaymentRequest called for order:', order._id);

      // ✅ MODE MOCK PAR DÉFAUT - TOUJOURS UTILISÉ SAUF SI EXPLICITEMENT CONFIGURÉ
      const useRealPayTech = process.env.USE_REAL_PAYTECH === 'true' && 
                             process.env.PAYTECH_API_KEY && 
                             process.env.PAYTECH_API_URL;

      if (!useRealPayTech) {
        console.log('✅ Mode MOCK PayTech - Payment simulation active');
        
        // Générer une URL de succès simulée
        const mockTransactionId = `MOCK-${Date.now()}`;
        const redirectUrl = `${process.env.FRONTEND_URL || 'http://localhost:8081'}/payment-success?transaction_id=${mockTransactionId}&order=${order._id}`;
        
        console.log('✅ Mock payment created:', mockTransactionId);
        
        return {
          transaction_id: mockTransactionId,
          redirect_url: redirectUrl,
          payment_url: redirectUrl,
          id: mockTransactionId,
          status: 'pending'
        };
      }

      // ✅ MODE PRODUCTION - Appel réel à PayTech (seulement si explicitement activé)
      console.log('📤 Calling REAL PayTech API...');
      
      const paymentData = {
        merchant_id: process.env.PAYTECH_MERCHANT_ID,
        amount: Math.round(order.totalAmount * 100), // en centimes
        currency: 'XOF',
        reference: order._id.toString(),
        description: `Commande Boutique Fashion - ${order.items.length} article(s)`,
        return_url: `${process.env.FRONTEND_URL}/payment-success`,
        cancel_url: `${process.env.FRONTEND_URL}/payment-cancel`,
        notification_url: `${process.env.BACKEND_URL || 'http://localhost:5000'}/api/payment/webhook`,
        customer: {
          email: order.customerEmail,
          phone: order.customerPhone,
          name: order.customerName
        }
      };

      const signature = generateSignature(paymentData);
      paymentData.signature = signature;

      const response = await axios.post(
        `${process.env.PAYTECH_API_URL}/api/payment/request-payment`,
        paymentData,
        {
          headers: {
            'X-API-KEY': process.env.PAYTECH_API_KEY,
            'Content-Type': 'application/json'
          },
          timeout: 10000
        }
      );

      console.log('✅ PayTech response received');
      return response.data;
    } catch (error) {
      console.error('❌ PayTech Error:', error.message);
      
      // ✅ FALLBACK - Si l'API réelle échoue, utiliser le mock
      if (error.code === 'ENOTFOUND' || error.code === 'ECONNREFUSED') {
        console.log('⚠️  PayTech API unreachable, falling back to MOCK mode...');
        const mockTransactionId = `FALLBACK-${Date.now()}`;
        const redirectUrl = `${process.env.FRONTEND_URL || 'http://localhost:8081'}/payment-success?transaction_id=${mockTransactionId}&order=${order._id}`;
        
        return {
          transaction_id: mockTransactionId,
          redirect_url: redirectUrl,
          payment_url: redirectUrl,
          id: mockTransactionId,
          status: 'pending'
        };
      }

      throw new Error('Failed to create payment request: ' + error.message);
    }
  },

  // Rembourser un paiement
  refundPayment: async (transactionId, amount, reason = 'Annulation commande') => {
    try {
      // MODE MOCK
      if (!transactionId || transactionId.startsWith('MOCK-') || transactionId.startsWith('FALLBACK-')) {
        console.log('✅ Mode MOCK - Remboursement simulé pour:', transactionId);
        return {
          success: true,
          refund_id: `REFUND-${Date.now()}`,
          status: 'completed',
          amount,
          message: 'Remboursement simulé avec succès'
        };
      }

      // MODE PRODUCTION - Appel PayTech refund API
      const refundData = {
        transaction_id: transactionId,
        amount: Math.round(amount * 100),
        reason,
        api_key: process.env.PAYTECH_API_KEY,
        api_secret: process.env.PAYTECH_API_SECRET,
      };

      const response = await axios.post(
        `${process.env.PAYTECH_API_URL}/api/payment/refund`,
        refundData,
        {
          headers: {
            'X-API-KEY': process.env.PAYTECH_API_KEY,
            'Content-Type': 'application/json',
          },
          timeout: 15000,
        }
      );

      console.log('✅ PayTech refund response:', response.data);
      return { success: true, ...response.data };
    } catch (error) {
      console.error('❌ PayTech Refund Error:', error.message);
      // En mode dégradé, on laisse l'admin gérer manuellement
      return {
        success: false,
        refund_id: null,
        status: 'manual_required',
        message: 'Remboursement manuel requis : ' + error.message
      };
    }
  },

  // Vérifier le statut d'un paiement
  checkPaymentStatus: async (transactionId) => {
    try {
      // MODE SIMULATION : aucun argent n'a été encaissé, le paiement reste
      // en attente jusqu'à validation manuelle par l'admin.
      if (isMockTransaction(transactionId)) {
        return {
          status: 'pending',
          transaction_id: transactionId
        };
      }

      // ✅ MODE PRODUCTION
      const response = await axios.get(
        `${process.env.PAYTECH_API_URL}/api/payment/check-payment/${transactionId}`,
        {
          headers: {
            'X-API-KEY': process.env.PAYTECH_API_KEY
          }
        }
      );

      return response.data;
    } catch (error) {
      console.error('PayTech Status Check Error:', error);
      throw new Error('Failed to check payment status');
    }
  }
};
