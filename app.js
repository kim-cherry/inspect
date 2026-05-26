(function () {
  "use strict";

  const NAI_TEXT_KEYS = new Set(["title", "description", "software", "source", "comment"]);
  const NAI_CUE_RE = /novelai|nai diffusion|stealth_pngcomp|signed_hash|ucpreset|cfg_rescale|v4_prompt|v4_negative_prompt|sampler|seed|steps|scale|prompt/i;
  const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
  const statusLabel = {
    checking: "검사 중",
    found: "있음",
    missing: "없음",
    problem: "기타",
  };

  const state = {
    files: [],
    filter: "all",
    query: "",
    processing: 0,
  };

  const els = {
    dropzone: document.getElementById("dropzone"),
    fileInput: document.getElementById("fileInput"),
    resultRows: document.getElementById("resultRows"),
    emptyState: document.getElementById("emptyState"),
    totalCount: document.getElementById("totalCount"),
    foundCount: document.getElementById("foundCount"),
    missingCount: document.getElementById("missingCount"),
    checkingCount: document.getElementById("checkingCount"),
    progressBar: document.getElementById("progressBar"),
    copyButton: document.getElementById("copyButton"),
    downloadButton: document.getElementById("downloadButton"),
    clearButton: document.getElementById("clearButton"),
    searchInput: document.getElementById("searchInput"),
    toast: document.getElementById("toast"),
    tabs: Array.from(document.querySelectorAll(".tab")),
  };

  let toastTimer = 0;

  function init() {
    els.fileInput.addEventListener("change", (event) => {
      addFiles(event.target.files);
      event.target.value = "";
    });

    ["dragenter", "dragover"].forEach((name) => {
      els.dropzone.addEventListener(name, (event) => {
        event.preventDefault();
        els.dropzone.classList.add("dragging");
      });
    });

    ["dragleave", "drop"].forEach((name) => {
      els.dropzone.addEventListener(name, (event) => {
        event.preventDefault();
        els.dropzone.classList.remove("dragging");
      });
    });

    els.dropzone.addEventListener("drop", (event) => {
      addFiles(event.dataTransfer.files);
    });

    document.addEventListener("paste", (event) => {
      const pastedFiles = Array.from(event.clipboardData?.files || []).filter((file) => file.type.startsWith("image/"));
      if (pastedFiles.length) addFiles(pastedFiles);
    });

    els.copyButton.addEventListener("click", copyFoundNames);
    els.downloadButton.addEventListener("click", downloadFoundNames);
    els.clearButton.addEventListener("click", clearAll);
    els.searchInput.addEventListener("input", (event) => {
      state.query = event.target.value.trim().toLowerCase();
      render();
    });

    els.tabs.forEach((tab) => {
      tab.addEventListener("click", () => {
        state.filter = tab.dataset.filter;
        els.tabs.forEach((item) => item.classList.toggle("active", item === tab));
        render();
      });
    });

    render();
  }

  function addFiles(fileList) {
    const files = Array.from(fileList || []).filter((file) => file.type.startsWith("image/") || /\.(png|webp|jpe?g|gif)$/i.test(file.name));
    if (!files.length) {
      showToast("이미지 파일이 없어요.");
      return;
    }

    const entries = files.map((file) => ({
      id: crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`,
      file,
      name: file.name,
      size: file.size,
      status: "checking",
      format: detectFormatFromName(file.name, file.type),
      source: "대기 중",
      note: "",
    }));

    state.files.push(...entries);
    render();
    runQueue(entries);
  }

  async function runQueue(entries) {
    const queue = entries.slice();
    const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
      while (queue.length) {
        const entry = queue.shift();
        state.processing += 1;
        renderStats();
        try {
          const result = await analyzeFile(entry.file);
          Object.assign(entry, result);
        } catch (error) {
          Object.assign(entry, {
            status: "problem",
            source: "검사 실패",
            note: error instanceof Error ? error.message : "알 수 없는 오류",
          });
        } finally {
          state.processing -= 1;
          render();
        }
      }
    });

    await Promise.all(workers);
  }

  async function analyzeFile(file) {
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);

    if (isPng(bytes)) return analyzePng(file, buffer, bytes);
    if (isWebp(bytes)) return analyzeWebp(buffer);
    if (isJpeg(bytes)) return analyzeJpeg(buffer);
    if (isGif(bytes)) return analyzeGif(buffer);

    return {
      status: "problem",
      format: file.type || "unknown",
      source: "지원하지 않는 형식",
      note: "PNG, WebP, JPG, GIF만 검사합니다.",
    };
  }

  async function analyzePng(file, buffer, bytes) {
    const chunks = parsePngChunks(buffer);
    const textChunks = chunks.filter((chunk) => ["tEXt", "iTXt", "zTXt"].includes(chunk.type));
    const exifChunks = chunks.filter((chunk) => chunk.type === "eXIf");
    const sources = [];
    const notes = [];
    let hasNovelAiCue = false;

    if (textChunks.length) {
      const labels = textChunks.map((chunk) => chunk.keyword || chunk.type).filter(Boolean);
      sources.push(`PNG ${compactLabels(labels)}`);
      hasNovelAiCue = textChunks.some((chunk) => {
        const key = (chunk.keyword || "").toLowerCase();
        return NAI_TEXT_KEYS.has(key) || NAI_CUE_RE.test(`${chunk.keyword || ""} ${chunk.text || ""}`);
      });
    }

    if (exifChunks.length) {
      sources.push("PNG eXIf");
      hasNovelAiCue = hasNovelAiCue || exifChunks.some((chunk) => NAI_CUE_RE.test(chunk.text || ""));
    }

    const stealth = await readStealthPng(file);
    if (stealth.found) {
      sources.unshift("Stealth PNG");
      hasNovelAiCue = true;
      if (stealth.keys.length) notes.push(stealth.keys.slice(0, 6).join(", "));
    }

    const found = sources.length > 0;
    return {
      status: found ? "found" : "missing",
      format: "PNG",
      source: found ? sources.join(" + ") : "감지 안 됨",
      note: found ? (hasNovelAiCue ? "NovelAI 계열 메타데이터" : "일반 이미지 메타데이터") : "메타데이터 없음",
      detail: notes.join(" / "),
    };
  }

  function analyzeWebp(buffer) {
    const chunks = parseWebpChunks(buffer);
    const metadataChunks = chunks.filter((chunk) => ["EXIF", "XMP "].includes(chunk.type));
    const sources = metadataChunks.map((chunk) => chunk.type.trim());
    const text = metadataChunks.map((chunk) => chunk.text).join("\n");
    const found = metadataChunks.length > 0;

    return {
      status: found ? "found" : "missing",
      format: "WebP",
      source: found ? `WebP ${compactLabels(sources)}` : "감지 안 됨",
      note: found ? (NAI_CUE_RE.test(text) ? "NovelAI 계열 메타데이터" : "일반 이미지 메타데이터") : "메타데이터 없음",
    };
  }

  function analyzeJpeg(buffer) {
    const segments = parseJpegSegments(buffer);
    const metadata = segments.filter((segment) => ["APP1", "APP13", "COM"].includes(segment.type));
    const text = metadata.map((segment) => segment.text).join("\n");
    const sources = metadata.map((segment) => segment.label);
    const found = metadata.length > 0;

    return {
      status: found ? "found" : "missing",
      format: "JPEG",
      source: found ? `JPEG ${compactLabels(sources)}` : "감지 안 됨",
      note: found ? (NAI_CUE_RE.test(text) ? "NovelAI 계열 메타데이터" : "일반 이미지 메타데이터") : "메타데이터 없음",
    };
  }

  function analyzeGif(buffer) {
    const comments = parseGifComments(buffer);
    return {
      status: comments.length ? "found" : "missing",
      format: "GIF",
      source: comments.length ? "GIF Comment" : "감지 안 됨",
      note: comments.length ? "일반 이미지 메타데이터" : "메타데이터 없음",
    };
  }

  function parsePngChunks(buffer) {
    const view = new DataView(buffer);
    const bytes = new Uint8Array(buffer);
    const chunks = [];
    let offset = 8;

    while (offset + 12 <= bytes.length) {
      const length = view.getUint32(offset);
      const type = readAscii(bytes, offset + 4, 4);
      const dataStart = offset + 8;
      const dataEnd = dataStart + length;
      const next = dataEnd + 4;
      if (dataEnd > bytes.length || next > bytes.length) break;

      const data = bytes.slice(dataStart, dataEnd);
      const chunk = { type, data, keyword: "", text: "" };

      if (type === "tEXt") {
        const zero = data.indexOf(0);
        chunk.keyword = zero >= 0 ? latin1(data.slice(0, zero)) : "";
        chunk.text = zero >= 0 ? decodeText(data.slice(zero + 1)) : "";
      } else if (type === "iTXt") {
        Object.assign(chunk, parseITxt(data));
      } else if (type === "zTXt") {
        const zero = data.indexOf(0);
        chunk.keyword = zero >= 0 ? latin1(data.slice(0, zero)) : "";
        chunk.text = "[compressed]";
      } else if (type === "eXIf") {
        chunk.text = decodeText(data);
      }

      chunks.push(chunk);
      offset = next;
      if (type === "IEND") break;
    }

    return chunks;
  }

  function parseITxt(data) {
    let offset = 0;
    const keywordEnd = data.indexOf(0, offset);
    if (keywordEnd < 0) return { keyword: "", text: "" };
    const keyword = latin1(data.slice(offset, keywordEnd));
    offset = keywordEnd + 1;

    const compressed = data[offset] === 1;
    offset += 2;

    const languageEnd = data.indexOf(0, offset);
    if (languageEnd < 0) return { keyword, text: compressed ? "[compressed]" : "" };
    offset = languageEnd + 1;

    const translatedEnd = data.indexOf(0, offset);
    if (translatedEnd < 0) return { keyword, text: compressed ? "[compressed]" : "" };
    offset = translatedEnd + 1;

    return {
      keyword,
      text: compressed ? "[compressed]" : decodeText(data.slice(offset)),
    };
  }

  async function readStealthPng(file) {
    const result = { found: false, keys: [] };
    if (!("createImageBitmap" in window)) return result;

    let bitmap;
    try {
      bitmap = await createImageBitmap(file);
    } catch {
      return result;
    }

    const capacityBytes = Math.floor((bitmap.width * bitmap.height) / 8);
    const headerBytes = "stealth_pngcomp".length + 4;
    if (capacityBytes < headerBytes) {
      bitmap.close?.();
      return result;
    }

    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    context.drawImage(bitmap, 0, 0);
    bitmap.close?.();

    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    const reader = makeAlphaBitReader(pixels, canvas.width, canvas.height);
    const magic = bytesToAscii(reader.readBytes("stealth_pngcomp".length));
    if (magic !== "stealth_pngcomp") return result;

    result.found = true;
    const bitLength = readUint32BE(reader.readBytes(4));
    const byteLength = Math.floor(bitLength / 8);
    if (!byteLength || byteLength > capacityBytes - headerBytes) return result;

    const compressed = reader.readBytes(byteLength);
    try {
      const jsonBuffer = await gunzip(compressed);
      const jsonText = decodeText(new Uint8Array(jsonBuffer));
      const data = JSON.parse(jsonText);
      result.keys = Object.keys(data);
    } catch {
      result.keys = [];
    }

    return result;
  }

  function makeAlphaBitReader(pixels, width, height) {
    let bitIndex = 0;
    return {
      readBytes(count) {
        const out = new Uint8Array(count);
        for (let i = 0; i < count; i += 1) {
          let byte = 0;
          for (let bit = 0; bit < 8; bit += 1) {
            const pixelOrder = bitIndex;
            const x = Math.floor(pixelOrder / height);
            const y = pixelOrder % height;
            const alphaIndex = (y * width + x) * 4 + 3;
            byte = (byte << 1) | (pixels[alphaIndex] & 1);
            bitIndex += 1;
          }
          out[i] = byte;
        }
        return out;
      },
    };
  }

  async function gunzip(bytes) {
    if (!("DecompressionStream" in window)) throw new Error("gzip unsupported");
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
    return new Response(stream).arrayBuffer();
  }

  function parseWebpChunks(buffer) {
    const view = new DataView(buffer);
    const bytes = new Uint8Array(buffer);
    const chunks = [];
    let offset = 12;

    while (offset + 8 <= bytes.length) {
      const type = readAscii(bytes, offset, 4);
      const length = view.getUint32(offset + 4, true);
      const start = offset + 8;
      const end = start + length;
      if (end > bytes.length) break;
      const data = bytes.slice(start, end);
      chunks.push({ type, data, text: decodeText(data) });
      offset = end + (length % 2);
    }

    return chunks;
  }

  function parseJpegSegments(buffer) {
    const view = new DataView(buffer);
    const bytes = new Uint8Array(buffer);
    const segments = [];
    let offset = 2;

    while (offset + 4 <= bytes.length) {
      if (bytes[offset] !== 0xff) break;
      while (bytes[offset] === 0xff) offset += 1;
      const marker = bytes[offset];
      offset += 1;
      if (marker === 0xda || marker === 0xd9) break;
      if (offset + 2 > bytes.length) break;

      const length = view.getUint16(offset);
      const start = offset + 2;
      const end = offset + length;
      if (length < 2 || end > bytes.length) break;
      const data = bytes.slice(start, end);

      if (marker >= 0xe0 && marker <= 0xef) {
        const appNumber = marker - 0xe0;
        const label = appNumber === 1 && startsWithAscii(data, "Exif\0\0") ? "EXIF" : appNumber === 1 ? "XMP" : `APP${appNumber}`;
        segments.push({ type: `APP${appNumber}`, label, text: decodeText(data), data });
      } else if (marker === 0xfe) {
        segments.push({ type: "COM", label: "Comment", text: decodeText(data), data });
      }

      offset = end;
    }

    return segments;
  }

  function parseGifComments(buffer) {
    const bytes = new Uint8Array(buffer);
    const comments = [];
    let offset = 13;

    while (offset < bytes.length - 1) {
      if (bytes[offset] === 0x21 && bytes[offset + 1] === 0xfe) {
        offset += 2;
        const parts = [];
        while (offset < bytes.length) {
          const size = bytes[offset];
          offset += 1;
          if (size === 0) break;
          parts.push(bytes.slice(offset, offset + size));
          offset += size;
        }
        comments.push(parts.map((part) => decodeText(part)).join(""));
      } else {
        offset += 1;
      }
    }

    return comments;
  }

  function render() {
    renderStats();
    renderRows();
  }

  function renderStats() {
    const total = state.files.length;
    const found = state.files.filter((file) => file.status === "found").length;
    const missing = state.files.filter((file) => file.status === "missing").length;
    const checking = state.files.filter((file) => file.status === "checking").length;
    const completed = total - checking;

    els.totalCount.textContent = total;
    els.foundCount.textContent = found;
    els.missingCount.textContent = missing;
    els.checkingCount.textContent = checking;
    els.progressBar.style.width = total ? `${Math.round((completed / total) * 100)}%` : "0%";

    const hasFound = found > 0;
    els.copyButton.disabled = !hasFound;
    els.downloadButton.disabled = !hasFound;
    els.clearButton.disabled = total === 0;
  }

  function renderRows() {
    const visible = state.files.filter((entry) => {
      const statusMatch = state.filter === "all"
        || entry.status === state.filter
        || (state.filter === "problem" && entry.status === "problem");
      const queryMatch = !state.query || entry.name.toLowerCase().includes(state.query);
      return statusMatch && queryMatch;
    });

    els.emptyState.classList.toggle("hidden", state.files.length > 0);
    els.resultRows.replaceChildren(...visible.map(rowElement));
  }

  function rowElement(entry) {
    const row = document.createElement("div");
    row.className = "result-row";
    row.setAttribute("role", "row");

    const fileCell = document.createElement("div");
    fileCell.className = "file-cell";
    fileCell.setAttribute("role", "cell");

    const fileName = document.createElement("div");
    fileName.className = "file-name";
    fileName.title = entry.name;
    fileName.textContent = entry.name;

    const note = document.createElement("div");
    note.className = "file-note";
    note.textContent = [entry.format, entry.note, entry.detail].filter(Boolean).join(" · ");

    fileCell.append(fileName, note);

    const resultCell = document.createElement("div");
    resultCell.setAttribute("role", "cell");
    const badge = document.createElement("span");
    badge.className = `badge ${entry.status}`;
    badge.textContent = statusLabel[entry.status] || "기타";
    resultCell.append(badge);

    const sourceCell = document.createElement("div");
    sourceCell.className = "source-cell";
    sourceCell.setAttribute("role", "cell");
    sourceCell.title = entry.source || "";
    sourceCell.textContent = entry.source || "-";

    const sizeCell = document.createElement("div");
    sizeCell.className = "size-cell";
    sizeCell.setAttribute("role", "cell");
    sizeCell.textContent = formatBytes(entry.size);

    row.append(fileCell, resultCell, sourceCell, sizeCell);
    return row;
  }

  async function copyFoundNames() {
    const text = foundFileText();
    if (!text) return;

    try {
      await navigator.clipboard.writeText(text);
      showToast("파일명을 복사했어요.");
    } catch {
      showToast("복사 권한이 막혀 있어요. 저장을 써주세요.");
    }
  }

  function downloadFoundNames() {
    const text = foundFileText();
    if (!text) return;

    const blob = new Blob([text + "\n"], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "metadata-found-files.txt";
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    showToast("TXT 파일을 만들었어요.");
  }

  function clearAll() {
    state.files = [];
    state.query = "";
    els.searchInput.value = "";
    render();
  }

  function foundFileText() {
    return state.files
      .filter((entry) => entry.status === "found")
      .map((entry) => entry.name)
      .join("\n");
  }

  function showToast(message) {
    clearTimeout(toastTimer);
    els.toast.textContent = message;
    els.toast.classList.add("visible");
    toastTimer = setTimeout(() => els.toast.classList.remove("visible"), 2200);
  }

  function detectFormatFromName(name, type) {
    if (/png/i.test(type) || /\.png$/i.test(name)) return "PNG";
    if (/webp/i.test(type) || /\.webp$/i.test(name)) return "WebP";
    if (/jpe?g/i.test(type) || /\.jpe?g$/i.test(name)) return "JPEG";
    if (/gif/i.test(type) || /\.gif$/i.test(name)) return "GIF";
    return type || "unknown";
  }

  function isPng(bytes) {
    return PNG_SIGNATURE.every((value, index) => bytes[index] === value);
  }

  function isWebp(bytes) {
    return readAscii(bytes, 0, 4) === "RIFF" && readAscii(bytes, 8, 4) === "WEBP";
  }

  function isJpeg(bytes) {
    return bytes[0] === 0xff && bytes[1] === 0xd8;
  }

  function isGif(bytes) {
    const header = readAscii(bytes, 0, 6);
    return header === "GIF87a" || header === "GIF89a";
  }

  function readAscii(bytes, offset, length) {
    let out = "";
    for (let i = 0; i < length && offset + i < bytes.length; i += 1) {
      out += String.fromCharCode(bytes[offset + i]);
    }
    return out;
  }

  function bytesToAscii(bytes) {
    return Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");
  }

  function startsWithAscii(bytes, text) {
    for (let i = 0; i < text.length; i += 1) {
      if (bytes[i] !== text.charCodeAt(i)) return false;
    }
    return true;
  }

  function readUint32BE(bytes) {
    return ((bytes[0] << 24) >>> 0) + (bytes[1] << 16) + (bytes[2] << 8) + bytes[3];
  }

  function decodeText(bytes) {
    if (!bytes || !bytes.length) return "";
    try {
      return new TextDecoder("utf-8", { fatal: false }).decode(bytes).replace(/\0/g, " ");
    } catch {
      return latin1(bytes).replace(/\0/g, " ");
    }
  }

  function latin1(bytes) {
    return Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");
  }

  function compactLabels(labels) {
    const unique = Array.from(new Set(labels.filter(Boolean)));
    if (unique.length <= 3) return unique.join(", ");
    return `${unique.slice(0, 3).join(", ")} 외 ${unique.length - 3}`;
  }

  function formatBytes(size) {
    if (!Number.isFinite(size)) return "-";
    if (size < 1024) return `${size} B`;
    const units = ["KB", "MB", "GB"];
    let value = size / 1024;
    let unit = units.shift();
    while (value >= 1024 && units.length) {
      value /= 1024;
      unit = units.shift();
    }
    return `${value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)} ${unit}`;
  }

  Object.defineProperty(window, "__naiMetadataChecker", {
    configurable: true,
    value: { analyzeFile },
  });

  init();
})();
