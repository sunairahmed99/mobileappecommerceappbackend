import { ORDER_STATUSES, canUpdateOrderStatus } from '../services/orderStatus.js';
import { createSafeLogger } from '../services/safeLogger.js';
const console = createSafeLogger('orderController');
import Order from '../Models/orderModel.js';
import User from '../Models/userModel.js';
import { notifyCustomerAboutOrder, sendOrderConfirmation } from '../services/orderConfirmation.js';
import { nextOrderNumber } from '../services/orderNumber.js';
import { priceOrder, invalid } from '../services/orderPricing.js';
import Coupon from '../Models/couponModel.js';
import { isCardPaymentConfigured } from './paymentController.js';
import { createHash } from 'node:crypto';

const isUnpaidCard = (order) => order.paymentMethod === 'Credit / Debit Card (Stripe)' &&
    !['Paid', 'Refunded'].includes(order.paymentStatus);

// ── GET /api/orders/my-orders ───────────────────────────────────────
export const getMyOrders = async (req, res) => {
    try {
        const userId = req.user?.id;
        if (!userId) {
            return res.status(401).json({
                success: false,
                message: 'Login required to view your orders.',
            });
        }

        const history = await Order.find({ user: userId }).sort({ createdAt: -1 });
        const orders = history.filter((order) => !isUnpaidCard(order));
        const paymentAttempts = history.filter((order) => isUnpaidCard(order) && order.status !== 'Cancelled');

        return res.status(200).json({
            success: true,
            count: orders.length,
            orders,
            paymentAttempts,
        });
    } catch (error) {
        console.error('GetMyOrders error:', error);
        return res.status(500).json({ success: false, message: 'Server error fetching orders.' });
    }
};

// ── POST /api/orders ────────────────────────────────────────────────
export const createOrder = async (req, res) => {
    let reservedCoupon = null;
    let orderNumber;
    let saved = false;
    let checkoutOrderId;
    try {
        const userId = req.user?.id;
        if (!userId) {
            return res.status(401).json({
                success: false,
                message: 'Login is required to place an order. Please log in first.',
                requireLogin: true,
            });
        }

        const user = await User.findById(userId);
        if (!user) {
            return res.status(401).json({
                success: false,
                message: 'User account not found. Please log in again.',
                requireLogin: true,
            });
        }

        const { shippingAddress, paymentMethod, checkoutKey } = req.body;
        if (checkoutKey !== undefined) {
            if (typeof checkoutKey !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(checkoutKey)) {
                throw invalid('Invalid checkout key.');
            }
            // MongoDB's unique _id also protects concurrent requests on separate instances.
            checkoutOrderId = createHash('sha256').update(`${userId}:${checkoutKey}`).digest('hex').slice(0, 24);
            const existing = await Order.findOne({ _id: checkoutOrderId, user: userId });
            if (existing) return res.json({ success: true, order: existing });
        }
        const { items, subtotal, discount, couponCode, shippingFee, tax, totalAmount } = await priceOrder(req.body, userId);
        const card = paymentMethod === 'Credit / Debit Card (Stripe)';
        if (!['Cash on Delivery (COD)', 'Credit / Debit Card (Stripe)'].includes(paymentMethod)) throw invalid('Invalid payment method.');
        if (card && !isCardPaymentConfigured()) throw invalid('Card payments are currently unavailable. Please choose cash on delivery.', 503);

        if (!items || items.length === 0) {
            return res.status(400).json({ success: false, message: 'Order items cannot be empty.' });
        }
        if (!shippingAddress || ['fullName', 'phone', 'address', 'city'].some((field) => typeof shippingAddress[field] !== 'string' || !shippingAddress[field].trim() || shippingAddress[field].length > 500)) {
            return res.status(400).json({ success: false, message: 'Delivery address details are incomplete.' });
        }

        orderNumber = await nextOrderNumber();
        if (couponCode) {
            reservedCoupon = await Coupon.findOneAndUpdate({
                code: couponCode, isActive: true, 'usedBy.user': { $ne: user._id },
                $expr: { $or: [{ $eq: ['$usageLimit', null] }, { $lt: ['$usageCount', '$usageLimit'] }] },
            }, { $inc: { usageCount: 1 }, $push: { usedBy: { user: user._id, orderNumber, discountApplied: discount } } });
            if (!reservedCoupon) throw invalid('This coupon has already been redeemed or reached its limit.');
        }

        const newOrder = await Order.create({
            ...(checkoutOrderId ? { _id: checkoutOrderId } : {}),
            user: user._id,
            orderNumber,
            items,
            subtotal: Number(subtotal) || 0,
            discount: Number(discount) || 0,
            couponCode: couponCode ? String(couponCode).trim().toUpperCase() : null,
            shippingFee: Number(shippingFee) || 0,
            tax: Number(tax) || 0,
            totalAmount: Number(totalAmount) || 0,
            shippingAddress,
            paymentMethod: paymentMethod || 'Cash on Delivery (COD)',
            paymentStatus: 'Pending',
            status: 'Pending',
        });

        saved = true;
        if (card) return res.status(201).json({ success: true, order: newOrder });

        const confirmationEmailSent = await sendOrderConfirmation(newOrder, user);

        return res.status(201).json({
            success: true,
            message: confirmationEmailSent
                ? 'Order placed successfully! Order details have been emailed to your account address.'
                : 'Order placed successfully. The confirmation email could not be sent. Your order details are available in My Orders.',
            confirmationEmailSent,
            order: newOrder,
        });
    } catch (error) {
        if (reservedCoupon && !saved) {
            await Coupon.updateOne({ _id: reservedCoupon._id, 'usedBy.orderNumber': orderNumber }, {
                $inc: { usageCount: -1 }, $pull: { usedBy: { orderNumber } },
            });
        }
        if (checkoutOrderId && !saved && (error.code === 11000 || error.status === 400)) {
            const existing = await Order.findOne({ _id: checkoutOrderId, user: req.user.id });
            if (existing) return res.json({ success: true, order: existing });
        }
        console.error('CreateOrder error:', error);
        return res.status(error.status || 500).json({ success: false, message: error.status ? error.message : 'Server error placing order.' });
    }
};

// ── GET /api/orders/:id ─────────────────────────────────────────────
export const getOrderById = async (req, res) => {
    try {
        const order = await Order.findById(req.params.id);
        if (!order) {
            return res.status(404).json({ success: false, message: 'Order not found.' });
        }

        // Authorization check: User can view their own order, or Admin can view any order
        if (!req.user || (String(order.user) !== req.user.id && req.user.role !== 'admin')) {
            return res.status(403).json({ success: false, message: 'Access denied. You can only view your own orders.' });
        }

        return res.status(200).json({ success: true, order });
    } catch (error) {
        console.error('GetOrderById error:', error);
        return res.status(500).json({ success: false, message: 'Server error.' });
    }
};

// ── GET /api/orders/admin/all  (admin only) ──────────────────────────
export const getAllOrders = async (req, res) => {
    try {
        const history = await Order.find({}).sort({ createdAt: -1 });
        const orders = history.filter((order) => !isUnpaidCard(order));
        const totalRevenue = orders
            .filter((o) => o.status !== 'Cancelled')
            .reduce((sum, o) => sum + (o.totalAmount || 0), 0);

        return res.status(200).json({
            success: true,
            count: orders.length,
            totalRevenue,
            orders,
        });
    } catch (error) {
        console.error('GetAllOrders error:', error);
        return res.status(500).json({ success: false, message: 'Server error fetching all orders.' });
    }
};

// ── PATCH /api/orders/admin/:id/status  (admin only) ─────────────────
export const updateOrderStatus = async (req, res) => {
    try {
        const { status } = req.body;
        const VALID_STATUSES = ORDER_STATUSES;
        if (!status || !VALID_STATUSES.includes(status)) {
            return res.status(400).json({
                success: false,
                message: `Invalid status. Must be one of: ${VALID_STATUSES.join(', ')}.`,
            });
        }

        const order = await Order.findById(req.params.id);
        if (!order) {
            return res.status(404).json({ success: false, message: 'Order not found.' });
        }

        if (!canUpdateOrderStatus(order.status, status)) {
            return res.status(400).json({ success: false, message: 'Orders cannot be moved back to an earlier status.' });
        }
        if (isUnpaidCard(order)) {
            return res.status(400).json({ success: false, message: 'Confirm card payment before updating this order.' });
        }
        let updatedOrder = order;
        if (order.status !== status) {
            updatedOrder = await Order.findOneAndUpdate(
                { _id: order._id, status: order.status },
                { $set: { status } },
                { new: true, runValidators: true },
            );
            if (!updatedOrder) {
                return res.status(409).json({ success: false, message: 'Order status changed. Refresh and try again.' });
            }
            await notifyCustomerAboutOrder(
                updatedOrder, undefined, `Order ${status}`,
                `Your order #${updatedOrder.orderNumber} status has been updated to "${status}".`,
            );
        }

        return res.status(200).json({
            success: true,
            message: `Order status updated to "${status}".`,
            order: updatedOrder,
        });
    } catch (error) {
        console.error('UpdateOrderStatus error:', error);
        return res.status(500).json({ success: false, message: 'Server error updating order status.' });
    }
};

