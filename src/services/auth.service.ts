import prisma from '../config/database';
import { setRedisValue, getRedisValue, deleteRedisValue } from '../config/redis';
import { hashPassword, comparePassword, generateOTP } from '../utils/encryption';
import { generateAccessToken, generateRefreshToken, verifyRefreshToken } from '../utils/jwt.helper';
import { BadRequestError, UnauthorizedError } from '../utils/errors';
import { EmailService } from './email.service';
import {
    computeCategoryVerificationTransition,
    dedupeIds,
    getActiveApprovedCategories,
    getCategoryVerificationStatus,
    getEffectiveApprovedCategories,
} from '../utils/category-verification';

interface RegisterData {
    email?: string;
    password?: string;
    fullName: string;
    phoneNumber?: string;
    role?: 'CUSTOMER' | 'SERVICE_PARTNER' | 'BUSINESS_PARTNER';
    categoryId?: string;
    skillCategories?: string[];
    serviceIds?: string[];
    businessName?: string;
    businessType?: string;
    referralCode?: string;
}

export class AuthService {
    private emailService: EmailService;

    constructor() {
        this.emailService = new EmailService();
    }

    async register(data: RegisterData) {
        const { email, password, fullName, phoneNumber, role, categoryId, businessName, businessType } = data;

        // Check if user already exists
        if (email) {
            const existingUser = await prisma.user.findUnique({
                where: { email },
            });
            if (existingUser) {
                throw new BadRequestError('Email already registered');
            }
        }

        if (phoneNumber) {
            const existingUser = await prisma.user.findFirst({
                where: { phone_number: phoneNumber },
            });
            if (existingUser) {
                throw new BadRequestError('Phone number already registered');
            }
        }

        // Hash password (generate random one if not provided for OTP flow)
        const userPassword = password || Math.random().toString(36).slice(-10);
        const hashedPassword = await hashPassword(userPassword);

        // Generate OTP for verification (6-digit standard across mobile and web)
        const otp = generateOTP(6);
        const otpExpiry = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

        const randomDigits = Math.floor(1000 + Math.random() * 9000);
        const namePrefix = (fullName || (role === 'SERVICE_PARTNER' ? 'PRO' : 'USER')).replace(/[^a-zA-Z]/g, '').slice(0, 4).toUpperCase();
        const userReferralCode = `SN-${namePrefix || (role === 'SERVICE_PARTNER' ? 'PRO' : 'CUST')}-${randomDigits}`;

        // Create user and partner in transaction
        const result = await prisma.$transaction(async (tx) => {
            const user = await tx.user.create({
                data: {
                    email: email || `${phoneNumber}@snearal.com`, // Fallback for phone-only
                    password: hashedPassword,
                    full_name: fullName,
                    phone_number: phoneNumber,
                    role: role || 'CUSTOMER',
                    referral_code: userReferralCode,
                    email_verified: false,
                    phone_verified: false,
                    verification_otp: otp,
                    otp_expires_at: otpExpiry,
                },
            });

            // Create initial wallet
            await tx.wallet.create({
                data: {
                    user_id: user.id,
                    balance: 0,
                }
            });

            // If referral code supplied, link referral tracking
            if (data.referralCode) {
                const cleanCode = data.referralCode.trim();
                let referrer = await tx.user.findFirst({
                    where: { referral_code: cleanCode, is_deleted: false }
                });
                if (!referrer) {
                    const sp = await tx.servicePartner.findFirst({
                        where: { referral_code: cleanCode },
                        include: { user: true }
                    });
                    if (sp && sp.user && !sp.user.is_deleted) {
                        referrer = sp.user;
                    }
                }

                if (referrer && referrer.id !== user.id) {
                    const isRefereePartner = role === 'SERVICE_PARTNER';
                    const isReferrerPartner = referrer.role === 'SERVICE_PARTNER';
                    let refType = 'CUSTOMER_TO_CUSTOMER';
                    let target = 5;
                    let referrerReward = 200;

                    if (isRefereePartner && isReferrerPartner) {
                        refType = 'PARTNER_TO_PARTNER';
                        target = 30; // 30 completed orders (or 30 days working with 10 completed jobs)
                        referrerReward = 1500;
                    } else if (!isRefereePartner && isReferrerPartner) {
                        refType = 'PARTNER_TO_CUSTOMER';
                        target = 5;
                        referrerReward = 200;
                    }

                    await tx.referralTracking.create({
                        data: {
                            referrer_user_id: referrer.id,
                            referee_user_id: user.id,
                            referral_type: refType as any,
                            referral_code: cleanCode,
                            status: 'PENDING',
                            referrer_reward: referrerReward,
                            referee_reward: 100,
                            qualification_target: target,
                            qualifying_count: 0
                        }
                    });
                }
            }

            if (role === 'SERVICE_PARTNER') {
                const rawSkills = Array.isArray(data.skillCategories) ? data.skillCategories.filter(Boolean) : [];
                const primaryCategoryId = categoryId || rawSkills[0] || undefined;
                const skillList = rawSkills.length > 0
                    ? Array.from(new Set(primaryCategoryId ? [primaryCategoryId, ...rawSkills] : rawSkills))
                    : (primaryCategoryId ? [primaryCategoryId] : []);

                const createdSp = await tx.servicePartner.create({
                    data: {
                        user_id: user.id,
                        category_id: primaryCategoryId,
                        skill_categories: skillList,
                        pending_categories: skillList,
                        approved_categories: [],
                        identity_kyc_approved: false,
                        availability_status: 'OFFLINE',
                        kyc_status: 'PENDING',
                        referral_code: user.referral_code || userReferralCode,
                        referred_by_code: data.referralCode || null,
                    } as any
                });

                // Automatically link selected services (or active services in selected categories) so rate card is ready immediately
                let initialServiceIds: string[] = Array.isArray(data.serviceIds) ? data.serviceIds.filter(Boolean) : [];
                if (initialServiceIds.length === 0 && skillList.length > 0) {
                    const catServices = await tx.service.findMany({
                        where: { category_id: { in: skillList }, is_active: true, is_deleted: false },
                        select: { id: true },
                    });
                    initialServiceIds = catServices.map(s => s.id);
                }
                if (initialServiceIds.length > 0) {
                    await tx.partnerService.createMany({
                        data: Array.from(new Set(initialServiceIds)).map(sid => ({
                            partner_id: createdSp.id,
                            service_id: sid,
                            is_available: true,
                        })),
                        skipDuplicates: true,
                    });
                }
            } else if (role === 'BUSINESS_PARTNER') {
                await tx.businessPartner.create({
                    data: {
                        user_id: user.id,
                        business_name: businessName || fullName,
                        business_type: businessType || 'Other',
                        category_id: categoryId,
                        kyc_status: 'PENDING',
                    }
                });
            }

            return user;
        });

        // Send verification email if email exists
        if (email) {
            await this.emailService.sendVerificationEmail(email, otp, fullName);
        }
        // In a real scenario, we'd send SMS here for phoneNumber
        console.log(`Verification OTP for ${email || phoneNumber}: ${otp}`);

        return {
            userId: result.id,
            email: result.email,
            phoneNumber: result.phone_number,
            role: result.role,
            message: 'Registration successful. Please verify with the OTP sent to you.',
            otp, // Included for development/testing
        };
    }

    private normalizePhone(raw: string): { digits: string; e164: string } {
        const digits = raw.replace(/\D/g, '');
        const last10 = digits.slice(-10);
        const e164 = `+91${last10}`;
        return { digits: last10, e164 };
    }

    private async findUserByIdentifier(identifier: string) {
        const clean = identifier.trim();
        if (clean.includes('@')) {
            return await prisma.user.findFirst({
                where: { email: clean.toLowerCase() }
            });
        }
        const { digits, e164 } = this.normalizePhone(clean);
        return await prisma.user.findFirst({
            where: {
                OR: [
                    { phone_number: clean },
                    { phone_number: e164 },
                    { phone_number: digits },
                    { phone_number: { endsWith: digits } }
                ]
            }
        });
    }

    async login(identifier: string, password?: string, expectedRole?: string) {
        const isPartnerExpected = expectedRole === 'SERVICE_PARTNER' || expectedRole === 'BUSINESS_PARTNER';

        // Find user by email or normalized phone number
        let user = await this.findUserByIdentifier(identifier);

        if (!user) {
            console.log(`[AUTH DEBUG] User not found for identifier: ${identifier}`);
            if (password) {
                throw new UnauthorizedError('Invalid credentials');
            }

            if (isPartnerExpected) {
                throw new UnauthorizedError('Partner account not found. Please sign up first.');
            }

            // In OTP login mode without password, if input is a valid 10+ digit phone, auto-create customer account
            const isEmail = identifier.trim().includes('@');
            const { digits, e164 } = this.normalizePhone(identifier);
            if (!isEmail && digits.length >= 10) {
                const defaultEmail = `${digits}@snearal.customer`;
                const dummyHash = await hashPassword(generateOTP(12));
                user = await prisma.user.create({
                    data: {
                        email: defaultEmail,
                        phone_number: e164,
                        full_name: `Customer ${digits.slice(-4)}`,
                        password: dummyHash,
                        role: 'CUSTOMER',
                        phone_verified: false,
                        email_verified: false,
                    }
                });
                console.log(`[AUTH] Auto-created new customer for mobile OTP login: ${e164}`);
            } else {
                throw new UnauthorizedError('User not found. Please register first.');
            }
        }

        if (user.is_deleted) {
            throw new UnauthorizedError('This account has been deleted or deactivated.');
        }

        if (isPartnerExpected && (user.role === 'CUSTOMER' || (user.role as string) === 'CLIENT')) {
            throw new UnauthorizedError('This mobile number or email belongs to a Customer account. Please log in with a Partner account.');
        }

        if (password) {
            // Check if email is verified
            if (!user.email_verified && user.email) {
                // throw new UnauthorizedError('Please verify your email first');
            }

            // Verify password
            console.log(`[AUTH DEBUG] Comparing password for user: ${user.email}`);
            console.log(`[AUTH DEBUG] Provided password: ${password}`);
            console.log(`[AUTH DEBUG] Hashed password in DB: ${user.password}`);
            const isValidPassword = await comparePassword(password, user.password);
            console.log(`[AUTH DEBUG] Is valid password? ${isValidPassword}`);

            if (!isValidPassword) {
                console.log(`[AUTH DEBUG] Login failed: Invalid password for ${identifier}`);
                throw new UnauthorizedError('Invalid credentials');
            }

            // Fetch permissions if dynamic role exists
            const userWithPermissions = await prisma.user.findUnique({
                where: { id: user.id },
                include: {
                    custom_role: {
                        include: {
                            permissions: {
                                include: {
                                    permission: true
                                }
                            }
                        }
                    }
                }
            });

            const permissions = userWithPermissions?.custom_role?.permissions.map(p => p.permission.name) || [];

            // Generate tokens
            const accessToken = generateAccessToken({
                userId: user.id,
                role: user.role,
                email: user.email,
                permissions,
            });
            const refreshToken = generateRefreshToken(user.id);

            // Store refresh token in Redis with 90 days expiry
            await setRedisValue(
                `refresh_token:${user.id}`,
                refreshToken,
                90 * 24 * 60 * 60
            );

            return {
                user: {
                    id: user.id,
                    email: user.email,
                    fullName: user.full_name,
                    role: user.role,
                    roleId: user.role_id,
                    phoneNumber: user.phone_number,
                    permissions,
                    department: userWithPermissions?.custom_role?.name || null,
                    custom_role: userWithPermissions?.custom_role || null
                },
                accessToken,
                refreshToken,
            };
        } else {
            // OTP login (6-digit standard across web & mobile)
            const otp = generateOTP(6);
            const otpExpiry = new Date(Date.now() + 10 * 60 * 1000);

            await prisma.user.update({
                where: { id: user.id },
                data: {
                    verification_otp: otp,
                    otp_expires_at: otpExpiry,
                }
            });

            console.log(`Login OTP for ${identifier}: ${otp}`);

            if (user.email && !user.email.endsWith('@snearal.customer')) {
                await this.emailService.sendLoginOTPEmail(user.email, otp, user.full_name);
            }

            return {
                message: 'OTP sent successfully. Please verify to login.',
                otp, // dev only
            };
        }
    }

    async verifyEmail(email: string, otp: string) {
        return this.verifyOtp(email, otp);
    }

    async verifyOtp(identifier: string, otp: string) {
        const user = await this.findUserByIdentifier(identifier);

        if (!user) {
            throw new BadRequestError('User not found');
        }

        if (user.is_deleted) {
            throw new BadRequestError('This account has been deleted or deactivated.');
        }

        if (user.email_verified || user.phone_verified) {
            // If already verified, just return success
            // return { message: 'Already verified' };
        }

        if (!user.verification_otp || !user.otp_expires_at) {
            throw new BadRequestError('No verification OTP found. Please request a new one.');
        }

        if (user.verification_otp.trim() !== otp.toString().trim()) {
            throw new BadRequestError('Invalid OTP');
        }

        if (new Date() > new Date(user.otp_expires_at)) {
            throw new BadRequestError('OTP has expired. Please request a new one.');
        }

        // Update user as verified
        await prisma.user.update({
            where: { id: user.id },
            data: {
                email_verified: true,
                phone_verified: true,
                verification_otp: null,
                otp_expires_at: null,
            },
        });

        // Fetch permissions if dynamic role exists
        const userWithPermissions = await prisma.user.findUnique({
            where: { id: user.id },
            include: {
                custom_role: {
                    include: {
                        permissions: {
                            include: {
                                permission: true
                            }
                        }
                    }
                }
            }
        });

        const permissions = userWithPermissions?.custom_role?.permissions.map(p => p.permission.name) || [];

        // Generate tokens since OTP verification is often the final step of login/register in mobile apps
        const accessToken = generateAccessToken({
            userId: user.id,
            role: user.role,
            email: user.email,
            permissions,
        });
        const refreshToken = generateRefreshToken(user.id);

        await setRedisValue(
            `refresh_token:${user.id}`,
            refreshToken,
            90 * 24 * 60 * 60
        );

        return {
            message: 'Verification successful',
            accessToken,
            refreshToken,
            user: {
                id: user.id,
                email: user.email,
                fullName: user.full_name,
                role: user.role,
                phoneNumber: user.phone_number,
            }
        };
    }

    async resendVerificationOTP(identifier: string) {
        const user = await this.findUserByIdentifier(identifier);

        if (!user) {
            throw new BadRequestError('User not found');
        }

        if (user.is_deleted) {
            throw new BadRequestError('This account has been deleted or deactivated.');
        }

        if (user.email_verified && user.phone_verified) {
            throw new BadRequestError('Account already verified');
        }

        // Generate new OTP (6-digit standard)
        const otp = generateOTP(6);
        const otpExpiry = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

        // Update user with new OTP
        await prisma.user.update({
            where: { id: user.id },
            data: {
                verification_otp: otp,
                otp_expires_at: otpExpiry,
            },
        });

        if (user.email && !user.email.endsWith('@snearal.customer')) {
            await this.emailService.sendVerificationEmail(user.email, otp, user.full_name);
        }
        console.log(`Resent Verification OTP for ${identifier}: ${otp}`);

        return { message: 'Verification code sent successfully', otp };
    }

    async forgotPassword(email: string) {
        const user = await prisma.user.findUnique({
            where: { email },
        });

        if (!user) {
            // Don't reveal if user exists
            return { message: 'If the email exists, a password reset code has been sent' };
        }

        // Generate OTP for password reset (6-digit standard)
        const otp = generateOTP(6);
        const otpExpiry = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

        // Update user with reset OTP
        await prisma.user.update({
            where: { id: user.id },
            data: {
                verification_otp: otp,
                otp_expires_at: otpExpiry,
            },
        });

        // Send password reset email
        await this.emailService.sendPasswordResetEmail(email, otp, user.full_name);
        console.log(`Password Reset OTP for ${email}: ${otp}`);

        return { message: 'If the email exists, a password reset code has been sent' };
    }

    async resetPassword(email: string, otp: string, newPassword: string) {
        const user = await prisma.user.findUnique({
            where: { email },
        });

        if (!user) {
            throw new BadRequestError('User not found');
        }

        if (user.is_deleted) {
            throw new BadRequestError('This account has been deleted or deactivated.');
        }

        if (user.verification_otp !== otp || !user.otp_expires_at) {
            throw new BadRequestError('No reset OTP found. Please request a new one.');
        }

        if (user.verification_otp !== otp) {
            throw new BadRequestError('Invalid OTP');
        }

        if (new Date() > new Date(user.otp_expires_at)) {
            throw new BadRequestError('OTP has expired. Please request a new one.');
        }

        // Hash new password
        const hashedPassword = await hashPassword(newPassword);

        // Update password and clear OTP
        await prisma.user.update({
            where: { id: user.id },
            data: {
                password: hashedPassword,
                verification_otp: null,
                otp_expires_at: null,
            },
        });

        // Invalidate all refresh tokens
        await deleteRedisValue(`refresh_token:${user.id}`);

        return { message: 'Password reset successfully' };
    }

    async refreshToken(refreshToken: string) {
        try {
            const decoded = verifyRefreshToken(refreshToken);

            // Check if token exists in Redis (only if Redis is available and stored token is present)
            const storedToken = await getRedisValue(`refresh_token:${decoded.userId}`);
            if (storedToken && storedToken !== refreshToken) {
                throw new UnauthorizedError('Invalid refresh token');
            }

            const user = await prisma.user.findUnique({
                where: { id: decoded.userId },
            });

            if (!user || user.is_deleted) {
                throw new UnauthorizedError('User not found or account deactivated');
            }

            // Fetch permissions for the new token
            const userWithPermissions = await prisma.user.findUnique({
                where: { id: user.id },
                include: {
                    custom_role: {
                        include: {
                            permissions: {
                                include: {
                                    permission: true
                                }
                            }
                        }
                    }
                }
            });

            const permissions = userWithPermissions?.custom_role?.permissions.map(p => p.permission.name) || [];

            // Generate new access token and rotated refresh token
            const newAccessToken = generateAccessToken({
                userId: user.id,
                role: user.role,
                email: user.email,
                permissions,
            });
            const newRefreshToken = generateRefreshToken(user.id);

            await setRedisValue(
                `refresh_token:${user.id}`,
                newRefreshToken,
                90 * 24 * 60 * 60
            );

            return { 
                accessToken: newAccessToken,
                refreshToken: newRefreshToken,
                token: newAccessToken,
            };
        } catch (error) {
            throw new UnauthorizedError('Invalid or expired refresh token');
        }
    }

    async logout(userId: string) {
        // Remove refresh token from Redis
        await deleteRedisValue(`refresh_token:${userId}`);
        return { message: 'Logout successful' };
    }

    async getProfile(userId: string) {
        const user = await prisma.user.findUnique({
            where: { id: userId },
            include: {
                profile: true,
                service_partner: {
                    include: { category: true, payout_methods: true }
                },
                business_partner: {
                    include: { category: true }
                },
                custom_role: {
                    include: {
                        permissions: {
                            include: {
                                permission: true
                            }
                        }
                    }
                },
                wallet: true,
            },
        });

        if (!user) {
            throw new BadRequestError('User not found');
        }

        if (user.is_deleted) {
            throw new BadRequestError('This account has been deleted or deactivated.');
        }

        // Calculate total earnings from transactions
        const earningsAggregate = await prisma.transaction.aggregate({
            where: {
                user_id: userId,
                type: 'BOOKING_PAYMENT',
                category: 'CREDIT',
                status: 'COMPLETED'
            },
            _sum: {
                amount: true
            }
        });
        const totalEarnings = earningsAggregate._sum.amount || 0;

        const u = user as any;
        const { password: _password, verification_otp: _verification_otp, otp_expires_at: _otp_expires_at, reset_otp: _reset_otp, ...userWithoutSensitive } = u;

        userWithoutSensitive.permissions = user.custom_role?.permissions?.map((p: any) => p.permission?.name) || [];
        userWithoutSensitive.department = user.custom_role?.name || null;

        // Calculate dynamic reviews / rating for the user
        const reviewAggregate = await prisma.review.aggregate({
            where: { reviewee_id: userId },
            _avg: { rating: true },
            _count: { rating: true },
        });
        const dynamicRating = reviewAggregate._avg.rating ? Number(reviewAggregate._avg.rating.toFixed(1)) : 5.0;
        const ratingCount = reviewAggregate._count.rating || 0;

        // Calculate dynamic rewards from completed referrals
        const rewardsAggregate = await prisma.referralTracking.aggregate({
            where: { referrer_user_id: userId, status: 'REWARDED' },
            _sum: { referrer_reward: true },
            _count: { id: true },
        });
        const pendingRewardsCount = await prisma.referralTracking.count({
            where: { referrer_user_id: userId, status: 'PENDING' },
        });
        const totalRewards = rewardsAggregate._sum.referrer_reward || 0;

        userWithoutSensitive.averageRating = dynamicRating;
        userWithoutSensitive.rating = dynamicRating;
        userWithoutSensitive.ratingCount = ratingCount;
        userWithoutSensitive.totalRewards = totalRewards;
        userWithoutSensitive.rewardsEarned = totalRewards;
        userWithoutSensitive.pendingRewards = pendingRewardsCount;
        userWithoutSensitive.walletBalance = user.wallet?.balance || 0;
        userWithoutSensitive.balance = user.wallet?.balance || 0;
        userWithoutSensitive.profileImage = user.profile?.avatar_url || null;
        userWithoutSensitive.avatarUrl = user.profile?.avatar_url || null;
        userWithoutSensitive.fullName = user.full_name;
        userWithoutSensitive.phoneNumber = user.phone_number;
        userWithoutSensitive.phone = user.phone_number;

        // Add profession/category name for dashboard
        if (user.role === 'SERVICE_PARTNER' && user.service_partner) {
            const spRaw = user.service_partner as any;
            const approvedCats = getEffectiveApprovedCategories(spRaw);
            const activeApprovedCats = getActiveApprovedCategories(spRaw);
            const pendingCats = dedupeIds(spRaw.pending_categories || []);
            const allCatIds = dedupeIds([
                spRaw.category_id,
                ...(spRaw.skill_categories || []),
                ...approvedCats,
                ...pendingCats,
            ]);
            const catRows = allCatIds.length > 0
                ? await prisma.category.findMany({
                    where: { id: { in: allCatIds } },
                    select: { id: true, name: true, icon_url: true },
                })
                : [];
            const catMap = new Map(catRows.map(c => [c.id, c]));

            userWithoutSensitive.profession = spRaw.category?.name || 'Partner';

            // Normalize service_partner object
            userWithoutSensitive.service_partner = {
                ...spRaw,
                total_earnings: totalEarnings,
                totalEarnings: totalEarnings,
                kycStatus: spRaw.kyc_status,
                availabilityStatus: spRaw.availability_status,
                totalBookings: spRaw.total_bookings,
                completedBookings: spRaw.completed_bookings,
                avgRating: spRaw.avg_rating,
                approvedCategories: approvedCats,
                approved_categories: approvedCats,
                activeApprovedCategories: activeApprovedCats,
                pendingCategories: pendingCats,
                pending_categories: pendingCats,
                identityKycApproved: Boolean(spRaw.identity_kyc_approved) || spRaw.kyc_status === 'APPROVED',
                categoryVerificationStatus: getCategoryVerificationStatus(spRaw),
                approvedCategoryDetails: approvedCats.map(id => catMap.get(id)).filter(Boolean),
                pendingCategoryDetails: pendingCats.map(id => catMap.get(id)).filter(Boolean),
            };
        } else if (user.role === 'BUSINESS_PARTNER' && user.business_partner) {
            userWithoutSensitive.profession = (user.business_partner as any).category?.name || 'Business';

            // Normalize business_partner object
            userWithoutSensitive.business_partner = {
                ...user.business_partner,
                total_earnings: totalEarnings,
                totalEarnings: totalEarnings,
                kycStatus: user.business_partner.kyc_status,
                // total_bookings is not a direct field on BusinessPartner model, 
                // but we can provide it if needed by counting relations. 
                // For now, let's just match the structure.
            };
        }

        return userWithoutSensitive;
    }

    async updateProfile(userId: string, data: any) {
        const user = await prisma.user.findUnique({
            where: { id: userId },
            include: { profile: true }
        });

        if (!user) {
            throw new BadRequestError('User not found');
        }

        if (user.is_deleted) {
            throw new BadRequestError('This account has been deleted or deactivated.');
        }

        const fullName = data.fullName || data.full_name || user.full_name;
        const phoneNumber = data.phoneNumber || data.phone_number || data.phone || user.phone_number;
        const email = data.email || user.email;

        // If email changed, check uniqueness
        if (data.email && data.email !== user.email) {
            const existing = await prisma.user.findFirst({
                where: { email: data.email, NOT: { id: userId } }
            });
            if (existing) {
                throw new BadRequestError('Email address already in use');
            }
        }

        // Update user core credentials
        await prisma.user.update({
            where: { id: userId },
            data: {
                full_name: fullName,
                phone_number: phoneNumber,
                email: email,
            },
        });

        // Resolve address and location parameters
        const address = data.address || data.location || user.profile?.address;
        const city = data.city || user.profile?.city;
        const state = data.state || user.profile?.state;
        const postalCode = data.postalCode || data.postal_code || data.pincode || user.profile?.postal_code;
        const bio = data.bio !== undefined ? data.bio : user.profile?.bio;
        const avatarUrl = data.avatarUrl || data.avatar_url || data.profile_pic || data.profileImage || data.profile_image || user.profile?.avatar_url;

        // Upsert profile record
        await prisma.profile.upsert({
            where: { user_id: userId },
            update: {
                address,
                city,
                state,
                postal_code: postalCode,
                avatar_url: avatarUrl,
                bio,
            },
            create: {
                user_id: userId,
                address,
                city,
                state,
                postal_code: postalCode,
                avatar_url: avatarUrl,
                bio,
            },
        });

        // If user is a Service Partner, update their service partner competencies and preferences
        const sp = await prisma.servicePartner.findUnique({
            where: { user_id: userId }
        });

        let categoryTransition: any = null;
        if (sp) {
            const spAny = sp as any;
            const spUpdateData: any = {};

            // Multi-skill categories
            let skillCategories = data.skillCategories || data.skill_categories;
            if (typeof skillCategories === 'string') {
                try {
                    skillCategories = JSON.parse(skillCategories);
                } catch {
                    skillCategories = skillCategories.split(',').map((s: string) => s.trim()).filter(Boolean);
                }
            }

            const explicitPrimaryCategory = data.category_id || data.categoryId;
            const categoriesProvided =
                (Array.isArray(skillCategories) && skillCategories.length > 0) || Boolean(explicitPrimaryCategory);

            if (categoriesProvided) {
                const requestedCategories = dedupeIds([
                    ...(Array.isArray(skillCategories) ? skillCategories : []),
                    explicitPrimaryCategory,
                ]);
                // Only fall back to existing primary if nothing was provided in the array
                const effectiveSelection = requestedCategories.length > 0
                    ? requestedCategories
                    : dedupeIds([spAny.category_id, ...(spAny.skill_categories || [])]);

                categoryTransition = computeCategoryVerificationTransition(effectiveSelection, spAny);

                spUpdateData.skill_categories = categoryTransition.normalizedSelected;
                spUpdateData.approved_categories = categoryTransition.approvedCategories;
                spUpdateData.pending_categories = categoryTransition.pendingCategories;
                spUpdateData.identity_kyc_approved = categoryTransition.identityKycApproved;
                spUpdateData.category_id = categoryTransition.primaryCategoryId;
                spUpdateData.kyc_status = categoryTransition.nextKycStatus;
                spUpdateData.availability_status = categoryTransition.nextAvailabilityStatus;
                spUpdateData.availability_before_category_lock = categoryTransition.nextAvailabilityBeforeLock;

                if (categoryTransition.clearRejectionReason) {
                    spUpdateData.kyc_rejection_reason = null;
                }
                if (categoryTransition.nextAvailabilityStatus === 'OFFLINE' && spAny.availability_status !== 'OFFLINE') {
                    spUpdateData.went_offline_at = new Date();
                } else if (categoryTransition.nextAvailabilityStatus === 'AVAILABLE' && spAny.availability_status !== 'AVAILABLE') {
                    spUpdateData.went_offline_at = null;
                    spUpdateData.shift_started_at = new Date();
                }
            }

            // Destination mode / Go to Home
            if (data.destinationModeActive !== undefined || data.destination_mode_active !== undefined) {
                spUpdateData.destination_mode_active = Boolean(data.destinationModeActive ?? data.destination_mode_active);
            }
            if (data.homeAddress !== undefined || data.home_address !== undefined) {
                spUpdateData.home_address = data.homeAddress ?? data.home_address;
            }
            if (data.homeLatitude !== undefined && data.homeLatitude !== null || data.home_latitude !== undefined && data.home_latitude !== null) {
                const latNum = Number(data.homeLatitude ?? data.home_latitude);
                if (Number.isFinite(latNum)) spUpdateData.home_latitude = latNum;
            }
            if (data.homeLongitude !== undefined && data.homeLongitude !== null || data.home_longitude !== undefined && data.home_longitude !== null) {
                const lngNum = Number(data.homeLongitude ?? data.home_longitude);
                if (Number.isFinite(lngNum)) spUpdateData.home_longitude = lngNum;
            }

            // Payout preferences
            if (data.autoTransferEnabled !== undefined || data.auto_transfer_enabled !== undefined) {
                spUpdateData.auto_transfer_enabled = Boolean(data.autoTransferEnabled ?? data.auto_transfer_enabled);
            }
            if (data.autoTransferSchedule || data.auto_transfer_schedule) {
                spUpdateData.auto_transfer_schedule = data.autoTransferSchedule || data.auto_transfer_schedule;
            }
            if (data.minimumPayoutThreshold !== undefined || data.minimum_payout_threshold !== undefined) {
                spUpdateData.minimum_payout_threshold = Number(data.minimumPayoutThreshold ?? data.minimum_payout_threshold);
            }

            // Generate referral code if missing
            if (!sp.referral_code) {
                const prefix = (user.full_name || 'PARTNER').replace(/[^a-zA-Z]/g, '').slice(0, 4).toUpperCase();
                const randomPart = Math.floor(1000 + Math.random() * 9000);
                spUpdateData.referral_code = `SN-${prefix}-${randomPart}`;
            }

            if (Object.keys(spUpdateData).length > 0) {
                await prisma.servicePartner.update({
                    where: { id: sp.id },
                    data: spUpdateData
                });
            }

            // Strictly synchronize PartnerService availability ONLY for active approved categories
            if (categoryTransition) {
                try {
                    const activeCatIds = categoryTransition.activeApprovedCategories;
                    // 1. Disable all services not belonging to an active approved category
                    if (activeCatIds.length === 0) {
                        await prisma.partnerService.updateMany({
                            where: { partner_id: sp.id },
                            data: { is_available: false },
                        });
                    } else {
                        await prisma.partnerService.updateMany({
                            where: {
                                partner_id: sp.id,
                                service: { category_id: { notIn: activeCatIds } },
                            },
                            data: { is_available: false },
                        });

                        // 2. Enable active services inside currently selected AND approved categories
                        const approvedServices = await prisma.service.findMany({
                            where: {
                                category_id: { in: activeCatIds },
                                is_active: true,
                            },
                            select: { id: true },
                        });

                        for (const s of approvedServices) {
                            await prisma.partnerService.upsert({
                                where: {
                                    service_id_partner_id: {
                                        service_id: s.id,
                                        partner_id: sp.id,
                                    },
                                },
                                update: { is_available: true },
                                create: {
                                    service_id: s.id,
                                    partner_id: sp.id,
                                    is_available: true,
                                },
                            }).catch(() => {});
                        }
                    }

                    // Notify partner/admin appropriately
                    if (categoryTransition.pendingCategories.length > 0 && categoryTransition.identityKycApproved) {
                        const { getIO } = await import('../socket/socket.server');
                        try {
                            const io = getIO();
                            io.of('/admin').emit('partner:category_verification_requested', {
                                partnerId: sp.id,
                                userId,
                                pendingCategories: categoryTransition.pendingCategories,
                                approvedCategories: categoryTransition.activeApprovedCategories,
                                categoryVerificationStatus: categoryTransition.categoryVerificationStatus,
                            });
                        } catch {
                            // Socket not initialized in unit tests
                        }
                    }
                } catch (syncErr) {
                    console.error('Failed to strictly sync partner services for categories:', syncErr);
                }
            }
        }

        const profile = await this.getProfile(userId);
        if (categoryTransition) {
            (profile as any).categoryVerificationTransition = {
                status: categoryTransition.categoryVerificationStatus,
                pendingCategories: categoryTransition.pendingCategories,
                activeApprovedCategories: categoryTransition.activeApprovedCategories,
                requiresReverification: categoryTransition.requiresReverification,
                restoredFromAccidentalChange: categoryTransition.restoredFromAccidentalChange,
                availabilityStatus: categoryTransition.nextAvailabilityStatus,
            };
        }
        return profile;
    }

    async changePassword(userId: string, oldPassword: string, newPassword: string) {
        const user = await prisma.user.findUnique({
            where: { id: userId },
        });

        if (!user) {
            throw new BadRequestError('User not found');
        }

        if (user.is_deleted) {
            throw new BadRequestError('This account has been deleted or deactivated.');
        }

        // Verify old password
        const isValidPassword = await comparePassword(oldPassword, user.password);
        if (!isValidPassword) {
            throw new BadRequestError('Current password is incorrect');
        }

        // Hash new password
        const hashedPassword = await hashPassword(newPassword);

        // Update password
        await prisma.user.update({
            where: { id: userId },
            data: { password: hashedPassword },
        });

        // Invalidate all refresh tokens for security
        await deleteRedisValue(`refresh_token:${userId}`);

        return { message: 'Password changed successfully. Please login again.' };
    }
}
