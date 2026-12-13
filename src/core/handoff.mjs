// 共享长文交接打包与跨上下文附件安全过滤引擎（供 WorkflowService 与 CoordinatorService 共用）。

import crypto from "node:crypto";
import { extractHubFileId } from "../store/files.mjs";
import { deviceOwnsAgent } from "./access.mjs";

export const HANDOFF_INLINE_LIMIT = 6000;
export const HANDOFF_PREVIEW_LEN = 2500;
export const HANDOFF_TTL_MS = 30 * 24 * 3600 * 1000;

export function isHandoffFilename(name) {
  return /^(step_\d+_handoff\.md|handoff_[A-Za-z0-9_]+\.md|review_feedback_[a-z0-9]+\.md)$/.test(
    String(name || "").trim()
  );
}

export function attachmentDisplayName(att, fallback = "attachment") {
  if (!att) return fallback;
  if (typeof att === "string") return att.split("/").pop()?.slice(0, 200) || fallback;
  return String(att.name || att.uri || att.url || att.id || fallback).slice(0, 200);
}

function buildHubAttachmentRef(meta, rawAtt = null) {
  return {
    id: meta.id,
    uri: meta.uri,
    name: (typeof rawAtt === "object" && rawAtt?.name) || meta.name,
    mime: meta.mime,
    size: meta.size,
    sha256: meta.sha256,
    download_path: `/api/v1/files/${meta.id}`,
  };
}

// 锁外预先将 .md 交接文本落盘到 staged Blob（或命中既有同 SHA-256 记录），不持有 SQLite 写锁。
export function prepareMarkdownAttachment(
  fileStore,
  {
    content,
    filename,
    sourceTaskId = null,
    ttlMs = HANDOFF_TTL_MS,
  } = {}
) {
  if (!fileStore) return null;
  const buf = Buffer.from(String(content || ""), "utf8");
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  const existing =
    typeof fileStore.findBySha256AndTask === "function"
      ? fileStore.findBySha256AndTask({ sha256, name: filename, taskId: sourceTaskId })
      : null;
  if (existing) {
    return {
      sha256,
      filename,
      sourceTaskId,
      staged: null,
      existingMeta: existing,
      attachment: buildHubAttachmentRef(existing),
      committed: false,
    };
  }
  const staged =
    typeof fileStore.stageBlob === "function"
      ? fileStore.stageBlob({
          buffer: buf,
          name: filename,
          mime: "text/markdown",
          ownerNode: "hub",
          ttlMs,
        })
      : fileStore.put({
          buffer: buf,
          name: filename,
          mime: "text/markdown",
          ownerNode: "hub",
          taskId: sourceTaskId,
          ttlMs,
        });
  const isStaged = typeof fileStore.stageBlob === "function";
  return {
    sha256,
    filename,
    sourceTaskId,
    staged: isStaged ? staged : null,
    existingMeta: isStaged ? null : staged,
    attachment: buildHubAttachmentRef(staged),
    committed: !isStaged,
  };
}

// 锁内将已准备好的 staged Blob 写入 SQLite files/file_links 元数据（零磁盘写盘）。
export function commitPreparedHandoff(
  fileStore,
  prepared,
  { trustedIds = null, createdFileIds = null } = {}
) {
  if (!fileStore || !prepared) return null;
  if (prepared.existingMeta) {
    if (trustedIds instanceof Set) trustedIds.add(prepared.existingMeta.id);
    if (!prepared.committed && Array.isArray(createdFileIds) && prepared.staged === null && !prepared.reused) {
      // existingMeta 本身已存在，不计入本次新建清理集合
    }
    return buildHubAttachmentRef(prepared.existingMeta);
  }
  if (!prepared.staged) return prepared.attachment || null;

  const raceHit =
    typeof fileStore.findBySha256AndTask === "function"
      ? fileStore.findBySha256AndTask({
          sha256: prepared.sha256,
          name: prepared.filename,
          taskId: prepared.sourceTaskId,
        })
      : null;
  if (raceHit) {
    if (typeof fileStore.discardStagedBlob === "function") {
      fileStore.discardStagedBlob(prepared.staged);
    }
    prepared.committed = false;
    prepared.staged = null;
    prepared.existingMeta = raceHit;
    if (trustedIds instanceof Set) trustedIds.add(raceHit.id);
    return buildHubAttachmentRef(raceHit);
  }

  const meta =
    typeof fileStore.commitStagedBlob === "function"
      ? fileStore.commitStagedBlob(prepared.staged, { taskId: prepared.sourceTaskId })
      : prepared.staged;
  prepared.committed = true;
  prepared.committedFileId = meta?.id || null;
  if (Array.isArray(createdFileIds)) createdFileIds.push(meta.id);
  if (trustedIds instanceof Set) trustedIds.add(meta.id);
  return buildHubAttachmentRef(meta);
}

export function discardPreparedHandoffs(fileStore, preparedList = []) {
  if (!fileStore || typeof fileStore.discardStagedBlob !== "function") return;
  for (const item of Array.isArray(preparedList) ? preparedList : []) {
    if (!item?.staged) continue;
    if (!item.committed) {
      fileStore.discardStagedBlob(item.staged);
      continue;
    }
    // 若内层 SAVEPOINT 已提交但外层事务随后回滚，数据库记录已撤销，需兜底清理磁盘孤儿 Blob
    if (
      item.committedFileId &&
      fileStore.store &&
      typeof fileStore.store.getFileMeta === "function" &&
      !fileStore.store.getFileMeta(item.committedFileId)
    ) {
      fileStore.discardStagedBlob(item.staged);
    }
  }
}

export function prepareHandoffPackage(
  fileStore,
  {
    handoffText,
    inlineCheckText = null,
    filename,
    roundNo = null,
    sourceTaskId = null,
    inlineLimit = HANDOFF_INLINE_LIMIT,
    previewLen = HANDOFF_PREVIEW_LEN,
    previewNotice = null,
    compactText = null,
  } = {}
) {
  const text = String(handoffText || "").trim();
  const checkText =
    inlineCheckText !== null && inlineCheckText !== undefined
      ? String(inlineCheckText).trim()
      : text;
  if (!text) return { inlineText: "", extraAttachment: null, prepared: null };
  if (checkText.length <= inlineLimit || !fileStore) {
    return { inlineText: checkText, extraAttachment: null, prepared: null };
  }
  const prepared = prepareMarkdownAttachment(fileStore, {
    content: text,
    filename,
    sourceTaskId,
  });
  const extraAttachment = prepared?.attachment || null;
  const roundPrefix = roundNo ? `第 ${roundNo} 轮` : "";
  const notice =
    typeof previewNotice === "function"
      ? previewNotice({ meta: extraAttachment, length: text.length, roundNo })
      : roundNo
        ? `> ${roundPrefix}完整汇总材料共 ${text.length} 字，已自动保存为附件「${extraAttachment.name}」(${extraAttachment.uri})，请按需读取该附件获取全部细节。`
        : `> 完整交接材料共 ${text.length} 字，已自动保存为附件「${extraAttachment.name}」(${extraAttachment.uri})，请先读取该附件获取全部细节。`;
  const bodyHead =
    typeof compactText === "string" && compactText.trim()
      ? compactText.trim()
      : checkText.slice(0, previewLen);
  const inlineText = `${bodyHead}\n\n${notice}`;
  return { inlineText, extraAttachment, prepared };
}

// 按 SHA-256 幂等落盘或复用 .md 交接附件；仅当本次新建落盘时将 fileId 写入 createdFileIds 以便事务回滚清理。
export function storeMarkdownAttachment(
  fileStore,
  {
    content,
    filename,
    sourceTaskId = null,
    trustedIds = null,
    createdFileIds = null,
    ttlMs = HANDOFF_TTL_MS,
  } = {}
) {
  if (!fileStore) return null;
  const buf = Buffer.from(String(content || ""), "utf8");
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  let meta =
    typeof fileStore.findBySha256AndTask === "function"
      ? fileStore.findBySha256AndTask({ sha256, name: filename, taskId: sourceTaskId })
      : null;
  if (!meta) {
    meta = fileStore.put({
      buffer: buf,
      name: filename,
      mime: "text/markdown",
      ownerNode: "hub",
      taskId: sourceTaskId,
      ttlMs,
    });
    if (Array.isArray(createdFileIds)) createdFileIds.push(meta.id);
  }
  if (trustedIds instanceof Set) trustedIds.add(meta.id);
  return buildHubAttachmentRef(meta);
}

// 统一判断文本是否超出内联阈值：未超限或无 fileStore 时直接内联，超限时落盘 .md 并返回节选与附件引用。
export function buildHandoffPackage(
  fileStore,
  {
    handoffText,
    inlineCheckText = null,
    filename,
    roundNo = null,
    sourceTaskId = null,
    trustedIds = null,
    inlineLimit = HANDOFF_INLINE_LIMIT,
    previewLen = HANDOFF_PREVIEW_LEN,
    previewNotice = null,
    compactText = null,
  } = {}
) {
  const text = String(handoffText || "").trim();
  const checkText =
    inlineCheckText !== null && inlineCheckText !== undefined
      ? String(inlineCheckText).trim()
      : text;
  if (!text) return { inlineText: "", extraAttachment: null, createdFileId: null };
  if (checkText.length <= inlineLimit || !fileStore) {
    return { inlineText: checkText, extraAttachment: null, createdFileId: null };
  }

  const createdFileIds = [];
  const extraAttachment = storeMarkdownAttachment(fileStore, {
    content: text,
    filename,
    sourceTaskId,
    trustedIds,
    createdFileIds,
  });
  const roundPrefix = roundNo ? `第 ${roundNo} 轮` : "";
  const notice =
    typeof previewNotice === "function"
      ? previewNotice({ meta: extraAttachment, length: text.length, roundNo })
      : roundNo
        ? `> ${roundPrefix}完整汇总材料共 ${text.length} 字，已自动保存为附件「${extraAttachment.name}」(${extraAttachment.uri})，请按需读取该附件获取全部细节。`
        : `> 完整交接材料共 ${text.length} 字，已自动保存为附件「${extraAttachment.name}」(${extraAttachment.uri})，请先读取该附件获取全部细节。`;
  const bodyHead =
    typeof compactText === "string" && compactText.trim()
      ? compactText.trim()
      : checkText.slice(0, previewLen);
  const inlineText = `${bodyHead}\n\n${notice}`;
  return { inlineText, extraAttachment, createdFileId: createdFileIds[0] || null };
}

// 安全收集可向下游交接的附件：严格阻断 Worker 回执夹带异上下文文件或未授权外部 URI。
export function collectValidTaskAttachments(
  store,
  tasks = [],
  {
    contextId = "",
    allowedInitFileIds = new Set(),
    includeInputNonHub = true,
    isolateInputCrossContext = false,
  } = {}
) {
  const valid = [];
  const trustedIds = new Set();
  const dropped = [];
  const missingHandoffNames = [];
  const expiredAttachmentNames = [];
  const seen = new Set();
  const initSet = allowedInitFileIds instanceof Set ? allowedInitFileIds : new Set();

  const isCrossContextFile = (fid) => {
    if (!contextId || initSet.has(fid)) return false;
    const linked = typeof store.listFileLinkedTasks === "function" ? store.listFileLinkedTasks(fid) : [];
    return linked.some((lt) => lt.context_id && lt.context_id !== contextId);
  };

  for (const t of Array.isArray(tasks) ? tasks : []) {
    if (!t) continue;
    const inputHubIdsOnTask = new Set();

    for (const att of t.attachments || []) {
      if (!att) continue;
      const fid = extractHubFileId(att);
      const name = attachmentDisplayName(att, fid || "attachment");
      const key = fid ? `hub:${fid}` : String(att?.uri || att?.url || att?.name || JSON.stringify(att));
      if (fid && !isolateInputCrossContext) inputHubIdsOnTask.add(fid);
      if (!key || seen.has(key)) continue;

      if (fid) {
        const meta = store.getFileMeta(fid);
        if (!meta) {
          if (isHandoffFilename(name)) missingHandoffNames.push(name);
          else expiredAttachmentNames.push(name);
          dropped.push(name);
          continue;
        }
        if (isolateInputCrossContext && isCrossContextFile(fid)) {
          dropped.push(name);
          continue;
        }
        // 开启跨上下文隔离时，仅在通过上下文边界检查后才登记为可信输入文件，防止 Worker 在回执中复述该 ID 绕过过滤
        inputHubIdsOnTask.add(fid);
        seen.add(key);
        trustedIds.add(meta.id);
        valid.push(buildHubAttachmentRef(meta, att));
      } else if (includeInputNonHub) {
        seen.add(key);
        valid.push(att);
      } else {
        dropped.push(name);
      }
    }

    for (const att of t.receipt?.attachments || []) {
      if (!att) continue;
      const fid = extractHubFileId(att);
      const name = attachmentDisplayName(att, fid || "external");
      // 回执中的非 Hub 外部链接一律不向下游自动透传，避免不可控外部链接注入
      if (!fid) {
        dropped.push(name);
        continue;
      }
      const key = `hub:${fid}`;
      if (seen.has(key)) continue;

      const meta = store.getFileMeta(fid);
      if (!meta) {
        dropped.push(name);
        continue;
      }

      const fromTaskInput = inputHubIdsOnTask.has(fid) || initSet.has(fid);
      if (!fromTaskInput) {
        const ownedByWorker = Boolean(
          meta.owner_node &&
            (meta.owner_node === t.to_agent_id ||
              deviceOwnsAgent(store, meta.owner_node, t.to_agent_id))
        );
        const linked = typeof store.listFileLinkedTasks === "function" ? store.listFileLinkedTasks(fid) : [];
        const directlyLinkedToTask = linked.some((lt) => lt.id === t.id);
        if (!ownedByWorker && !directlyLinkedToTask) {
          dropped.push(name);
          continue;
        }
        if (contextId && linked.some((lt) => lt.context_id && lt.context_id !== contextId)) {
          dropped.push(name);
          continue;
        }
      }

      seen.add(key);
      trustedIds.add(meta.id);
      valid.push(buildHubAttachmentRef(meta, att));
    }
  }

  return { valid, trustedIds, dropped, missingHandoffNames, expiredAttachmentNames };
}

export function mergeUniqueAttachments(store, lists = [], { checkMetaExists = false } = {}) {
  const seen = new Set();
  const merged = [];
  for (const list of Array.isArray(lists) ? lists : []) {
    const items = Array.isArray(list) ? list : [list];
    for (const att of items) {
      if (!att) continue;
      const fid = extractHubFileId(att);
      const key = fid
        ? `hub:${fid}`
        : typeof att === "string"
          ? `str:${att.trim()}`
          : String(att?.uri || att?.url || att?.name || JSON.stringify(att || {}));
      if (!key || seen.has(key)) continue;
      if (checkMetaExists && fid && store && typeof store.getFileMeta === "function" && !store.getFileMeta(fid)) {
        continue;
      }
      seen.add(key);
      merged.push(att);
    }
  }
  return merged;
}

export function cleanupCreatedHandoffFiles(fileStore, fileIds = []) {
  if (!fileStore || typeof fileStore.delete !== "function") return;
  for (const fid of Array.isArray(fileIds) ? fileIds : []) {
    if (!fid) continue;
    try {
      fileStore.delete(fid);
    } catch {}
  }
}
