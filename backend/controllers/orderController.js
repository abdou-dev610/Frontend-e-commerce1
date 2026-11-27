import mongoose from 'mongoose';
import Order from '../models/Order.js';
import { sendCustomerConfirmationEmail, sendAdminNotificationEmail, sendOrderStatusUpdateEmail } from '../services/emailService.js';
import { logAuditTrail } from '../services/auditService.js';
import { resolveOrderItems, PricingError } from '../services/pricingService.js';

const PAYMENT_METHODS = ['wave', 'orange_money', 'free_money', 'whatsapp', 'card'];

// ✅ GÉNÉRATION PRO DU NUMÉRO
const generateOrderNumber = () => {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const random = Math.floor(10000 + Math.random() * 90000);
  return `CMD-${date}-${random}`;
};

// ✅ RÈGLES DE VALIDATION DES TRANSITIONS DE STATUT
const ORDER_STATUS_TRANSITIONS = {
  pending: ['confirmed', 'cancelled'],
  confirmed: ['shipped', 'cancelled'],
  shipped: ['delivered', 'cancelled'],
  delivered: [], // État final
  cancelled: [] // État final
};

const PAYMENT_STATUS_TRANSITIONS = {
  pending: ['completed', 'failed'],
  completed: [], // État final
  failed: ['pending', 'completed'] // Peut réessayer
};

const isValidTransition = (current, next, transitions) => {
  if (current === next) return true; // Pas de changement = valide
  return transitions[current]?.includes(next) || false;
};

export const createOrder = async (req, res) => {
  try {
    console.log('\n🔥 CREATE ORDER REQUEST — user:', req.userId);

    const { customerName, customerEmail, customerPhone, items, totalAmount: clientTotal, paymentMethod } = req.body;

    // Verify user is authenticated
    if (!req.userId) {
      console.error('❌ User not authenticated - no userId');
      return res.status(401).json({ message: 'User not authenticated' });
    }

    console.log('✅ User authenticated:', req.userId);

    // Validation
    if (!customerName) {
      console.error('❌ Missing customerName');
      return res.status(400).json({ message: 'customerName is required' });
    }

    if (paymentMethod && !PAYMENT_METHODS.includes(paymentMethod)) {
      return res.status(400).json({ message: 'Moyen de paiement invalide' });
    }

    // 🔒 Prix, noms et total recalculés depuis le catalogue serveur :
    // on ne fait jamais confiance aux montants envoyés par le navigateur.
    let normalizedItems;
    let totalAmount;
    try {
      ({ items: normalizedItems, totalAmount } = await resolveOrderItems(items));
    } catch (pricingError) {
      if (pricingError instanceof PricingError) {
        return res.status(400).json({ message: pricingError.message });
      }
      throw pricingError;
    }

    if (clientTotal != null && Number(clientTotal) !== totalAmount) {
      console.warn(`⚠️  Total client (${clientTotal}) ≠ total serveur (${totalAmount}) pour l'utilisateur ${req.userId} — total serveur appliqué`);
    }

    // ✅ GÉNÉRER L'ORDERNUMBER ICI
    const orderNumber = generateOrderNumber();
    console.log('🏷️  Generated orderNumber:', orderNumber);

    const newOrder = new Order({
      orderNumber,  // ✅ TOUJOURS PASSÉ
      userId: req.userId,
      customerName,
      customerEmail,
      customerPhone,
      items: normalizedItems,
      totalAmount,
      paymentMethod: paymentMethod || 'whatsapp',
      paymentStatus: 'pending',
      orderStatus: 'pending'
    });

    console.log('⏳ Saving to MongoDB...');

    await newOrder.save();

    console.log('✅✅✅ Order created successfully!');
    console.log('🎉 Order ID:', newOrder._id);
    console.log('🏷️  Order Number:', newOrder.orderNumber);
    
    return res.status(201).json({
      _id: newOrder._id,
      id: newOrder._id,
      orderNumber: newOrder.orderNumber,
      ...newOrder.toObject()
    });

  } catch (error) {
    console.error('\n❌❌❌ CREATE ORDER ERROR ❌❌❌');
    console.error('Error Name:', error.name);
    console.error('Error Message:', error.message);
    console.error('Error Code:', error.code);
    
    if (error.errors) {
      console.error('Validation Errors:', error.errors);
    }
    
    console.error('Full Error:', error);
    console.error('Stack:', error.stack);

    return res.status(500).json({ 
      message: error.message || 'Server error',
      details: error.message,
      type: error.name,
      code: error.code
    });
  }
};

export const getOrders = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;
    const skip = (page - 1) * limit;

    // Si admin, retourner toutes les commandes
    // Sinon, retourner seulement les commandes de l'utilisateur
    let query = {};
    if (!req.isAdmin) {
      query.userId = req.userId;
    }

    const orders = await Order.find(query)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();

    const total = await Order.countDocuments(query);

    return res.json({
      orders,
      pagination: {
        total,
        page,
        limit,
        pages: Math.ceil(total / limit)
      }
    });
  } catch (error) {
    console.error('Get Orders Error:', error);
    return res.status(500).json({ message: 'Server error' });
  }
};

export const getOrderById = async (req, res) => {
  try {
    const { id } = req.params;
    const order = await Order.findById(id);

    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }

    // Vérifier que l'utilisateur est propriétaire ou admin
    if (!req.isAdmin && order.userId.toString() !== req.userId.toString()) {
      return res.status(403).json({ message: 'Unauthorized' });
    }

    return res.json(order);
  } catch (error) {
    console.error('Get Order Error:', error);
    return res.status(500).json({ message: 'Server error' });
  }
};

export const updateOrderStatus = async (req, res) => {
  try {
    console.log('\n📦 UPDATE ORDER STATUS REQUEST');
    console.log('Order ID:', req.params.id);
    console.log('Updates:', JSON.stringify(req.body, null, 2));
    console.log('IsAdmin:', req.isAdmin);

    const { id } = req.params;
    const { orderStatus, paymentStatus } = req.body;

    // Trouver la commande d'abord
    const order = await Order.findById(id);
    if (!order) {
      console.error('❌ Order not found:', id);
      return res.status(404).json({ message: 'Order not found' });
    }

    // Vérifier que c'est un admin
    if (!req.isAdmin) {
      console.error('❌ Unauthorized - not an admin');
      return res.status(403).json({ message: 'Admin access required' });
    }

    // Mémoriser les anciens statuts pour détecter les changements
    const previousOrderStatus = order.orderStatus;
    const previousPaymentStatus = order.paymentStatus;

    // ✅ VALIDER LES TRANSITIONS DE STATUT
    if (orderStatus && !isValidTransition(order.orderStatus, orderStatus, ORDER_STATUS_TRANSITIONS)) {
      return res.status(400).json({
        message: `Transition invalide: ${order.orderStatus} → ${orderStatus}`,
        current: order.orderStatus,
        allowed: ORDER_STATUS_TRANSITIONS[order.orderStatus]
      });
    }

    if (paymentStatus && !isValidTransition(order.paymentStatus, paymentStatus, PAYMENT_STATUS_TRANSITIONS)) {
      return res.status(400).json({
        message: `Transition de paiement invalide: ${order.paymentStatus} → ${paymentStatus}`,
        current: order.paymentStatus,
        allowed: PAYMENT_STATUS_TRANSITIONS[order.paymentStatus]
      });
    }

    // Mettre à jour les statuts
    if (orderStatus) {
      console.log('Updating orderStatus from', order.orderStatus, 'to', orderStatus);
      order.orderStatus = orderStatus;
    }

    if (paymentStatus) {
      console.log('Updating paymentStatus from', order.paymentStatus, 'to', paymentStatus);
      order.paymentStatus = paymentStatus;
    }

    order.updatedAt = new Date();
    await order.save();

    console.log('✅ Order updated successfully');

    // 📋 LOG AUDIT
    await logAuditTrail({
      adminId: req.userId,
      adminEmail: req.userEmail,
      action: orderStatus ? 'order_status_update' : 'payment_status_update',
      entityType: 'order',
      entityId: id,
      previousValues: {
        orderStatus: previousOrderStatus,
        paymentStatus: previousPaymentStatus
      },
      newValues: {
        orderStatus: order.orderStatus,
        paymentStatus: order.paymentStatus
      },
      ipAddress: req.ip,
      userAgent: req.get('user-agent')
    });

    // 📧 Envoyer email uniquement si le statut commande a vraiment changé vers un état significatif
    const NOTIFIABLE_STATUSES = ['confirmed', 'shipped', 'delivered', 'cancelled'];
    const orderStatusChanged = orderStatus && orderStatus !== previousOrderStatus && NOTIFIABLE_STATUSES.includes(orderStatus);
    const paymentJustConfirmed = paymentStatus === 'completed' && previousPaymentStatus !== 'completed';

    if ((orderStatusChanged || paymentJustConfirmed) && order.customerEmail) {
      try {
        const emailData = {
          customerEmail: order.customerEmail,
          customerName: order.customerName,
          orderNumber: order.orderNumber,
          totalAmount: order.totalAmount,
          items: order.items,
          orderStatus: order.orderStatus,
          paymentStatus: order.paymentStatus
        };
        await sendOrderStatusUpdateEmail(emailData);
        console.log('✅ Email de notification envoyé au client:', order.customerEmail);
      } catch (emailError) {
        console.warn('⚠️ Erreur email:', emailError.message);
      }
    } else if (!order.customerEmail) {
      console.warn('⚠️ Pas d\'email client — notification non envoyée');
    }

    return res.json(order);
  } catch (error) {
    console.error('❌ Update Order Error:', error);

    await logAuditTrail({
      adminId: req.userId,
      adminEmail: req.userEmail,
      action: req.body.orderStatus ? 'order_status_update' : 'payment_status_update',
      entityType: 'order',
      entityId: req.params.id,
      status: 'failed',
      errorMessage: error.message,
      ipAddress: req.ip
    });

    return res.status(500).json({ message: 'Server error', error: error.message });
  }
};

export const cancelOrder = async (req, res) => {
  try {
    const { id } = req.params;

    const order = await Order.findById(id);
    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }

    // Vérifier que l'utilisateur est propriétaire ou admin
    if (!req.isAdmin && order.userId.toString() !== req.userId.toString()) {
      return res.status(403).json({ message: 'Unauthorized' });
    }

    // Ne pouvoir annuler que si pending ou confirmed
    if (!['pending', 'confirmed'].includes(order.orderStatus)) {
      return res.status(400).json({ 
        message: `Cannot cancel order with status: ${order.orderStatus}`,
        current: order.orderStatus,
        allowed: ['pending', 'confirmed']
      });
    }

    const previousOrderStatus = order.orderStatus;
    const previousPaymentStatus = order.paymentStatus;
    
    order.orderStatus = 'cancelled';
    order.updatedAt = new Date();
    await order.save();

    // 📋 LOG AUDIT - Admin or user cancellation
    if (req.isAdmin || order.userId.toString() === req.userId.toString()) {
      await logAuditTrail({
        adminId: req.userId || null,
        adminEmail: req.userEmail || order.customerEmail || 'unknown',
        action: 'order_status_update',
        entityType: 'order',
        entityId: id,
        previousValues: {
          orderStatus: previousOrderStatus,
          paymentStatus: previousPaymentStatus
        },
        newValues: {
          orderStatus: order.orderStatus,
          paymentStatus: order.paymentStatus
        },
        ipAddress: req.ip,
        userAgent: req.get('user-agent')
      });
    }

    // 📧 Envoyer un email de notification au client
    try {
      const emailData = {
        customerEmail: order.customerEmail,
        customerName: order.customerName,
        orderNumber: order.orderNumber,
        totalAmount: order.totalAmount,
        items: order.items,
        orderStatus: order.orderStatus,
        paymentStatus: order.paymentStatus
      };
      
      await sendOrderStatusUpdateEmail(emailData);
      console.log('✅ Email de notification d\'annulation envoyé au client');
    } catch (emailError) {
      console.warn('⚠️ Erreur lors de l\'envoi de l\'email d\'annulation:', emailError.message);
      // Ne pas bloquer la réponse si l'email échoue
    }

    return res.json(order);
  } catch (error) {
    console.error('Cancel Order Error:', error);
    
    // Log failed cancellation attempt
    await logAuditTrail({
      adminId: req.userId || null,
      adminEmail: req.userEmail || 'unknown',
      action: 'order_status_update',
      entityType: 'order',
      entityId: req.params.id,
      status: 'failed',
      errorMessage: error.message,
      ipAddress: req.ip
    });
    
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
};

// 📢 Notifier l'admin d'une nouvelle commande payée
export const notifyAdminNewOrder = async (req, res) => {
  try {
    // 🔒 Seul l'identifiant de commande est lu dans la requête : toutes les
    // données de l'email viennent de la base, pour empêcher l'envoi de
    // contenu arbitraire depuis l'adresse de la boutique.
    const { orderId } = req.body;

    if (!orderId || !mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({ message: 'orderId invalide' });
    }

    const order = await Order.findById(orderId);
    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }

    if (!req.isAdmin && order.userId.toString() !== req.userId.toString()) {
      return res.status(403).json({ message: 'Unauthorized' });
    }

    // Une seule notification par commande (évite le spam par rappels répétés).
    // Mise à jour atomique pour éviter les doubles envois simultanés.
    const claimed = await Order.findOneAndUpdate(
      { _id: order._id, adminNotifiedAt: null },
      { $set: { adminNotifiedAt: new Date() } },
      { new: true }
    );
    if (!claimed) {
      return res.json({ success: true, message: 'Already notified', alreadyNotified: true });
    }

    console.log(`📢 Notification nouvelle commande ${order.orderNumber}`);

    const emailData = {
      orderId: order._id.toString(),
      orderNumber: order.orderNumber,
      customerName: order.customerName,
      customerEmail: order.customerEmail,
      customerPhone: order.customerPhone,
      totalAmount: order.totalAmount,
      items: order.items || [],
      transactionId: order.transactionId,
      paymentMethod: order.paymentMethod
    };
    const customerEmail = order.customerEmail;

    let customerEmailSent = false;
    let adminEmailSent = false;

    try {
      await sendCustomerConfirmationEmail(emailData);
      console.log(`✅ Email de confirmation envoyé à ${customerEmail}`);
      customerEmailSent = true;
    } catch (err) {
      console.warn(`⚠️ Erreur lors de l'envoi de l'email au client: ${err.message}`);
    }

    try {
      await sendAdminNotificationEmail(emailData);
      console.log(`✅ Email d'admin envoyé à ${process.env.ADMIN_EMAIL}`);
      adminEmailSent = true;
    } catch (err) {
      console.warn(`⚠️ Erreur lors de l'envoi de l'email à l'admin: ${err.message}`);
    }

    return res.json({ 
      success: true,
      message: 'Admin notified',
      customerEmailSent,
      adminEmailSent
    });

  } catch (error) {
    console.error('Notify Admin Error:', error);
    return res.status(500).json({ 
      message: 'Failed to notify admin',
      error: error.message
    });
  }
};

// 💳 Client confirmer le paiement de sa propre commande (après PayTech)
export const confirmPayment = async (req, res) => {
  try {
    const { id } = req.params;
    const { transactionId } = req.body;
    const userId = req.userId;

    console.log('💳 ===== CONFIRM PAYMENT REQUEST =====');
    console.log('Order ID:', id);
    console.log('Transaction ID:', transactionId);
    console.log('User ID:', userId);

    // Validate inputs
    if (!id) {
      return res.status(400).json({ message: 'Order ID is required' });
    }

    if (!userId) {
      return res.status(401).json({ message: 'User not authenticated' });
    }

    // Trouver la commande
    const order = await Order.findById(id);
    if (!order) {
      console.log('❌ Order not found:', id);
      return res.status(404).json({ message: 'Order not found' });
    }

    console.log('✅ Order found');
    console.log('Current payment status:', order.paymentStatus);
    console.log('Current order status:', order.orderStatus);

    // Vérifier que l'utilisateur est propriétaire de la commande
    if (order.userId.toString() !== userId.toString()) {
      console.error('❌ Unauthorized - user is not the owner');
      return res.status(403).json({ message: 'You can only confirm your own orders' });
    }

    console.log('✅ User is owner of this order');

    // Enregistrer le transactionId et laisser les statuts en "pending" —
    // l'admin confirme manuellement depuis le tableau de bord.
    order.transactionId = transactionId || order.transactionId;
    order.updatedAt = new Date();

    console.log('💾 Saving transactionId, statuses remain pending');
    await order.save();
    console.log('✅ Order saved — paymentStatus:', order.paymentStatus, '/ orderStatus:', order.orderStatus);

    // 📋 LOG AUDIT
    await logAuditTrail({
      adminId: userId,
      adminEmail: order.customerEmail || 'unknown',
      action: 'payment_initiated',
      entityType: 'order',
      entityId: id,
      previousValues: { paymentStatus: order.paymentStatus, orderStatus: order.orderStatus },
      newValues:      { paymentStatus: order.paymentStatus, orderStatus: order.orderStatus, transactionId: order.transactionId },
      ipAddress: req.ip,
      userAgent: req.get('user-agent')
    });

    // 📧 Notifier l'admin qu'un paiement est en attente de validation
    try {
      const emailData = {
        orderNumber: order.orderNumber,
        customerName: order.customerName || 'Client',
        customerEmail: order.customerEmail,
        customerPhone: order.customerPhone || '',
        totalAmount: order.totalAmount || 0,
        items: order.items || [],
        transactionId: transactionId || order.transactionId,
        paymentMethod: order.paymentMethod || 'PayTech'
      };
      await sendAdminNotificationEmail(emailData);
      console.log('✅ Admin notification email sent');
    } catch (emailError) {
      console.warn('⚠️ Error sending admin email:', emailError.message);
    }

    return res.json({
      success: true,
      message: 'Commande reçue — en attente de validation par l\'administrateur',
      order: {
        _id: order._id,
        orderNumber: order.orderNumber,
        paymentStatus: order.paymentStatus,
        orderStatus: order.orderStatus,
        transactionId: order.transactionId,
        totalAmount: order.totalAmount
      }
    });

  } catch (error) {
    console.error('❌ ===== CONFIRM PAYMENT ERROR =====');
    console.error('Error Name:', error.name);
    console.error('Error Message:', error.message);
    console.error('Stack Trace:', error.stack);
    
    // Log failed payment confirmation attempt
    await logAuditTrail({
      adminId: req.userId || null,
      adminEmail: req.userEmail || 'unknown',
      action: 'payment_status_update',
      entityType: 'order',
      entityId: req.params.id,
      status: 'failed',
      errorMessage: error.message,
      ipAddress: req.ip
    });
    
    return res.status(500).json({ 
      message: 'Failed to confirm payment',
      error: error.message,
      details: error.toString()
    });
  }
};
