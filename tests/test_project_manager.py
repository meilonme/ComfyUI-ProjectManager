"""Unit tests for ComfyUI-ProjectManager."""

from __future__ import annotations

import asyncio
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

PACKAGE_ROOT = Path(__file__).resolve().parent.parent
PKG_NAME = "comfyui_projectmanager_testpkg"


def _load_package():
    if PKG_NAME in sys.modules:
        return sys.modules[PKG_NAME]
    spec = importlib.util.spec_from_file_location(
        PKG_NAME,
        PACKAGE_ROOT / "__init__.py",
        submodule_search_locations=[str(PACKAGE_ROOT)],
    )
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[PKG_NAME] = module
    spec.loader.exec_module(module)
    return module


pkg = _load_package()
pm_mod = sys.modules[f"{PKG_NAME}.project_manager"]
nodes_mod = sys.modules[f"{PKG_NAME}.nodes"]
routes_mod = sys.modules[f"{PKG_NAME}.server_routes"]

ProjectManager = pm_mod.ProjectManager
ValidationError = pm_mod.ValidationError
ProjectNotFoundError = pm_mod.ProjectNotFoundError
ProjectExistsError = pm_mod.ProjectExistsError
ConfirmationRequiredError = pm_mod.ConfirmationRequiredError
validate_project_name = pm_mod.validate_project_name
validate_filename = pm_mod.validate_filename
apply_project_prefix = pm_mod.apply_project_prefix
apply_project_prefix_to_prompt = pm_mod.apply_project_prefix_to_prompt


class TestValidation(unittest.TestCase):
    def test_valid_project_names(self):
        self.assertEqual(validate_project_name("赛博朋克角色"), "赛博朋克角色")
        self.assertEqual(validate_project_name("  Demo_Project-01  "), "Demo_Project-01")

    def test_invalid_project_names(self):
        bad_names = [
            "",
            "   ",
            ".",
            "..",
            "a/../b",
            "foo/bar",
            "foo\\bar",
            "bad:name",
            'bad"name',
            "bad*name",
            "bad?name",
            "bad<name>",
            "bad|name",
            "trailing.",
            "CON",
            "nul.txt",
            "a" * 121,
        ]
        for bad in bad_names:
            with self.subTest(bad=bad):
                with self.assertRaises(ValidationError):
                    validate_project_name(bad)

    def test_validate_filename(self):
        self.assertEqual(validate_filename("img_0001.png"), "img_0001.png")
        for bad in ["", ".", "..", "../secret.png", "sub/a.png", "a\\b.png", "a\x00.png"]:
            with self.subTest(bad=bad):
                with self.assertRaises(ValidationError):
                    validate_filename(bad)


class TestProjectManagerCore(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.out_dir = Path(self.tmp.name) / "output"
        self.manager = ProjectManager(self.out_dir)

    def tearDown(self):
        self.tmp.cleanup()

    def test_create_list_get_update(self):
        created = self.manager.create_project("测试项目", description="初始说明")
        self.assertEqual(created["name"], "测试项目")
        self.assertEqual(created["description"], "初始说明")
        self.assertEqual(created["positive_prompt"], "")
        self.assertEqual(created["negative_prompt"], "")
        self.assertTrue((self.out_dir / "测试项目" / "project.json").is_file())

        with self.assertRaises(ProjectExistsError):
            self.manager.create_project("测试项目")

        items = self.manager.list_projects()
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["name"], "测试项目")

        updated = self.manager.update_project(
            "测试项目",
            positive_prompt="1girl, masterwork",
            negative_prompt="lowres, blurry",
            description="更新后的说明",
        )
        self.assertEqual(updated["positive_prompt"], "1girl, masterwork")
        self.assertEqual(updated["negative_prompt"], "lowres, blurry")
        self.assertEqual(updated["description"], "更新后的说明")

        fetched = self.manager.get_project("测试项目")
        self.assertEqual(fetched["positive_prompt"], "1girl, masterwork")

    def test_delete_warns_when_extra_files_exist(self):
        self.manager.create_project("空项目")
        res = self.manager.delete_project("空项目", force=False)
        self.assertTrue(res["deleted"])
        self.assertFalse((self.out_dir / "空项目").exists())

        self.manager.create_project("含图项目")
        img_path = self.out_dir / "含图项目" / "001.png"
        img_path.write_bytes(b"\x89PNG\r\n\x1a\n")

        with self.assertRaises(ConfirmationRequiredError) as ctx:
            self.manager.delete_project("含图项目", force=False)
        self.assertTrue(ctx.exception.extra["needs_confirmation"])
        self.assertEqual(ctx.exception.extra["extra_files_count"], 1)
        self.assertTrue((self.out_dir / "含图项目").exists())

        res2 = self.manager.delete_project("含图项目", force=True)
        self.assertTrue(res2["deleted"])
        self.assertFalse((self.out_dir / "含图项目").exists())

    def test_copy_project_copies_config_only_not_images(self):
        self.manager.create_project("原项目", description="风格模板")
        self.manager.update_project(
            "原项目",
            positive_prompt="cyberpunk neon city",
            negative_prompt="watermark",
        )
        (self.out_dir / "原项目" / "sample.png").write_bytes(b"fake-png")
        (self.out_dir / "原项目" / "notes.txt").write_text("extra", encoding="utf-8")

        copied = self.manager.copy_project("原项目", "新项目")
        self.assertEqual(copied["name"], "新项目")
        self.assertEqual(copied["description"], "风格模板")
        self.assertEqual(copied["positive_prompt"], "cyberpunk neon city")
        self.assertEqual(copied["negative_prompt"], "watermark")
        self.assertEqual(copied["image_count"], 0)
        self.assertFalse((self.out_dir / "新项目" / "sample.png").exists())
        self.assertFalse((self.out_dir / "新项目" / "notes.txt").exists())

    def test_list_and_resolve_images(self):
        self.manager.create_project("画集")
        proj_dir = self.out_dir / "画集"
        (proj_dir / "a.png").write_bytes(b"png-bytes")
        (proj_dir / "b.jpg").write_bytes(b"jpg-bytes")
        (proj_dir / "readme.txt").write_text("ignore", encoding="utf-8")

        images = self.manager.list_images("画集")
        names = {img["filename"] for img in images}
        self.assertEqual(names, {"a.png", "b.jpg"})

        path, mime = self.manager.resolve_image_path("画集", "a.png")
        self.assertEqual(path.name, "a.png")
        self.assertEqual(mime, "image/png")

        with self.assertRaises(ValidationError):
            self.manager.resolve_image_path("画集", "../project.json")

        with self.assertRaises(ValidationError):
            self.manager.resolve_image_path("画集", "readme.txt")

    def test_open_directory_safe_handling(self):
        self.manager.create_project("目录测试")
        with patch.object(pm_mod.sys, "platform", "linux"), patch.object(
            pm_mod.subprocess, "Popen"
        ) as mock_popen:
            res = self.manager.open_directory("目录测试")
            self.assertTrue(res["opened"])
            mock_popen.assert_called_once()
            self.assertEqual(mock_popen.call_args[0][0][0], "xdg-open")

        with patch.object(pm_mod.sys, "platform", "linux"), patch.object(
            pm_mod.subprocess, "Popen", side_effect=FileNotFoundError("no xdg-open")
        ):
            with self.assertRaises(pm_mod.ProjectManagerError):
                self.manager.open_directory("目录测试")

    def test_prefix_interception(self):
        self.assertEqual(apply_project_prefix("ComfyUI", "Demo"), "Demo/ComfyUI")
        self.assertEqual(apply_project_prefix("Demo/ComfyUI", "Demo"), "Demo/ComfyUI")
        self.assertEqual(apply_project_prefix("Demo\\sub\\img", "Demo"), "Demo/sub/img")
        self.assertEqual(apply_project_prefix("", "Demo"), "Demo/ComfyUI")

        prompt = {
            "1": {"class_type": "SaveImage", "inputs": {"filename_prefix": "ComfyUI"}},
            "2": {"class_type": "SaveImage", "inputs": {"filename_prefix": "Demo/custom"}},
            "3": {"class_type": "KSampler", "inputs": {"steps": 20}},
        }
        changed = apply_project_prefix_to_prompt(prompt, "Demo")
        self.assertEqual(changed, 1)
        self.assertEqual(prompt["1"]["inputs"]["filename_prefix"], "Demo/ComfyUI")
        self.assertEqual(prompt["2"]["inputs"]["filename_prefix"], "Demo/custom")

    def test_node_outputs_saved_prompts(self):
        self.manager.create_project("节点项目", description="测试节点输出")
        self.manager.update_project(
            "节点项目",
            positive_prompt="pos prompt",
            negative_prompt="neg prompt",
        )
        node = nodes_mod.ProjectManagerNode()
        with patch.object(nodes_mod, "get_comfy_output_dir", return_value=self.out_dir):
            out = node.execute(
                项目名="节点项目",
                正面提示词="stale",
                负面提示词="stale",
                说明信息="stale",
                拦截存储目录=True,
            )
        self.assertEqual(out[0], "节点项目")
        self.assertEqual(out[1], "pos prompt")
        self.assertEqual(out[2], "neg prompt")
        self.assertEqual(out[3], "测试节点输出")
        self.assertEqual(Path(out[4]), self.out_dir.resolve() / "节点项目")


class _MockResponse:
    def __init__(self, payload=None, status=200, path=None, headers=None):
        self.payload = payload
        self.status = status
        self.path = path
        self.headers = headers or {}


class _MockWeb:
    @staticmethod
    def json_response(data, status=200):
        return _MockResponse(payload=data, status=status)

    @staticmethod
    def FileResponse(path, headers=None):
        return _MockResponse(path=path, status=200, headers=headers)


class _MockRoutes:
    def __init__(self):
        self.handlers = {}

    def _reg(self, method, path):
        def decorator(fn):
            self.handlers[(method, path)] = fn
            return fn
        return decorator

    def get(self, path):
        return self._reg("GET", path)

    def post(self, path):
        return self._reg("POST", path)

    def put(self, path):
        return self._reg("PUT", path)

    def delete(self, path):
        return self._reg("DELETE", path)


class _MockRequest:
    def __init__(self, *, body=None, match_info=None, query=None):
        self._body = body
        self.match_info = match_info or {}
        self.query = query or {}

    async def json(self):
        return self._body


class TestServerRoutes(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.out_dir = Path(self.tmp.name) / "output"
        self.routes = _MockRoutes()
        routes_mod.register_routes(self.routes, web_module=_MockWeb)

    def tearDown(self):
        self.tmp.cleanup()

    def _run(self, coro):
        return asyncio.run(coro)

    def test_route_lifecycle(self):
        with patch.object(routes_mod, "get_comfy_output_dir", return_value=self.out_dir):
            # Create
            resp = self._run(
                self.routes.handlers[("POST", "/project_manager/projects")](
                    _MockRequest(body={"name": "接口项目", "description": "desc"})
                )
            )
            self.assertEqual(resp.status, 201)
            self.assertTrue(resp.payload["ok"])

            # List
            resp = self._run(
                self.routes.handlers[("GET", "/project_manager/projects")](_MockRequest())
            )
            self.assertEqual(resp.status, 200)
            self.assertEqual(len(resp.payload["projects"]), 1)

            # Update
            resp = self._run(
                self.routes.handlers[("PUT", "/project_manager/projects/{name}")](
                    _MockRequest(
                        match_info={"name": "接口项目"},
                        body={"positive_prompt": "hello", "negative_prompt": "bad"},
                    )
                )
            )
            self.assertEqual(resp.status, 200)
            self.assertEqual(resp.payload["project"]["positive_prompt"], "hello")

            # Add an image file and check image routes + delete warning
            img_file = self.out_dir / "接口项目" / "demo.png"
            img_file.write_bytes(b"png")

            resp = self._run(
                self.routes.handlers[("GET", "/project_manager/projects/{name}/images")](
                    _MockRequest(match_info={"name": "接口项目"})
                )
            )
            self.assertEqual(resp.status, 200)
            self.assertEqual(len(resp.payload["images"]), 1)
            self.assertIn("/image?file=demo.png", resp.payload["images"][0]["url"])

            resp = self._run(
                self.routes.handlers[("GET", "/project_manager/projects/{name}/image")](
                    _MockRequest(match_info={"name": "接口项目"}, query={"file": "demo.png"})
                )
            )
            self.assertEqual(resp.status, 200)
            self.assertEqual(resp.path.name, "demo.png")

            # Delete without force -> 409 warning
            resp = self._run(
                self.routes.handlers[("DELETE", "/project_manager/projects/{name}")](
                    _MockRequest(match_info={"name": "接口项目"}, query={"force": "false"})
                )
            )
            self.assertEqual(resp.status, 409)
            self.assertTrue(resp.payload["needs_confirmation"])

            # Copy -> no image copied
            resp = self._run(
                self.routes.handlers[("POST", "/project_manager/projects/{name}/copy")](
                    _MockRequest(match_info={"name": "接口项目"}, body={"new_name": "拷贝项目"})
                )
            )
            self.assertEqual(resp.status, 201)
            self.assertEqual(resp.payload["project"]["image_count"], 0)

            # Force delete
            resp = self._run(
                self.routes.handlers[("DELETE", "/project_manager/projects/{name}")](
                    _MockRequest(match_info={"name": "接口项目"}, query={"force": "true"})
                )
            )
            self.assertEqual(resp.status, 200)
            self.assertTrue(resp.payload["deleted"])


if __name__ == "__main__":
    unittest.main()
