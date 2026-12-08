import { Router } from 'express';
import { MessageController } from '../controllers/message.controller';
import { authenticateToken } from '../middleware/auth.middleware';
import { body } from 'express-validator';
import { validate } from '../middleware/validate.middleware';
import { chatUpload } from '../middleware/upload.middleware';

const router = Router();
const messageController = new MessageController();

// All routes require authentication
router.use(authenticateToken);

// Get all conversations
router.get('/conversations', messageController.getConversations);

// [GET] /api/v1/messages/conversations/:id
router.get('/conversations/:id', messageController.getConversationHistory);

// [POST] /api/v1/messages/conversations/:id/read
router.post('/conversations/:id/read', messageController.markConversationRead);

// [POST] /api/v1/messages/conversations/:id/messages
router.post(
    '/conversations/:id/messages',
    validate([
        body('text').optional().isString().trim(),
        body('bookingId').optional().isString(),
    ]),
    messageController.sendSpecMessage
);

// [POST] /api/v1/messages/upload
router.post(
    '/upload',
    chatUpload.single('file'),
    messageController.uploadAttachment
);

// Legacy route (strictly scoped to active booking)
router.post(
    '/send/:id',
    validate([
        body('message').trim().notEmpty(),
        body('bookingId').notEmpty().withMessage('bookingId is required'),
    ]),
    messageController.sendMessage
);

export default router;
