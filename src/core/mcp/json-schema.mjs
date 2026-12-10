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

export function validateJsonSchema(schema, value, path = "$") {
  if (!schema || typeof schema !== "object") return [];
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

  if (Object.prototype.hasOwnProperty.call(schema, "const") && value !== schema.const) {
    errors.push(`${path} 应为常量 ${JSON.stringify(schema.const)}`);
  }

  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${path} 不在枚举 ${schema.enum.join(", ")} 中`);
  }

  if (schema.oneOf) {
    const matches = schema.oneOf.filter((sub) => validateJsonSchema(sub, value, path).length === 0);
    if (matches.length !== 1) {
      errors.push(`${path} 未唯一匹配 oneOf（匹配 ${matches.length} 个）`);
    }
    // 命中后继续检查同层 required / properties / additionalProperties，不提前 return。
  }

  if (schema.anyOf) {
    const ok = schema.anyOf.some((sub) => validateJsonSchema(sub, value, path).length === 0);
    if (!ok) errors.push(`${path} 不匹配 anyOf 中的任一 schema`);
  }

  const actual = typeOf(value);
  if (actual === "object") {
    const required = Array.isArray(schema.required) ? schema.required : [];
    for (const key of required) {
      if (!Object.prototype.hasOwnProperty.call(value, key) || value[key] === undefined) {
        errors.push(`${path}.${key} 缺失`);
      }
    }
    const props = schema.properties || {};
    for (const [key, sub] of Object.entries(props)) {
      if (Object.prototype.hasOwnProperty.call(value, key) && value[key] !== undefined) {
        appendErrors(errors, validateJsonSchema(sub, value[key], `${path}.${key}`));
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

  if (actual === "array" && schema.items) {
    if (Array.isArray(schema.items)) {
      value.forEach((item, i) => {
        const sub = schema.items[i];
        if (sub) appendErrors(errors, validateJsonSchema(sub, item, `${path}[${i}]`));
      });
    } else {
      value.forEach((item, i) => {
        appendErrors(errors, validateJsonSchema(schema.items, item, `${path}[${i}]`));
      });
    }
  }

  return errors;
}
