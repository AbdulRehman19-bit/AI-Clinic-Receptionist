"""Settings for a clinic that uses no keys, no internet and no real data."""

import os
import tempfile

# Must be set before anything from `server` is imported.
os.environ.update(
    CLINIC_ENV="test",
    DATA_DIR=tempfile.mkdtemp(prefix="clinic-"),
    CLINIC_TIMEZONE="America/New_York",
    STAFF_USERNAME="admin",
    STAFF_PASSWORD="test-password-only",
    DEEPGRAM_API_KEY="x",
    GROQ_API_KEY="x",
    GROQ_MODELS="main",
    GROQ_LAST_RESORT="none",
    GEMINI_API_KEY="x",
    SAVE_VOICE="false",
    RING_MS="400",
    SILENCE_MS="600",
    MAX_LIVE_CALLS="2",
)
