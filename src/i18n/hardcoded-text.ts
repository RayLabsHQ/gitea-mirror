/**
 * Finds interface text written straight into components instead of going
 * through t(). hardcoded-text.test.ts runs it over src/components, so a new
 * English string fails the tests until it has a message key.
 *
 * It flags text a reader sees: JSX text, text props (placeholder, title,
 * aria-label, alt, label, description), strings inside JSX braces, the first
 * argument of toast() and confirm(), and label-like object properties.
 * Brand names, environment variables, code and lowercase identifiers pass.
 * A line with an `i18n-ignore` comment, or the line after one, is skipped.
 *
 *   bun src/i18n/hardcoded-text.ts src/components/foo/Bar.tsx ...
 */
import { parse } from "@babel/parser";

export interface Finding {
  file: string;
  line: number;
  text: string;
}

const TEXT_ATTRIBUTES = new Set([
  "placeholder",
  "title",
  "alt",
  "aria-label",
  "aria-description",
  "label",
  "description",
  "tooltip",
  "summary",
  "heading",
  "emptyText",
  "confirmLabel",
  "cancelLabel",
]);

const TEXT_PROPERTIES = new Set([
  "label",
  "title",
  "description",
  "placeholder",
  "message",
  "text",
  "tooltip",
  "heading",
  "summary",
  "hint",
  "help",
  "subtitle",
]);

const TOAST_METHODS = new Set(["success", "error", "info", "warning", "message", "loading", "promise"]);

/** Words that read the same in every language. */
const KEEP = new Set(
  [
    "Gitea", "Mirror", "GitHub", "GitLab", "Forgejo", "Gitee", "Codeberg", "Git", "LFS", "API", "APIs",
    "SSO", "OIDC", "OAuth", "MCP", "CSV", "JSON", "YAML", "URL", "URLs", "HTTP", "HTTPS", "SSH", "Docker",
    "Helm", "Nix", "SQLite", "2FA", "TOTP", "PAT", "ID", "IDs", "GHCR", "GHES", "README", "Markdown",
    "Webhook", "Ntfy", "Apprise", "PR", "PRs", "UTC", "AM", "PM", "SHA", "ETag", "TLS", "CA", "DNS", "IP",
    "OK", "BETA", "LIVE", "v", "Bun", "Astro", "Better", "Auth", "Gotify", "Discord", "Slack", "Telegram",
  ].map((word) => word.toLowerCase())
);

const LETTERS = /\p{L}{2,}/u;

/** True when nothing in the text needs translating. */
export function isNeutral(text: string): boolean {
  const trimmed = text.trim();
  if (!LETTERS.test(trimmed)) return true;
  // A single lowercase identifier: a variant, an id, a path, an event name.
  if (/^[a-z0-9_.:/#@-]+$/.test(trimmed)) return true;
  if (/^(https?:\/\/|\/|\.\/|mailto:)\S*$/.test(trimmed)) return true;
  return trimmed
    .split(/[\s,./:;()[\]{}|•·+×=<>"'`!?…–—-]+/u)
    .filter(Boolean)
    .every(
      (word) =>
        !LETTERS.test(word) ||
        KEEP.has(word.toLowerCase()) ||
        /^[A-Z0-9_]{2,}$/.test(word) || // ENV_VARS, codes
        /^[a-z]+[A-Z][A-Za-z]*$/.test(word) || // camelCase identifiers
        /^v?\d/.test(word) || // versions and sizes
        /^\{[^}]*\}$/.test(word)
    );
}

/**
 * A literal with no capital letter is a class list, an id or a key, not a
 * sentence: interface text starts with a capital. (JSX text is checked
 * without this, so "or visit" between tags still counts.)
 */
function looksLikeCode(text: string): boolean {
  return !/[A-Z]/.test(text);
}

type Node = { type: string; [key: string]: any };

const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && typeof (value as Node).type === "string";

function attributeName(node: Node): string | null {
  const name = node.name;
  if (!name) return null;
  if (name.type === "JSXIdentifier") return name.name;
  if (name.type === "JSXNamespacedName") return `${name.namespace.name}:${name.name.name}`;
  return null;
}

function calleeIsToastOrConfirm(callee: Node): boolean {
  if (callee.type === "Identifier") return ["toast", "confirm", "alert"].includes(callee.name);
  if (callee.type === "MemberExpression" && callee.object?.type === "Identifier" && callee.object.name === "toast") {
    return callee.property?.type === "Identifier" && TOAST_METHODS.has(callee.property.name);
  }
  if (callee.type === "MemberExpression" && callee.object?.type === "Identifier" && callee.object.name === "window") {
    return callee.property?.type === "Identifier" && ["confirm", "alert"].includes(callee.property.name);
  }
  return false;
}

function propertyKeyName(node: Node): string | null {
  const key = node.key;
  if (!key || node.computed) return null;
  if (key.type === "Identifier") return key.name;
  if (key.type === "StringLiteral") return key.value;
  return null;
}

/**
 * Where a string literal sits decides whether a reader sees it. Walk up to
 * the nearest ancestor that settles it.
 */
function isVisible(ancestors: Node[], self: Node): boolean {
  let child: Node = self;
  for (let index = ancestors.length - 1; index >= 0; index -= 1) {
    const node = ancestors[index];
    switch (node.type) {
      case "JSXAttribute": {
        const name = attributeName(node);
        return name !== null && TEXT_ATTRIBUTES.has(name);
      }
      case "JSXExpressionContainer": {
        const parent = ancestors[index - 1];
        if (parent?.type === "JSXAttribute") {
          const name = attributeName(parent);
          return name !== null && TEXT_ATTRIBUTES.has(name);
        }
        return true;
      }
      case "CallExpression":
      case "OptionalCallExpression":
      case "NewExpression":
        return child === node.arguments?.[0] && calleeIsToastOrConfirm(node.callee);
      case "ObjectProperty": {
        if (child !== node.value) return false;
        const key = propertyKeyName(node);
        return key !== null && TEXT_PROPERTIES.has(key);
      }
      case "BinaryExpression":
        if (["===", "!==", "==", "!=", "in", "instanceof"].includes(node.operator)) return false;
        break;
      case "MemberExpression":
      case "OptionalMemberExpression":
      case "SwitchCase":
      case "ImportDeclaration":
      case "ExportNamedDeclaration":
      case "ExportAllDeclaration":
      case "TSLiteralType":
      case "TSEnumMember":
      case "TaggedTemplateExpression":
        return false;
      // A string returned, assigned or given a name is usually headed for
      // the screen (a label helper, a tooltip variable). Classes and ids are
      // filtered out by isNeutral.
      case "ReturnStatement":
        return true;
      case "VariableDeclarator":
        return child === node.init;
      case "AssignmentExpression":
        return child === node.right;
      case "ArrowFunctionExpression":
        return child === node.body;
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ClassMethod":
      case "ObjectMethod":
        return false;
      default:
        break;
    }
    child = node;
  }
  return false;
}

function ignoredLines(source: string): Set<number> {
  const lines = new Set<number>();
  source.split("\n").forEach((text, index) => {
    if (text.includes("i18n-ignore")) {
      lines.add(index + 1);
      lines.add(index + 2);
    }
  });
  return lines;
}

const CODE_ELEMENTS = new Set(["code", "kbd", "pre", "samp"]);

function elementName(node: Node): string | null {
  const name = node.openingElement?.name;
  return name?.type === "JSXIdentifier" ? name.name : null;
}

export function findHardcodedText(source: string, file: string): Finding[] {
  const ast = parse(source, {
    sourceType: "module",
    plugins: ["jsx", "typescript"],
    errorRecovery: true,
  }) as unknown as Node;
  const ignored = ignoredLines(source);
  const findings: Finding[] = [];

  const report = (node: Node, text: string) => {
    const line = node.loc?.start.line ?? 0;
    if (ignored.has(line) || isNeutral(text)) return;
    findings.push({ file, line, text: text.trim().replace(/\s+/g, " ").slice(0, 120) });
  };

  const walk = (node: Node, ancestors: Node[]) => {
    if (node.type === "JSXElement" && CODE_ELEMENTS.has(elementName(node) ?? "")) return;

    if (node.type === "JSXText") {
      report(node, node.value);
    } else if (node.type === "StringLiteral") {
      if (isVisible(ancestors, node) && !looksLikeCode(node.value)) report(node, node.value);
    } else if (node.type === "TemplateLiteral") {
      const text = node.quasis.map((quasi: Node) => quasi.value.cooked ?? "").join(" {} ");
      if (isVisible(ancestors, node) && !looksLikeCode(text)) report(node, text);
    }

    const next = [...ancestors, node];
    for (const [key, value] of Object.entries(node)) {
      if (key === "loc" || key === "start" || key === "end" || key === "extra" || key.endsWith("Comments")) continue;
      if (Array.isArray(value)) {
        for (const item of value) if (isNode(item)) walk(item, next);
      } else if (isNode(value)) {
        walk(value, next);
      }
    }
  };

  walk(ast, []);
  return findings;
}

if (import.meta.main) {
  const files = process.argv.slice(2);
  let total = 0;
  for (const file of files) {
    const findings = findHardcodedText(await Bun.file(file).text(), file);
    for (const finding of findings) console.log(`${finding.file}:${finding.line}  ${finding.text}`);
    total += findings.length;
  }
  console.log(total === 0 ? "No hardcoded text." : `${total} hardcoded strings.`);
  process.exit(total === 0 ? 0 : 1);
}
