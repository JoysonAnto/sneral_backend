import crypto from 'crypto';
import { Server as SocketIOServer } from 'socket.io';
import prisma from '../../config/database';
import logger from '../../utils/logger';
import { verifyBookingCommunicationAccess } from '../../services/communication-auth.service';
import { fcmService } from '../../services/fcm.service';

interface ActiveCallSession {
    callId: string;
    conversationId: string;
    callerId: string;
    callerName: string;
    calleeId: string;
    callType: 'audio' | 'video';
    status: 'ringing' | 'connected';
    createdAt: number;
    timeout?: NodeJS.Timeout;
}

const CALL_RING_TIMEOUT_MS = 35000;
const CALL_STALE_TTL_MS = 2 * 60 * 60 * 1000;
const activeCallsByConversation = new Map<string, ActiveCallSession>();
const activeCallByUser = new Map<string, string>(); // userId -> conversationId

const clearCallSession = (conversationId: string) => {
    const existing = activeCallsByConversation.get(conversationId);
    if (!existing) return;
    if (existing.timeout) {
        clearTimeout(existing.timeout);
    }
    activeCallsByConversation.delete(conversationId);
    if (activeCallByUser.get(existing.callerId) === conversationId) {
        activeCallByUser.delete(existing.callerId);
    }
    if (activeCallByUser.get(existing.calleeId) === conversationId) {
        activeCallByUser.delete(existing.calleeId);
    }
};

export const setupChatHandlers = (io: SocketIOServer) => {
    const namespaces = ['/customer', '/partner', '/admin'];

    const emitToUser = (targetUserId: string, eventName: string, payload: any) => {
        namespaces.forEach((ns) => {
            io.of(ns).to(`user:${targetUserId}`).emit(eventName, payload);
        });
    };

    const resolveConversationId = (data: any): string =>
        String(data?.conversationId || data?.bookingId || '').trim();

    namespaces.forEach((namespace) => {
        const nsp = io.of(namespace);

        nsp.on('connection', (socket: any) => {
            const userId: string = socket.userId;
            const userRole: string = socket.role;

            // Join a booking conversation room (read allowed even for completed history)
            socket.on('chat:join', async (data: { conversationId?: string; bookingId?: string }) => {
                try {
                    const conversationId = resolveConversationId(data);
                    await verifyBookingCommunicationAccess({
                        bookingId: conversationId,
                        actorUserId: userId,
                        actorRole: userRole,
                        requireActiveBooking: false,
                    });

                    const roomName = `booking_${conversationId}`;
                    socket.join(roomName);
                    logger.info(`User ${userId} joined room ${roomName}`);
                } catch (error: any) {
                    logger.warn(`chat:join rejected for ${userId}: ${error?.message}`);
                    socket.emit('error', { message: error?.message || 'Failed to join chat room' });
                }
            });

            socket.on('chat:leave', (data: { conversationId?: string; bookingId?: string }) => {
                const conversationId = resolveConversationId(data);
                if (!conversationId) return;
                const roomName = `booking_${conversationId}`;
                socket.leave(roomName);
                logger.info(`User ${userId} left room ${roomName}`);
            });

            // Typing indicators strictly scoped to booking participants & active bookings
            socket.on('chat:typing', async (data: { conversationId?: string; bookingId?: string; isTyping: boolean }) => {
                try {
                    const conversationId = resolveConversationId(data);
                    const ctx = await verifyBookingCommunicationAccess({
                        bookingId: conversationId,
                        actorUserId: userId,
                        actorRole: userRole,
                        requireActiveBooking: true,
                    });

                    const payload = {
                        conversationId,
                        isTyping: Boolean(data?.isTyping),
                        userId,
                    };
                    const roomName = `booking_${conversationId}`;
                    socket.to(roomName).emit('chat:typing', payload);
                    emitToUser(ctx.peerUserId, 'chat:typing', payload);
                } catch (error: any) {
                    logger.warn(`chat:typing ignored for ${userId}: ${error?.message}`);
                }
            });

            // Start VoIP call scoped to an active booking
            socket.on('call:initiate', async (data: { recipientId?: string; conversationId?: string; bookingId?: string; type?: 'audio' | 'video' }) => {
                try {
                    const conversationId = resolveConversationId(data);
                    const callType: 'audio' | 'video' = data?.type === 'video' ? 'video' : 'audio';
                    const ctx = await verifyBookingCommunicationAccess({
                        bookingId: conversationId,
                        actorUserId: userId,
                        actorRole: userRole,
                        requireActiveBooking: true,
                    });

                    const peerUserId = ctx.peerUserId;

                    // Reject if callee is actively engaged in a non-stale call on another booking
                    const calleeBusyConv = activeCallByUser.get(peerUserId);
                    if (calleeBusyConv && calleeBusyConv !== conversationId) {
                        const existingSession = activeCallsByConversation.get(calleeBusyConv);
                        const isStale = !existingSession || (Date.now() - existingSession.createdAt > CALL_STALE_TTL_MS);
                        if (isStale) {
                            clearCallSession(calleeBusyConv);
                            activeCallByUser.delete(peerUserId);
                        } else {
                            socket.emit('call:response', {
                                responderId: peerUserId,
                                conversationId,
                                response: 'busy',
                            });
                            return;
                        }
                    }

                    clearCallSession(conversationId);

                    const caller = await prisma.user.findUnique({
                        where: { id: userId },
                        select: { full_name: true },
                    });
                    const callerName = caller?.full_name || 'Snearal User';
                    const callId = crypto.randomUUID();

                    const timeout = setTimeout(async () => {
                        const current = activeCallsByConversation.get(conversationId);
                        if (!current || current.callId !== callId || current.status !== 'ringing') {
                            return;
                        }
                        clearCallSession(conversationId);
                        emitToUser(callerIdCopy, 'call:response', {
                            responderId: peerUserId,
                            conversationId,
                            callId,
                            response: 'no-answer',
                        });
                        emitToUser(peerUserId, 'call:ended', {
                            conversationId,
                            callId,
                            reason: 'no-answer',
                        });
                        fcmService.sendCallCancelledPush(peerUserId, {
                            callId,
                            conversationId,
                            reason: 'no-answer',
                        }).catch(() => {});
                        fcmService.sendMissedCallPush(peerUserId, {
                            callerId: callerIdCopy,
                            callerName,
                            conversationId,
                            callType,
                        }).catch(() => {});
                    }, CALL_RING_TIMEOUT_MS);

                    if (typeof timeout.unref === 'function') {
                        timeout.unref();
                    }

                    const callerIdCopy = userId;
                    activeCallsByConversation.set(conversationId, {
                        callId,
                        conversationId,
                        callerId: userId,
                        callerName,
                        calleeId: peerUserId,
                        callType,
                        status: 'ringing',
                        createdAt: Date.now(),
                        timeout,
                    });
                    activeCallByUser.set(userId, conversationId);
                    activeCallByUser.set(peerUserId, conversationId);

                    const incomingPayload = {
                        callId,
                        callerId: userId,
                        callerName,
                        conversationId,
                        bookingId: conversationId,
                        type: callType,
                    };

                    emitToUser(peerUserId, 'call:incoming', incomingPayload);

                    // Trigger high-priority background/killed-app VoIP wake push
                    fcmService.sendIncomingCallPush(peerUserId, {
                        callId,
                        callerId: userId,
                        callerName,
                        conversationId,
                        callType,
                    }).catch((err) => {
                        logger.warn(`Incoming call FCM push failed for ${peerUserId}:`, err);
                    });

                    logger.info(`Call initiated (${callId}) from ${userId} to ${peerUserId} on booking ${conversationId}`);
                } catch (error: any) {
                    logger.warn(`call:initiate rejected for ${userId}: ${error?.message}`);
                    socket.emit('call:ended', {
                        conversationId: resolveConversationId(data),
                        reason: error?.message || 'Call not permitted',
                    });
                    socket.emit('error', { message: error?.message || 'Unable to initiate call' });
                }
            });

            // Accept / Reject / Busy response
            socket.on('call:respond', async (data: { callerId?: string; conversationId?: string; bookingId?: string; response: 'accept' | 'reject' | 'busy' | 'no-answer' }) => {
                try {
                    const conversationId = resolveConversationId(data);
                    const ctx = await verifyBookingCommunicationAccess({
                        bookingId: conversationId,
                        actorUserId: userId,
                        actorRole: userRole,
                        requireActiveBooking: true,
                    });

                    const session = activeCallsByConversation.get(conversationId);
                    const targetPeerId = session?.callerId || ctx.peerUserId;

                    if (session?.timeout) {
                        clearTimeout(session.timeout);
                        session.timeout = undefined;
                    }

                    if (data.response === 'accept') {
                        if (session) {
                            session.status = 'connected';
                        }
                    } else {
                        clearCallSession(conversationId);
                    }

                    emitToUser(targetPeerId, 'call:response', {
                        responderId: userId,
                        conversationId,
                        callId: session?.callId,
                        response: data.response,
                    });
                } catch (error: any) {
                    logger.warn(`call:respond rejected for ${userId}: ${error?.message}`);
                    socket.emit('error', { message: error?.message || 'Unable to respond to call' });
                }
            });

            // WebRTC SDP Offer / Answer / ICE relay
            socket.on('call:signal', async (data: { targetId?: string; conversationId?: string; bookingId?: string; signal: any }) => {
                try {
                    const conversationId = resolveConversationId(data);
                    const ctx = await verifyBookingCommunicationAccess({
                        bookingId: conversationId,
                        actorUserId: userId,
                        actorRole: userRole,
                        requireActiveBooking: true,
                    });

                    emitToUser(ctx.peerUserId, 'call:signal', {
                        senderId: userId,
                        conversationId,
                        signal: data.signal,
                    });
                } catch (error: any) {
                    logger.warn(`call:signal rejected for ${userId}: ${error?.message}`);
                }
            });

            // Hang up call & dismiss any ringing notification
            socket.on('call:ended', async (data: { targetId?: string; conversationId?: string; bookingId?: string }) => {
                try {
                    const conversationId = resolveConversationId(data);
                    const ctx = await verifyBookingCommunicationAccess({
                        bookingId: conversationId,
                        actorUserId: userId,
                        actorRole: userRole,
                        requireActiveBooking: false,
                    });

                    const session = activeCallsByConversation.get(conversationId);
                    const wasRingingByCaller =
                        session && session.status === 'ringing' && session.callerId === userId;

                    clearCallSession(conversationId);

                    emitToUser(ctx.peerUserId, 'call:ended', {
                        conversationId,
                        callId: session?.callId,
                        endedBy: userId,
                    });

                    if (wasRingingByCaller && session) {
                        fcmService.sendCallCancelledPush(ctx.peerUserId, {
                            callId: session.callId,
                            conversationId,
                            reason: 'cancelled',
                        }).catch(() => {});
                        fcmService.sendMissedCallPush(ctx.peerUserId, {
                            callerId: userId,
                            callerName: session.callerName,
                            conversationId,
                            callType: session.callType,
                        }).catch(() => {});
                    }
                } catch (error: any) {
                    logger.warn(`call:ended warning for ${userId}: ${error?.message}`);
                }
            });

            // Clean up ringing sessions if caller disconnects or release stale connected sessions after grace window
            socket.on('disconnect', () => {
                const activeConvId = activeCallByUser.get(userId);
                if (!activeConvId) return;
                const session = activeCallsByConversation.get(activeConvId);
                if (!session) {
                    activeCallByUser.delete(userId);
                    return;
                }
                if (session.status === 'ringing' && session.callerId === userId) {
                    setTimeout(() => {
                        const stillRinging = activeCallsByConversation.get(activeConvId);
                        if (stillRinging && stillRinging.callId === session.callId && stillRinging.status === 'ringing') {
                            clearCallSession(activeConvId);
                        }
                    }, 5000);
                }
            });
        });
    });
};
