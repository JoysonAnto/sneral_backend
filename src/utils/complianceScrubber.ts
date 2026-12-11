const SENSITIVE_EXACT_KEYS = new Set([
    'pin',
    'ip',
    'lat',
    'lng',
    'dob',
    'auth',
    'pan',
    'otp',
    'cvv',
    'cvc',
    'upi',
    'vpa',
]);

const SENSITIVE_SUBSTRINGS = [
    'password',
    'passwd',
    'secret',
    'token',
    'authorization',
    'cookie',
    'apikey',
    'paymentsession',
    'sessionid',
    'signature',
    'mpin',
    'cardnumber',
    'pannumber',
    'pancard',
    'aadhaar',
    'aadhar',
    'gstin',
    'ifsc',
    'bankaccount',
    'accountnumber',
    'upiid',
    'vpa',
    'beneficiary',
    'kycdocument',
    'documenturl',
    'selfie',
    'phone',
    'mobile',
    'email',
    'fullname',
    'address',
    'street',
    'landmark',
    'pincode',
    'latitude',
    'longitude',
    'ipaddress',
    'clientip',
    'remoteaddress',
    'customername',
    'customerphone',
    'customeremail',
];

const SAFE_HEADER_ALLOWLIST = new Set([
    'content-type',
    'content-length',
    'accept',
    'user-agent',
    'x-request-id',
    'x-correlation-id',
    'x-forwarded-proto',
    'host',
]);

const QUERY_PARAM_SECRET_REGEX =
    /([?&])(token|access_token|refresh_token|id_token|otp|pin|secret|password|key|api_key|apikey|payment_session_id|signature|phone|mobile|email)=([^&#\s]*)/gi;
const BEARER_REGEX = /Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi;
const JWT_REGEX = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?\b/g;
const EMAIL_REGEX = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const UPI_VPA_REGEX =
    /(^|[^\w.-])([A-Za-z0-9._-]+@(?:okaxis|oksbi|okicici|okhdfcbank|ybl|ibl|axl|paytm|upi|apl|fbl|waicici|wahdfcbank|wasbi|waaxis|freecharge|ikwik|pingpay|kotak|sbi|icici|hdfc|axisbank|indus|barodampay))\b/gi;
const PAN_REGEX = /\b[A-Z]{5}[0-9]{4}[A-Z]\b/g;
const CARD_REGEX =
    /(^|[^\w-])((?:4\d{3}|5[1-5]\d{2}|6\d{3}|3[47]\d{2})[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{1,4}|\d{4}[\s-]\d{4}[\s-]\d{4}[\s-]\d{1,7})(?=$|[^\w-])/g;
const AADHAAR_REGEX = /(^|[^\w-])([2-9]\d{3}[\s-]?\d{4}[\s-]?\d{4})(?=$|[^\w-])/g;
const PHONE_REGEX = /(^|[^\w-])(?:\+?91[\s-]?)?([6-9]\d{9})(?=$|[^\w-])/g;

export function isSensitiveKey(key: string): boolean {
    const normalized = key.toLowerCase().replace(/[-_\s]/g, '');
    if (SENSITIVE_EXACT_KEYS.has(normalized)) {
        return true;
    }
    return SENSITIVE_SUBSTRINGS.some((sub) => normalized.includes(sub));
}

export function scrubString(input: string): string {
    if (!input) return input;

    return input
        .replace(BEARER_REGEX, 'Bearer [REDACTED_TOKEN]')
        .replace(JWT_REGEX, '[REDACTED_JWT]')
        .replace(QUERY_PARAM_SECRET_REGEX, '$1$2=[REDACTED]')
        .replace(EMAIL_REGEX, '[REDACTED_EMAIL]')
        .replace(UPI_VPA_REGEX, '$1[REDACTED_UPI]')
        .replace(PAN_REGEX, '[REDACTED_PAN]')
        .replace(CARD_REGEX, '$1[REDACTED_CARD]')
        .replace(AADHAAR_REGEX, '$1[REDACTED_AADHAAR]')
        .replace(PHONE_REGEX, '$1[REDACTED_PHONE]');
}

export function scrubSensitiveData(
    value: unknown,
    depth = 0,
    seen = new WeakSet<object>()
): unknown {
    if (value === null || value === undefined) {
        return value;
    }
    if (typeof value === 'string') {
        return scrubString(value);
    }
    if (typeof value === 'number' || typeof value === 'boolean') {
        return value;
    }
    if (value instanceof Date) {
        return value.toISOString();
    }
    if (value instanceof Error) {
        return {
            name: value.name,
            message: scrubString(value.message),
            stack: value.stack ? scrubString(value.stack) : undefined,
        };
    }
    if (typeof value !== 'object') {
        return String(value);
    }
    if (depth >= 8) {
        return '[TRUNCATED]';
    }
    if (seen.has(value as object)) {
        return '[CIRCULAR]';
    }
    seen.add(value as object);

    if (Array.isArray(value)) {
        return value.slice(0, 50).map((item) => scrubSensitiveData(item, depth + 1, seen));
    }

    const result: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
        if (isSensitiveKey(key)) {
            result[key] = '[REDACTED]';
        } else {
            result[key] = scrubSensitiveData(val, depth + 1, seen);
        }
    }
    return result;
}

export function sanitizeHeaders(headers?: Record<string, unknown>): Record<string, unknown> {
    if (!headers || typeof headers !== 'object') {
        return {};
    }
    const clean: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(headers)) {
        const lower = key.toLowerCase();
        if (SAFE_HEADER_ALLOWLIST.has(lower)) {
            clean[lower] = typeof val === 'string' ? scrubString(val) : scrubSensitiveData(val);
        }
    }
    return clean;
}

export function scrubSentryBreadcrumb(breadcrumb: any): any {
    if (!breadcrumb) return null;
    if (breadcrumb.message) {
        breadcrumb.message = scrubString(breadcrumb.message);
    }
    if (breadcrumb.data) {
        breadcrumb.data = scrubSensitiveData(breadcrumb.data) as Record<string, unknown>;
    }
    return breadcrumb;
}

export function scrubSentryEvent(event: any): any {
    if (!event) return null;

    if (event.message) {
        event.message = scrubString(event.message);
    }

    if (event.user) {
        event.user = event.user.id ? { id: String(event.user.id) } : undefined;
    }

    if (event.request) {
        if (event.request.url) {
            event.request.url = scrubString(String(event.request.url));
        }
        if (typeof event.request.query_string === 'string') {
            event.request.query_string = scrubString(event.request.query_string);
        } else if (event.request.query_string) {
            event.request.query_string = scrubSensitiveData(event.request.query_string);
        }
        event.request.headers = sanitizeHeaders(event.request.headers);
        delete event.request.cookies;
        delete event.request.env;
        if (event.request.data !== undefined) {
            event.request.data = scrubSensitiveData(event.request.data);
        }
    }

    if (event.extra) {
        event.extra = scrubSensitiveData(event.extra);
    }
    if (event.contexts) {
        event.contexts = scrubSensitiveData(event.contexts);
    }
    if (event.tags) {
        event.tags = scrubSensitiveData(event.tags);
    }
    if (Array.isArray(event.breadcrumbs)) {
        event.breadcrumbs = event.breadcrumbs.map((b: any) => scrubSentryBreadcrumb({ ...b }));
    }
    if (event.exception?.values && Array.isArray(event.exception.values)) {
        event.exception.values = event.exception.values.map((ex: any) => ({
            ...ex,
            value: typeof ex.value === 'string' ? scrubString(ex.value) : ex.value,
        }));
    }

    return event;
}
