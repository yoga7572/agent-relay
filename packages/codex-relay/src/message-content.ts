import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, extname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { apiPaths } from "./api-schema.js";
import { codexRelayDataPath } from "./paths.js";

export const IMAGE_ATTACHMENT_MAX_BYTES = 8 * 1024 * 1024;
export const FILE_ATTACHMENT_MAX_BYTES = 8 * 1024 * 1024;

export const LOCAL_MARKDOWN_IMAGE_PATTERN = /!\[([^\]]*)\]\(([^)]*)\)/g;

export const LOCAL_IMAGE_REFERENCE_PATTERN = /\.(gif|heic|heif|jpe?g|png|webp)$/i;

export const imageAttachmentDirectory = codexRelayDataPath("attachments/images");
export const fileAttachmentDirectory = codexRelayDataPath("attachments/files");

export function agentMessageParts(text: string) {
  const imageReferences = localMarkdownImageReferences(text);
  if (imageReferences.length === 0) {
    return {
      content: text,
      details: undefined,
    };
  }

  const materializedReferences = new Set<string>();
  const attachments = imageReferences.flatMap((reference) => {
    const name =
      reference.alt || basename(localImageFilePath(reference.destination) ?? reference.destination);
    const details = localImageAttachmentDetails(reference.destination, name);
    if (details.length > 0) {
      materializedReferences.add(reference.destination);
    }
    return details;
  });

  return {
    content:
      attachments.length > 0 ? stripMaterializedMarkdownImages(text, materializedReferences) : text,
    details: attachments.length > 0 ? { attachments } : undefined,
  };
}

export function localMarkdownImageReferences(markdown: string) {
  const references: Array<{ alt: string; destination: string }> = [];
  const seen = new Set<string>();
  for (const match of markdown.matchAll(LOCAL_MARKDOWN_IMAGE_PATTERN)) {
    const destination = markdownImageDestination(match[2] ?? "");
    if (!destination || seen.has(destination) || !isLocalMarkdownImageReference(destination)) {
      continue;
    }
    seen.add(destination);
    references.push({
      alt: (match[1] ?? "").trim(),
      destination,
    });
  }
  return references;
}

export function stripMaterializedMarkdownImages(markdown: string, destinations: Set<string>) {
  return markdown
    .replace(LOCAL_MARKDOWN_IMAGE_PATTERN, (match, _alt: string, rawDestination: string) => {
      const destination = markdownImageDestination(rawDestination);
      return destination && destinations.has(destination) ? "" : match;
    })
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function markdownImageDestination(value: string) {
  let destination = value.trim();
  if (destination.startsWith("<")) {
    const endIndex = destination.indexOf(">");
    if (endIndex > 0) {
      destination = destination.slice(1, endIndex);
    }
  } else {
    const titleIndex = destination.search(/\s+["']/);
    if (titleIndex > 0) {
      destination = destination.slice(0, titleIndex);
    }
  }

  try {
    return decodeURI(destination);
  } catch {
    return destination;
  }
}

export function isLocalMarkdownImageReference(reference: string) {
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(reference) && !reference.startsWith("file://")) {
    return false;
  }
  const filePath = localImageFilePath(reference);
  return Boolean(filePath && LOCAL_IMAGE_REFERENCE_PATTERN.test(filePath));
}

export async function saveUploadedImageAttachment(file: File) {
  if (!file.type.startsWith("image/")) {
    throw new Error(`Unsupported attachment type: ${file.type || "unknown"}`);
  }
  if (file.size > IMAGE_ATTACHMENT_MAX_BYTES) {
    throw new Error(`Image ${file.name || "attachment"} is too large.`);
  }
  if (file.size === 0) {
    throw new Error(`Image ${file.name || "attachment"} is empty.`);
  }

  const attachmentId = `${Date.now()}-${randomUUID()}${imageExtension(file.name, file.type)}`;
  const filePath = resolve(imageAttachmentDirectory, attachmentId);
  await mkdir(imageAttachmentDirectory, { recursive: true });
  await writeFile(filePath, Buffer.from(await file.arrayBuffer()));
  return {
    mimeType: file.type,
    name: file.name || attachmentId,
    path: filePath,
    type: "image" as const,
    url: imageAttachmentUrl(attachmentId, filePath),
  };
}

export async function saveUploadedFileAttachment(file: File) {
  if (file.type.startsWith("image/")) {
    throw new Error("Image files must use the image attachment endpoint.");
  }
  if (file.size > FILE_ATTACHMENT_MAX_BYTES) {
    throw new Error(`File ${file.name || "attachment"} is too large.`);
  }
  if (file.size === 0) {
    throw new Error(`File ${file.name || "attachment"} is empty.`);
  }

  const name = safeUploadedFileName(file.name);
  const attachmentId = `${Date.now()}-${randomUUID()}${safeFileExtension(name)}`;
  const filePath = resolve(fileAttachmentDirectory, attachmentId);
  await mkdir(fileAttachmentDirectory, { recursive: true });
  await writeFile(filePath, Buffer.from(await file.arrayBuffer()));
  return {
    mimeType: file.type || undefined,
    name,
    path: filePath,
    type: "document" as const,
  };
}

export function isUploadedFile(value: unknown): value is File {
  return (
    typeof value === "object" &&
    value !== null &&
    "arrayBuffer" in value &&
    typeof (value as { arrayBuffer?: unknown }).arrayBuffer === "function" &&
    "size" in value &&
    typeof (value as { size?: unknown }).size === "number" &&
    "type" in value &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

export function localImageAttachmentDetails(path: string, name = basename(path)) {
  const uploadedUrl = uploadedImageUrlForPath(path);
  if (uploadedUrl) {
    return [
      {
        mimeType: imageMimeType(path),
        name,
        path,
        type: "image" as const,
        url: uploadedUrl,
      },
    ];
  }

  const materialized = materializeLocalImageFile(path, name);
  return materialized ? [materialized] : [];
}

export function materializeDataUriImage(dataUri: string, name = "image.png") {
  const parsed = /^data:(image\/[A-Za-z0-9.+-]+);base64,([A-Za-z0-9+/=\n\r]+)$/.exec(dataUri);
  if (!parsed) {
    return undefined;
  }

  const mimeType = parsed[1];
  const base64 = parsed[2].replace(/\s/g, "");
  const attachmentId = `${createHash("sha256").update(base64).digest("hex").slice(0, 24)}${imageExtension(name, mimeType)}`;
  const filePath = resolve(imageAttachmentDirectory, attachmentId);
  if (!existsSync(filePath)) {
    mkdirSync(imageAttachmentDirectory, { recursive: true });
    writeFileSync(filePath, Buffer.from(base64, "base64"));
  }
  return {
    mimeType,
    name,
    path: filePath,
    type: "image" as const,
    url: imageAttachmentUrl(attachmentId, filePath),
  };
}

export function materializeLocalImageFile(path: string, name = basename(path)) {
  const filePath = localImageFilePath(path);
  if (!filePath || !existsSync(filePath)) {
    return undefined;
  }
  const fileStat = statSync(filePath);
  if (!fileStat.isFile() || fileStat.size === 0 || fileStat.size > IMAGE_ATTACHMENT_MAX_BYTES) {
    return undefined;
  }

  const buffer = readFileSync(filePath);
  const mimeType = imageMimeType(filePath);
  const attachmentId = `${createHash("sha256").update(buffer).digest("hex").slice(0, 24)}${imageExtension(name, mimeType)}`;
  const uploadedPath = resolve(imageAttachmentDirectory, attachmentId);
  if (!existsSync(uploadedPath)) {
    mkdirSync(imageAttachmentDirectory, { recursive: true });
    writeFileSync(uploadedPath, buffer);
  }
  return {
    mimeType,
    name,
    path: uploadedPath,
    type: "image" as const,
    url: imageAttachmentUrl(attachmentId, uploadedPath),
  };
}

export function uploadedImagePathFromId(attachmentId: string) {
  const safeAttachmentId = basename(attachmentId);
  if (
    attachmentId !== safeAttachmentId ||
    !/^[A-Za-z0-9._-]+\.(gif|heic|heif|jpe?g|png|webp)$/i.test(attachmentId)
  ) {
    return undefined;
  }
  return resolve(imageAttachmentDirectory, safeAttachmentId);
}

export function uploadedImageUrlForPath(path: string) {
  const filePath = localImageFilePath(path);
  if (!filePath) {
    return undefined;
  }
  const attachmentId = relative(resolve(imageAttachmentDirectory), resolve(filePath));
  if (
    !attachmentId ||
    attachmentId.startsWith("..") ||
    attachmentId.includes("/") ||
    attachmentId.includes("\\")
  ) {
    return undefined;
  }
  return imageAttachmentUrl(attachmentId, filePath);
}

export function imageAttachmentUrl(attachmentId: string, filePath: string) {
  const version = existsSync(filePath) ? String(Math.trunc(statSync(filePath).mtimeMs)) : "0";
  return `${apiPaths.imageAttachment(attachmentId)}?v=${encodeURIComponent(version)}`;
}

export function imageExtension(name: string | undefined, mimeType: string | undefined) {
  const extension = extname(name ?? "").toLowerCase();
  if ([".gif", ".heic", ".heif", ".jpeg", ".jpg", ".png", ".webp"].includes(extension)) {
    return extension;
  }
  switch (mimeType) {
    case "image/gif":
      return ".gif";
    case "image/heic":
      return ".heic";
    case "image/heif":
      return ".heif";
    case "image/png":
      return ".png";
    case "image/webp":
      return ".webp";
    case "image/jpeg":
    default:
      return ".jpg";
  }
}

function safeUploadedFileName(name: string | undefined) {
  const normalized = (name ?? "document").replaceAll("\\", "/");
  const safeName = [...basename(normalized)]
    .filter((character) => {
      const codePoint = character.codePointAt(0) ?? 0;
      return codePoint >= 32 && codePoint !== 127;
    })
    .join("")
    .trim();
  return safeName.slice(0, 160) || "document";
}

function safeFileExtension(name: string) {
  const extension = extname(name).toLowerCase();
  return /^\.[a-z0-9][a-z0-9._-]{0,15}$/.test(extension) ? extension : "";
}

export function localImageFilePath(path: string) {
  if (path.startsWith("file://")) {
    try {
      return fileURLToPath(path);
    } catch {
      return undefined;
    }
  }
  return resolve(path);
}

export function imageMimeType(path: string) {
  const dataUriMimeType = path.match(/^data:(image\/[A-Za-z0-9.+-]+);base64,/);
  if (dataUriMimeType?.[1]) {
    return dataUriMimeType[1];
  }

  switch (extname(path).toLowerCase()) {
    case ".gif":
      return "image/gif";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".png":
    default:
      return "image/png";
  }
}

export const threadDetailLargeTextPreviewLimit = 8 * 1024;

export function largeTextPreview(value: string | null | undefined) {
  if (value === null || value === undefined) {
    return undefined;
  }
  if (value.length <= threadDetailLargeTextPreviewLimit) {
    return {
      originalLength: value.length,
      text: value,
      truncated: false,
    };
  }

  const headLength = Math.ceil(threadDetailLargeTextPreviewLimit / 2);
  const tailLength = Math.floor(threadDetailLargeTextPreviewLimit / 2);
  const omittedLength = value.length - headLength - tailLength;
  return {
    originalLength: value.length,
    text: `${value.slice(0, headLength)}\n\n[... truncated ${omittedLength} characters ...]\n\n${value.slice(-tailLength)}`,
    truncated: true,
  };
}

export function preview(content: string) {
  const normalized = content.replace(/\s+/g, " ").trim();
  return normalized.length > 140 ? `${normalized.slice(0, 137)}...` : normalized;
}

export function compactStringList(value: string[] | undefined) {
  return value?.map((item) => item.trim()).filter(Boolean) ?? [];
}

export function summarizeFileChanges(changes: Array<{ path: string; kind: string }>) {
  if (changes.length === 0) {
    return "Files changed";
  }

  const paths = changes.map((change) => change.path).filter(Boolean);
  const shown = paths.slice(0, 3).join(", ");
  const suffix = paths.length > 3 ? ` and ${paths.length - 3} more` : "";
  return `${changes.length} file${changes.length === 1 ? "" : "s"} changed: ${shown}${suffix}`;
}
