/**
 * JSON Pointer (RFC 6901) and JSON Patch (RFC 6902), applied to a deep copy.
 * Errors name the failing operation so the AI can fix the patch.
 */

export type PatchOperation =
  | { op: "add"; path: string; value: unknown }
  | { op: "remove"; path: string }
  | { op: "replace"; path: string; value: unknown }
  | { op: "move"; from: string; path: string }
  | { op: "copy"; from: string; path: string }
  | { op: "test"; path: string; value: unknown };

export class PatchError extends Error {
  constructor(
    message: string,
    readonly index: number,
    readonly path: string,
  ) {
    super(`Operation ${index} (${path}): ${message}`);
  }
}

export function parsePointer(pointer: string): string[] {
  if (pointer === "") return [];
  if (!pointer.startsWith("/")) throw new Error(`"${pointer}" is not a JSON Pointer; it must start with "/"`);
  return pointer
    .slice(1)
    .split("/")
    .map((t) => t.replace(/~1/g, "/").replace(/~0/g, "~"));
}

export function formatPointer(tokens: readonly string[]): string {
  return tokens.map((t) => `/${t.replace(/~/g, "~0").replace(/\//g, "~1")}`).join("");
}

export function getAt(doc: unknown, pointer: string): { found: true; value: unknown } | { found: false } {
  let current = doc;
  for (const token of parsePointer(pointer)) {
    if (Array.isArray(current)) {
      const i = arrayIndex(token, current.length - 1);
      if (i === undefined) return { found: false };
      current = current[i];
    } else if (isObject(current) && Object.hasOwn(current, token)) {
      current = current[token];
    } else {
      return { found: false };
    }
  }
  return { found: true, value: current };
}

export function deepClone<T>(value: T): T {
  return structuredClone(value);
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  if (isObject(a) && isObject(b)) {
    const ka = Object.keys(a);
    return ka.length === Object.keys(b).length && ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

/** Validates the shape of a patch sent by an AI agent. */
export function readPatch(value: unknown): PatchOperation[] {
  if (!Array.isArray(value)) throw new PatchError("the patch must be an array of operations", -1, "");
  return value.map((raw, index) => {
    if (!isObject(raw) || typeof raw.op !== "string" || typeof raw.path !== "string") {
      throw new PatchError('each operation needs "op" and "path"', index, "");
    }
    const { op, path } = raw;
    switch (op) {
      case "add":
      case "replace":
      case "test":
        if (!Object.hasOwn(raw, "value")) throw new PatchError(`"${op}" needs a "value"`, index, path);
        return { op, path, value: raw.value };
      case "remove":
        return { op, path };
      case "move":
      case "copy":
        if (typeof raw.from !== "string") throw new PatchError(`"${op}" needs a "from"`, index, path);
        return { op, path, from: raw.from };
      default:
        throw new PatchError(`unknown op "${op}"`, index, path);
    }
  });
}

/** Applies `patch` to a deep copy of `doc` and returns the copy. `doc` is never modified. */
export function applyPatch<T>(doc: T, patch: readonly PatchOperation[]): T {
  let root: unknown = deepClone(doc);
  patch.forEach((operation, index) => {
    try {
      root = applyOne(root, operation);
    } catch (error) {
      if (error instanceof PatchError) throw error;
      throw new PatchError((error as Error).message, index, operation.path);
    }
  });
  return root as T;
}

function applyOne(root: unknown, operation: PatchOperation): unknown {
  switch (operation.op) {
    case "add":
      return add(root, operation.path, deepClone(operation.value));
    case "remove":
      return remove(root, operation.path).root;
    case "replace": {
      if (operation.path === "") return deepClone(operation.value);
      const { root: without } = remove(root, operation.path);
      return add(without, operation.path, deepClone(operation.value));
    }
    case "move": {
      if (operation.path !== operation.from && operation.path.startsWith(`${operation.from}/`)) {
        throw new Error("can't move a value into one of its own children");
      }
      const { root: without, value } = remove(root, operation.from);
      return add(without, operation.path, value);
    }
    case "copy": {
      const source = getAt(root, operation.from);
      if (!source.found) throw new Error(`nothing at "from" ${operation.from}`);
      return add(root, operation.path, deepClone(source.value));
    }
    case "test": {
      const target = getAt(root, operation.path);
      if (!target.found) throw new Error("test failed: nothing at this path");
      if (!deepEqual(target.value, operation.value)) throw new Error(`test failed: the value is ${JSON.stringify(target.value)}`);
      return root;
    }
  }
}

function add(root: unknown, pointer: string, value: unknown): unknown {
  const tokens = parsePointer(pointer);
  if (tokens.length === 0) return value;
  const parent = containerAt(root, tokens.slice(0, -1));
  const last = tokens[tokens.length - 1]!;
  if (Array.isArray(parent)) {
    const i = last === "-" ? parent.length : arrayIndex(last, parent.length);
    if (i === undefined) throw new Error(`array index "${last}" is out of range (length ${parent.length})`);
    parent.splice(i, 0, value);
  } else {
    // defineProperty, not assignment: a "__proto__" key stays an ordinary key.
    Object.defineProperty(parent, last, { value, writable: true, enumerable: true, configurable: true });
  }
  return root;
}

function remove(root: unknown, pointer: string): { root: unknown; value: unknown } {
  const tokens = parsePointer(pointer);
  if (tokens.length === 0) return { root: undefined, value: root };
  const parent = containerAt(root, tokens.slice(0, -1));
  const last = tokens[tokens.length - 1]!;
  if (Array.isArray(parent)) {
    const i = arrayIndex(last, parent.length - 1);
    if (i === undefined) throw new Error(`array index "${last}" is out of range (length ${parent.length})`);
    const [value] = parent.splice(i, 1);
    return { root, value };
  }
  if (!Object.hasOwn(parent, last)) throw new Error(`there is no "${last}" here`);
  const value = parent[last];
  delete parent[last];
  return { root, value };
}

function containerAt(root: unknown, tokens: string[]): Record<string, unknown> | unknown[] {
  let current = root;
  for (const [depth, token] of tokens.entries()) {
    if (Array.isArray(current)) {
      const i = arrayIndex(token, current.length - 1);
      if (i === undefined) throw new Error(`array index "${token}" is out of range at ${formatPointer(tokens.slice(0, depth))}`);
      current = current[i];
    } else if (isObject(current) && Object.hasOwn(current, token)) {
      current = current[token];
    } else {
      throw new Error(`the parent ${formatPointer(tokens.slice(0, depth + 1))} doesn't exist`);
    }
  }
  if (!Array.isArray(current) && !isObject(current)) throw new Error(`${formatPointer(tokens)} is not an object or array`);
  return current;
}

function arrayIndex(token: string, max: number): number | undefined {
  if (!/^(0|[1-9][0-9]*)$/.test(token)) return undefined;
  const i = Number(token);
  return i <= max ? i : undefined;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
