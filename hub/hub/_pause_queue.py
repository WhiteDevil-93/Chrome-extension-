"""Pause all queued items so the pool stops dispatching."""
import sqlite3

DB = r"A:\ablierated-media-downloader\hub\hub.db"
db = sqlite3.connect(DB, timeout=30)
cur = db.cursor()
cur.execute("UPDATE items SET status='paused' WHERE status='queued'")
print(f"Paused {cur.rowcount} queued items")
db.commit()
cur.execute("SELECT status, COUNT(*) FROM items GROUP BY status")
print("Now:", cur.fetchall())
db.close()