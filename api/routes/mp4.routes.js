const express = require('express');
const { Storage } = require("@google-cloud/storage");
const { spawn } = require('child_process');
const { DateTime } = require('luxon');
const { PassThrough } = require('stream');
const { MP4BufferingStream } = require('../../helpers/mp_buffering_stream');
const logger = require('../../helpers/logger');
const { isSafeRelativeGcsPath } = require('../../helpers/path_guard');
const { query, validationResult } = require('express-validator');

const router = express.Router();

const isDebug = (process.env.LOG_LEVEL || '').toLowerCase() === 'debug';
const SAFE_DRAWTEXT_LABEL_RE = /^[A-Za-z0-9 _.-]*$/;

function getMaxConcurrentFfmpeg() {
    const parsed = parseInt(process.env.MAX_CONCURRENT_FFMPEG || '4', 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 4;
}

let activeFfmpegJobs = 0;

function getActiveFfmpegJobs() {
    return activeFfmpegJobs;
}

function buildDrawtextFilter({ location, camera, startTimestampMs, offset }) {
    const locationY = location ? 10 : null;
    const cameraY = camera ? (location ? 48 : 10) : null;
    const timestampY = (location || camera) ? (camera ? 86 : 48) : 10;

    return (
        (location
            ? `drawtext=expansion=none:text='${location}'` +
              `:x=10:y=${locationY}:fontsize=24:fontcolor=white` +
              `:box=1:boxcolor=black@0.5:boxborderw=10,`
            : '') +
        (camera
            ? `drawtext=expansion=none:text='${camera}'` +
              `:x=10:y=${cameraY}:fontsize=24:fontcolor=white` +
              `:box=1:boxcolor=black@0.5:boxborderw=10,`
            : '') +
        `drawtext=` +
        `expansion=strftime` +
        `:basetime=${startTimestampMs * 1000}` +
        `:text='%Y-%m-%d %H\\:%M\\:%S ${offset}'` +
        `:x=10:y=${timestampY}` +
        `:fontcolor=white` +
        `:box=1:boxcolor=black@0.5:boxborderw=10` +
        `:fontsize=24`
    );
}

router.get(/^\/mp4\/([a-zA-Z:/0-9._-]*\.mp4)$/, async function (req, res) {
    // Ensure there is a range given for the video (that it is being streamed)
    const range = req.headers.range;
    if (!range) {
        logger.warn("Range header missing");
        return res.status(400).send("Requires Range header");
    }

    const rangeMatch = /^bytes=(\d+)-(\d*)$/.exec(String(range).trim());
    if (!rangeMatch) {
        logger.warn("Invalid Range header");
        return res.status(416).send("Invalid Range header");
    }

    // get video metadata and size
    const videoPath = req.params[0];
    if (!isSafeRelativeGcsPath(videoPath)) {
        return res.status(400).send("Invalid file path");
    }

    try {
        const storage = new Storage({
            projectId: process.env.GOOGLE_CLOUD_PROJECT,
            ...(process.env.GOOGLE_APPLICATION_CREDENTIALS ? { keyFilename: process.env.GOOGLE_APPLICATION_CREDENTIALS } : {})
        });
        const bucket = storage.bucket(process.env.GCLOUD_STORAGE_BUCKET);
        const remoteFile = bucket.file(videoPath);
        const [metadata] = await remoteFile.getMetadata();
        if (metadata.contentType !== 'video/mp4') {
            return res.status(400).send("This service only serves content that is video/mp4 for now");
        }
        const videoSize = Number(metadata.size);
        if (!Number.isFinite(videoSize) || videoSize <= 0) {
            return res.status(404).send("File not found");
        }

        // Parse Range (e.g. "bytes=32324-" or "bytes=0-1023")
        const CHUNK_SIZE = 10 ** 6; // 1MB
        const start = Number(rangeMatch[1]);
        const requestedEnd = rangeMatch[2] ? Number(rangeMatch[2]) : start + CHUNK_SIZE;
        if (start >= videoSize || requestedEnd < start) {
            res.setHeader("Content-Range", `bytes */${videoSize}`);
            return res.status(416).send("Range Not Satisfiable");
        }
        const end = Math.min(requestedEnd, start + CHUNK_SIZE, videoSize - 1);

        // Create headers
        const contentLength = end - start + 1;
        const headers = {
            "Content-Range": `bytes ${start}-${end}/${videoSize}`,
            "Accept-Ranges": "bytes",
            "Content-Length": contentLength,
            "Content-Type": "video/mp4",
        };

        // HTTP Status 206 for Partial Content
        res.writeHead(206, headers);

        // create video read stream for this particular chunk
        const videoStream = remoteFile.createReadStream({ start, end });

        videoStream.on('error', (streamErr) => {
            logger.error('Video stream error:', streamErr);
            if (!res.headersSent) {
                res.status(500).send('Stream error');
            }
        });

        videoStream.on('end', () => {
            logger.debug('Video stream ended');
        });

        req.on('close', () => {
            videoStream.destroy();
        });

        // Stream the video chunk to the client
        videoStream.pipe(res);
    } catch (err) {
        logger.error(err);
        if (!res.headersSent) {
            return res.status(404).send("File not found");
        }
    }
});

// Validation rules for annotated mp4 endpoint
const annotatedMp4Validation = [
    query('timestamp')
        .exists().withMessage('Missing required query parameter: timestamp')
        .isLength({ max: 50 }).withMessage('Timestamp parameter too long (max 50 characters)')
        .isISO8601().withMessage('Invalid timestamp format. Use ISO 8601 format (e.g., 2025-09-13T00:02:31.629Z)'),
    query('timezone')
        .optional()
        .isLength({ max: 50 }).withMessage('Timezone parameter too long (max 50 characters)')
        .custom((value) => {
            // Validate timezone using luxon
            try {
                const testDate = DateTime.now().setZone(value);
                return testDate.isValid;
            } catch {
                return false;
            }
        }).withMessage('Invalid timezone'),
    query('location')
        .optional()
        .isLength({ max: 50 }).withMessage('Location parameter too long (max 50 characters)')
        .matches(SAFE_DRAWTEXT_LABEL_RE).withMessage('Location contains disallowed characters'),
    query('camera')
        .optional()
        .isLength({ max: 50 }).withMessage('Camera parameter too long (max 50 characters)')
        .matches(SAFE_DRAWTEXT_LABEL_RE).withMessage('Camera contains disallowed characters')
];

router.get(/^\/annotated\/mp4\/([a-zA-Z:/0-9._-]*\.mp4)$/, annotatedMp4Validation, async function (req, res) {
    // Check validation results
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
        return res.status(400).json({ errors: errors.array() });
    }

    const videoPath = req.params[0];
    if (!isSafeRelativeGcsPath(videoPath)) {
        return res.status(400).send("Invalid file path");
    }

    const { timestamp, timezone, location, camera } = req.query;

    logger.info(`Requesting annotated video ${videoPath} at ${timestamp} (${timezone || 'UTC'}, location: ${location}, camera: ${camera})`);

    if (activeFfmpegJobs >= getMaxConcurrentFfmpeg()) {
        logger.warn(`Rejecting annotated video request: concurrency limit (${getMaxConcurrentFfmpeg()}) reached`);
        return res.status(503).send("Video processing busy, please retry later");
    }

    activeFfmpegJobs += 1;
    let slotReleased = false;
    const releaseSlot = () => {
        if (!slotReleased) {
            slotReleased = true;
            activeFfmpegJobs = Math.max(0, activeFfmpegJobs - 1);
        }
    };

    try {
        const storage = new Storage({
            projectId: process.env.GOOGLE_CLOUD_PROJECT,
            ...(process.env.GOOGLE_APPLICATION_CREDENTIALS ? { keyFilename: process.env.GOOGLE_APPLICATION_CREDENTIALS } : {})
        });
        const bucket = storage.bucket(process.env.GCLOUD_STORAGE_BUCKET);
        const remoteFile = bucket.file(videoPath);

        // Check if the file exists and get metadata
        const [metadata] = await remoteFile.getMetadata();
        if (metadata.contentType !== 'video/mp4') {
            releaseSlot();
            return res.status(400).send("This service only serves content that is video/mp4 for now");
        }

        // Parse the provided timestamp (already validated by express-validator)
        let startTimestamp = DateTime.fromISO(timestamp, { zone: 'utc' }); // Parse as UTC by default

        // Convert to the specified timezone if provided (already validated by express-validator)
        let offset = "(\\+00\\:00)";
        if (timezone) {
            startTimestamp = startTimestamp.setZone(timezone);
            // Calculate offset in (+/-hh:mm) format
            const offsetMinutes = startTimestamp.offset; // Offset in minutes
            const sign = offsetMinutes >= 0 ? '+' : '-'; // Determine the sign
            const hours = Math.floor(Math.abs(offsetMinutes) / 60).toString().padStart(2, '0'); // Hours part
            const minutes = (Math.abs(offsetMinutes) % 60).toString().padStart(2, '0'); // Minutes part
            offset = `(\\${sign}${hours}\\:${minutes})`; // Format as (+/-hh:mm) and escape for FFmpeg drawtext
        }

        // Convert the timestamp to milliseconds for the specified timezone
        const startTimestampMs = startTimestamp.toMillis() + (startTimestamp.offset * 60 * 1000);

        // Create a read stream from GCS
        const videoStream = remoteFile.createReadStream({
            highWaterMark: 2 * 1024 * 1024  // 2MB chunks instead of default 16KB
        });

        // Timeout configuration
        const STREAM_TIMEOUT = 30000; // 30 seconds timeout

        // Create placeholder for clearAllTimeouts function
        // that is defined later to avoid hoisting issues
        let clearAllTimeouts = () => {};
        let ffmpeg;

        // Function to cleanup pipeline
        const cleanupPipeline = () => {
            clearAllTimeouts();
            if (videoStream && !videoStream.destroyed) {
                videoStream.destroy();
            }
            if (ffmpeg && !ffmpeg.killed) {
                ffmpeg.kill('SIGKILL');
            }
            releaseSlot();
        };

        // Function to handle timeout
        const handleTimeout = (reason) => {
            logger.error(`Stream timeout: ${reason}`);
            if (!res.headersSent) {
                res.status(504).send("Stream timeout");
            } else {
                res.destroy(); // Force close the connection
            }
            cleanupPipeline();
        };

        // Track last activity timestamps
        let lastGcsActivity = Date.now();
        let lastResponseActivity = Date.now();

        // Check for timeouts every 30 seconds
        const timeoutCheckInterval = setInterval(() => {
            const now = Date.now();

            // Check if BOTH stages are idle for more than 30 seconds
            // It's OK if one stage is idle (e.g., buffering complete but FFmpeg still processing)
            if (now - lastGcsActivity > STREAM_TIMEOUT && now - lastResponseActivity > STREAM_TIMEOUT) {
                clearInterval(timeoutCheckInterval);
                handleTimeout('No data flow in pipeline for 30 seconds');
            }
        }, 30000); // Check every 30 seconds

        // Clear interval on cleanup
        clearAllTimeouts = () => {
            if (timeoutCheckInterval) {
                clearInterval(timeoutCheckInterval);
            }
        };

        videoStream.on('data', (chunk) => {
            logger.debug(`GCS stream chunk received: ${chunk.length} bytes`);
            lastGcsActivity = Date.now();
        });

        videoStream.on('end', () => {
            logger.debug('GCS stream ended');
            clearAllTimeouts();
        });

        const safeFileName = (videoPath.split('/').pop() || 'video.mp4').replace(/[^A-Za-z0-9._-]/g, '_');

        // Set response headers for streaming
        res.writeHead(200, {
            "Content-Type": "video/mp4",
            "Content-Disposition": `attachment; filename="annotated_${safeFileName}"`,
        });

        const filterGraph = buildDrawtextFilter({
            location,
            camera,
            startTimestampMs,
            offset,
        });

        ffmpeg = spawn('ffmpeg', [
            '-i', 'pipe:0', // Input from stdin
            '-vf', filterGraph,
            '-c:v', 'libx264', // Re-encode video with H.264
            '-preset', 'ultrafast', // Use ultrafast preset for minimal latency
            '-c:a', 'copy', // Copy audio without re-encoding
            '-movflags', 'frag_keyframe+empty_moov', // Enable fragmented MP4 for non-seekable output
            '-f', 'mp4', // Output format
            'pipe:1', // Output to stdout
        ], isDebug ? { stdio: ['pipe', 'pipe', 'inherit'] } : {});

        // Handle FFmpeg errors
        ffmpeg.on('error', (err) => {
            logger.error('FFmpeg error:', err);
            clearAllTimeouts();
            releaseSlot();
            if (!res.headersSent) {
                res.status(500).send("Error processing the video");
            }
        });

        // Create buffering streams
        const bufferStreamToFFmpeg = new MP4BufferingStream();
        const bufferStreamToResponse = new PassThrough();

        if (isDebug) {
            bufferStreamToFFmpeg.on('data', (chunk) => {
                logger.debug(`Buffer to FFmpeg received ${chunk.length} bytes`);
            });

            bufferStreamToFFmpeg.on('drain', () => {
                logger.debug('Buffer to FFmpeg drained');
            });

            bufferStreamToResponse.on('drain', () => {
                logger.debug('Buffer to Response drained');
            });
        }

        bufferStreamToResponse.on('data', (chunk) => {
            logger.debug(`Buffer to Response received ${chunk.length} bytes`);
            lastResponseActivity = Date.now();
        });

        bufferStreamToResponse.on('end', () => {
            logger.debug('Buffer to Response ended');
            clearAllTimeouts();
        });

        videoStream.on('error', (streamErr) => {
            logger.error('Video stream error:', streamErr);
            if (!res.headersSent) {
                res.status(500).send("Error reading the video file");
            }
            cleanupPipeline();
        });

        bufferStreamToFFmpeg.on('error', (err) => {
            logger.error('Buffer to FFmpeg error:', err);
            cleanupPipeline();
        });

        bufferStreamToResponse.on('error', (err) => {
            logger.error('Buffer to Response error:', err);
            cleanupPipeline();
        });

        ffmpeg.stdin.on('error', (err) => {
            logger.error('FFmpeg stdin error:', err);
        });

        ffmpeg.stdout.on('error', (err) => {
            logger.error('FFmpeg stdout error:', err);
        });

        // Pipe the video stream to the buffering stream, then to FFmpeg's stdin
        videoStream.pipe(bufferStreamToFFmpeg).pipe(ffmpeg.stdin);

        // Pipe FFmpeg's stdout to the buffering stream, then to the response
        ffmpeg.stdout.pipe(bufferStreamToResponse).pipe(res);

        // Handle client disconnects
        res.on('close', () => {
            logger.info('Client disconnected');
            cleanupPipeline();
        });

        // Handle FFmpeg process exit
        ffmpeg.on('close', (code) => {
            if (code !== 0) {
                logger.error(`FFmpeg process exited with code ${code}`);
            }
            clearAllTimeouts();
            releaseSlot();
        });

        // Handle response errors (e.g., EPIPE)
        res.on('error', (err) => {
            logger.error('Response error:', err);
            cleanupPipeline();
        });

        // Handle process interruption (Ctrl+C, SIGTERM)
        const signalHandler = () => {
            logger.info('Process interrupted, cleaning up pipeline');
            cleanupPipeline();
            if (!res.headersSent) {
                res.status(499).send('Request interrupted');
            } else {
                res.destroy();
            }
        };

        process.once('SIGINT', signalHandler);
        process.once('SIGTERM', signalHandler);

        // Clean up signal handlers when request completes
        res.on('finish', () => {
            process.removeListener('SIGINT', signalHandler);
            process.removeListener('SIGTERM', signalHandler);
            releaseSlot();
        });
    } catch (err) {
        releaseSlot();
        logger.error(err);
        if (!res.headersSent) {
            return res.status(500).send("Error retrieving video");
        }
    }
});

router.buildDrawtextFilter = buildDrawtextFilter;
router.getActiveFfmpegJobs = getActiveFfmpegJobs;
router.SAFE_DRAWTEXT_LABEL_RE = SAFE_DRAWTEXT_LABEL_RE;

module.exports = router;
