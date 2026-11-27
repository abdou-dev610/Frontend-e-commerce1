import mongoose from 'mongoose';
import Order from '../models/Order.js';
import { paytechService, verifyWebhookSignature, isMockTransaction } from '../services/paytechService.js';

// Correspondance des événements PayTech (type_event) vers nos statuts
const PAYTECH_EVENT_STATUS = {
  sale_complete: 'completed',
  sale_canceled: 'failed',
};
import { sendCustomerConfirmationEmail, sendAdminNotificationEmail } from '../services/emailService.js';

export const initiatePayment = async (req, res) => {
  try {
    console.log('\n🔥🔥🔥 INITIATE PAYMENT REQUEST 🔥🔥🔥');
    console.log('Body:', JSON.stringify(req.body, null, 2));

    const { orderId, amount, paymentMethod, description } = req.body;

    console.log('Looking for order:', orderId);
    const order = await Order.findById(orderId);
    
    if (!order) {
      console.error('❌ Order not found:', orderId);
      return res.status(404).json({ message: 'Order not found' });
    }

    console.log('✅ Order found:', order._id);

    // Verify ownership
    if (order.userId.toString() !== req.userId.toString()) {
      console.error('❌ Unauthorized - userId mismatch');
      return res.status(403).json({ message: 'Unauthorized' });
    }

    console.log('✅ User authorized');

    if (order.paymentStatus === 'completed' || order.orderStatus === 'cancelled') {
      return res.status(409).json({ message: 'Cette commande ne peut plus être payée' });
    }

    // Update order with payment info and description if provided
    order.paymentMethod = paymentMethod;
    if (description) {
      order.description = description;
    }
    await order.save();
    console.log('✅ Order updated with payment method');

    // Create PayTech payment request
    console.log('⏳ Creating PayTech payment request...');
    const paymentRequest = await paytechService.createPaymentRequest(order);

    console.log('✅ Payment request created:', paymentRequest);

    // Update transaction ID
    order.transactionId = paymentRequest.transaction_id || paymentRequest.id;
    await order.save();

    console.log('🎉 Payment initiated successfully');
    
    return res.json({
      redirect_url: paymentRequest.redirect_url || paymentRequest.payment_url,
      transaction_id: paymentRequest.transaction_id || paymentRequest.id,
      paymentRequest
    });
  } catch (error) {
    console.error('\n❌❌❌ PAYMENT INITIATION ERROR ❌❌❌');
    console.error('Error Name:', error.name);
    console.error('Error Message:', error.message);
    console.error('Error Stack:', error.stack);
    console.error('Full Error:', error);

    return res.status(500).json({ 
      message: 'Payment initiation failed: ' + error.message,
      error: error.message
    });
  }
};

export const checkPaymentStatus = async (req, res) => {
  try {
    const { orderId } = req.body;

    if (!orderId || !mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({ message: 'orderId invalide' });
    }

    const order = await Order.findById(orderId);
    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }

    // 🔒 Seul le propriétaire de la commande (ou un admin) peut la consulter
    if (!req.isAdmin && order.userId.toString() !== req.userId.toString()) {
      return res.status(403).json({ message: 'Unauthorized' });
    }

    if (!order.transactionId) {
      return res.status(400).json({ message: 'No transaction for this order' });
    }

    // Vérifier le statut auprès de PayTech
    const paymentStatus = await paytechService.checkPaymentStatus(order.transactionId);

    // Mettre à jour la commande uniquement sur confirmation réelle de PayTech
    // (jamais pour une transaction simulée) et sans revenir sur un état final.
    if (
      paymentStatus.status === 'completed' &&
      !isMockTransaction(order.transactionId) &&
      order.paymentStatus === 'pending'
    ) {
      order.paymentStatus = 'completed';
      order.orderStatus = 'confirmed';
      await order.save();
    }

    return res.json({
      paymentStatus: paymentStatus.status,
      orderStatus: order.orderStatus
    });
  } catch (error) {
    console.error('Check Payment Status Error:', error);
    return res.status(500).json({ message: 'Failed to check payment status' });
  }
};

export const refundPayment = async (req, res) => {
  try {
    const { orderId } = req.body;

    const order = await Order.findById(orderId);
    if (!order) {
      return res.status(404).json({ message: 'Commande introuvable' });
    }

    if (order.paymentStatus !== 'completed') {
      return res.status(400).json({
        message: 'Seules les commandes avec paiement confirmé peuvent être remboursées',
        paymentStatus: order.paymentStatus
      });
    }

    const METHOD_LABELS = {
      wave: 'Wave', orange_money: 'Orange Money',
      free_money: 'Free Money', card: 'Carte', whatsapp: 'WhatsApp'
    };

    console.log(`💸 Remboursement demandé pour commande ${order.orderNumber} - ${order.totalAmount} XOF via ${METHOD_LABELS[order.paymentMethod] || order.paymentMethod}`);

    const refundResult = await paytechService.refundPayment(
      order.transactionId,
      order.totalAmount,
      `Annulation commande ${order.orderNumber}`
    );

    order.paymentStatus = 'cancelled';
    order.orderStatus = 'cancelled';
    order.refund = {
      status: refundResult.success ? (refundResult.status === 'completed' ? 'completed' : 'processing') : 'manual_required',
      refundId: refundResult.refund_id || null,
      amount: order.totalAmount,
      processedAt: refundResult.success ? new Date() : null,
    };
    order.updatedAt = new Date();
    await order.save();

    const paymentMethodLabel = METHOD_LABELS[order.paymentMethod] || order.paymentMethod;

    return res.json({
      success: true,
      refundStatus: order.refund.status,
      refundId: order.refund.refundId,
      amount: order.totalAmount,
      paymentMethod: paymentMethodLabel,
      message: refundResult.success
        ? `Remboursement de ${order.totalAmount.toLocaleString('fr-SN')} F CFA initié sur ${paymentMethodLabel}`
        : `Remboursement manuel requis sur ${paymentMethodLabel}`,
      manualRequired: !refundResult.success,
    });
  } catch (error) {
    console.error('Refund Error:', error);
    return res.status(500).json({ message: 'Erreur lors du remboursement : ' + error.message });
  }
};

export const handlePaymentWebhook = async (req, res) => {
  try {
    console.log('\n🔔 PAYMENT WEBHOOK RECEIVED from', req.ip);

    // 🔒 1. Authentifier l'appel : sans signature PayTech valide, on refuse tout.
    const signature = verifyWebhookSignature(req.body);
    if (!signature.valid) {
      console.warn('⛔ Webhook rejeté :', signature.reason);
      return res.status(401).json({ success: false, message: 'Invalid webhook signature' });
    }

    const body = req.body;
    const order_id = body.order_id || body.ref_command;
    const transaction_id = body.transaction_id || body.token || null;
    const rawStatus = body.status || PAYTECH_EVENT_STATUS[body.type_event] || body.type_event;
    const status = rawStatus === 'success' ? 'completed' : rawStatus === 'error' ? 'failed' : rawStatus;

    if (!order_id || !mongoose.Types.ObjectId.isValid(order_id)) {
      console.error('❌ Missing or invalid order id in webhook');
      return res.status(400).json({ message: 'Missing order_id' });
    }

    const order = await Order.findById(order_id);
    if (!order) {
      console.error('❌ Order not found:', order_id);
      return res.status(404).json({ message: 'Order not found' });
    }

    console.log(`Webhook ${order.orderNumber}: ${order.paymentStatus} → ${status}`);

    // Les états finaux ne sont jamais modifiés par un webhook (rejeu, doublon…)
    if (order.paymentStatus === 'completed' || order.paymentStatus === 'cancelled') {
      console.log('ℹ️  Commande déjà dans un état final, webhook ignoré');
      return res.json({ success: true, message: 'Already processed' });
    }

    // Mettre à jour le statut de paiement
    if (status === 'completed') {
      // 🔒 2. Le montant payé doit correspondre au total calculé par le serveur
      const paidRaw = body.final_item_price ?? body.item_price ?? body.amount;
      const paid = Number(paidRaw);
      const expected = order.totalAmount;
      // La demande de paiement actuelle envoie le montant ×100 : on accepte les deux formes.
      if (!Number.isFinite(paid) || (paid !== expected && paid !== expected * 100)) {
        console.error(`⛔ Montant incohérent pour ${order.orderNumber} : reçu ${paidRaw}, attendu ${expected}`);
        return res.status(400).json({ success: false, message: 'Amount mismatch' });
      }

      console.log('✅ Payment completed via webhook');

      const previousPaymentStatus = order.paymentStatus;
      const previousOrderStatus = order.orderStatus;
      
      order.paymentStatus = 'completed';
      order.orderStatus = 'confirmed';
      order.transactionId = transaction_id || order.transactionId;
      order.updatedAt = new Date();
      
      await order.save();

      console.log(`💾 Updated statuses: paymentStatus ${previousPaymentStatus}→${order.paymentStatus}, orderStatus ${previousOrderStatus}→${order.orderStatus}`);

      // Préparer les données pour l'email
      const emailData = {
        orderNumber: order.orderNumber,
        customerName: order.customerName || 'Client',
        customerEmail: order.customerEmail,
        customerPhone: order.customerPhone || '',
        totalAmount: order.totalAmount || 0,
        items: order.items || [],
        transactionId: transaction_id || order.transactionId,
        paymentMethod: order.paymentMethod || 'PayTech'
      };

      // Envoyer email au client
      try {
        console.log('📧 Sending customer confirmation email...');
        await sendCustomerConfirmationEmail(emailData);
        console.log('✅ Customer email sent');
      } catch (emailError) {
        console.warn('⚠️ Error sending customer email:', emailError.message);
      }

      // Envoyer email à l'admin
      try {
        console.log('📧 Sending admin notification email...');
        await sendAdminNotificationEmail(emailData);
        console.log('✅ Admin email sent');
      } catch (emailError) {
        console.warn('⚠️ Error sending admin email:', emailError.message);
      }

    } else if (status === 'failed') {
      console.log('❌ Payment failed via webhook');
      order.paymentStatus = 'failed';
      order.updatedAt = new Date();
      await order.save();
      console.log('Updated payment status to failed for order:', order_id);
    } else if (status === 'pending') {
      console.log('⏳ Payment pending via webhook');
      order.paymentStatus = 'pending';
      order.updatedAt = new Date();
      await order.save();
      console.log('Updated payment status to pending for order:', order_id);
    }

    console.log('✅ Webhook processed successfully');
    return res.json({ success: true, message: 'Webhook processed' });
  } catch (error) {
    console.error('\n❌❌❌ WEBHOOK HANDLING ERROR ❌❌❌');
    console.error('Error Name:', error.name);
    console.error('Error Message:', error.message);
    console.error('Error Stack:', error.stack);
    
    return res.status(500).json({ 
      success: false,
      message: 'Failed to process webhook',
      error: error.message
    });
  }
};
