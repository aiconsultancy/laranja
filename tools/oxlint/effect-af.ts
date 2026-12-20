// Adapted from AICD Effect AF 1.1.0 (MIT). See tools/oxlint/LICENSE and docs/quality.md.
import { relative } from "node:path";

import { definePlugin, defineRule, type ESTree } from "@oxlint/plugins";

const RUN_METHODS: ReadonlySet<string> = new Set([
  "runPromise",
  "runPromiseExit",
  "runPromiseWith",
  "runPromiseExitWith",
  "runSync",
  "runSyncExit",
  "runSyncWith",
  "runSyncExitWith",
  "runFork",
  "runForkWith",
  "runCallback",
  "runCallbackWith",
]);

const MUTABLE_CONTAINERS: ReadonlySet<string> = new Set([
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
]);

const DEFAULT_NON_SLICE_DIRS: ReadonlySet<string> = new Set([
  "app",
  "config",
  "contracts",
  "lib",
  "shared",
  "ui",
]);

const TEST_FLAG_PATTERN =
  /^(?:allow|enable)[A-Za-z0-9]*(?:For|In|Under)?Test$|(?:ForTest|InTest|TestOnly)$/;
const KEBAB_SEGMENT_PATTERN = /^[a-z][a-z0-9-]*$/;
const CTOR_NAME_PATTERN = /^(?:make|create)[A-Z]/;
const SERVICE_TARGET_PATTERN =
  /(?:^|\/)(?:service(?:\.(?:ts|tsx|mts))?|internal\/.+)$/;

interface EffectImportBindings {
  readonly rootNamespaces: Set<string>;
  readonly effectNamespaces: Set<string>;
  readonly layerNamespaces: Set<string>;
  readonly causeNamespaces: Set<string>;
  readonly contextNamespaces: Set<string>;
  readonly directRunMethods: Map<string, string>;
  readonly directLaunchNames: Set<string>;
  readonly directCatchCause: Set<string>;
  readonly directCatchCauseIf: Set<string>;
  readonly directFailCause: Set<string>;
  readonly directHasInterruptsOnly: Set<string>;
  readonly directContextService: Set<string>;
}

function createEffectBindings(): EffectImportBindings {
  return {
    rootNamespaces: new Set(),
    effectNamespaces: new Set(),
    layerNamespaces: new Set(),
    causeNamespaces: new Set(),
    contextNamespaces: new Set(),
    directRunMethods: new Map(),
    directLaunchNames: new Set(),
    directCatchCause: new Set(),
    directCatchCauseIf: new Set(),
    directFailCause: new Set(),
    directHasInterruptsOnly: new Set(),
    directContextService: new Set(),
  };
}

function importedSpecName(spec: ESTree.ImportSpecifier): string {
  return spec.imported.type === "Identifier"
    ? spec.imported.name
    : String(spec.imported.value);
}

function recordEffectImport(
  node: ESTree.ImportDeclaration,
  bindings: EffectImportBindings,
): void {
  const source = node.source.value;
  if (typeof source !== "string") {
    return;
  }

  for (const spec of node.specifiers) {
    if (spec.type === "ImportNamespaceSpecifier") {
      if (source === "effect") {
        bindings.rootNamespaces.add(spec.local.name);
      } else if (source === "effect/Effect") {
        bindings.effectNamespaces.add(spec.local.name);
      } else if (source === "effect/Layer") {
        bindings.layerNamespaces.add(spec.local.name);
      } else if (source === "effect/Cause") {
        bindings.causeNamespaces.add(spec.local.name);
      } else if (source === "effect/Context") {
        bindings.contextNamespaces.add(spec.local.name);
      }
      continue;
    }

    if (spec.type !== "ImportSpecifier") {
      continue;
    }
    const imported = importedSpecName(spec);
    const local = spec.local.name;

    if (source === "effect") {
      if (imported === "Effect") {
        bindings.effectNamespaces.add(local);
      } else if (imported === "Layer") {
        bindings.layerNamespaces.add(local);
      } else if (imported === "Cause") {
        bindings.causeNamespaces.add(local);
      } else if (imported === "Context") {
        bindings.contextNamespaces.add(local);
      }
    } else if (source === "effect/Effect") {
      if (RUN_METHODS.has(imported)) {
        bindings.directRunMethods.set(local, imported);
      } else if (imported === "catchCause") {
        bindings.directCatchCause.add(local);
      } else if (imported === "catchCauseIf") {
        bindings.directCatchCauseIf.add(local);
      } else if (imported === "failCause") {
        bindings.directFailCause.add(local);
      }
    } else if (source === "effect/Layer" && imported === "launch") {
      bindings.directLaunchNames.add(local);
    } else if (source === "effect/Cause" && imported === "hasInterruptsOnly") {
      bindings.directHasInterruptsOnly.add(local);
    } else if (source === "effect/Context" && imported === "Service") {
      bindings.directContextService.add(local);
    }
  }
}

function unwrapExpression(expr: ESTree.Expression): ESTree.Expression {
  let current = expr;
  while (
    current.type === "TSAsExpression" ||
    current.type === "TSSatisfiesExpression" ||
    current.type === "TSNonNullExpression" ||
    current.type === "ParenthesizedExpression"
  ) {
    current = current.expression;
  }
  return current;
}

function memberPropertyName(node: ESTree.MemberExpression): string | undefined {
  if (!node.computed && node.property.type === "Identifier") {
    return node.property.name;
  }
  if (
    node.computed &&
    node.property.type === "Literal" &&
    typeof node.property.value === "string"
  ) {
    return node.property.value;
  }
  return undefined;
}

function isNamespaceRef(
  expr: ESTree.Expression | ESTree.Super,
  directSet: ReadonlySet<string>,
  rootName: string,
  rootNamespaces: ReadonlySet<string>,
): boolean {
  if (expr.type === "Identifier") {
    return directSet.has(expr.name);
  }
  if (expr.type === "MemberExpression") {
    return (
      expr.object.type === "Identifier" &&
      rootNamespaces.has(expr.object.name) &&
      memberPropertyName(expr) === rootName
    );
  }
  return false;
}

function matchRunOrLaunchRef(
  expr: ESTree.Expression,
  bindings: EffectImportBindings,
): { readonly kind: "run" | "launch"; readonly name: string } | undefined {
  const unwrapped = unwrapExpression(expr);
  if (unwrapped.type === "Identifier") {
    const runName = bindings.directRunMethods.get(unwrapped.name);
    if (runName) {
      return { kind: "run", name: runName };
    }
    if (bindings.directLaunchNames.has(unwrapped.name)) {
      return { kind: "launch", name: "launch" };
    }
    return undefined;
  }
  if (unwrapped.type !== "MemberExpression") {
    return undefined;
  }
  const prop = memberPropertyName(unwrapped);
  if (!prop) {
    return undefined;
  }
  if (
    RUN_METHODS.has(prop) &&
    isNamespaceRef(
      unwrapped.object,
      bindings.effectNamespaces,
      "Effect",
      bindings.rootNamespaces,
    )
  ) {
    return { kind: "run", name: prop };
  }
  if (
    prop === "launch" &&
    isNamespaceRef(
      unwrapped.object,
      bindings.layerNamespaces,
      "Layer",
      bindings.rootNamespaces,
    )
  ) {
    return { kind: "launch", name: "launch" };
  }
  return undefined;
}

// A test may return the promise that executes its assertions. Other async
// work belongs in a block with an explicit await.
function runsTest(
  expr: ESTree.Expression,
  bindings: EffectImportBindings,
): boolean {
  const call = unwrapExpression(expr);
  if (call.type !== "CallExpression" || call.callee.type === "Super")
    return false;
  const last = call.arguments.at(-1);
  const runner =
    call.callee.type === "MemberExpression" &&
    memberPropertyName(call.callee) === "pipe" &&
    last &&
    last.type !== "SpreadElement"
      ? last
      : call.callee;
  return matchRunOrLaunchRef(runner, bindings)?.name === "runPromise";
}

function collectReturnsInStatement(
  stmt: ESTree.Statement,
  out: ESTree.ReturnStatement[],
): void {
  // Descend only into statement bodies owned by this callback. Nested
  // function/class returns belong to another scope.
  const visit = (child: ESTree.Statement) =>
    collectReturnsInStatement(child, out);
  if (stmt.type === "ReturnStatement") {
    out.push(stmt);
  } else if (stmt.type === "BlockStatement") {
    stmt.body.forEach(visit);
  } else if (stmt.type === "IfStatement") {
    visit(stmt.consequent);
    if (stmt.alternate) visit(stmt.alternate);
  } else if (stmt.type === "SwitchStatement") {
    for (const item of stmt.cases) item.consequent.forEach(visit);
  } else if (stmt.type === "TryStatement") {
    visit(stmt.block);
    if (stmt.handler) visit(stmt.handler.body);
    if (stmt.finalizer) visit(stmt.finalizer);
  } else if (
    stmt.type === "ForStatement" ||
    stmt.type === "ForInStatement" ||
    stmt.type === "ForOfStatement" ||
    stmt.type === "WhileStatement" ||
    stmt.type === "DoWhileStatement" ||
    stmt.type === "LabeledStatement" ||
    stmt.type === "WithStatement"
  ) {
    visit(stmt.body);
  }
}

function checkReturnTypeForPromise(
  typeNode: ESTree.TSType,
  report: (node: ESTree.Node) => void,
): void {
  if (
    typeNode.type === "TSTypeReference" &&
    typeNode.typeName.type === "Identifier" &&
    (typeNode.typeName.name === "Promise" ||
      typeNode.typeName.name === "PromiseLike")
  ) {
    report(typeNode);
  } else if (
    typeNode.type === "TSUnionType" ||
    typeNode.type === "TSIntersectionType"
  ) {
    for (const item of typeNode.types) checkReturnTypeForPromise(item, report);
  } else if (typeNode.type === "TSParenthesizedType") {
    checkReturnTypeForPromise(typeNode.typeAnnotation, report);
  }
}

function inspectTypeMembersForPromiseReturns(
  members: readonly ESTree.TSSignature[],
  report: (node: ESTree.Node) => void,
): void {
  for (const member of members) {
    if (member.type === "TSMethodSignature" && member.returnType) {
      checkReturnTypeForPromise(member.returnType.typeAnnotation, report);
    } else if (member.type === "TSPropertySignature" && member.typeAnnotation) {
      const inner = member.typeAnnotation.typeAnnotation;
      if (inner.type === "TSFunctionType" && inner.returnType) {
        checkReturnTypeForPromise(inner.returnType.typeAnnotation, report);
      } else {
        checkReturnTypeForPromise(inner, report);
      }
    }
  }
}

function isHasInterruptsOnlyCall(
  expr: ESTree.Expression,
  paramName: string,
  bindings: EffectImportBindings,
): boolean {
  const unwrapped = unwrapExpression(expr);
  if (unwrapped.type !== "CallExpression" || unwrapped.arguments.length !== 1) {
    return false;
  }
  const arg = unwrapped.arguments[0];
  if (arg?.type !== "Identifier" || arg.name !== paramName) {
    return false;
  }
  if (unwrapped.callee.type === "Identifier") {
    return bindings.directHasInterruptsOnly.has(unwrapped.callee.name);
  }
  return (
    unwrapped.callee.type === "MemberExpression" &&
    memberPropertyName(unwrapped.callee) === "hasInterruptsOnly" &&
    isNamespaceRef(
      unwrapped.callee.object,
      bindings.causeNamespaces,
      "Cause",
      bindings.rootNamespaces,
    )
  );
}

function isFailCauseCall(
  expr: ESTree.Expression,
  paramName: string,
  bindings: EffectImportBindings,
): boolean {
  const unwrapped = unwrapExpression(expr);
  if (unwrapped.type !== "CallExpression" || unwrapped.arguments.length !== 1) {
    return false;
  }
  const arg = unwrapped.arguments[0];
  if (arg?.type !== "Identifier" || arg.name !== paramName) {
    return false;
  }
  if (unwrapped.callee.type === "Identifier") {
    return bindings.directFailCause.has(unwrapped.callee.name);
  }
  return (
    unwrapped.callee.type === "MemberExpression" &&
    memberPropertyName(unwrapped.callee) === "failCause" &&
    isNamespaceRef(
      unwrapped.callee.object,
      bindings.effectNamespaces,
      "Effect",
      bindings.rootNamespaces,
    )
  );
}

function branchReturnsFailCause(
  stmt: ESTree.Statement,
  paramName: string,
  bindings: EffectImportBindings,
): boolean {
  if (stmt.type === "ReturnStatement") {
    return (
      stmt.argument !== null &&
      isFailCauseCall(stmt.argument, paramName, bindings)
    );
  }
  if (stmt.type === "BlockStatement" && stmt.body.length > 0) {
    const first = stmt.body[0];
    return (
      first !== undefined && branchReturnsFailCause(first, paramName, bindings)
    );
  }
  return false;
}

function handlerPreservesInterrupts(
  handler: ESTree.ArrowFunctionExpression | ESTree.Function,
  bindings: EffectImportBindings,
): boolean {
  const firstParam = handler.params[0];
  if (firstParam?.type !== "Identifier") {
    return false;
  }
  const paramName = firstParam.name;

  const body = handler.body;
  if (!body) {
    return false;
  }
  if (body.type !== "BlockStatement") {
    const expr = unwrapExpression(body);
    if (expr.type !== "ConditionalExpression") {
      return false;
    }
    if (isHasInterruptsOnlyCall(expr.test, paramName, bindings)) {
      return isFailCauseCall(expr.consequent, paramName, bindings);
    }
    if (
      expr.test.type === "UnaryExpression" &&
      expr.test.operator === "!" &&
      isHasInterruptsOnlyCall(expr.test.argument, paramName, bindings)
    ) {
      return isFailCauseCall(expr.alternate, paramName, bindings);
    }
    return false;
  }

  const firstStmt = body.body[0];
  if (!firstStmt) {
    return false;
  }
  if (firstStmt.type === "IfStatement") {
    if (isHasInterruptsOnlyCall(firstStmt.test, paramName, bindings)) {
      return branchReturnsFailCause(firstStmt.consequent, paramName, bindings);
    }
    if (
      firstStmt.test.type === "UnaryExpression" &&
      firstStmt.test.operator === "!" &&
      isHasInterruptsOnlyCall(firstStmt.test.argument, paramName, bindings) &&
      firstStmt.alternate !== null
    ) {
      return branchReturnsFailCause(firstStmt.alternate, paramName, bindings);
    }
    return false;
  }
  if (firstStmt.type === "ReturnStatement" && firstStmt.argument !== null) {
    const expr = unwrapExpression(firstStmt.argument);
    if (expr.type === "ConditionalExpression") {
      if (isHasInterruptsOnlyCall(expr.test, paramName, bindings)) {
        return isFailCauseCall(expr.consequent, paramName, bindings);
      }
      if (
        expr.test.type === "UnaryExpression" &&
        expr.test.operator === "!" &&
        isHasInterruptsOnlyCall(expr.test.argument, paramName, bindings)
      ) {
        return isFailCauseCall(expr.alternate, paramName, bindings);
      }
    }
  }
  return false;
}

function getContextServiceOuterCall(
  superClass: ESTree.Expression | null | undefined,
  bindings: EffectImportBindings,
): ESTree.CallExpression | undefined {
  if (superClass?.type !== "CallExpression") {
    return undefined;
  }
  const inner = superClass.callee;
  if (inner.type !== "CallExpression") {
    return undefined;
  }
  const target = inner.callee;
  if (
    target.type === "Identifier" &&
    bindings.directContextService.has(target.name)
  ) {
    return superClass;
  }
  if (
    target.type === "MemberExpression" &&
    memberPropertyName(target) === "Service" &&
    isNamespaceRef(
      target.object,
      bindings.contextNamespaces,
      "Context",
      bindings.rootNamespaces,
    )
  ) {
    return superClass;
  }
  return undefined;
}

function readObjectOption(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  return Object.fromEntries(Object.entries(value));
}

function readStringOption(
  opts: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = opts[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readBooleanOption(
  opts: Record<string, unknown>,
  key: string,
  fallback: boolean,
): boolean {
  const value = opts[key];
  return typeof value === "boolean" ? value : fallback;
}

function readStringArrayOption(
  opts: Record<string, unknown>,
  key: string,
): readonly string[] | undefined {
  const value = opts[key];
  if (!Array.isArray(value)) {
    return undefined;
  }
  const strings: string[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      strings.push(item);
    }
  }
  return strings;
}

const noModuleMutableState = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow module-scope let/var and mutable Map/Set singletons; hold state in a Layer-owned Ref.",
    },
  },
  create(context) {
    function inspectDeclaration(decl: ESTree.VariableDeclaration): void {
      if (decl.kind === "let" || decl.kind === "var") {
        context.report({
          node: decl,
          message:
            "Module-scope mutable state outlives Scopes and tests; hold state in a Layer-owned Ref.",
        });
        return;
      }
      for (const item of decl.declarations) {
        if (!item.init) {
          continue;
        }
        const init = unwrapExpression(item.init);
        if (
          init.type === "NewExpression" &&
          init.callee.type === "Identifier" &&
          MUTABLE_CONTAINERS.has(init.callee.name)
        ) {
          context.report({
            node: item,
            message: `Module-scope \`new ${init.callee.name}()\` is shared mutable state; own it in a Layer with Ref.`,
          });
        }
      }
    }

    return {
      Program(node) {
        for (const stmt of node.body) {
          if (stmt.type === "VariableDeclaration") {
            inspectDeclaration(stmt);
          } else if (
            stmt.type === "ExportNamedDeclaration" &&
            stmt.declaration?.type === "VariableDeclaration"
          ) {
            inspectDeclaration(stmt.declaration);
          }
        }
      },
    };
  },
});

const noRunEffectOutsideEntrypoint = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Restrict Effect.run* and Layer.launch to declared entrypoints/hostBridges and tests.",
    },
  },
  create(context) {
    const bindings = createEffectBindings();

    function reportMatch(
      target: ESTree.Node,
      matched: { readonly kind: "run" | "launch"; readonly name: string },
    ): void {
      if (matched.kind === "run") {
        context.report({
          node: target,
          message: `Call \`Effect.${matched.name}\` only in declared hostBridges (e.g. src/main.ts) or tests.`,
        });
      } else {
        context.report({
          node: target,
          message:
            "Call `Layer.launch` only in declared hostBridges (e.g. src/main.ts).",
        });
      }
    }

    return {
      ImportDeclaration(node) {
        recordEffectImport(node, bindings);
      },
      CallExpression(node) {
        if (node.callee.type !== "Super") {
          const direct = matchRunOrLaunchRef(node.callee, bindings);
          if (direct) {
            reportMatch(node, direct);
            return;
          }
        }

        const isPipeCall =
          (node.callee.type === "MemberExpression" &&
            memberPropertyName(node.callee) === "pipe") ||
          (node.callee.type === "Identifier" && node.callee.name === "pipe");
        if (!isPipeCall) {
          return;
        }
        for (const arg of node.arguments) {
          if (arg.type === "SpreadElement") {
            continue;
          }
          const matched = matchRunOrLaunchRef(arg, bindings);
          if (matched) {
            reportMatch(arg, matched);
          }
        }
      },
    };
  },
});

const noBunTestModuleMock = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow bun:test mock.module; swap dependencies via fresh Layers instead.",
    },
  },
  create(context) {
    const mockBindings = new Set<string>();
    const nsBindings = new Set<string>();

    return {
      ImportDeclaration(node) {
        if (node.source.value !== "bun:test") {
          return;
        }
        for (const spec of node.specifiers) {
          if (
            spec.type === "ImportSpecifier" &&
            importedSpecName(spec) === "mock"
          ) {
            mockBindings.add(spec.local.name);
          } else if (spec.type === "ImportNamespaceSpecifier") {
            nsBindings.add(spec.local.name);
          }
        }
      },
      CallExpression(node) {
        if (
          node.callee.type !== "MemberExpression" ||
          memberPropertyName(node.callee) !== "module"
        ) {
          return;
        }
        const obj = node.callee.object;
        const directMock =
          obj.type === "Identifier" && mockBindings.has(obj.name);
        const nsMock =
          obj.type === "MemberExpression" &&
          memberPropertyName(obj) === "mock" &&
          obj.object.type === "Identifier" &&
          nsBindings.has(obj.object.name);

        if (directMock || nsMock) {
          context.report({
            node,
            message:
              "Do not use `mock.module`; provide a fresh Layer (`Service.layerTest`, `Layer.succeed`, or `Layer.mock`) per test.",
          });
        }
      },
    };
  },
});

const testReturnsPromise = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Reject bun:test callbacks that return a raw Effect without Effect.runPromise.",
    },
  },
  create(context) {
    const testBindings = new Set<string>();
    const bunTestNamespaces = new Set<string>();
    const bindings = createEffectBindings();

    function isTestCallee(callee: ESTree.Expression | ESTree.Super): boolean {
      if (callee.type === "Identifier") {
        return testBindings.has(callee.name);
      }
      // Follow conditional and parameterised calls such as test.if(x).each(rows).
      if (callee.type === "CallExpression") return isTestCallee(callee.callee);
      if (callee.type !== "MemberExpression") return false;
      const name = memberPropertyName(callee);
      if (
        callee.object.type === "Identifier" &&
        bunTestNamespaces.has(callee.object.name)
      ) {
        return name === "test" || name === "it";
      }
      return isTestCallee(callee.object);
    }

    return {
      ImportDeclaration(node) {
        recordEffectImport(node, bindings);
        if (node.source.value !== "bun:test") {
          return;
        }
        for (const spec of node.specifiers) {
          if (spec.type === "ImportNamespaceSpecifier") {
            bunTestNamespaces.add(spec.local.name);
          } else if (spec.type === "ImportSpecifier") {
            const imported = importedSpecName(spec);
            if (imported === "test" || imported === "it") {
              testBindings.add(spec.local.name);
            }
          }
        }
      },
      CallExpression(node) {
        if (testBindings.size === 0 && bunTestNamespaces.size === 0) {
          return;
        }
        if (node.arguments.length < 2 || !isTestCallee(node.callee)) {
          return;
        }
        const callback = node.arguments.find(
          (arg): arg is ESTree.ArrowFunctionExpression | ESTree.Function =>
            arg.type === "ArrowFunctionExpression" ||
            arg.type === "FunctionExpression",
        );
        if (!callback) {
          context.report({
            node,
            message:
              "Use an inline test callback so its return value can be checked.",
          });
          return;
        }
        const body = callback.body;
        if (!body) {
          return;
        }
        if (body.type !== "BlockStatement") {
          if (!runsTest(body, bindings)) {
            context.report({
              node: body,
              message:
                "Await assertions in an async test block or run the Effect with `Effect.runPromise(...)`.",
            });
          }
          return;
        }
        const returns: ESTree.ReturnStatement[] = [];
        collectReturnsInStatement(body, returns);
        for (const stmt of returns) {
          if (stmt.argument !== null && !runsTest(stmt.argument, bindings)) {
            context.report({
              node: stmt,
              message:
                "Await assertions in an async test block or run the Effect with `Effect.runPromise(...)`.",
            });
          }
        }
      },
    };
  },
});

const noPromiseInServiceContract = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow Promise/PromiseLike return types in Context.Service shapes and exported service/contract declarations.",
    },
  },
  create(context) {
    const bindings = createEffectBindings();
    const rel = relative(context.cwd, context.filename).replaceAll("\\", "/");
    const isContractFile =
      /(?:^|\/)src\/[^/]+\/service\.ts$/.test(rel) ||
      /(?:^|\/)src\/contracts\//.test(rel);

    function reportPromise(node: ESTree.Node): void {
      context.report({
        node,
        message:
          "Service contracts must return `Effect.Effect<A, E>`, never `Promise<A>`.",
      });
    }

    function inspectTypeNode(typeNode: ESTree.TSType): void {
      if (typeNode.type === "TSTypeLiteral") {
        inspectTypeMembersForPromiseReturns(typeNode.members, reportPromise);
      } else if (typeNode.type === "TSIntersectionType") {
        for (const part of typeNode.types) {
          inspectTypeNode(part);
        }
      } else if (typeNode.type === "TSFunctionType" && typeNode.returnType) {
        checkReturnTypeForPromise(
          typeNode.returnType.typeAnnotation,
          reportPromise,
        );
      } else {
        checkReturnTypeForPromise(typeNode, reportPromise);
      }
    }

    return {
      ImportDeclaration(node) {
        recordEffectImport(node, bindings);
      },
      ClassDeclaration(node) {
        const outer = getContextServiceOuterCall(node.superClass, bindings);
        if (outer?.callee.type !== "CallExpression") {
          return;
        }
        const params = outer.callee.typeArguments?.params;
        const shapeType = params?.[1];
        if (shapeType) {
          inspectTypeNode(shapeType);
        }
      },
      ExportNamedDeclaration(node) {
        if (!isContractFile || !node.declaration) {
          return;
        }
        if (node.declaration.type === "TSInterfaceDeclaration") {
          inspectTypeMembersForPromiseReturns(
            node.declaration.body.body,
            reportPromise,
          );
        } else if (node.declaration.type === "TSTypeAliasDeclaration") {
          inspectTypeNode(node.declaration.typeAnnotation);
        }
      },
    };
  },
});

const noServiceConstructorImports = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow importing make<Capability> / create<Capability> constructors from service or internal modules.",
    },
  },
  create(context) {
    function isLocalServiceTarget(source: string): boolean {
      const isLocal =
        source.startsWith("./") ||
        source.startsWith("../") ||
        source.startsWith("@/") ||
        source.startsWith("~/") ||
        source.startsWith("#");
      return isLocal && SERVICE_TARGET_PATTERN.test(source);
    }

    const serviceNamespaces = new Set<string>();

    return {
      ImportDeclaration(node) {
        const source = node.source.value;
        if (typeof source !== "string" || !isLocalServiceTarget(source)) {
          return;
        }
        for (const spec of node.specifiers) {
          if (spec.type === "ImportSpecifier") {
            const imported = importedSpecName(spec);
            if (CTOR_NAME_PATTERN.test(imported)) {
              context.report({
                node: spec,
                message: `Do not import service constructor \`${imported}\`; import the owning Layer and \`yield* Service\`.`,
              });
            }
          } else if (spec.type === "ImportDefaultSpecifier") {
            if (CTOR_NAME_PATTERN.test(spec.local.name)) {
              context.report({
                node: spec,
                message: `Do not import service constructor \`${spec.local.name}\`; import the owning Layer and \`yield* Service\`.`,
              });
            }
          } else if (spec.type === "ImportNamespaceSpecifier") {
            serviceNamespaces.add(spec.local.name);
          }
        }
      },
      ExportNamedDeclaration(node) {
        const source = node.source?.value;
        if (typeof source !== "string" || !isLocalServiceTarget(source)) {
          return;
        }
        for (const spec of node.specifiers) {
          const localName =
            spec.local.type === "Identifier"
              ? spec.local.name
              : String(spec.local.value);
          if (CTOR_NAME_PATTERN.test(localName)) {
            context.report({
              node: spec,
              message: `Do not re-export service constructor \`${localName}\`; expose the Service and static Layer instead.`,
            });
          }
        }
      },
      MemberExpression(node) {
        if (
          node.object.type === "Identifier" &&
          serviceNamespaces.has(node.object.name)
        ) {
          const prop = memberPropertyName(node);
          if (prop && CTOR_NAME_PATTERN.test(prop)) {
            context.report({
              node,
              message: `Do not access service constructor \`${node.object.name}.${prop}\`; import the owning Layer and \`yield* Service\`.`,
            });
          }
        }
      },
    };
  },
});

const requireContextKey = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Enforce exact path-shaped `<app>/<slice>/<ClassName>` keys on Context.Service declarations.",
    },
    schema: [
      {
        type: "object",
        properties: {
          app: { type: "string", minLength: 1 },
          sliceFromPath: { type: "boolean" },
        },
        required: ["app"],
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const opts = readObjectOption(context.options[0]);
    const configuredApp = readStringOption(opts, "app");
    const sliceFromPath = readBooleanOption(opts, "sliceFromPath", true);
    const bindings = createEffectBindings();

    return {
      ImportDeclaration(node) {
        recordEffectImport(node, bindings);
      },
      ClassDeclaration(node) {
        const className = node.id?.name;
        if (!className) {
          return;
        }
        const outer = getContextServiceOuterCall(node.superClass, bindings);
        if (!outer) {
          return;
        }
        const keyNode = outer.arguments[0];
        const key =
          keyNode?.type === "Literal" && typeof keyNode.value === "string"
            ? keyNode.value
            : undefined;
        if (!key) {
          context.report({
            node: keyNode ?? outer,
            message: `Context.Service key must be a string literal "${configuredApp ?? "<app>"}/<slice>/${className}".`,
          });
          return;
        }

        const rel = relative(context.cwd, context.filename).replaceAll(
          "\\",
          "/",
        );
        const pathMatch = /(?:^|\/)src\/([^/]+)\//.exec(rel);
        const expectedSlice = sliceFromPath ? pathMatch?.[1] : undefined;

        const parts = key.split("/");
        const actualApp = parts[0];
        const actualSlice = parts[1];
        const actualClass = parts[2];

        const appMatches =
          configuredApp !== undefined
            ? actualApp === configuredApp
            : actualApp !== undefined && KEBAB_SEGMENT_PATTERN.test(actualApp);
        const sliceMatches =
          expectedSlice !== undefined
            ? actualSlice === expectedSlice
            : actualSlice !== undefined &&
              KEBAB_SEGMENT_PATTERN.test(actualSlice);
        const classMatches = actualClass === className;

        if (
          parts.length !== 3 ||
          !appMatches ||
          !sliceMatches ||
          !classMatches
        ) {
          const expected = `${configuredApp ?? "<app>"}/${expectedSlice ?? "<slice>"}/${className}`;
          context.report({
            node: keyNode ?? outer,
            message: `Context.Service key "${key}" must equal "${expected}".`,
          });
        }
      },
    };
  },
});

const sliceFilePlacement = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Keep domain slice roots restricted to index.ts, service.ts, errors.ts, and schemas.ts; place all other slice modules under internal/.",
    },
    schema: [
      {
        type: "object",
        properties: {
          slices: { type: "array", items: { type: "string" } },
          allowedRootFiles: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const opts = readObjectOption(context.options[0]);
    const allowed = new Set(
      readStringArrayOption(opts, "allowedRootFiles") ?? [
        "index.ts",
        "service.ts",
        "errors.ts",
        "schemas.ts",
      ],
    );
    const configuredSlices = readStringArrayOption(opts, "slices");
    const sliceSet = configuredSlices ? new Set(configuredSlices) : undefined;

    return {
      Program(node) {
        const rel = relative(context.cwd, context.filename).replaceAll(
          "\\",
          "/",
        );
        const match = /^src\/([^/]+)\/(.+)$/.exec(rel);
        if (!match) {
          return;
        }
        const dir = match[1];
        const rest = match[2];
        if (!dir || !rest) {
          return;
        }
        const isSlice = sliceSet
          ? sliceSet.has(dir)
          : !DEFAULT_NON_SLICE_DIRS.has(dir);
        if (!isSlice) {
          return;
        }

        const segments = rest.split("/");
        if (segments.length === 1) {
          if (!allowed.has(rest)) {
            context.report({
              node,
              message: `Unexpected slice root file "${rel}". Allowed root files: ${[...allowed].join(", ")}. Move private modules under src/${dir}/internal/.`,
            });
          }
          return;
        }

        if (segments[0] !== "internal") {
          context.report({
            node,
            message: `Unexpected slice subdirectory in "${rel}". Non-root domain modules must live under src/${dir}/internal/.`,
          });
        }
      },
    };
  },
});

const catchCauseGuard = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require Effect.catchCause handlers to preserve fiber interruption via Cause.hasInterruptsOnly + Effect.failCause (or prefer Effect.catchCauseIf).",
    },
  },
  create(context) {
    const bindings = createEffectBindings();

    function matches(
      callee: ESTree.Expression | ESTree.Super,
      name: "catchCause" | "catchCauseIf",
    ): boolean {
      if (callee.type === "Identifier") {
        return (
          name === "catchCause"
            ? bindings.directCatchCause
            : bindings.directCatchCauseIf
        ).has(callee.name);
      }
      return (
        callee.type === "MemberExpression" &&
        memberPropertyName(callee) === name &&
        isNamespaceRef(
          callee.object,
          bindings.effectNamespaces,
          "Effect",
          bindings.rootNamespaces,
        )
      );
    }

    return {
      ImportDeclaration(node) {
        recordEffectImport(node, bindings);
      },
      CallExpression(node) {
        if (matches(node.callee, "catchCauseIf")) {
          // Both data-first and pipeable forms end with the predicate and handler.
          const predicate = node.arguments.at(-2);
          if (
            predicate?.type === "ArrowFunctionExpression" &&
            predicate.params[0]?.type === "Identifier" &&
            predicate.body.type === "UnaryExpression" &&
            predicate.body.operator === "!" &&
            isHasInterruptsOnlyCall(
              predicate.body.argument,
              predicate.params[0].name,
              bindings,
            )
          )
            return;
          context.report({
            node,
            message:
              "Use (cause) => !Cause.hasInterruptsOnly(cause) at the outer fault boundary.",
          });
          return;
        }
        if (!matches(node.callee, "catchCause")) {
          return;
        }
        const handler = node.arguments.find(
          (arg): arg is ESTree.ArrowFunctionExpression | ESTree.Function =>
            arg.type === "ArrowFunctionExpression" ||
            arg.type === "FunctionExpression",
        );
        if (!handler) {
          context.report({
            node,
            message:
              "Prefer `Effect.catchCauseIf((cause) => !Cause.hasInterruptsOnly(cause), ...)` instead of passing an opaque handler to `Effect.catchCause`.",
          });
          return;
        }
        if (!handlerPreservesInterrupts(handler, bindings)) {
          context.report({
            node,
            message:
              "Effect.catchCause must re-fail interrupt-only causes (`if (Cause.hasInterruptsOnly(cause)) { return Effect.failCause(cause); }`) or use `Effect.catchCauseIf((cause) => !Cause.hasInterruptsOnly(cause), ...)`.",
          });
        }
      },
    };
  },
});

const noTestOnlyFlag = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow test-only boolean flags (allow*ForTest, *TestOnly) in production modules.",
    },
  },
  create(context) {
    function checkId(node: ESTree.Node | null | undefined): void {
      if (node?.type === "Identifier" && TEST_FLAG_PATTERN.test(node.name)) {
        context.report({
          node,
          message: `Do not add test-only flag \`${node.name}\` to production code; inject a test Layer instead.`,
        });
      }
    }

    function checkParams(
      node: ESTree.Function | ESTree.ArrowFunctionExpression,
    ): void {
      for (const param of node.params) {
        if (param.type === "Identifier") {
          checkId(param);
        } else if (param.type === "AssignmentPattern") {
          checkId(param.left);
        }
      }
    }

    return {
      VariableDeclarator(node) {
        checkId(node.id);
      },
      FunctionDeclaration(node) {
        checkId(node.id);
        checkParams(node);
      },
      FunctionExpression: checkParams,
      ArrowFunctionExpression: checkParams,
      TSPropertySignature(node) {
        checkId(node.key);
      },
    };
  },
});

const domainName =
  /(?:Id|Digest|Fingerprint|Revision|Generation|TimestampMillis|GitSha|ServiceRoot|GitRef|RepositoryPath|EntryIdentity|UnmatchedCount|TargetUid|PullNumber)$|^(?:id|team|check|owner|installation|head|namespace|expires|requestedAt|at|approver|now|fallback|org|project|environment|operation|digest|entryIdentity|unmatched|generation|attempt|actor|requester|approver|repository|fingerprint|incident|revision|uid|commit|release)$/;
function containsPrimitive(value: ESTree.TSType | undefined): boolean {
  if (!value) return false;
  if (value.type === "TSUnionType") return value.types.some(containsPrimitive);
  if (value.type === "TSArrayType") return containsPrimitive(value.elementType);
  if (
    value.type === "TSParenthesizedType" ||
    (value.type === "TSTypeOperator" && value.operator === "readonly")
  )
    return containsPrimitive(value.typeAnnotation);
  if (
    value.type === "TSTypeReference" &&
    value.typeName.type === "Identifier" &&
    ["Array", "ReadonlyArray"].includes(value.typeName.name)
  )
    return containsPrimitive(value.typeArguments?.params[0]);
  return (
    value.type === "TSStringKeyword" ||
    value.type === "TSNumberKeyword" ||
    value.type === "TSBooleanKeyword"
  );
}
const noPrimitiveDomain = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Preserve domain types in source contracts." },
  },
  create(context) {
    function check(
      node: ESTree.Node,
      name: string,
      value: ESTree.TSType | undefined,
    ) {
      if (domainName.test(name) && containsPrimitive(value)) {
        context.report({
          node,
          message: "Use a validated domain type for " + name + ".",
        });
      }
    }
    function field(
      node: ESTree.TSPropertySignature | ESTree.PropertyDefinition,
    ) {
      const { key, computed } = node;
      if (
        !computed &&
        (key.type === "Identifier" || key.type === "PrivateIdentifier")
      )
        check(node, key.name, node.typeAnnotation?.typeAnnotation);
      if (key.type === "Literal" && typeof key.value === "string")
        check(node, key.value, node.typeAnnotation?.typeAnnotation);
      if (key.type === "TemplateLiteral" && key.expressions.length === 0) {
        const name = key.quasis[0]?.value.cooked;
        if (typeof name === "string")
          check(node, name, node.typeAnnotation?.typeAnnotation);
      }
    }
    function parameters(
      node:
        | ESTree.Function
        | ESTree.ArrowFunctionExpression
        | ESTree.TSFunctionType
        | ESTree.TSMethodSignature
        | ESTree.TSCallSignatureDeclaration
        | ESTree.TSConstructSignatureDeclaration
        | ESTree.TSConstructorType,
    ) {
      for (const param of node.params) {
        const pattern =
          param.type === "TSParameterProperty" ? param.parameter : param;
        if (
          pattern.type === "RestElement" &&
          pattern.argument.type === "Identifier"
        )
          check(
            pattern,
            pattern.argument.name,
            pattern.typeAnnotation?.typeAnnotation,
          );
        const id =
          pattern.type === "AssignmentPattern" ? pattern.left : pattern;
        if (id.type === "Identifier")
          check(id, id.name, id.typeAnnotation?.typeAnnotation);
      }
    }
    return {
      TSDeclareFunction: parameters,
      TSConstructorType: parameters,
      TSEmptyBodyFunctionExpression: parameters,
      TSAbstractPropertyDefinition: field,
      TSFunctionType: parameters,
      TSMethodSignature: parameters,
      TSCallSignatureDeclaration: parameters,
      TSConstructSignatureDeclaration: parameters,
      FunctionDeclaration: parameters,
      FunctionExpression: parameters,
      ArrowFunctionExpression: parameters,
      TSPropertySignature: field,
      PropertyDefinition: field,
      TSTypeAliasDeclaration(node) {
        check(node, node.id.name, node.typeAnnotation);
      },
    };
  },
});

export default definePlugin({
  meta: { name: "effect-af" },
  rules: {
    "no-primitive-domain": noPrimitiveDomain,
    "no-module-mutable-state": noModuleMutableState,
    "no-run-effect-outside-entrypoint": noRunEffectOutsideEntrypoint,
    "no-bun-test-module-mock": noBunTestModuleMock,
    "test-returns-promise": testReturnsPromise,
    "no-promise-in-service-contract": noPromiseInServiceContract,
    "no-service-constructor-imports": noServiceConstructorImports,
    "require-context-key": requireContextKey,
    "slice-file-placement": sliceFilePlacement,
    "catch-cause-guard": catchCauseGuard,
    "no-test-only-flag": noTestOnlyFlag,
  },
});
