"""ComfyUI-ProjectManager custom node package entry point."""

from .nodes import NODE_CLASS_MAPPINGS, NODE_DISPLAY_NAME_MAPPINGS
from .server_routes import setup_prompt_server_routes

WEB_DIRECTORY = "./web/js"

setup_prompt_server_routes()

__all__ = [
    "NODE_CLASS_MAPPINGS",
    "NODE_DISPLAY_NAME_MAPPINGS",
    "WEB_DIRECTORY",
]
