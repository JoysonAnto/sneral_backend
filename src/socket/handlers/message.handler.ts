import { Server as SocketIOServer } from 'socket.io';
import prisma from '../../config/database';
import logger from '../../utils/logger';
import { sendPushToToken } from '../../services/fcm.service';
import { verifyBookingCommunicationAccess } from '../../services/communication-auth.service';

export const setupMessageHandlers = (io: SocketIOServer) => {
    const emitToUser = (targetUserId: string, eventName: string, payload: any) => {
        ['/customer', '/partner', '/admin'].forEach((ns) => {
            io.of(ns).to(`user:${targetUserId}`).emit(eventName, payload);
        });
    };

    const handleSendMessage = async (
        socket: any,
        data: { recipientId?: string; message?: string; text?: string; bookingId?: string; conversationId?: string; tempId?: string }
    ) => {
        try {
            const bookingId = String(data?.bookingId || data?.conversationId || '').trim();
            const text = String(data?.message || data?.text || '').trim();
            if (!bookingId || !text) {
                return socket.emit('error', { message: 'bookingId and message text are required' });
            }

            const ctx = await verifyBookingCommunicationAccess({
                bookingId,
                actorUserId: socket.userId,
                actorRole: socket.role,
                requireActiveBooking: true,
            });

            const recipientId = ctx.peerUserId;
            const message = await prisma.message.create({
                data: {
                    sender_id: socket.userId,
                    receiver_id: recipientId,
                    content: text,
                    content_type: 'text',
                    booking_id: bookingId,
                },
                include: {
                    sender: {
                        select: {
                            id: true,
                            full_name: true,
                            role: true,
                            profile: { select: { avatar_url: true } },
                        },
                    },
                },
            });

            const canonicalPayload = {
                id: message.id,
                conversationId: bookingId,
                bookingId,
                text: message.content,
                contentType: message.content_type,
                isRead: false,
                createdAt: message.created_at,
                sender: {
                    id: socket.userId,
                    name: message.sender?.full_name || 'User',
                    role: message.sender?.role,
                    avatarUrl: message.sender?.profile?.avatar_url,
                },
            };

            const legacyPayload = {
                id: message.id,
                senderId: message.sender_id,
                senderName: message.sender?.full_name || 'User',
                senderRole: message.sender?.role,
                message: message.content,
                bookingId,
                createdAt: message.created_at,
            };

            emitToUser(recipientId, 'chat:message', canonicalPayload);
            emitToUser(recipientId, 'message:received', legacyPayload);

            socket.emit('message:sent', {
                id: message.id,
                tempId: data.tempId,
                createdAt: message.created_at,
            });

            // Push notification to recipient if registered
            try {
                const recipient = await prisma.user.findUnique({
                    where: { id: recipientId },
                    select: { fcm_token: true },
                });

                if (recipient?.fcm_token) {
                    const previewBody = text.startsWith('$$AUDIO:')
                        ? '🎤 Voice Message'
                        : text.startsWith('$$LOCATION:')
                        ? '📍 Shared Location'
                        : text;

                    await sendPushToToken(recipient.fcm_token, {
                        title: `💬 Message from ${message.sender?.full_name || 'User'}`,
                        body: previewBody,
                        data: {
                            type: 'chat',
                            bookingId,
                            conversationId: bookingId,
                            senderName: message.sender?.full_name || 'User',
                            screen: 'Chat',
                        },
                        priority: 'high',
                    });
                }
            } catch (fcmError) {
                logger.error('[FCM] Failed to send socket chat push notification:', fcmError);
            }

            logger.info(`Message sent from ${socket.userId} to ${recipientId} (booking ${bookingId})`);
        } catch (error: any) {
            logger.error('Error sending message:', error);
            socket.emit('error', { message: error?.message || 'Failed to send message' });
        }
    };

    ['/customer', '/partner', '/admin'].forEach((namespace) => {
        io.of(namespace).on('connection', (socket: any) => {
            socket.on('message:send', (data: any) => handleSendMessage(socket, data));

            // Mark unread messages read for a booking conversation (or single messageId) and notify sender
            socket.on('message:mark_read', async (payload: string | { messageId?: string; conversationId?: string; bookingId?: string }) => {
                try {
                    const messageId = typeof payload === 'string' ? payload : payload?.messageId;
                    let conversationId = typeof payload === 'object' ? String(payload?.conversationId || payload?.bookingId || '').trim() : '';

                    if (messageId && !conversationId) {
                        const msg = await prisma.message.findUnique({
                            where: { id: messageId },
                            select: { booking_id: true, sender_id: true, receiver_id: true },
                        });
                        if (!msg) return;
                        if (msg.receiver_id !== socket.userId && msg.sender_id !== socket.userId) return;
                        conversationId = msg.booking_id || '';
                    }

                    if (!conversationId) return;

                    const ctx = await verifyBookingCommunicationAccess({
                        bookingId: conversationId,
                        actorUserId: socket.userId,
                        actorRole: socket.role,
                        requireActiveBooking: false,
                    });

                    const readAt = new Date();
                    await prisma.message.updateMany({
                        where: {
                            booking_id: conversationId,
                            receiver_id: socket.userId,
                            is_read: false,
                            ...(messageId ? { id: messageId } : {}),
                        },
                        data: {
                            is_read: true,
                            read_at: readAt,
                        },
                    });

                    const receiptPayload = {
                        conversationId,
                        bookingId: conversationId,
                        messageId: messageId || null,
                        readBy: socket.userId,
                        readAt: readAt.toISOString(),
                    };

                    io.of(namespace).to(`booking_${conversationId}`).emit('message:read_confirmed', receiptPayload);
                    emitToUser(ctx.peerUserId, 'message:read_confirmed', receiptPayload);
                } catch (error) {
                    logger.error('Error marking message as read:', error);
                }
            });

            // Legacy typing compatibility scoped via optional conversationId
            socket.on('typing:start', (recipientId: string) => {
                emitToUser(recipientId, 'typing:indicator', {
                    userId: socket.userId,
                    typing: true,
                });
            });

            socket.on('typing:stop', (recipientId: string) => {
                emitToUser(recipientId, 'typing:indicator', {
                    userId: socket.userId,
                    typing: false,
                });
            });
        });
    });
};

// Helper function to send system message
export const sendSystemMessage = async (io: SocketIOServer, userId: string, message: string, bookingId?: string) => {
    const systemMessage = {
        id: `system-${Date.now()}`,
        senderId: 'system',
        senderName: 'System',
        senderRole: 'SYSTEM',
        message,
        bookingId,
        createdAt: new Date(),
    };

    io.of('/customer').to(`user:${userId}`).emit('message:received', systemMessage);
    io.of('/partner').to(`user:${userId}`).emit('message:received', systemMessage);
};
