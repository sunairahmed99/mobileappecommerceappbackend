import Notification from '../Models/notificationModel.js';
import User from '../Models/userModel.js';
import { sendOrderConfirmationEmail } from '../config/mailer.js';
import { createSafeLogger } from './safeLogger.js';

const console = createSafeLogger('orderConfirmation');

export async function sendOrderConfirmation(order, user, paymentStatus = order.paymentStatus) {
    const { orderNumber, items, shippingAddress } = order;
    try {
        await Notification.create({
            user: order.user,
            category: 'order',
            title: 'Order Placed!',
            message: `Your order #${orderNumber} (${items.length} items) has been received and is being prepared.`,
            orderId: orderNumber,
            read: false,
        });
    } catch (notifErr) {
        console.error('Order notification creation error:', notifErr);
    }

    const recipientEmail = user?.email;
    let confirmationEmailSent = false;
    if (recipientEmail) {
        try {
            await sendOrderConfirmationEmail(recipientEmail, user.name || shippingAddress.fullName, {
                orderNumber,
                createdAt: order.createdAt,
                items,
                subtotal: order.subtotal,
                shippingFee: order.shippingFee,
                discount: order.discount,
                tax: order.tax,
                totalAmount: order.totalAmount,
                shippingAddress,
                paymentMethod: order.paymentMethod,
                paymentStatus,
                status: order.status,
            });
            confirmationEmailSent = true;
        } catch (mailErr) {
            console.error('Failed to send order confirmation email:', mailErr);
        }
    }

    return confirmationEmailSent;
}

export async function sendPaidOrderConfirmation(order) {
    try {
        const user = await User.findById(order.user);
        await sendOrderConfirmation(order, user, 'Paid');
    } catch (error) {
        console.error('Paid order confirmation failed:', error);
    }
}
