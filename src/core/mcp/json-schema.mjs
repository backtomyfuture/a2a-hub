// 零依赖 JSON Schema 校验器（MCP outputSchema 子集）。
// 支持 type / properties / required / additionalProperties / items / enum / const /
// oneOf / anyOf / nullable 类型数组。仅用于出门前契约检查，不追求完整 Draft 实现。

function typeOf(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function typeMatches(expected, value) {
  const actual = typeOf(value);
  if (expected === "integer") return actual === "number" && Number.isInteger(value);
  if (expected === "number") return actual === "number" && Number.isFinite(value);
  return actual === expected;
}

function appendErrors(target, items) {
  for (const err of items) target.push(err);
}

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, k) || !deepEqual(a[k], b[k])) return false;
  }
  return true;
}

export function validateJsonSchema(schema, value, path = "$", opts = null) {
  if (!schema || typeof schema !== "object") return [];
  const checkBounds = Boolean(opts?.checkBounds);
  const errors = [];

  if (Array.isArray(schema.type)) {
    const ok = schema.type.some((t) => typeMatches(t, value));
    if (!ok) {
      errors.push(`${path} 应为 ${schema.type.join("|")}，实际为 ${typeOf(value)}`);
      return errors;
    }
  } else if (schema.type) {
    if (!typeMatches(schema.type, value)) {
      errors.push(`${path} 应为 ${schema.type}，实际为 ${typeOf(value)}`);
      return errors;
    }
  }

  if (Object.prototype.hasOwnProperty.call(schema, "const") && !deepEqual(value, schema.const)) {
    errors.push(`${path} 应为常量 ${JSON.stringify(schema.const)}`);
  }

  if (Array.isArray(schema.enum) && !schema.enum.some((item) => deepEqual(value, item))) {
    errors.push(`${path} 不在枚举 ${schema.enum.map((x) => (typeof x === "object" ? JSON.stringify(x) : String(x))).join(", ")} 中`);
  }

  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((sub) => validateJsonSchema(sub, value, path, opts).length === 0);
    if (matches.length !== 1) {
      errors.push(`${path} 未唯一匹配 oneOf（匹配 ${matches.length} 个）`);
    }
    // 命中后继续检查同层 required / properties / additionalProperties，不提前 return。
  }

  if (Array.isArray(schema.anyOf)) {
    const ok = schema.anyOf.some((sub) => validateJsonSchema(sub, value, path, opts).length === 0);
    if (!ok) errors.push(`${path} 不匹配 anyOf 中的任一 schema`);
  }

  const actual = typeOf(value);
  if (checkBounds && actual === "string") {
    if (Number.isFinite(schema.minLength) && value.length < schema.minLength) {
      errors.push(`${path} 长度不能小于 ${schema.minLength}`);
    }
    if (Number.isFinite(schema.maxLength) && value.length > schema.maxLength) {
      errors.push(`${path} 长度不能大于 ${schema.maxLength}`);
    }
  }

  if (checkBounds && actual === "number") {
    if (Number.isFinite(schema.minimum) && value < schema.minimum) {
      errors.push(`${path} 不能小于 ${schema.minimum}`);
    }
    if (Number.isFinite(schema.maximum) && value > schema.maximum) {
      errors.push(`${path} 不能大于 ${schema.maximum}`);
    }
  }

  if (actual === "object") {
    const required = Array.isArray(schema.required) ? schema.required : [];
    for (const key of required) {
      if (!Object.prototype.hasOwnProperty.call(value, key) || value[key] === undefined) {
        errors.push(`${path}.${key} 缺失`);
      }
    }
    const props = schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
      ? schema.properties
      : {};
    for (const [key, sub] of Object.entries(props)) {
      if (Object.prototype.hasOwnProperty.call(value, key) && value[key] !== undefined) {
        appendErrors(errors, validateJsonSchema(sub, value[key], `${path}.${key}`, opts));
      }
    }
    if (schema.additionalProperties === false) {
      // 显式赋值为 undefined 的附加字段同样视为私货，与 required 口径一致。
      for (const key of Object.getOwnPropertyNames(value)) {
        if (!Object.prototype.hasOwnProperty.call(props, key)) {
          errors.push(`${path}.${key} 不在 schema 中`);
        }
      }
    }
  }

  if (actual === "array") {
    if (checkBounds && Number.isFinite(schema.minItems) && value.length < schema.minItems) {
      errors.push(`${path} 元素数量不能少于 ${schema.minItems}`);
    }
    if (checkBounds && Number.isFinite(schema.maxItems) && value.length > schema.maxItems) {
      errors.push(`${path} 元素数量不能多于 ${schema.maxItems}`);
    }
    if (schema.items && typeof schema.items === "object") {
      if (Array.isArray(schema.items)) {
        value.forEach((item, i) => {
          const sub = schema.items[i];
          if (sub && typeof sub === "object") appendErrors(errors, validateJsonSchema(sub, item, `${path}[${i}]`, opts));
        });
      } else {
        value.forEach((item, i) => {
          appendErrors(errors, validateJsonSchema(schema.items, item, `${path}[${i}]`, opts));
        });
      }
    }
  }

  return errors;
}
