import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { google } from "googleapis";
import { z } from "zod";
import { writeFile, mkdir } from "node:fs/promises";
import { join, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createAuthClient, getDefaultUserEmail } from "../auth.js";
import { truncate, formatFileSize } from "../utils.js";

/**
 * Map of Google Workspace native MIME types to their export format.
 */
const GOOGLE_DOC_EXPORT_MAP: Record<
  string,
  { exportMimeType: string; label: string }
> = {
  "application/vnd.google-apps.document": {
    exportMimeType: "text/plain",
    label: "Google Doc",
  },
  "application/vnd.google-apps.spreadsheet": {
    exportMimeType: "text/csv",
    label: "Google Sheet (first sheet only)",
  },
  "application/vnd.google-apps.presentation": {
    exportMimeType: "text/plain",
    label: "Google Slides",
  },
  "application/vnd.google-apps.drawing": {
    exportMimeType: "image/svg+xml",
    label: "Google Drawing",
  },
};

/**
 * Binary export targets for Google-native files (used by download_file).
 */
const NATIVE_EXPORT_BINARY_MAP: Record<string, string> = {
  "application/vnd.google-apps.document":
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.google-apps.spreadsheet":
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.google-apps.presentation":
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.google-apps.drawing": "image/png",
};

const EXPORT_EXTENSION_MAP: Record<string, string> = {
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
    ".docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation":
    ".pptx",
  "image/png": ".png",
};

/**
 * MIME types that can be downloaded and displayed as text.
 */
const READABLE_MIME_TYPES = new Set([
  "text/plain",
  "text/csv",
  "text/html",
  "text/markdown",
  "text/xml",
  "application/json",
  "application/xml",
  "application/javascript",
  "application/x-javascript",
  "application/typescript",
  "text/javascript",
  "text/css",
  "text/tab-separated-values",
  "application/x-yaml",
  "text/yaml",
]);

export function registerDriveTools(server: McpServer): void {
  // ── search_drive_files ────────────────────────────────────────────
  server.tool(
    "search_drive_files",
    "Search a user's Google Drive files using Drive query syntax. " +
      "Examples: \"name contains 'budget'\", " +
      "\"mimeType = 'application/vnd.google-apps.spreadsheet'\", " +
      "\"modifiedTime > '2024-01-01'\", " +
      "\"fullText contains 'quarterly report'\". " +
      "Combine with 'and': \"name contains 'report' and mimeType = 'application/pdf'\"",
    {
      userEmail: z
        .string()
        .email()
        .optional()
        .describe("Email address of the user whose Drive to search (defaults to GW_USER_EMAIL)"),
      query: z
        .string()
        .describe("Drive search query (Drive API query syntax)"),
      maxResults: z
        .number()
        .min(1)
        .max(100)
        .default(10)
        .describe("Maximum number of files to return (default: 10)"),
    },
    async ({ userEmail, query, maxResults }) => {
      try {
        const resolvedEmail = userEmail || getDefaultUserEmail();
        const auth = createAuthClient(resolvedEmail);
        const drive = google.drive({ version: "v3", auth });

        const response = await drive.files.list({
          q: query,
          fields:
            "files(id,name,mimeType,modifiedTime,size,owners,webViewLink,shared)",
          pageSize: maxResults,
          spaces: "drive",
          supportsAllDrives: true,
          includeItemsFromAllDrives: true,
        });

        const files = response.data.files || [];
        if (files.length === 0) {
          return {
            content: [
              {
                type: "text" as const,
                text: `No files found for query: "${query}"`,
              },
            ],
          };
        }

        const lines = files.map((file) => {
          const owner =
            file.owners && file.owners.length > 0
              ? file.owners[0].emailAddress || "unknown"
              : "unknown";
          return (
            `📄 ${file.name}\n` +
            `   ID: ${file.id}\n` +
            `   Type: ${file.mimeType}\n` +
            `   Modified: ${file.modifiedTime}\n` +
            `   Size: ${formatFileSize(file.size)}\n` +
            `   Owner: ${owner}\n` +
            `   Shared: ${file.shared ? "yes" : "no"}\n` +
            `   Link: ${file.webViewLink || "N/A"}`
          );
        });

        const text =
          `Found ${files.length} file(s) for query: "${query}":\n\n` +
          lines.join("\n\n");

        return { content: [{ type: "text" as const, text }] };
      } catch (error: unknown) {
        const message =
          error instanceof Error ? error.message : String(error);
        console.error(`[search_drive_files] Error: ${message}`);
        return {
          content: [
            {
              type: "text" as const,
              text: `Error searching Drive: ${message}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  // ── get_file_content ──────────────────────────────────────────────
  server.tool(
    "get_file_content",
    "Read the content of a Google Drive file. " +
      "Google Docs are exported as plain text, Google Sheets as CSV (first sheet only), " +
      "and Google Slides as plain text. Text-based files are downloaded directly. " +
      "Binary files (PDFs, images, etc.) return metadata only with a link to view.",
    {
      userEmail: z
        .string()
        .email()
        .optional()
        .describe("Email address of the user who owns the file (defaults to GW_USER_EMAIL)"),
      fileId: z
        .string()
        .describe(
          "Google Drive file ID (from search_drive_files results)"
        ),
    },
    async ({ userEmail, fileId }) => {
      try {
        const resolvedEmail = userEmail || getDefaultUserEmail();
        const auth = createAuthClient(resolvedEmail);
        const drive = google.drive({ version: "v3", auth });

        // Step 1: Get file metadata
        const meta = await drive.files.get({
          fileId,
          fields: "id,name,mimeType,size,webViewLink",
          supportsAllDrives: true,
        });

        const { mimeType, name, size, webViewLink } = meta.data;

        // Step 2: Google Workspace native doc? Export it.
        const exportInfo = mimeType
          ? GOOGLE_DOC_EXPORT_MAP[mimeType]
          : undefined;

        if (exportInfo) {
          try {
            const exported = await drive.files.export(
              { fileId, mimeType: exportInfo.exportMimeType },
              { responseType: "text" }
            );

            const content = truncate(
              String(exported.data),
              100000
            );
            const text = `[${exportInfo.label}: ${name}]\n\n${content}`;
            return { content: [{ type: "text" as const, text }] };
          } catch (exportError: unknown) {
            const msg =
              exportError instanceof Error
                ? exportError.message
                : String(exportError);
            return {
              content: [
                {
                  type: "text" as const,
                  text: `[${exportInfo.label}: ${name}]\n\nFailed to export: ${msg}\n\nThe file may be too large to export (10 MB limit). View it at: ${webViewLink || "N/A"}`,
                },
              ],
              isError: true,
            };
          }
        }

        // Step 3: Readable text file? Download directly.
        if (
          mimeType &&
          (READABLE_MIME_TYPES.has(mimeType) ||
            mimeType.startsWith("text/"))
        ) {
          const downloaded = await drive.files.get(
            { fileId, alt: "media", supportsAllDrives: true },
            { responseType: "text" }
          );

          const content = truncate(
            String(downloaded.data),
            100000
          );
          const text = `[File: ${name} (${mimeType})]\n\n${content}`;
          return { content: [{ type: "text" as const, text }] };
        }

        // Step 4: Binary file — return metadata only
        const text =
          `[Binary file: ${name}]\n` +
          `Type: ${mimeType}\n` +
          `Size: ${formatFileSize(size)}\n` +
          `Link: ${webViewLink || "N/A"}\n\n` +
          `Cannot display binary content. Use the link to view in browser.`;

        return { content: [{ type: "text" as const, text }] };
      } catch (error: unknown) {
        const message =
          error instanceof Error ? error.message : String(error);
        console.error(`[get_file_content] Error: ${message}`);
        return {
          content: [
            {
              type: "text" as const,
              text: `Error reading file: ${message}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  // ── download_file ─────────────────────────────────────────────────
  server.tool(
    "download_file",
    "Download any Drive file (including binary files like .xlsx, .pdf, images) " +
      "to the local filesystem and return the saved path. " +
      "Google-native files (Docs/Sheets/Slides) are exported to their Office equivalent " +
      "(.docx/.xlsx/.pptx) unless exportMimeType is given.",
    {
      userEmail: z
        .string()
        .email()
        .optional()
        .describe("Email address of the user who owns the file (defaults to GW_USER_EMAIL)"),
      fileId: z
        .string()
        .describe("Google Drive file ID (from search_drive_files results)"),
      savePath: z
        .string()
        .optional()
        .describe(
          "Absolute path to save the file to. Defaults to a temp directory using the Drive file name."
        ),
      exportMimeType: z
        .string()
        .optional()
        .describe(
          "For Google-native files only: MIME type to export as. Ignored for regular files."
        ),
    },
    async ({ userEmail, fileId, savePath, exportMimeType }) => {
      try {
        const resolvedEmail = userEmail || getDefaultUserEmail();
        const auth = createAuthClient(resolvedEmail);
        const drive = google.drive({ version: "v3", auth });

        const meta = await drive.files.get({
          fileId,
          fields: "id,name,mimeType,size",
          supportsAllDrives: true,
        });
        const { mimeType, name } = meta.data;

        let data: ArrayBuffer;
        let effectiveName = name || fileId;

        if (mimeType?.startsWith("application/vnd.google-apps.")) {
          const exportTarget =
            exportMimeType || NATIVE_EXPORT_BINARY_MAP[mimeType];
          if (!exportTarget) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: `Cannot download: ${mimeType} has no binary export format. Pass exportMimeType explicitly.`,
                },
              ],
              isError: true,
            };
          }
          const exported = await drive.files.export(
            { fileId, mimeType: exportTarget },
            { responseType: "arraybuffer" }
          );
          data = exported.data as ArrayBuffer;
          const ext = EXPORT_EXTENSION_MAP[exportTarget];
          if (ext && !effectiveName.endsWith(ext)) effectiveName += ext;
        } else {
          const downloaded = await drive.files.get(
            { fileId, alt: "media", supportsAllDrives: true },
            { responseType: "arraybuffer" }
          );
          data = downloaded.data as ArrayBuffer;
        }

        const target = savePath
          ? resolve(savePath)
          : join(tmpdir(), "gw-downloads", effectiveName);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, Buffer.from(data));

        const text =
          `Downloaded: ${effectiveName}\n` +
          `Type: ${mimeType}\n` +
          `Size: ${formatFileSize(String(Buffer.from(data).length))}\n` +
          `Saved to: ${target}`;
        return { content: [{ type: "text" as const, text }] };
      } catch (error: unknown) {
        const message =
          error instanceof Error ? error.message : String(error);
        console.error(`[download_file] Error: ${message}`);
        return {
          content: [
            {
              type: "text" as const,
              text: `Error downloading file: ${message}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  // ── get_file_metadata ─────────────────────────────────────────────
  server.tool(
    "get_file_metadata",
    "Get detailed metadata for a specific Google Drive file without downloading its content.",
    {
      userEmail: z
        .string()
        .email()
        .optional()
        .describe("Email address of the user who owns the file (defaults to GW_USER_EMAIL)"),
      fileId: z
        .string()
        .describe("Google Drive file ID"),
    },
    async ({ userEmail, fileId }) => {
      try {
        const resolvedEmail = userEmail || getDefaultUserEmail();
        const auth = createAuthClient(resolvedEmail);
        const drive = google.drive({ version: "v3", auth });

        const response = await drive.files.get({
          fileId,
          fields:
            "id,name,mimeType,description,starred,trashed,parents,owners,permissions(emailAddress,role,type),createdTime,modifiedTime,size,webViewLink,webContentLink,shared,sharingUser",
          supportsAllDrives: true,
        });

        const file = response.data;

        let text =
          `File: ${file.name}\n` +
          `ID: ${file.id}\n` +
          `Type: ${file.mimeType}\n` +
          `Size: ${formatFileSize(file.size)}\n` +
          `Created: ${file.createdTime}\n` +
          `Modified: ${file.modifiedTime}\n` +
          `Starred: ${file.starred ? "yes" : "no"}\n` +
          `Trashed: ${file.trashed ? "yes" : "no"}\n` +
          `Shared: ${file.shared ? "yes" : "no"}\n` +
          `View link: ${file.webViewLink || "N/A"}\n` +
          `Download link: ${file.webContentLink || "N/A"}`;

        if (file.description) {
          text += `\nDescription: ${file.description}`;
        }

        if (file.owners && file.owners.length > 0) {
          text += `\n\nOwner(s):`;
          for (const owner of file.owners) {
            text += `\n- ${owner.displayName || "Unknown"} (${owner.emailAddress || "N/A"})`;
          }
        }

        if (file.permissions && file.permissions.length > 0) {
          text += `\n\nPermissions:`;
          for (const perm of file.permissions) {
            text += `\n- ${perm.emailAddress || perm.type || "Unknown"}: ${perm.role}`;
          }
        }

        return { content: [{ type: "text" as const, text }] };
      } catch (error: unknown) {
        const message =
          error instanceof Error ? error.message : String(error);
        console.error(`[get_file_metadata] Error: ${message}`);
        return {
          content: [
            {
              type: "text" as const,
              text: `Error getting file metadata: ${message}`,
            },
          ],
          isError: true,
        };
      }
    }
  );
}
