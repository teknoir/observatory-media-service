'use strict';

/**
 * Validates a relative GCS object/directory path against traversal and control chars.
 */
function isSafeRelativeGcsPath(rawPath, { allowEmpty = false } = {}) {
    if (typeof rawPath !== 'string') {
        return false;
    }
    if (rawPath.length === 0) {
        return allowEmpty;
    }
    if (rawPath.length > 512) {
        return false;
    }
    if (rawPath.startsWith('/') || rawPath.includes('\\') || rawPath.includes('\0')) {
        return false;
    }
    const segments = rawPath.split('/');
    if (segments.some((seg) => seg === '..' || seg === '.')) {
        return false;
    }
    return true;
}

/**
 * Returns the configured Observatory prefix for directory listing (`/api/files/*`),
 * defaulting to `'media'` so callers cannot enumerate the entire teamspace bucket.
 */
function getAllowedFilesPrefix() {
    const configured = (process.env.ALLOWED_FILES_PREFIX || 'media').trim().replace(/^\/+|\/+$/g, '');
    return configured || 'media';
}

function isAllowedFilesDirPath(dirPath) {
    if (!isSafeRelativeGcsPath(dirPath, { allowEmpty: false })) {
        return false;
    }
    const normalized = dirPath.replace(/\/+$/, '');
    const prefix = getAllowedFilesPrefix();
    return normalized === prefix || normalized.startsWith(`${prefix}/`);
}

module.exports = {
    isSafeRelativeGcsPath,
    getAllowedFilesPrefix,
    isAllowedFilesDirPath,
};
