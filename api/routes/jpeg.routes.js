const express = require('express');
const { Storage } = require("@google-cloud/storage");
const logger = require('../../helpers/logger');
const { isSafeRelativeGcsPath } = require('../../helpers/path_guard');

const router = express.Router();

router.get(/^\/jpeg\/([a-zA-Z:/0-9._-]*\.(?:jpeg|jpg))$/, async function (req, res) {
    const imagePath = req.params[0];
    if (!isSafeRelativeGcsPath(imagePath)) {
        return res.status(400).send("Invalid file path");
    }

    try {
        const storage = new Storage({ projectId: process.env.GOOGLE_CLOUD_PROJECT });
        const bucket = storage.bucket(process.env.GCLOUD_STORAGE_BUCKET);
        const remoteFile = bucket.file(imagePath);
        const [metadata] = await remoteFile.getMetadata();
        if (metadata.contentType !== 'image/jpeg') {
            return res.status(400).send("This service only serves content that is image/jpeg for now");
        }

        // Create headers
        const headers = {
            "Content-Type": 'image/jpeg',
        };

        // HTTP Status 206 for Partial Content
        res.writeHead(206, headers);

        // create image read stream
        const imageStream = remoteFile.createReadStream();

        imageStream.on('error', (streamErr) => {
            logger.error('Image stream error:', streamErr);
            if (!res.headersSent) {
                res.status(500).send('Stream error');
            }
        });

        imageStream.on('end', () => {
            logger.debug('Image stream ended');
        });

        req.on('close', () => {
            imageStream.destroy();
        });

        // Stream the image to the client
        imageStream.pipe(res);
    } catch (err) {
        logger.error(err);
        if (!res.headersSent) {
            return res.status(404).send("File not found");
        }
    }
});

module.exports = router;
