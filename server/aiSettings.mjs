import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AiReviewError, validateAiSettings } from './reviewAI.mjs';
import { defaultReplyGuide } from './reviewReply.mjs';

const algorithm = 'aes-256-gcm';
const keyBytes = 32;
const ivBytes = 12;
const tagBytes = 16;
const promptLimit = 200_000;
const emptyDescription = Object.freeze({ configured: false, url: '', model: '', stream: true });

function describeRecord(record) {
  if (!record) return { ...emptyDescription };
  const { url, model, stream } = record;
  return { configured: true, url, model, stream };
}

function unreadableConfig() {
  return new AiReviewError(500, '无法读取已保存的 AI 配置，请重新输入并保存。');
}

function settingsContext(adminId, { url, model, stream }) {
  return Buffer.from(JSON.stringify([adminId, url, model, stream]), 'utf8');
}

function writeAtomically(path, contents, { exclusive = false } = {}) {
  const staging = `${path}.${randomUUID()}.tmp`;
  const file = openSync(staging, 'wx', 0o600);
  try {
    try {
      writeFileSync(file, contents);
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    // Publish a complete key while leaving an existing key in place.
    if (exclusive) linkSync(staging, path);
    else renameSync(staging, path);
  } finally {
    rmSync(staging, { force: true });
  }
}

export function createAiSettingsStore(dataDirectory) {
  const directory = join(dataDirectory, 'ai-settings');
  const keyPath = join(directory, 'key.bin');

  function recordPath(adminId, extension = 'json') {
    if (typeof adminId !== 'string' || !adminId) throw new AiReviewError(400, '管理员账号无效。');
    const id = createHash('sha256').update(adminId).digest('hex');
    return join(directory, `${id}.${extension}`);
  }

  // Independent of model credentials: a guide can be edited before a model
  // is configured, and changing or clearing the model must not erase it.
  function customPrompt(adminId) {
    const path = recordPath(adminId, 'prompt.md');
    try {
      const guide = readFileSync(path, 'utf8');
      if (guide.trim() && guide.length <= promptLimit) return guide;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
    }
    throw new AiReviewError(500, '无法读取已保存的回复提示词，请检查服务器上的提示词文件。');
  }

  async function describePrompt(adminId) {
    const defaultPrompt = await defaultReplyGuide();
    const current = customPrompt(adminId);
    return { prompt: current ?? defaultPrompt, defaultPrompt, customized: current !== null, limit: promptLimit };
  }

  function removePrompt(adminId) {
    const path = recordPath(adminId, 'prompt.md');
    try {
      rmSync(path, { force: true });
      return { customized: false };
    } catch {
      throw new AiReviewError(500, '无法恢复默认回复提示词，请检查服务器存储后重试。');
    }
  }

  async function savePrompt(adminId, input) {
    const prompt = input?.prompt;
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.includes('\0') || prompt.length > promptLimit) {
      throw new AiReviewError(400, '回复提示词不能为空，且不能超过 200000 个字符。');
    }
    const path = recordPath(adminId, 'prompt.md');
    if (prompt === await defaultReplyGuide()) return removePrompt(adminId);
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeAtomically(path, prompt);
      return { customized: true };
    } catch {
      throw new AiReviewError(500, '无法保存回复提示词，请检查服务器存储后重试。');
    }
  }

  function readRecord(path) {
    try {
      const record = JSON.parse(readFileSync(path, 'utf8'));
      if (record?.version !== 1 || typeof record.url !== 'string' || typeof record.model !== 'string' ||
        typeof record.stream !== 'boolean' || typeof record.iv !== 'string' || typeof record.tag !== 'string' ||
        typeof record.encryptedKey !== 'string') throw unreadableConfig();
      return record;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw unreadableConfig();
    }
  }

  function readKey() {
    const key = readFileSync(keyPath);
    if (key.length !== keyBytes) throw unreadableConfig();
    return key;
  }

  function ensureKey() {
    try {
      return readKey();
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }

    const key = randomBytes(keyBytes);
    try {
      writeAtomically(keyPath, key, { exclusive: true });
      return key;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      return readKey();
    }
  }

  function decrypt(adminId, record) {
    try {
      const iv = Buffer.from(record.iv, 'base64');
      const tag = Buffer.from(record.tag, 'base64');
      if (iv.length !== ivBytes || tag.length !== tagBytes) throw unreadableConfig();
      const decipher = createDecipheriv(algorithm, readKey(), iv, { authTagLength: tagBytes });
      decipher.setAAD(settingsContext(adminId, record));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(Buffer.from(record.encryptedKey, 'base64')), decipher.final()]).toString('utf8');
    } catch {
      throw unreadableConfig();
    }
  }

  function describe(adminId) {
    return describeRecord(readRecord(recordPath(adminId)));
  }

  function save(adminId, input) {
    const path = recordPath(adminId);
    const { url, model, stream } = input ?? {};
    let apiKey = input?.apiKey;
    if (apiKey === undefined || (typeof apiKey === 'string' && !apiKey.trim())) {
      const previous = readRecord(path);
      if (!previous) throw new AiReviewError(400, '请填写 API Key 后保存。');
      if (typeof url !== 'string' || url.trim() !== previous.url) {
        throw new AiReviewError(400, '接口 URL 已更改，请重新输入 API Key。');
      }
      apiKey = decrypt(adminId, previous);
    }
    const settings = validateAiSettings({ url, model, apiKey, stream });
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const iv = randomBytes(ivBytes);
      const cipher = createCipheriv(algorithm, ensureKey(), iv, { authTagLength: tagBytes });
      cipher.setAAD(settingsContext(adminId, settings));
      const ciphertext = Buffer.concat([cipher.update(settings.apiKey, 'utf8'), cipher.final()]);
      const record = {
        version: 1, url: settings.url, model: settings.model, stream: settings.stream,
        iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), encryptedKey: ciphertext.toString('base64'),
      };
      writeAtomically(path, JSON.stringify(record));
      return describeRecord(record);
    } catch {
      throw new AiReviewError(500, '无法保存 AI 配置，请检查服务器存储后重试。');
    }
  }

  function remove(adminId) {
    const path = recordPath(adminId);
    try {
      rmSync(path, { force: true });
      return describeRecord(null);
    } catch {
      throw new AiReviewError(500, '无法移除已保存的 AI 配置，请稍后重试。');
    }
  }

  function credentials(adminId) {
    const record = readRecord(recordPath(adminId));
    if (!record) throw new AiReviewError(400, '请先保存 AI 接口配置。');
    try {
      const apiKey = decrypt(adminId, record);
      return validateAiSettings({ url: record.url, model: record.model, apiKey, stream: record.stream });
    } catch {
      throw unreadableConfig();
    }
  }

  return {
    describe, save, remove, credentials,
    prompt: { describe: describePrompt, save: savePrompt, remove: removePrompt, custom: customPrompt },
  };
}
