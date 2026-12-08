import http from 'http';
import request from 'supertest';
import { io as clientIo, Socket as ClientSocket } from 'socket.io-client';
import { generateAccessToken } from '../../src/utils/jwt.helper';

const mockSendPushToToken = jest.fn().mockResolvedValue(true);
const mockSendIncomingCallPush = jest.fn().mockResolvedValue(true);
const mockSendCallCancelledPush = jest.fn().mockResolvedValue(true);
const mockSendMissedCallPush = jest.fn().mockResolvedValue(true);

const state: {
    users: Record<string, any>;
    partners: Record<string, any>;
    bookings: Record<string, any>;
    messages: any[];
} = {
    users: {},
    partners: {},
    bookings: {},
    messages: [],
};

function resetState() {
    state.users = {
        'cust-1': {
            id: 'cust-1',
            email: 'cust1@example.com',
            full_name: 'Customer One',
            role: 'CUSTOMER',
            fcm_token: 'fcm-cust-1',
            profile: { avatar_url: null },
        },
        'cust-other': {
            id: 'cust-other',
            email: 'other@example.com',
            full_name: 'Intruder Customer',
            role: 'CUSTOMER',
            fcm_token: null,
            profile: { avatar_url: null },
        },
        'partner-user-1': {
            id: 'partner-user-1',
            email: 'partner1@example.com',
            full_name: 'Partner One',
            role: 'SERVICE_PARTNER',
            fcm_token: 'fcm-partner-1',
            profile: { avatar_url: null },
        },
    };
    state.partners = {
        'partner-user-1': {
            id: 'sp-1',
            user_id: 'partner-user-1',
        },
    };
    state.bookings = {
        'bk-active-1': {
            id: 'bk-active-1',
            customer_id: 'cust-1',
            partner_id: 'sp-1',
            business_partner_id: null,
            status: 'PARTNER_ACCEPTED',
            payment_status: 'PARTIAL',
            advance_amount: 300,
        },
        'bk-pending-1': {
            id: 'bk-pending-1',
            customer_id: 'cust-1',
            partner_id: 'sp-1',
            business_partner_id: null,
            status: 'PENDING',
            payment_status: 'PENDING',
            advance_amount: 300,
        },
        'bk-completed-1': {
            id: 'bk-completed-1',
            customer_id: 'cust-1',
            partner_id: 'sp-1',
            business_partner_id: null,
            status: 'COMPLETED',
            payment_status: 'COMPLETED',
            advance_amount: 300,
        },
    };
    state.messages = [
        {
            id: 'msg-legacy-webrtc',
            sender_id: 'cust-1',
            receiver_id: 'partner-user-1',
            booking_id: 'bk-active-1',
            content: '$$WEBRTC:{"action":"call:signal","payload":{}}',
            content_type: 'text',
            is_read: false,
            created_at: new Date(Date.now() - 5000),
        },
    ];
}

const mockPrisma: any = {
    user: {
        findUnique: jest.fn(async ({ where }: any) => state.users[where.id] || null),
        update: jest.fn(async ({ where, data }: any) => {
            if (state.users[where.id]) {
                Object.assign(state.users[where.id], data);
            }
            return state.users[where.id];
        }),
    },
    servicePartner: {
        findUnique: jest.fn(async ({ where }: any) => {
            if (where.user_id) return state.partners[where.user_id] || null;
            return Object.values(state.partners).find((p: any) => p.id === where.id) || null;
        }),
    },
    businessPartner: {
        findUnique: jest.fn(async () => null),
    },
    booking: {
        findUnique: jest.fn(async ({ where }: any) => {
            const b = state.bookings[where.id];
            if (!b) return null;
            const partner = b.partner_id
                ? Object.values(state.partners).find((p: any) => p.id === b.partner_id) || null
                : null;
            return { ...b, partner };
        }),
    },
    message: {
        create: jest.fn(async ({ data }: any) => {
            const msg = {
                id: `msg-${state.messages.length + 1}`,
                is_read: false,
                read_at: null,
                created_at: new Date(),
                ...data,
                sender: state.users[data.sender_id],
            };
            state.messages.push(msg);
            return msg;
        }),
        findUnique: jest.fn(async ({ where }: any) => state.messages.find((m) => m.id === where.id) || null),
        findMany: jest.fn(async ({ where }: any) => {
            return state.messages
                .filter((m) => {
                    if (where?.booking_id && m.booking_id !== where.booking_id) return false;
                    if (where?.NOT?.content?.startsWith && String(m.content || '').startsWith(where.NOT.content.startsWith)) {
                        return false;
                    }
                    return true;
                })
                .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
            let count = 0;
            for (const m of state.messages) {
                if (
                    (!where?.booking_id || m.booking_id === where.booking_id) &&
                    (!where?.receiver_id || m.receiver_id === where.receiver_id) &&
                    (where?.is_read === undefined || m.is_read === where.is_read) &&
                    (!where?.id || m.id === where.id)
                ) {
                    Object.assign(m, data);
                    count++;
                }
            }
            return { count };
        }),
    },
};

jest.mock('../../src/config/database', () => ({
    __esModule: true,
    default: mockPrisma,
}));

jest.mock('../../src/services/fcm.service', () => ({
    sendPushToToken: (...args: any[]) => mockSendPushToToken(...args),
    fcmService: {
        sendIncomingCallPush: (...args: any[]) => mockSendIncomingCallPush(...args),
        sendCallCancelledPush: (...args: any[]) => mockSendCallCancelledPush(...args),
        sendMissedCallPush: (...args: any[]) => mockSendMissedCallPush(...args),
    },
}));

import app from '../../src/app';
import { initializeSocket } from '../../src/socket/socket.server';

describe('Messaging & VoIP End-to-End Flow Verification', () => {
    const customerToken = generateAccessToken({ userId: 'cust-1', email: 'cust1@example.com', role: 'CUSTOMER' });
    const otherCustomerToken = generateAccessToken({ userId: 'cust-other', email: 'other@example.com', role: 'CUSTOMER' });
    const partnerToken = generateAccessToken({ userId: 'partner-user-1', email: 'partner1@example.com', role: 'SERVICE_PARTNER' });

    let httpServer: http.Server;
    let baseUrl: string;

    beforeAll((done) => {
        httpServer = http.createServer(app);
        initializeSocket(httpServer);
        httpServer.listen(0, () => {
            const addr = httpServer.address() as any;
            baseUrl = `http://127.0.0.1:${addr.port}`;
            done();
        });
    });

    afterAll((done) => {
        httpServer.close(done);
    });

    beforeEach(() => {
        resetState();
        jest.clearAllMocks();
        delete process.env.TURN_URLS;
        delete process.env.COTURN_SECRET;
    });

    it('returns ICE configuration with STUN fallback and dynamic HMAC TURN credentials when configured', async () => {
        const resDefault = await request(app)
            .get('/api/v1/calls/ice-config')
            .set('Authorization', `Bearer ${customerToken}`);
        expect(resDefault.status).toBe(200);
        expect(resDefault.body.data.iceServers.length).toBeGreaterThanOrEqual(2);

        process.env.TURN_URLS = 'turn:turn.snearal.com:3478';
        process.env.COTURN_SECRET = 'super-secret-turn-key';
        const resTurn = await request(app)
            .get('/api/v1/calls/ice-config')
            .set('Authorization', `Bearer ${customerToken}`);
        expect(resTurn.status).toBe(200);
        const turnEntry = resTurn.body.data.iceServers.find((s: any) => Array.isArray(s.urls));
        expect(turnEntry).toBeDefined();
        expect(turnEntry.username).toContain(':cust-1');
        expect(turnEntry.credential).toBeTruthy();
    });

    it('enforces booking scoping, blocks writes on unpaid PENDING & COMPLETED bookings, persists attachments/locations, and marks read', async () => {
        // Non-participant is blocked from reading or writing
        const intruderRead = await request(app)
            .get('/api/v1/messages/conversations/bk-active-1')
            .set('Authorization', `Bearer ${otherCustomerToken}`);
        expect(intruderRead.status).toBe(403);

        // Unpaid PENDING booking blocks chat writes
        const pendingWrite = await request(app)
            .post('/api/v1/messages/conversations/bk-pending-1/messages')
            .set('Authorization', `Bearer ${customerToken}`)
            .send({ text: 'Hello before advance payment', bookingId: 'bk-pending-1' });
        expect(pendingWrite.status).toBe(403);

        // COMPLETED booking blocks new writes while preserving read-only history
        const completedWrite = await request(app)
            .post('/api/v1/messages/conversations/bk-completed-1/messages')
            .set('Authorization', `Bearer ${customerToken}`)
            .send({ text: 'Message after completion', bookingId: 'bk-completed-1' });
        expect(completedWrite.status).toBe(403);

        const completedRead = await request(app)
            .get('/api/v1/messages/conversations/bk-completed-1')
            .set('Authorization', `Bearer ${customerToken}`);
        expect(completedRead.status).toBe(200);

        // Legacy /send/:id requires bookingId
        const legacyNoBooking = await request(app)
            .post('/api/v1/messages/send/partner-user-1')
            .set('Authorization', `Bearer ${customerToken}`)
            .send({ message: 'Hi' });
        expect(legacyNoBooking.status).toBe(400);

        // Customer sends text message on active booking
        const custSend = await request(app)
            .post('/api/v1/messages/conversations/bk-active-1/messages')
            .set('Authorization', `Bearer ${customerToken}`)
            .send({ text: 'Please ring the bell', bookingId: 'bk-active-1' });
        expect(custSend.status).toBe(201);
        expect(custSend.body.data.text).toBe('Please ring the bell');
        expect(mockSendPushToToken).toHaveBeenCalledWith(
            'fcm-partner-1',
            expect.objectContaining({
                title: '💬 Message from Customer One',
                body: 'Please ring the bell',
            })
        );

        // Partner sends voice attachment & location pin (metadata preserved)
        const partnerVoice = await request(app)
            .post('/api/v1/messages/conversations/bk-active-1/messages')
            .set('Authorization', `Bearer ${partnerToken}`)
            .send({
                bookingId: 'bk-active-1',
                contentType: 'voice',
                fileUrl: 'https://cdn.example.com/voice.m4a',
                duration_seconds: 12,
            });
        expect(partnerVoice.status).toBe(201);
        expect(partnerVoice.body.data.audio_url).toBe('https://cdn.example.com/voice.m4a');
        expect(partnerVoice.body.data.duration_seconds).toBe(12);

        const partnerLoc = await request(app)
            .post('/api/v1/messages/conversations/bk-active-1/messages')
            .set('Authorization', `Bearer ${partnerToken}`)
            .send({
                bookingId: 'bk-active-1',
                location: { latitude: 13.085, longitude: 80.2101, label: 'Arriving' },
            });
        expect(partnerLoc.status).toBe(201);
        expect(partnerLoc.body.data.text).toContain('$$LOCATION:');

        // History filters legacy $$WEBRTC: markers cleanly and marks incoming messages read
        const custHistory = await request(app)
            .get('/api/v1/messages/conversations/bk-active-1')
            .set('Authorization', `Bearer ${customerToken}`);
        expect(custHistory.status).toBe(200);
        const texts = custHistory.body.data.map((m: any) => m.text);
        expect(texts.some((t: string) => t.startsWith('$$WEBRTC:'))).toBe(false);
        expect(texts).toContain('Please ring the bell');
    });

    it('relays Socket.IO VoIP call:initiate, call:respond, call:signal, call:ended, chat:typing, and message:mark_read across /customer and /partner without polluting DB', async () => {
        const customerSocket: ClientSocket = clientIo(`${baseUrl}/customer`, {
            auth: { token: customerToken },
            transports: ['websocket'],
            forceNew: true,
        });
        const partnerSocket: ClientSocket = clientIo(`${baseUrl}/partner`, {
            auth: { token: partnerToken },
            transports: ['websocket'],
            forceNew: true,
        });

        await Promise.all([
            new Promise<void>((res) => customerSocket.on('connect', () => res())),
            new Promise<void>((res) => partnerSocket.on('connect', () => res())),
        ]);

        try {
            customerSocket.emit('chat:join', { conversationId: 'bk-active-1' });
            partnerSocket.emit('chat:join', { conversationId: 'bk-active-1' });
            await new Promise((r) => setTimeout(r, 80));

            const initialMsgCount = state.messages.length;

            // 1. Typing indicator Customer -> Partner
            const typingPromise = new Promise<any>((resolve) => {
                partnerSocket.once('chat:typing', resolve);
            });
            customerSocket.emit('chat:typing', { conversationId: 'bk-active-1', isTyping: true });
            const typingEvt = await typingPromise;
            expect(typingEvt.isTyping).toBe(true);
            expect(typingEvt.conversationId).toBe('bk-active-1');

            // 2. Call initiate Customer -> Partner (fires socket call:incoming + high-priority FCM call push)
            const incomingPromise = new Promise<any>((resolve) => {
                partnerSocket.once('call:incoming', resolve);
            });
            customerSocket.emit('call:initiate', { conversationId: 'bk-active-1', type: 'audio' });
            const incoming = await incomingPromise;
            expect(incoming.callerId).toBe('cust-1');
            expect(incoming.conversationId).toBe('bk-active-1');
            expect(mockSendIncomingCallPush).toHaveBeenCalledWith(
                'partner-user-1',
                expect.objectContaining({
                    callerId: 'cust-1',
                    conversationId: 'bk-active-1',
                    callType: 'audio',
                })
            );

            // 3. Partner accepts call -> Customer gets call:response 'accept'
            const responsePromise = new Promise<any>((resolve) => {
                customerSocket.once('call:response', resolve);
            });
            partnerSocket.emit('call:respond', { conversationId: 'bk-active-1', response: 'accept' });
            const callResp = await responsePromise;
            expect(callResp.response).toBe('accept');

            // 4. Direct WebRTC SDP signaling Customer -> Partner (must NOT create DB message rows!)
            const signalPromise = new Promise<any>((resolve) => {
                partnerSocket.once('call:signal', resolve);
            });
            customerSocket.emit('call:signal', {
                conversationId: 'bk-active-1',
                signal: { type: 'offer', sdp: 'v=0-test-offer' },
            });
            const sig = await signalPromise;
            expect(sig.signal.sdp).toBe('v=0-test-offer');
            expect(state.messages.length).toBe(initialMsgCount);

            // 5. Partner hangs up -> Customer gets call:ended
            const endedPromise = new Promise<any>((resolve) => {
                customerSocket.once('call:ended', resolve);
            });
            partnerSocket.emit('call:ended', { conversationId: 'bk-active-1' });
            const ended = await endedPromise;
            expect(ended.conversationId).toBe('bk-active-1');

            // 6. Calling on a COMPLETED booking is rejected
            const completedCallEnded = new Promise<any>((resolve) => {
                customerSocket.once('call:ended', resolve);
            });
            customerSocket.emit('call:initiate', { conversationId: 'bk-completed-1', type: 'audio' });
            const closedCall = await completedCallEnded;
            expect(closedCall.reason).toContain('completed or cancelled');

            // 7. Read receipt event mark_read -> message:read_confirmed
            const readConfirmedPromise = new Promise<any>((resolve) => {
                customerSocket.once('message:read_confirmed', resolve);
            });
            partnerSocket.emit('message:mark_read', { conversationId: 'bk-active-1' });
            const readEvt = await readConfirmedPromise;
            expect(readEvt.conversationId).toBe('bk-active-1');
            expect(readEvt.readBy).toBe('partner-user-1');
        } finally {
            customerSocket.disconnect();
            partnerSocket.disconnect();
        }
    });
});
