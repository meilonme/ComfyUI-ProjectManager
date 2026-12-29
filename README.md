# ComfyUI-ProjectManager（项目管理插件）

面向 ComfyUI 的自定义节点与前端扩展，用于按项目统一管理输出目录、正负面提示词与生成图片，并在提交任务时自动拦截保存节点的存储路径。

## 目录结构

```text
ComfyUI-ProjectManager/
├── __init__.py               # 插件入口：导出节点映射、WEB_DIRECTORY 并挂载后端路由
├── nodes.py                  # ProjectManagerNode 节点定义与输出端口
├── project_manager.py        # 核心逻辑：路径安全校验、CRUD、复制配置、图片列表、打开目录、前缀拦截
├── server_routes.py          # 注册在 PromptServer.instance.routes 上的 aiohttp 接口
├── web/
│   └── js/
│       ├── project_manager.js   # 前端弹窗界面、节点按钮、图片灯箱、api.queuePrompt 拦截器
│       └── project_manager.css  # 弹窗与缩略图网格样式
├── tests/
│   └── test_project_manager.py  # 单元测试（路径安全、CRUD、删除提示、仅复制配置、路由测试）
├── pyproject.toml
├── requirements.txt
└── .gitignore
```

## 核心功能

1. **创建项目**：点击「创建项目」打开弹窗，填写「项目名」与「说明信息」。后端严格校验项目名（禁止路径穿越、分隔符、保留名称等非法字符），自动在 `<ComfyUI output>/<项目名>/` 创建目录并生成 `project.json`。
2. **项目列表**：展示已创建的项目（含图片数量与说明摘要），支持搜索筛选。点击任意项目打开详情，每项均提供「删除」按钮。
3. **删除项目**：删除前后端会检查目录中除 `project.json` 外是否包含其他文件或子目录；如有，返回警告状态并由前端弹出二次确认，确认后才彻底删除并刷新列表。
4. **复制项目**：输入新项目名，仅复制 `project.json` 中的说明信息、正面提示词和负面提示词，**不复制任何图片**。
5. **项目详情**：可随时编辑「说明信息」「正面提示词」「负面提示词」并写回 `project.json`。同时节点输出端暴露 `项目名`、`正面提示词`、`负面提示词`、`说明信息`、`输出目录`，方便直接连接到 `CLIPTextEncode` 等节点。
6. **图片列表**：在项目详情页通过安全图片接口展示目录内所有图片缩略图（支持 `.png` / `.jpg` / `.jpeg` / `.webp` / `.gif` / `.bmp` / `.tiff`），点击缩略图可在灯箱弹窗中查看大图或在新标签页打开。
7. **打开目录**：调用后端接口在宿主机文件管理器中打开当前项目目录（兼容 Windows `os.startfile`、macOS `open`、Linux `xdg-open`，并安全捕获无图形环境异常）。
8. **拦截存储目录**：默认开启（`true`）。通过包装前端 `api.queuePrompt` 在提交任务时检查所有包含 `filename_prefix` 的输出/保存节点（如 `SaveImage`、`SaveImageWebsocket` 等）；若前缀未以 `"{项目名}/"` 开头，则自动添加 `"{项目名}/"` 前缀。

## 安装方式

1. 将本项目目录放入 ComfyUI 的 `custom_nodes/` 目录：
   ```bash
   cd ComfyUI/custom_nodes
   git clone https://github.com/meilonme/ComfyUI-ProjectManager.git
   ```
   或直接解压压缩包到 `ComfyUI/custom_nodes/ComfyUI-ProjectManager`。
2. 重启 ComfyUI，刷新浏览器页面。
3. 在节点菜单中找到 **项目管理 -> 项目管理 (Project Manager)**。

## 后端接口一览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/project_manager/projects` | 获取项目列表 |
| `POST` | `/project_manager/projects` | 创建新项目 |
| `GET` | `/project_manager/projects/{name}` | 获取项目详情 |
| `PUT` | `/project_manager/projects/{name}` | 更新项目配置 |
| `DELETE` | `/project_manager/projects/{name}?force=false` | 删除项目（有额外文件且未 force 时返回 409 警告） |
| `POST` | `/project_manager/projects/{name}/delete` | 删除项目（POST 兼容入口） |
| `POST` | `/project_manager/projects/{name}/copy` | 仅复制项目配置到新项目 |
| `GET` | `/project_manager/projects/{name}/images` | 获取项目图片列表 |
| `GET` | `/project_manager/projects/{name}/image?file=...` | 安全读取单张图片 |
| `POST` | `/project_manager/projects/{name}/open` | 在系统文件管理器中打开项目目录 |

## 运行单元测试

```bash
python3 -m unittest discover -s tests -v
```
