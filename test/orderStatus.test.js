import { jest, test, expect, afterEach } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import Order from '../Models/orderModel.js';
import User from '../Models/userModel.js';
import Notification from '../Models/notificationModel.js';
import { updateOrderStatus } from '../Controllers/orderController.js';
import { ORDER_STATUSES } from '../services/orderStatus.js';
import { sendOrderConfirmation } from '../services/orderConfirmation.js';

const app = express();
app.use(express.json());
app.patch('/status', updateOrderStatus);
afterEach(() => jest.restoreAllMocks());

test('order confirmation saves an alert and requests a push for the customer', async () => {
    const alert = jest.spyOn(Notification, 'create').mockResolvedValue({});
    const push = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true, json: async () => ({ data: [{ status: 'ok' }] }),
    });
    await sendOrderConfirmation(
        { user: 'customer-id', orderNumber: 'ORD-123', items: [{}], paymentStatus: 'Pending' },
        { pushToken: 'ExpoPushToken[customer-device]' },
    );
    expect(alert).toHaveBeenCalledWith(expect.objectContaining({
        user: 'customer-id', category: 'order', title: 'Order Confirmed', orderId: 'ORD-123',
    }));
    expect(JSON.parse(push.mock.calls[0][1].body)).toEqual([expect.objectContaining({
        to: 'ExpoPushToken[customer-device]', title: 'Order Confirmed',
    })]);
});

test('new orders default to Pending, with exactly four supported statuses', () => {
    expect(new Order().status).toBe('Pending');
    expect(Order.schema.path('status').enumValues).toEqual(['Pending', 'Processing', 'Delivered', 'Cancelled']);
});

test('legacy In Transit orders are returned as Processing', () => {
    const legacy = Order.hydrate({ status: 'In Transit' });
    expect(legacy.toJSON().status).toBe('Processing');
});

test.each(ORDER_STATUSES)('admin can set an order to %s', async (status) => {
    const order = { status: 'Pending', paymentMethod: 'Cash on Delivery (COD)', save: jest.fn() };
    jest.spyOn(Order, 'findById').mockResolvedValue(order);
    const update = jest.spyOn(Order, 'findOneAndUpdate').mockResolvedValue({ ...order, status });
    const response = await request(app).patch('/status').send({ status });
    expect(response.status).toBe(200);
    expect(response.body.order.status).toBe(status);
    expect(update).toHaveBeenCalledTimes(status === 'Pending' ? 0 : 1);
});

test.each(['In Transit', 'Shipped', 'Invalid'])('rejects unsupported status %s', async (status) => {
    const lookup = jest.spyOn(Order, 'findById');
    expect((await request(app).patch('/status').send({ status })).status).toBe(400);
    expect(lookup).not.toHaveBeenCalled();
});

test('unpaid card orders cannot be marked Delivered', async () => {
    const order = { status: 'Processing', paymentMethod: 'Credit / Debit Card (Stripe)', paymentStatus: 'Pending', save: jest.fn() };
    jest.spyOn(Order, 'findById').mockResolvedValue(order);
    expect((await request(app).patch('/status').send({ status: 'Delivered' })).status).toBe(400);
    expect(order.save).not.toHaveBeenCalled();
});

test.each([
    ['Processing', 'Pending'],
    ['Delivered', 'Pending'],
    ['Delivered', 'Processing'],
    ['Cancelled', 'Pending'],
    ['Cancelled', 'Processing'],
    ['Cancelled', 'Delivered'],
    ['In Transit', 'Pending'],
])('rejects backward transition from %s to %s', async (current, status) => {
    const order = { status: current, save: jest.fn() };
    jest.spyOn(Order, 'findById').mockResolvedValue(order);
    expect((await request(app).patch('/status').send({ status })).status).toBe(400);
    expect(order.status).toBe(current);
    expect(order.save).not.toHaveBeenCalled();
});

test.each([
    ['Processing', 'Delivered'],
    ['Processing', 'Cancelled'],
    ['Delivered', 'Cancelled'],
])('allows forward transition from %s to %s', async (current, status) => {
    const order = { status: current, paymentMethod: 'Cash on Delivery (COD)', save: jest.fn() };
    jest.spyOn(Order, 'findById').mockResolvedValue(order);
    const update = jest.spyOn(Order, 'findOneAndUpdate').mockResolvedValue({ ...order, status });
    expect((await request(app).patch('/status').send({ status })).status).toBe(200);
    expect(update).toHaveBeenCalledTimes(1);
});

test('pushes an actual status change to the customer once and keeps the Profile alert', async () => {
    const order = { _id: 'order-id', user: 'customer-id', orderNumber: 'ORD-123', status: 'Pending' };
    const updated = { ...order, status: 'Processing' };
    jest.spyOn(Order, 'findById').mockResolvedValueOnce(order).mockResolvedValueOnce(updated);
    const update = jest.spyOn(Order, 'findOneAndUpdate').mockResolvedValue(updated);
    const lookup = jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockResolvedValue({ pushToken: 'ExpoPushToken[customer-device]' }),
    });
    const alert = jest.spyOn(Notification, 'create').mockResolvedValue({});
    const push = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true, json: async () => ({ data: [{ status: 'ok' }] }),
    });

    expect((await request(app).patch('/status').send({ status: 'Processing' })).status).toBe(200);
    expect((await request(app).patch('/status').send({ status: 'Processing' })).status).toBe(200);
    expect(update).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith('customer-id');
    expect(alert).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledTimes(1);
    expect(JSON.parse(push.mock.calls[0][1].body)).toEqual([expect.objectContaining({
        to: 'ExpoPushToken[customer-device]', title: 'Order Processing',
        data: { type: 'order', orderId: 'ORD-123', screen: '/profile' },
    })]);
});
