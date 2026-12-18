import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { authenticateToken } from '../middleware/auth.middleware';
import { successResponse } from '../utils/response';

const router = Router();

router.use(authenticateToken);

/**
 * GET /api/v1/calls/ice-config
 * Returns STUN and TURN ICE servers for WebRTC peer connections.
 * Priority:
 *  1. Cloudflare Realtime TURN (CLOUDFLARE_TURN_KEY_ID + CLOUDFLARE_TURN_API_TOKEN)
 *  2. Legacy TURN / coturn HMAC or static credentials (TURN_URLS + COTURN_SECRET/TURN_USERNAME)
 *  3. Google STUN fallback
 */
router.get('/ice-config', async (req: Request, res: Response) => {
    const fallbackStun: Array<{ urls: string | string[]; username?: string; credential?: string }> = [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
    ];

    const cfKeyId = (process.env.CLOUDFLARE_TURN_KEY_ID || process.env.TURN_KEY_ID || '').trim();
    const cfToken = (process.env.CLOUDFLARE_TURN_API_TOKEN || process.env.TURN_KEY_API_TOKEN || '').trim();

    if (cfKeyId && cfToken) {
        try {
            const rawTtl = Number(process.env.CLOUDFLARE_TURN_TTL_SECONDS || 86400);
            const ttl = Math.min(172800, Math.max(60, Number.isFinite(rawTtl) ? rawTtl : 86400));
            const customIdentifier = String(req.user?.userId || 'snearal_user')
                .replace(/[^a-zA-Z0-9_-]/g, '')
                .slice(0, 32);

            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 4000);
            const cfResponse = await fetch(
                `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(cfKeyId)}/credentials/generate-ice-servers`,
                {
                    method: 'POST',
                    headers: {
                        Authorization: `Bearer ${cfToken}`,
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({
                        ttl,
                        ...(customIdentifier ? { customIdentifier } : {}),
                    }),
                    signal: controller.signal,
                }
            ).finally(() => clearTimeout(timeout));

            if (cfResponse.ok) {
                const payload: any = await cfResponse.json();
                const rawList = Array.isArray(payload?.iceServers)
                    ? payload.iceServers
                    : payload?.iceServers
                        ? [payload.iceServers]
                        : [];

                // Filter port 53 URLs (blocked on Chromium/Firefox/WebViews)
                const cleanedServers = rawList
                    .map((entry: any) => {
                        const urls = Array.isArray(entry?.urls)
                            ? entry.urls.filter((u: string) => typeof u === 'string' && !/:53(\?|$)/.test(u))
                            : entry?.urls;
                        return { ...entry, urls };
                    })
                    .filter((entry: any) =>
                        Array.isArray(entry.urls) ? entry.urls.length > 0 : Boolean(entry.urls)
                    );

                if (cleanedServers.length > 0) {
                    return res.json(
                        successResponse(
                            { iceServers: [...cleanedServers, ...fallbackStun], provider: 'cloudflare' },
                            'ICE configuration retrieved successfully'
                        )
                    );
                }
            }
        } catch {
            // Fall through gracefully to static/coturn/STUN fallback
        }
    }

    const iceServers = [...fallbackStun];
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
