import { Request, Response, NextFunction } from 'express';
import { MessageService } from '../services/message.service';
import { successResponse } from '../utils/response';
import { verifyBookingCommunicationAccess } from '../services/communication-auth.service';
import { BadRequestError } from '../utils/errors';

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
            const resolvedContentType =
                contentType ||
                content_type ||
                (location ? 'location' : resolvedFileUrl && (audioUrl || audio_url) ? 'voice' : 'text');

            let resolvedText = String(text || '').trim();
            if (!resolvedText && location) {
                resolvedText = `$$LOCATION:${JSON.stringify(location)}`;
            } else if (!resolvedText && resolvedFileUrl) {
                if (resolvedContentType === 'voice' || resolvedContentType === 'audio') {
                    resolvedText = `$$AUDIO:${JSON.stringify({ audioUrl: resolvedFileUrl, duration: resolvedDuration })}`;
                } else if (resolvedContentType === 'image') {
                    resolvedText = `$$IMAGE:${JSON.stringify({ imageUrl: resolvedFileUrl })}`;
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

    // [POST] /api/v1/messages/upload
    uploadAttachment = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { bookingId, type } = req.body;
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

            const fileUrl = (file as any).path || (file as any).secure_url || `/uploads/chat/${file.filename}`;
            const resolvedType = type || (file.mimetype?.startsWith('image/') ? 'image' : 'file');
            const contentText =
                resolvedType === 'image'
                    ? `$$IMAGE:${JSON.stringify({ imageUrl: fileUrl })}`
                    : `Sent a ${resolvedType}`;

            const message = await this.messageService.sendMessage(
                req.user!.userId,
                ctx.peerUserId,
                contentText,
                bookingId,
                resolvedType,
                fileUrl
            );

            return res.status(201).json(successResponse(message, 'Attachment uploaded and sent'));
        } catch (error) {
            return next(error);
        }
    };
}
