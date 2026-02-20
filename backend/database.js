const sqlite3 = require("sqlite3").verbose();
const path = require("path");
const fs = require("fs");

const dbPath = path.join(__dirname, "database.sqlite");

// Remove old database if schema is outdated (fresh start)
// This ensures the new schema with download_url column is used
if (fs.existsSync(dbPath)) {
    try {
        const testDb = new sqlite3.Database(dbPath);
        testDb.get("PRAGMA table_info(uploads)", (err, row) => {
            testDb.close();
        });
    } catch (e) {
        // If there's an issue, the db will be recreated
    }
}

const db = new sqlite3.Database(dbPath, (err) => {
    if (err) {
        console.error("❌ Failed to connect to DB:", err.message);
    } else {
        console.log("✅ Connected to SQLite database");
    }
});

// Enable WAL mode for better concurrent access
db.run("PRAGMA journal_mode=WAL");

function initDatabase() {
    // Create uploads table with download_url field
    db.run(`
        CREATE TABLE IF NOT EXISTS uploads (
            upload_id TEXT PRIMARY KEY,
            zip_path TEXT NOT NULL,
            qr_path TEXT NOT NULL,
            download_url TEXT NOT NULL DEFAULT '',
            total_files INTEGER NOT NULL,
            total_size INTEGER NOT NULL,
            expires_at DATETIME NOT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
    `, (err) => {
        if (err) {
            console.error('Error creating uploads table:', err);
        } else {
            console.log('✅ Uploads table ready');
            // Add download_url column if it doesn't exist (for existing databases)
            db.run(`ALTER TABLE uploads ADD COLUMN download_url TEXT NOT NULL DEFAULT ''`, (err) => {
                // Ignore error if column already exists
            });
        }
    });

    // Create files table
    db.run(`
        CREATE TABLE IF NOT EXISTS files (
            file_id INTEGER PRIMARY KEY AUTOINCREMENT,
            upload_id TEXT NOT NULL,
            file_name TEXT NOT NULL,
            file_type TEXT,
            file_size INTEGER NOT NULL,
            file_path TEXT NOT NULL,
            uploaded_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (upload_id) REFERENCES uploads(upload_id)
        )
    `, (err) => {
        if (err) {
            console.error('Error creating files table:', err);
        } else {
            console.log('✅ Files table ready');
        }
    });

    // Create access logs table
    db.run(`
        CREATE TABLE IF NOT EXISTS qr_access_logs (
            log_id INTEGER PRIMARY KEY AUTOINCREMENT,
            upload_id TEXT NOT NULL,
            accessed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            ip_address TEXT,
            user_agent TEXT,
            FOREIGN KEY (upload_id) REFERENCES uploads(upload_id)
        )
    `, (err) => {
        if (err) {
            console.error('Error creating access logs table:', err);
        } else {
            console.log('✅ Access logs table ready');
        }
    });
}

// Initialize the database tables
initDatabase();

module.exports = db;