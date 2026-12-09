// Finds translation calls whose arguments do not match the message: a
// t("key", { ... }) on a useTranslations("namespace") translator that leaves
// out an argument the English message uses, or passes one it does not use.
// use-intl only reports these at runtime, as a console error and the raw
// message in the page.
import { parse } from "@babel/parser";
import { parse as parseMessage, TYPE, type MessageFormatElement } from "@formatjs/icu-messageformat-parser";

export interface ArgumentProblem {
  file: string;
  line: number;
  key: string;
  problem: string;
}

type Node = { type: string; start: number; end: number; [key: string]: any };

const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

function walk(node: unknown, visit: (node: Node, scopes: Node[]) => void, scopes: Node[] = []): void {
  if (!node || typeof node !== "object" || typeof (node as Node).type !== "string") return;
  const current = node as Node;
  visit(current, scopes);
  const inner = FUNCTIONS.has(current.type) ? [...scopes, current] : scopes;
  for (const key in current) {
    if (key === "loc" || key === "start" || key === "end") continue;
    const value = current[key];
    if (Array.isArray(value)) value.forEach((child) => walk(child, visit, inner));
    else if (value && typeof value === "object") walk(value, visit, inner);
  }
}

function messageNeeds(message: string): { args: Set<string>; tags: Set<string> } {
  const args = new Set<string>();
  const tags = new Set<string>();
  const visit = (elements: MessageFormatElement[]) => {
    for (const element of elements) {
      if (element.type === TYPE.literal || element.type === TYPE.pound) continue;
      if (element.type === TYPE.tag) {
        tags.add(element.value);
        visit(element.children);
        continue;
      }
      args.add(element.value);
      if ("options" in element) {
        for (const option of Object.values(element.options)) visit(option.value);
      }
    }
  };
  visit(parseMessage(message, { requiresOtherClause: false }));
  return { args, tags };
}

function lookup(messages: unknown, key: string): unknown {
  return key.split(".").reduce<unknown>(
    (node, part) => (node && typeof node === "object" ? (node as Record<string, unknown>)[part] : undefined),
    messages
  );
}

export function findArgumentProblems(source: string, file: string, messages: unknown): ArgumentProblem[] {
  const ast = parse(source, { sourceType: "module", plugins: ["typescript", "jsx"] });
  // Translator name -> its namespace, per function, since one file can hold
  // several components that each call their translator t.
  const translators = new Map<string, { namespace: string; start: number; end: number }[]>();
  walk(ast.program, (node, scopes) => {
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      node.init?.type === "CallExpression" &&
      node.init.callee.type === "Identifier" &&
      node.init.callee.name === "useTranslations"
    ) {
      const argument = node.init.arguments[0];
      const scope = scopes[scopes.length - 1];
      const list = translators.get(node.id.name) ?? [];
      list.push({
        namespace: argument?.type === "StringLiteral" ? argument.value : "",
        start: scope ? scope.start : 0,
        end: scope ? scope.end : Number.POSITIVE_INFINITY,
      });
      translators.set(node.id.name, list);
    }
  });
  const namespaceAt = (name: string, position: number) =>
    (translators.get(name) ?? [])
      .filter((entry) => entry.start <= position && position <= entry.end)
      .sort((a, b) => b.start - a.start)[0]?.namespace;

  const problems: ArgumentProblem[] = [];
  walk(ast.program, (node) => {
    if (node.type !== "CallExpression") return;
    let name: string | undefined;
    let rich = false;
    if (node.callee.type === "Identifier") {
      name = node.callee.name;
    } else if (
      node.callee.type === "MemberExpression" &&
      node.callee.object.type === "Identifier" &&
      node.callee.property.type === "Identifier" &&
      (node.callee.property.name === "rich" || node.callee.property.name === "markup")
    ) {
      name = node.callee.object.name;
      rich = true;
    }
    if (!name) return;
    const namespace = namespaceAt(name, node.start);
    if (namespace === undefined) return;
    const [keyNode, valuesNode] = node.arguments;
    // Keys built at runtime (template literals, variables) are left to the
    // type checker.
    if (keyNode?.type !== "StringLiteral") return;
    const key = namespace ? `${namespace}.${keyNode.value}` : keyNode.value;
    const line = node.loc.start.line;
    const message = lookup(messages, key);
    if (typeof message !== "string") {
      problems.push({ file, line, key, problem: "no such message" });
      return;
    }
    const passed = new Set<string>();
    if (valuesNode) {
      if (valuesNode.type !== "ObjectExpression") return;
      for (const property of valuesNode.properties) {
        if (property.type !== "ObjectProperty" || property.computed) return;
        passed.add(property.key.type === "Identifier" ? property.key.name : String(property.key.value));
      }
    }
    const { args, tags } = messageNeeds(message);
    const missing = [...args, ...(rich ? tags : [])].filter((arg) => !passed.has(arg));
    const unused = [...passed].filter((arg) => !args.has(arg) && !tags.has(arg));
    if (missing.length) problems.push({ file, line, key, problem: `missing ${missing.join(", ")}` });
    if (unused.length) problems.push({ file, line, key, problem: `unused ${unused.join(", ")}` });
  });
  return problems;
}
