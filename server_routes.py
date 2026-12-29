"""aiohttp HTTP routes registered on ComfyUI's PromptServer.instance.routes."""

from __future__ import annotations

import logging
from typing import Any
from urllib.parse import quote, unquote

from .nodes import get_comfy_output_dir
from .project_manager import ProjectManager, ProjectManagerError

logger = logging.getLogger(__name__)


def _get_manager() -> ProjectManager:
    return ProjectManager(get_comfy_output_dir())


def _build_image_url(project_name: str, filename: str) -> str:
    return (
        f"/project_manager/projects/{quote(project_name, safe='')}/image"
        f"?file={quote(filename, safe='')}"
    )


def _json_error(web: Any, err: ProjectManagerError) -> Any:
    payload: dict[str, Any] = {"ok": False, "error": err.message, **err.extra}
    return web.json_response(payload, status=err.status)


def _parse_bool(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    return str(value or "").strip().lower() in {"1", "true", "yes", "on"}


def register_routes(routes: Any, web_module: Any | None = None) -> None:
    """Register all /project_manager/* routes on the provided RouteTableDef."""
    if web_module is None:
        from aiohttp import web as web_module  # type: ignore[import-not-found]
    web = web_module

    @routes.get("/project_manager/projects")
    async def list_projects(_request: Any) -> Any:
        try:
            manager = _get_manager()
            projects = manager.list_projects()
            return web.json_response(
                {
                    "ok": True,
                    "output_dir": str(manager.output_dir),
                    "projects": projects,
                }
            )
        except ProjectManagerError as err:
            return _json_error(web, err)
        except Exception as exc:
            logger.exception("Failed to list projects")
            return web.json_response({"ok": False, "error": str(exc)}, status=500)

    @routes.post("/project_manager/projects")
    async def create_project(request: Any) -> Any:
        try:
            body = await request.json()
            if not isinstance(body, dict):
                raise ProjectManagerError("请求体必须是 JSON 对象")
            project = _get_manager().create_project(
                name=body.get("name", ""),
                description=body.get("description", ""),
                positive_prompt=body.get("positive_prompt", ""),
                negative_prompt=body.get("negative_prompt", ""),
            )
            return web.json_response({"ok": True, "project": project}, status=201)
        except ProjectManagerError as err:
            return _json_error(web, err)
        except Exception as exc:
            logger.exception("Failed to create project")
            return web.json_response({"ok": False, "error": str(exc)}, status=500)

    @routes.get("/project_manager/projects/{name}")
    async def get_project(request: Any) -> Any:
        try:
            name = unquote(request.match_info["name"])
            project = _get_manager().get_project(name)
            return web.json_response({"ok": True, "project": project})
        except ProjectManagerError as err:
            return _json_error(web, err)
        except Exception as exc:
            logger.exception("Failed to get project")
            return web.json_response({"ok": False, "error": str(exc)}, status=500)

    @routes.put("/project_manager/projects/{name}")
    async def update_project(request: Any) -> Any:
        try:
            name = unquote(request.match_info["name"])
            body = await request.json()
            if not isinstance(body, dict):
                raise ProjectManagerError("请求体必须是 JSON 对象")
            project = _get_manager().update_project(
                name,
                description=body.get("description") if "description" in body else None,
                positive_prompt=(
                    body.get("positive_prompt") if "positive_prompt" in body else None
                ),
                negative_prompt=(
                    body.get("negative_prompt") if "negative_prompt" in body else None
                ),
            )
            return web.json_response({"ok": True, "project": project})
        except ProjectManagerError as err:
            return _json_error(web, err)
        except Exception as exc:
            logger.exception("Failed to update project")
            return web.json_response({"ok": False, "error": str(exc)}, status=500)

    @routes.delete("/project_manager/projects/{name}")
    async def delete_project(request: Any) -> Any:
        try:
            name = unquote(request.match_info["name"])
            force = _parse_bool(request.query.get("force", "false"))
            result = _get_manager().delete_project(name, force=force)
            return web.json_response({"ok": True, **result})
        except ProjectManagerError as err:
            return _json_error(web, err)
        except Exception as exc:
            logger.exception("Failed to delete project")
            return web.json_response({"ok": False, "error": str(exc)}, status=500)

    @routes.post("/project_manager/projects/{name}/delete")
    async def delete_project_post(request: Any) -> Any:
        try:
            name = unquote(request.match_info["name"])
            force = _parse_bool(request.query.get("force", "false"))
            try:
                body = await request.json()
                if isinstance(body, dict) and "force" in body:
                    force = _parse_bool(body.get("force"))
            except Exception:
                pass
            result = _get_manager().delete_project(name, force=force)
            return web.json_response({"ok": True, **result})
        except ProjectManagerError as err:
            return _json_error(web, err)
        except Exception as exc:
            logger.exception("Failed to delete project (POST)")
            return web.json_response({"ok": False, "error": str(exc)}, status=500)

    @routes.post("/project_manager/projects/{name}/copy")
    async def copy_project(request: Any) -> Any:
        try:
            name = unquote(request.match_info["name"])
            body = await request.json()
            if not isinstance(body, dict):
                raise ProjectManagerError("请求体必须是 JSON 对象")
            project = _get_manager().copy_project(
                source_name=name,
                new_name=body.get("new_name", ""),
            )
            return web.json_response({"ok": True, "project": project}, status=201)
        except ProjectManagerError as err:
            return _json_error(web, err)
        except Exception as exc:
            logger.exception("Failed to copy project")
            return web.json_response({"ok": False, "error": str(exc)}, status=500)

    @routes.get("/project_manager/projects/{name}/images")
    async def list_images(request: Any) -> Any:
        try:
            name = unquote(request.match_info["name"])
            images = _get_manager().list_images(name)
            for item in images:
                item["url"] = _build_image_url(name, item["filename"])
            return web.json_response({"ok": True, "name": name, "images": images})
        except ProjectManagerError as err:
            return _json_error(web, err)
        except Exception as exc:
            logger.exception("Failed to list images")
            return web.json_response({"ok": False, "error": str(exc)}, status=500)

    @routes.get("/project_manager/projects/{name}/image")
    async def serve_image(request: Any) -> Any:
        try:
            name = unquote(request.match_info["name"])
            filename = request.query.get("file", "")
            path, content_type = _get_manager().resolve_image_path(name, filename)
            return web.FileResponse(
                path=path,
                headers={
                    "Content-Type": content_type,
                    "Cache-Control": "no-cache",
                },
            )
        except ProjectManagerError as err:
            return _json_error(web, err)
        except Exception as exc:
            logger.exception("Failed to serve image")
            return web.json_response({"ok": False, "error": str(exc)}, status=500)

    @routes.post("/project_manager/projects/{name}/open")
    async def open_directory(request: Any) -> Any:
        try:
            name = unquote(request.match_info["name"])
            result = _get_manager().open_directory(name)
            return web.json_response({"ok": True, **result})
        except ProjectManagerError as err:
            return _json_error(web, err)
        except Exception as exc:
            logger.exception("Failed to open directory")
            return web.json_response({"ok": False, "error": str(exc)}, status=500)


def setup_prompt_server_routes() -> bool:
    """Attach routes to ComfyUI's PromptServer.instance.routes if available."""
    try:
        from server import PromptServer  # type: ignore[import-not-found]
    except ImportError:
        return False

    instance = getattr(PromptServer, "instance", None)
    if instance is None or not hasattr(instance, "routes"):
        return False

    register_routes(instance.routes)
    return True
