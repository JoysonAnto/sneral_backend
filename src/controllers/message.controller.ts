import fs from 'fs';
import { Request, Response, NextFunction } from 'express';
import { MessageService } from '../services/message.service';
import { successResponse } from '../utils/response';
import { verifyBookingCommunicationAccess } from '../services/communication-auth.service';
import { BadRequestError } from '../utils/errors';
import cloudinaryService from '../services/cloudinary.service';
import { getIO } from '../socket/socket.server';
import { NotificationService } from '../services/notification.service';

export class MessageController {
    private messageService: MessageService;

    constructor() {
        this.messageService = new MessageService();
    }

    getConversations = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const conversations = await this.messageService.getConversations(req.user!.userId);
            return res.json(successResponse(conversations, 'Conversations retrieved successfully'));
        } catch (error) {
            return next(error);
        }
    };

    getConversationMessages = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const result = await this.messageService.getConversationMessages(
                req.user!.userId,
                req.params.id,
                req.query
            );
            return res.json(
                successResponse(
                    result.messages,
                    'Messages retrieved successfully',
                    result.pagination
                )
            );
        } catch (error) {
            return next(error);
        }
    };

    // [GET] /api/v1/messages/conversations/:id
    getConversationHistory = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const bookingId = req.params.id;
            const userId = req.user!.userId;
            const userRole = req.user!.role;

            const ctx = await verifyBookingCommunicationAccess({
                bookingId,
                actorUserId: userId,
                actorRole: userRole,
                requireActiveBooking: false,
            });

            await this.messageService.markConversationRead(bookingId, userId, ctx.peerUserId);
            const messages = await this.messageService.getConversationHistory(bookingId);
            return res.json(successResponse(messages, 'History retrieved successfully'));
        } catch (error) {
            return next(error);
        }
    };

    // [POST] /api/v1/messages/conversations/:id/read
    markConversationRead = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const bookingId = req.params.id;
            const userId = req.user!.userId;
            const userRole = req.user!.role;

            const ctx = await verifyBookingCommunicationAccess({
                bookingId,
                actorUserId: userId,
                actorRole: userRole,
                requireActiveBooking: false,
            });

            const result = await this.messageService.markConversationRead(bookingId, userId, ctx.peerUserId);
            return res.json(successResponse(result, 'Conversation marked as read'));
        } catch (error) {
            return next(error);
        }
    };

    // [POST] /api/v1/messages/conversations/:id/messages
    sendSpecMessage = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const {
                text,
                bookingId,
                contentType,
                content_type,
                fileUrl,
                file_url,
                audioUrl,
                audio_url,
                durationSeconds,
                duration_seconds,
                location,
                caption,
                proofType,
                proof_type,
                delayReason,
                delay_reason,
                delayEtaMinutes,
                delay_eta_minutes,
            } = req.body;

            const conversationId = bookingId || req.params.id;
            const userId = req.user!.userId;
            const userRole = req.user!.role;

            const ctx = await verifyBookingCommunicationAccess({
                bookingId: conversationId,
                actorUserId: userId,
                actorRole: userRole,
                requireActiveBooking: true,
            });

            const resolvedFileUrl = fileUrl || file_url || audioUrl || audio_url || undefined;
            const resolvedDuration = durationSeconds ?? duration_seconds ?? undefined;
            const resolvedProofType = proofType || proof_type || undefined;
            const resolvedDelayReason = delayReason || delay_reason || undefined;
            const parsedEta = delayEtaMinutes ?? delay_eta_minutes;
            const resolvedDelayEta =
                parsedEta !== undefined && parsedEta !== null && String(parsedEta).trim() !== ''
                    ? Number(parsedEta)
                    : undefined;
            const resolvedCaption = caption ? String(caption).trim() : undefined;
            const resolvedContentType =
                contentType ||
                content_type ||
                (location ? 'location' : resolvedFileUrl && (audioUrl || audio_url) ? 'voice' : resolvedFileUrl ? 'image' : 'text');

            let resolvedText = String(text || '').trim();
            if (!resolvedText && location) {
                resolvedText = `$$LOCATION:${JSON.stringify(location)}`;
            } else if (!resolvedText && resolvedFileUrl) {
                if (resolvedContentType === 'voice' || resolvedContentType === 'audio') {
                    resolvedText = `$$AUDIO:${JSON.stringify({ audioUrl: resolvedFileUrl, duration: resolvedDuration })}`;
                } else if (resolvedContentType === 'image') {
                    resolvedText = `$$IMAGE:${JSON.stringify({
                        imageUrl: resolvedFileUrl,
                        ...(resolvedCaption ? { caption: resolvedCaption } : {}),
                        ...(resolvedProofType ? { proofType: resolvedProofType } : {}),
                        ...(resolvedDelayReason ? { delayReason: resolvedDelayReason } : {}),
                        ...(resolvedDelayEta !== undefined && !Number.isNaN(resolvedDelayEta) ? { delayEtaMinutes: resolvedDelayEta } : {}),
                    })}`;
                } else {
                    resolvedText = 'Sent an attachment';
                }
            }

            if (!resolvedText) {
                throw new BadRequestError('Message text or attachment is required');
            }

            const message = await this.messageService.sendMessage(
                userId,
                ctx.peerUserId,
                resolvedText,
                conversationId,
                resolvedContentType,
                resolvedFileUrl,
                resolvedDuration !== undefined ? Number(resolvedDuration) : undefined
            );

            if (resolvedProofType === 'DISPATCH_DELAY') {
                await this.emitDispatchDelayProofEvents({
                    bookingId: conversationId,
                    customerUserId: ctx.peerUserId,
                    bookingNumber: ctx.booking?.booking_number,
                    imageUrl: resolvedFileUrl,
                    caption: resolvedCaption,
                    delayReason: resolvedDelayReason,
                    delayEtaMinutes: resolvedDelayEta,
                });
            }

            return res.status(201).json(successResponse(message, 'Message sent successfully'));
        } catch (error) {
            return next(error);
        }
    };

    // Legacy send endpoint restricted strictly to active booking participants
    sendMessage = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const bookingId = req.body.bookingId || req.body.booking_id;
            if (!bookingId) {
                throw new BadRequestError('bookingId is required to message a user');
            }

            const ctx = await verifyBookingCommunicationAccess({
                bookingId,
                actorUserId: req.user!.userId,
                actorRole: req.user!.role,
                requireActiveBooking: true,
            });

            const message = await this.messageService.sendMessage(
                req.user!.userId,
                ctx.peerUserId,
                req.body.message,
                bookingId
            );
            return res.status(201).json(successResponse(message, 'Message sent successfully'));
        } catch (error) {
            return next(error);
        }
    };

    private async emitDispatchDelayProofEvents(params: {
        bookingId: string;
        customerUserId: string;
        bookingNumber?: string;
        imageUrl?: string;
        caption?: string;
        delayReason?: string;
        delayEtaMinutes?: number;
    }) {
        try {
            const payload = {
                bookingId: params.bookingId,
                bookingNumber: params.bookingNumber,
                imageUrl: params.imageUrl || null,
                caption: params.caption || null,
                delayReason: params.delayReason || 'Transit delay',
                delayEtaMinutes:
                    typeof params.delayEtaMinutes === 'number' && !Number.isNaN(params.delayEtaMinutes)
                        ? params.delayEtaMinutes
                        : null,
                reportedAt: new Date().toISOString(),
            };
            try {
                const io = getIO();
                io.of('/customer').to(params.customerUserId).emit('booking:dispatch_delay_reported', payload);
                io.of('/customer').to(`booking:${params.bookingId}`).emit('booking:dispatch_delay_reported', payload);
                io.of('/customer').to(`user:${params.customerUserId}`).emit('booking:dispatch_delay_reported', payload);
            } catch {}

            const etaText = payload.delayEtaMinutes ? ` (est. +${payload.delayEtaMinutes} min)` : '';
            const detailText = payload.caption ? ` — ${payload.caption}` : '';
            await new NotificationService().createNotification(
                params.customerUserId,
                'GENERAL',
                'Partner Shared Dispatch Delay Proof',
                `Order ${params.bookingNumber ? `#${params.bookingNumber}` : ''}: ${payload.delayReason}${etaText}${detailText}`.trim(),
                {
                    bookingId: params.bookingId,
                    type: 'DISPATCH_DELAY_PROOF',
                    delayReason: payload.delayReason,
                    delayEtaMinutes: payload.delayEtaMinutes,
                    imageUrl: payload.imageUrl,
                }
            );
        } catch (err) {
            console.warn('Failed to emit dispatch delay proof event:', err);
        }
    }

    // [POST] /api/v1/messages/upload
    uploadAttachment = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const {
                bookingId,
                type,
                caption,
                proofType,
                proof_type,
                delayReason,
                delay_reason,
                delayEtaMinutes,
                delay_eta_minutes,
            } = req.body;
            const file = req.file;

            if (!bookingId) {
                throw new BadRequestError('bookingId is required for chat uploads');
            }
            if (!file) {
                return res.status(400).json({ message: 'No file uploaded' });
            }

            const ctx = await verifyBookingCommunicationAccess({
                bookingId,
                actorUserId: req.user!.userId,
                actorRole: req.user!.role,
                requireActiveBooking: true,
            });

            const resolvedType = type || (file.mimetype?.startsWith('image/') ? 'image' : 'file');

            // Resolve durable public URL: Cloudinary first when configured for images, else /uploads/chat/<filename> (never expose local OS file.path)
            let fileUrl = (file as any).secure_url || (file.filename ? `/uploads/chat/${file.filename}` : '');
            if (
                !((file as any).secure_url) &&
                resolvedType === 'image' &&
                process.env.CLOUDINARY_CLOUD_NAME &&
                process.env.CLOUDINARY_API_KEY &&
                process.env.CLOUDINARY_API_SECRET
            ) {
                try {
                    const buffer = (file as any).buffer || (file.path ? await fs.promises.readFile(file.path) : null);
                    if (buffer) {
                        const uploaded = await cloudinaryService.uploadImage(buffer, 'snearal/chat');
                        if (uploaded?.secureUrl) {
                            fileUrl = uploaded.secureUrl;
                            if (file.path) {
                                fs.promises.unlink(file.path).catch(() => {});
                            }
                        }
                    }
                } catch (cloudErr) {
                    console.warn('[CHAT_UPLOAD] Cloudinary fallback to local static upload:', cloudErr);
                }
            }

            if (!fileUrl) {
                throw new BadRequestError('Could not determine uploaded file URL');
            }

            const resolvedProofType = proofType || proof_type || undefined;
            const resolvedDelayReason = delayReason || delay_reason || undefined;
            const parsedEta = delayEtaMinutes ?? delay_eta_minutes;
            const resolvedDelayEta =
                parsedEta !== undefined && parsedEta !== null && String(parsedEta).trim() !== ''
                    ? Number(parsedEta)
                    : undefined;
            const resolvedCaption = caption ? String(caption).trim() : undefined;

            const contentText =
                resolvedType === 'image'
                    ? `$$IMAGE:${JSON.stringify({
                        imageUrl: fileUrl,
                        ...(resolvedCaption ? { caption: resolvedCaption } : {}),
                        ...(resolvedProofType ? { proofType: resolvedProofType } : {}),
                        ...(resolvedDelayReason ? { delayReason: resolvedDelayReason } : {}),
                        ...(resolvedDelayEta !== undefined && !Number.isNaN(resolvedDelayEta) ? { delayEtaMinutes: resolvedDelayEta } : {}),
                    })}`
                    : `Sent a ${resolvedType}`;

            const message = await this.messageService.sendMessage(
                req.user!.userId,
                ctx.peerUserId,
                contentText,
                bookingId,
                resolvedType,
                fileUrl
            );

            if (resolvedProofType === 'DISPATCH_DELAY') {
                await this.emitDispatchDelayProofEvents({
                    bookingId,
                    customerUserId: ctx.peerUserId,
                    bookingNumber: ctx.booking?.booking_number,
                    imageUrl: fileUrl,
                    caption: resolvedCaption,
                    delayReason: resolvedDelayReason,
                    delayEtaMinutes: resolvedDelayEta,
                });
            }

            return res.status(201).json(successResponse({ ...message, url: fileUrl }, 'Attachment uploaded and sent'));
        } catch (error) {
            return next(error);
        }
    };
}
