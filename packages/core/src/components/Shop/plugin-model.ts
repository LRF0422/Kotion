import {
  normalizeRemotePluginDescriptor,
  type PluginApiIncompatibility,
  type RemotePluginDescriptor,
} from "@kn/common";
import type { JSONContent } from "@kn/editor";

export type SerializedEnum<T extends string = string> =
  | T
  | { value?: T; desc?: string }
  | null;

export interface PluginVersionRecord {
  id?: string | number;
  subjectId?: string | number;
  name?: string;
  description?: string;
  developer?: string;
  icon?: string;
  pluginKey?: string;
  gitPath?: string;
  maintainer?: string;
  category?: SerializedEnum;
  installStatus?: SerializedEnum;
  currentVersionId?: string | number;
  activeVersionId?: string | number;
  resourcePath?: string;
  integrity?: string;
  version?: string;
  versionDescription?: PluginVersionDescription[];
  /** Declared capability permissions (NETWORK, DESKTOP, ...). */
  permissions?: string[];
}

/**
 * The identifier to hand the registry for *this* plugin.
 *
 * The registry's identity is the `pluginKey`; a record's `name` is a label, and it
 * routinely differs from the name the running bundle declares (a translated
 * `name`, a package name, a legacy record that predates `pluginKey`). Passing the
 * key is what makes "uninstall this plugin" address the plugin that is actually
 * running — passing the label used to resolve to nothing and silently leave the
 * plugin (and its sidebar entry) in place.
 */
export const pluginRuntimeIdentity = (
  plugin: { pluginKey?: string; name?: string } | null | undefined,
): string => plugin?.pluginKey?.trim() || plugin?.name?.trim() || '';

/**
 * Whether an installed record is behind the version the backend marks as its
 * active copy. The installed list can carry more than one version; the active
 * one differs from the record id the UI is looking at when an update is ready.
 */
export const isPluginUpdateAvailable = (
  plugin: Pick<PluginVersionRecord, "id" | "activeVersionId">,
): boolean =>
  Boolean(
    plugin.activeVersionId &&
      String(plugin.activeVersionId) !== String(plugin.id),
  );

export interface PluginVersionDescription {
  label?: string;
  content?: JSONContent | string | null;
}

export interface PluginRecord {
  id?: string | number;
  name?: string;
  description?: string;
  developer?: string;
  icon?: string;
  pluginKey?: string;
  gitPath?: string;
  maintainer?: string;
  category?: SerializedEnum;
  currentVersionId?: string | number;
  currentVersionNumber?: string;
  currentVersion?: PluginVersionRecord;
  installeddVersions?: PluginVersionRecord[];
  installStatus?: SerializedEnum;
  resourcePath?: string;
  integrity?: string;
  tags?: string[];
  rating?: number | string;
  reviews?: number | string;
  myRating?: number | string | null;
  downloads?: number | string;
  createTime?: string;
  updateTime?: string;
  createdAt?: string;
  updatedAt?: string;
  /** Desktop (Electron) only plugin; the web marketplace disables installing it. */
  desktopOnly?: boolean;
}

export type PluginInstallState =
  | "not-installed"
  | "installed"
  | "active"
  | "disabled"
  | "incompatible";

export interface NormalizedPluginInstallState {
  state: PluginInstallState;
  installed: boolean;
  active: boolean;
  disabled: boolean;
  incompatible: boolean;
  incompatibility?: PluginApiIncompatibility;
}

export interface NormalizedDocumentationSection {
  id: string;
  label: string;
  content?: JSONContent;
  malformed: boolean;
}

export const enumValue = <T extends string = string>(
  value?: SerializedEnum<T>,
): T | undefined => {
  if (typeof value === "string") return value as T;
  return value?.value;
};

export const toFiniteNumber = (value?: number | string | null): number => {
  const parsed = typeof value === "number" ? value : Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
};

export const getPluginVersionId = (
  plugin: PluginRecord,
): string | number | undefined =>
  plugin.currentVersionId ?? plugin.currentVersion?.id;

const sameIdentityValue = (
  left?: string | number,
  right?: string | number,
): boolean =>
  left !== undefined && right !== undefined && String(left) === String(right);

export const findPluginIncompatibility = (
  plugin: PluginRecord,
  incompatiblePlugins?: readonly PluginApiIncompatibility[],
): PluginApiIncompatibility | undefined => {
  if (!incompatiblePlugins?.length) return undefined;

  const candidates = plugin.installeddVersions?.length
    ? plugin.installeddVersions
    : plugin.currentVersion
      ? [plugin.currentVersion]
      : [plugin as PluginVersionRecord];

  return incompatiblePlugins.find((issue) =>
    candidates.some((candidate) => {
      const candidateKey = candidate.pluginKey ?? plugin.pluginKey;
      const candidateName = candidate.name ?? plugin.name;

      if (issue.pluginKey && candidateKey) {
        if (issue.pluginKey !== candidateKey) return false;
      } else if (!issue.name || issue.name !== candidateName) {
        return false;
      }

      const issueHasVersion =
        issue.versionId !== undefined || issue.version !== undefined;
      const candidateHasVersion =
        candidate.id !== undefined || candidate.version !== undefined;
      if (!issueHasVersion || !candidateHasVersion) return true;

      return (
        sameIdentityValue(issue.versionId, candidate.id) ||
        sameIdentityValue(issue.version, candidate.version)
      );
    }),
  );
};

export const getPluginInstallState = (
  plugin: PluginRecord,
  loadedPluginNames?: ReadonlySet<string>,
  incompatiblePlugins?: readonly PluginApiIncompatibility[],
): NormalizedPluginInstallState => {
  const status = enumValue(plugin.installStatus)?.toUpperCase();
  const installed =
    Boolean(status) || Boolean(plugin.installeddVersions?.length);
  const disabled = status === "DISABLED";
  const incompatibility = installed
    ? findPluginIncompatibility(plugin, incompatiblePlugins)
    : undefined;
  const incompatible = Boolean(incompatibility);
  const active =
    installed &&
    !disabled &&
    !incompatible &&
    Boolean(plugin.name && loadedPluginNames?.has(plugin.name));

  return {
    state: disabled
      ? "disabled"
      : incompatible
        ? "incompatible"
        : active
          ? "active"
          : installed
            ? "installed"
            : "not-installed",
    installed,
    active,
    disabled,
    incompatible,
    incompatibility,
  };
};

type PluginRuntimeSource = {
  name?: string;
  pluginKey?: string;
  versionId?: string | number;
  version?: string;
  currentVersionId?: string | number;
  resourcePath?: string;
  integrity?: string;
  currentVersion?: string | PluginVersionRecord;
  desktopOnly?: boolean;
};

/** Normalize backend marketplace DTOs before they enter the common runtime. */
export const toRemotePluginDescriptor = (
  plugin: PluginRuntimeSource | null | undefined,
): RemotePluginDescriptor | null => {
  if (!plugin) return null;

  const currentVersion =
    typeof plugin.currentVersion === "object" ? plugin.currentVersion : undefined;
  const versionId =
    plugin.versionId ?? plugin.currentVersionId ?? currentVersion?.id;
  const descriptor = normalizeRemotePluginDescriptor({
    pluginKey: plugin.pluginKey,
    name: plugin.name,
    versionId,
    version:
      plugin.version ??
      (typeof plugin.currentVersion === "string"
        ? plugin.currentVersion
        : currentVersion?.version),
    resourcePath: plugin.resourcePath?.trim()
      ? plugin.resourcePath
      : currentVersion?.resourcePath,
    integrity: plugin.integrity?.trim()
      ? plugin.integrity
      : currentVersion?.integrity,
    desktopOnly:
      plugin.desktopOnly ??
      (Array.isArray(currentVersion?.permissions) &&
        currentVersion.permissions.includes("DESKTOP")),
  });

  return descriptor;
};

/**
 * True when the plugin needs desktop (Electron) capabilities, either declared
 * explicitly or via the DESKTOP capability permission on a version.
 */
export const isDesktopOnlyPlugin = (plugin: PluginRecord): boolean => {
  if (plugin.desktopOnly) return true;
  const versions = [plugin.currentVersion, ...(plugin.installeddVersions ?? [])];
  return versions.some(
    (version) =>
      Array.isArray(version?.permissions) && version.permissions.includes("DESKTOP"),
  );
};

const sectionId = (label: string, index: number) => {
  const slug = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9一-鿿]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${slug || "section"}-${index}`;
};

const normalizeJsonContent = (
  content?: JSONContent | string | null,
): JSONContent | undefined => {
  let value: unknown = content;
  // Defensive: several publish paths historically JSON.stringify'd a payload
  // that was already a JSON string, storing a double-encoded value. Unwrap
  // nested strings before validating so those versions still render.
  for (let depth = 0; depth < 4 && typeof value === "string"; depth += 1) {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }

  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const record = value as JSONContent;
  if (typeof record.type !== "string" && !Array.isArray(record.content))
    return undefined;
  return record;
};

// Container/inline node types that carry no content on their own. Any other
// node type (image, table, codeBlock, …) counts as meaningful content.
const NON_CONTENT_NODE_TYPES = new Set([
  "doc",
  "paragraph",
  "text",
  "title",
  "hardBreak",
  "heading",
  "bulletList",
  "orderedList",
  "listItem",
  "blockquote",
]);

const hasContentNode = (value: unknown): boolean => {
  if (!value || typeof value !== "object") return false;
  const node = value as JSONContent;
  if (typeof node.text === "string" && node.text.trim()) return true;
  if (Array.isArray(node.content) && node.content.some(hasContentNode))
    return true;
  if (typeof node.type === "string" && !NON_CONTENT_NODE_TYPES.has(node.type))
    return true;
  return false;
};

/** Whether a documentation payload contains anything renderable. */
export const hasDocumentationContent = (
  content?: JSONContent | string | null,
): boolean => {
  const value = normalizeJsonContent(content);
  return Boolean(value && hasContentNode(value));
};

const isEmptyDocumentationContent = (
  content?: JSONContent | string | null,
): boolean => {
  if (content === null || content === undefined) return true;
  if (typeof content === "string") {
    const trimmed = content.trim();
    return !trimmed || trimmed === "{}" || trimmed === "null";
  }
  if (typeof content === "object" && !Array.isArray(content)) {
    return Object.keys(content).length === 0;
  }
  return false;
};

export const normalizeDocumentationSections = (
  descriptions?: PluginVersionDescription[],
): NormalizedDocumentationSection[] =>
  (descriptions ?? []).flatMap<NormalizedDocumentationSection>(
    (description, index) => {
      const label = description.label?.trim();
      if (!label) return [];

      const content = normalizeJsonContent(description.content);
      // Empty sections are dropped entirely; only non-empty payloads that fail
      // to parse are surfaced as malformed so the page warns instead of lying.
      if (!content) {
        if (isEmptyDocumentationContent(description.content)) return [];
        return [
          {
            id: sectionId(label, index),
            label,
            content: undefined,
            malformed: true,
          },
        ];
      }
      if (!hasContentNode(content)) return [];
      return [
        {
          id: sectionId(label, index),
          label,
          content,
          malformed: false,
        },
      ];
    },
  );

export const isHttpUrl = (value?: string): boolean => {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
};
