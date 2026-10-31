import type {
  CstParameter,
  CstPort,
  CstPortDirection,
  CstPositionedText,
  CstSourceLocation,
  CstSourceSpan,
} from "./VeribleCst";
import { canonicalPath } from "./PathUtils";
import type {
  ParsedDesignFile,
  ProjectDiagnostic,
  StaticDeclaration,
  StaticInstance,
} from "./ProjectTypes";
import {
  parseVhdlSource,
  type VhdlSourceArchitecture,
  type VhdlSourceInstance,
  type VhdlSourceLocation,
  type VhdlSourceModel,
  type VhdlSourceSpan,
} from "./VhdlSource";

function location(
  source: string,
  position: VhdlSourceLocation,
): CstSourceLocation {
  return {
    offset: position.offset,
    byteOffset: Buffer.byteLength(source.slice(0, position.offset), "utf8"),
    line: position.line,
    column: position.column,
  };
}

function span(source: string, value: VhdlSourceSpan): CstSourceSpan {
  return {
    start: location(source, value.start),
    end: location(source, value.end),
  };
}

function findNameOffset(
  source: string,
  declaration: VhdlSourceSpan,
  name: string,
): VhdlSourceLocation {
  const raw = source.slice(declaration.start.offset, declaration.end.offset);
  const lowerRaw = raw.toLowerCase();
  const lowerName = name.toLowerCase();
  let cursor = 0;
  while (cursor < raw.length) {
    const comment = raw.indexOf("--", cursor);
    const block = raw.indexOf("/*", cursor);
    const string = raw.indexOf("\"", cursor);
    const nextSpecial = [comment, block, string]
      .filter((value) => value >= 0)
      .sort((left, right) => left - right)[0];
    const searchEnd = nextSpecial ?? raw.length;
    const found = lowerRaw.indexOf(lowerName, cursor);
    if (found >= 0 && found < searchEnd) {
      const before = raw[found - 1];
      const after = raw[found + name.length];
      if ((before === undefined || !/[\p{L}\p{N}_\\]/u.test(before))
        && (after === undefined || !/[\p{L}\p{N}_\\]/u.test(after))) {
        const absolute = declaration.start.offset + found;
        const beforeOffset = source.slice(0, absolute);
        const line = beforeOffset.split(/\r\n|\r|\n/).length - 1;
        const lineFeed = Math.max(beforeOffset.lastIndexOf("\n"), beforeOffset.lastIndexOf("\r"));
        return { offset: absolute, line, column: absolute - lineFeed - 1 };
      }
    }
    if (nextSpecial === undefined) break;
    cursor = nextSpecial + 1;
    if (nextSpecial === comment) {
      const end = raw.indexOf("\n", cursor);
      cursor = end < 0 ? raw.length : end + 1;
    } else if (nextSpecial === block) {
      const end = raw.indexOf("*/", cursor + 1);
      cursor = end < 0 ? raw.length : end + 2;
    } else {
      cursor += 1;
      while (cursor < raw.length) {
        if (raw[cursor] === "\"" && raw[cursor + 1] === "\"") {
          cursor += 2;
        } else if (raw[cursor] === "\"") {
          cursor += 1;
          break;
        } else {
          cursor += 1;
        }
      }
    }
  }
  return declaration.start;
}

function nameSpan(
  source: string,
  declaration: VhdlSourceSpan,
  name: string,
): CstSourceSpan {
  const start = findNameOffset(source, declaration, name);
  const endOffset = start.offset + name.length;
  const before = source.slice(0, endOffset);
  const line = before.split(/\r\n|\r|\n/).length - 1;
  const lineFeed = Math.max(before.lastIndexOf("\n"), before.lastIndexOf("\r"));
  return {
    start: {
      offset: start.offset,
      byteOffset: Buffer.byteLength(source.slice(0, start.offset), "utf8"),
      line,
      column: start.column,
    },
    end: {
      offset: endOffset,
      byteOffset: Buffer.byteLength(source.slice(0, endOffset), "utf8"),
      line,
      column: endOffset - lineFeed - 1,
    },
  };
}

function valueSpan(
  source: string,
  declaration: VhdlSourceSpan,
  text: string,
  from = declaration.start.offset,
): CstPositionedText | undefined {
  if (!text) return undefined;
  const offset = source.indexOf(text, from);
  if (offset < 0 || offset + text.length > declaration.end.offset) return undefined;
  const before = source.slice(0, offset);
  const line = before.split(/\r\n|\r|\n/).length - 1;
  const lineFeed = Math.max(before.lastIndexOf("\n"), before.lastIndexOf("\r"));
  const endOffset = offset + text.length;
  const endBefore = source.slice(0, endOffset);
  const endLineFeed = Math.max(endBefore.lastIndexOf("\n"), endBefore.lastIndexOf("\r"));
  return {
    text,
    start: {
      offset,
      byteOffset: Buffer.byteLength(before, "utf8"),
      line,
      column: offset - lineFeed - 1,
    },
    end: {
      offset: endOffset,
      byteOffset: Buffer.byteLength(endBefore, "utf8"),
      line,
      column: endOffset - endLineFeed - 1,
    },
  };
}

function portDirection(
  direction: "in" | "out" | "inout" | "buffer" | "linkage",
): CstPortDirection | undefined {
  if (direction === "in") return "input";
  if (direction === "out") return "output";
  if (direction === "inout") return "inout";
  return undefined;
}

function vhdlPorts(
  source: string,
  model: VhdlSourceModel,
): readonly CstPort[] {
  return model.entities.flatMap((entity) =>
    entity.ports.map((port): CstPort => {
      const declarationSpan = span(source, port.span);
      const declared = source.slice(declarationSpan.start.offset, declarationSpan.end.offset);
      return {
        name: port.name,
        nameSpan: nameSpan(source, port.span, port.name),
        direction: portDirection(port.direction),
        netType: undefined,
        typeText: port.typeText,
        packedDimensions: [],
        unpackedDimensions: [],
        defaultValue: port.defaultValue
          ? valueSpan(source, port.span, port.defaultValue, declarationSpan.start.offset + declared.indexOf(port.defaultValue))
          : undefined,
        declarationText: declared,
        declarationSpan,
        inherited: false,
      };
    }));
}

function vhdlParameters(
  source: string,
  model: VhdlSourceModel,
): readonly CstParameter[] {
  return model.entities.flatMap((entity) =>
    entity.generics.map((generic): CstParameter => {
      const declarationSpan = span(source, generic.span);
      return {
        name: generic.name,
        nameSpan: nameSpan(source, generic.span, generic.name),
        kind: "parameter",
        typeText: generic.typeText,
        packedDimensions: [],
        unpackedDimensions: [],
        defaultValue: generic.defaultValue
          ? valueSpan(source, generic.span, generic.defaultValue)
          : undefined,
        declarationText: source.slice(declarationSpan.start.offset, declarationSpan.end.offset),
        declarationSpan,
      };
    }));
}

function instanceFromVhdl(
  source: string,
  filePath: string,
  instance: VhdlSourceInstance,
): StaticInstance {
  const declarationSpan = span(source, instance.span);
  const typeName = instance.typeName;
  const typeSpan = valueSpan(source, instance.span, instance.typeName)
    ?? nameSpan(source, instance.span, instance.typeName);
  return {
    name: instance.name,
    typeName,
    library: instance.library,
    architecture: instance.architecture,
    filePath,
    declarationSpan,
    nameSpan: nameSpan(source, instance.span, instance.name),
    typeSpan,
    parameterBindings: [],
    connections: [],
    elaboration: instance.conditional ? "conditional" : "explicit",
    origin: instance.conditional ? "generate" : "explicit",
    unresolved: instance.conditional
      ? [{
        code: "generate",
        message: "This VHDL instance is inside a generate construct; the static tree does not select elaborated branches.",
        span: declarationSpan,
      }]
      : [],
  };
}

function architectureInstances(
  source: string,
  filePath: string,
  architecture: VhdlSourceArchitecture | undefined,
): readonly StaticInstance[] {
  return architecture
    ? architecture.instances.map((instance) => instanceFromVhdl(source, filePath, instance))
    : [];
}

export function parseVhdlDesignFile(
  source: string,
  filePath: string,
): ParsedDesignFile {
  const model = parseVhdlSource(source, filePath);
  const declarations: StaticDeclaration[] = model.entities.map((entity) => {
    const entitySpan = span(source, entity.span);
    const unresolved = model.unresolved
      .filter((item) => item.span
        && item.span.start.offset >= entity.span.start.offset
        && item.span.end.offset <= entity.span.end.offset)
      .map((item) => ({
        code: "unresolved-instance-type" as const,
        message: item.message,
        span: item.span ? span(source, item.span) : undefined,
      }));
    return {
      id: `entity|${canonicalPath(filePath)}|${entity.name}`,
      name: entity.name,
      kind: "entity",
      language: "vhdl",
      filePath,
      nameSpan: nameSpan(source, entity.span, entity.name),
      declarationSpan: entitySpan,
      parameters: vhdlParameters(source, {
        filePath,
        entities: [entity],
        architectures: [],
        unresolved: [],
      }),
      ports: vhdlPorts(source, {
        filePath,
        entities: [entity],
        architectures: [],
        unresolved: [],
      }),
      instances: [],
      unresolved,
    };
  });
  for (const architecture of model.architectures) {
    declarations.push({
      id: [
        "architecture",
        canonicalPath(filePath),
        architecture.entityName,
        architecture.name,
      ].join("|"),
      name: architecture.name,
      kind: "architecture",
      language: "vhdl",
      filePath,
      nameSpan: nameSpan(source, architecture.span, architecture.name),
      declarationSpan: span(source, architecture.span),
      entityName: architecture.entityName,
      parameters: [],
      ports: [],
      instances: architectureInstances(source, filePath, architecture),
      unresolved: [],
    });
  }
  const diagnostics: ProjectDiagnostic[] = model.unresolved.map((item) => ({
    code: /generate/i.test(item.message)
      ? "generate"
      : /component|configuration|architecture|instantiat/i.test(item.message)
        ? "unresolved-instance"
        : "parse-error",
    severity: "warning",
    message: item.message,
    filePath: item.span ? filePath : undefined,
    span: item.span ? span(source, item.span) : undefined,
  }));
  return { filePath, language: "vhdl", declarations, diagnostics };
}

/**
 * Associate architecture-level source relationships with their entities after
 * all files in one project root have been parsed. This stays scoped to the
 * supplied files and does not select a VHDL configuration.
 */
export function linkVhdlArchitectures(
  files: readonly ParsedDesignFile[],
): readonly ParsedDesignFile[] {
  return files.map((file) => {
    if (file.language !== "vhdl") return file;
    return {
      ...file,
      declarations: file.declarations.map((declaration) =>
        ({ ...declaration, libraryNames: file.libraryNames ?? [] })),
    };
  });
}
