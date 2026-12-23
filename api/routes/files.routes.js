const express = require('express');
const { Storage } = require("@google-cloud/storage");
const logger = require('../../helpers/logger');
const { isAllowedFilesDirPath } = require('../../helpers/path_guard');

const router = express.Router();

const MAX_FILES_LIMIT = 1000;

router.post(/^\/files\/([a-zA-Z:/0-9._-]*)$/, async function (req, res) {
    const dirPath = req.params[0].replace(/\/+$/, '');
    if (!isAllowedFilesDirPath(dirPath)) {
        return res.status(400).send("Invalid or disallowed directory path");
    }

    const { start, end, limit, pageToken } = req.body || {};

    if (
        typeof start !== 'string' ||
        typeof end !== 'string' ||
        limit === undefined
    ) {
        return res.status(400).send("Missing or invalid required parameters: start, end, or limit");
    }

    const parsedLimit = Number(limit);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > MAX_FILES_LIMIT) {
        return res.status(400).send(`limit must be an integer between 1 and ${MAX_FILES_LIMIT}`);
    }

    if (pageToken !== undefined && pageToken !== null && typeof pageToken !== 'string') {
        return res.status(400).send("Invalid pageToken");
    }

    const cursorLimit = 2000; // Maximum number of files to fetch per request to GCS
    let collectedFiles = [];
    let nextPageToken = pageToken || null;

    // Determine the common prefix between start and end
    const getCommonPrefix = (str1, str2) => {
        let i = 0;
        while (i < str1.length && i < str2.length && str1[i] === str2[i]) {
            i++;
        }
        return str1.substring(0, i);
    };
    const commonPrefix = getCommonPrefix(start, end);
    logger.debug(`Common prefix: ${commonPrefix}`);

    try {
        const storage = new Storage({ projectId: process.env.GOOGLE_CLOUD_PROJECT });
        const bucket = storage.bucket(process.env.GCLOUD_STORAGE_BUCKET);
        const fullStart = `${dirPath}/${start}`;
        const fullEnd = `${dirPath}/${end}`;

        // Loop to fetch files until the limit is reached or no more files are available
        do {
            logger.debug(`Fetching files with prefix: ${dirPath}/${commonPrefix}, pageToken: ${nextPageToken}`);
            const [files, query] = await bucket.getFiles({
                prefix: `${dirPath}/${commonPrefix}`, // Use the common prefix to narrow down results
                maxResults: cursorLimit,
                pageToken: nextPageToken,
            });

            logger.debug(`Fetched ${files.length} files`);

            // Filter files based on the start and end range
            const filteredFiles = files
                .map(file => {
                    logger.debug(`Processing file: ${file.name}`);
                    return file.name;
                })
                .filter(fileName => fileName.localeCompare(fullStart) >= 0 && fileName.localeCompare(fullEnd) <= 0);

            logger.debug(`Filtered down to ${filteredFiles.length} files within range ${start} to ${end}`);

            // Add filtered files to the collected list
            collectedFiles = collectedFiles.concat(filteredFiles);

            // Update the nextPageToken for the next iteration
            nextPageToken = query?.pageToken || null;

        } while (nextPageToken && collectedFiles.length < parsedLimit);

        // Trim the collected files to the requested limit
        const paginatedFiles = collectedFiles.slice(0, parsedLimit);

        logger.debug(`Returning ${paginatedFiles.length} files after pagination`);

        // Prepare the response
        const response = {
            files: paginatedFiles,
            nextPageToken: nextPageToken || null, // Include the next page token if available
        };

        return res.status(200).json(response);
    } catch (err) {
        logger.error(err);
        return res.status(500).send("Error retrieving files");
    }
});

module.exports = router;
