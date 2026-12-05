import prisma from '../config/database';
import { NotFoundError } from '../utils/errors';
import crypto from 'crypto';

export interface AddressData {
    id: string;
    type: string;
    address_line1: string;
    address_line2?: string;
    landmark?: string;
    city: string;
    state: string;
    postal_code: string;
    latitude?: number;
    longitude?: number;
    is_default: boolean;
    created_at: string;
}

export class AddressService {
    private async getProfile(userId: string) {
        let profile = await prisma.profile.findUnique({
            where: { user_id: userId }
        });

        if (!profile) {
            // Create a blank profile if it doesn't exist to store addresses
            profile = await prisma.profile.create({
                data: { user_id: userId }
            });
        }
        return profile;
    }

    private deterministicLegacyId(userId: string, rawSeed: string, index: number): string {
        const hash = crypto.createHash('sha256').update(`${userId}:${index}:${rawSeed}`).digest('hex');
        return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
    }

    private parseAddresses(addressField: string | null, userId: string): { addresses: AddressData[]; needsPersist: boolean } {
        if (!addressField) return { addresses: [], needsPersist: false };
        try {
            const parsed = JSON.parse(addressField);
            const rawList = Array.isArray(parsed)
                ? parsed
                : (parsed && typeof parsed === 'object' ? [parsed] : null);

            if (!rawList) {
                return {
                    addresses: [{
                        id: this.deterministicLegacyId(userId, String(addressField), 0),
                        type: 'Home',
                        address_line1: String(addressField),
                        city: 'Unknown',
                        state: 'Unknown',
                        postal_code: '000000',
                        is_default: true,
                        created_at: new Date().toISOString()
                    }],
                    needsPersist: true,
                };
            }

            let needsPersist = !Array.isArray(parsed);
            const normalized: AddressData[] = rawList.map((item: any, idx: number) => {
                const hasId = typeof item?.id === 'string' && item.id.trim().length > 0;
                if (!hasId || !item?.created_at) {
                    needsPersist = true;
                }
                return {
                    ...item,
                    id: hasId ? item.id : this.deterministicLegacyId(userId, JSON.stringify(item || {}), idx),
                    type: item?.type || 'Home',
                    address_line1: item?.address_line1 || item?.address || '',
                    city: item?.city || 'Unknown',
                    state: item?.state || 'Unknown',
                    postal_code: item?.postal_code || '000000',
                    is_default: Boolean(item?.is_default),
                    created_at: item?.created_at || new Date().toISOString(),
                };
            });

            return { addresses: normalized, needsPersist };
        } catch (e) {
            // If existing data is a plain string (old format), deterministically assign a persistent ID
            return {
                addresses: [{
                    id: this.deterministicLegacyId(userId, addressField, 0),
                    type: 'Home',
                    address_line1: addressField,
                    city: 'Unknown',
                    state: 'Unknown',
                    postal_code: '000000',
                    is_default: true,
                    created_at: new Date().toISOString()
                }],
                needsPersist: true,
            };
        }
    }

    async createAddress(userId: string, data: any) {
        const profile = await this.getProfile(userId);
        let { addresses } = this.parseAddresses(profile.address, userId);

        if (data.is_default) {
            addresses = addresses.map(a => ({ ...a, is_default: false }));
        }

        const newAddress: AddressData = {
            id: crypto.randomUUID(),
            type: data.type || 'Home',
            address_line1: data.address_line1,
            address_line2: data.address_line2,
            landmark: data.landmark,
            city: data.city,
            state: data.state,
            postal_code: data.postal_code,
            latitude: data.latitude,
            longitude: data.longitude,
            is_default: data.is_default || addresses.length === 0,
            created_at: new Date().toISOString()
        };

        addresses.push(newAddress);

        await prisma.profile.update({
            where: { user_id: userId },
            data: { address: JSON.stringify(addresses) }
        });

        return newAddress;
    }

    async getAddresses(userId: string) {
        const profile = await this.getProfile(userId);
        const { addresses, needsPersist } = this.parseAddresses(profile.address, userId);
        if (needsPersist && addresses.length > 0) {
            await prisma.profile.update({
                where: { user_id: userId },
                data: { address: JSON.stringify(addresses) }
            });
        }
        return addresses.sort((a, b) => 
            a.is_default === b.is_default ? 0 : a.is_default ? -1 : 1
        );
    }

    async updateAddress(addressId: string, userId: string, data: any) {
        const cleanId = typeof addressId === 'string' ? addressId.trim() : '';
        if (!cleanId) throw new NotFoundError('Address not found');

        const profile = await this.getProfile(userId);
        let { addresses } = this.parseAddresses(profile.address, userId);
        
        const index = addresses.findIndex(a => a.id === cleanId);
        if (index === -1) throw new NotFoundError('Address not found');

        const { id: _ignoredId, created_at: _ignoredCreatedAt, ...rest } = data || {};
        const sanitizedUpdates = Object.fromEntries(
            Object.entries(rest).filter(([, v]) => v !== undefined)
        );

        if (sanitizedUpdates.is_default) {
            addresses = addresses.map(a => ({ ...a, is_default: false }));
        }

        addresses[index] = {
            ...addresses[index],
            ...sanitizedUpdates,
            id: addresses[index].id,
            created_at: addresses[index].created_at,
        };

        await prisma.profile.update({
            where: { user_id: userId },
            data: { address: JSON.stringify(addresses) }
        });

        return addresses[index];
    }

    async deleteAddress(addressId: string, userId: string) {
        const cleanId = typeof addressId === 'string' ? addressId.trim() : '';
        if (!cleanId) throw new NotFoundError('Address not found');

        const profile = await this.getProfile(userId);
        const { addresses } = this.parseAddresses(profile.address, userId);
        
        const newAddresses = addresses.filter(a => a.id !== cleanId);
        if (newAddresses.length === addresses.length) throw new NotFoundError('Address not found');

        // If we deleted a default, make the first one left the default
        if (addresses.find(a => a.id === cleanId)?.is_default && newAddresses.length > 0) {
            newAddresses[0].is_default = true;
        }

        await prisma.profile.update({
            where: { user_id: userId },
            data: { address: JSON.stringify(newAddresses) }
        });

        return { message: 'Address removed successfully' };
    }
}
