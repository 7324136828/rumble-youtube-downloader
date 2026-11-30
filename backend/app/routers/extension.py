"""Discovery endpoint for the ClipFeed Companion browser extension."""
import os
import shutil

from fastapi import APIRouter

from .. import config
from ..services import streams

router = APIRouter(prefix="/api/extension", tags=["extension"])

API_VERSION = 1
BACKEND_VERSION = "1.1.0"


@router.get("/info")
def extension_info():
    # An explicit FRONTEND_PUBLIC_URL wins; otherwise the address run.py and the
    # packaged launcher hand the backend as FRONTEND_URL.
    frontend_url = (os.environ.get("FRONTEND_PUBLIC_URL", "").strip()
                    or os.environ.get("FRONTEND_URL", "").strip()).rstrip("/") or None
    return {
        "app": "clipfeed",
        "api_version": API_VERSION,
        "backend_version": BACKEND_VERSION,
        "frontend_url": frontend_url,
        "capabilities": {
            "library_download": True,
            "upload": True,
            "streams": True,
            "live_record": True,
            "ffmpeg": shutil.which("ffmpeg") is not None,
        },
        "limits": {
            "max_streams": streams.max_sessions(),
            "max_recordings": streams.max_recordings(),
            "max_upload_bytes": config.MAX_UPLOAD_BYTES,
        },
    }
