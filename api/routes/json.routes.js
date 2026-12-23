const express = require('express');
const { Storage } = require("@google-cloud/storage");
const logger = require('../../helpers/logger');
const { isSafeRelativeGcsPath } = require('../../helpers/path_guard');

const router = express.Router();

router.get(/^\/json\/([a-zA-Z:/0-9._-]*\.json)$/, async function (req, res) {
    // get annotation file metadata and size
    const annotationsPath = req.params[0];
    if (!isSafeRelativeGcsPath(annotationsPath)) {
        return res.status(400).send("Invalid file path");
    }

    try {
        const storage = new Storage({ projectId: process.env.GOOGLE_CLOUD_PROJECT });
        const bucket = storage.bucket(process.env.GCLOUD_STORAGE_BUCKET);
        const remoteFile = bucket.file(annotationsPath);
        const [metadata] = await remoteFile.getMetadata();
        if (metadata.contentType !== 'application/json') {
            return res.status(400).send("This service only serves content that is application/json for now");
        }

        // Create headers
        const headers = {
            "Content-Type": 'application/json',
        };

        // HTTP Status 206 for Partial Content
        res.writeHead(206, headers);

        // create read stream for this annotations file
        const annotationsStream = remoteFile.createReadStream();

        annotationsStream.on('error', (streamErr) => {
            logger.error('JSON stream error:', streamErr);
            if (!res.headersSent) {
                res.status(500).send('Stream error');
            }
        });

        annotationsStream.on('end', () => {
            logger.debug('JSON stream ended');
        });

        req.on('close', () => {
            annotationsStream.destroy();
        });

        // Stream the annotation file to the client
        annotationsStream.pipe(res);
    } catch (err) {
        logger.error(err);
        if (!res.headersSent) {
            return res.status(404).send("File not found");
        }
    }
});

module.exports = router;
