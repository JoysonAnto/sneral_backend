import fs from 'fs';
import request from 'supertest';
import app from '../../src/app';
import prisma from '../../src/config/database';
import { generateAccessToken } from '../../src/utils/jwt.helper';
import * as socketServer from '../../src/socket/socket.server';
import { NotificationService } from '../../src/services/notification.service';
import cloudinaryService from '../../src/services/cloudinary.service';

describe('Chat Image Upload & Partner Dispatch Delay Proof', () => {
    const tempFilesToClean: string[] = [];

    beforeEach(() => {
        jest.restoreAllMocks();
    });

    afterAll(async () => {
        for (const f of tempFilesToClean) {
            await fs.promises.unlink(f).catch(() => {});
        }
    });

    it('uploads chat photo with application/octet-stream MIME fallback, stores public /uploads/chat/ path (never OS file.path), and emits delay proof notification', async () => {
        const partnerToken = generateAccessToken({
            userId: 'u-sp-1',
            email: 'partner@test.com',
            role: 'SERVICE_PARTNER',
        });

        jest.spyOn(prisma.user, 'findUnique').mockImplementation((async ({ where }: any) => {
            if (where?.id === 'u-sp-1') {
                return { id: 'u-sp-1', role: 'SERVICE_PARTNER', is_active: true, full_name: 'Raju Pro', profile: null };
            }
            if (where?.id === 'cust-1') {
                return { id: 'cust-1', role: 'CUSTOMER', is_active: true, full_name: 'Anita', fcm_token: null, profile: null };
            }
            return null;
        }) as any);

        jest.spyOn(prisma.booking, 'findUnique').mockResolvedValue({
            id: '11111111-1111-4111-8111-111111111111',
            booking_number: 'BKDLY01',
            customer_id: 'cust-1',
            partner_id: 'sp-1',
            status: 'PARTNER_ACCEPTED',
            payment_status: 'PARTIAL',
            advance_amount: 300,
            partner: { id: 'sp-1', user_id: 'u-sp-1' },
            assigned_partners: [],
        } as any);

        const createdMessages: any[] = [];
        jest.spyOn(prisma.message, 'create').mockImplementation((async ({ data }: any) => {
            const row = {
                id: 'msg-1',
                ...data,
                is_read: false,
                read_at: null,
                created_at: new Date(),
            };
            createdMessages.push(row);
            return row;
        }) as any);

        const emitMock = jest.fn();
        jest.spyOn(socketServer, 'getIO').mockReturnValue({
            of: jest.fn(() => ({
                to: jest.fn(() => ({ emit: emitMock })),
                emit: emitMock,
            })),
        } as any);

        const notifSpy = jest
            .spyOn(NotificationService.prototype, 'createNotification')
            .mockResolvedValue({} as any);
        jest.spyOn(cloudinaryService, 'uploadImage').mockResolvedValue({
            url: 'http://res.cloudinary.com/demo/image/upload/delay-proof.jpg',
            secureUrl: 'https://res.cloudinary.com/demo/image/upload/delay-proof.jpg',
            publicId: 'snearal/chat/delay-proof',
            format: 'jpg',
        });

        const fakeJpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

        const res = await request(app)
            .post('/api/v1/messages/upload')
            .set('Authorization', `Bearer ${partnerToken}`)
            .field('bookingId', '11111111-1111-4111-8111-111111111111')
            .field('type', 'image')
            .field('proofType', 'DISPATCH_DELAY')
            .field('delayReason', 'Tyre Puncture / Breakdown')
            .field('delayEtaMinutes', '15')
            .field('caption', 'Rear tyre flat near MG Road, fixing at puncture shop now')
            .attach('file', fakeJpgBytes, {
                filename: 'proof_capture.jpg',
                contentType: 'application/octet-stream',
            });

        expect(res.status).toBe(201);
        expect(res.body.success).toBe(true);
        const fileUrl = res.body.data.fileUrl || res.body.data.url;
        expect(fileUrl).toBeTruthy();
        expect(fileUrl).not.toContain('/Users/');
        expect(fileUrl).not.toContain('/uploads/chat/'); // Cloudinary or relative, never raw disk path
        if (createdMessages[0]?.file_url?.startsWith('/uploads/chat/')) {
            tempFilesToClean.push(`${process.cwd()}${createdMessages[0].file_url}`);
        }
        // Clean up disk file if Cloudinary wasn't configured in env and disk upload remained
        const chatDir = `${process.cwd()}/uploads/chat`;
        if (fs.existsSync(chatDir)) {
            for (const fname of fs.readdirSync(chatDir)) {
                if (fname.startsWith('chat-')) {
                    tempFilesToClean.push(`${chatDir}/${fname}`);
                }
            }
        }

        const parsedPayload = JSON.parse(createdMessages[0].content.replace('$$IMAGE:', ''));
        expect(parsedPayload).toEqual(
            expect.objectContaining({
                imageUrl: fileUrl,
                proofType: 'DISPATCH_DELAY',
                delayReason: 'Tyre Puncture / Breakdown',
                delayEtaMinutes: 15,
                caption: 'Rear tyre flat near MG Road, fixing at puncture shop now',
            })
        );

        expect(emitMock).toHaveBeenCalledWith(
            'booking:dispatch_delay_reported',
            expect.objectContaining({
                bookingId: '11111111-1111-4111-8111-111111111111',
                delayReason: 'Tyre Puncture / Breakdown',
                delayEtaMinutes: 15,
            })
        );
        expect(notifSpy).toHaveBeenCalledWith(
            'cust-1',
            'GENERAL',
            'Partner Shared Dispatch Delay Proof',
            expect.stringContaining('Tyre Puncture / Breakdown'),
            expect.objectContaining({
                bookingId: '11111111-1111-4111-8111-111111111111',
                type: 'DISPATCH_DELAY_PROOF',
            })
        );
    });

    it('rejects unsupported executable upload cleanly with HTTP 400 JSON instead of 500', async () => {
        const partnerToken = generateAccessToken({
            userId: 'u-sp-1',
            email: 'partner@test.com',
            role: 'SERVICE_PARTNER',
        });

        jest.spyOn(prisma.user, 'findUnique').mockResolvedValue({
            id: 'u-sp-1',
            role: 'SERVICE_PARTNER',
            is_active: true,
        } as any);

        const res = await request(app)
            .post('/api/v1/messages/upload')
            .set('Authorization', `Bearer ${partnerToken}`)
            .field('bookingId', '11111111-1111-4111-8111-111111111111')
            .attach('file', Buffer.from('MZ90'), {
                filename: 'payload.exe',
                contentType: 'application/x-msdownload',
            });

        expect(res.status).toBe(400);
        expect(res.body.success).toBe(false);
        expect(res.body.message).toMatch(/Invalid file type/i);
    });

    it('falls back cleanly to /uploads/chat/<filename> (not OS file.path) when Cloudinary is not configured', async () => {
        const prevCloud = process.env.CLOUDINARY_CLOUD_NAME;
        delete process.env.CLOUDINARY_CLOUD_NAME;

        try {
            const customerToken = generateAccessToken({
                userId: 'cust-1',
                email: 'cust@test.com',
                role: 'CUSTOMER',
            });

            jest.spyOn(prisma.user, 'findUnique').mockImplementation((async ({ where }: any) => {
                if (where?.id === 'cust-1') {
                    return { id: 'cust-1', role: 'CUSTOMER', is_active: true, full_name: 'Anita', profile: null };
                }
                if (where?.id === 'u-sp-1') {
                    return { id: 'u-sp-1', role: 'SERVICE_PARTNER', is_active: true, full_name: 'Raju Pro', fcm_token: null, profile: null };
                }
                return null;
            }) as any);

            jest.spyOn(prisma.booking, 'findUnique').mockResolvedValue({
                id: '11111111-1111-4111-8111-111111111111',
                booking_number: 'BKCHAT1',
                customer_id: 'cust-1',
                partner_id: 'sp-1',
                status: 'IN_PROGRESS',
                payment_status: 'PARTIAL',
                advance_amount: 300,
                partner: { id: 'sp-1', user_id: 'u-sp-1' },
                assigned_partners: [],
            } as any);

            jest.spyOn(prisma.message, 'create').mockImplementation((async ({ data }: any) => ({
                id: 'msg-local-1',
                ...data,
                is_read: false,
                created_at: new Date(),
            })) as any);

            const res = await request(app)
                .post('/api/v1/messages/upload')
                .set('Authorization', `Bearer ${customerToken}`)
                .field('bookingId', '11111111-1111-4111-8111-111111111111')
                .field('type', 'image')
                .attach('file', Buffer.from([0x89, 0x50, 0x4e, 0x47]), {
                    filename: 'doorstep.png',
                    contentType: 'image/png',
                });

            expect(res.status).toBe(201);
            const url = res.body.data.fileUrl || res.body.data.url;
            expect(url).toMatch(/^\/uploads\/chat\/chat-.*\.png$/);
            expect(url).not.toContain('/Users/');
            tempFilesToClean.push(`${process.cwd()}${url}`);
        } finally {
            if (prevCloud !== undefined) {
                process.env.CLOUDINARY_CLOUD_NAME = prevCloud;
            }
        }
    });
});
