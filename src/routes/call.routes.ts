import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { authenticateToken } from '../middleware/auth.middleware';
import { successResponse } from '../utils/response';

const router = Router();

router.use(authenticateToken);

/**
 * GET /api/v1/calls/ice-config
 * Returns STUN and TURN ICE servers for WebRTC peer connections.
 * Supports static TURN credentials (TURN_URLS, TURN_USERNAME, TURN_CREDENTIAL)
 * or time-limited HMAC coturn credentials (TURN_URLS + COTURN_SECRET/TURN_SECRET).
 */
router.get('/ice-config', (req: Request, res: Response) => {
    const iceServers: Array<{ urls: string | string[]; username?: string; credential?: string }> = [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
    ];

    const rawTurnUrls = (process.env.TURN_URLS || process.env.TURN_URL || '').trim();
    const turnUrls = rawTurnUrls
        ? rawTurnUrls.split(',').map((u) => u.trim()).filter(Boolean)
        : [];

    if (turnUrls.length > 0) {
        const coturnSecret = (process.env.COTURN_SECRET || process.env.TURN_SECRET || '').trim();
        const staticUser = (process.env.TURN_USERNAME || '').trim();
        const staticCred = (process.env.TURN_CREDENTIAL || '').trim();

        if (coturnSecret) {
            const ttlSeconds = Number(process.env.TURN_TTL_SECONDS || 3600);
            const expiry = Math.floor(Date.now() / 1000) + ttlSeconds;
            const username = `${expiry}:${req.user!.userId}`;
            const credential = crypto
                .createHmac('sha1', coturnSecret)
                .update(username)
                .digest('base64');

            iceServers.push({
                urls: turnUrls,
                username,
                credential,
            });
        } else if (staticUser && staticCred) {
            iceServers.push({
                urls: turnUrls,
                username: staticUser,
                credential: staticCred,
            });
        }
    }

    return res.json(successResponse({ iceServers }, 'ICE configuration retrieved successfully'));
});

export default router;
