import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const EXTENSION_NAME = "ComfyUI.ProjectManager";
const NODE_TYPE = "ProjectManagerNode";
const API_BASE = "/project_manager";
const AUTOSAVE_DELAY_MS = 500;
const EXECUTED_REFRESH_DELAY_MS = 450;
const NODE_WIDGET_START_Y = 12;
const NODE_WIDGET_MARGIN = 19;
const NODE_CANVAS_BASE_MARGIN = 15;
const NODE_SLOT_OFFSET_X = 7;
const POSITIVE_PROMPT_MIN_HEIGHT = 136;
const NEGATIVE_PROMPT_MIN_HEIGHT = 68;

const HIDDEN_BY_DEFAULT_OUTPUT_NAMES = new Set(["说明信息"]);
const REMOVED_OUTPUT_NAMES = new Set(["输出目录"]);
const HIDDEN_SLOT_OFFSCREEN_POS = [-99999, -99999];
const SLOT_TO_WIDGET_NAME = {
  项目名: "项目名",
  说明信息: "说明信息",
  正面提示词: "正面提示词",
  负面提示词: "负面提示词",
};
const MULTILINE_WIDGET_META = {
  正面提示词: { placeholder: "正面提示词...", title: "正面提示词" },
  负面提示词: { placeholder: "负面提示词...", title: "负面提示词" },
};

const INVALID_NAME_RE = /[<>:"/\\|?*\x00-\x1f]/;
const WINDOWS_RESERVED_NAMES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
]);

const state = {
  projects: [],
  selectedName: "",
  selectedProject: null,
  images: [],
  interceptSaveDir: true,
  activeNode: null,
  searchQuery: "",
  statusText: "就绪",
  statusType: "info",
  statusCopyPath: "",
  overlayEl: null,
  dirty: false,
  isSaving: false,
  saveTimer: null,
  savePromise: null,
  executedRefreshTimer: null,
  formRefs: null,
};

const modalStack = [];
let globalEscInstalled = false;

function installGlobalEscHandler() {
  if (globalEscInstalled) return;
  globalEscInstalled = true;
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (modalStack.length === 0) return;
    const top = modalStack[modalStack.length - 1];
    if (top && typeof top.close === "function") {
      e.preventDefault();
      e.stopPropagation();
      top.close();
    }
  });
}

function registerModal(closeFn) {
  installGlobalEscHandler();
  const entry = { close: closeFn };
  modalStack.push(entry);
  return () => {
    const idx = modalStack.indexOf(entry);
    if (idx !== -1) modalStack.splice(idx, 1);
  };
}

function injectStylesheet() {
  if (document.getElementById("pm-stylesheet")) return;
  const link = document.createElement("link");
  link.id = "pm-stylesheet";
  link.rel = "stylesheet";
  link.href = new URL("./project_manager.css", import.meta.url).href;
  document.head.appendChild(link);
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === "className") {
      node.className = value;
    } else if (key === "textContent") {
      node.textContent = value;
    } else if (key.startsWith("on") && typeof value === "function") {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (key === "disabled") {
      node.disabled = Boolean(value);
    } else if (value !== undefined && value !== null) {
      node.setAttribute(key, String(value));
    }
  }
  for (const child of children) {
    if (child === null || child === undefined) continue;
    node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}

function buildApiUrl(path) {
  if (!path) return "";
  if (typeof api.apiURL === "function") {
    return api.apiURL(path);
  }
  return path;
}

async function apiRequest(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }
  const resp = await api.fetchApi(`${API_BASE}${path}`, {
    ...options,
    headers,
  });
  let data = {};
  try {
    data = await resp.json();
  } catch {
    data = { ok: false, error: `HTTP ${resp.status}` };
  }
  return { ok: resp.ok && data.ok !== false, status: resp.status, data };
}

function formatFileSize(bytes) {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num < 0) return "";
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  return `${(num / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDateTime(isoString) {
  if (!isoString) return "";
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString();
}

async function copyTextToClipboard(text) {
  if (!text) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

function validateProjectNameClient(rawName, currentName = "") {
  const cleaned = String(rawName || "").trim();
  if (!cleaned) return "项目名不能为空";
  if (cleaned.length > 120) return "项目名长度不能超过 120 个字符";
  if (cleaned === "." || cleaned === ".." || cleaned.includes("..")) {
    return "项目名不能包含 '..' 路径跳转字符";
  }
  if (cleaned.includes("/") || cleaned.includes("\\")) {
    return "项目名不能包含路径分隔符 '/' 或 '\\'";
  }
  if (INVALID_NAME_RE.test(cleaned)) {
    return '项目名不能包含非法字符 (< > : " / \\ | ? * 或控制字符)';
  }
  if (cleaned.endsWith(".") || cleaned.endsWith(" ")) {
    return "项目名不能以句点或空格结尾";
  }
  const stemUpper = cleaned.split(".")[0].toUpperCase();
  if (WINDOWS_RESERVED_NAMES.has(stemUpper)) {
    return `项目名不能使用系统保留名称 '${cleaned}'`;
  }
  if (
    cleaned !== currentName &&
    state.projects.some(
      (p) => p.name === cleaned && p.name !== currentName
    )
  ) {
    return `项目 '${cleaned}' 已存在`;
  }
  return "";
}

function setStatus(text, type = "info", extra = {}) {
  state.statusText = text;
  state.statusType = type;
  state.statusCopyPath = extra.copyPath || "";
  const bar = state.overlayEl?.querySelector(".pm-status");
  if (!bar) return;

  bar.className = `pm-status ${type === "info" ? "" : type}`;
  bar.innerHTML = "";
  bar.appendChild(el("span", { className: "pm-status-text", textContent: text }));

  if (state.statusCopyPath) {
    const pathToCopy = state.statusCopyPath;
    bar.appendChild(
      el("button", {
        className: "pm-btn pm-btn-sm",
        textContent: "复制目录路径",
        onClick: async () => {
          const ok = await copyTextToClipboard(pathToCopy);
          setStatus(
            ok ? `已复制目录路径：${pathToCopy}` : `无法自动复制，请手动复制：${pathToCopy}`,
            ok ? "success" : "error"
          );
        },
      })
    );
  }
}

function getWidget(node, name) {
  return node?.widgets?.find((w) => w.name === name) || null;
}

function setWidgetValue(node, name, value) {
  const w = getWidget(node, name);
  if (!w) return;
  w.value = value;
  if (typeof w.callback === "function") {
    w.callback(value);
  }
}

function getManagerNodes() {
  return (app.graph?._nodes || []).filter((n) => n?.comfyClass === NODE_TYPE);
}

function resolveTargetNode() {
  const nodes = getManagerNodes();
  if (state.activeNode && nodes.includes(state.activeNode)) {
    return state.activeNode;
  }
  return nodes[0] || null;
}

function syncProjectToNode(project, node = resolveTargetNode()) {
  if (!node || !project) return;
  state.activeNode = node;
  setWidgetValue(node, "项目名", project.name || "");
  setWidgetValue(node, "正面提示词", project.positive_prompt || "");
  setWidgetValue(node, "负面提示词", project.negative_prompt || "");
  setWidgetValue(node, "说明信息", project.description || "");
  setWidgetValue(node, "拦截存储目录", Boolean(state.interceptSaveDir));
  node.setDirtyCanvas?.(true, true);
}

function clearProjectFromNodes(deletedName) {
  for (const node of getManagerNodes()) {
    const w = getWidget(node, "项目名");
    if (w && w.value === deletedName) {
      setWidgetValue(node, "项目名", "");
      setWidgetValue(node, "正面提示词", "");
      setWidgetValue(node, "负面提示词", "");
      setWidgetValue(node, "说明信息", "");
      node.setDirtyCanvas?.(true, true);
    }
  }
}

function renameProjectOnNodes(oldName, updatedProject) {
  for (const node of getManagerNodes()) {
    const w = getWidget(node, "项目名");
    if ((w && w.value === oldName) || node === state.activeNode) {
      setWidgetValue(node, "项目名", updatedProject.name || "");
      setWidgetValue(node, "说明信息", updatedProject.description || "");
      setWidgetValue(node, "正面提示词", updatedProject.positive_prompt || "");
      setWidgetValue(node, "负面提示词", updatedProject.negative_prompt || "");
      node.setDirtyCanvas?.(true, true);
    }
  }
}

export function applyProjectPrefix(prefix, projectName) {
  const cleanName = String(projectName || "").trim();
  if (!cleanName) return prefix;
  const normalized = String(prefix || "").replace(/\\/g, "/").replace(/^\/+/, "");
  const target = `${cleanName}/`;
  if (normalized.startsWith(target)) {
    return normalized;
  }
  return normalized ? `${target}${normalized}` : `${target}ComfyUI`;
}

export function interceptPromptOutput(output) {
  if (!output || typeof output !== "object") {
    return { intercepted: false, projectName: "", modified: 0 };
  }

  let projectName = "";
  let shouldIntercept = false;

  // Only intercept when a ProjectManagerNode exists in the submitted prompt graph.
  for (const nodeData of Object.values(output)) {
    if (nodeData?.class_type === NODE_TYPE && nodeData?.inputs) {
      const pName = String(nodeData.inputs["项目名"] || "").trim();
      const interceptFlag =
        nodeData.inputs["拦截存储目录"] !== undefined
          ? Boolean(nodeData.inputs["拦截存储目录"])
          : true;
      if (pName && interceptFlag) {
        projectName = pName;
        shouldIntercept = true;
        break;
      }
    }
  }

  if (!shouldIntercept || !projectName) {
    return { intercepted: false, projectName: "", modified: 0 };
  }

  let modified = 0;
  for (const nodeData of Object.values(output)) {
    const inputs = nodeData?.inputs;
    if (!inputs || typeof inputs !== "object") continue;
    if (typeof inputs.filename_prefix === "string") {
      const updated = applyProjectPrefix(inputs.filename_prefix, projectName);
      if (updated !== inputs.filename_prefix) {
        inputs.filename_prefix = updated;
        modified += 1;
      }
    }
  }

  return { intercepted: true, projectName, modified };
}

function installQueueInterceptor() {
  if (api.__pmInterceptInstalled) return;
  api.__pmInterceptInstalled = true;

  const originalQueuePrompt = api.queuePrompt.bind(api);
  api.queuePrompt = async function (number, promptData) {
    try {
      await flushPendingSave();
      const result = interceptPromptOutput(promptData?.output);
      if (result.intercepted && result.modified > 0) {
        console.log(
          `[ComfyUI-ProjectManager] 已拦截 ${result.modified} 个输出节点的存储目录，前缀设为: ${result.projectName}/`
        );
      }
    } catch (err) {
      console.warn("[ComfyUI-ProjectManager] 拦截存储目录时出错:", err);
    }

    return originalQueuePrompt(number, promptData);
  };
}

function installExecutedListener() {
  if (api.__pmExecutedListenerInstalled) return;
  api.__pmExecutedListenerInstalled = true;

  api.addEventListener?.("executed", () => {
    if (!state.overlayEl || !state.selectedName) return;
    if (state.executedRefreshTimer) {
      clearTimeout(state.executedRefreshTimer);
    }
    state.executedRefreshTimer = setTimeout(async () => {
      state.executedRefreshTimer = null;
      if (!state.overlayEl || !state.selectedName) return;
      const targetName = state.selectedName;
      const [imgRes] = await Promise.all([
        apiRequest(`/projects/${encodeURIComponent(targetName)}/images`),
        loadProjects(),
      ]);
      if (state.selectedName !== targetName) return;
      if (imgRes.ok) {
        state.images = imgRes.data.images || [];
        renderImageGrid();
      }
      renderProjectList();
    }, EXECUTED_REFRESH_DELAY_MS);
  });
}

function updateSaveBadge(mode, text) {
  const badge = state.formRefs?.saveBadge;
  if (!badge) return;
  badge.className = `pm-save-badge pm-save-${mode}`;
  badge.textContent = text;
}

function clearSaveTimer() {
  if (state.saveTimer) {
    clearTimeout(state.saveTimer);
    state.saveTimer = null;
  }
}

async function saveCurrentProject({ manual = false, includeRename = false } = {}) {
  clearSaveTimer();
  const refs = state.formRefs;
  if (!refs || !state.selectedProject || refs.projectName !== state.selectedProject.name) {
    return true;
  }

  const targetName = refs.projectName;
  const requestedName = refs.nameInput ? refs.nameInput.value.trim() : targetName;
  const wantsRename = Boolean(includeRename && requestedName !== targetName);

  if (wantsRename) {
    const nameErr = validateProjectNameClient(requestedName, targetName);
    if (nameErr) {
      if (refs.nameErrBox) {
        refs.nameErrBox.textContent = nameErr;
        refs.nameErrBox.style.display = "block";
      }
      setStatus(nameErr, "error");
      refs.nameInput?.focus();
      return false;
    }
  }

  if (!manual && !wantsRename && !state.dirty) {
    return true;
  }

  const payload = {
    description: refs.descInput.value,
    positive_prompt: refs.posInput.value,
    negative_prompt: refs.negInput.value,
  };
  if (wantsRename) {
    payload.new_name = requestedName;
  }

  state.isSaving = true;
  if (refs.saveBtn) refs.saveBtn.disabled = true;
  if (refs.renameBtn) refs.renameBtn.disabled = true;
  updateSaveBadge("saving", wantsRename ? "重命名并保存中..." : "保存中...");

  const runSave = async () => {
    try {
      const res = await apiRequest(`/projects/${encodeURIComponent(targetName)}`, {
        method: "PUT",
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        updateSaveBadge("error", "保存失败");
        const errMsg = res.data?.error || (wantsRename ? "重命名项目失败" : "保存失败");
        if (wantsRename && refs.nameErrBox) {
          refs.nameErrBox.textContent = errMsg;
          refs.nameErrBox.style.display = "block";
        }
        setStatus(errMsg, "error");
        return false;
      }

      const savedProject = res.data.project;
      const newName = savedProject.name;
      const renamed = newName !== targetName;

      const idx = state.projects.findIndex((p) => p.name === targetName);
      if (idx !== -1) {
        state.projects[idx] = savedProject;
        state.projects.sort((a, b) =>
          String(b.updated_at || "").localeCompare(String(a.updated_at || ""))
        );
      }

      if (state.selectedName === targetName && state.formRefs?.projectName === targetName) {
        const changedDuringSave =
          state.formRefs.descInput.value !== payload.description ||
          state.formRefs.posInput.value !== payload.positive_prompt ||
          state.formRefs.negInput.value !== payload.negative_prompt;

        state.selectedName = newName;
        state.selectedProject = savedProject;
        state.formRefs.projectName = newName;
        if (state.formRefs.titleEl) {
          state.formRefs.titleEl.textContent = newName;
        }
        if (state.formRefs.nameInput && renamed) {
          state.formRefs.nameInput.value = newName;
        }
        if (state.formRefs.nameErrBox) {
          state.formRefs.nameErrBox.textContent = "";
          state.formRefs.nameErrBox.style.display = "none";
        }

        if (renamed) {
          renameProjectOnNodes(targetName, savedProject);
        } else {
          syncProjectToNode(savedProject);
        }

        state.dirty = changedDuringSave;
        updateSaveBadge(changedDuringSave ? "dirty" : "saved", changedDuringSave ? "未保存" : "已保存");
        renderProjectList();

        if (renamed) {
          const imgRes = await apiRequest(`/projects/${encodeURIComponent(newName)}/images`);
          if (state.selectedName === newName && imgRes.ok) {
            state.images = imgRes.data.images || [];
            renderImageGrid();
          }
        }

        if (changedDuringSave) {
          scheduleAutoSave();
        }
      }

      if (renamed) {
        setStatus(`已将项目「${targetName}」重命名为「${newName}」（目录已同步更新）`, "success");
      } else if (manual) {
        setStatus(`已保存项目配置：${newName}`, "success");
      }
      return true;
    } finally {
      state.isSaving = false;
      if (state.formRefs?.saveBtn) {
        state.formRefs.saveBtn.disabled = false;
      }
      if (state.formRefs?.updateRenameBtnState) {
        state.formRefs.updateRenameBtnState();
      }
    }
  };

  const promise = runSave();
  state.savePromise = promise;
  const ok = await promise;
  if (state.savePromise === promise) {
    state.savePromise = null;
  }
  return ok;
}

function scheduleAutoSave() {
  state.dirty = true;
  updateSaveBadge("dirty", "未保存");
  clearSaveTimer();
  state.saveTimer = setTimeout(() => {
    state.saveTimer = null;
    if (state.dirty && !state.isSaving) {
      saveCurrentProject({ manual: false });
    }
  }, AUTOSAVE_DELAY_MS);
}

async function flushPendingSave() {
  clearSaveTimer();
  if (state.savePromise) {
    await state.savePromise;
  }
  if (state.dirty && state.formRefs && state.selectedProject) {
    return saveCurrentProject({ manual: false });
  }
  return true;
}

function openCreateProjectModal(onCreated) {
  const nameInput = el("input", {
    className: "pm-input",
    type: "text",
    placeholder: "请输入项目名（不支持 / \\ : * ? \" < > |）",
  });
  const descInput = el("textarea", {
    className: "pm-textarea",
    placeholder: "请输入项目说明信息（可选）",
  });
  const errBox = el("div", { className: "pm-inline-error", style: "display:none;" });
  let submitting = false;
  let unregisterModal = null;

  const close = () => {
    if (submitting) return;
    unregisterModal?.();
    overlay.remove();
  };

  const submitBtn = el("button", {
    className: "pm-btn pm-btn-primary",
    textContent: "确定创建",
  });

  const showError = (msg) => {
    errBox.textContent = msg;
    errBox.style.display = msg ? "block" : "none";
  };

  nameInput.addEventListener("input", () => {
    const val = nameInput.value;
    showError(val.trim() ? validateProjectNameClient(val) : "");
  });

  const submit = async () => {
    if (submitting) return;
    const name = nameInput.value.trim();
    const description = descInput.value.trim();
    const localErr = validateProjectNameClient(name);
    if (localErr) {
      showError(localErr);
      nameInput.focus();
      return;
    }

    submitting = true;
    submitBtn.disabled = true;
    submitBtn.textContent = "创建中...";
    showError("");

    try {
      const res = await apiRequest("/projects", {
        method: "POST",
        body: JSON.stringify({ name, description }),
      });
      if (!res.ok) {
        showError(res.data?.error || "创建项目失败");
        return;
      }
      submitting = false;
      close();
      if (typeof onCreated === "function") {
        await onCreated(res.data.project);
      }
    } finally {
      submitting = false;
      if (overlay.isConnected) {
        submitBtn.disabled = false;
        submitBtn.textContent = "确定创建";
      }
    }
  };

  submitBtn.addEventListener("click", submit);

  const overlay = el(
    "div",
    {
      className: "pm-overlay",
      style: "z-index:10010;",
      onClick: (e) => {
        if (e.target === overlay) close();
      },
    },
    [
      el("div", { className: "pm-modal pm-modal-sm" }, [
        el("div", { className: "pm-modal-header" }, [
          el("div", { className: "pm-modal-title", textContent: "创建项目" }),
          el("button", { className: "pm-close-btn", textContent: "×", onClick: close }),
        ]),
        el("div", { className: "pm-dialog-body" }, [
          el("div", { className: "pm-field" }, [
            el("label", { className: "pm-label", textContent: "项目名" }),
            nameInput,
          ]),
          el("div", { className: "pm-field" }, [
            el("label", { className: "pm-label", textContent: "说明信息" }),
            descInput,
          ]),
          errBox,
        ]),
        el("div", { className: "pm-dialog-footer" }, [
          el("button", { className: "pm-btn", textContent: "取消", onClick: close }),
          submitBtn,
        ]),
      ]),
    ]
  );

  nameInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      submit();
    }
  });

  unregisterModal = registerModal(close);
  document.body.appendChild(overlay);
  nameInput.focus();
}

function openCopyProjectModal(sourceName, onCopied) {
  const newNameInput = el("input", {
    className: "pm-input",
    type: "text",
    value: `${sourceName}_copy`,
    placeholder: "请输入新项目名",
  });
  const errBox = el("div", { className: "pm-inline-error", style: "display:none;" });
  let submitting = false;
  let unregisterModal = null;

  const close = () => {
    if (submitting) return;
    unregisterModal?.();
    overlay.remove();
  };

  const submitBtn = el("button", {
    className: "pm-btn pm-btn-primary",
    textContent: "确认复制",
  });

  const showError = (msg) => {
    errBox.textContent = msg;
    errBox.style.display = msg ? "block" : "none";
  };

  newNameInput.addEventListener("input", () => {
    const val = newNameInput.value;
    showError(val.trim() ? validateProjectNameClient(val) : "");
  });

  const submit = async () => {
    if (submitting) return;
    const newName = newNameInput.value.trim();
    const localErr = validateProjectNameClient(newName);
    if (localErr) {
      showError(localErr);
      newNameInput.focus();
      return;
    }

    submitting = true;
    submitBtn.disabled = true;
    submitBtn.textContent = "复制中...";
    showError("");

    try {
      await flushPendingSave();
      const res = await apiRequest(`/projects/${encodeURIComponent(sourceName)}/copy`, {
        method: "POST",
        body: JSON.stringify({ new_name: newName }),
      });
      if (!res.ok) {
        showError(res.data?.error || "复制项目失败");
        return;
      }
      submitting = false;
      close();
      if (typeof onCopied === "function") {
        await onCopied(res.data.project);
      }
    } finally {
      submitting = false;
      if (overlay.isConnected) {
        submitBtn.disabled = false;
        submitBtn.textContent = "确认复制";
      }
    }
  };

  submitBtn.addEventListener("click", submit);

  const overlay = el(
    "div",
    {
      className: "pm-overlay",
      style: "z-index:10010;",
      onClick: (e) => {
        if (e.target === overlay) close();
      },
    },
    [
      el("div", { className: "pm-modal pm-modal-sm" }, [
        el("div", { className: "pm-modal-header" }, [
          el("div", { className: "pm-modal-title", textContent: `复制项目：${sourceName}` }),
          el("button", { className: "pm-close-btn", textContent: "×", onClick: close }),
        ]),
        el("div", { className: "pm-dialog-body" }, [
          el("div", {
            className: "pm-hint",
            textContent: "仅复制项目配置文件（说明信息、正面提示词、负面提示词等），不复制图片。",
          }),
          el("div", { className: "pm-field" }, [
            el("label", { className: "pm-label", textContent: "新项目名" }),
            newNameInput,
          ]),
          errBox,
        ]),
        el("div", { className: "pm-dialog-footer" }, [
          el("button", { className: "pm-btn", textContent: "取消", onClick: close }),
          submitBtn,
        ]),
      ]),
    ]
  );

  newNameInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      submit();
    }
  });

  unregisterModal = registerModal(close);
  document.body.appendChild(overlay);
  newNameInput.focus();
  newNameInput.select();
}

function openDeleteWarningModal(projectName, count, previewFiles) {
  return new Promise((resolve) => {
    let settled = false;
    let unregisterModal = null;

    const finish = (confirmed) => {
      if (settled) return;
      settled = true;
      unregisterModal?.();
      overlay.remove();
      resolve(confirmed);
    };

    const previewItems = (previewFiles || []).map((name) =>
      el("li", { className: "pm-file-preview-item", textContent: name })
    );
    if (count > previewItems.length) {
      previewItems.push(
        el("li", {
          className: "pm-file-preview-more",
          textContent: `... 等共 ${count} 个文件/子目录`,
        })
      );
    }

    const overlay = el(
      "div",
      {
        className: "pm-overlay",
        style: "z-index:10015;",
        onClick: (e) => {
          if (e.target === overlay) finish(false);
        },
      },
      [
        el("div", { className: "pm-modal pm-modal-sm" }, [
          el("div", { className: "pm-modal-header" }, [
            el("div", { className: "pm-modal-title", textContent: "删除确认告警" }),
            el("button", {
              className: "pm-close-btn",
              textContent: "×",
              onClick: () => finish(false),
            }),
          ]),
          el("div", { className: "pm-dialog-body" }, [
            el("div", { className: "pm-warning-box" }, [
              el("div", {
                className: "pm-warning-title",
                textContent: `项目「${projectName}」目录中除配置文件外还存在 ${count} 个文件/子目录`,
              }),
              el("div", {
                className: "pm-warning-desc",
                textContent: "继续删除将永久移除整个项目目录及其中所有文件，此操作无法撤销。",
              }),
            ]),
            previewItems.length > 0
              ? el("ul", { className: "pm-file-preview-list" }, previewItems)
              : null,
          ]),
          el("div", { className: "pm-dialog-footer" }, [
            el("button", {
              className: "pm-btn",
              textContent: "取消",
              onClick: () => finish(false),
            }),
            el("button", {
              className: "pm-btn pm-btn-danger",
              textContent: "确认彻底删除",
              onClick: () => finish(true),
            }),
          ]),
        ]),
      ]
    );

    unregisterModal = registerModal(() => finish(false));
    document.body.appendChild(overlay);
  });
}

function openImageLightbox(images, startIndex = 0) {
  if (!Array.isArray(images) || images.length === 0) return;
  let index = Math.max(0, Math.min(startIndex, images.length - 1));
  let unregisterModal = null;

  const titleEl = el("div", { className: "pm-modal-title" });
  const openLinkEl = el("a", {
    className: "pm-btn pm-btn-sm",
    target: "_blank",
    rel: "noopener noreferrer",
    textContent: "新标签页打开",
    style: "text-decoration:none;",
  });
  const imgEl = el("img", { className: "pm-lightbox-img" });
  const metaEl = el("div", { className: "pm-lightbox-meta" });
  const prevBtn = el("button", {
    className: "pm-btn pm-lightbox-nav",
    textContent: "‹",
    title: "上一张 (←)",
  });
  const nextBtn = el("button", {
    className: "pm-btn pm-lightbox-nav",
    textContent: "›",
    title: "下一张 (→)",
  });

  const renderCurrent = () => {
    const img = images[index];
    const fullUrl = buildApiUrl(img.url);
    titleEl.textContent = `${img.filename} (${index + 1} / ${images.length})`;
    openLinkEl.href = fullUrl;
    imgEl.src = fullUrl;
    imgEl.alt = img.filename;

    const metaParts = [];
    const sizeText = formatFileSize(img.size);
    if (sizeText) metaParts.push(`大小：${sizeText}`);
    const timeText = formatDateTime(img.modified_at);
    if (timeText) metaParts.push(`修改时间：${timeText}`);
    metaEl.textContent = metaParts.join(" · ");

    const multi = images.length > 1;
    prevBtn.style.display = multi ? "inline-flex" : "none";
    nextBtn.style.display = multi ? "inline-flex" : "none";
  };

  const step = (delta) => {
    if (images.length <= 1) return;
    index = (index + delta + images.length) % images.length;
    renderCurrent();
  };

  prevBtn.addEventListener("click", () => step(-1));
  nextBtn.addEventListener("click", () => step(1));

  const onKeydown = (e) => {
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      step(-1);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      step(1);
    }
  };

  const close = () => {
    document.removeEventListener("keydown", onKeydown);
    unregisterModal?.();
    overlay.remove();
  };

  const overlay = el(
    "div",
    {
      className: "pm-overlay",
      style: "z-index:10020;",
      onClick: (e) => {
        if (e.target === overlay) close();
      },
    },
    [
      el("div", { className: "pm-modal pm-lightbox-modal" }, [
        el("div", { className: "pm-modal-header" }, [
          titleEl,
          el("div", { style: "display:flex;gap:8px;align-items:center;" }, [
            openLinkEl,
            el("button", { className: "pm-close-btn", textContent: "×", onClick: close }),
          ]),
        ]),
        el("div", { className: "pm-lightbox-body" }, [
          el("div", { className: "pm-lightbox-stage" }, [prevBtn, imgEl, nextBtn]),
          metaEl,
        ]),
      ]),
    ]
  );

  renderCurrent();
  document.addEventListener("keydown", onKeydown);
  unregisterModal = registerModal(close);
  document.body.appendChild(overlay);
}

async function deleteProjectWithConfirm(projectName, refreshCallback) {
  if (state.selectedName === projectName) {
    clearSaveTimer();
    state.dirty = false;
  }

  const firstTry = await apiRequest(`/projects/${encodeURIComponent(projectName)}?force=false`, {
    method: "DELETE",
  });

  if (firstTry.ok) {
    setStatus(`已删除项目：${projectName}`, "success");
    clearProjectFromNodes(projectName);
    if (state.selectedName === projectName) {
      state.selectedName = "";
      state.selectedProject = null;
      state.images = [];
      state.formRefs = null;
    }
    await refreshCallback();
    return;
  }

  if (firstTry.data?.needs_confirmation) {
    const count = firstTry.data.extra_files_count || 0;
    const preview = firstTry.data.extra_files_preview || [];
    const confirmed = await openDeleteWarningModal(projectName, count, preview);
    if (!confirmed) {
      setStatus("已取消删除", "info");
      return;
    }

    const secondTry = await apiRequest(`/projects/${encodeURIComponent(projectName)}?force=true`, {
      method: "DELETE",
    });
    if (!secondTry.ok) {
      setStatus(secondTry.data?.error || "删除项目失败", "error");
      return;
    }

    setStatus(`已删除项目及目录内文件：${projectName}`, "success");
    clearProjectFromNodes(projectName);
    if (state.selectedName === projectName) {
      state.selectedName = "";
      state.selectedProject = null;
      state.images = [];
      state.formRefs = null;
    }
    await refreshCallback();
    return;
  }

  setStatus(firstTry.data?.error || "删除项目失败", "error");
}

async function loadProjects() {
  const res = await apiRequest("/projects");
  if (!res.ok) {
    setStatus(res.data?.error || "加载项目列表失败", "error");
    return false;
  }
  state.projects = res.data.projects || [];
  return true;
}

async function selectProject(name) {
  if (state.selectedName && state.selectedName !== name) {
    await flushPendingSave();
  }
  state.selectedName = name;
  renderProjectList();

  const detailRes = await apiRequest(`/projects/${encodeURIComponent(name)}`);
  if (!detailRes.ok) {
    setStatus(detailRes.data?.error || "加载项目详情失败", "error");
    return;
  }
  if (state.selectedName !== name) return;

  state.selectedProject = detailRes.data.project;
  state.dirty = false;
  syncProjectToNode(state.selectedProject);

  const imgRes = await apiRequest(`/projects/${encodeURIComponent(name)}/images`);
  if (state.selectedName !== name) return;

  state.images = imgRes.ok ? imgRes.data.images || [] : [];
  renderProjectList();
  renderProjectDetails();
  setStatus(`已选中项目：${name}（共 ${state.images.length} 张图片）`, "info");
}

function renderProjectList() {
  const listEl = state.overlayEl?.querySelector(".pm-list");
  if (!listEl) return;

  listEl.innerHTML = "";
  const query = state.searchQuery.trim().toLowerCase();
  const filtered = query
    ? state.projects.filter(
        (p) =>
          p.name.toLowerCase().includes(query) ||
          (p.description || "").toLowerCase().includes(query)
      )
    : state.projects;

  if (filtered.length === 0) {
    listEl.appendChild(
      el("div", {
        className: "pm-empty",
        textContent:
          state.projects.length === 0
            ? "暂无项目，点击上方「创建项目」开始"
            : "未找到匹配的项目",
      })
    );
    return;
  }

  for (const proj of filtered) {
    const isActive = proj.name === state.selectedName;
    const item = el(
      "div",
      {
        className: `pm-list-item${isActive ? " active" : ""}`,
        onClick: () => selectProject(proj.name),
      },
      [
        el("div", { className: "pm-list-item-info" }, [
          el("div", { className: "pm-list-item-name", textContent: proj.name }),
          el("div", {
            className: "pm-list-item-meta",
            textContent: `${proj.image_count ?? 0} 张图片${
              proj.description ? ` · ${proj.description}` : ""
            }`,
          }),
        ]),
        el("button", {
          className: "pm-btn pm-btn-danger pm-btn-sm",
          textContent: "删除",
          onClick: (e) => {
            e.stopPropagation();
            deleteProjectWithConfirm(proj.name, async () => {
              await loadProjects();
              renderProjectList();
              if (!state.selectedProject) {
                renderProjectDetails();
              }
            });
          },
        }),
      ]
    );
    listEl.appendChild(item);
  }
}

function renderImageGrid() {
  const detailsEl = state.overlayEl?.querySelector(".pm-details");
  if (!detailsEl) return;
  const countEl = detailsEl.querySelector(".pm-images-count");
  const bodyEl = detailsEl.querySelector(".pm-images-body");
  if (!bodyEl) return;

  if (countEl) {
    countEl.textContent = `图片列表 (${state.images.length})`;
  }

  bodyEl.innerHTML = "";
  if (state.images.length === 0) {
    bodyEl.appendChild(el("div", { className: "pm-empty", textContent: "该目录中暂无图片文件。" }));
    return;
  }

  const grid = el(
    "div",
    { className: "pm-image-grid" },
    state.images.map((img, idx) =>
      el(
        "div",
        {
          className: "pm-thumb-card",
          title: `${img.filename}${img.size ? ` (${formatFileSize(img.size)})` : ""}`,
          onClick: () => openImageLightbox(state.images, idx),
        },
        [
          el("img", {
            className: "pm-thumb-img",
            src: buildApiUrl(img.thumb_url || img.url),
            alt: img.filename,
            loading: "lazy",
          }),
          el("div", { className: "pm-thumb-name", textContent: img.filename }),
        ]
      )
    )
  );
  bodyEl.appendChild(grid);
}

function renderProjectDetails() {
  const detailsEl = state.overlayEl?.querySelector(".pm-details");
  if (!detailsEl) return;

  detailsEl.innerHTML = "";
  const proj = state.selectedProject;
  if (!proj) {
    state.formRefs = null;
    detailsEl.appendChild(
      el("div", {
        className: "pm-empty",
        textContent: "请从左侧「项目列表」选择一个项目查看详情，或点击「创建项目」。",
      })
    );
    return;
  }

  const titleEl = el("div", { className: "pm-details-title", textContent: proj.name });
  const saveBadge = el("span", {
    className: "pm-save-badge pm-save-saved",
    textContent: "已保存",
  });
  const saveBtn = el("button", {
    className: "pm-btn pm-btn-primary",
    textContent: "保存配置",
    onClick: () => saveCurrentProject({ manual: true, includeRename: true }),
  });

  const nameInput = el("input", {
    className: "pm-input",
    type: "text",
    value: proj.name || "",
    placeholder: "项目名（修改后同步重命名项目目录）",
  });
  const nameErrBox = el("div", { className: "pm-inline-error", style: "display:none;" });
  const renameBtn = el("button", {
    className: "pm-btn",
    textContent: "修改名称",
    disabled: true,
    onClick: () => saveCurrentProject({ manual: true, includeRename: true }),
  });

  const updateRenameBtnState = () => {
    const current = state.formRefs?.projectName || proj.name;
    const candidate = nameInput.value.trim();
    if (candidate === current) {
      nameErrBox.textContent = "";
      nameErrBox.style.display = "none";
      renameBtn.disabled = true;
      return;
    }
    const err = validateProjectNameClient(candidate, current);
    nameErrBox.textContent = err;
    nameErrBox.style.display = err ? "block" : "none";
    renameBtn.disabled = Boolean(err) || state.isSaving;
  };

  nameInput.addEventListener("input", updateRenameBtnState);
  nameInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !renameBtn.disabled) {
      e.preventDefault();
      saveCurrentProject({ manual: true, includeRename: true });
    }
  });

  const descInput = el("input", {
    className: "pm-input",
    type: "text",
    value: proj.description || "",
    placeholder: "项目说明信息",
  });
  const posInput = el("textarea", {
    className: "pm-textarea pm-textarea-positive",
    placeholder: "输入正面提示词...",
  });
  posInput.value = proj.positive_prompt || "";

  const negInput = el("textarea", {
    className: "pm-textarea",
    placeholder: "输入负面提示词...",
  });
  negInput.value = proj.negative_prompt || "";

  for (const field of [descInput, posInput, negInput]) {
    field.addEventListener("input", () => scheduleAutoSave());
    field.addEventListener("blur", () => {
      if (state.dirty) {
        flushPendingSave();
      }
    });
  }

  state.formRefs = {
    projectName: proj.name,
    titleEl,
    nameInput,
    nameErrBox,
    renameBtn,
    updateRenameBtnState,
    descInput,
    posInput,
    negInput,
    saveBadge,
    saveBtn,
  };

  const getCurrentProjectName = () => state.formRefs?.projectName || proj.name;

  const openDir = async () => {
    const currentName = getCurrentProjectName();
    const res = await apiRequest(`/projects/${encodeURIComponent(currentName)}/open`, {
      method: "POST",
    });
    if (!res.ok) {
      setStatus(res.data?.error || "打开目录失败", "error", {
        copyPath: res.data?.path || state.selectedProject?.output_dir || "",
      });
      return;
    }
    setStatus(`已请求打开目录：${res.data.path || state.selectedProject?.output_dir}`, "success");
  };

  const refreshImages = async () => {
    const targetName = getCurrentProjectName();
    const [res] = await Promise.all([
      apiRequest(`/projects/${encodeURIComponent(targetName)}/images`),
      loadProjects(),
    ]);
    if (state.selectedName !== targetName) return;
    if (!res.ok) {
      setStatus(res.data?.error || "刷新图片列表失败", "error");
      return;
    }
    state.images = res.data.images || [];
    renderImageGrid();
    renderProjectList();
    setStatus(`已刷新图片列表（共 ${state.images.length} 张）`, "info");
  };

  detailsEl.appendChild(
    el("div", { className: "pm-details-header" }, [
      el("div", { className: "pm-details-title-group" }, [
        titleEl,
        saveBadge,
      ]),
      el("div", { className: "pm-details-actions" }, [
        saveBtn,
        el("button", {
          className: "pm-btn",
          textContent: "复制项目",
          onClick: () =>
            openCopyProjectModal(getCurrentProjectName(), async (copied) => {
              await loadProjects();
              await selectProject(copied.name);
              setStatus(`已复制项目：${copied.name}`, "success");
            }),
        }),
        el("button", { className: "pm-btn", textContent: "打开目录", onClick: openDir }),
        el("button", {
          className: "pm-btn pm-btn-danger",
          textContent: "删除项目",
          onClick: () =>
            deleteProjectWithConfirm(getCurrentProjectName(), async () => {
              await loadProjects();
              renderProjectList();
              renderProjectDetails();
            }),
        }),
      ]),
    ])
  );

  detailsEl.appendChild(
    el("div", { className: "pm-field" }, [
      el("label", { className: "pm-label", textContent: "项目名" }),
      el("div", { className: "pm-rename-row" }, [nameInput, renameBtn]),
      nameErrBox,
    ])
  );

  detailsEl.appendChild(
    el("div", { className: "pm-field" }, [
      el("label", { className: "pm-label", textContent: "说明信息" }),
      descInput,
    ])
  );

  detailsEl.appendChild(
    el("div", { className: "pm-field" }, [
      el("label", { className: "pm-label", textContent: "正面提示词" }),
      posInput,
    ])
  );

  detailsEl.appendChild(
    el("div", { className: "pm-field" }, [
      el("label", { className: "pm-label", textContent: "负面提示词" }),
      negInput,
    ])
  );

  detailsEl.appendChild(
    el("div", { className: "pm-images-section" }, [
      el("div", { className: "pm-images-header" }, [
        el("div", {
          className: "pm-label pm-images-count",
          textContent: `图片列表 (${state.images.length})`,
        }),
        el("button", { className: "pm-btn pm-btn-sm", textContent: "刷新图片", onClick: refreshImages }),
      ]),
      el("div", { className: "pm-images-body" }),
    ])
  );

  renderImageGrid();
}

async function openManagerModal(node = null) {
  injectStylesheet();
  const targetNode = node || resolveTargetNode();
  if (targetNode) {
    state.activeNode = targetNode;
    const nodeName = String(getWidget(targetNode, "项目名")?.value || "").trim();
    const interceptWidget = getWidget(targetNode, "拦截存储目录");
    if (interceptWidget) {
      state.interceptSaveDir = Boolean(interceptWidget.value);
    }
    if (nodeName) {
      state.selectedName = nodeName;
    }
  }

  if (state.overlayEl) {
    await flushPendingSave();
    state.overlayEl.remove();
    state.overlayEl = null;
  }

  let unregisterModal = null;
  const close = async () => {
    await flushPendingSave();
    unregisterModal?.();
    state.overlayEl?.remove();
    state.overlayEl = null;
    state.formRefs = null;
  };

  const hasNodeInGraph = getManagerNodes().length > 0;
  const interceptCheckbox = el("input", { type: "checkbox" });
  interceptCheckbox.checked = state.interceptSaveDir;
  interceptCheckbox.addEventListener("change", () => {
    state.interceptSaveDir = interceptCheckbox.checked;
    const currentNode = resolveTargetNode();
    if (currentNode) {
      setWidgetValue(currentNode, "拦截存储目录", state.interceptSaveDir);
      currentNode.setDirtyCanvas?.(true, true);
    }
    setStatus(
      state.interceptSaveDir
        ? currentNode
          ? "已开启「拦截存储目录」：提交时自动为输出节点补上项目前缀"
          : "已开启「拦截存储目录」（需画布存在项目管理节点才会生效）"
        : "已关闭「拦截存储目录」",
      "info"
    );
  });

  const searchInput = el("input", {
    className: "pm-input",
    type: "text",
    value: state.searchQuery,
    placeholder: "搜索项目...",
    onInput: (e) => {
      state.searchQuery = e.target.value;
      renderProjectList();
    },
  });

  const openedAt = Date.now();
  const overlay = el(
    "div",
    {
      className: "pm-overlay",
      onClick: (e) => {
        if (e.target === overlay && Date.now() - openedAt >= 250) close();
      },
    },
    [
      el("div", { className: "pm-modal" }, [
        el("div", { className: "pm-modal-header" }, [
          el("div", { className: "pm-modal-title", textContent: "项目管理 (Project Manager)" }),
          el("button", { className: "pm-close-btn", textContent: "×", onClick: close }),
        ]),
        el("div", { className: "pm-body" }, [
          el("div", { className: "pm-sidebar" }, [
            el("div", { className: "pm-sidebar-controls" }, [
              el("div", { style: "display:flex;gap:6px;" }, [
                el("button", {
                  className: "pm-btn pm-btn-primary pm-btn-block",
                  textContent: "创建项目",
                  onClick: () =>
                    openCreateProjectModal(async (created) => {
                      await loadProjects();
                      await selectProject(created.name);
                      setStatus(`已创建项目：${created.name}`, "success");
                    }),
                }),
                el("button", {
                  className: "pm-btn",
                  textContent: "刷新",
                  onClick: async () => {
                    await loadProjects();
                    renderProjectList();
                    setStatus("项目列表已刷新", "info");
                  },
                }),
              ]),
              searchInput,
              el("label", {
                className: "pm-toggle-row",
                title: hasNodeInGraph
                  ? "开启后提交时自动为输出节点补全 '{项目名}/' 前缀"
                  : "需画布中存在「项目管理」节点时生效",
              }, [
                el("span", { textContent: "拦截存储目录" }),
                interceptCheckbox,
              ]),
              !hasNodeInGraph
                ? el("div", {
                    className: "pm-hint",
                    textContent: "提示：当前画布未添加「项目管理」节点，提交时不会拦截目录。",
                  })
                : null,
            ]),
            el("div", { className: "pm-list" }),
          ]),
          el("div", { className: "pm-details" }),
        ]),
        el("div", { className: "pm-status", textContent: state.statusText }),
      ]),
    ]
  );

  state.overlayEl = overlay;
  unregisterModal = registerModal(close);
  document.body.appendChild(overlay);
  setStatus(state.statusText, state.statusType);

  await loadProjects();
  renderProjectList();
  if (state.selectedName && state.projects.some((p) => p.name === state.selectedName)) {
    await selectProject(state.selectedName);
  } else {
    state.selectedProject = null;
    state.images = [];
    renderProjectDetails();
  }
}

function attachGlobalMenuButton() {
  if (document.getElementById("pm-global-menu-btn")) return;

  // Modern ComfyUI top menu bar
  const settingsGroup = app.menu?.settingsGroup?.element;
  if (settingsGroup) {
    const btn = el("button", {
      id: "pm-global-menu-btn",
      className: "comfyui-button pm-menu-trigger",
      textContent: "项目管理",
      title: "打开项目管理面板",
      onClick: () => openManagerModal(),
    });
    settingsGroup.before(btn);
    return;
  }

  // Legacy ComfyUI sidebar menu fallback
  const legacyMenu = document.querySelector(".comfy-menu");
  if (legacyMenu) {
    const btn = el("button", {
      id: "pm-global-menu-btn",
      textContent: "项目管理",
      onClick: () => openManagerModal(),
    });
    legacyMenu.appendChild(btn);
  }
}

export function applyWidgetSideMargin(widget, margin = NODE_WIDGET_MARGIN) {
  if (!widget || widget.__pmMarginApplied) return;
  widget.__pmMarginApplied = true;

  const isDomWidget = Boolean(widget.element || widget.inputEl);
  if (isDomWidget) {
    if (widget.options && typeof widget.options === "object") {
      widget.options.margin = margin;
    } else {
      widget.options = { margin };
    }
    return;
  }

  const extra = Math.max(0, margin - NODE_CANVAS_BASE_MARGIN);
  if (extra <= 0) return;

  if (typeof widget.drawWidget === "function") {
    const origDrawWidget = widget.drawWidget;
    widget.drawWidget = function (ctx, options) {
      if (!options) {
        return origDrawWidget.call(this, ctx, options);
      }
      ctx.save();
      ctx.translate(extra, 0);
      try {
        const baseWidth = Number(options.width) || 300;
        const nextOptions = {
          ...options,
          width: Math.max(40, baseWidth - extra * 2),
          margin: NODE_CANVAS_BASE_MARGIN,
        };
        return origDrawWidget.call(this, ctx, nextOptions);
      } finally {
        ctx.restore();
      }
    };
  } else if (typeof widget.draw === "function") {
    const origDraw = widget.draw;
    widget.draw = function (ctx, node, widgetWidth, y, H) {
      ctx.save();
      ctx.translate(extra, 0);
      try {
        return origDraw.call(this, ctx, node, Math.max(40, widgetWidth - extra * 2), y, H);
      } finally {
        ctx.restore();
      }
    };
  }
}

export function computePromptWidgetHeights(node) {
  const fixedRowsHeight = NODE_WIDGET_START_Y + 24 + 24 + 24 + 16; // 项目名 + 说明信息 + 拦截存储目录 + 边距
  const nodeHeight = Number(node?.size?.[1]) || 320;
  const available = Math.max(
    POSITIVE_PROMPT_MIN_HEIGHT + NEGATIVE_PROMPT_MIN_HEIGHT,
    nodeHeight - fixedRowsHeight - 8
  );
  const positiveHeight = Math.max(
    POSITIVE_PROMPT_MIN_HEIGHT,
    Math.round((available * 2) / 3)
  );
  const negativeHeight = Math.max(
    NEGATIVE_PROMPT_MIN_HEIGHT,
    available - positiveHeight
  );
  return { positiveHeight, negativeHeight };
}

export function applyPromptWidgetHeights(node) {
  const posWidget = getWidget(node, "正面提示词");
  const negWidget = getWidget(node, "负面提示词");

  const configureHeight = (widget, key, minHeight) => {
    if (!widget || widget.__pmHeightConfigured) return;
    widget.__pmHeightConfigured = true;

    const getHeight = () => computePromptWidgetHeights(node)[key];
    if (widget.options && typeof widget.options === "object") {
      widget.options.getMinHeight = () => minHeight;
      widget.options.getHeight = getHeight;
      widget.options.getMaxHeight = getHeight;
    } else {
      widget.options = {
        getMinHeight: () => minHeight,
        getHeight,
        getMaxHeight: getHeight,
      };
    }

    widget.computeSize = (width) => [width || node?.size?.[0] || 340, getHeight()];
    widget.computeLayoutSize = () => {
      const h = getHeight();
      return {
        minHeight,
        prefHeight: h,
        maxHeight: h,
        minWidth: 120,
      };
    };
  };

  configureHeight(posWidget, "positiveHeight", POSITIVE_PROMPT_MIN_HEIGHT);
  configureHeight(negWidget, "negativeHeight", NEGATIVE_PROMPT_MIN_HEIGHT);
}

export function configureNodeWidgetInteractions(node, openModalFn = openManagerModal) {
  const nameWidget = getWidget(node, "项目名");
  if (nameWidget && !nameWidget.__pmClickModalBound) {
    nameWidget.__pmClickModalBound = true;
    let lastTriggerTs = 0;
    const triggerOpen = () => {
      const now = Date.now();
      if (now - lastTriggerTs < 250) return;
      lastTriggerTs = now;
      if (typeof setTimeout === "function") {
        setTimeout(() => openModalFn(node), 0);
      } else {
        openModalFn(node);
      }
    };
    nameWidget.__pmTriggerOpen = triggerOpen;
    nameWidget.onClick = () => {
      triggerOpen();
    };
    nameWidget.onPointerDown = () => {
      triggerOpen();
      return true;
    };
  }

  const descWidget = getWidget(node, "说明信息");
  if (descWidget && !descWidget.__pmReadonlyBound) {
    descWidget.__pmReadonlyBound = true;
    descWidget.onClick = () => {};
    descWidget.onPointerDown = () => true;
    if (descWidget.inputEl) {
      descWidget.inputEl.readOnly = true;
      descWidget.inputEl.disabled = true;
    }
  }

  const interceptWidget = getWidget(node, "拦截存储目录");
  if (interceptWidget && !interceptWidget.__pmToggleGuardBound) {
    interceptWidget.__pmToggleGuardBound = true;
    interceptWidget.__pmLastManualToggleTs = 0;
    if (typeof interceptWidget.onClick === "function") {
      const origOnClick = interceptWidget.onClick;
      interceptWidget.onClick = function () {
        if (Date.now() - (interceptWidget.__pmLastManualToggleTs || 0) < 250) {
          return;
        }
        return origOnClick.apply(this, arguments);
      };
    }
  }
}

export function handleNodeMouseDown(node, event, localPos, openModalFn = openManagerModal) {
  if (!node || node.flags?.collapsed || !Array.isArray(localPos)) {
    return false;
  }
  // Only intercept primary (left) button clicks; allow right-click context menu.
  if (event && typeof event.button === "number" && event.button !== 0) {
    return false;
  }

  const [localX, localY] = localPos;
  const nodeWidth = node.size?.[0] || 340;
  const minX = Math.max(0, NODE_WIDGET_MARGIN - 6);
  const maxX = Math.max(minX + 20, nodeWidth - NODE_WIDGET_MARGIN + 4);
  if (localX < minX || localX > maxX) {
    return false;
  }

  const { rects } = computeWidgetRects(node);
  const hitWidgetRect = (widgetName) => {
    const rect = rects.get(widgetName);
    if (!rect) return false;
    return localY >= rect.top - 3 && localY <= rect.bottom + 3;
  };

  if (hitWidgetRect("项目名")) {
    const nameWidget = getWidget(node, "项目名");
    if (typeof nameWidget?.__pmTriggerOpen === "function") {
      nameWidget.__pmTriggerOpen();
    } else {
      openModalFn(node);
    }
    return true;
  }

  if (hitWidgetRect("说明信息")) {
    return true;
  }

  if (hitWidgetRect("拦截存储目录")) {
    const interceptWidget = getWidget(node, "拦截存储目录");
    if (interceptWidget) {
      interceptWidget.__pmLastManualToggleTs = Date.now();
      const nextVal = !Boolean(interceptWidget.value);
      state.activeNode = node;
      state.interceptSaveDir = nextVal;
      setWidgetValue(node, "拦截存储目录", nextVal);
      node.setDirtyCanvas?.(true, true);
      return true;
    }
  }

  return false;
}

function bindNodeWidgetSync(node) {
  const interceptWidget = getWidget(node, "拦截存储目录");
  if (interceptWidget && !interceptWidget.__pmBound) {
    interceptWidget.__pmBound = true;
    const origCb = interceptWidget.callback;
    interceptWidget.callback = function (val) {
      state.activeNode = node;
      state.interceptSaveDir = Boolean(val);
      return origCb?.apply(this, arguments);
    };
  }

  const nameWidget = getWidget(node, "项目名");
  if (nameWidget && !nameWidget.__pmBound) {
    nameWidget.__pmBound = true;
    const origCb = nameWidget.callback;
    nameWidget.callback = function (val) {
      state.activeNode = node;
      state.selectedName = String(val || "").trim();
      return origCb?.apply(this, arguments);
    };
  }

  configureNodeWidgetInteractions(node);
  applyPromptWidgetHeights(node);

  for (const widget of node?.widgets || []) {
    applyWidgetSideMargin(widget, NODE_WIDGET_MARGIN);
  }

  for (const [widgetName, meta] of Object.entries(MULTILINE_WIDGET_META)) {
    const widget = getWidget(node, widgetName);
    if (widget?.inputEl) {
      if (!widget.inputEl.placeholder) {
        widget.inputEl.placeholder = meta.placeholder;
      }
      widget.inputEl.title = meta.title;
    }
  }
}

async function syncNodeFromServerIfBound(node) {
  const pName = String(getWidget(node, "项目名")?.value || "").trim();
  if (!pName) return;
  try {
    const res = await apiRequest(`/projects/${encodeURIComponent(pName)}`);
    if (!res.ok || !res.data?.project) return;
    const currentName = String(getWidget(node, "项目名")?.value || "").trim();
    if (currentName !== pName) return;
    const project = res.data.project;
    setWidgetValue(node, "说明信息", project.description || "");
    setWidgetValue(node, "正面提示词", project.positive_prompt || "");
    setWidgetValue(node, "负面提示词", project.negative_prompt || "");
    node.setDirtyCanvas?.(true, true);
  } catch {
    // Ignore transient load failures
  }
}

function getVisibleWidgets(node) {
  return (node?.widgets || []).filter(
    (w) => w && !w.hidden && w.type !== "converted-widget"
  );
}

function computeWidgetRects(node) {
  const widgets = getVisibleWidgets(node);
  const startY =
    typeof node?.widgets_start_y === "number" ? node.widgets_start_y : NODE_WIDGET_START_Y;
  const nodeWidth = node?.size?.[0] || 340;

  const rects = new Map();
  let cursorY = startY;
  let lastBottom = startY;

  for (let i = 0; i < widgets.length; i += 1) {
    const w = widgets[i];
    const measuredY =
      typeof w.y === "number" && Number.isFinite(w.y)
        ? w.y
        : typeof w.last_y === "number" && Number.isFinite(w.last_y)
          ? w.last_y
          : null;
    const hasMeasuredY = measuredY !== null;
    const top = hasMeasuredY ? measuredY : cursorY;

    let height = 20;
    const next = widgets[i + 1];
    const nextMeasuredY =
      next && typeof next.y === "number" && Number.isFinite(next.y)
        ? next.y
        : next && typeof next.last_y === "number" && Number.isFinite(next.last_y)
          ? next.last_y
          : null;
    if (hasMeasuredY && nextMeasuredY !== null && nextMeasuredY > top) {
      height = Math.max(20, nextMeasuredY - top - 4);
    } else if (typeof w.computedHeight === "number" && w.computedHeight > 0) {
      height = w.computedHeight;
    } else if (typeof w.computeSize === "function") {
      const sz = w.computeSize(nodeWidth);
      if (Array.isArray(sz) && sz[1] > 0) {
        height = sz[1];
      }
    } else if (w.inputEl) {
      height = 60;
    }

    const bottom = top + height;
    rects.set(w.name, { top, height, bottom, centerY: top + height / 2 });
    cursorY = bottom + 4;
    if (bottom > lastBottom) {
      lastBottom = bottom;
    }
  }

  return { rects, lastBottom };
}

export function isOutputSlotHidden(node, slotIndex) {
  if (node?.properties?.showExtraOutputs) return false;
  const slot = node?.outputs?.[slotIndex];
  if (!slot) return false;
  if (Array.isArray(slot.links) && slot.links.length > 0) return false;
  return HIDDEN_BY_DEFAULT_OUTPUT_NAMES.has(slot.name);
}

export function computeOutputSlotLocalPos(node, slotIndex) {
  const slot = node?.outputs?.[slotIndex];
  if (!slot) return null;

  if (isOutputSlotHidden(node, slotIndex)) {
    slot.label = " ";
    return [...HIDDEN_SLOT_OFFSCREEN_POS];
  }

  const nodeWidth = node?.size?.[0] || 340;
  const localX = Math.max(20, nodeWidth - NODE_SLOT_OFFSET_X);
  const { rects, lastBottom } = computeWidgetRects(node);

  const widgetName = SLOT_TO_WIDGET_NAME[slot.name];
  if (widgetName && rects.has(widgetName)) {
    slot.label = " ";
    return [localX, rects.get(widgetName).centerY];
  }

  // Standalone outputs without a matching widget (e.g. 输出目录) sit cleanly at the bottom
  slot.label = slot.name;
  let standaloneIdx = 0;
  for (let i = 0; i < slotIndex; i += 1) {
    const prev = node.outputs[i];
    if (prev && !isOutputSlotHidden(node, i) && !SLOT_TO_WIDGET_NAME[prev.name]) {
      standaloneIdx += 1;
    }
  }
  return [localX, lastBottom + 14 + standaloneIdx * 20];
}

export function syncOutputSlotPositions(node) {
  if (!node?.outputs) return false;
  if (node.flags?.collapsed) {
    let cleared = false;
    for (const slot of node.outputs) {
      if (slot && slot.pos !== undefined) {
        slot.pos = undefined;
        cleared = true;
      }
    }
    return cleared;
  }

  let changed = false;
  for (let i = 0; i < node.outputs.length; i += 1) {
    const slot = node.outputs[i];
    if (!slot) continue;
    const nextPos = computeOutputSlotLocalPos(node, i);
    if (!nextPos) continue;
    const prev = slot.pos;
    if (
      !Array.isArray(prev) ||
      Math.abs(prev[0] - nextPos[0]) > 0.5 ||
      Math.abs(prev[1] - nextPos[1]) > 0.5
    ) {
      slot.pos = nextPos;
      changed = true;
    }
  }
  return changed;
}

function hasExtraOutputLinks(node) {
  if (!Array.isArray(node?.outputs)) return false;
  for (let i = 0; i < node.outputs.length; i += 1) {
    const slot = node.outputs[i];
    if (!slot || !HIDDEN_BY_DEFAULT_OUTPUT_NAMES.has(slot.name)) continue;
    if (Array.isArray(slot.links) && slot.links.length > 0) {
      return true;
    }
  }
  return false;
}

export function removeDeprecatedOutputs(node) {
  if (!Array.isArray(node?.outputs)) return false;
  let removed = false;
  for (let i = node.outputs.length - 1; i >= 0; i -= 1) {
    const slot = node.outputs[i];
    if (slot && REMOVED_OUTPUT_NAMES.has(slot.name)) {
      if (typeof node.removeOutput === "function") {
        node.removeOutput(i);
      } else {
        node.outputs.splice(i, 1);
      }
      removed = true;
    }
  }
  return removed;
}

export function applyExtraOutputsVisibility(node, show) {
  if (!node) return;
  removeDeprecatedOutputs(node);
  node.properties = node.properties || {};
  const visible = Boolean(show);
  node.properties.showExtraOutputs = visible;

  if (!visible && Array.isArray(node.outputs)) {
    for (let i = 0; i < node.outputs.length; i += 1) {
      const slot = node.outputs[i];
      if (slot && HIDDEN_BY_DEFAULT_OUTPUT_NAMES.has(slot.name)) {
        if (Array.isArray(slot.links) && slot.links.length > 0) {
          node.disconnectOutput?.(i);
        }
      }
    }
  }

  syncOutputSlotPositions(node);
}

function withVisibleOutputs(node, fn) {
  if (
    node?.comfyClass === NODE_TYPE &&
    !node.flags?.collapsed &&
    Array.isArray(node.outputs) &&
    !node.properties?.showExtraOutputs
  ) {
    syncOutputSlotPositions(node);
    const origOutputs = node.outputs;
    node.outputs = origOutputs.filter((_slot, idx) => !isOutputSlotHidden(node, idx));
    try {
      return fn();
    } finally {
      node.outputs = origOutputs;
    }
  }
  return fn();
}

export function installCanvasSlotVisibilityPatch(canvasClass = null) {
  const CanvasCtor = canvasClass || globalThis.LGraphCanvas || app.canvas?.constructor;
  if (!CanvasCtor?.prototype || CanvasCtor.prototype.__pmSlotVisibilityPatched) {
    return;
  }
  CanvasCtor.prototype.__pmSlotVisibilityPatched = true;

  if (typeof CanvasCtor.prototype.drawNode === "function") {
    const origDrawNode = CanvasCtor.prototype.drawNode;
    CanvasCtor.prototype.drawNode = function (node, ctx) {
      return withVisibleOutputs(node, () => origDrawNode.apply(this, arguments));
    };
  }

  if (typeof CanvasCtor.prototype.isOverNodeOutput === "function") {
    const origIsOverNodeOutput = CanvasCtor.prototype.isOverNodeOutput;
    CanvasCtor.prototype.isOverNodeOutput = function (node, x, y, pos) {
      const idx = origIsOverNodeOutput.apply(this, arguments);
      if (idx >= 0 && node?.comfyClass === NODE_TYPE && isOutputSlotHidden(node, idx)) {
        return -1;
      }
      return idx;
    };
  }
}

app.registerExtension({
  name: EXTENSION_NAME,
  async setup() {
    injectStylesheet();
    installQueueInterceptor();
    installExecutedListener();
    installCanvasSlotVisibilityPatch();
    attachGlobalMenuButton();
  },
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData.name !== NODE_TYPE) return;

    const origDrawSlots = nodeType.prototype.drawSlots;
    if (typeof origDrawSlots === "function") {
      nodeType.prototype.drawSlots = function () {
        return withVisibleOutputs(this, () => origDrawSlots.apply(this, arguments));
      };
    }

    const origOnNodeCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const result = origOnNodeCreated?.apply(this, arguments);

      injectStylesheet();
      installCanvasSlotVisibilityPatch();
      this.widgets_up = true;
      this.widgets_start_y = NODE_WIDGET_START_Y;
      this.properties = this.properties || {};
      if (this.properties.showExtraOutputs === undefined) {
        this.properties.showExtraOutputs = false;
      }

      bindNodeWidgetSync(this);

      applyExtraOutputsVisibility(this, Boolean(this.properties.showExtraOutputs));
      this.setSize([Math.max(this.size[0] || 320, 340), Math.max(this.size[1] || 320, 320)]);
      syncOutputSlotPositions(this);
      return result;
    };

    const origOnConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function () {
      const result = origOnConfigure?.apply(this, arguments);
      installCanvasSlotVisibilityPatch();
      this.widgets_up = true;
      this.widgets_start_y = NODE_WIDGET_START_Y;
      this.properties = this.properties || {};
      const shouldShow =
        Boolean(this.properties.showExtraOutputs) || hasExtraOutputLinks(this);
      bindNodeWidgetSync(this);
      applyExtraOutputsVisibility(this, shouldShow);
      syncOutputSlotPositions(this);
      syncNodeFromServerIfBound(this);
      return result;
    };

    const origGetSlotInPosition = nodeType.prototype.getSlotInPosition;
    if (typeof origGetSlotInPosition === "function") {
      nodeType.prototype.getSlotInPosition = function (x, y) {
        const hit = origGetSlotInPosition.apply(this, arguments);
        if (hit && hit.output && isOutputSlotHidden(this, hit.slot)) {
          return null;
        }
        return hit;
      };
    }

    const origGetConnectionPos = nodeType.prototype.getConnectionPos;
    nodeType.prototype.getConnectionPos = function (isInput, slotNumber, out) {
      if (
        !isInput &&
        !this.flags?.collapsed &&
        Array.isArray(this.outputs) &&
        this.outputs[slotNumber]
      ) {
        const localPos = computeOutputSlotLocalPos(this, slotNumber);
        if (localPos) {
          this.outputs[slotNumber].pos = localPos;
          const target = out || [0, 0];
          target[0] = this.pos[0] + localPos[0];
          target[1] = this.pos[1] + localPos[1];
          return target;
        }
      }
      return origGetConnectionPos?.apply(this, arguments);
    };

    const origGetOutputPos = nodeType.prototype.getOutputPos;
    nodeType.prototype.getOutputPos = function (slotNumber, out) {
      if (
        !this.flags?.collapsed &&
        Array.isArray(this.outputs) &&
        this.outputs[slotNumber]
      ) {
        const localPos = computeOutputSlotLocalPos(this, slotNumber);
        if (localPos) {
          this.outputs[slotNumber].pos = localPos;
          const target = out || [0, 0];
          target[0] = this.pos[0] + localPos[0];
          target[1] = this.pos[1] + localPos[1];
          return target;
        }
      }
      if (typeof origGetOutputPos === "function") {
        return origGetOutputPos.apply(this, arguments);
      }
      return this.getConnectionPos(false, slotNumber, out);
    };

    const origOnMouseDown = nodeType.prototype.onMouseDown;
    nodeType.prototype.onMouseDown = function (event, localPos, canvas) {
      if (handleNodeMouseDown(this, event, localPos)) {
        return true;
      }
      return origOnMouseDown?.apply(this, arguments);
    };

    const origOnDrawForeground = nodeType.prototype.onDrawForeground;
    nodeType.prototype.onDrawForeground = function (ctx) {
      installCanvasSlotVisibilityPatch();
      const removedDeprecated = removeDeprecatedOutputs(this);
      const result = origOnDrawForeground?.apply(this, arguments);
      const changed = syncOutputSlotPositions(this);
      if (removedDeprecated || changed) {
        this.setDirtyCanvas?.(removedDeprecated, true);
      }
      return result;
    };

    const origOnResize = nodeType.prototype.onResize;
    nodeType.prototype.onResize = function (size) {
      const result = origOnResize?.apply(this, arguments);
      syncOutputSlotPositions(this);
      return result;
    };

    const origComputeSize = nodeType.prototype.computeSize;
    nodeType.prototype.computeSize = function (out) {
      const size = origComputeSize?.apply(this, arguments) || [340, 320];
      const minPromptNodeHeight =
        NODE_WIDGET_START_Y +
        24 +
        24 +
        24 +
        16 +
        POSITIVE_PROMPT_MIN_HEIGHT +
        NEGATIVE_PROMPT_MIN_HEIGHT +
        8;
      size[1] = Math.max(size[1], minPromptNodeHeight);
      return size;
    };

    const origGetExtraMenuOptions = nodeType.prototype.getExtraMenuOptions;
    nodeType.prototype.getExtraMenuOptions = function (canvas, options) {
      const result = origGetExtraMenuOptions?.apply(this, arguments);
      if (Array.isArray(options)) {
        const isShown = Boolean(this.properties?.showExtraOutputs);
        options.push(
          null,
          {
            content: "创建项目",
            callback: () =>
              openCreateProjectModal(async (created) => {
                state.activeNode = this;
                state.selectedName = created.name;
                state.selectedProject = created;
                syncProjectToNode(created, this);
                await loadProjects();
                await openManagerModal(this);
              }),
          },
          {
            content: "打开项目列表 / 详情",
            callback: () => openManagerModal(this),
          },
          {
            content: isShown
              ? "隐藏「说明信息」连接点"
              : "显示「说明信息」连接点",
            callback: () => {
              applyExtraOutputsVisibility(this, !isShown);
              this.setDirtyCanvas?.(true, true);
            },
          }
        );
      }
      return result;
    };
  },
});
