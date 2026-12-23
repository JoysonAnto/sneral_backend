import { Request, Response, NextFunction } from 'express';
import { ServiceService } from '../services/service.service';
import { successResponse } from '../utils/response';
import CloudinaryService from '../services/cloudinary.service';
import { sanitizeServiceNote } from '../utils/sanitize';

export class ServiceController {
    private serviceService: ServiceService;

    constructor() {
        this.serviceService = new ServiceService();
    }

    // Services
    getAllServices = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const result = await this.serviceService.getAllServices(req.query);
            res.json(
                successResponse(
                    result.services,
                    'Services retrieved successfully',
                    result.pagination
                )
            );
        } catch (error) {
            next(error);
        }
    };

    getServiceById = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const service = await this.serviceService.getServiceById(req.params.id);
            res.json(successResponse(service, 'Service retrieved successfully'));
        } catch (error) {
            next(error);
        }
    };

    createService = async (req: Request, res: Response, next: NextFunction) => {
        try {
            let imageUrl = req.body.imageUrl || req.body.image_url;
            let images: string[] = [];

            if (req.body.images) {
                if (Array.isArray(req.body.images)) {
                    images = [...req.body.images];
                } else {
                    try {
                        const parsed = JSON.parse(req.body.images);
                        images = Array.isArray(parsed) ? parsed : [req.body.images];
                    } catch {
                        images = [req.body.images];
                    }
                }
            }

            // Upload any files provided in FormData to Cloudinary
            const uploadedFiles = (req as any).files || ((req as any).file ? [(req as any).file] : []);
            let uploadedUrls: string[] = [];
            if (uploadedFiles && uploadedFiles.length > 0) {
                uploadedUrls = await Promise.all(
                    uploadedFiles.map((f: any) =>
                        CloudinaryService.uploadServiceImage(f.buffer, req.body.name || 'service')
                    )
                );
            }

            if (req.body.imageOrder) {
                try {
                    const orderList = JSON.parse(req.body.imageOrder);
                    if (Array.isArray(orderList)) {
                        images = orderList
                            .map((slot: string) => {
                                const match = /^__NEW_FILE_(\d+)__$/.exec(String(slot));
                                if (match) {
                                    return uploadedUrls[Number(match[1])] || null;
                                }
                                return typeof slot === 'string' && slot.trim() ? slot.trim() : null;
                            })
                            .filter((u: string | null): u is string => Boolean(u));
                        if (!imageUrl && images.length > 0) {
                            imageUrl = images[0];
                        }
                    } else if (uploadedUrls.length > 0) {
                        images = [...images, ...uploadedUrls];
                        if (!imageUrl) imageUrl = uploadedUrls[0];
                    }
                } catch {
                    if (uploadedUrls.length > 0) {
                        images = [...images, ...uploadedUrls];
                        if (!imageUrl) imageUrl = uploadedUrls[0];
                    }
                }
            } else if (uploadedUrls.length > 0) {
                images = [...images, ...uploadedUrls];
                if (!imageUrl && uploadedUrls.length > 0) {
                    imageUrl = uploadedUrls[0];
                }
            }

            if (imageUrl && !images.includes(imageUrl)) {
                images.unshift(imageUrl);
            }

            const categoryId = req.body.categoryId || req.body.category_id;
            const rawDisplayOrder = req.body.displayOrder !== undefined ? req.body.displayOrder : req.body.display_order;
            const parsedDisplayOrder = rawDisplayOrder !== undefined ? parseInt(rawDisplayOrder, 10) : 1;
            const displayOrder = isNaN(parsedDisplayOrder) ? 1 : Math.max(1, parsedDisplayOrder);

            const rawNote = req.body.note !== undefined ? req.body.note : undefined;
            const note = rawNote !== undefined ? sanitizeServiceNote(rawNote) : null;

            const pricingModel = req.body.pricingModel || req.body.pricing_model || 'TIME_BASED';
            const unitLabel = req.body.unitLabel !== undefined 
                ? req.body.unitLabel 
                : (req.body.unit_label !== undefined ? req.body.unit_label : (pricingModel === 'ORDER_BASED' ? 'Order' : 'hour'));

            const serviceData = {
                ...req.body,
                ...(categoryId && { categoryId, category_id: categoryId }),
                ...(imageUrl && { imageUrl, image_url: imageUrl }),
                images,
                pricingModel,
                pricing_model: pricingModel,
                unitLabel,
                unit_label: unitLabel,
                displayOrder,
                display_order: displayOrder,
                note,
                ...(req.body.allowsMultiplePartners !== undefined && {
                    allowsMultiplePartners: req.body.allowsMultiplePartners === 'true' || req.body.allowsMultiplePartners === true
                }),
                ...(req.body.allows_multiple_partners !== undefined && {
                    allowsMultiplePartners: req.body.allows_multiple_partners === 'true' || req.body.allows_multiple_partners === true
                }),
                ...(req.body.minPartners !== undefined && { minPartners: parseInt(req.body.minPartners, 10) }),
                ...(req.body.min_partners !== undefined && { minPartners: parseInt(req.body.min_partners, 10) }),
                ...(req.body.maxPartners !== undefined && { maxPartners: parseInt(req.body.maxPartners, 10) }),
                ...(req.body.max_partners !== undefined && { maxPartners: parseInt(req.body.max_partners, 10) }),
                ...(req.body.workerLabel !== undefined && { workerLabel: req.body.workerLabel }),
                ...(req.body.worker_label !== undefined && { workerLabel: req.body.worker_label }),
                ...(req.body.hasWarranty !== undefined && {
                    hasWarranty: req.body.hasWarranty === 'true' || req.body.hasWarranty === true
                }),
                ...(req.body.has_warranty !== undefined && {
                    hasWarranty: req.body.has_warranty === 'true' || req.body.has_warranty === true
                }),
                ...(req.body.warrantyDays !== undefined && { warrantyDays: parseInt(req.body.warrantyDays, 10) }),
                ...(req.body.warranty_days !== undefined && { warrantyDays: parseInt(req.body.warranty_days, 10) }),
                ...(req.body.warrantyNote !== undefined && { warrantyNote: req.body.warrantyNote }),
                ...(req.body.warranty_note !== undefined && { warrantyNote: req.body.warranty_note }),
                // Ensure numeric fields are converted (FormData sends everything as strings)
                ...(req.body.basePrice !== undefined && { basePrice: parseFloat(req.body.basePrice) }),
                ...(req.body.base_price !== undefined && { basePrice: parseFloat(req.body.base_price) }),
                duration: req.body.duration !== undefined && req.body.duration !== '' ? parseInt(req.body.duration, 10) : 60,
                ...(req.body.isActive !== undefined && {
                    isActive: req.body.isActive === 'true' || req.body.isActive === true
                }),
                ...(req.body.is_active !== undefined && {
                    isActive: req.body.is_active === 'true' || req.body.is_active === true
                }),
                ...(req.body.isRepeated !== undefined && {
                    isRepeated: req.body.isRepeated === 'true' || req.body.isRepeated === true
                }),
                ...(req.body.is_repeated !== undefined && {
                    isRepeated: req.body.is_repeated === 'true' || req.body.is_repeated === true
                }),
                ...(req.body.repeatedOrder !== undefined && {
                    repeatedOrder: parseInt(req.body.repeatedOrder, 10)
                }),
                ...(req.body.repeated_order !== undefined && {
                    repeatedOrder: parseInt(req.body.repeated_order, 10)
                }),
            };

            const service = await this.serviceService.createService(serviceData);
            res.status(201).json(successResponse(service, 'Service created successfully'));
        } catch (error) {
            next(error);
        }
    };

    updateService = async (req: Request, res: Response, next: NextFunction) => {
        try {
            let imageUrl = req.body.imageUrl || req.body.image_url;
            let images: string[] | undefined = undefined;

            if (req.body.images) {
                if (Array.isArray(req.body.images)) {
                    images = [...req.body.images];
                } else {
                    try {
                        const parsed = JSON.parse(req.body.images);
                        images = Array.isArray(parsed) ? parsed : [req.body.images];
                    } catch {
                        images = [req.body.images];
                    }
                }
            }

            // Upload any files provided in FormData to Cloudinary
            const uploadedFiles = (req as any).files || ((req as any).file ? [(req as any).file] : []);
            let uploadedUrls: string[] = [];
            if (uploadedFiles && uploadedFiles.length > 0) {
                uploadedUrls = await Promise.all(
                    uploadedFiles.map((f: any) =>
                        CloudinaryService.uploadServiceImage(f.buffer, req.body.name || 'service_update')
                    )
                );
            }

            if (req.body.imageOrder) {
                try {
                    const orderList = JSON.parse(req.body.imageOrder);
                    if (Array.isArray(orderList)) {
                        images = orderList
                            .map((slot: string) => {
                                const match = /^__NEW_FILE_(\d+)__$/.exec(String(slot));
                                if (match) {
                                    return uploadedUrls[Number(match[1])] || null;
                                }
                                return typeof slot === 'string' && slot.trim() ? slot.trim() : null;
                            })
                            .filter((u: string | null): u is string => Boolean(u));
                        imageUrl = images.length > 0 ? images[0] : null;
                    }
                } catch {
                    if (uploadedUrls.length > 0) {
                        images = [...(images || []), ...uploadedUrls];
                        if (!imageUrl && uploadedUrls.length > 0) {
                            imageUrl = uploadedUrls[0];
                        }
                    }
                }
            } else if (uploadedUrls.length > 0) {
                images = [...(images || []), ...uploadedUrls];
                if (!imageUrl && uploadedUrls.length > 0) {
                    imageUrl = uploadedUrls[0];
                }
            } else if (images !== undefined && images.length === 0 && !imageUrl) {
                imageUrl = null;
            }

            const categoryId = req.body.categoryId || req.body.category_id;
            const rawDisplayOrder = req.body.displayOrder !== undefined ? req.body.displayOrder : req.body.display_order;
            const parsedDisplayOrder = rawDisplayOrder !== undefined ? parseInt(rawDisplayOrder, 10) : undefined;
            const displayOrder = parsedDisplayOrder !== undefined && !isNaN(parsedDisplayOrder) ? Math.max(1, parsedDisplayOrder) : undefined;

            const rawNote = req.body.note !== undefined ? req.body.note : undefined;
            const note = rawNote !== undefined ? sanitizeServiceNote(rawNote) : undefined;

            const pricingModel = req.body.pricingModel !== undefined ? req.body.pricingModel : req.body.pricing_model;
            const unitLabel = req.body.unitLabel !== undefined ? req.body.unitLabel : req.body.unit_label;

            const updateData: any = {
                ...req.body,
                ...(categoryId && { categoryId, category_id: categoryId }),
                ...(imageUrl !== undefined && { imageUrl, image_url: imageUrl }),
                ...(images !== undefined && { images }),
                ...(pricingModel !== undefined && { pricingModel, pricing_model: pricingModel }),
                ...(unitLabel !== undefined && { unitLabel, unit_label: unitLabel }),
                ...(displayOrder !== undefined && { displayOrder, display_order: displayOrder }),
                ...(note !== undefined && { note }),
                ...(req.body.allowsMultiplePartners !== undefined && {
                    allowsMultiplePartners: req.body.allowsMultiplePartners === 'true' || req.body.allowsMultiplePartners === true
                }),
                ...(req.body.allows_multiple_partners !== undefined && {
                    allowsMultiplePartners: req.body.allows_multiple_partners === 'true' || req.body.allows_multiple_partners === true
                }),
                ...(req.body.minPartners !== undefined && { minPartners: parseInt(req.body.minPartners, 10) }),
                ...(req.body.min_partners !== undefined && { minPartners: parseInt(req.body.min_partners, 10) }),
                ...(req.body.maxPartners !== undefined && { maxPartners: parseInt(req.body.maxPartners, 10) }),
                ...(req.body.max_partners !== undefined && { maxPartners: parseInt(req.body.max_partners, 10) }),
                ...(req.body.workerLabel !== undefined && { workerLabel: req.body.workerLabel }),
                ...(req.body.worker_label !== undefined && { workerLabel: req.body.worker_label }),
                ...(req.body.hasWarranty !== undefined && {
                    hasWarranty: req.body.hasWarranty === 'true' || req.body.hasWarranty === true
                }),
                ...(req.body.has_warranty !== undefined && {
                    hasWarranty: req.body.has_warranty === 'true' || req.body.has_warranty === true
                }),
                ...(req.body.warrantyDays !== undefined && { warrantyDays: parseInt(req.body.warrantyDays, 10) }),
                ...(req.body.warranty_days !== undefined && { warrantyDays: parseInt(req.body.warranty_days, 10) }),
                ...(req.body.warrantyNote !== undefined && { warrantyNote: req.body.warrantyNote }),
                ...(req.body.warranty_note !== undefined && { warrantyNote: req.body.warranty_note }),
                // Ensure numeric fields are converted (FormData sends everything as strings)
                ...(req.body.basePrice !== undefined && { basePrice: parseFloat(req.body.basePrice) }),
                ...(req.body.base_price !== undefined && { basePrice: parseFloat(req.body.base_price) }),
                ...(req.body.duration !== undefined && req.body.duration !== '' && { duration: parseInt(req.body.duration, 10) }),
                ...(req.body.isActive !== undefined && {
                    isActive: req.body.isActive === 'true' || req.body.isActive === true
                }),
                ...(req.body.is_active !== undefined && {
                    isActive: req.body.is_active === 'true' || req.body.is_active === true
                }),
                ...(req.body.isRepeated !== undefined && {
                    isRepeated: req.body.isRepeated === 'true' || req.body.isRepeated === true
                }),
                ...(req.body.is_repeated !== undefined && {
                    isRepeated: req.body.is_repeated === 'true' || req.body.is_repeated === true
                }),
                ...(req.body.repeatedOrder !== undefined && {
                    repeatedOrder: parseInt(req.body.repeatedOrder, 10)
                }),
                ...(req.body.repeated_order !== undefined && {
                    repeatedOrder: parseInt(req.body.repeated_order, 10)
                }),
            };

            const service = await this.serviceService.updateService(
                req.params.id,
                updateData
            );
            res.json(successResponse(service, 'Service updated successfully'));
        } catch (error) {
            next(error);
        }
    };

    deleteService = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const result = await this.serviceService.deleteService(req.params.id);
            res.json(successResponse(result, (result as any).message || 'Operation successful'));
        } catch (error) {
            next(error);
        }
    };

    // Categories
    getAllCategories = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const result = await this.serviceService.getAllCategories(req.query);
            if (result && typeof result === 'object' && 'categories' in result) {
                res.json(
                    successResponse(
                        result.categories,
                        'Categories retrieved successfully',
                        result.pagination
                    )
                );
            } else {
                res.json(successResponse(result, 'Categories retrieved successfully'));
            }
        } catch (error) {
            next(error);
        }
    };

    createCategory = async (req: Request, res: Response, next: NextFunction) => {
        try {
            let iconUrl = req.body.iconUrl || req.body.icon_url;

            // If file uploaded, upload to Cloudinary
            if (req.file) {
                iconUrl = await CloudinaryService.uploadCategoryIcon(
                    req.file.buffer,
                    req.body.name || 'category'
                );
            }

            const displayOrder = req.body.displayOrder !== undefined
                ? parseInt(req.body.displayOrder)
                : (req.body.display_order !== undefined ? parseInt(req.body.display_order) : 0);

            const isActive = req.body.isActive !== undefined
                ? (req.body.isActive === 'true' || req.body.isActive === true)
                : (req.body.is_active !== undefined ? (req.body.is_active === 'true' || req.body.is_active === true) : true);

            const categoryData = {
                ...req.body,
                iconUrl,
                displayOrder,
                isActive,
            };

            const category = await this.serviceService.createCategory(categoryData);
            res.status(201).json(successResponse(category, 'Category created successfully'));
        } catch (error) {
            next(error);
        }
    };

    updateCategory = async (req: Request, res: Response, next: NextFunction) => {
        try {
            let iconUrl: string | null | undefined = req.body.iconUrl || req.body.icon_url;
            const shouldClearIcon = req.body.clearIcon === 'true' || req.body.iconUrl === '' || req.body.icon_url === '';

            // If file uploaded, upload to Cloudinary
            if (req.file) {
                iconUrl = await CloudinaryService.uploadCategoryIcon(
                    req.file.buffer,
                    req.body.name || 'category_update'
                );
            } else if (shouldClearIcon) {
                iconUrl = null;
            }

            const updateData: any = {
                ...req.body,
                ...(iconUrl !== undefined && { iconUrl }),
                ...(req.body.displayOrder !== undefined && { displayOrder: parseInt(req.body.displayOrder) }),
                ...(req.body.display_order !== undefined && { displayOrder: parseInt(req.body.display_order) }),
                ...(req.body.isActive !== undefined && {
                    isActive: req.body.isActive === 'true' || req.body.isActive === true
                }),
                ...(req.body.is_active !== undefined && {
                    isActive: req.body.is_active === 'true' || req.body.is_active === true
                }),
                ...(req.body.isRepeated !== undefined && {
                    isRepeated: req.body.isRepeated === 'true' || req.body.isRepeated === true
                }),
                ...(req.body.is_repeated !== undefined && {
                    isRepeated: req.body.is_repeated === 'true' || req.body.is_repeated === true
                }),
                ...(req.body.repeatedOrder !== undefined && {
                    repeatedOrder: parseInt(req.body.repeatedOrder, 10)
                }),
                ...(req.body.repeated_order !== undefined && {
                    repeatedOrder: parseInt(req.body.repeated_order, 10)
                }),
            };

            const category = await this.serviceService.updateCategory(
                req.params.id,
                updateData
            );
            res.json(successResponse(category, 'Category updated successfully'));
        } catch (error) {
            next(error);
        }
    };

    deleteCategory = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const result = await this.serviceService.deleteCategory(req.params.id);
            res.json(successResponse(result, (result as any).message || 'Category deleted successfully'));
        } catch (error) {
            next(error);
        }
    };

    // Location-based Pricing
    getServiceWithLocationPricing = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const service = await this.serviceService.getServiceWithLocationPricing(req.params.id);
            res.json(successResponse(service, 'Service with location pricing retrieved successfully'));
        } catch (error) {
            next(error);
        }
    };

    setLocationPricing = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const pricingData = {
                ...req.body,
                ...(req.body.price !== undefined && { price: parseFloat(req.body.price) }),
            };

            const pricing = await this.serviceService.setLocationPricing(
                req.params.id,
                pricingData
            );
            res.status(201).json(successResponse(pricing, 'Location pricing set successfully'));
        } catch (error) {
            next(error);
        }
    };

    deleteLocationPricing = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const result = await this.serviceService.deleteLocationPricing(
                req.params.id,
                req.params.pricingId
            );
            res.json(successResponse(result, (result as any).message || 'Operation successful'));
        } catch (error) {
            next(error);
        }
    };

    getServicePrice = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { stateId, districtId, areaId } = req.query;
            const priceInfo = await this.serviceService.getServicePrice(
                req.params.id,
                {
                    stateId: stateId as string | undefined,
                    districtId: districtId as string | undefined,
                    areaId: areaId as string | undefined,
                }
            );
            res.json(successResponse(priceInfo, 'Service price retrieved successfully'));
        } catch (error) {
            next(error);
        }
    };

    getFeaturedServices = async (_req: Request, res: Response, next: NextFunction) => {
        try {
            const services = await this.serviceService.getFeaturedServices();
            res.json(successResponse(services, 'Featured services retrieved successfully'));
        } catch (error) {
            next(error);
        }
    };

    getRepeatedServices = async (_req: Request, res: Response, next: NextFunction) => {
        try {
            const services = await this.serviceService.getRepeatedServices();
            res.json(successResponse(services, 'Repeated services retrieved successfully'));
        } catch (error) {
            next(error);
        }
    };

    updateRepeatedServicesBulk = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const serviceIds: string[] = req.body.serviceIds || req.body.service_ids || [];
            const result = await this.serviceService.updateRepeatedServicesBulk(serviceIds);
            res.json(successResponse(result, 'Repeated services updated successfully'));
        } catch (error) {
            next(error);
        }
    };

    getPopularServices = async (_req: Request, res: Response, next: NextFunction) => {
        try {
            const services = await this.serviceService.getPopularServices();
            res.json(successResponse(services, 'Popular services retrieved successfully'));
        } catch (error) {
            next(error);
        }
    };

    getServicePackages = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const packages = await this.serviceService.getServicePackages(req.params.id);
            res.json(successResponse(packages, 'Service packages retrieved successfully'));
        } catch (error) {
            next(error);
        }
    };

    createServicePackage = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const pkg = await this.serviceService.createServicePackage(req.params.id, req.body);
            res.status(201).json(successResponse(pkg, 'Service package created successfully'));
        } catch (error) {
            next(error);
        }
    };

    updateServicePackage = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const pkg = await this.serviceService.updateServicePackage(req.params.packageId, req.body);
            res.json(successResponse(pkg, 'Service package updated successfully'));
        } catch (error) {
            next(error);
        }
    };

    saveBulkServicePackages = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const packages = req.body.packages || req.body;
            const result = await this.serviceService.saveBulkServicePackages(req.params.id, packages);
            res.json(successResponse(result, 'Service packages saved successfully'));
        } catch (error) {
            next(error);
        }
    };

    deleteServicePackage = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const result = await this.serviceService.deleteServicePackage(req.params.packageId);
            res.json(successResponse(result, 'Service package deleted successfully'));
        } catch (error) {
            next(error);
        }
    };

    getPublicEarningsPamphlet = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const categoryId = typeof req.query.categoryId === 'string' ? req.query.categoryId : undefined;
            const rawIds = typeof req.query.categoryIds === 'string'
                ? req.query.categoryIds.split(',').map(s => s.trim()).filter(Boolean)
                : undefined;
            const pamphlet = await this.serviceService.getEarningsPamphlet({
                categoryId,
                categoryIds: rawIds,
            });
            res.json(successResponse(pamphlet, 'Service earnings pamphlet retrieved successfully'));
        } catch (error) {
            next(error);
        }
    };

    getPartnerEarningsPamphlet = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const categoryId = typeof req.query.categoryId === 'string' ? req.query.categoryId : undefined;
            const rawIds = typeof req.query.categoryIds === 'string'
                ? req.query.categoryIds.split(',').map(s => s.trim()).filter(Boolean)
                : undefined;
            const pamphlet = await this.serviceService.getEarningsPamphlet({
                categoryId,
                categoryIds: rawIds,
                userId: req.user?.userId,
            });
            res.json(successResponse(pamphlet, 'Partner service earnings pamphlet retrieved successfully'));
        } catch (error) {
            next(error);
        }
    };
}

