/**
 * 内置结构化输出契约预设定义，供 codex_exec 与 codex_review 按需引用
 */
export const SCHEMA_PRESETS = {
  'code-change': {
    type: 'object',
    additionalProperties: false,
    properties: {
      applied: { type: 'boolean', description: '是否已将修改直接写入工作区文件' },
      summary: { type: 'string', description: '本次改动与实现结果摘要' },
      modifiedAreas: {
        type: 'array',
        items: { type: 'string' },
        description: '涉及修改的模块或文件路径摘要',
      },
      verificationCommands: {
        type: 'array',
        items: { type: 'string' },
        description: '建议或已执行的验证命令列表',
      },
      risks: {
        type: 'array',
        items: { type: 'string' },
        description: '遗留风险或注意事项列表',
      },
    },
    required: ['applied', 'summary', 'modifiedAreas', 'verificationCommands', 'risks'],
  },
  'review-findings': {
    type: 'object',
    additionalProperties: false,
    properties: {
      overallVerdict: {
        type: 'string',
        description: '总体审查结论（如 pass / changes_requested / high_risk）',
      },
      summary: { type: 'string', description: '本次代码审查整体说明' },
      findings: {
        type: 'array',
        description: '按严重程度整理的问题清单',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            severity: { type: 'string', description: '问题级别（high / medium / low）' },
            file: { type: 'string', description: '涉及的文件路径' },
            line: { type: 'number', description: '起始行号（未知可传 0）' },
            issue: { type: 'string', description: '具体问题描述' },
            suggestion: { type: 'string', description: '建议修复方式' },
          },
          required: ['severity', 'file', 'line', 'issue', 'suggestion'],
        },
      },
    },
    required: ['overallVerdict', 'summary', 'findings'],
  },
  'research-brief': {
    type: 'object',
    additionalProperties: false,
    properties: {
      conclusion: { type: 'string', description: '调研核心结论' },
      evidenceFiles: {
        type: 'array',
        items: { type: 'string' },
        description: '支撑结论的关键文件路径列表',
      },
      openQuestions: {
        type: 'array',
        items: { type: 'string' },
        description: '尚未确认或需要进一步排查的开放问题',
      },
    },
    required: ['conclusion', 'evidenceFiles', 'openQuestions'],
  },
};

/**
 * 获取全部支持的内置结构化契约名称
 * @returns {string[]} 契约名称列表
 */
export function listSchemaPresetNames() {
  return Object.keys(SCHEMA_PRESETS);
}

/**
 * 解析并校验最终生效的输出契约；显式传入的自定义 outputSchema 优先级高于 schemaPreset
 * @param {{ outputSchema?: object|null, schemaPreset?: string }} params 契约输入参数
 * @returns {{ schema: object|null, presetName: string }} 解析结果（未指定时 schema 为 null）
 */
export function resolveOutputSchema({ outputSchema, schemaPreset } = {}) {
  const trimmedPreset = String(schemaPreset || '').trim();

  // 自定义 outputSchema 为非空普通对象时优先采用
  if (outputSchema !== undefined && outputSchema !== null) {
    if (typeof outputSchema !== 'object' || Array.isArray(outputSchema) || Object.keys(outputSchema).length === 0) {
      throw new Error('output_schema 必须为非空 JSON Schema 对象');
    }
    return {
      schema: structuredClone(outputSchema),
      presetName: trimmedPreset || 'custom',
    };
  }

  if (!trimmedPreset) {
    return { schema: null, presetName: '' };
  }

  const presetSchema = SCHEMA_PRESETS[trimmedPreset];
  if (!presetSchema) {
    throw new Error(
      `未知的 schema_preset "${trimmedPreset}"，可选值为: ${listSchemaPresetNames().join(', ')}`,
    );
  }

  return {
    schema: structuredClone(presetSchema),
    presetName: trimmedPreset,
  };
}

/**
 * 当目标 codex 子命令不支持 --output-schema 参数时，生成附加到 Prompt 末尾的回退格式约束块
 * @param {object} schema JSON Schema 对象
 * @returns {string} 可拼接的格式约束文本
 */
export function buildSchemaPromptBlock(schema) {
  if (!schema || typeof schema !== 'object') {
    return '';
  }
  const formattedSchema = JSON.stringify(schema, null, 2);
  return [
    '',
    '---',
    '【输出格式强制要求】',
    '你最终的回复必须且只能是一个合法的 JSON 对象（或数组），严格满足以下 JSON Schema，不要附加 Markdown 解释文字：',
    '```json',
    formattedSchema,
    '```',
  ].join('\n');
}

/**
 * 从模型最终文本中宽松提取并解析 JSON（兼容纯 JSON 与 Markdown ```json 代码块）
 * @param {string} rawText 模型原始输出文本
 * @returns {{ ok: boolean, value: object|Array|null, error: string }} 解析结果
 */
export function extractStructuredJson(rawText) {
  const text = String(rawText || '').trim();
  if (!text) {
    return { ok: false, value: null, error: '输出内容为空，无法解析为 JSON' };
  }

  // 1. 优先直接整体解析，适配原生 --output-schema 输出
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') {
      return { ok: true, value: parsed, error: '' };
    }
  } catch {
    // 尝试后续回退提取逻辑
  }

  // 2. 尝试提取 ```json ... ``` 或 ``` ... ``` 代码块
  const fenceMatches = Array.from(text.matchAll(/```(?:json)?\s*([\s\S]*?)\s*```/gi));
  for (const match of fenceMatches) {
    const candidate = String(match[1] || '').trim();
    if (!candidate) continue;
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object') {
        return { ok: true, value: parsed, error: '' };
      }
    } catch {
      // 继续尝试下一个代码块
    }
  }

  // 3. 最后尝试截取最外层 {...} 或 [...] 片段做兜底解析
  const objStart = text.indexOf('{');
  const objEnd = text.lastIndexOf('}');
  const arrStart = text.indexOf('[');
  const arrEnd = text.lastIndexOf(']');
  const candidates = [];
  if (objStart >= 0 && objEnd > objStart) {
    candidates.push(text.slice(objStart, objEnd + 1));
  }
  if (arrStart >= 0 && arrEnd > arrStart) {
    candidates.push(text.slice(arrStart, arrEnd + 1));
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object') {
        return { ok: true, value: parsed, error: '' };
      }
    } catch {
      // 忽略无效片段
    }
  }

  return {
    ok: false,
    value: null,
    error: '模型输出未包含可解析的合法 JSON 对象或数组',
  };
}
