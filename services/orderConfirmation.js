import Notification from '../Models/notificationModel.js';
import User from '../Models/userModel.js';
import { sendOrderConfirmationEmail } from '../config/mailer.js';
import { createSafeLogger } from './safeLogger.js';
import { sendPushNotification } from '../Controllers/notificationController.js';

const console = createSafeLogger('orderConfirmation');

export async function notifyCustomerAboutOrder(order, user, title, message) {
    if (!order.user) return;
    const { orderNumber } = order;
    try {
        await Notification.create({
            user: order.user,
            category: 'order',
            title,
            message,
            orderId: orderNumber,
            read: false,
        });
    } catch (notifErr) {
        console.error('Order notification creation error:', notifErr);
    }

    try {
        const customer = user === undefined ? await User.findById(order.user).select('pushToken') : user;
        if (customer?.pushToken) {
            await sendPushNotification([customer.pushToken], title, message, {
                type: 'order', orderId: orderNumber, screen: '/profile',
            });
        }
    } catch (error) {
        console.error('Order push notification failed:', error);
    }
}

export async function sendOrderConfirmation(order, user, paymentStatus = order.paymentStatus) {
    const { orderNumber, items, shippingAddress } = order;
    const notification = notifyCustomerAboutOrder(
        order, user, 'Order Confirmed',
        `Your order #${orderNumber} (${items.length} items) has been received.`,
    );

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

    await notification;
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
