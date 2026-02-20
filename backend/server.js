const express = require('express');
const multer = require('multer');
const archiver = require('archiver');
const QRCode = require('qrcode');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const fs = require('fs');
const path = require('path');
const os = require('os');
const db = require('./database');

const app = express();
const PORT = 3000;

// ====================================================
// AUTO-DETECT LAN IP ADDRESS
// This ensures QR codes always contain the real network
// IP, never "localhost", so any device can scan & download
// ====================================================
function getLocalIPAddress() {
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
        for (const iface of interfaces[name]) {
            // Skip internal (loopback) and non-IPv4 addresses
            if (iface.family === 'IPv4' && !iface.internal) {
                return iface.address;
            }
        }
    }
    return '127.0.0.1'; // fallback
}

const LOCAL_IP = getLocalIPAddress();
const BASE_URL = `http://${LOCAL_IP}:${PORT}`;

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, '../frontend')));

// Serve uploaded files statically for direct download
app.use('/files', express.static(path.join(__dirname, '../uploads')));
app.use('/zips', express.static(path.join(__dirname, '../zips')));

// Create directories if they don't exist
const uploadsDir = path.join(__dirname, '../uploads');
const zipsDir = path.join(__dirname, '../zips');
const qrCodesDir = path.join(__dirname, '../qr_codes');

[uploadsDir, zipsDir, qrCodesDir].forEach(dir => {
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
});

// Configure multer for file uploads
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        const uploadId = req.body.uploadId || uuidv4();
        const uploadPath = path.join(uploadsDir, uploadId);

        if (!fs.existsSync(uploadPath)) {
            fs.mkdirSync(uploadPath, { recursive: true });
        }

        req.uploadId = uploadId;
        cb(null, uploadPath);
    },
    filename: (req, file, cb) => {
        cb(null, file.originalname);
    }
});

const upload = multer({
    storage: storage,
    limits: { fileSize: 200 * 1024 * 1024 } // 200MB limit
});

// Helper function to create ZIP
function createZip(uploadId, files) {
    return new Promise((resolve, reject) => {
        const zipPath = path.join(zipsDir, `${uploadId}.zip`);
        const output = fs.createWriteStream(zipPath);
        const archive = archiver('zip', { zlib: { level: 9 } });

        output.on('close', () => {
            console.log(`✅ ZIP created: ${archive.pointer()} bytes`);
            resolve(zipPath);
        });

        archive.on('error', (err) => {
            reject(err);
        });

        archive.pipe(output);

        files.forEach(file => {
            archive.file(file.path, { name: file.filename });
        });

        archive.finalize();
    });
}

// Helper function to generate QR Code
// ALWAYS uses the detected LAN IP, never localhost
async function generateQRCode(uploadId) {
    const qrPath = path.join(qrCodesDir, `${uploadId}.png`);
    const downloadUrl = `${BASE_URL}/download/${uploadId}`;

    console.log(`📱 QR Code URL: ${downloadUrl}`);

    await QRCode.toFile(qrPath, downloadUrl, {
        width: 400,
        margin: 2,
        color: {
            dark: '#000000',
            light: '#FFFFFF'
        }
    });

    return { qrPath, downloadUrl };
}

// ====================================================
// API Routes
// ====================================================

// Get server info (so frontend knows the real IP)
app.get('/api/server-info', (req, res) => {
    res.json({
        ip: LOCAL_IP,
        port: PORT,
        baseUrl: BASE_URL
    });
});

// Upload files endpoint
app.post('/api/upload', upload.array('files', 50), async (req, res) => {
    try {
        const uploadId = uuidv4();
        const files = req.files;

        if (!files || files.length === 0) {
            return res.status(400).json({ error: 'No files uploaded' });
        }

        // Move files to upload directory
        const uploadPath = path.join(uploadsDir, uploadId);
        if (!fs.existsSync(uploadPath)) {
            fs.mkdirSync(uploadPath, { recursive: true });
        }

        const fileRecords = [];
        let totalSize = 0;

        for (const file of files) {
            const newPath = path.join(uploadPath, file.originalname);
            fs.renameSync(file.path, newPath);

            fileRecords.push({
                name: file.originalname,
                size: file.size,
                type: file.mimetype,
                path: newPath
            });

            totalSize += file.size;
        }

        // Create ZIP file
        const zipPath = await createZip(uploadId, fileRecords.map(f => ({
            path: f.path,
            filename: f.name
        })));

        // Generate QR Code — uses LAN IP automatically
        const { qrPath, downloadUrl } = await generateQRCode(uploadId);

        // Calculate expiry (24 hours from now)
        const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

        // Save to database
        db.run(
            `INSERT INTO uploads (upload_id, zip_path, qr_path, download_url, total_files, total_size, expires_at) 
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [uploadId, zipPath, qrPath, downloadUrl, files.length, totalSize, expiresAt.toISOString()],
            (err) => {
                if (err) {
                    console.error('Database error:', err);
                    return res.status(500).json({ error: 'Database error' });
                }

                // Save file records
                const stmt = db.prepare(
                    `INSERT INTO files (upload_id, file_name, file_type, file_size, file_path) 
                     VALUES (?, ?, ?, ?, ?)`
                );

                fileRecords.forEach(file => {
                    stmt.run([uploadId, file.name, file.type, file.size, file.path]);
                });
                stmt.finalize();

                console.log(`✅ Upload complete: ${uploadId}`);
                console.log(`📱 Scannable QR link: ${downloadUrl}`);

                res.json({
                    success: true,
                    uploadId,
                    totalFiles: files.length,
                    totalSize,
                    qrCodeUrl: `/api/qr/${uploadId}`,
                    downloadUrl: downloadUrl,
                    expiresAt: expiresAt.toISOString()
                });
            }
        );

    } catch (error) {
        console.error('Upload error:', error);
        res.status(500).json({ error: error.message });
    }
});

// Get QR Code image
app.get('/api/qr/:uploadId', (req, res) => {
    const { uploadId } = req.params;

    db.get(
        'SELECT qr_path FROM uploads WHERE upload_id = ?',
        [uploadId],
        (err, row) => {
            if (err || !row) {
                return res.status(404).json({ error: 'QR code not found' });
            }

            res.sendFile(path.resolve(row.qr_path));
        }
    );
});

// Download page — shows a nice download page when QR is scanned
app.get('/download/:uploadId', (req, res) => {
    const { uploadId } = req.params;
    const clientIp = req.ip || req.connection.remoteAddress;

    db.get(
        'SELECT * FROM uploads WHERE upload_id = ?',
        [uploadId],
        (err, row) => {
            if (err || !row) {
                return res.status(404).send(`
                    <!DOCTYPE html>
                    <html><head><title>Not Found</title>
                    <style>body{font-family:system-ui;display:flex;align-items:center;justify-content:center;min-height:100vh;background:#0f172a;color:#f1f5f9;margin:0;}
                    .box{text-align:center;padding:3rem;background:rgba(30,41,59,0.8);border-radius:24px;border:1px solid #334155;}
                    </style></head>
                    <body><div class="box"><h1>❌ File Not Found</h1><p>This download link is invalid or has been removed.</p></div></body></html>
                `);
            }

            // Check if expired
            if (new Date(row.expires_at) < new Date()) {
                return res.status(410).send(`
                    <!DOCTYPE html>
                    <html><head><title>Expired</title>
                    <style>body{font-family:system-ui;display:flex;align-items:center;justify-content:center;min-height:100vh;background:#0f172a;color:#f1f5f9;margin:0;}
                    .box{text-align:center;padding:3rem;background:rgba(30,41,59,0.8);border-radius:24px;border:1px solid #334155;}
                    </style></head>
                    <body><div class="box"><h1>⏰ Link Expired</h1><p>This download link has expired after 24 hours.</p></div></body></html>
                `);
            }

            // Log access
            db.run(
                'INSERT INTO qr_access_logs (upload_id, ip_address) VALUES (?, ?)',
                [uploadId, clientIp]
            );

            // Get file list
            db.all(
                'SELECT file_name, file_type, file_size FROM files WHERE upload_id = ?',
                [uploadId],
                (err, files) => {
                    const fileListHtml = (files || []).map(f =>
                        `<div class="file-row">
                            <span class="file-icon">📄</span>
                            <span class="file-name">${f.file_name}</span>
                            <span class="file-size">${formatBytes(f.file_size)}</span>
                        </div>`
                    ).join('');

                    // Serve a beautiful download page
                    res.send(`
                        <!DOCTYPE html>
                        <html lang="en">
                        <head>
                            <meta charset="UTF-8">
                            <meta name="viewport" content="width=device-width, initial-scale=1.0">
                            <title>Download Files - SecureShare</title>
                            <style>
                                * { margin: 0; padding: 0; box-sizing: border-box; }
                                body {
                                    font-family: 'Segoe UI', system-ui, -apple-system, sans-serif;
                                    background: linear-gradient(135deg, #0f172a 0%, #1e293b 100%);
                                    color: #f1f5f9;
                                    min-height: 100vh;
                                    display: flex;
                                    align-items: center;
                                    justify-content: center;
                                    padding: 1rem;
                                }
                                .card {
                                    background: rgba(30, 41, 59, 0.8);
                                    backdrop-filter: blur(20px);
                                    border: 1px solid #334155;
                                    border-radius: 24px;
                                    padding: 2.5rem;
                                    max-width: 500px;
                                    width: 100%;
                                    text-align: center;
                                    box-shadow: 0 20px 60px rgba(0,0,0,0.4);
                                    animation: fadeIn 0.5s ease-out;
                                }
                                @keyframes fadeIn {
                                    from { opacity: 0; transform: translateY(20px); }
                                    to { opacity: 1; transform: translateY(0); }
                                }
                                .icon { font-size: 4rem; margin-bottom: 1rem; }
                                h1 {
                                    font-size: 1.8rem;
                                    background: linear-gradient(135deg, #6366f1, #ec4899);
                                    -webkit-background-clip: text;
                                    -webkit-text-fill-color: transparent;
                                    margin-bottom: 0.5rem;
                                }
                                .subtitle { color: #94a3b8; margin-bottom: 1.5rem; }
                                .info-row {
                                    display: flex; justify-content: space-between;
                                    padding: 0.75rem 0; border-bottom: 1px solid #334155;
                                    font-size: 0.95rem;
                                }
                                .info-row:last-child { border-bottom: none; }
                                .info-label { color: #94a3b8; }
                                .files-section {
                                    margin: 1.5rem 0;
                                    background: rgba(15, 23, 42, 0.6);
                                    border: 1px solid #334155;
                                    border-radius: 12px;
                                    padding: 1rem;
                                    max-height: 200px;
                                    overflow-y: auto;
                                    text-align: left;
                                }
                                .file-row {
                                    display: flex; align-items: center; gap: 0.5rem;
                                    padding: 0.5rem 0; border-bottom: 1px solid rgba(51,65,85,0.5);
                                    font-size: 0.9rem;
                                }
                                .file-row:last-child { border-bottom: none; }
                                .file-name { flex: 1; word-break: break-all; }
                                .file-size { color: #94a3b8; white-space: nowrap; }
                                .download-btn {
                                    display: inline-block;
                                    width: 100%;
                                    padding: 1rem 2rem;
                                    background: linear-gradient(135deg, #6366f1, #8b5cf6);
                                    color: white;
                                    text-decoration: none;
                                    border-radius: 12px;
                                    font-size: 1.1rem;
                                    font-weight: 600;
                                    transition: all 0.3s ease;
                                    margin-top: 1rem;
                                }
                                .download-btn:hover {
                                    transform: translateY(-2px);
                                    box-shadow: 0 10px 30px rgba(99, 102, 241, 0.4);
                                }
                                .download-btn:active { transform: translateY(0); }
                                .expire-note {
                                    color: #94a3b8; font-size: 0.8rem; margin-top: 1rem;
                                }
                            </style>
                        </head>
                        <body>
                            <div class="card">
                                <div class="icon">📦</div>
                                <h1>SecureShare</h1>
                                <p class="subtitle">Your files are ready for download</p>
                                
                                <div class="info-row">
                                    <span class="info-label">Files</span>
                                    <span>${row.total_files} file(s)</span>
                                </div>
                                <div class="info-row">
                                    <span class="info-label">Total Size</span>
                                    <span>${formatBytes(row.total_size)}</span>
                                </div>
                                
                                <div class="files-section">
                                    ${fileListHtml || '<p style="color:#94a3b8;text-align:center;">File details loading...</p>'}
                                </div>
                                
                                <a href="/download/${uploadId}/file" class="download-btn">
                                    ⬇️ Download ZIP File
                                </a>
                                
                                <p class="expire-note">⏰ This link expires: ${new Date(row.expires_at).toLocaleString()}</p>
                            </div>
                        </body>
                        </html>
                    `);
                }
            );
        }
    );
});

// Actual file download endpoint (triggered from the download page button)
app.get('/download/:uploadId/file', (req, res) => {
    const { uploadId } = req.params;

    db.get(
        'SELECT * FROM uploads WHERE upload_id = ?',
        [uploadId],
        (err, row) => {
            if (err || !row) {
                return res.status(404).send('File not found');
            }

            // Check if expired
            if (new Date(row.expires_at) < new Date()) {
                return res.status(410).send('Download link has expired');
            }

            // Check if zip file exists
            if (!fs.existsSync(row.zip_path)) {
                return res.status(404).send('ZIP file not found on disk');
            }

            // Send the ZIP file for download
            res.download(row.zip_path, `secureshare_${uploadId.slice(0, 8)}.zip`, (err) => {
                if (err) {
                    console.error('Download error:', err);
                }
            });
        }
    );
});

// Get upload details
app.get('/api/upload/:uploadId', (req, res) => {
    const { uploadId } = req.params;

    db.get(
        'SELECT * FROM uploads WHERE upload_id = ?',
        [uploadId],
        (err, upload) => {
            if (err || !upload) {
                return res.status(404).json({ error: 'Upload not found' });
            }

            db.all(
                'SELECT file_name, file_type, file_size FROM files WHERE upload_id = ?',
                [uploadId],
                (err, files) => {
                    if (err) {
                        return res.status(500).json({ error: 'Database error' });
                    }

                    res.json({
                        uploadId: upload.upload_id,
                        totalFiles: upload.total_files,
                        totalSize: upload.total_size,
                        downloadUrl: upload.download_url,
                        createdAt: upload.created_at,
                        expiresAt: upload.expires_at,
                        files
                    });
                }
            );
        }
    );
});

// Get all uploads (admin view)
app.get('/api/uploads', (req, res) => {
    db.all(
        'SELECT upload_id, total_files, total_size, download_url, created_at, expires_at FROM uploads ORDER BY created_at DESC LIMIT 50',
        [],
        (err, rows) => {
            if (err) {
                return res.status(500).json({ error: 'Database error' });
            }
            res.json(rows);
        }
    );
});

// Cleanup expired uploads (run periodically)
function cleanupExpiredUploads() {
    const now = new Date().toISOString();

    db.all(
        'SELECT * FROM uploads WHERE expires_at < ?',
        [now],
        (err, rows) => {
            if (err || !rows) return;

            rows.forEach(row => {
                // Delete files
                const uploadDir = path.join(uploadsDir, row.upload_id);
                if (fs.existsSync(uploadDir)) {
                    fs.rmSync(uploadDir, { recursive: true, force: true });
                }

                // Delete ZIP
                if (fs.existsSync(row.zip_path)) {
                    fs.unlinkSync(row.zip_path);
                }

                // Delete QR code
                if (fs.existsSync(row.qr_path)) {
                    fs.unlinkSync(row.qr_path);
                }

                // Delete from database
                db.run('DELETE FROM files WHERE upload_id = ?', [row.upload_id]);
                db.run('DELETE FROM qr_access_logs WHERE upload_id = ?', [row.upload_id]);
                db.run('DELETE FROM uploads WHERE upload_id = ?', [row.upload_id]);

                console.log(`🗑️ Cleaned up expired upload: ${row.upload_id}`);
            });
        }
    );
}

// Run cleanup every hour
setInterval(cleanupExpiredUploads, 60 * 60 * 1000);

// Helper function for formatting bytes
function formatBytes(bytes) {
    if (!bytes || bytes === 0) return '0 Bytes';
    const k = 1024;
    const sizes = ['Bytes', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return Math.round(bytes / Math.pow(k, i) * 100) / 100 + ' ' + sizes[i];
}

// Serve frontend
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, '../frontend/index.html'));
});

// Start server
app.listen(PORT, '0.0.0.0', () => {
    console.log(`
╔══════════════════════════════════════════════════╗
║   🚀 QR File System Server Running              ║
║                                                  ║
║   📍 Local:   http://localhost:${PORT}             ║
║   📱 Network: ${BASE_URL}       ║
║   📊 Database: SQLite                            ║
║   📁 Storage: Local File System                  ║
║                                                  ║
║   ⚡ QR codes will use: ${LOCAL_IP}             ║
║   ✅ Ready to accept uploads                     ║
╚══════════════════════════════════════════════════╝
    `);
});

module.exports = app;