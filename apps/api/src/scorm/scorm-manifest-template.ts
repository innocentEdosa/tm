/**
 * Shared minimal-SCORM-1.2-manifest builder, extracted out of `video-lesson-package-builder.ts` once
 * `interactive-lesson-package-builder.ts` needed the identical shape (one organization, one item, one
 * resource) — only the entry point and any extra dependency files differ between AI-generated package
 * kinds. Our own manifest parser (`manifest-parser.ts`) requires nothing more than a well-formed
 * `<organizations>/<item>` + `<resources>/<resource>` pair pointing at a real entry-point file, so
 * this stays deliberately minimal rather than replicating a full authoring-tool manifest.
 */

export function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

export function buildSingleScoManifest({
  identifierPrefix,
  title,
  entryFilename,
  extraFiles = [],
}: {
  /** A short, unique-enough-per-package-kind identifier stem (e.g. `"AI_VIDEO_LESSON"`,
   * `"AI_INTERACTIVE_LESSON"`) — prefixed onto every id the manifest needs (`_ORG`, `_ITEM`,
   * `_RESOURCE`). Doesn't need to be globally unique across packages; each package is its own zip. */
  identifierPrefix: string;
  title: string;
  /** The SCO's launch file, relative to the zip root (e.g. `"index.html"`). */
  entryFilename: string;
  /** Any other files the resource depends on (e.g. a video file) — purely informational to our own
   * importer (`package-importer.ts` uploads every zip entry regardless), but conventional SCORM
   * manifest shape. */
  extraFiles?: string[];
}): string {
  const safeTitle = escapeXml(title);
  const fileElements = [entryFilename, ...extraFiles].map((file) => `      <file href="${file}"/>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<manifest identifier="${identifierPrefix}" version="1.0"
  xmlns="http://www.imsproject.org/xsd/imscp_rootv1p1p2"
  xmlns:adlcp="http://www.adlnet.org/xsd/adlcp_rootv1p2">
  <organizations default="${identifierPrefix}_ORG">
    <organization identifier="${identifierPrefix}_ORG">
      <title>${safeTitle}</title>
      <item identifier="${identifierPrefix}_ITEM" identifierref="${identifierPrefix}_RESOURCE">
        <title>${safeTitle}</title>
      </item>
    </organization>
  </organizations>
  <resources>
    <resource identifier="${identifierPrefix}_RESOURCE" type="webcontent" adlcp:scormtype="sco" href="${entryFilename}">
${fileElements}
    </resource>
  </resources>
</manifest>
`;
}
