import prisma from '../config/database';
import { getIO } from '../socket/socket.server';
import { sendPushToToken } from './fcm.service';

const namespaces = ['/customer', '/partner', '/admin'];

const formatPreviewText = (content: string, contentType: string): string => {
    if (!content) {
        if (contentType === 'voice' || contentType === 'audio') return '🎤 Voice Message';
        if (contentType === 'image') return '📷 Photo';
        if (contentType === 'location') return '📍 Shared Location';
        return 'New message';
    }
    if (content.startsWith('$$AUDIO:') || contentType === 'voice' || contentType === 'audio') return '🎤 Voice Message';
    if (content.startsWith('$$LOCATION:') || contentType === 'location') return '📍 Shared Location';
    if (content.startsWith('$$IMAGE:') || contentType === 'image') {
        if (content.startsWith('$$IMAGE:')) {
            try {
                const parsed = JSON.parse(content.substring(8));
                if (parsed?.proofType === 'DISPATCH_DELAY') {
                    const reason = parsed.delayReason || 'Dispatch delay update';
                    return `⏱️ Delay Proof: ${reason}`;
                }
                if (parsed?.caption) return `📷 ${parsed.caption}`;
            } catch {}
        }
        return '📷 Photo';
    }
    return content;
};

export class MessageService {
    async getConversations(userId: string) {
        // Group conversations by booking_id (or participant pair for legacy rows), ignoring legacy WebRTC signal rows
        const messages = await prisma.$queryRaw<any[]>`
      SELECT DISTINCT ON (conversation_key)
        conversation_key,
        booking_id,
        CASE
          WHEN sender_id = ${userId} THEN receiver_id
          ELSE sender_id
        END as participant_id,
        content as last_message,
        content_type as last_content_type,
        created_at as last_message_at,
        is_read
      FROM (
        SELECT
          COALESCE(
            booking_id,
            CASE
              WHEN sender_id < receiver_id THEN CONCAT(sender_id, '_', receiver_id)
              ELSE CONCAT(receiver_id, '_', sender_id)
            END
          ) as conversation_key,
          booking_id,
          sender_id,
          receiver_id,
          content,
          content_type,
          created_at,
          is_read
        FROM messages
        WHERE (sender_id = ${userId} OR receiver_id = ${userId})
          AND booking_id IS NOT NULL
          AND content NOT LIKE '$$WEBRTC:%'
        ORDER BY created_at DESC
      ) sub
      ORDER BY conversation_key, last_message_at DESC
    `;

        const conversations = await Promise.all(
            messages.map(async (msg) => {
                const participant = await prisma.user.findUnique({
                    where: { id: msg.participant_id },
                    include: { profile: true },
                });

                const unreadCount = await prisma.message.count({
                    where: {
                        ...(msg.booking_id ? { booking_id: msg.booking_id } : { sender_id: msg.participant_id }),
                        receiver_id: userId,
                        is_read: false,
                        NOT: { content: { startsWith: '$$WEBRTC:' } },
                    },
                });

                const bookingId = msg.booking_id || null;
                const cleanPreview = formatPreviewText(msg.last_message, msg.last_content_type || 'text');

                return {
                    id: bookingId || msg.participant_id,
                    bookingId,
                    participantId: msg.participant_id,
                    participantName: participant?.full_name || 'Unknown',
                    participantRole: participant?.role || 'CUSTOMER',
                    participant: {
                        id: msg.participant_id,
                        name: participant?.full_name || 'Unknown',
                        role: participant?.role || 'CUSTOMER',
                        avatarUrl: participant?.profile?.avatar_url || null,
                    },
                    lastMessage: cleanPreview,
                    unreadCount,
                    updatedAt: msg.last_message_at,
                };
            })
        );

        conversations.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
        return conversations;
    }

    async getConversationMessages(userId: string, participantId: string, filters: any) {
        const { page = 1, limit = 50 } = filters;
        const skip = (page - 1) * limit;

        const [messages, total] = await Promise.all([
            prisma.message.findMany({
                where: {
                    OR: [
                        { sender_id: userId, receiver_id: participantId },
                        { sender_id: participantId, receiver_id: userId },
                    ],
                    NOT: { content: { startsWith: '$$WEBRTC:' } },
                },
                skip,
                take: Number(limit),
                orderBy: { created_at: 'asc' },
            }),
            prisma.message.count({
                where: {
                    OR: [
                        { sender_id: userId, receiver_id: participantId },
                        { sender_id: participantId, receiver_id: userId },
                    ],
                    NOT: { content: { startsWith: '$$WEBRTC:' } },
                },
            }),
        ]);

        await prisma.message.updateMany({
            where: {
                sender_id: participantId,
                receiver_id: userId,
                is_read: false,
            },
            data: {
                is_read: true,
                read_at: new Date(),
            },
        });

        return {
            messages: await Promise.all(messages.map((m) => this.formatMessage(m))),
            pagination: {
                page: Number(page),
                limit: Number(limit),
                total,
            },
        };
    }

    async formatMessage(message: any) {
        const sender = await prisma.user.findUnique({
            where: { id: message.sender_id },
            include: { profile: true },
        });

        return {
            id: message.id,
            conversationId: message.booking_id || 'general',
            bookingId: message.booking_id || undefined,
            text: message.content,
            contentType: message.content_type,
            fileUrl: message.file_url,
            audio_url: message.content_type === 'voice' || message.content_type === 'audio' ? message.file_url : undefined,
            duration_seconds: message.duration_seconds || undefined,
            isRead: Boolean(message.is_read),
            readAt: message.read_at || undefined,
            createdAt: message.created_at,
            sender: {
                id: sender?.id || message.sender_id,
                name: sender?.full_name || 'Unknown',
                role: sender?.role,
                avatarUrl: sender?.profile?.avatar_url,
            },
        };
    }

    async sendMessage(
        senderId: string,
        recipientId: string,
        message: string,
        bookingId?: string,
        contentType: string = 'text',
        fileUrl?: string,
        durationSeconds?: number
    ) {
        const recipient = await prisma.user.findUnique({
            where: { id: recipientId },
        });

        if (!recipient) {
            throw new Error('Recipient not found');
        }

        const normalizedType = contentType || (fileUrl ? 'file' : 'text');
        const newMessage = await prisma.message.create({
            data: {
                sender_id: senderId,
                receiver_id: recipientId,
                content: message,
                content_type: normalizedType,
                file_url: fileUrl,
                duration_seconds: durationSeconds,
                ...(bookingId && { booking_id: bookingId }),
            },
        });

        const formattedMessage = await this.formatMessage(newMessage);

        // Emit directly to recipient's personal user room across namespaces (no self-echo)
        try {
            const io = getIO();
            namespaces.forEach((ns) => {
                io.of(ns).to(`user:${recipientId}`).emit('chat:message', formattedMessage);
            });
        } catch (error) {
            console.error('Socket emission failed in MessageService:', error);
        }

        // Send Firebase Push Notification (skip ephemeral WebRTC markers if any legacy caller sends one)
        if (!String(message || '').startsWith('$$WEBRTC:')) {
            try {
                if (recipient.fcm_token) {
                    const preview = formatPreviewText(message, normalizedType);
                    await sendPushToToken(recipient.fcm_token, {
                        title: `💬 Message from ${formattedMessage.sender.name}`,
                        body: preview,
                        data: {
                            type: 'chat',
                            bookingId: bookingId ?? '',
                            conversationId: bookingId ?? '',
                            senderName: formattedMessage.sender.name,
                            screen: 'Chat',
                        },
                        priority: 'high',
                    });
                }
            } catch (fcmError) {
                console.error('[FCM] Failed to send chat push notification:', fcmError);
            }
        }

        return formattedMessage;
    }

    async markConversationRead(bookingId: string, readerUserId: string, peerUserId?: string) {
        const readAt = new Date();
        const result = await prisma.message.updateMany({
            where: {
                booking_id: bookingId,
                receiver_id: readerUserId,
                is_read: false,
            },
            data: {
                is_read: true,
                read_at: readAt,
            },
        });

        if (result.count > 0) {
            try {
                const io = getIO();
                const receiptPayload = {
                    conversationId: bookingId,
                    bookingId,
                    readBy: readerUserId,
                    readAt: readAt.toISOString(),
                };
                namespaces.forEach((ns) => {
                    io.of(ns).to(`booking_${bookingId}`).emit('message:read_confirmed', receiptPayload);
                    if (peerUserId) {
                        io.of(ns).to(`user:${peerUserId}`).emit('message:read_confirmed', receiptPayload);
                    }
                });
            } catch (error) {
                // Socket optional in tests
            }
        }

        return { updatedCount: result.count, readAt };
    }

    async getConversationHistory(bookingId: string) {
        const messages = await prisma.message.findMany({
            where: {
                booking_id: bookingId,
                NOT: { content: { startsWith: '$$WEBRTC:' } },
            },
            orderBy: { created_at: 'desc' },
            take: 100,
        });

        const formattedMessages = await Promise.all(messages.map((m) => this.formatMessage(m)));
        return formattedMessages.reverse();
    }
}
