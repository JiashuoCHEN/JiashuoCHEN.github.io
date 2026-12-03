"use strict";

// The caller supplies originals selected by the owner or read from the confirmed local bridge.
async function publishBrowserPairBatch(batch, rows, getOriginal, ownerSession) {
  const maxPackBytes = 8 * 1024 * 1024;
  const maxPreviewBytes = 24000;
  const schema = "t2exture-review-pair-v1";
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  const digest = /^[0-9a-f]{64}$/;
  const storageOrigin = config.url.replace(/\/$/, "");

  function requireOwner() {
    if (!ownerSession || session !== ownerSession || projectRoles.get(batch.project_id) !== "owner") {
      throw Error("发布审核包需要当前项目的管理员权限");
    }
  }
  requireOwner();
  const registered = reviewBatches.find(b => b.id === batch.id);
  if (!uuid.test(batch.id) || !uuid.test(batch.project_id) || !registered ||
      registered.project_id !== batch.project_id || registered.manifest_sha256 !== batch.manifest_sha256 ||
      registered.batch_key !== batch.batch_key || !/^stereo3000_batch_\d{3}$/.test(batch.batch_key) ||
      !digest.test(batch.manifest_sha256) || registered.candidate_count !== batch.candidate_count ||
      !Number.isInteger(batch.candidate_count) || batch.candidate_count < 1 ||
      rows.length !== batch.candidate_count) throw Error("审核包与已登记的批次不一致");

  const assetsById = new Map();
  for (const row of rows) {
    if (!uuid.test(row.id) || !digest.test(row.preview_sha256) || !Number.isSafeInteger(Number(row.preview_bytes)) ||
        Number(row.preview_bytes) < 24 || Number(row.preview_bytes) > 52428800 || row.review_batch_id !== batch.id ||
        row.project_id !== batch.project_id || assetsById.has(row.id)) throw Error("审核包中的原图记录不一致");
    assetsById.set(row.id, row);
  }
  const project = await api("/rest/v1/workspace_projects?select=id,name&id=eq." + batch.project_id +
    "&name=eq." + encodeURIComponent("T²exture"));
  if (project?.length !== 1 || project[0].id !== batch.project_id) throw Error("无法确认 T²exture 项目");

  const objectPath = "research-review-packs/" + batch.project_id + "/" + batch.id + "/pair-v1.bin";
  const headers = {apikey: config.publishableKey, Authorization: "Bearer " + ownerSession.access_token};
  async function readObject() {
    requireOwner();
    return fetch(storageOrigin + "/storage/v1/object/authenticated/" + objectPath,
      {headers, cache: "no-store", signal: AbortSignal.timeout(45000)});
  }

  function hasPairDimensions(bytes) {
    if (bytes.length < 25) return false;
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const tag = start => String.fromCharCode(...bytes.subarray(start, start + 4));
    if (tag(0) !== "RIFF" || tag(8) !== "WEBP" || v.getUint32(4, true) + 8 !== bytes.length) return false;
    switch (tag(12)) {
      case "VP8 ":
        return bytes.length >= 30 && bytes[23] === 0x9d && bytes[24] === 1 && bytes[25] === 0x2a &&
          (v.getUint16(26, true) & 0x3fff) === 640 && (v.getUint16(28, true) & 0x3fff) === 240;
      case "VP8L": {
        const bits = v.getUint32(21, true);
        return bytes[20] === 0x2f && (bits & 0x3fff) === 639 && ((bits >>> 14) & 0x3fff) === 239;
      }
      case "VP8X":
        return bytes.length >= 30 && (bytes[20] & 2) === 0 && v.getUint16(24, true) === 639 && bytes[26] === 0 &&
          v.getUint16(27, true) === 239 && bytes[29] === 0;
      default:
        return false;
    }
  }

  async function inspect(stored) {
    if (stored.size < 6 || stored.size > maxPackBytes) throw Error("审核包大小无效");
    const raw = await stored.arrayBuffer();
    const headerLength = new DataView(raw).getUint32(0, true);
    const start = 4 + headerLength;
    if (headerLength < 2 || start >= raw.byteLength) throw Error("审核包头部长度无效");
    const header = JSON.parse(new TextDecoder("utf-8", {fatal: true}).decode(new Uint8Array(raw, 4, headerLength)));
    if (header.schema !== schema || header.batch_id !== batch.id || header.manifest_sha256 !== batch.manifest_sha256 ||
        !Array.isArray(header.image_size) || header.image_size.length !== 2 || header.image_size[0] !== 640 ||
        header.image_size[1] !== 240 || !Array.isArray(header.entries) || header.entries.length !== rows.length) {
      throw Error("私有审核包的清单与登记记录不一致");
    }
    const seen = new Set();
    let offset = 0;
    for (const entry of header.entries) {
      const row = assetsById.get(entry.id);
      if (!row || seen.has(row.id) || row.preview_sha256 !== entry.original_sha256 || entry.offset !== offset ||
          !Number.isSafeInteger(entry.length) || entry.length < 1 || entry.length > maxPreviewBytes ||
          start + offset + entry.length > raw.byteLength || !digest.test(entry.sha256)) throw Error("审核包索引无效");
      const bytes = new Uint8Array(raw, start + offset, entry.length);
      if (!hasPairDimensions(bytes) || await hash(new Blob([bytes])) !== entry.sha256) throw Error("审核副本尺寸或 SHA-256 不一致");
      seen.add(row.id);
      offset += entry.length;
    }
    if (start + offset !== raw.byteLength) throw Error("审核包存在多余数据");
    return {entries: header.entries, start, sha256: await hash(stored)};
  }

  async function build() {
    const ordered = [...rows].sort((a, b) => a.external_id.localeCompare(b.external_id));
    const copies = new Array(ordered.length);
    let cursor = 0;
    let failed = false;
    async function encode() {
      try {
        while (!failed && cursor < ordered.length) {
          requireOwner();
          const index = cursor++;
          const row = ordered[index];
          const original = await getOriginal(row);
          if (!(original instanceof Blob) || original.size !== Number(row.preview_bytes) ||
              await hash(original) !== row.preview_sha256) throw Error("原图未通过 SHA-256 校验：" + row.external_id);
          await checkPreviewDimensions(original);
          const copy = await pairFromBlob(original);
          if (copy.type !== "image/webp" || !copy.size || copy.size > maxPreviewBytes) throw Error("无法生成 24 KB 内的 WebP 审核副本");
          copies[index] = {copy, sha256: await hash(copy)};
        }
      } catch (error) { failed = true; throw error; }
    }
    // Limit background decoding while the reviewer continues to use the page.
    const workers = await Promise.allSettled(Array.from({length: Math.min(2, rows.length)}, encode));
    const error = workers.find(worker => worker.status === "rejected");
    if (error) throw error.reason;
    let offset = 0;
    const entries = copies.map(({copy, sha256}, i) => {
      const entry = {id: ordered[i].id, original_sha256: ordered[i].preview_sha256, offset, length: copy.size, sha256};
      offset += copy.size;
      return entry;
    });
    const header = new TextEncoder().encode(JSON.stringify({schema, batch_id: batch.id,
      manifest_sha256: batch.manifest_sha256, image_size: [640, 240], entries}));
    const length = new ArrayBuffer(4);
    new DataView(length).setUint32(0, header.length, true);
    const pack = new Blob([length, header, ...copies.map(item => item.copy)], {type: "application/octet-stream"});
    if (pack.size > maxPackBytes) throw Error("批次审核包超过 8 MiB");
    return pack;
  }

  let response = await readObject();
  let uploadedSha;
  if (!response.ok) {
    if (![400, 404].includes(response.status)) throw Error("无法检查私有审核包 (" + response.status + ")");
    const pack = await build();
    requireOwner();
    const upload = await fetch(storageOrigin + "/storage/v1/object/" + objectPath, {
      method: "POST", headers: {...headers, "Content-Type": "application/octet-stream", "x-upsert": "false"},
      body: pack, signal: AbortSignal.timeout(45000)
    });
    if (upload.ok) uploadedSha = await hash(pack);
    else if (![400, 409].includes(upload.status)) throw Error("私有审核包上传失败 (" + upload.status + ")");
    response = await readObject();
  }
  if (!response.ok) throw Error("无法回读已上传的审核包 (" + response.status + ")");
  if (Number(response.headers.get("content-length")) > maxPackBytes) throw Error("已存储审核包过大");
  const stored = await response.blob();
  const checked = await inspect(stored);
  if (uploadedSha && uploadedSha !== checked.sha256) throw Error("云端审核包与本次上传不一致");
  requireOwner();
  await api("/rest/v1/rpc/workspace_publish_review_pack", {method: "POST", signal: AbortSignal.timeout(45000),
    body: JSON.stringify({p_batch: batch.id, p_manifest_sha256: batch.manifest_sha256,
      p_pack_sha256: checked.sha256, p_bytes: stored.size, p_header_bytes: checked.start, p_entries: checked.entries})});
  requireOwner();
  const published = await api("/rest/v1/workspace_review_packs?select=batch_id,project_id,manifest_sha256,pack_sha256,pack_bytes,candidate_count,ready_at&batch_id=eq." + batch.id);
  const record = published?.[0];
  if (record?.batch_id !== batch.id || record.project_id !== batch.project_id || record.manifest_sha256 !== batch.manifest_sha256 ||
      record.pack_sha256 !== checked.sha256 || Number(record.pack_bytes) !== stored.size ||
      record.candidate_count !== rows.length || !record.ready_at) throw Error("云端审核包登记尚未确认");
  return record;
}
