import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 存放在默认基础目录中的自定义存储位置指针文件名 */
export const POINTER_FILENAME = 'storage-location.json';

/** 切换存储目录时纳入迁移范围的插件数据文件 */
export const MANAGED_DATA_FILES = ['config.json', 'jobs.json', 'hook-state.json'];

/** 迁移前需要检测是否已有存量数据的核心文件 */
export const CONFLICT_CHECK_FILES = ['config.json', 'jobs.json'];

/**
 * 归一化路径用于跨平台相等判断（优先解析符号链接/目录联接为真实物理路径，Windows 忽略大小写与斜杠差异）
 * @param {string} targetPath 待比较的路径
 * @returns {string} 归一化后的比对键
 */
export function normalizePathForCompare(targetPath) {
  const raw = String(targetPath || '').trim();
  if (!raw) return '';
  const absolute = path.resolve(raw);
  let canonical = absolute;
  try {
    canonical = fs.realpathSync.native(absolute);
  } catch {
    // 目录尚未创建或无权解析链接时退回绝对路径
  }
  const normalized = canonical.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * 返回插件内置的兜底默认数据目录
 * @returns {string} 默认数据目录绝对路径
 */
export function getFallbackDefaultDataDir() {
  return path.join(os.homedir(), '.gemini', 'config', 'plugin-data', 'codex-bridge');
}

/**
 * 从命令行参数中提取指定前缀或双段式选项的值（空值会被忽略）
 * @param {string[]} argv 命令行参数数组
 * @param {string} flagName 参数名（如 --data-dir）
 * @returns {string} 解析出的原始值，未提供或为空时返回空字符串
 */
function parseCliPathOption(argv, flagName) {
  if (!Array.isArray(argv)) return '';
  const prefix = `${flagName}=`;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    if (arg.startsWith(prefix)) {
      const value = arg.slice(prefix.length).trim();
      // 外部目录注册时宿主可能将占位符展开为空字符串，空值必须跳过
      if (value) return value;
    } else if (arg === flagName && argv[i + 1] !== undefined) {
      const value = String(argv[i + 1] || '').trim();
      if (value) return value;
    }
  }
  return '';
}

/**
 * 校验用户或指针文件中的目录路径格式是否合法
 * @param {string} rawPath 原始目录路径
 * @returns {{ ok: boolean, resolved?: string, message?: string }} 校验结果
 */
export function validateCustomDirPath(rawPath) {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed) {
    return { ok: false, message: '目录路径不能为空。' };
  }
  if (trimmed.includes('\0') || /[\r\n]/.test(trimmed)) {
    return { ok: false, message: '目录路径包含非法控制字符。' };
  }
  if (!path.isAbsolute(trimmed)) {
    return { ok: false, message: '请填写完整的绝对路径（例如 D:\\codex-bridge-data）。' };
  }
  if (process.platform === 'win32') {
    // Windows 下拒绝缺少盘符的根相对路径（如 \codex-data），避免随进程工作盘符漂移
    const isDrivePath = /^[a-zA-Z]:[\\/]/.test(trimmed);
    const isUncPath = /^\\\\[^\\/]+\\[^\\/]+/.test(trimmed);
    if (!isDrivePath && !isUncPath) {
      return { ok: false, message: 'Windows 路径必须包含盘符或完整的网络共享前缀（例如 D:\\codex-bridge-data）。' };
    }
    // 盘符后的正文不允许出现 Windows 文件系统非法字符
    const withoutDrive = trimmed.replace(/^[a-zA-Z]:/, '');
    if (/[<>:"|?*]/.test(withoutDrive)) {
      return { ok: false, message: '目录路径包含 Windows 不允许的非法字符（< > : " | ? *）。' };
    }
  }
  return { ok: true, resolved: path.resolve(trimmed) };
}

/**
 * 原子写入文件，Windows 遇短暂占用时执行有限重试
 * @param {string} targetPath 目标文件绝对路径
 * @param {string|Buffer} content 文件内容
 */
function atomicWriteFile(targetPath, content) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempPath, content);
    for (let attempt = 0; ; attempt += 1) {
      try {
        fs.renameSync(tempPath, targetPath);
        break;
      } catch (err) {
        if (process.platform !== 'win32' || attempt >= 2 || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) {
          throw err;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
    }
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
}

/**
 * 检查目标目录是否可用；当 allowCreate 为 true 时，不存在则自动创建并探针校验写权限
 * @param {string} dirPath 目标目录绝对路径
 * @param {{ allowCreate?: boolean, verifyWritable?: boolean }} [options] 检查选项
 * @returns {{ ok: boolean, message?: string }} 可用性结果
 */
export function ensureDirectoryUsable(dirPath, options = {}) {
  const { allowCreate = true, verifyWritable = true } = options;
  try {
    if (fs.existsSync(dirPath)) {
      const stat = fs.statSync(dirPath);
      if (!stat.isDirectory()) {
        return { ok: false, message: `目标路径已存在且不是目录：${dirPath}` };
      }
    } else if (allowCreate) {
      fs.mkdirSync(dirPath, { recursive: true });
    } else {
      return { ok: false, message: `目标目录不存在：${dirPath}` };
    }

    if (verifyWritable) {
      // 通过临时探针文件验证真实可写性，兼容 Windows 目录 ACL
      const probePath = path.join(dirPath, `.codex-bridge-probe.${process.pid}.${crypto.randomUUID()}.tmp`);
      try {
        fs.writeFileSync(probePath, 'ok', 'utf8');
      } finally {
        fs.rmSync(probePath, { force: true });
      }
    } else {
      fs.accessSync(dirPath, fs.constants.R_OK);
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, message: `目录不可访问或无写权限（${dirPath}）：${err.message}` };
  }
}

/**
 * 解析当前生效的数据目录及存储元信息（MCP Server 与 Hook 共享同一真源逻辑）
 *
 * 优先级：
 * 1. 显式 --data-dir 启动参数（最高优先级，锁定 UI 不可修改）
 * 2. CODEX_BRIDGE_DATA_DIR 环境变量（最高优先级，锁定 UI 不可修改）
 * 3. 基础目录（--default-data-dir > PLUGIN_DATA > 默认 ~/.gemini/config/plugin-data/codex-bridge）下的 storage-location.json
 * 4. 基础目录本身
 *
 * @param {{ argv?: string[], env?: NodeJS.ProcessEnv, allowCreate?: boolean, verifyWritable?: boolean }} [options] 解析选项
 * @returns {object} 存储位置状态对象
 */
export function resolveDataDirState(options = {}) {
  const argv = Array.isArray(options.argv) ? options.argv : [];
  const env = options.env || process.env;
  const allowCreate = options.allowCreate !== false;
  const verifyWritable = options.verifyWritable !== false;

  const explicitCliDir = parseCliPathOption(argv, '--data-dir');
  const defaultCliDir = parseCliPathOption(argv, '--default-data-dir');
  const envOverrideDir = String(env?.CODEX_BRIDGE_DATA_DIR || '').trim();
  const pluginDataDir = String(env?.PLUGIN_DATA || '').trim();

  const defaultDataDir = path.resolve(
    defaultCliDir || pluginDataDir || getFallbackDefaultDataDir(),
  );
  const pointerPath = path.join(defaultDataDir, POINTER_FILENAME);

  // 1. 显式命令行 --data-dir 覆盖并锁定
  if (explicitCliDir) {
    const activeDataDir = path.resolve(explicitCliDir);
    return {
      activeDataDir,
      defaultDataDir,
      pointerPath,
      configuredCustomDir: '',
      isCustom: normalizePathForCompare(activeDataDir) !== normalizePathForCompare(defaultDataDir),
      locked: true,
      lockSource: 'cli',
      lockReason: '当前数据目录由启动参数 --data-dir 强制指定，界面中禁止修改。',
      fallbackWarning: '',
    };
  }

  // 2. 环境变量 CODEX_BRIDGE_DATA_DIR 覆盖并锁定
  if (envOverrideDir) {
    const activeDataDir = path.resolve(envOverrideDir);
    return {
      activeDataDir,
      defaultDataDir,
      pointerPath,
      configuredCustomDir: '',
      isCustom: normalizePathForCompare(activeDataDir) !== normalizePathForCompare(defaultDataDir),
      locked: true,
      lockSource: 'env',
      lockReason: '当前数据目录由环境变量 CODEX_BRIDGE_DATA_DIR 强制指定，界面中禁止修改。',
      fallbackWarning: '',
    };
  }

  // 3. 未锁定时检查基础目录下的引导指针文件 storage-location.json
  if (fs.existsSync(pointerPath)) {
    let rawPointer = null;
    try {
      rawPointer = JSON.parse(fs.readFileSync(pointerPath, 'utf8'));
    } catch {
      return {
        activeDataDir: defaultDataDir,
        defaultDataDir,
        pointerPath,
        configuredCustomDir: '',
        isCustom: false,
        locked: false,
        lockSource: '',
        lockReason: '',
        fallbackWarning: `自定义存储指针文件（${POINTER_FILENAME}）已损坏，已临时回退到默认目录。请在设置中重新指定目录或恢复默认。`,
      };
    }

    const rawCustom = String(rawPointer?.customDataDir || '').trim();
    if (rawCustom) {
      const checked = validateCustomDirPath(rawCustom);
      if (!checked.ok) {
        return {
          activeDataDir: defaultDataDir,
          defaultDataDir,
          pointerPath,
          configuredCustomDir: rawCustom,
          isCustom: false,
          locked: false,
          lockSource: '',
          lockReason: '',
          fallbackWarning: `已保存的自定义目录路径无效（${checked.message}），已临时回退到默认目录。`,
        };
      }

      // 指针指向默认目录自身时直接视为默认目录
      if (normalizePathForCompare(checked.resolved) === normalizePathForCompare(defaultDataDir)) {
        return {
          activeDataDir: defaultDataDir,
          defaultDataDir,
          pointerPath,
          configuredCustomDir: '',
          isCustom: false,
          locked: false,
          lockSource: '',
          lockReason: '',
          fallbackWarning: '',
        };
      }

      const usable = ensureDirectoryUsable(checked.resolved, { allowCreate, verifyWritable });
      if (usable.ok) {
        return {
          activeDataDir: checked.resolved,
          defaultDataDir,
          pointerPath,
          configuredCustomDir: checked.resolved,
          isCustom: true,
          locked: false,
          lockSource: '',
          lockReason: '',
          fallbackWarning: '',
        };
      }

      // 目录彻底不可用时不抹除指针文件，仅临时回退到默认目录并透传告警
      return {
        activeDataDir: defaultDataDir,
        defaultDataDir,
        pointerPath,
        configuredCustomDir: checked.resolved,
        isCustom: false,
        locked: false,
        lockSource: '',
        lockReason: '',
        fallbackWarning: `原自定义目录不可用（${usable.message}），已临时回退到默认目录；原指针已保留，可在恢复磁盘后重连或手动恢复默认。`,
      };
    }
  }

  // 4. 默认基础目录
  return {
    activeDataDir: defaultDataDir,
    defaultDataDir,
    pointerPath,
    configuredCustomDir: '',
    isCustom: false,
    locked: false,
    lockSource: '',
    lockReason: '',
    fallbackWarning: '',
  };
}

/**
 * 写入或清除基础目录下的自定义存储指针文件
 * @param {string} pointerPath 指针文件绝对路径
 * @param {string} defaultDataDir 默认基础目录
 * @param {string} targetDir 目标目录（与默认目录相同时清除指针）
 */
function persistStoragePointer(pointerPath, defaultDataDir, targetDir) {
  if (normalizePathForCompare(targetDir) === normalizePathForCompare(defaultDataDir)) {
    fs.rmSync(pointerPath, { force: true });
    return;
  }
  const payload = {
    version: 1,
    customDataDir: path.resolve(targetDir),
    updatedAt: new Date().toISOString(),
  };
  atomicWriteFile(pointerPath, `${JSON.stringify(payload, null, 2)}\n`);
}

/**
 * 执行插件数据存储目录的校验、可选安全迁移与指针更新（不删除旧目录原文件以保留兜底备份）
 * @param {object} params 切换参数
 * @param {object} params.currentState 当前存储位置状态（由 resolveDataDirState 返回）
 * @param {string} [params.targetDir] 新的目标目录路径（reset 为 true 时忽略）
 * @param {boolean} [params.reset=false] 是否恢复为默认目录
 * @param {'migrate'|'switch'} [params.mode='migrate'] 迁移模式：复制当前数据并切换 / 直接使用目标目录
 * @param {boolean} [params.overwrite=false] 目标目录已有数据文件时是否显式允许覆盖迁移
 * @returns {object} 执行结果（成功时含最新 storageInfo 与 migratedFiles，冲突或失败时含 code 与 message）
 */
export function switchStorageDataDir({
  currentState,
  targetDir = '',
  reset = false,
  mode = 'migrate',
  overwrite = false,
}) {
  if (currentState.locked) {
    return {
      ok: false,
      code: 'STORAGE_LOCKED',
      message: currentState.lockReason || '当前数据目录已被外部参数锁定，无法修改。',
    };
  }

  const normalizedMode = mode === 'switch' ? 'switch' : mode === 'migrate' ? 'migrate' : '';
  if (!normalizedMode) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: '迁移模式无效，仅支持 migrate（复制迁移）或 switch（直接切换）。',
    };
  }

  let resolvedTarget = '';
  if (reset) {
    resolvedTarget = currentState.defaultDataDir;
  } else {
    const checked = validateCustomDirPath(targetDir);
    if (!checked.ok) {
      return { ok: false, code: 'INVALID_PATH', message: checked.message };
    }
    resolvedTarget = checked.resolved;
  }

  const usable = ensureDirectoryUsable(resolvedTarget, { allowCreate: true, verifyWritable: true });
  if (!usable.ok) {
    return { ok: false, code: 'DIR_UNUSABLE', message: usable.message };
  }

  const sameAsActive =
    normalizePathForCompare(resolvedTarget) === normalizePathForCompare(currentState.activeDataDir);
  const isTargetDefault =
    normalizePathForCompare(resolvedTarget) === normalizePathForCompare(currentState.defaultDataDir);

  // 目标与当前生效目录一致时：仅当需要清理失效指针（reset 或存在回退告警）时更新指针，不做自我复制
  if (sameAsActive) {
    if (isTargetDefault && (currentState.configuredCustomDir || currentState.fallbackWarning || fs.existsSync(currentState.pointerPath))) {
      persistStoragePointer(currentState.pointerPath, currentState.defaultDataDir, resolvedTarget);
      const nextState = {
        ...currentState,
        activeDataDir: resolvedTarget,
        configuredCustomDir: '',
        isCustom: false,
        fallbackWarning: '',
      };
      return {
        ok: true,
        changed: true,
        migratedFiles: [],
        previousDataDir: currentState.activeDataDir,
        storageInfo: nextState,
        message: '已清除失效的自定义目录指针并恢复默认目录。',
      };
    }
    return {
      ok: true,
      changed: false,
      migratedFiles: [],
      previousDataDir: currentState.activeDataDir,
      storageInfo: currentState,
      message: '目标目录与当前生效目录一致，无需迁移。',
    };
  }

  const migratedFiles = [];
  if (normalizedMode === 'migrate') {
    const existingFiles = CONFLICT_CHECK_FILES.filter((fileName) =>
      fs.existsSync(path.join(resolvedTarget, fileName)),
    );
    if (existingFiles.length > 0 && !overwrite) {
      return {
        ok: false,
        code: 'TARGET_HAS_EXISTING_DATA',
        targetDir: resolvedTarget,
        existingFiles,
        message: `目标目录已存在历史数据文件（${existingFiles.join('、')}）。请选择「直接使用目标目录已有数据」或「覆盖迁移」。`,
      };
    }

    // 仅复制当前目录中实际存在的数据文件，并保留旧目录原文件作为兜底备份
    for (const fileName of MANAGED_DATA_FILES) {
      const srcPath = path.join(currentState.activeDataDir, fileName);
      if (!fs.existsSync(srcPath)) continue;
      const stat = fs.statSync(srcPath);
      if (!stat.isFile()) continue;
      const destPath = path.join(resolvedTarget, fileName);
      const content = fs.readFileSync(srcPath);
      atomicWriteFile(destPath, content);
      migratedFiles.push(fileName);
    }
  }

  // 文件复制全部成功后再原子更新引导指针文件，确保中途失败不会污染指针
  persistStoragePointer(currentState.pointerPath, currentState.defaultDataDir, resolvedTarget);

  const nextState = {
    ...currentState,
    activeDataDir: resolvedTarget,
    configuredCustomDir: isTargetDefault ? '' : resolvedTarget,
    isCustom: !isTargetDefault,
    fallbackWarning: '',
  };

  const actionLabel = reset || isTargetDefault ? '已恢复默认数据目录' : '已切换自定义数据目录';
  const modeNote =
    normalizedMode === 'migrate'
      ? migratedFiles.length > 0
        ? `（已复制迁移 ${migratedFiles.join('、')}，旧目录原文件已保留备份）`
        : '（当前目录无可迁移文件，已初始化新目录）'
      : '（已直接切换至目标目录，未覆盖目标已有文件）';

  return {
    ok: true,
    changed: true,
    migratedFiles,
    previousDataDir: currentState.activeDataDir,
    storageInfo: nextState,
    message: `${actionLabel}：${resolvedTarget}${modeNote}`,
  };
}
