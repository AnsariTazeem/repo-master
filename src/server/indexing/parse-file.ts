import ts from 'typescript';
import type { GraphNode, NodeKind, SourceSpan } from './types.ts';

export interface ModuleReference {
  specifier: string;
  span: SourceSpan;
}

export interface ImportBinding extends ModuleReference {
  /** `default`, `*` for a namespace import, or the exported name. */
  imported: string;
}

export interface UseSite {
  kind: 'calls' | 'renders';
  /** Identifier at the root of the used expression. */
  name: string;
  /** Property read from a namespace, as in `ns.Component`. */
  member?: string;
  owner: string;
  span: SourceSpan;
}

export interface ReexportSpecifier extends ModuleReference {
  /** Name exposed by this file, or `*` for a star re-export. */
  exportName: string;
  /** Name read from the other module. */
  importedName: string;
  typeOnly: boolean;
}

export interface DynamicImport extends ModuleReference {
  owner: string;
  lazy: boolean;
}

/** A file named by `require('./file')` or `new URL('./file', import.meta.url)`. */
export interface FileUse extends ModuleReference {
  kind: 'requires' | 'asset-urls';
  owner: string;
}

export interface ParsedFile {
  path: string;
  fileNode: GraphNode;
  symbols: GraphNode[];
  /** Export name to symbol node id. */
  exports: Map<string, string>;
  /** Exported interfaces, type aliases and enums, which have no symbol node. */
  typeExports: Set<string>;
  imports: Map<string, ImportBinding>;
  importDeclarations: ModuleReference[];
  reexports: ReexportSpecifier[];
  /** Local symbol name to the module its lazy loader imports. */
  lazyBindings: Map<string, ModuleReference>;
  dynamicImports: DynamicImport[];
  /** Dynamic imports whose specifier is not a string literal. */
  computedImports: SourceSpan[];
  fileUses: FileUse[];
  uses: UseSite[];
}

export const fileNodeId = (path: string) => `file:${path}`;

export function spanOf(sourceFile: ts.SourceFile, node: ts.Node): SourceSpan {
  const startOffset = node.getStart(sourceFile);
  const endOffset = node.getEnd();
  const start = sourceFile.getLineAndCharacterOfPosition(startOffset);
  const end = sourceFile.getLineAndCharacterOfPosition(endOffset);
  return {
    startLine: start.line + 1,
    startColumn: start.character + 1,
    endLine: end.line + 1,
    endColumn: end.character + 1,
    startOffset,
    endOffset,
  };
}

const scriptKinds: Record<string, ts.ScriptKind> = {
  '.tsx': ts.ScriptKind.TSX,
  '.js': ts.ScriptKind.JSX,
  '.jsx': ts.ScriptKind.JSX,
  '.mjs': ts.ScriptKind.JS,
  '.cjs': ts.ScriptKind.JS,
};

const hasModifier = (node: ts.Node, kind: ts.SyntaxKind) =>
  ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === kind);

const isCapitalized = (name: string) => /^[A-Z]/.test(name);

function containsJsx(node: ts.Node): boolean {
  if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) return true;
  return ts.forEachChild(node, (child) => (containsJsx(child) ? true : undefined)) ?? false;
}

function unwrap(expression: ts.Expression): ts.Expression {
  let current = expression;
  for (;;) {
    if (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current) || ts.isNonNullExpression(current)) {
      current = current.expression;
    } else if (ts.isCallExpression(current) && isWrapperCall(current) && current.arguments[0]) {
      current = current.arguments[0];
    } else return current;
  }
}

const calleeName = (call: ts.CallExpression) =>
  ts.isIdentifier(call.expression) ? call.expression.text : ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : '';
const isWrapperCall = (call: ts.CallExpression) => ['memo', 'forwardRef', 'observer'].includes(calleeName(call));
const isLazyCall = (call: ts.CallExpression) => calleeName(call) === 'lazy';

function bindingNames(name: ts.BindingName, into: Set<string>) {
  if (ts.isIdentifier(name)) into.add(name.text);
  else for (const element of name.elements) if (ts.isBindingElement(element)) bindingNames(element.name, into);
}

function declaredInBlock(statements: readonly ts.Statement[], name: string): boolean {
  return statements.some((statement) => {
    if (ts.isVariableStatement(statement)) {
      const names = new Set<string>();
      for (const declaration of statement.declarationList.declarations) bindingNames(declaration.name, names);
      return names.has(name);
    }
    return (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name?.text === name;
  });
}

/** True when a local declaration between the use site and its top-level statement hides `name`. */
function isShadowed(use: ts.Node, name: string, top: ts.Node): boolean {
  for (let node: ts.Node | undefined = use.parent; node; node = node.parent) {
    if (ts.isFunctionLike(node)) {
      const names = new Set<string>();
      for (const parameter of node.parameters) bindingNames(parameter.name, names);
      if (names.has(name)) return true;
      if (ts.isFunctionExpression(node) && node.name?.text === name) return true;
    } else if (ts.isBlock(node) || ts.isModuleBlock(node)) {
      if (declaredInBlock(node.statements, name)) return true;
    } else if (ts.isCatchClause(node) && node.variableDeclaration) {
      const names = new Set<string>();
      bindingNames(node.variableDeclaration.name, names);
      if (names.has(name)) return true;
    } else if ((ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) && node.initializer && ts.isVariableDeclarationList(node.initializer)) {
      const names = new Set<string>();
      for (const declaration of node.initializer.declarations) bindingNames(declaration.name, names);
      if (names.has(name)) return true;
    }
    if (node === top) break;
  }
  return false;
}

const languageOf = (path: string) => {
  const dot = path.lastIndexOf('.');
  const slash = path.lastIndexOf('/');
  return dot > slash + 1 ? path.slice(dot + 1).toLowerCase() : 'text';
};

export const fileLanguage = (path: string, parsed: boolean) => (parsed ? 'typescript' : languageOf(path));

export function createFileNode(path: string, parsed: boolean, language?: string): GraphNode {
  return {
    id: fileNodeId(path),
    kind: 'file',
    name: path.slice(path.lastIndexOf('/') + 1),
    path,
    language: language ?? fileLanguage(path, parsed),
    exported: false,
    exportNames: [],
  };
}

/** `new URL('./file', import.meta.url)`. */
function isModuleUrl(node: ts.NewExpression) {
  const [target, base] = node.arguments ?? [];
  return !!target && !!base && ts.isStringLiteralLike(target) && ts.isPropertyAccessExpression(base) && base.name.text === 'url' && ts.isMetaProperty(base.expression);
}

/** Parses one TypeScript or TSX file and collects its declarations and syntactic references. */
export function parseFile(path: string, text: string): ParsedFile {
  const extension = path.slice(path.lastIndexOf('.'));
  const sourceFile = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKinds[extension] ?? ts.ScriptKind.TS);
  const parsed: ParsedFile = {
    path,
    fileNode: createFileNode(path, true),
    symbols: [],
    exports: new Map(),
    typeExports: new Set(),
    imports: new Map(),
    importDeclarations: [],
    reexports: [],
    lazyBindings: new Map(),
    dynamicImports: [],
    computedImports: [],
    fileUses: [],
    uses: [],
  };
  const bySymbolName = new Map<string, GraphNode>();
  const usedIds = new Set<string>();

  const addSymbol = (name: string, kind: NodeKind, node: ts.Node, exportNames: string[]) => {
    let id = `symbol:${path}#${name}`;
    for (let copy = 2; usedIds.has(id); copy += 1) id = `symbol:${path}#${name}~${copy}`;
    usedIds.add(id);
    const symbol: GraphNode = {
      id,
      kind,
      name,
      path,
      language: 'typescript',
      exported: exportNames.length > 0,
      exportNames: [...exportNames],
      span: spanOf(sourceFile, node),
    };
    parsed.symbols.push(symbol);
    if (!bySymbolName.has(name)) bySymbolName.set(name, symbol);
    for (const exportName of exportNames) parsed.exports.set(exportName, id);
    return symbol;
  };
  const exportSymbol = (symbol: GraphNode, exportName: string) => {
    if (!symbol.exportNames.includes(exportName)) symbol.exportNames.push(exportName);
    symbol.exported = true;
    parsed.exports.set(exportName, symbol.id);
  };

  const collectUses = (root: ts.Node, owner: string, top: ts.Node) => {
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const callee = node.expression;
        if (ts.isCallExpression(node) && callee.kind === ts.SyntaxKind.ImportKeyword) {
          const [argument] = node.arguments;
          if (argument && ts.isStringLiteralLike(argument)) {
            let lazy = false;
            for (let parent: ts.Node | undefined = node.parent; parent && parent !== top; parent = parent.parent) {
              if (ts.isCallExpression(parent) && isLazyCall(parent)) lazy = true;
            }
            parsed.dynamicImports.push({ specifier: argument.text, span: spanOf(sourceFile, node), owner, lazy });
          } else parsed.computedImports.push(spanOf(sourceFile, node));
        } else if (ts.isIdentifier(callee) && callee.text === 'require' && ts.isCallExpression(node) && node.arguments.length === 1 && ts.isStringLiteralLike(node.arguments[0])) {
          parsed.fileUses.push({ kind: 'requires', specifier: node.arguments[0].text, span: spanOf(sourceFile, node), owner });
        } else if (ts.isIdentifier(callee) && callee.text === 'URL' && ts.isNewExpression(node) && isModuleUrl(node)) {
          parsed.fileUses.push({ kind: 'asset-urls', specifier: (node.arguments![0] as ts.StringLiteralLike).text, span: spanOf(sourceFile, node), owner });
        } else if (ts.isIdentifier(callee)) {
          if (!isShadowed(node, callee.text, top)) parsed.uses.push({ kind: 'calls', name: callee.text, owner, span: spanOf(sourceFile, callee) });
        } else if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && ts.isIdentifier(callee.name)) {
          if (!isShadowed(node, callee.expression.text, top)) {
            parsed.uses.push({ kind: 'calls', name: callee.expression.text, member: callee.name.text, owner, span: spanOf(sourceFile, callee) });
          }
        }
      } else if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = node.tagName;
        if (ts.isIdentifier(tag) && isCapitalized(tag.text) && !isShadowed(node, tag.text, top)) {
          parsed.uses.push({ kind: 'renders', name: tag.text, owner, span: spanOf(sourceFile, tag) });
        } else if (ts.isPropertyAccessExpression(tag) && ts.isIdentifier(tag.expression) && !isShadowed(node, tag.expression.text, top)) {
          parsed.uses.push({ kind: 'renders', name: tag.expression.text, member: tag.name.text, owner, span: spanOf(sourceFile, tag) });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(root);
  };

  const classify = (name: string, initializer: ts.Expression | undefined): { kind: NodeKind; lazy?: ts.CallExpression } => {
    if (!initializer) return { kind: 'const' };
    const value = unwrap(initializer);
    if (ts.isCallExpression(value) && isLazyCall(value)) return { kind: isCapitalized(name) ? 'component' : 'const', lazy: value };
    if (ts.isClassExpression(value)) return { kind: 'class' };
    if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) {
      return { kind: isCapitalized(name) && containsJsx(value) ? 'component' : 'function' };
    }
    return { kind: 'const' };
  };

  const aliasExports: Array<{ local: string; exported: string }> = [];
  const defaultExpressions: Array<{ symbol: GraphNode }> = [];

  for (const statement of sourceFile.statements) {
    const exported = hasModifier(statement, ts.SyntaxKind.ExportKeyword);
    const isDefault = hasModifier(statement, ts.SyntaxKind.DefaultKeyword);

    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const reference = { specifier: statement.moduleSpecifier.text, span: spanOf(sourceFile, statement) };
      parsed.importDeclarations.push(reference);
      const clause = statement.importClause;
      if (clause?.name) parsed.imports.set(clause.name.text, { ...reference, imported: 'default' });
      if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
        parsed.imports.set(clause.namedBindings.name.text, { ...reference, imported: '*' });
      } else if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const element of clause.namedBindings.elements) {
          parsed.imports.set(element.name.text, { ...reference, imported: (element.propertyName ?? element.name).text });
        }
      }
    } else if (ts.isExportDeclaration(statement)) {
      const specifier = statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier) ? statement.moduleSpecifier.text : undefined;
      if (specifier === undefined) {
        if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
          for (const element of statement.exportClause.elements) {
            aliasExports.push({ local: (element.propertyName ?? element.name).text, exported: element.name.text });
          }
        }
      } else if (!statement.exportClause) {
        parsed.reexports.push({ specifier, span: spanOf(sourceFile, statement), exportName: '*', importedName: '*', typeOnly: statement.isTypeOnly });
      } else if (ts.isNamespaceExport(statement.exportClause)) {
        parsed.reexports.push({ specifier, span: spanOf(sourceFile, statement), exportName: statement.exportClause.name.text, importedName: '*', typeOnly: statement.isTypeOnly });
      } else {
        for (const element of statement.exportClause.elements) {
          parsed.reexports.push({
            specifier,
            span: spanOf(sourceFile, element),
            exportName: element.name.text,
            importedName: (element.propertyName ?? element.name).text,
            typeOnly: statement.isTypeOnly || element.isTypeOnly,
          });
        }
      }
    } else if (ts.isFunctionDeclaration(statement)) {
      const name = statement.name?.text ?? (isDefault ? 'default' : undefined);
      if (!name) continue;
      const kind: NodeKind = isCapitalized(name) && containsJsx(statement) ? 'component' : 'function';
      const symbol = addSymbol(name, kind, statement, exported ? [isDefault ? 'default' : name] : []);
      collectUses(statement, symbol.id, statement);
    } else if (ts.isClassDeclaration(statement)) {
      const name = statement.name?.text ?? (isDefault ? 'default' : undefined);
      if (!name) continue;
      const symbol = addSymbol(name, 'class', statement, exported ? [isDefault ? 'default' : name] : []);
      collectUses(statement, symbol.id, statement);
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name)) {
          collectUses(declaration, parsed.fileNode.id, statement);
          continue;
        }
        const name = declaration.name.text;
        const { kind, lazy } = classify(name, declaration.initializer);
        const symbol = addSymbol(name, kind, declaration, exported ? [name] : []);
        const before = parsed.dynamicImports.length;
        collectUses(declaration, symbol.id, statement);
        if (lazy) {
          const loaded = parsed.dynamicImports.slice(before).find((item) => item.lazy);
          if (loaded) parsed.lazyBindings.set(name, { specifier: loaded.specifier, span: loaded.span });
        }
      }
    } else if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
      const expression = unwrap(statement.expression);
      if (ts.isIdentifier(expression)) aliasExports.push({ local: expression.text, exported: 'default' });
      else {
        const { kind } = classify('Default', expression);
        const symbol = addSymbol('default', kind, statement, ['default']);
        defaultExpressions.push({ symbol });
        collectUses(statement, symbol.id, statement);
      }
    } else if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement) || ts.isEnumDeclaration(statement)) {
      if (exported) parsed.typeExports.add(isDefault ? 'default' : statement.name.text);
    } else {
      collectUses(statement, parsed.fileNode.id, statement);
    }
  }

  for (const { local, exported } of aliasExports) {
    const symbol = bySymbolName.get(local);
    const imported = parsed.imports.get(local);
    if (symbol) exportSymbol(symbol, exported);
    else if (imported) {
      parsed.reexports.push({ specifier: imported.specifier, span: imported.span, exportName: exported, importedName: imported.imported, typeOnly: false });
    } else parsed.typeExports.add(exported);
  }
  return parsed;
}
