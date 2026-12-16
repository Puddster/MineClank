// The page loads scripts, styles and data only from itself, plus Google Fonts and Minecraft skin images.
export const contentSecurityPolicy = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data: https://textures.minecraft.net",
    "connect-src 'self'",
    "worker-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'"
].join('; ');

const baseHeaders = {
    'Content-Security-Policy': contentSecurityPolicy,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()'
};

// HSTS only over HTTPS (directly or through a trusted proxy), so a plain-HTTP LAN install keeps working.
export function securityHeaders({ hsts = true } = {}) {
    return (request, response, next) => {
        response.set(baseHeaders);
        if (hsts && request.secure) response.set('Strict-Transport-Security', 'max-age=15552000');
        next();
    };
}
