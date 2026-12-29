"""Starts the receptionist: python -m server"""

import logging
import socket
import sys

import uvicorn
from fastapi import FastAPI

from .app import PAGES, create_app
from .config import config, safe_console
from .llm import llm_names


def server_config(app: FastAPI, port: int) -> uvicorn.Config:
    return uvicorn.Config(
        app,
        host="127.0.0.1",
        port=port,
        log_level="warning",
        access_log=False,
        # Compressing sound only adds delay.
        ws_per_message_deflate=False,
        ws_max_size=64 * 1024,
        # The address of the caller must not be taken from a header anyone can send.
        proxy_headers=False,
        timeout_graceful_shutdown=3,
    )


def main() -> None:
    safe_console()
    logging.basicConfig(level=logging.WARNING, format="[%(name)s] %(message)s")
    if not (PAGES / "index.html").exists():
        sys.exit('Build the pages first: "npm install", then "npm run build".')
    listener = socket.socket()
    try:
        listener.bind(("127.0.0.1", config.port))
    except OSError:
        sys.exit(f"Port {config.port} is already in use. Set a different PORT in .env.")
    speech = "Deepgram" if config.deepgram.key else "no key yet, add DEEPGRAM_API_KEY to .env"
    models = ", then ".join(llm_names()) or "no key yet, add GROQ_API_KEY to .env"
    print(f"\n  Call page:       http://localhost:{config.port}")
    print(f"  Staff dashboard: http://localhost:{config.port}/staff   (sign-in details are in .env)\n")
    print(f"  Speech:   {speech}")
    print(f"  AI model: {models}\n", flush=True)
    uvicorn.Server(server_config(create_app(), config.port)).run(sockets=[listener])


if __name__ == "__main__":
    main()
