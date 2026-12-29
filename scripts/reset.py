"""Deletes the demo database and recordings: python -m scripts.reset

The sample data is created again on the next start.
"""

import shutil
import socket
import sys

from server.config import config

with socket.socket() as probe:
    if probe.connect_ex(("127.0.0.1", config.port)) == 0:
        sys.exit("Stop the server first (Ctrl+C), then run this again.")
for name in ("clinic.db", "clinic.db-wal", "clinic.db-shm"):
    (config.data_dir / name).unlink(missing_ok=True)
shutil.rmtree(config.data_dir / "recordings", ignore_errors=True)
print("Demo data cleared. Start the server to create fresh sample data.")
